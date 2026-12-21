/**
 * Runs an `Agent` on a local `agy --hub` server, using the Google login that
 * the Antigravity CLI or desktop app already established. No Gemini API key is
 * needed.
 *
 * {@link AgyHubAgentConfig} supports custom tools, MCP servers, policies, hooks,
 * triggers, structured output, skills, subagent steps and resuming. Policies and
 * hooks run in this process: `agy` calls them through its own lifecycle hooks
 * before and after every tool call, including those of subagents, and refuses a
 * tool call if it cannot reach them.
 *
 * Tool names are converted to the SDK's names (`view_file`, `create_file`, …).
 * Tool arguments keep `agy`'s names, such as `CommandLine` for `run_command` and
 * `Path` for the file tools. `ToolCall.canonicalPath` holds the absolute path.
 *
 * @module connections/local/agy-hub-connection
 */

import { realpathSync } from "node:fs";
import path from "node:path";
import type { HookRunner } from "../../hooks/hook-runner.js";
import { OperationContext, TurnContext, type PreToolCallDecideHook } from "../../hooks/hooks.js";
import { confirmRunCommand, enforce, WORKSPACE_ONLY_POLICY_NAME } from "../../hooks/policy.js";
import type { ToolRunner } from "../../tools/tool-runner.js";
import {
  AntigravityCancelledError,
  AntigravityConnectionError,
  AntigravityExecutionError,
  AskQuestionEntry,
  AskQuestionInteractionSpec,
  AskQuestionOption,
  BuiltinTools,
  CapabilitiesConfig,
  CustomSystemInstructions,
  QuestionHookResult,
  SessionContinuationMode,
  Step,
  StepSource,
  StepStatus,
  StepTarget,
  StepType,
  StopArgs,
  StopDecision,
  StopReason,
  ToolCall,
  ToolExecutionError,
  ToolResult,
  UsageMetadata,
  type CompactionConfig,
  type Content,
  type McpServerConfig,
  normalizeBuiltinToolName,
} from "../../types.js";
import {
  AgentConfig,
  Connection,
  ConnectionStrategy,
  makeStepId,
  resolveActiveTools,
  type AgentConfigInit,
} from "../connection.js";
import {
  AgyHookServer,
  type AgyHookEvent,
  type AgyHookInput,
  type AgyHookOutput,
} from "./agy-hook-server.js";
import {
  AGY_PROMPT_SECTIONS,
  AgyHub,
  AgyHubConversation,
  type AgyConversationOptions,
  type AgyHubOptions,
  type AgyPermissionRequest,
  type AgyQuestionRequest,
  type AgyStepEvent,
} from "./agy-hub.js";
import type { McpServerSpec, Step as WireStep } from "./agy-rpc-types.js";
import { AgyToolServer } from "./agy-tool-server.js";
import { AsyncEvent, AsyncQueue, CLOSE_SENTINEL, IDLE_SENTINEL } from "./event-processor.js";
import { callableToFunctionToolDict } from "./interactions-config-converter.js";

/** `agy` tool names that differ from the SDK's {@link BuiltinTools} names. */
const AGY_TO_SDK_TOOL: Readonly<Record<string, string>> = {
  read_file: BuiltinTools.VIEW_FILE,
  write_file: BuiltinTools.CREATE_FILE,
  list_dir: BuiltinTools.LIST_DIR,
  grep_search: BuiltinTools.SEARCH_DIR,
  find_by_name: BuiltinTools.FIND_FILE,
};
const SDK_TO_AGY_TOOL: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(AGY_TO_SDK_TOOL).map(([agy, sdk]) => [sdk, agy]),
);
const SDK_TOOLS: ReadonlySet<string> = new Set(Object.values(BuiltinTools));

/** How long to wait for `agy` to confirm a cancellation. */
const CANCEL_TIMEOUT_MS = 5000;
/** How long session-end hooks may take. */
const SESSION_END_TIMEOUT_MS = 2000;

/** Initialization options for {@link AgyHubAgentConfig}. */
export interface AgyHubAgentConfigInit extends AgentConfigInit {
  /** Model id, label or enum name. Default: `agy`'s own default model. */
  model?: string | null;
  /** Running server to use. It is not closed with the agent. Default: a new server per agent. */
  hub?: AgyHub | null;
  /** Options for the server started when {@link hub} is not set. */
  hubOptions?: AgyHubOptions;
}

/**
 * Agent configuration that uses a local `agy --hub` server and its login.
 *
 * As with the default local configuration, `run_command` is refused unless
 * `policies` allows it.
 *
 * Setting `conversationId` continues that conversation in a new one, which starts
 * with a copy of its history and has its own id. Save `agent.conversationId` after
 * `start()` to continue from the latest state next time.
 *
 * `agy` 1.6.1 does not offer the tools `list_directory`, `search_directory`,
 * `find_file` and `read_url_content`. The agent uses `run_command` for such work, if allowed.
 *
 * @example
 * ```ts
 * const agent = await new Agent(new AgyHubAgentConfig({ tools: [lookupPerson] })).start();
 * const response = await agent.chat("Where is Ada?");
 * console.log(await response.text());
 * await agent.close();
 * ```
 */
export class AgyHubAgentConfig extends AgentConfig {
  /** Model id, label or enum name, or `null` for `agy`'s default. */
  model: string | null;
  /** Server supplied by the caller, or `null`. */
  hub: AgyHub | null;
  /** Options for a server started by the agent. */
  hubOptions: AgyHubOptions;

  /**
   * Creates a configuration.
   *
   * @param init - Agent, model and server options.
   */
  constructor(init: AgyHubAgentConfigInit = {}) {
    super(init, {
      defaultCapabilities: () => new CapabilitiesConfig(),
      defaultPolicies: () => confirmRunCommand(),
      defaultWorkspacesToCwd: true,
    });
    this.model = init.model ?? null;
    this.hub = init.hub ?? null;
    this.hubOptions = { ...init.hubOptions };
  }

  /**
   * Copies this configuration.
   *
   * @param updates - Fields to replace.
   * @returns The copy.
   */
  clone(updates: Record<string, unknown> = {}): this {
    const current: AgyHubAgentConfigInit = {
      model: this.model,
      hub: this.hub,
      hubOptions: this.hubOptions,
      systemInstructions: this.systemInstructions,
      capabilities: this.capabilities,
      tools: this.tools,
      policies: this.policies,
      hooks: this.hooks,
      triggers: this.triggers,
      mcpServers: this.mcpServers,
      workspaces: this.workspaces,
      conversationId: this.conversationId,
      sessionContinuationMode: this.sessionContinuationMode,
      saveDir: this.saveDir,
      appDataDir: this.appDataDir,
      responseSchema: this.responseSchema,
      skillsPaths: this.skillsPaths,
      inlineSkills: this.inlineSkills,
      subagents: this.subagents,
      debugConfig: this.debugConfig,
      retryConfig: this.retryConfig,
      budgetConfig: this.budgetConfig,
      compactionConfig: this.compactionConfig,
    };
    return new AgyHubAgentConfig({ ...current, ...updates }) as this;
  }

  /** `agy` manages compaction itself, so the lightweight preset sets no threshold. */
  protected override _defaultLightweightCompactionConfig(): CompactionConfig | null {
    return null;
  }

  /**
   * Creates the connection strategy.
   *
   * @param options - Tool and hook runners supplied by `Agent`.
   * @returns The strategy.
   * @throws {Error} If the configuration contains a setting that `agy --hub` cannot apply.
   */
  createStrategy(options: { toolRunner: ToolRunner; hookRunner: HookRunner }): ConnectionStrategy {
    return new AgyHubConnectionStrategy(this, options.toolRunner, options.hookRunner);
  }
}

/** Throws for settings that would otherwise be ignored. */
function checkSupported(config: AgyHubAgentConfig): void {
  const caps = config.capabilities;
  const unsupported = Object.entries({
    saveDir: config.saveDir,
    appDataDir: config.appDataDir,
    subagents: config.subagents.length > 0,
    retryConfig: config.retryConfig,
    budgetConfig: config.budgetConfig,
    compactionConfig: config._getEffectiveCompactionConfig(),
    "capabilities.maxSubagentDepth": caps.maxSubagentDepth,
    "capabilities.allowedSubagents": caps.allowedSubagents,
    "capabilities.runCommandConfig": caps.runCommandConfig,
    "capabilities.toolOutputTruncationConfig": caps.toolOutputTruncationConfig,
    "capabilities.mcpMaxOutputBytes": caps.mcpMaxOutputBytes,
    "policies: auto()": config.policies.some((p) => p.auto),
  })
    .filter(([, value]) => Boolean(value))
    .map(([name]) => name);
  if (unsupported.length > 0) {
    throw new Error(`AgyHubAgentConfig does not support: ${unsupported.join(", ")}.`);
  }
  if (config.sessionContinuationMode === SessionContinuationMode.CREATE_OR_RESUME) {
    // A resumed conversation gets a new id, so the same id would always resume the same old state.
    throw new Error("AgyHubAgentConfig supports only the RESUME and CREATE_ONLY continuation modes.");
  }
  for (const skill of config.inlineSkills) {
    if (skill.allowedTools.length + skill.dependentTools.length + skill.dependentSkills.length > 0) {
      throw new Error(
        `AgyHubAgentConfig does not support allowedTools, dependentTools or dependentSkills (skill '${skill.name}').`,
      );
    }
  }
}

function getResponseSchema(config: AgyHubAgentConfig): string | null {
  return config.responseSchema ?? config.capabilities.finishToolSchemaJson;
}

/** Built-in tools that the configuration enables. */
function activeTools(config: AgyHubAgentConfig): Set<string> {
  const active = new Set([...resolveActiveTools(config.capabilities)].map((name) => normalizeBuiltinToolName(name)));
  for (const name of config.capabilities.disabledTools ?? []) active.delete(normalizeBuiltinToolName(name));
  if (!config.capabilities.enableSubagents) {
    active.delete(BuiltinTools.INVOKE_SUBAGENT);
    active.delete(BuiltinTools.RUN_WORKFLOW);
  }
  if (getResponseSchema(config)) active.add(BuiltinTools.FINISH);
  else active.delete(BuiltinTools.FINISH);
  return active;
}

/** Converts an SDK MCP server configuration to `agy`'s format. */
function toMcpServerSpec(server: McpServerConfig): McpServerSpec {
  return {
    serverName: server.name,
    // Without this, the model first reads a schema file for each tool, which policies would see as file access.
    forceAllToolsEager: true,
    ...(server.timeoutSeconds !== null ? { timeoutSeconds: server.timeoutSeconds } : {}),
    ...(server.enabledTools ? { enabledTools: server.enabledTools } : {}),
    ...(server.disabledTools ? { disabledTools: server.disabledTools } : {}),
    ...(server.type === "stdio"
      ? { command: server.command, args: server.args, ...(server.env ? { env: server.env } : {}) }
      : { serverUrl: server.url, ...(server.headers ? { headers: server.headers } : {}) }),
  };
}

/** Resolves symbolic links in the part of a path that exists. */
function realPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    const parent = path.dirname(p);
    return parent === p ? p : path.join(realPath(parent), path.basename(p));
  }
}

/** Whether `file` is `dir` or lies below it, after resolving symbolic links. */
function isInside(file: string, dir: string): boolean {
  const rel = path.relative(realPath(dir), realPath(file));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Parses a JSON object, or returns an empty object. */
function parseObject(value: unknown): Record<string, unknown> {
  const parsed = typeof value === "string" ? parseJson(value) : value;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

/** Tool servers of one conversation, used to recognize their tool names. */
export interface AgyToolNameContext {
  /** Name of the server that offers the application's custom tools. */
  customServerName: string | null;
  /** Names of the configured MCP servers. */
  mcpServerNames: readonly string[];
  /** Working directory for relative paths. */
  cwd?: string;
}

/**
 * Converts a tool call reported by `agy` to an SDK {@link ToolCall}.
 *
 * @param call - Tool name, arguments and id as reported by `agy`.
 * @param context - Known tool servers and working directory.
 * @param stepId - Step id for the result.
 * @returns The tool call with the SDK's tool and server names.
 */
export function agyToSdkToolCall(
  call: { name?: string; args?: Record<string, unknown>; id?: string },
  context: AgyToolNameContext,
  stepId: string | null = null,
): ToolCall {
  let name = call.name ?? "";
  let args = call.args ?? {};
  let server: string | null = null;
  if (name === "call_mcp_tool") {
    server = String(args.ServerName ?? "");
    name = String(args.ToolName ?? "");
    args = parseObject(args.Arguments);
  } else if (name.startsWith("mcp_")) {
    const known = [...context.mcpServerNames, ...(context.customServerName ? [context.customServerName] : [])];
    server =
      known
        .filter((s) => name.startsWith(`mcp_${s}_`))
        .sort((a, b) => b.length - a.length)[0] ?? null;
    if (server !== null) {
      name = name.slice(`mcp_${server}_`.length);
      // agy adds this argument and removes it again before it calls the server.
      const { toolSummary: _toolSummary, ...rest } = args;
      args = rest;
    }
  }
  const isBuiltin = server === null;
  const filePath = isBuiltin && typeof args.Path === "string" ? args.Path : null;
  return new ToolCall({
    name: isBuiltin ? (AGY_TO_SDK_TOOL[name] ?? name) : name,
    args,
    id: call.id ?? null,
    stepId,
    serverName: server === context.customServerName ? null : server,
    canonicalPath: filePath === null ? null : path.resolve(context.cwd ?? "", filePath),
  });
}

/** Connection strategy created by {@link AgyHubAgentConfig}. */
export class AgyHubConnectionStrategy extends ConnectionStrategy {
  private readonly config: AgyHubAgentConfig;
  private readonly toolRunner: ToolRunner;
  private readonly hookRunner: HookRunner;
  private hub: AgyHub | null = null;
  private toolServer: AgyToolServer | null = null;
  private hookServer: AgyHookServer | null = null;
  private connection: AgyHubConnection | null = null;

  /**
   * Creates a strategy. Nothing is started until {@link start}.
   *
   * @param config - Agent configuration.
   * @param toolRunner - Runs the custom tools.
   * @param hookRunner - Runs the SDK hooks.
   * @throws {Error} If the configuration contains a setting that `agy --hub` cannot apply.
   */
  constructor(config: AgyHubAgentConfig, toolRunner: ToolRunner, hookRunner: HookRunner) {
    super();
    checkSupported(config);
    this.config = config;
    this.toolRunner = toolRunner;
    this.hookRunner = hookRunner;
  }

  /** Starts the server if needed and starts or resumes the conversation. */
  async start(): Promise<void> {
    try {
      await this.startServers();
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  private async startServers(): Promise<void> {
    const { config } = this;
    const tools = config._getAllCustomTools().map((tool) => {
      const { name, description, parameters } = callableToFunctionToolDict(tool, this.toolRunner);
      return { name, description: description ?? "", inputSchema: parameters };
    });
    if (tools.length > 0) {
      this.toolServer = new AgyToolServer(tools, (name, args) => this.toolRunner.execute(name, args));
      await this.toolServer.start();
    }

    const connection = new AgyHubConnection(
      config,
      this.hookRunner,
      this.toolServer?.serverName ?? null,
    );
    this.connection = connection;
    const skillFiles = Object.fromEntries(
      config.inlineSkills.map((skill) => {
        if (!/^[\w-]+$/.test(skill.name)) throw new Error(`Invalid skill name '${skill.name}'.`);
        const header = `name: ${skill.name}\ndescription: ${JSON.stringify(skill.description)}`;
        return [path.join("skills", skill.name, "SKILL.md"), `---\n${header}\n---\n\n${skill.content}\n`];
      }),
    );
    this.hookServer = new AgyHookServer((event, input) => connection.handleHook(event, input), skillFiles);
    await this.hookServer.start();

    this.hub =
      config.hub ?? (await AgyHub.start({ cwd: config.workspaces[0], ...config.hubOptions }));
    const options = this.buildOptions(this.hookServer.pluginPath);
    if (config.conversationId) {
      const create = config.sessionContinuationMode === SessionContinuationMode.CREATE_ONLY;
      options[create ? "conversationId" : "baseConversationId"] = config.conversationId;
    }
    connection.attach(await this.hub.startConversation(options));
    await this.hookRunner.dispatchSessionStart();
  }

  private buildOptions(pluginPath: string): AgyConversationOptions {
    const { config } = this;
    const caps = config.capabilities;
    const options: AgyConversationOptions = {
      model: config.model,
      workspaces: config.workspaces,
      hookPluginPaths: [pluginPath],
      // Policies decide about commands in PreToolUse.
      permissions: { reviewCommands: false },
      mcpServers: config.mcpServers.map(toMcpServerSpec),
      responseSchema: getResponseSchema(config),
      skillsPaths: [
        ...config.skillsPaths.map((p) => path.resolve(p)),
        ...(config.inlineSkills.length > 0 ? [path.join(pluginPath, "skills")] : []),
      ],
    };
    if (this.toolServer) {
      options.mcpServers!.push({ ...this.toolServer.spec, forceAllToolsEager: true });
    }
    // agy always offers send_message, so naming it keeps the list from being empty, which would mean "all tools".
    options.toolNames = [
      "send_message",
      ...[...activeTools(config)].map((tool) => SDK_TO_AGY_TOOL[tool] ?? tool),
    ];

    const instructions = config.systemInstructions;
    if (typeof instructions === "string") options.instructions = instructions;
    else if (instructions instanceof CustomSystemInstructions) {
      options.promptSections = { removePromptSections: AGY_PROMPT_SECTIONS };
      options.instructions = [
        { title: instructions.title || "instructions", content: instructions.text },
      ];
    } else if (instructions) {
      if (instructions.identity) {
        options.promptSections = {
          replacePromptSections: [{ title: "identity", content: instructions.identity }],
        };
      }
      options.instructions = instructions.sections.map((s, i) => ({
        title: s.title || `Application instructions ${i + 1}`,
        content: s.content,
      }));
    }
    return options;
  }

  /** Returns the connection created by {@link start}. */
  connect(): Connection {
    if (!this.connection) throw new AntigravityConnectionError("The strategy is not started.");
    return this.connection;
  }

  /** Closes the conversation handle, the helper servers, and the hub if {@link start} started it. */
  async close(): Promise<void> {
    await this.connection?.disconnect();
    if (!this.config.hub) await this.hub?.close();
    this.toolServer?.close();
    await this.hookServer?.close();
    this.connection = null;
    this.hub = null;
    this.toolServer = null;
    this.hookServer = null;
  }
}

/** Text already reported for a step, for computing the changes. */
interface SeenStep {
  text: string;
  thinking: string;
}

/** Connection to one conversation on an {@link AgyHub}. */
export class AgyHubConnection extends Connection {
  private readonly config: AgyHubAgentConfig;
  private readonly hookRunner: HookRunner;
  private readonly customServerName: string | null;
  private readonly policyHook: PreToolCallDecideHook;
  private readonly workspaceOnly: boolean;
  private readonly activeTools: ReadonlySet<string>;
  private readonly hasResponseSchema: boolean;

  private conversation: AgyHubConversation | null = null;
  /** Subagent conversations being followed, by id. */
  private readonly subagents = new Map<string, AgyHubConversation>();
  private readonly stepQueue = new AsyncQueue<Step | Error | typeof IDLE_SENTINEL | null>();
  private readonly idle = new AsyncEvent(true);
  private readonly wakeup = new AsyncEvent();
  private readonly history: Step[] = [];
  private readonly seen = new Map<string, SeenStep>();
  private readonly finished = new Set<string>();
  private readonly usages = new Map<string, UsageMetadata>();
  /** Calls that were allowed and have not finished, by call id. */
  private readonly allowedCalls = new Map<string, { call: ToolCall; context: OperationContext }>();
  /** Hook work that must finish before the turn ends. */
  private pending: Promise<unknown>[] = [];

  private turn: TurnContext | null = null;
  private responseText = "";
  private turnError: string | null = null;
  private stopReason = StopReason.UNSPECIFIED;
  private cancelled = false;
  private closed = false;

  /**
   * Creates a connection. Use {@link AgyHubAgentConfig} with `Agent` instead of calling this directly.
   *
   * @param config - Agent configuration.
   * @param hookRunner - Runs the SDK hooks.
   * @param customServerName - Name of the server that offers the custom tools, or `null`.
   */
  constructor(config: AgyHubAgentConfig, hookRunner: HookRunner, customServerName: string | null) {
    super();
    this.config = config;
    this.hookRunner = hookRunner;
    this.customServerName = customServerName;
    this.policyHook = enforce(config.policies, { mcpServers: config.mcpServers });
    this.workspaceOnly = config.policies.some((p) => p.name === WORKSPACE_ONLY_POLICY_NAME);
    this.hasResponseSchema = Boolean(getResponseSchema(config));
    this.activeTools = activeTools(config);
  }

  private get nameContext(): AgyToolNameContext {
    return {
      customServerName: this.customServerName,
      mcpServerNames: this.config.mcpServers.map((s) => s.name),
      ...(this.config.workspaces[0] ? { cwd: this.config.workspaces[0] } : {}),
    };
  }

  /**
   * Starts processing the events of a conversation. Called by the strategy.
   *
   * @param conversation - The conversation.
   * @internal
   */
  attach(conversation: AgyHubConversation): void {
    this.conversation = conversation;
    for (const event of conversation.replayedSteps) {
      const step = this.convertStep(event, conversation.id, null);
      if (step) this.history.push(step);
    }
    this.usages.clear();
    this.follow(conversation, null);
    conversation.on("running", (running: boolean) => {
      // The agent can start by itself, for example when a scheduled task is due.
      if (running) this.beginTurn();
    });
    conversation.on("idle", () => void this.finishTurn());
    conversation.on("disconnected", (err: Error) => {
      this.closed = true;
      this.stepQueue.put(err);
      this.idle.set();
      this.stepQueue.put(CLOSE_SENTINEL);
    });
  }

  private follow(conversation: AgyHubConversation, parentId: string | null): void {
    conversation.on("step", (event: AgyStepEvent) => {
      if (event.isSubagent) return;
      const step = this.convertStep(event, conversation.id, parentId);
      if (step) this.stepQueue.put(step);
    });
    conversation.on("permission", (request: AgyPermissionRequest) => {
      this.run(this.answerPermission(conversation, request));
    });
    conversation.on("question", (request: AgyQuestionRequest) => {
      this.run(this.answerQuestion(conversation, request));
    });
  }

  /** Follows a subagent, so that its steps are reported and its prompts are answered. */
  private followSubagent(id: string): void {
    const parent = this.conversation;
    if (!parent || this.subagents.has(id)) return;
    const sub = new AgyHubConversation(parent.hub, id, parent.model);
    this.subagents.set(id, sub);
    this.follow(sub, parent.id);
    sub.on("idle", () => {
      sub.close();
      this.subagents.delete(id);
    });
    sub.follow().catch((err: unknown) => {
      if (this.closed) return;
      console.warn(`Cannot follow agy subagent ${id}: ${String(err)}`);
    });
  }

  /** Reports a failure of background work to the reader of the steps. */
  private run(work: Promise<unknown>): void {
    this.pending.push(
      work.catch((err: unknown) => {
        this.stepQueue.put(err instanceof Error ? err : new Error(String(err)));
      }),
    );
  }

  private get turnContext(): TurnContext {
    return (this.turn ??= new TurnContext(this.hookRunner.sessionContext));
  }

  private beginTurn(): void {
    if (!this.idle.isSet()) return;
    this.idle.clear();
    this.wakeup.set();
    this.responseText = "";
    this.turnError = null;
    this.stopReason = StopReason.UNSPECIFIED;
  }

  private async finishTurn(): Promise<void> {
    if (this.idle.isSet()) return;
    while (this.pending.length > 0) await Promise.all(this.pending.splice(0));
    if (this.turnError !== null && !this.cancelled) {
      this.stepQueue.put(new AntigravityExecutionError(this.turnError));
    }
    const turn = this.turn;
    this.turn = null;
    this.allowedCalls.clear();
    try {
      if (turn) await this.hookRunner.dispatchPostTurn(turn, this.responseText);
    } catch (err) {
      this.stepQueue.put(err instanceof Error ? err : new Error(String(err)));
    }
    this.wakeup.clear();
    this.idle.set();
    this.stepQueue.put(IDLE_SENTINEL);
  }

  // ---------------------------------------------------------------------------
  // Steps
  // ---------------------------------------------------------------------------

  /** Converts a step of `agy` to an SDK step, or returns `null` if there is nothing new to report. */
  private convertStep(event: AgyStepEvent, conversationId: string, parentId: string | null): Step | null {
    const { step, stepIndex } = event;
    const id = makeStepId(conversationId, stepIndex);
    if (this.finished.has(id)) return null;
    const wireStatus = String(step.status ?? "").replace("CORTEX_STEP_STATUS_", "");
    const status =
      wireStatus === "DONE"
        ? StepStatus.DONE
        : ["ERROR", "CANCELED", "INTERRUPTED", "INVALID", "CLEARED"].includes(wireStatus)
          ? StepStatus.ERROR
          : StepStatus.ACTIVE;
    if (status !== StepStatus.ACTIVE) this.finished.add(id);
    const isRoot = parentId === null;
    const base = {
      id,
      stepIndex,
      trajectoryId: conversationId,
      parentTrajectoryId: parentId ?? "",
      depth: isRoot ? 0 : 1,
      status,
      error: status === StepStatus.ERROR ? String(step.error?.shortError || step.error?.fullError || wireStatus) : "",
    };

    switch (step.type) {
      case "CORTEX_STEP_TYPE_PLANNER_RESPONSE":
        return this.convertResponse(step, base, conversationId, isRoot);
      case "CORTEX_STEP_TYPE_USER_INPUT":
        return new Step({
          ...base,
          type: StepType.TEXT_RESPONSE,
          source: StepSource.USER,
          target: StepTarget.ENVIRONMENT,
          content: String(step.userInput?.userResponse ?? ""),
        });
      case "CORTEX_STEP_TYPE_ERROR_MESSAGE": {
        const details = step.errorMessage?.error;
        const text = String(
          details?.shortError || details?.userErrorMessage || details?.fullError || "agy reported an error",
        );
        if (isRoot) {
          this.turnError = text;
          if (/quota/i.test(text)) this.stopReason = StopReason.QUOTA_EXHAUSTED;
        }
        return new Step({
          ...base,
          type: StepType.UNKNOWN,
          source: StepSource.SYSTEM,
          target: StepTarget.USER,
          status: StepStatus.ERROR,
          error: text,
        });
      }
      case "CORTEX_STEP_TYPE_CHECKPOINT": {
        const compaction = new Step({
          ...base,
          type: StepType.COMPACTION,
          source: StepSource.SYSTEM,
          target: StepTarget.USER,
          content: String(step.checkpoint?.sessionSummary ?? ""),
        });
        if (isRoot && status === StepStatus.DONE && !event.replay) {
          this.run(this.hookRunner.dispatchCompaction(this.turnContext, compaction));
        }
        return compaction;
      }
    }

    const wireCall = step.metadata?.toolCall;
    if (!wireCall) return null;
    const call = agyToSdkToolCall(
      {
        name: String(wireCall.name ?? ""),
        args: parseObject(wireCall.argumentsJson),
        ...(wireCall.id ? { id: String(wireCall.id) } : {}),
      },
      this.nameContext,
      id,
    );
    if (step.type === "CORTEX_STEP_TYPE_FINISH" && status === StepStatus.DONE) {
      const output = String(step.finish?.outputString ?? "");
      return new Step({
        ...base,
        type: StepType.FINISH,
        source: StepSource.MODEL,
        target: StepTarget.USER,
        content: output,
        structuredOutput: parseJson(output) ?? output,
      });
    }
    // agy repeats a running step whenever any detail changes. Report it once, when its arguments are known.
    if (status === StepStatus.ACTIVE) {
      if (wireStatus === "GENERATING" || this.seen.has(id)) return null;
      this.seen.set(id, { text: "", thinking: "" });
    }
    return new Step({
      ...base,
      type: StepType.TOOL_CALL,
      source: StepSource.MODEL,
      target: StepTarget.ENVIRONMENT,
      toolCalls: [call],
    });
  }

  private convertResponse(
    step: WireStep,
    base: { id: string; status: StepStatus },
    conversationId: string,
    isRoot: boolean,
  ): Step | null {
    const text = String(step.plannerResponse?.response ?? "");
    const thinking = String(step.plannerResponse?.thinking ?? "");
    const before = this.seen.get(base.id) ?? { text: "", thinking: "" };
    this.seen.set(base.id, { text, thinking });
    const delta = (now: string, old: string): string => (now.startsWith(old) ? now.slice(old.length) : now);
    const contentDelta = delta(text, before.text);
    const thinkingDelta = delta(thinking, before.thinking);
    const done = base.status !== StepStatus.ACTIVE;
    if (!done && !contentDelta && !thinkingDelta) return null;

    const usage = done ? this.recordUsage(step, conversationId) : null;
    if (isRoot && base.status === StepStatus.DONE && text) {
      this.responseText = text;
      // An error that agy recovered from does not fail the turn.
      this.turnError = null;
    }
    return new Step({
      ...base,
      type: text ? StepType.TEXT_RESPONSE : StepType.THINKING,
      source: StepSource.MODEL,
      // The text of a subagent is for the main agent, not part of the answer.
      target: isRoot ? StepTarget.USER : StepTarget.ENVIRONMENT,
      content: text,
      contentDelta,
      thinking,
      thinkingDelta,
      isCompleteResponse: isRoot && base.status === StepStatus.DONE && text !== "",
      ...(usage ? { usageMetadata: usage } : {}),
    });
  }

  private recordUsage(step: WireStep, conversationId: string): UsageMetadata | null {
    const wire = step.metadata?.modelUsage;
    if (!wire) return null;
    const cached = Number(wire.cacheReadTokens ?? 0);
    // agy counts cached tokens separately. The SDK's prompt count includes them.
    const prompt = Number(wire.inputTokens ?? 0) + cached;
    const output = Number(wire.outputTokens ?? 0);
    const thoughts = Number(wire.thinkingOutputTokens ?? 0);
    const usage = new UsageMetadata({
      promptTokenCount: prompt,
      cachedContentTokenCount: cached,
      candidatesTokenCount: Number(wire.responseOutputTokens ?? output - thoughts),
      thoughtsTokenCount: thoughts,
      totalTokenCount: prompt + output,
    });
    this.usages.set(conversationId, (this.usages.get(conversationId) ?? new UsageMetadata()).add(usage));
    return usage;
  }

  // ---------------------------------------------------------------------------
  // Hooks, policies and prompts
  // ---------------------------------------------------------------------------

  /**
   * Handles a lifecycle hook event of `agy`.
   *
   * @param event - Event name.
   * @param input - Event data.
   * @returns The answer for `agy`.
   * @internal
   */
  async handleHook(event: AgyHookEvent, input: AgyHookInput): Promise<AgyHookOutput> {
    const isRoot = input.conversationId === input.rootConversationId;
    if (!isRoot) this.followSubagent(input.conversationId);
    switch (event) {
      case "PreToolUse":
        return await this.beforeTool(input);
      case "PostToolUse":
        return await this.afterTool(input);
      case "Stop":
        return isRoot && input.fullyIdle !== false ? await this.beforeStop(input) : {};
    }
  }

  private toToolCall(input: AgyHookInput): ToolCall {
    return agyToSdkToolCall(
      input.toolCall ?? {},
      { ...this.nameContext, ...(input.cwd ? { cwd: input.cwd } : {}) },
      input.stepIdx === undefined ? null : makeStepId(input.conversationId, input.stepIdx),
    );
  }

  private async beforeTool(input: AgyHookInput): Promise<AgyHookOutput> {
    const deny = (reason: string): AgyHookOutput => ({ decision: "deny", reason });
    if (this.cancelled) return deny("The user canceled this turn.");
    const call = this.toToolCall(input);
    const isBuiltin = call.serverName === null && SDK_TOOLS.has(call.name);
    if (isBuiltin && !this.activeTools.has(call.name)) {
      return deny(`Tool '${call.name}' is not enabled.`);
    }

    const [hookResult, effective, context] = await this.hookRunner.dispatchPreToolCall(this.turnContext, call);
    if (!hookResult.allow) return deny(hookResult.message || "Denied by a hook.");

    // Policies come last, so that they judge the arguments that are really used.
    if (typeof effective.args.Path === "string" && call.canonicalPath !== null) {
      effective.canonicalPath = path.resolve(input.cwd ?? "", effective.args.Path);
    }
    // The application requested the structured result, so a deny-all policy does not apply to it.
    if (!(this.hasResponseSchema && isBuiltin && call.name === BuiltinTools.FINISH)) {
      const file = effective.canonicalPath;
      if (this.workspaceOnly && file !== null) {
        const allowed = [...this.config.workspaces, input.artifactDirectoryPath].filter(Boolean) as string[];
        if (!allowed.some((dir) => isInside(file, dir))) {
          return deny(`'${file}' is outside the workspace.`);
        }
      }
      const decision = await this.policyHook.run(context, effective);
      if (!decision.allow) return deny(decision.message || "Denied by policy.");
    }

    const removed = Object.keys(call.args).filter((key) => !(key in effective.args));
    if (removed.length > 0) {
      return deny(`A hook removed the arguments ${removed.join(", ")}, which agy does not support.`);
    }
    const changed = Object.fromEntries(
      Object.entries(effective.args).filter(
        ([key, value]) => JSON.stringify(value) !== JSON.stringify(call.args[key]),
      ),
    );
    if (call.id) this.allowedCalls.set(call.id, { call: effective, context });
    if (Object.keys(changed).length === 0) return { decision: "allow" };
    return {
      decision: "allow",
      overwrite: input.toolCall?.name === "call_mcp_tool" ? { Arguments: effective.args } : changed,
    };
  }

  private async afterTool(input: AgyHookInput): Promise<AgyHookOutput> {
    const reported = this.toToolCall(input);
    const allowed = this.allowedCalls.get(reported.id ?? "");
    // A refused call has no result.
    if (!allowed) return {};
    this.allowedCalls.delete(reported.id ?? "");
    const { call, context } = allowed;
    if (input.error) {
      const error = new ToolExecutionError(input.error, call.name, {
        serverName: call.serverName,
        callId: call.id,
        stepId: call.stepId,
      });
      const [result, recovery] = await this.hookRunner.dispatchOnToolError(context, error);
      return result.allow && recovery ? { overwriteResult: recovery } : {};
    }
    const isCustom = call.serverName === null && !SDK_TOOLS.has(call.name);
    const text = input.result ?? "";
    await this.hookRunner.dispatchPostToolCall(
      context,
      new ToolResult({
        name: call.name,
        id: call.id,
        stepId: call.stepId,
        serverName: call.serverName,
        result: isCustom ? (parseJson(text) ?? text) : text,
      }),
    );
    return {};
  }

  private async beforeStop(input: AgyHookInput): Promise<AgyHookOutput> {
    if (this.cancelled || input.terminationReason === "USER_CANCELED") return {};
    if (input.terminationReason === "MAX_INVOCATIONS") {
      this.stopReason = StopReason.MAX_MODEL_CALLS_EXCEEDED;
    }
    const result = await this.hookRunner.dispatchStop(
      this.turnContext,
      new StopArgs({
        responseText: this.responseText,
        trajectoryId: input.conversationId,
        continuationCount: input.executionNum ?? 0,
        stopReason: this.stopReason,
        errorMessage: input.error ?? "",
      }),
    );
    return result.decision === StopDecision.CONTINUE
      ? { decision: "continue", reason: result.reason }
      : {};
  }

  /**
   * Answers `agy`'s own prompt, which depends on the user's `agy` settings.
   * Policies have already decided about the tool call.
   */
  private async answerPermission(conversation: AgyHubConversation, request: AgyPermissionRequest): Promise<void> {
    const callId = String(request.step.metadata?.toolCall?.id ?? "");
    const allow = this.allowedCalls.has(callId) && request.action !== "escalate_admin";
    await conversation.respondPermission(request, {
      allow,
      ...(allow ? {} : { denyInstruction: `'${request.action}' is not permitted here.` }),
    });
  }

  private async answerQuestion(conversation: AgyHubConversation, request: AgyQuestionRequest): Promise<void> {
    const questions = request.questions.map(
      (q) =>
        new AskQuestionEntry({
          question: q.question,
          options: q.options.map((o) => new AskQuestionOption(o)),
          isMultiSelect: q.isMultiSelect,
        }),
    );
    const [, answer] = await this.hookRunner.dispatchInteraction(
      this.turnContext,
      new AskQuestionInteractionSpec({ questions }),
    );
    // Without a handler every question is reported as skipped.
    await conversation.respondQuestion(request, answer ?? new QuestionHookResult({ responses: [] }));
  }

  // ---------------------------------------------------------------------------
  // Connection interface
  // ---------------------------------------------------------------------------

  /** Whether the agent and its subagents have no work left. */
  override get isIdle(): boolean {
    return this.idle.isSet();
  }

  /** Steps that existed when the conversation was resumed. */
  override get _initialHistory(): readonly Step[] {
    return this.history;
  }

  /** Conversation id, which can be used to resume the conversation. */
  override get conversationId(): string {
    return this.conversation?.id ?? "";
  }

  /**
   * The conversation on the `agy` server, or `null` before the connection is
   * attached. Give it to a voice call to talk to this agent: its policies,
   * hooks and tools then also apply to spoken requests.
   *
   * @example
   * ```ts
   * const { hubConversation } = agent.conversation.connection as AgyHubConnection;
   * const voice = new VoiceSession({
   *   agy: { hub: hubConversation!.hub, conversation: hubConversation! },
   * });
   * ```
   */
  get hubConversation(): AgyHubConversation | null {
    return this.conversation;
  }

  /** Token usage of the main agent and its subagents since the connection was opened. */
  override get cumulativeUsage(): UsageMetadata {
    let total = new UsageMetadata();
    for (const usage of this.usages.values()) total = total.add(usage);
    return total;
  }

  /** Token usage by conversation id. */
  override get trajectoryUsages(): Record<string, UsageMetadata> {
    return Object.fromEntries(this.usages);
  }

  /** Why the last turn stopped early, if it did. */
  override get _lastTurnStopReason(): StopReason {
    return this.stopReason;
  }

  /**
   * Sends a message and starts a turn.
   *
   * @param prompt - Message content.
   */
  async send(prompt: Content | null): Promise<void> {
    const conversation = this.conversation;
    if (!conversation || this.closed) throw new AntigravityConnectionError("The agy conversation is closed.");
    this.cancelled = false;
    this.stepQueue.drain();
    const content = prompt ?? "";
    const [result, turn] = await this.hookRunner.dispatchPreTurn(content);
    this.beginTurn();
    this.turn = turn;
    if (!result.allow) {
      const id = makeStepId(conversation.id, -1);
      this.responseText = result.message || "Denied by a hook.";
      this.stepQueue.put(
        new Step({
          id,
          stepIndex: -1,
          trajectoryId: conversation.id,
          type: StepType.TEXT_RESPONSE,
          source: StepSource.SYSTEM,
          target: StepTarget.USER,
          status: StepStatus.DONE,
          content: this.responseText,
          isCompleteResponse: true,
        }),
      );
      await this.finishTurn();
      return;
    }
    try {
      await conversation.send(content);
    } catch (err) {
      this.turn = null;
      this.idle.set();
      throw err;
    }
  }

  /** Yields steps until the turn ends. */
  async *receiveSteps(): AsyncIterableIterator<Step> {
    while (true) {
      if (this.isIdle && this.stepQueue.empty()) {
        if (this.cancelled) throw new AntigravityCancelledError();
        return;
      }
      const item = await this.stepQueue.get();
      if (item instanceof Error) throw item;
      if (item === IDLE_SENTINEL) continue;
      if (item === CLOSE_SENTINEL) return;
      yield item;
    }
  }

  /**
   * Sends a message from a trigger. While a turn is running, it becomes part of that turn.
   *
   * @param content - Message text.
   */
  async sendTriggerNotification(content: string): Promise<void> {
    if (!this.conversation || this.closed) {
      throw new AntigravityConnectionError("The agy conversation is closed.");
    }
    await this.conversation.send(content);
  }

  /** Stops the current turn. */
  override async cancel(): Promise<void> {
    if (this.isIdle || !this.conversation) return;
    this.cancelled = true;
    await this.conversation.cancel();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, CANCEL_TIMEOUT_MS);
    });
    await Promise.race([this.idle.wait(), timeout]);
    clearTimeout(timer);
    await this.finishTurn();
  }

  /** Waits until the turn has ended and discards unread steps. */
  override async waitForIdle(): Promise<void> {
    await this.idle.wait();
    this.stepQueue.drain();
  }

  /**
   * Waits until the agent works, for example because of a trigger or a scheduled task.
   *
   * @param timeoutSeconds - Maximum time to wait.
   * @returns Whether the agent started before the timeout.
   */
  override async waitForWakeup(timeoutSeconds = 300): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutSeconds * 1000);
    });
    const result = await Promise.race([this.wakeup.wait().then(() => true), timeout]);
    clearTimeout(timer);
    return result;
  }

  /** Runs the session-end hooks and stops following the conversation. The conversation itself is kept. */
  override async disconnect(): Promise<void> {
    if (this.closed) return;
    if (!this.isIdle) await this.cancel().catch(() => {});
    this.closed = true;
    for (const sub of this.subagents.values()) sub.close();
    this.subagents.clear();
    const conversation = this.conversation;
    conversation?.close();
    this.idle.set();
    this.stepQueue.put(CLOSE_SENTINEL);
    if (!conversation) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, SESSION_END_TIMEOUT_MS);
    });
    try {
      await Promise.race([this.hookRunner.dispatchSessionEnd(), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
}
