/**
 * Layer 1 `Agent` async lifecycle manager.
 *
 * Orchestrates policy validation, custom tools, hooks, triggers, connection
 * startup, and managed {@link Conversation} teardown.
 *
 * Port of `google.antigravity.agent` (v0.1.24).
 *
 * @module
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  WorkflowDefinition,
  extractWorkflowSource,
  validateWorkflowSource,
} from "./beta/workflows.js";
import {
  AgentConfig,
  ConnectionStrategy,
  resolveActiveTools,
} from "./connections/connection.js";
import { Conversation } from "./conversation/conversation.js";
import { PromptQueueSession, type PromptQueueSessionOptions } from "./conversation/prompt-queue.js";
import { HookRunner } from "./hooks/hook-runner.js";
import { ToolContext } from "./tools/tool-context.js";
import { ToolRunner } from "./tools/tool-runner.js";
import { TriggerRunner } from "./triggers/trigger-runner.js";
import {
  BuiltinTools,
  BuiltinToolSets,
  ChatResponse,
  Content,
  SandboxStatus,
  Step,
  StepStatus,
  ToolExecutionError,
  WorkflowProgress,
  WorkflowResult,
} from "./types.js";

/**
 * Options for executing a Python workflow script via `agent.beta.runWorkflow()`.
 *
 * Exactly one of {@link workflow} or {@link scriptPath} must be provided.
 */
export interface RunWorkflowOptions {
  /** Inline workflow source string or validated {@link WorkflowDefinition} to materialize and execute. */
  workflow?: WorkflowDefinition | string;
  /** Path to an existing workflow `.py` script (supports `~` expansion and workspace-relative paths). */
  scriptPath?: string;
  /** Optional human-readable description passed to the `run_workflow` tool prompt. */
  description?: string;
  /** Optional JSON-serializable key-value arguments exposed to the workflow via `args`. */
  args?: Record<string, unknown>;
}

/** Sanitizes an arbitrary workflow name into a safe filename token (`[a-zA-Z0-9_-]`). */
function sanitizeWorkflowName(rawName: string): string {
  const safe = rawName.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^_+|_+$/g, "");
  return safe || "workflow";
}

/**
 * Resolves `scriptPath` (expanding `~` and searching configured workspaces for
 * relative paths), verifies the file exists, and validates its workflow source.
 */
function resolveWorkflowScriptPath(
  scriptPath: string,
  workspaces: readonly string[],
  description: string,
): { resolvedPath: string; effectiveDescription: string } {
  if (!scriptPath || !scriptPath.trim()) {
    throw new Error("runWorkflow() requires a non-empty scriptPath.");
  }
  let expanded =
    scriptPath === "~"
      ? os.homedir()
      : scriptPath.startsWith("~/") || scriptPath.startsWith("~\\")
        ? path.join(os.homedir(), scriptPath.slice(2))
        : scriptPath;

  if (!path.isAbsolute(expanded)) {
    for (const ws of workspaces) {
      const candidate = path.resolve(ws, expanded);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        expanded = candidate;
        break;
      }
    }
  }

  const resolvedPath = path.resolve(expanded);
  if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
    throw new Error(`Workflow script not found: ${resolvedPath}`);
  }
  const source = fs.readFileSync(resolvedPath, "utf8");
  validateWorkflowSource(source);
  return {
    resolvedPath,
    effectiveDescription: description || `Run workflow ${path.basename(resolvedPath)}`,
  };
}

/**
 * Extracts and validates an inline workflow definition/source and writes it to
 * a temporary `.agy_workflow_*.py` file in the first valid workspace (or OS temp dir).
 */
function materializeWorkflow(
  workflow: WorkflowDefinition | string,
  workspaces: readonly string[],
  description: string,
): { resolvedPath: string; effectiveDescription: string; tempPath: string } {
  const source = extractWorkflowSource(workflow);
  const rawName = workflow instanceof WorkflowDefinition ? workflow.name : "workflow";
  const safeName = sanitizeWorkflowName(rawName);
  const doc = workflow instanceof WorkflowDefinition ? workflow.description : "";
  const effectiveDescription = description || doc || `Run workflow ${rawName}`;
  const fileName = `.agy_workflow_${safeName}_${process.pid}_${Date.now()}.py`;

  let targetDir = os.tmpdir();
  for (const ws of workspaces) {
    try {
      const resolvedWs = path.resolve(ws);
      if (fs.existsSync(resolvedWs) && fs.statSync(resolvedWs).isDirectory()) {
        targetDir = resolvedWs;
        break;
      }
    } catch {
      continue;
    }
  }

  const tempPath = path.join(targetDir, fileName);
  fs.writeFileSync(tempPath, source, "utf8");
  return {
    resolvedPath: path.resolve(tempPath),
    effectiveDescription,
    tempPath,
  };
}

/**
 * Experimental (`beta`) APIs exposed on a running {@link Agent} instance.
 */
export interface AgentBetaNamespace {
  /**
   * Executes a Python workflow script through the agent's `run_workflow` tool.
   *
   * @param options - Workflow source or script path, plus optional description and arguments.
   * @returns A {@link WorkflowResult} wrapping the chat response and workflow output metadata.
   * @throws `Error` if options are invalid or `BuiltinTools.RUN_WORKFLOW` is disabled.
   * @throws `TypeError` if `options.args` is provided and not a plain object.
   * @throws {@link ToolExecutionError} if the model does not invoke `run_workflow` or execution fails.
   */
  runWorkflow(options: RunWorkflowOptions): Promise<WorkflowResult>;
}

/**
 * Layer 1 high-level managed Agent API.
 *
 * Wraps an {@link AgentConfig}, tool/hook/trigger runners, and a Layer 2
 * {@link Conversation} with automatic safety-policy enforcement and deterministic
 * resource cleanup. Supports both `await using agent = await Agent.start(config)`
 * and scoped `await Agent.run(config, async (agent) => ...)`.
 *
 * @example
 * ```ts
 * import { Agent, LocalAgentConfig, policy } from "@lukehutch/agy-ts-api";
 *
 * const config = new LocalAgentConfig({
 *   workspaces: [process.cwd()],
 *   policies: [policy.allowAll()],
 * });
 *
 * // Scoped lifecycle:
 * const summary = await Agent.run(config, async (agent) => {
 *   const res = await agent.chat("Describe the project architecture.");
 *   return await res.text();
 * });
 *
 * // Or explicit / `await using` lifecycle:
 * await using agent = await Agent.start(config);
 * const res = await agent.chat("Run the unit tests.");
 * for await (const chunk of res) {
 *   process.stdout.write(chunk);
 * }
 * ```
 */
export class Agent {
  private readonly _config: AgentConfig;
  private _strategy: ConnectionStrategy | null = null;
  private _conversation: Conversation | null = null;
  private _toolRunner: ToolRunner | null = null;
  private _hookRunner: HookRunner | null = null;
  private _triggerRunner: TriggerRunner | null = null;
  private readonly _pendingHooks: AgentConfig["hooks"];
  private readonly _pendingTriggers: AgentConfig["triggers"];

  /** Namespace for experimental agent features (such as `runWorkflow`). */
  readonly beta: AgentBetaNamespace;

  /**
   * Constructs an unstarted `Agent` from a cloned snapshot of `config`.
   *
   * If `config.responseSchema` is configured, it is propagated to
   * `capabilities.finishToolSchemaJson`. Call {@link start} (or use
   * {@link Agent.start} / {@link Agent.run}) before sending messages.
   *
   * @param config - Agent configuration describing backend, model, tools, policies, hooks, and triggers.
   */
  constructor(config: AgentConfig) {
    this._config = config.clone();
    if (this._config.responseSchema) {
      this._config.capabilities.finishToolSchemaJson = this._config.responseSchema;
    }
    this._pendingHooks = [...config.hooks];
    this._pendingTriggers = [...config.triggers];
    this.beta = {
      runWorkflow: (options) => this._runWorkflow(options),
    };
  }

  /**
   * Creates and starts a new {@link Agent} instance.
   *
   * @param config - Agent configuration to initialize and connect with.
   * @returns A started `Agent` ready to accept {@link chat} requests.
   * @throws `Error` if safety policy validation or backend connection startup fails.
   *
   * @example
   * ```ts
   * await using agent = await Agent.start(config);
   * const reply = await (await agent.chat("Hello")).text();
   * ```
   */
  static async start(config: AgentConfig): Promise<Agent> {
    const agent = new Agent(config);
    await agent.start();
    return agent;
  }

  /**
   * Runs an async callback with a managed {@link Agent}, ensuring {@link close}
   * is always called even if `fn` throws.
   *
   * @typeParam T - Return type of the callback `fn`.
   * @param config - Agent configuration to start for the duration of `fn`.
   * @param fn - Async callback receiving the started `Agent`.
   * @returns The resolved return value of `fn`.
   * @throws Rethrows any startup error or error thrown by `fn`.
   *
   * @example
   * ```ts
   * const answer = await Agent.run(config, async (agent) => {
   *   return await (await agent.chat("What is 2 + 2?")).text();
   * });
   * ```
   */
  static async run<T>(
    config: AgentConfig,
    fn: (agent: Agent) => Promise<T>,
  ): Promise<T> {
    const agent = new Agent(config);
    await agent.start();
    try {
      return await fn(agent);
    } finally {
      await agent.close();
    }
  }

  /**
   * Starts the agent session, wiring up hooks, safety policies, custom tools,
   * the connection strategy, {@link Conversation}, and background triggers.
   *
   * Calling `start()` on an already-started agent is an idempotent no-op.
   * If initialization fails partway through, {@link close} is invoked to release
   * partial resources before rethrowing.
   *
   * @returns This started `Agent` instance.
   * @throws `Error` if write tools or MCP servers are enabled without any policy or pre-tool decision hook, or if strategy startup fails.
   */
  async start(): Promise<this> {
    if (this._conversation) {
      return this;
    }

    try {
      this._hookRunner = new HookRunner({ hooks: this._pendingHooks });
      this._pendingHooks.length = 0;

      const activePolicies = [...this._config.policies];
      const readOnlyTools = new Set<BuiltinTools>([
        ...BuiltinToolSets.readOnly(),
        ...BuiltinToolSets.deprecated(),
      ]);
      const activeTools = resolveActiveTools(this._config.capabilities);
      const hasWriteTools = [...activeTools].some((t) => !readOnlyTools.has(t));
      const hasMcpServers = this._config.mcpServers.length > 0;
      const hasToolDecideHook = this._hookRunner.preToolCallDecideHooks.length > 0;

      if (
        (hasWriteTools || hasMcpServers) &&
        activePolicies.length === 0 &&
        !hasToolDecideHook
      ) {
        throw new Error(
          "Write tools or MCP servers are enabled without a safety policy. Add policies: [policy.allowAll()] to approve all tool calls, or policies: [policy.denyAll(), policy.allow('tool_name')] to selectively allow specific tools.",
        );
      }

      this._toolRunner = new ToolRunner(this._config._getAllCustomTools());
      this._strategy = this._config.createStrategy({
        toolRunner: this._toolRunner,
        hookRunner: this._hookRunner,
      });

      this._conversation = await Conversation.create(this._strategy);

      if (this._pendingTriggers.length > 0) {
        this._triggerRunner = new TriggerRunner(
          [...this._pendingTriggers],
          this._conversation.connection,
        );
        await this._triggerRunner.start();
        this._pendingTriggers.length = 0;
      }

      this._toolRunner.setContext(new ToolContext(this._conversation));
      return this;
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  /**
   * Stops all active triggers and closes the underlying {@link Conversation} and
   * {@link ConnectionStrategy}. Safe to call multiple times.
   */
  async close(): Promise<void> {
    try {
      if (this._triggerRunner) {
        const tr = this._triggerRunner;
        this._triggerRunner = null;
        await tr.stop();
      }
    } finally {
      if (this._conversation) {
        const conv = this._conversation;
        this._conversation = null;
        this._strategy = null;
        await conv.close();
      } else if (this._strategy) {
        const strat = this._strategy;
        this._strategy = null;
        await strat.close();
      }
    }
  }

  /**
   * Async disposal hook enabling `await using agent = await Agent.start(config)`.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  /**
   * Sends a user prompt to the agent and returns a streaming {@link ChatResponse}.
   *
   * @param prompt - Non-empty text string, media/slash-command primitive, or array of content primitives.
   * @returns A multi-cursor {@link ChatResponse} for streaming or awaiting text, thoughts, tool calls, and structured output.
   * @throws `Error` if `prompt` is null, undefined, whitespace-only, an empty array, or if the agent has not been started.
   *
   * @example
   * ```ts
   * const response = await agent.chat("Inspect package.json and report the version.");
   * console.log(await response.text());
   * ```
   */
  async chat(prompt: Content): Promise<ChatResponse> {
    if (prompt === null || prompt === undefined) {
      throw new Error(`chat() requires a non-empty message string. Got: ${String(prompt)}`);
    }
    if (typeof prompt === "string" && !prompt.trim()) {
      throw new Error(`chat() requires a non-empty message string. Got: ${JSON.stringify(prompt)}`);
    }
    if (
      Array.isArray(prompt) &&
      (prompt.length === 0 || prompt.every((p) => typeof p === "string" && !p.trim()))
    ) {
      throw new Error("chat() requires non-empty message content.");
    }
    return await this.conversation.chat(prompt);
  }

  /**
   * Internal implementation for `agent.beta.runWorkflow()`: validates arguments
   * and capability flags, resolves or materializes the workflow script, prompts
   * the model to invoke `run_workflow`, extracts the root workflow step result,
   * and deletes any materialized temporary script in `finally`.
   */
  private async _runWorkflow(options: RunWorkflowOptions): Promise<WorkflowResult> {
    const hasWorkflow = options.workflow !== undefined;
    const hasScriptPath = options.scriptPath !== undefined;
    if (hasWorkflow === hasScriptPath) {
      throw new Error("runWorkflow() requires exactly one of `workflow` or `scriptPath`.");
    }

    let argsJson: string | null = null;
    if (options.args !== undefined) {
      if (
        options.args === null ||
        typeof options.args !== "object" ||
        Array.isArray(options.args)
      ) {
        throw new TypeError("runWorkflow() `args` must be a plain object mapping.");
      }
      if (Object.keys(options.args).length > 0) {
        argsJson = JSON.stringify(options.args);
      }
    }

    const conv = this.conversation;
    const activeTools = resolveActiveTools(this._config.capabilities);
    if (
      !this._config.capabilities.enableSubagents ||
      !activeTools.has(BuiltinTools.RUN_WORKFLOW)
    ) {
      throw new Error(
        "BuiltinTools.RUN_WORKFLOW is not enabled on this Agent. Ensure enableSubagents=true and BuiltinTools.RUN_WORKFLOW is not disabled.",
      );
    }

    let tempPath: string | null = null;
    try {
      let resolvedPath: string;
      let effectiveDescription: string;

      if (options.scriptPath !== undefined) {
        const res = resolveWorkflowScriptPath(
          options.scriptPath,
          this._config.workspaces,
          options.description ?? "",
        );
        resolvedPath = res.resolvedPath;
        effectiveDescription = res.effectiveDescription;
      } else {
        const res = materializeWorkflow(
          options.workflow!,
          this._config.workspaces,
          options.description ?? "",
        );
        resolvedPath = res.resolvedPath;
        effectiveDescription = res.effectiveDescription;
        tempPath = res.tempPath;
      }

      const historyStart = conv.history.length;
      const argsClause = argsJson !== null ? ` with Args \`${argsJson}\`` : "";
      const prompt = `Run the workflow script at \`${resolvedPath}\` (${effectiveDescription})${argsClause} using the \`run_workflow\` tool.`;

      const chatResp = await this.chat(prompt);
      const responseText = await chatResp.text();

      const stepsAfter = conv.history.slice(historyStart);
      let workflowStep: Step | null = null;
      for (let i = stepsAfter.length - 1; i >= 0; i--) {
        const step = stepsAfter[i]!;
        if (step.depth !== 0 || step.parentTrajectoryId) continue;
        if (
          step.workflowProgress !== null ||
          step.toolCalls.some((tc) => tc.name === BuiltinTools.RUN_WORKFLOW)
        ) {
          workflowStep = step;
          break;
        }
      }

      if (!workflowStep) {
        throw new ToolExecutionError(
          "The model did not invoke the run_workflow tool.",
          BuiltinTools.RUN_WORKFLOW,
        );
      }

      if (workflowStep.status === StepStatus.ERROR) {
        throw new ToolExecutionError(
          workflowStep.error || "Workflow execution failed.",
          BuiltinTools.RUN_WORKFLOW,
        );
      }

      const prog = workflowStep.workflowProgress ?? new WorkflowProgress();
      return WorkflowResult._fromChatResponse(chatResp, {
        scriptPath: prog.scriptPath || resolvedPath,
        script: prog.script,
        description: prog.description || effectiveDescription,
        output: prog.output,
        responseText,
      });
    } finally {
      if (tempPath) {
        try {
          fs.unlinkSync(tempPath);
        } catch {
          // ignore cleanup failure
        }
      }
    }
  }

  /**
   * `true` while the agent has an active started {@link Conversation}.
   */
  get isStarted(): boolean {
    return this._conversation !== null;
  }

  /**
   * Returns the active Layer 2 {@link Conversation} for direct turn/history inspection.
   *
   * @returns The started `Conversation` instance.
   * @throws `Error` if the agent has not been started yet.
   */
  get conversation(): Conversation {
    if (!this._conversation) {
      throw new Error("Agent session not started. Call await agent.start() or Agent.start(...).");
    }
    return this._conversation;
  }

  /**
   * Creates a {@link PromptQueueSession} bound to this started agent's conversation
   * so callers can enqueue multiple prompts to execute sequentially as turns inside
   * a single continuous multi-turn session.
   */
  createPromptQueue(options?: PromptQueueSessionOptions): PromptQueueSession {
    return PromptQueueSession.fromAgent(this, options);
  }

  /**
   * Active conversation identifier, or `null` when not started or unassigned.
   */
  get conversationId(): string | null {
    if (!this._conversation) return null;
    return this._conversation.conversationId || null;
  }

  /**
   * Sandbox availability status reported by the active conversation, or `null` if unavailable or unstarted.
   */
  get sandboxStatus(): SandboxStatus | null {
    if (!this._conversation) return null;
    return this._conversation.sandboxStatus;
  }
}
