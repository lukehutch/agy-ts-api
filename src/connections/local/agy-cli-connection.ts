/**
 * Direct TypeScript control of the installed `agy` CLI (v1.6.1+), exposing
 * documented CLI capabilities not yet present in `google-antigravity` Python SDK v0.1.24:
 *
 *  1. `AgyCliAgentConfig` / `AgyCliConnectionStrategy` / `AgyCliConnection`:
 *     Multi-turn streaming sessions via `agy --input-format stream-json --output-format stream-json`
 *     using cached Google Account OAuth, `--effort`, `--mode`, `--agent`, `--sandbox`,
 *     `--settings`, `--remote-agent`, `--project`, `--json-schema`, etc.
 *  2. `AgyAcpClient`:
 *     Bidirectional JSON-RPC 2.0 Agent Client Protocol client over `agy acp`.
 *  3. `AgyCliManager`:
 *     Typed control over `agy models`, `agy usage --json`, `agy conversations`,
 *     `agy server`, `agy mcp`, `agy plugin`, `agy agents`, `agy remote-control`,
 *     `agy login --status`, `agy logout`, and `~/.gemini/antigravity-cli/settings.json`.
 */

import { ChildProcess, execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { HookRunner } from "../../hooks/hook-runner.js";
import { allowAll } from "../../hooks/policy.js";
import type { ToolRunner } from "../../tools/tool-runner.js";
import {
  AntigravityCancelledError,
  AntigravityConnectionError,
  AntigravityExecutionError,
  CapabilitiesConfig,
  Content,
  ContentPrimitive,
  Step,
  StepSource,
  StepStatus,
  StepTarget,
  StepType,
  StopReason,
  ToolCall,
  UsageMetadata,
} from "../../types.js";
import {
  AgentConfig,
  AgentConfigInit,
  Connection,
  ConnectionStrategy,
  makeStepId,
} from "../connection.js";
import { AsyncEvent, AsyncQueue, CLOSE_SENTINEL, IDLE_SENTINEL } from "./event-processor.js";

const execFileAsync = promisify(execFile);

/** Execution permission mode passed via `agy --mode`. */
export type AgyExecutionMode = "default" | "accept-edits" | "auto" | "plan";

/** Reasoning effort level passed via `agy --effort`. */
export type AgyEffortLevel = "none" | "low" | "medium" | "high" | "xhigh" | "max";

/** Voice interaction preferences stored under `voice` in `agy` CLI settings. */
export interface AgyCliVoiceSettings {
  /** Voice session mode (`auto`, `live`, or `dictation`). */
  voiceMode?: "auto" | "live" | "dictation";
  /** Voice persona name. */
  voice?: string;
  /** Whether simultaneous full-duplex audio is enabled. */
  fullDuplex?: boolean;
  /** Output playback volume. */
  volume?: number;
  /** Output playback speed multiplier. */
  playbackSpeed?: number;
}

/** Multi-model orchestrator preferences stored under `orchestrator` in `agy` CLI settings. */
export interface AgyCliOrchestratorSettings {
  /** Model identifier used for planning stages. */
  planner?: string;
  /** Model identifier used for execution stages. */
  executor?: string;
}

/**
 * Schema for `agy` CLI configuration persisted in `~/.gemini/antigravity-cli/settings.json`
 * or overridden per-session via `--settings`.
 */
export interface AgyCliSettings {
  agentMode?: "" | "accept-edits" | "auto" | "plan";
  colorScheme?: string;
  toolPermission?: "request-review" | "proceed-in-sandbox" | "always-proceed" | "strict";
  artifactReviewPolicy?: "asks-for-review" | "agent-decides" | "always-proceed";
  notifications?: boolean;
  allowNonWorkspaceAccess?: boolean;
  enableTerminalSandbox?: boolean;
  useG1Credits?: boolean;
  verbosity?: "low" | "medium" | "high";
  usageIndicators?: Array<"context" | "quota" | "reset">;
  queuedMessages?: "queue" | "send-immediately";
  disableSlashCommands?: boolean;
  model?: string;
  modelProvider?: string;
  showThinking?: boolean;
  orchestrator?: AgyCliOrchestratorSettings;
  voice?: AgyCliVoiceSettings;
  [key: string]: unknown;
}

/**
 * Initialization options for {@link AgyCliAgentConfig}, extending {@link AgentConfigInit}
 * with `agy` CLI flags and subprocess launch settings.
 */
export interface AgyCliAgentConfigInit extends AgentConfigInit {
  /** Path or executable name of the `agy` CLI binary (defaults to `"agy"`). */
  binaryPath?: string;
  /** Working directory for the spawned `agy` process (defaults to first workspace or `process.cwd()`). */
  cwd?: string;
  /** Model override passed via `--model`. */
  model?: string | null;
  /** Reasoning effort override passed via `--effort`. */
  effort?: AgyEffortLevel | null;
  /** Execution permission mode passed via `--mode`. */
  mode?: AgyExecutionMode | null;
  /** Named custom agent profile passed via `--agent`. */
  agent?: string | null;
  /** Additional directories granted to the session via repeated `--add-dir` flags. */
  addDirs?: string[];
  /** Continue the most recent conversation (`--continue`). */
  continueMostRecent?: boolean;
  /** Bypass interactive tool permission prompts (`--dangerously-skip-permissions`). */
  dangerouslySkipPermissions?: boolean;
  /** Disable slash-command parsing in user prompts (`--disable-slash-commands`). */
  disableSlashCommands?: boolean;
  /** Enable OS terminal sandboxing (`--sandbox`). */
  sandbox?: boolean;
  /** Run without attaching to a background `agy` server (`--no-server`). */
  noServer?: boolean;
  /** Explicitly attach to the background `agy` server (`--server`). */
  attachServer?: boolean;
  /** Route execution to a remote agent (`--remote-agent`). */
  remoteAgent?: boolean;
  /** Enable remote-control integration (`--remote-control`). */
  remoteControl?: boolean;
  /** Project identifier passed via `--project`. */
  project?: string | null;
  /** Create a new project on launch (`--new-project`). */
  newProject?: boolean;
  /** Timeout specification passed via `--print-timeout`. */
  printTimeout?: string | null;
  /** Inline JSON settings override passed via `--settings`. */
  sessionSettings?: AgyCliSettings | null;
  /** Extra environment variables merged into `process.env` when spawning `agy`. */
  env?: Record<string, string> | null;
}

/**
 * {@link AgentConfig} implementation for driving a local `agy` CLI process over
 * bidirectional `stream-json` stdio.
 */
export class AgyCliAgentConfig extends AgentConfig {
  /** Path or command name of the `agy` binary. */
  binaryPath: string;
  /** Working directory in which `agy` is spawned. */
  cwd: string;
  /** Optional `--model` override. */
  model: string | null;
  /** Optional `--effort` override. */
  effort: AgyEffortLevel | null;
  /** Optional `--mode` override. */
  mode: AgyExecutionMode | null;
  /** Optional `--agent` profile name. */
  agent: string | null;
  /** Extra directories passed via `--add-dir`. */
  addDirs: string[];
  /** Whether to pass `--continue`. */
  continueMostRecent: boolean;
  /** Whether to pass `--dangerously-skip-permissions`. */
  dangerouslySkipPermissions: boolean;
  /** Whether to pass `--disable-slash-commands`. */
  disableSlashCommands: boolean;
  /** Whether to pass `--sandbox`. */
  sandbox: boolean;
  /** Whether to pass `--no-server`. */
  noServer: boolean;
  /** Whether to pass `--server`. */
  attachServer: boolean;
  /** Whether to pass `--remote-agent`. */
  remoteAgent: boolean;
  /** Whether to pass `--remote-control`. */
  remoteControl: boolean;
  /** Optional `--project` identifier. */
  project: string | null;
  /** Whether to pass `--new-project`. */
  newProject: boolean;
  /** Optional `--print-timeout` duration string. */
  printTimeout: string | null;
  /** Optional per-session settings object serialized to `--settings`. */
  sessionSettings: AgyCliSettings | null;
  /** Optional environment variable overrides merged when spawning the CLI process. */
  env: Record<string, string> | null;

  /**
   * Creates a new `AgyCliAgentConfig` with sensible CLI defaults.
   *
   * @param init - Configuration options.
   */
  constructor(init: AgyCliAgentConfigInit = {}) {
    super(init, {
      defaultCapabilities: () => new CapabilitiesConfig(),
      defaultPolicies: () => [allowAll()],
      defaultWorkspacesToCwd: true,
    });
    this.binaryPath = init.binaryPath ?? "agy";
    this.cwd = init.cwd ?? this.workspaces[0] ?? process.cwd();
    this.model = init.model ?? null;
    this.effort = init.effort ?? null;
    this.mode = init.mode ?? null;
    this.agent = init.agent ?? null;
    this.addDirs = init.addDirs ? [...init.addDirs] : [];
    this.continueMostRecent = init.continueMostRecent ?? false;
    this.dangerouslySkipPermissions = init.dangerouslySkipPermissions ?? false;
    this.disableSlashCommands = init.disableSlashCommands ?? false;
    this.sandbox = init.sandbox ?? false;
    this.noServer = init.noServer ?? false;
    this.attachServer = init.attachServer ?? false;
    this.remoteAgent = init.remoteAgent ?? false;
    this.remoteControl = init.remoteControl ?? false;
    this.project = init.project ?? null;
    this.newProject = init.newProject ?? false;
    this.printTimeout = init.printTimeout ?? null;
    this.sessionSettings = init.sessionSettings ? { ...init.sessionSettings } : null;
    this.env = init.env ? { ...init.env } : null;
  }

  /**
   * Builds the `argv` list for launching `agy` in bidirectional `stream-json` mode
   * based on the populated fields of this config.
   *
   * @returns Command-line arguments excluding the binary name itself.
   */
  buildCliArgs(): string[] {
    const args: string[] = [
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
    ];
    if (this.model) args.push("--model", this.model);
    if (this.effort) args.push("--effort", this.effort);
    if (this.mode && this.mode !== "default") args.push("--mode", this.mode);
    if (this.agent) args.push("--agent", this.agent);
    for (const dir of this.addDirs) {
      args.push("--add-dir", dir);
    }
    if (this.continueMostRecent) args.push("--continue");
    if (this.conversationId) args.push("--conversation", this.conversationId);
    if (this.dangerouslySkipPermissions) args.push("--dangerously-skip-permissions");
    if (this.disableSlashCommands) args.push("--disable-slash-commands");
    if (this.sandbox) args.push("--sandbox");
    if (this.noServer) args.push("--no-server");
    if (this.attachServer) args.push("--server");
    if (this.remoteAgent) args.push("--remote-agent");
    if (this.remoteControl) args.push("--remote-control");
    if (this.project) args.push("--project", this.project);
    if (this.newProject) args.push("--new-project");
    if (this.printTimeout) args.push("--print-timeout", this.printTimeout);
    if (this.responseSchema) args.push("--json-schema", this.responseSchema);
    if (this.sessionSettings) {
      args.push("--settings", JSON.stringify(this.sessionSettings));
    }
    return args;
  }

  /**
   * Returns a cloned `AgyCliAgentConfig` with the specified field overrides applied.
   *
   * @param updates - Key-value overrides for CLI or base {@link AgentConfig} fields.
   * @returns Cloned configuration instance.
   */
  clone(updates: Record<string, unknown> = {}): this {
    const next = new AgyCliAgentConfig({
      binaryPath: "binaryPath" in updates ? (updates.binaryPath as string) : this.binaryPath,
      cwd: "cwd" in updates ? (updates.cwd as string) : this.cwd,
      model: "model" in updates ? (updates.model as any) : this.model,
      effort: "effort" in updates ? (updates.effort as any) : this.effort,
      mode: "mode" in updates ? (updates.mode as any) : this.mode,
      agent: "agent" in updates ? (updates.agent as any) : this.agent,
      addDirs: "addDirs" in updates ? (updates.addDirs as string[]) : [...this.addDirs],
      continueMostRecent:
        "continueMostRecent" in updates
          ? Boolean(updates.continueMostRecent)
          : this.continueMostRecent,
      dangerouslySkipPermissions:
        "dangerouslySkipPermissions" in updates
          ? Boolean(updates.dangerouslySkipPermissions)
          : this.dangerouslySkipPermissions,
      disableSlashCommands:
        "disableSlashCommands" in updates
          ? Boolean(updates.disableSlashCommands)
          : this.disableSlashCommands,
      sandbox: "sandbox" in updates ? Boolean(updates.sandbox) : this.sandbox,
      noServer: "noServer" in updates ? Boolean(updates.noServer) : this.noServer,
      attachServer: "attachServer" in updates ? Boolean(updates.attachServer) : this.attachServer,
      remoteAgent: "remoteAgent" in updates ? Boolean(updates.remoteAgent) : this.remoteAgent,
      remoteControl:
        "remoteControl" in updates ? Boolean(updates.remoteControl) : this.remoteControl,
      project: "project" in updates ? (updates.project as any) : this.project,
      newProject: "newProject" in updates ? Boolean(updates.newProject) : this.newProject,
      printTimeout: "printTimeout" in updates ? (updates.printTimeout as any) : this.printTimeout,
      sessionSettings:
        "sessionSettings" in updates
          ? (updates.sessionSettings as any)
          : this.sessionSettings
            ? { ...this.sessionSettings }
            : null,
      env: "env" in updates ? (updates.env as any) : this.env ? { ...this.env } : null,
      systemInstructions:
        "systemInstructions" in updates
          ? (updates.systemInstructions as any)
          : this.systemInstructions,
      capabilities:
        "capabilities" in updates ? (updates.capabilities as any) : this.capabilities.clone(),
      tools: "tools" in updates ? (updates.tools as any) : [...this.tools],
      policies: "policies" in updates ? (updates.policies as any) : [...this.policies],
      hooks: "hooks" in updates ? (updates.hooks as any) : [...this.hooks],
      triggers: "triggers" in updates ? (updates.triggers as any) : [...this.triggers],
      workspaces: "workspaces" in updates ? (updates.workspaces as any) : [...this.workspaces],
      conversationId:
        "conversationId" in updates ? (updates.conversationId as any) : this.conversationId,
      responseSchema:
        "responseSchema" in updates ? (updates.responseSchema as any) : this.responseSchema,
    });
    return next as this;
  }

  /**
   * Instantiates an {@link AgyCliConnectionStrategy} bound to this configuration.
   *
   * @param _deps - Runtime runners supplied by the agent lifecycle (unused by CLI mode).
   * @returns Connection strategy managing the `agy` child process.
   */
  createStrategy(_deps: {
    toolRunner: ToolRunner;
    hookRunner: HookRunner;
  }): ConnectionStrategy {
    return new AgyCliConnectionStrategy(this);
  }
}

/** Flattens SDK {@link Content} (text, slash commands, media placeholders) into a CLI prompt string. */
function contentToCliText(prompt: Content | null): string {
  if (prompt === null) return "";
  if (typeof prompt === "string") return prompt;
  if (Array.isArray(prompt)) {
    return prompt
      .map((part: ContentPrimitive) => {
        if (typeof part === "string") return part;
        if ("name" in part) return `/${part.name}`;
        return part.description ? `[${part.mimeType}: ${part.description}]` : `[${part.mimeType}]`;
      })
      .join("\n");
  }
  const single = prompt as ContentPrimitive;
  if (typeof single === "string") return single;
  if ("name" in single) return `/${single.name}`;
  return single.description ? `[${single.mimeType}: ${single.description}]` : `[${single.mimeType}]`;
}

/** Converts an `agy` `stream-json` usage dictionary into an SDK {@link UsageMetadata} instance. */
function parseCliUsage(raw: Record<string, unknown> | undefined): UsageMetadata {
  if (!raw) return new UsageMetadata();
  const num = (k: string): number | null => {
    const v = raw[k];
    return typeof v === "number" ? v : null;
  };
  return new UsageMetadata({
    promptTokenCount: num("input_tokens"),
    cachedContentTokenCount: num("cache_read_tokens"),
    candidatesTokenCount: num("output_tokens"),
    thoughtsTokenCount: num("thinking_tokens"),
    totalTokenCount: num("total_tokens"),
  });
}

/** Item type buffered in {@link AgyCliConnection}'s internal step queue. */
type CliQueueItem = Step | Error | typeof IDLE_SENTINEL | null;

/**
 * {@link Connection} implementation backed by a persistent `agy --input-format stream-json --output-format stream-json`
 * child process, translating newline-delimited JSON events into SDK {@link Step} objects.
 */
export class AgyCliConnection extends Connection {
  private readonly proc: ChildProcess;
  private readonly stepQueue = new AsyncQueue<CliQueueItem>();
  private readonly _isIdle = new AsyncEvent(true);
  private _conversationId = "";
  private _cumulativeUsage = new UsageMetadata();
  private _stopReason: StopReason = StopReason.UNSPECIFIED;
  private _clientCancelled = false;
  private _disconnecting = false;
  private _stdoutBuffer = "";
  private readonly _stderrLines: string[] = [];
  private _accumulatedText = "";

  /**
   * Attaches stdout/stderr parsers and exit handling to an already-spawned `agy` child process.
   *
   * @param proc - Spawned `agy` process configured for `stream-json` I/O.
   */
  constructor(proc: ChildProcess) {
    super();
    this.proc = proc;

    this.proc.stdout?.on("data", (chunk: Buffer | string) => {
      this._stdoutBuffer += chunk.toString("utf8");
      const lines = this._stdoutBuffer.split(/\r?\n/);
      this._stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        this.handleStreamJsonLine(trimmed);
      }
    });

    this.proc.stderr?.on("data", (chunk: Buffer | string) => {
      for (const line of chunk.toString("utf8").split(/\r?\n/)) {
        if (!line) continue;
        this._stderrLines.push(line);
        if (this._stderrLines.length > 100) this._stderrLines.shift();
      }
    });

    this.proc.once("exit", (code) => {
      if (this._stdoutBuffer.trim()) {
        this.handleStreamJsonLine(this._stdoutBuffer.trim());
        this._stdoutBuffer = "";
      }
      if (!this._disconnecting && !this._isIdle.isSet() && code !== 0) {
        const stderrTail = this._stderrLines.join("\n") || "(no stderr output)";
        this.stepQueue.put(
          new AntigravityConnectionError(
            `agy CLI exited unexpectedly with code ${code}.\nStderr:\n${stderrTail}`,
          ),
        );
      }
      this._isIdle.set();
      this.stepQueue.put(CLOSE_SENTINEL);
    });
  }

  /** Parses one newline-delimited `stream-json` stdout frame (`init`, `step_update`, or `result`). */
  private handleStreamJsonLine(line: string): void {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const eventType = parsed.event as string | undefined;
    if (typeof parsed.conversation_id === "string" && parsed.conversation_id) {
      this._conversationId = parsed.conversation_id;
    }

    if (eventType === "init") {
      return;
    }

    if (eventType === "step_update") {
      const su = (parsed.step_update ?? {}) as Record<string, unknown>;
      const convId = (su.conversation_id as string | undefined) || this._conversationId;
      if (convId) this._conversationId = convId;
      const stepIdx = typeof su.step_index === "number" ? su.step_index : 0;
      const rawState = String(su.state ?? "ACTIVE").toUpperCase();
      const status =
        rawState === "DONE"
          ? StepStatus.DONE
          : rawState === "ERROR"
            ? StepStatus.ERROR
            : StepStatus.ACTIVE;
      const rawType = String(su.step_type ?? "");
      const textDelta = typeof su.text_delta === "string" ? su.text_delta : "";
      const thinkingDelta = typeof su.thinking_delta === "string" ? su.thinking_delta : "";
      if (textDelta) this._accumulatedText += textDelta;

      const toolCalls: ToolCall[] = [];
      let stepType = StepType.UNKNOWN;
      let source = StepSource.MODEL;
      let target = StepTarget.USER;
      let errorMsg = "";

      if (rawType === "user_input") {
        stepType = StepType.TEXT_RESPONSE;
        source = StepSource.USER;
        target = StepTarget.ENVIRONMENT;
      } else if (rawType === "agent_response") {
        stepType = StepType.TEXT_RESPONSE;
        source = StepSource.MODEL;
        target = StepTarget.USER;
      } else if (rawType === "thinking") {
        stepType = StepType.THINKING;
        source = StepSource.MODEL;
        target = StepTarget.USER;
      } else if (rawType === "tool") {
        stepType = StepType.TOOL_CALL;
        source = StepSource.MODEL;
        target = StepTarget.ENVIRONMENT;
        const toolInfo = (su.tool_info ?? {}) as Record<string, unknown>;
        const toolName = String(su.tool_name ?? toolInfo.name ?? "");
        if (toolName) {
          toolCalls.push(
            new ToolCall({
              id: makeStepId(convId, stepIdx),
              stepId: makeStepId(convId, stepIdx),
              name: toolName,
              args:
                toolInfo.parameters && typeof toolInfo.parameters === "object"
                  ? (toolInfo.parameters as Record<string, unknown>)
                  : {},
            }),
          );
        }
        const toolErr = toolInfo.error as { message?: string } | undefined;
        if (toolErr?.message) {
          errorMsg = toolErr.message;
        }
      } else if (rawType === "compaction") {
        stepType = StepType.COMPACTION;
        source = StepSource.SYSTEM;
      }

      if (su.usage && typeof su.usage === "object") {
        const stepUsage = parseCliUsage(su.usage as Record<string, unknown>);
        this._cumulativeUsage = this._cumulativeUsage.add(stepUsage);
      }

      this.stepQueue.put(
        new Step({
          id: makeStepId(convId, stepIdx),
          stepIndex: stepIdx,
          trajectoryId: convId,
          type: stepType,
          source,
          target,
          status,
          content: rawType === "agent_response" ? this._accumulatedText : "",
          contentDelta: textDelta,
          thinkingDelta,
          toolCalls,
          error: errorMsg,
          isCompleteResponse:
            rawType === "agent_response" && status === StepStatus.DONE && Boolean(this._accumulatedText),
        }),
      );
      return;
    }

    if (eventType === "result") {
      const res = (parsed.result ?? {}) as Record<string, unknown>;
      const convId = (res.conversation_id as string | undefined) || this._conversationId;
      if (convId) this._conversationId = convId;

      if (res.usage && typeof res.usage === "object") {
        this._cumulativeUsage = parseCliUsage(res.usage as Record<string, unknown>);
      }

      if (res.structured_output !== undefined) {
        this.stepQueue.put(
          new Step({
            id: makeStepId(convId, 999999),
            trajectoryId: convId,
            type: StepType.FINISH,
            source: StepSource.MODEL,
            target: StepTarget.USER,
            status: StepStatus.DONE,
            structuredOutput: res.structured_output,
          }),
        );
      }

      const resStatus = String(res.status ?? "SUCCESS").toUpperCase();
      if (resStatus !== "SUCCESS") {
        const errText = String(res.error ?? `agy CLI turn finished with status ${resStatus}`);
        if (errText.toLowerCase().includes("quota")) {
          this._stopReason = StopReason.QUOTA_EXHAUSTED;
        }
        this.stepQueue.put(new AntigravityExecutionError(errText));
      } else if (typeof res.response === "string" && res.response && !this._accumulatedText) {
        this.stepQueue.put(
          new Step({
            id: makeStepId(convId, 1),
            stepIndex: 1,
            trajectoryId: convId,
            type: StepType.TEXT_RESPONSE,
            source: StepSource.MODEL,
            target: StepTarget.USER,
            status: StepStatus.DONE,
            content: res.response,
            contentDelta: res.response,
            isCompleteResponse: true,
          }),
        );
      }

      this._isIdle.set();
      this.stepQueue.put(IDLE_SENTINEL);
    }
  }

  /** Whether the CLI session is idle and ready for the next turn. */
  override get isIdle(): boolean {
    return this._isIdle.isSet();
  }

  /** Active conversation ID reported by `agy` events (empty until initialized). */
  override get conversationId(): string {
    return this._conversationId;
  }

  /** Cumulative token {@link UsageMetadata} observed across turns in this session. */
  override get cumulativeUsage(): UsageMetadata {
    return this._cumulativeUsage;
  }

  /** {@link StopReason} inferred for the most recent turn. */
  override get _lastTurnStopReason(): StopReason {
    return this._stopReason;
  }

  /**
   * Sends a user prompt as a `stream-json` `user` event over the CLI's `stdin`.
   *
   * @param prompt - SDK {@link Content} to flatten and send, or `null` for an empty turn.
   * @throws {AntigravityConnectionError} When the CLI `stdin` stream is closed or destroyed.
   */
  async send(prompt: Content | null): Promise<void> {
    if (!this.proc.stdin || this.proc.stdin.destroyed) {
      throw new AntigravityConnectionError("agy CLI stdin is closed.");
    }
    this._clientCancelled = false;
    this._accumulatedText = "";
    this._stopReason = StopReason.UNSPECIFIED;
    this._isIdle.clear();
    this.stepQueue.drain();

    const text = contentToCliText(prompt);
    const payload = JSON.stringify({
      event: "user",
      message: { content: text },
    });
    await new Promise<void>((resolve, reject) => {
      this.proc.stdin!.write(`${payload}\n`, (err) => (err ? reject(err) : resolve()));
    });
  }

  /**
   * Streams {@link Step} objects produced during the current turn until the session
   * returns to idle or the process exits.
   *
   * @returns Async iterator yielding streaming {@link Step} snapshots.
   * @throws {AntigravityCancelledError} When the turn was cancelled via {@link cancel}.
   * @throws {AntigravityConnectionError} When the CLI exits unexpectedly during an active turn.
   * @throws {AntigravityExecutionError} When the CLI emits a non-`SUCCESS` `result` event.
   */
  async *receiveSteps(): AsyncIterableIterator<Step> {
    while (true) {
      if (this.isIdle && this.stepQueue.empty()) {
        if (this._clientCancelled) {
          throw new AntigravityCancelledError();
        }
        return;
      }
      const item = await this.stepQueue.get();
      if (item instanceof Error) throw item;
      if (item === IDLE_SENTINEL) continue;
      if (item === CLOSE_SENTINEL) {
        if (this._clientCancelled) throw new AntigravityCancelledError();
        return;
      }
      yield item;
    }
  }

  /**
   * Interrupts the active CLI turn with `SIGINT` and wakes awaiting {@link receiveSteps} iterators.
   */
  override async cancel(): Promise<void> {
    this._clientCancelled = true;
    try {
      this.proc.kill("SIGINT");
    } catch {
      // ignore
    }
    this._isIdle.set();
    this.stepQueue.put(IDLE_SENTINEL);
  }

  /**
   * Waits until the CLI session returns to the idle state and drains any leftover queued steps.
   */
  override async waitForIdle(): Promise<void> {
    await this._isIdle.wait();
    this.stepQueue.drain();
  }

  /**
   * Delivers an automated trigger notification as a standard user message over `stdin`.
   *
   * @param content - Trigger text to send to the running CLI session.
   */
  async sendTriggerNotification(content: string): Promise<void> {
    await this.send(content);
  }

  /**
   * Gracefully closes `stdin` and waits up to 2 seconds for the `agy` process to exit
   * before sending `SIGTERM`.
   */
  override async disconnect(): Promise<void> {
    this._disconnecting = true;
    try {
      this.proc.stdin?.end();
    } catch {
      // ignore
    }
    if (this.proc.exitCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            this.proc.kill("SIGTERM");
          } catch {
            // ignore
          }
          resolve();
        }, 2000);
        this.proc.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }
}

/**
 * {@link ConnectionStrategy} that spawns and manages the lifecycle of an `agy` CLI subprocess
 * and exposes its {@link AgyCliConnection}.
 */
export class AgyCliConnectionStrategy extends ConnectionStrategy {
  private readonly config: AgyCliAgentConfig;
  private connection: AgyCliConnection | null = null;

  /**
   * Creates a new `AgyCliConnectionStrategy`.
   *
   * @param config - CLI agent configuration controlling binary path, arguments, cwd, and env.
   */
  constructor(config: AgyCliAgentConfig) {
    super();
    this.config = config;
  }

  /**
   * Spawns the configured `agy` CLI process and initializes the {@link AgyCliConnection}.
   */
  async start(): Promise<void> {
    const args = this.config.buildCliArgs();
    const env = this.config.env ? { ...process.env, ...this.config.env } : process.env;
    const proc = spawn(this.config.binaryPath, args, {
      cwd: this.config.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.connection = new AgyCliConnection(proc);
  }

  /**
   * Returns the active {@link AgyCliConnection} created by {@link start}.
   *
   * @returns Active CLI connection.
   * @throws {Error} When called before {@link start} or after {@link close}.
   */
  connect(): AgyCliConnection {
    if (!this.connection) {
      throw new Error("AgyCliConnectionStrategy has not been started.");
    }
    return this.connection;
  }

  /**
   * Disconnects the active {@link AgyCliConnection} and releases the subprocess reference.
   */
  async close(): Promise<void> {
    if (this.connection) {
      const conn = this.connection;
      this.connection = null;
      await conn.disconnect();
    }
  }
}

// =============================================================================
// Agent Client Protocol (`agy acp`) JSON-RPC 2.0 Client
// =============================================================================

/**
 * JSON-RPC 2.0 message frame exchanged over stdio with `agy acp`.
 */
export interface AcpJsonRpcMessage {
  /** Protocol version discriminator (always `"2.0"`). */
  jsonrpc: "2.0";
  /** Request/response correlation identifier (omitted for notifications). */
  id?: number | string;
  /** RPC method name (present on requests and notifications). */
  method?: string;
  /** Method parameters object. */
  params?: Record<string, unknown>;
  /** Successful response payload. */
  result?: unknown;
  /** JSON-RPC error object returned on failure. */
  error?: { code: number; message: string; data?: unknown };
}

/**
 * Configuration and callback options for {@link AgyAcpClient}.
 */
export interface AgyAcpClientOptions {
  /** Path or command name of the `agy` binary (defaults to `"agy"`). */
  binaryPath?: string;
  /** Working directory for the spawned `agy acp --stdio` process. */
  cwd?: string;
  /** Additional workspace directories passed via `--add-dir`. */
  addDirs?: string[];
  /** Named custom agent passed via `--agent`. */
  agent?: string;
  /** Bypass tool permission checks (`--dangerously-skip-permissions`). */
  dangerouslySkipPermissions?: boolean;
  /** Enable terminal sandboxing (`--sandbox`). */
  sandbox?: boolean;
  /** Spawn a dedicated backend process per ACP session (`--process-per-session`). */
  processPerSession?: boolean;
  /** Extra environment variables merged into `process.env`. */
  env?: Record<string, string>;
  /** Callback invoked on server-to-client JSON-RPC notifications. */
  onNotification?: (method: string, params: Record<string, unknown>) => void;
  /** Handler invoked on server-initiated JSON-RPC requests (for example, permission prompts). */
  onServerRequest?: (
    method: string,
    params: Record<string, unknown>,
  ) => Promise<unknown> | unknown;
}

/**
 * Bidirectional JSON-RPC 2.0 stdio client for `agy acp` (Agent Client Protocol).
 */
export class AgyAcpClient {
  private readonly options: AgyAcpClientOptions;
  private proc: ChildProcess | null = null;
  private nextId = 1;
  private buffer = "";
  private readonly pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();

  /**
   * Creates a new `AgyAcpClient` without spawning the subprocess yet.
   *
   * @param options - Subprocess launch options and notification/request callbacks.
   */
  constructor(options: AgyAcpClientOptions = {}) {
    this.options = options;
  }

  /**
   * Spawns `agy acp --stdio` and wires up JSON-RPC stdout framing and exit cleanup.
   */
  async start(): Promise<void> {
    const args = ["acp", "--stdio"];
    if (this.options.agent) args.push("--agent", this.options.agent);
    for (const dir of this.options.addDirs ?? []) {
      args.push("--add-dir", dir);
    }
    if (this.options.dangerouslySkipPermissions) {
      args.push("--dangerously-skip-permissions");
    }
    if (this.options.sandbox) args.push("--sandbox");
    if (this.options.processPerSession) args.push("--process-per-session");

    this.proc = spawn(this.options.binaryPath ?? "agy", args, {
      cwd: this.options.cwd ?? process.cwd(),
      env: this.options.env ? { ...process.env, ...this.options.env } : process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.proc.stdout?.on("data", (chunk: Buffer | string) => {
      this.buffer += chunk.toString("utf8");
      const lines = this.buffer.split(/\r?\n/);
      this.buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        this.handleLine(trimmed);
      }
    });

    this.proc.once("exit", (code) => {
      for (const [, waiter] of this.pending) {
        waiter.reject(new AntigravityConnectionError(`agy acp exited (code ${code})`));
      }
      this.pending.clear();
    });
  }

  /** Routes a single JSON-RPC line as a response, server-initiated request, or notification. */
  private handleLine(line: string): void {
    let msg: AcpJsonRpcMessage;
    try {
      msg = JSON.parse(line) as AcpJsonRpcMessage;
    } catch {
      return;
    }

    if (msg.id !== undefined && msg.method === undefined) {
      const waiter = this.pending.get(Number(msg.id));
      if (waiter) {
        this.pending.delete(Number(msg.id));
        if (msg.error) {
          waiter.reject(new Error(`ACP error ${msg.error.code}: ${msg.error.message}`));
        } else {
          waiter.resolve(msg.result);
        }
      }
      return;
    }

    if (msg.method && msg.id !== undefined) {
      // Server-initiated request (e.g., session/request_permission)
      Promise.resolve(
        this.options.onServerRequest
          ? this.options.onServerRequest(msg.method, msg.params ?? {})
          : { outcome: { outcome: "cancelled" } },
      )
        .then((result) => {
          this.writeMessage({ jsonrpc: "2.0", id: msg.id, result });
        })
        .catch((err) => {
          this.writeMessage({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
          });
        });
      return;
    }

    if (msg.method) {
      this.options.onNotification?.(msg.method, msg.params ?? {});
    }
  }

  /** Serializes and writes one newline-delimited JSON-RPC frame to the ACP process stdin. */
  private writeMessage(msg: AcpJsonRpcMessage): void {
    if (!this.proc?.stdin || this.proc.stdin.destroyed) {
      throw new AntigravityConnectionError("ACP stdin is closed.");
    }
    this.proc.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  /**
   * Sends a JSON-RPC 2.0 request and resolves with the server's `result` payload.
   *
   * @typeParam T - Expected response payload type.
   * @param method - ACP RPC method name.
   * @param params - Method parameter dictionary.
   * @returns Promise resolving to the response `result`.
   * @throws {AntigravityConnectionError} When ACP stdin is closed or the process exits before replying.
   * @throws {Error} When the server responds with a JSON-RPC `error` object.
   */
  request<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
      });
      try {
        this.writeMessage({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /**
   * Sends a one-way JSON-RPC 2.0 notification (no response expected).
   *
   * @param method - ACP notification method name.
   * @param params - Notification parameter dictionary.
   * @throws {AntigravityConnectionError} When ACP stdin is closed.
   */
  notify(method: string, params: Record<string, unknown> = {}): void {
    this.writeMessage({ jsonrpc: "2.0", method, params });
  }

  /**
   * Performs the ACP `initialize` protocol version 1 handshake.
   *
   * @param clientInfo - Client name and version metadata advertised to `agy acp`.
   * @returns Server initialization response payload.
   */
  async initialize(clientInfo = { name: "@lukehutch/agy-ts-api", version: "0.1.24" }): Promise<unknown> {
    return await this.request("initialize", {
      protocolVersion: 1,
      clientInfo,
      clientCapabilities: {},
    });
  }

  /**
   * Opens a new ACP conversation session via `session/new`.
   *
   * @param cwd - Working directory for the new session.
   * @param mcpServers - Optional list of MCP server specifications attached to the session.
   * @returns Server `session/new` response (typically containing `sessionId`).
   */
  async newSession(cwd = process.cwd(), mcpServers: unknown[] = []): Promise<unknown> {
    return await this.request("session/new", { cwd, mcpServers });
  }

  /**
   * Sends a text prompt to an existing ACP session via `session/prompt`.
   *
   * @param sessionId - Target ACP session identifier.
   * @param text - Prompt text to submit.
   * @returns Server `session/prompt` response.
   */
  async prompt(sessionId: string, text: string): Promise<unknown> {
    return await this.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text }],
    });
  }

  /**
   * Forks an existing ACP session into a new branch via `session/fork`.
   *
   * @param sessionId - Source ACP session identifier to fork.
   * @param cwd - Working directory for the forked session.
   * @returns Server `session/fork` response.
   */
  async forkSession(sessionId: string, cwd = process.cwd()): Promise<unknown> {
    return await this.request("session/fork", { sessionId, cwd });
  }

  /**
   * Sends a `session/cancel` notification to abort an in-flight ACP turn.
   *
   * @param sessionId - Target ACP session identifier.
   */
  cancelSession(sessionId: string): void {
    this.notify("session/cancel", { sessionId });
  }

  /**
   * Closes stdin and terminates the underlying `agy acp` subprocess with `SIGTERM`.
   */
  async close(): Promise<void> {
    if (!this.proc) return;
    const p = this.proc;
    this.proc = null;
    try {
      p.stdin?.end();
      p.kill("SIGTERM");
    } catch {
      // ignore
    }
  }
}

// =============================================================================
// AgyCliManager: Documented CLI Management Subcommands & Settings
// =============================================================================

/**
 * Captured output and exit status from invoking an `agy` management subcommand.
 */
export interface AgyCliCommandResult {
  /** Standard output captured from the subprocess. */
  stdout: string;
  /** Standard error (or spawn error message) captured from the subprocess. */
  stderr: string;
  /** Numeric process exit code (`0` on success). */
  exitCode: number;
}

/**
 * High-level wrapper around `agy` CLI management subcommands (auth, models, usage,
 * conversations, background server, MCP, plugins, remote-control) and atomic reads/writes
 * of `settings.json`.
 */
export class AgyCliManager {
  /** Path or command name of the `agy` binary. */
  readonly binaryPath: string;
  /** Filesystem path to the `agy` JSON settings file. */
  readonly settingsPath: string;

  /**
   * Creates a new `AgyCliManager`.
   *
   * @param options - Optional overrides for `binaryPath` (defaults to `"agy"`) and `settingsPath` (defaults to `~/.gemini/antigravity-cli/settings.json`).
   */
  constructor(options?: { binaryPath?: string; settingsPath?: string }) {
    this.binaryPath = options?.binaryPath ?? "agy";
    this.settingsPath =
      options?.settingsPath ??
      path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json");
  }

  /**
   * Executes the `agy` binary with arbitrary arguments and captures stdout, stderr, and exit code
   * without throwing on non-zero exit statuses.
   *
   * @param args - Command-line arguments passed to `agy`.
   * @param options - Optional working directory, merged environment variables, and timeout in ms (default `30_000`).
   * @returns Captured {@link AgyCliCommandResult}.
   */
  async exec(
    args: string[],
    options?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number },
  ): Promise<AgyCliCommandResult> {
    try {
      const { stdout, stderr } = await execFileAsync(this.binaryPath, args, {
        cwd: options?.cwd,
        env: options?.env ? { ...process.env, ...options.env } : process.env,
        timeout: options?.timeoutMs ?? 30_000,
        maxBuffer: 10 * 1024 * 1024,
      });
      return { stdout, stderr, exitCode: 0 };
    } catch (err: any) {
      return {
        stdout: String(err?.stdout ?? ""),
        stderr: String(err?.stderr ?? err?.message ?? ""),
        exitCode: typeof err?.code === "number" ? err.code : 1,
      };
    }
  }

  /**
   * Queries the installed `agy` CLI version via `agy --version`.
   *
   * @returns Trimmed version output string.
   */
  async version(): Promise<string> {
    const res = await this.exec(["--version"]);
    return res.stdout.trim();
  }

  /**
   * Checks whether the `agy` CLI currently has a valid authenticated session (`agy login --status`).
   *
   * @returns `true` if `login --status` exits with code `0`; otherwise `false`.
   */
  async isLoggedIn(): Promise<boolean> {
    const res = await this.exec(["login", "--status"]);
    return res.exitCode === 0;
  }

  /**
   * Signs out of the cached `agy` account via `agy logout`.
   *
   * @returns Command output and exit code.
   */
  async logout(): Promise<AgyCliCommandResult> {
    return await this.exec(["logout"]);
  }

  /**
   * Lists available models reported by `agy models`.
   *
   * @returns Non-empty trimmed output lines.
   */
  async listModels(): Promise<string[]> {
    const res = await this.exec(["models"]);
    return res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  }

  /**
   * Retrieves account quota and usage metrics as JSON via `agy usage --json`.
   *
   * @returns Parsed JSON usage dictionary.
   * @throws {Error} When the command returns empty output or invalid JSON.
   */
  async getUsage(): Promise<Record<string, unknown>> {
    const res = await this.exec(["usage", "--json"]);
    if (!res.stdout.trim()) {
      throw new Error(res.stderr || "agy usage --json returned empty output");
    }
    return JSON.parse(res.stdout) as Record<string, unknown>;
  }

  /**
   * Lists available custom agent definitions reported by `agy agents`.
   *
   * @returns Non-empty trimmed output lines.
   */
  async listAgents(): Promise<string[]> {
    const res = await this.exec(["agents"]);
    return res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  }

  /**
   * Lists stored CLI conversations via `agy conversations list`.
   *
   * @returns Command output and exit code.
   */
  async listConversations(): Promise<AgyCliCommandResult> {
    return await this.exec(["conversations", "list"]);
  }

  /**
   * Cleans stored CLI conversations via `agy conversations clean`.
   *
   * @param extraArgs - Additional flags forwarded after `conversations clean`.
   * @returns Command output and exit code.
   */
  async cleanConversations(extraArgs: string[] = []): Promise<AgyCliCommandResult> {
    return await this.exec(["conversations", "clean", ...extraArgs]);
  }

  /**
   * Compacts stored CLI conversations via `agy conversations compact`.
   *
   * @param extraArgs - Additional flags forwarded after `conversations compact`.
   * @returns Command output and exit code.
   */
  async compactConversations(extraArgs: string[] = []): Promise<AgyCliCommandResult> {
    return await this.exec(["conversations", "compact", ...extraArgs]);
  }

  /**
   * Checks the status of the background `agy` server via `agy server status`.
   *
   * @returns Command output and exit code.
   */
  async serverStatus(): Promise<AgyCliCommandResult> {
    return await this.exec(["server", "status"]);
  }

  /**
   * Starts the background `agy` server via `agy server start`.
   *
   * @returns Command output and exit code.
   */
  async serverStart(): Promise<AgyCliCommandResult> {
    return await this.exec(["server", "start"]);
  }

  /**
   * Stops the background `agy` server via `agy server stop`.
   *
   * @returns Command output and exit code.
   */
  async serverStop(): Promise<AgyCliCommandResult> {
    return await this.exec(["server", "stop"]);
  }

  /**
   * Restarts the background `agy` server via `agy server restart`.
   *
   * @param options - Optional `--wait` and `--force` flags.
   * @returns Command output and exit code.
   */
  async serverRestart(options?: { wait?: boolean; force?: boolean }): Promise<AgyCliCommandResult> {
    const args = ["server", "restart"];
    if (options?.wait) args.push("--wait");
    if (options?.force) args.push("--force");
    return await this.exec(args);
  }

  /**
   * Lists configured MCP servers via `agy mcp list`.
   *
   * @returns Command output and exit code.
   */
  async listMcpServers(): Promise<AgyCliCommandResult> {
    return await this.exec(["mcp", "list"]);
  }

  /**
   * Lists installed CLI plugins via `agy plugin list --json`.
   *
   * @returns Parsed JSON plugin list, or the raw `stdout` string if output is not valid JSON.
   */
  async listPlugins(): Promise<unknown> {
    const res = await this.exec(["plugin", "list", "--json"]);
    try {
      return JSON.parse(res.stdout);
    } catch {
      return res.stdout;
    }
  }

  /**
   * Checks the remote-control daemon status via `agy remote-control status`.
   *
   * @returns Command output and exit code.
   */
  async remoteControlStatus(): Promise<AgyCliCommandResult> {
    return await this.exec(["remote-control", "status"]);
  }

  /**
   * Starts remote-control mode via `agy remote-control start`.
   *
   * @returns Command output and exit code.
   */
  async remoteControlStart(): Promise<AgyCliCommandResult> {
    return await this.exec(["remote-control", "start"]);
  }

  /**
   * Stops remote-control mode via `agy remote-control stop`.
   *
   * @returns Command output and exit code.
   */
  async remoteControlStop(): Promise<AgyCliCommandResult> {
    return await this.exec(["remote-control", "stop"]);
  }

  /**
   * Reads and parses {@link settingsPath} from disk, returning `{}` if the file does not exist.
   *
   * @returns Parsed {@link AgyCliSettings} object.
   * @throws {SyntaxError} When an existing settings file contains invalid JSON.
   */
  readSettings(): AgyCliSettings {
    if (!fs.existsSync(this.settingsPath)) {
      return {};
    }
    return JSON.parse(fs.readFileSync(this.settingsPath, "utf8")) as AgyCliSettings;
  }

  /**
   * Merges `patch` (shallowly at top level and nested `voice`/`orchestrator` sub-objects)
   * into {@link settingsPath} using an atomic write-and-rename via a temporary file.
   *
   * @param patch - Partial settings fields to merge with the existing settings file.
   * @returns The resulting merged {@link AgyCliSettings} written to disk.
   */
  updateSettings(patch: Partial<AgyCliSettings>): AgyCliSettings {
    const current = this.readSettings();
    const merged: AgyCliSettings = {
      ...current,
      ...patch,
      ...(patch.voice ? { voice: { ...current.voice, ...patch.voice } } : {}),
      ...(patch.orchestrator
        ? { orchestrator: { ...current.orchestrator, ...patch.orchestrator } }
        : {}),
    };
    fs.mkdirSync(path.dirname(this.settingsPath), { recursive: true });
    const tmp = `${this.settingsPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, this.settingsPath);
    return merged;
  }
}
