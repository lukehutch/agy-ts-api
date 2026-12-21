/**
 * Local connection and connection strategy communicating with the Go-based
 * `localharness` binary over length-prefixed binary protobuf (stdio) and
 * ProtoJSON WebSocket frames.
 *
 * Port of `google.antigravity.connections.local.local_connection` (v0.1.24).
 */

import { ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { HookRunner } from "../../hooks/hook-runner.js";
import { Policy, toPolicyConfigProto } from "../../hooks/policy.js";
import {
  GeminiAPIEndpoint,
  GeminiModelOptions,
  ModelTarget,
  ModelType,
  VertexEndpoint,
} from "../../models.js";
import { RegisteredTool, ToolRunner, isRegisteredTool } from "../../tools/tool-runner.js";
import {
  AgentBehavior,
  AntigravityCancelledError,
  AntigravityConnectionError,
  AntigravityExecutionError,
  AntigravityValidationError,
  BudgetConfig,
  BuiltinTools,
  CapabilitiesConfig,
  CompactionConfig,
  Content,
  ContentPrimitive,
  CustomSystemInstructions,
  InlineSkill,
  McpServerConfig,
  McpStdioServer,
  McpStreamableHttpServer,
  RetryConfig,
  SandboxStatus,
  SessionContinuationMode,
  SlashCommand,
  Step,
  StepSource,
  StepStatus,
  StopReason,
  SubagentCapabilities,
  SubagentConfig,
  SubagentSkillsConfig,
  SystemInstructionSection,
  SystemInstructions,
  TemplatedSystemInstructions,
  ToolOutputTruncationConfig,
  UsageMetadata,
  isMediaPrimitive,
} from "../../types.js";
import {
  Connection,
  ConnectionStrategy,
  DebugConfig,
  normalizeWorkspacePaths,
  resolveActiveTools,
} from "../connection.js";
import {
  BaseLocalEventProcessor,
  CLOSE_SENTINEL,
  IDLE_SENTINEL,
  LocalConnectionStep,
  LocalHarnessEventProcessor,
  parseInitializeResponse,
} from "./event-processor.js";
import { callableToFunctionToolDict } from "./interactions-config-converter.js";
import {
  LocalAgentConfig,
  registerLocalStrategyFactory,
} from "./local-connection-config.js";
import {
  WireAgentBehavior,
  WireBudgetConfig,
  WireCompactionConfig,
  WireCustomAgent,
  WireGeminiModelOptions,
  WireHarnessConfig,
  WireHarnessSideTools,
  WireInitializeConversationEvent,
  WireInputEvent,
  WireLifecycleHook,
  WireMcpServerConfig,
  WireModelConfig,
  WireModelType,
  WireOutputEvent,
  WireRetryConfig,
  WireRunCommandToolConfig,
  WireSessionContinuationMode,
  WireSubagentSkillsConfig,
  WireSystemInstructions,
  WireToolOutputTruncation,
  WireToolProto,
  WireUserInputPart,
  decodeOutputConfig,
  encodeInputConfig,
  frameBinaryMessage,
} from "./proto-wire.js";

const SDK_VERSION = "0.1.24";
const HARNESS_PATH_ENV_VAR = "ANTIGRAVITY_HARNESS_PATH";
const GEMINI_BASE_URL_ENV_VAR = "GOOGLE_GEMINI_BASE_URL";
const MAX_WEBSOCKET_CONNECT_RETRIES = 5;
const PROCESS_WAIT_TIMEOUT_MS = 180_000;

// =============================================================================
// ProtoJSON Conversion Builders
// =============================================================================

/**
 * Converts an SDK {@link SessionContinuationMode} into its ProtoJSON wire enum string.
 *
 * @param mode - Session continuation mode, or nullish.
 * @returns Wire enum string, or `undefined` when unset/unrecognized.
 */
export function toProtoSessionContinuationMode(
  mode: SessionContinuationMode | null | undefined,
): WireSessionContinuationMode | undefined {
  switch (mode) {
    case SessionContinuationMode.RESUME:
      return "RESUME";
    case SessionContinuationMode.CREATE_OR_RESUME:
      return "CREATE_OR_RESUME";
    case SessionContinuationMode.CREATE_ONLY:
      return "CREATE_ONLY";
    default:
      return undefined;
  }
}

/**
 * Converts an SDK {@link AgentBehavior} enum into its ProtoJSON wire enum string,
 * defaulting to `"AGENT_BEHAVIOR_AUTONOMOUS"` when unset.
 *
 * @param behavior - Agent behavior mode, or nullish.
 * @returns Wire {@link WireAgentBehavior} enum string.
 */
export function toProtoAgentBehavior(
  behavior: AgentBehavior | null | undefined,
): WireAgentBehavior {
  switch (behavior) {
    case AgentBehavior.INTERACTIVE:
      return "AGENT_BEHAVIOR_INTERACTIVE";
    case AgentBehavior.MINIMAL:
      return "AGENT_BEHAVIOR_MINIMAL";
    case AgentBehavior.AUTONOMOUS:
    default:
      return "AGENT_BEHAVIOR_AUTONOMOUS";
  }
}

/**
 * Converts an SDK {@link ModelType} (`TEXT` or `IMAGE`) into its ProtoJSON wire enum string.
 *
 * @param modelType - SDK model capability type.
 * @returns Wire {@link WireModelType} enum string (`"MODEL_TYPE_UNSPECIFIED"` if unrecognized).
 */
export function toProtoModelType(modelType: ModelType): WireModelType {
  if (modelType === ModelType.TEXT) return "MODEL_TYPE_TEXT";
  if (modelType === ModelType.IMAGE) return "MODEL_TYPE_IMAGE";
  return "MODEL_TYPE_UNSPECIFIED";
}

/**
 * Converts {@link CompactionConfig} (or a legacy explicit
 * `CapabilitiesConfig.compactionThreshold`) into both the modern
 * {@link WireCompactionConfig} proto object and the legacy integer threshold.
 *
 * @param compactionConfig - Explicit compaction configuration, if provided.
 * @param capabilities - Capabilities config checked for legacy `compactionThreshold` fallback.
 * @returns Tuple `[wireCompactionConfig, legacyThresholdTokens]`.
 */
export function toProtoCompactionConfig(
  compactionConfig: CompactionConfig | null | undefined,
  capabilities: CapabilitiesConfig | null | undefined,
): [WireCompactionConfig | undefined, number] {
  let effective = compactionConfig ?? null;
  if (effective === null && capabilities) {
    const legacy = capabilities._getExplicitCompactionThreshold();
    if (legacy !== null) {
      effective = new CompactionConfig({ tokenThreshold: legacy });
    }
  }
  if (!effective) return [undefined, 0];
  const threshold = effective.tokenThreshold ?? 0;
  return [{ tokenThreshold: threshold }, threshold];
}

/**
 * Converts {@link GeminiModelOptions} into a ProtoJSON {@link WireGeminiModelOptions} object,
 * omitting unset optional fields.
 *
 * @param options - Gemini model generation options, or nullish.
 * @returns Wire options payload (empty object when `options` is nullish or has no fields set).
 */
export function buildGeminiOptionsProto(
  options: GeminiModelOptions | null | undefined,
): WireGeminiModelOptions {
  const out: WireGeminiModelOptions = {};
  if (!options) return out;
  if (options.thinkingLevel) out.thinkingLevel = options.thinkingLevel;
  if (options.serviceTier) out.serviceTier = options.serviceTier;
  if (options.maxOutputTokens !== null) out.maxOutputTokens = options.maxOutputTokens;
  return out;
}

/**
 * Converts a {@link RetryConfig} into a ProtoJSON {@link WireRetryConfig},
 * returning `undefined` when no retry subfields are configured.
 *
 * @param config - SDK retry configuration, or nullish.
 * @returns Wire retry config, or `undefined` if empty/unset.
 */
export function buildRetryConfigProto(
  config: RetryConfig | null | undefined,
): WireRetryConfig | undefined {
  if (!config) return undefined;
  const out: WireRetryConfig = {};
  if (config.apiRetry) {
    const api: NonNullable<WireRetryConfig["apiRetry"]> = {};
    if (config.apiRetry.maxRetries !== null) api.maxRetries = config.apiRetry.maxRetries;
    if (config.apiRetry.initialSleepDurationMs !== null) {
      api.initialSleepDurationMs = config.apiRetry.initialSleepDurationMs;
    }
    if (config.apiRetry.exponentialMultiplier !== null) {
      api.exponentialMultiplier = config.apiRetry.exponentialMultiplier;
    }
    if (config.apiRetry.jitterRange !== null) api.jitterRange = config.apiRetry.jitterRange;
    if (Object.keys(api).length > 0) out.apiRetry = api;
  }
  if (config.modelOutputRetry && config.modelOutputRetry.maxRetries !== null) {
    out.modelOutputRetry = { maxRetries: config.modelOutputRetry.maxRetries };
  }
  return out.apiRetry || out.modelOutputRetry ? out : undefined;
}

/**
 * Converts a {@link BudgetConfig} into a ProtoJSON {@link WireBudgetConfig}
 * (encoding 64-bit token ceilings as decimal strings), returning `undefined`
 * when no budget limits are active.
 *
 * @param config - SDK budget configuration, or nullish.
 * @returns Wire budget config, or `undefined` if no limits are set.
 */
export function buildBudgetConfigProto(
  config: BudgetConfig | null | undefined,
): WireBudgetConfig | undefined {
  if (!config) return undefined;
  const hasLimits =
    config.maxModelCalls !== null ||
    config.maxToolCalls !== null ||
    config.maxInputTokens !== null ||
    config.maxOutputTokens !== null ||
    config.maxTotalTokens !== null;
  if (!hasLimits) return undefined;

  const out: WireBudgetConfig = {
    scope:
      config.scope === "FORWARD_LOOKING"
        ? "BUDGET_SCOPE_FORWARD_LOOKING"
        : "BUDGET_SCOPE_LIFETIME",
  };
  if (config.maxModelCalls !== null) out.maxModelCalls = config.maxModelCalls;
  if (config.maxToolCalls !== null) out.maxToolCalls = config.maxToolCalls;
  if (config.maxInputTokens !== null) out.maxInputTokens = String(config.maxInputTokens);
  if (config.maxOutputTokens !== null) out.maxOutputTokens = String(config.maxOutputTokens);
  if (config.maxTotalTokens !== null) out.maxTotalTokens = String(config.maxTotalTokens);
  return out;
}

/**
 * Converts a {@link ToolOutputTruncationConfig} into a ProtoJSON
 * {@link WireToolOutputTruncation} payload.
 *
 * @param config - Tool output truncation configuration, or nullish.
 * @returns Wire truncation config, or `undefined` when unset.
 */
export function buildToolOutputTruncationProto(
  config: ToolOutputTruncationConfig | null | undefined,
): WireToolOutputTruncation | undefined {
  if (!config) return undefined;
  return { truncate: { maxTokens: config.maxTokens } };
}

/** Resolves the Gemini API base URL from explicit endpoint config or `GOOGLE_GEMINI_BASE_URL` in `env`. */
function resolveGeminiBaseUrl(
  endpoint: GeminiAPIEndpoint,
  env?: Record<string, string | undefined> | null,
): string {
  if (endpoint.baseUrl) return endpoint.baseUrl;
  if (env && env[GEMINI_BASE_URL_ENV_VAR]) {
    return env[GEMINI_BASE_URL_ENV_VAR]!;
  }
  return "";
}

/**
 * Serializes an array of {@link ModelTarget} definitions into ProtoJSON
 * {@link WireModelConfig} entries for `localharness`.
 *
 * @param models - Configured model targets with Gemini API or Vertex endpoints.
 * @param env - Merged environment used to resolve `GOOGLE_GEMINI_BASE_URL` fallback.
 * @returns Array of wire model configs.
 * @throws {Error} If any model target has an unrecognized endpoint type.
 */
export function buildModelsProto(
  models: readonly ModelTarget[],
  env?: Record<string, string | undefined> | null,
): WireModelConfig[] {
  return models.map((m) => {
    const proto: WireModelConfig = {
      name: m.name ?? "",
      types: m.types.map((t) => toProtoModelType(t)),
    };
    if (m.endpoint instanceof GeminiAPIEndpoint) {
      const baseUrl = resolveGeminiBaseUrl(m.endpoint, env);
      const opts = m.endpoint.options?.hasAnyOption()
        ? buildGeminiOptionsProto(m.endpoint.options)
        : undefined;
      proto.geminiApiEndpoint = {
        ...(baseUrl ? { baseUrl } : {}),
        ...(m.endpoint.httpHeaders ? { httpHeaders: { ...m.endpoint.httpHeaders } } : {}),
        ...(m.endpoint.apiKey ? { apiKey: m.endpoint.apiKey } : {}),
        ...(opts ? { options: opts } : {}),
      };
    } else if (m.endpoint instanceof VertexEndpoint) {
      const opts = m.endpoint.options?.hasAnyOption()
        ? buildGeminiOptionsProto(m.endpoint.options)
        : undefined;
      proto.vertexEndpoint = {
        ...(m.endpoint.baseUrl ? { baseUrl: m.endpoint.baseUrl } : {}),
        ...(m.endpoint.httpHeaders ? { httpHeaders: { ...m.endpoint.httpHeaders } } : {}),
        ...(m.endpoint.project ? { project: m.endpoint.project } : {}),
        ...(m.endpoint.location ? { location: m.endpoint.location } : {}),
        ...(m.endpoint.apiKey ? { apiKey: m.endpoint.apiKey } : {}),
        ...(opts ? { options: opts } : {}),
      };
    } else {
      throw new Error(`Unrecognized endpoint type for model '${m.name}'.`);
    }
    return proto;
  });
}

/**
 * Converts a registered custom SDK tool into a ProtoJSON {@link WireToolProto}
 * descriptor containing its name, description, and serialized JSON Schema.
 *
 * @param fn - Registered custom tool to describe.
 * @param toolRunner - Optional {@link ToolRunner} used to resolve schema metadata.
 * @returns Wire tool declaration for `localharness`.
 */
export function callableToToolProto(
  fn: RegisteredTool,
  toolRunner?: ToolRunner | null,
): WireToolProto {
  const fnDict = callableToFunctionToolDict(fn, toolRunner);
  return {
    name: fnDict.name,
    description: fnDict.description ?? "",
    parametersJsonSchema: JSON.stringify(fnDict.parameters),
  };
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

/** Replaces non-whitespace ASCII/C1 control characters with spaces to keep harness prompts well-formed. */
function sanitizePrompt(text: string): string {
  if (!text) return "";
  const sanitized = text.replace(CONTROL_CHAR_RE, " ");
  return sanitized.trim() ? sanitized : " ";
}

/**
 * Converts a single SDK {@link ContentPrimitive} (text string, {@link SlashCommand},
 * or media primitive) into a ProtoJSON {@link WireUserInputPart}.
 *
 * @param content - User prompt content primitive.
 * @returns Encoded {@link WireUserInputPart}.
 * @throws {TypeError} If `content` is not a supported primitive type.
 */
export function toProtoInputContent(content: ContentPrimitive): WireUserInputPart {
  if (typeof content === "string") {
    return { text: sanitizePrompt(content) };
  }
  if (content instanceof SlashCommand) {
    return { slashCommand: { name: content.name } };
  }
  if (isMediaPrimitive(content)) {
    return {
      media: {
        mimeType: content.mimeType,
        data: Buffer.from(content.data).toString("base64"),
        ...(content.description ? { description: content.description } : {}),
      },
    };
  }
  throw new TypeError(`Unsupported prompt content type: ${typeof content}`);
}

/**
 * Converts an SDK {@link McpServerConfig} (`McpStdioServer` or
 * `McpStreamableHttpServer`) into a ProtoJSON {@link WireMcpServerConfig}.
 *
 * @param serverCfg - MCP server configuration to serialize.
 * @returns Encoded {@link WireMcpServerConfig}.
 * @throws {Error} If `serverCfg` is an unrecognized `McpServerConfig` subclass.
 */
export function toMcpServerProto(serverCfg: McpServerConfig): WireMcpServerConfig {
  const base: Partial<WireMcpServerConfig> = {
    name: serverCfg.name,
    ...(serverCfg.enabledTools ? { enabledTools: [...serverCfg.enabledTools] } : {}),
    ...(serverCfg.disabledTools ? { disabledTools: [...serverCfg.disabledTools] } : {}),
    ...(serverCfg.timeoutSeconds ? { timeoutSeconds: serverCfg.timeoutSeconds } : {}),
    ...(serverCfg.forceAllToolsEager ? { forceAllToolsEager: true } : {}),
  };

  if (serverCfg instanceof McpStdioServer) {
    return {
      ...(base as WireMcpServerConfig),
      stdio: {
        command: serverCfg.command,
        args: [...serverCfg.args],
        ...(serverCfg.env ? { env: { ...serverCfg.env } } : {}),
      },
    };
  }
  if (serverCfg instanceof McpStreamableHttpServer) {
    return {
      ...(base as WireMcpServerConfig),
      http: {
        url: serverCfg.url,
        ...(serverCfg.headers ? { headers: { ...serverCfg.headers } } : {}),
      },
    };
  }
  throw new Error(`Unknown McpServerConfig type: ${String(serverCfg)}`);
}

/**
 * Converts plain string instructions or a {@link SystemInstructions} object
 * into a ProtoJSON {@link WireSystemInstructions} payload (`custom` or `appended`).
 *
 * @param instructions - System instructions string or structured object, or nullish.
 * @returns Encoded {@link WireSystemInstructions}, or `undefined` when empty/unset.
 */
export function toSystemInstructionsProto(
  instructions: string | SystemInstructions | null | undefined,
): WireSystemInstructions | undefined {
  if (!instructions) return undefined;
  const normalized: SystemInstructions =
    typeof instructions === "string"
      ? new TemplatedSystemInstructions({
          sections: [new SystemInstructionSection({ content: instructions })],
        })
      : instructions;

  if (normalized instanceof CustomSystemInstructions) {
    return {
      custom: {
        part: [
          {
            text: normalized.text,
            ...(normalized.title ? { title: normalized.title } : {}),
          },
        ],
      },
    };
  }
  return {
    appended: {
      ...(normalized.identity ? { customIdentity: normalized.identity } : {}),
      ...(normalized.sections.length > 0
        ? {
            appendedSections: normalized.sections.map((s) => ({
              title: s.title,
              content: s.content,
            })),
          }
        : {}),
    },
  };
}

/**
 * Emits a console warning if `run_command` sandboxing was requested in
 * `runCommandCfg` but the harness reported that the OS sandbox is unavailable.
 *
 * @param runCommandCfg - Wire `run_command` tool configuration sent to the harness.
 * @param sandboxStatus - Sandbox status returned in the harness initialization response.
 */
export function warnIfSandboxUnavailable(
  runCommandCfg: WireRunCommandToolConfig | undefined,
  sandboxStatus: SandboxStatus | null,
): void {
  const requested = Boolean(runCommandCfg?.enabled && runCommandCfg?.enableSandbox);
  if (requested && sandboxStatus !== null && !sandboxStatus.available) {
    console.warn(
      `enableSandbox=true but the OS sandbox is unavailable in this harness environment (${sandboxStatus.unavailableReason || "reason unknown"}); run_command will execute UNSANDBOXED.`,
    );
  }
}

// =============================================================================
// Binary Discovery
// =============================================================================

/** Searches `process.env.PATH` for an executable matching `executable`. */
function findInPath(executable: string): string | null {
  const pathEnv = process.env.PATH ?? "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, executable);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

/** Searches active Python virtualenv and `~/.local/lib` site-packages for the bundled `localharness` binary. */
function findInPythonSitePackages(binaryName: string): string | null {
  const home = os.homedir();
  const candidates: string[] = [];

  // Check active virtualenv first
  if (process.env.VIRTUAL_ENV) {
    candidates.push(path.join(process.env.VIRTUAL_ENV, "lib"));
  }
  candidates.push(path.join(home, ".local", "lib"));

  for (const libDir of candidates) {
    if (!fs.existsSync(libDir)) continue;
    try {
      for (const entry of fs.readdirSync(libDir)) {
        if (!entry.startsWith("python")) continue;
        const bin = path.join(
          libDir,
          entry,
          "site-packages",
          "google",
          "antigravity",
          "bin",
          binaryName,
        );
        if (fs.existsSync(bin)) {
          return bin;
        }
      }
    } catch {
      // ignore unreadable directories
    }
  }
  return null;
}

/**
 * Discovers the `localharness` Go binary via explicit path, `env.ANTIGRAVITY_HARNESS_PATH`,
 * `process.env.ANTIGRAVITY_HARNESS_PATH`, `$PATH`, or an installed `google-antigravity`
 * Python wheel in site-packages.
 *
 * @param env - Optional agent environment map checked before `process.env`.
 * @param explicitBinaryPath - Optional explicit binary path taking highest precedence.
 * @returns Resolved path to the `localharness` executable.
 * @throws {Error} If no `localharness` binary can be located in any search location.
 */
export function discoverLocalHarnessBinary(
  env?: Record<string, string> | null,
  explicitBinaryPath?: string | null,
): string {
  if (explicitBinaryPath) return explicitBinaryPath;
  if (env?.[HARNESS_PATH_ENV_VAR]) return env[HARNESS_PATH_ENV_VAR]!;
  if (process.env[HARNESS_PATH_ENV_VAR]) return process.env[HARNESS_PATH_ENV_VAR]!;

  const binaryName = process.platform === "win32" ? "localharness.exe" : "localharness";
  const onPath = findInPath(binaryName);
  if (onPath) return onPath;

  const fromPython = findInPythonSitePackages(binaryName);
  if (fromPython) return fromPython;

  throw new Error(
    `Could not find default localharness binary. Specify binaryPath explicitly, set ${HARNESS_PATH_ENV_VAR}, ensure '${binaryName}' is in PATH, or install 'pip install google-antigravity' so the platform wheel binary is available.`,
  );
}

// =============================================================================
// WebSocket Adapter Interface (enables clean testing with mock sockets)
// =============================================================================

/**
 * Minimal WebSocket transport interface consumed by {@link LocalConnection},
 * satisfied by `ws.WebSocket` as well as in-memory mock sockets in tests.
 */
export interface HarnessWebSocketLike {
  /** Sends a serialized ProtoJSON frame to `localharness`. */
  send(data: string): void | Promise<void>;
  /** Closes the WebSocket connection with an optional close code and reason. */
  close(code?: number, reason?: string): void | Promise<void>;
  /** Registers a listener for incoming ProtoJSON message frames. */
  on(event: "message", listener: (data: WebSocket.RawData | string) => void): this;
  /** Registers a listener invoked when the WebSocket closes. */
  on(event: "close", listener: (code: number, reason: Buffer) => void): this;
  /** Registers a listener invoked on transport-level socket errors. */
  on(event: "error", listener: (err: Error) => void): this;
}

// =============================================================================
// LocalConnection
// =============================================================================

/**
 * Initialization parameters for {@link LocalConnection}.
 */
export interface LocalConnectionInit {
  /** Spawned `localharness` child process, or `null` when using an injected/mock socket. */
  process: ChildProcess | null;
  /** Connected ProtoJSON WebSocket channel to `localharness`. */
  ws: HarnessWebSocketLike;
  /** Runner for client-side custom tools, if any. */
  toolRunner?: ToolRunner | null;
  /** Runner for lifecycle hooks, if any. */
  hookRunner?: HookRunner | null;
  /** Initial conversation steps replayed from a resumed session. */
  initialHistory?: readonly Step[] | null;
  /** Environment variables supplied to the local harness session. */
  env?: Record<string, string> | null;
  /** Debug and tracing configuration for this connection. */
  debugConfig?: DebugConfig | null;
  /** Mapping of dynamic policy IDs to live {@link Policy} evaluators. */
  dynamicPolicyMap?: Map<string, Policy> | null;
  /** Initial cumulative token usage restored on session resume. */
  initialUsage?: UsageMetadata | null;
  /** Initial per-trajectory token usage map restored on session resume. */
  initialTrajectoryUsages?: Record<string, UsageMetadata> | null;
  /** OS sandbox availability status reported during initialization. */
  sandboxStatus?: SandboxStatus | null;
}

/**
 * Active {@link Connection} backed by a local `localharness` subprocess and
 * ProtoJSON WebSocket event stream.
 *
 * Bridges incoming harness events through {@link LocalHarnessEventProcessor}
 * (dispatching custom tools, hooks, and dynamic policies) and manages
 * cancellation, step streaming, stderr capture, and clean process teardown.
 */
export class LocalConnection extends Connection {
  private readonly _hookRunner: HookRunner | null;
  private readonly _process: ChildProcess | null;
  private readonly _ws: HarnessWebSocketLike;
  private readonly _toolRunner: ToolRunner | null;
  private readonly _debugConfig: DebugConfig | null;
  private readonly __initialHistory: Step[];
  private readonly _sandboxStatus: SandboxStatus | null;
  private _clientCancelled = false;
  private _isReceiving = false;
  private _disconnecting = false;
  private readonly _stderrLines: string[] = [];
  private readonly _processor: BaseLocalEventProcessor;
  private _wsClosed = false;

  /**
   * Creates a {@link LocalConnection}, wires up its {@link LocalHarnessEventProcessor},
   * attaches WebSocket listeners, and begins capturing the tail of child stderr.
   *
   * @param init - Subprocess, socket, runners, and initial session state.
   */
  constructor(init: LocalConnectionInit) {
    super();
    this._hookRunner = init.hookRunner ?? null;
    this._process = init.process;
    this._ws = init.ws;
    this._toolRunner = init.toolRunner ?? null;
    this._debugConfig = init.debugConfig ?? null;
    this.__initialHistory = init.initialHistory ? [...init.initialHistory] : [];
    this._sandboxStatus = init.sandboxStatus ?? null;

    this._processor = new LocalHarnessEventProcessor({
      sendInputEventFn: (ev) => this.sendInputEvent(ev),
      hookRunner: this._hookRunner,
      toolRunner: this._toolRunner,
      dynamicPolicyMap: init.dynamicPolicyMap ?? null,
      initialUsage: init.initialUsage ?? null,
      initialTrajectoryUsages: init.initialTrajectoryUsages ?? null,
    });

    this.attachWebSocketListeners();
    if (this._process?.stderr) {
      this._process.stderr.on("data", (chunk: Buffer | string) => {
        const lines = chunk.toString("utf8").split(/\r?\n/);
        for (const line of lines) {
          if (!line) continue;
          this._stderrLines.push(line);
          if (this._stderrLines.length > 100) {
            this._stderrLines.shift();
          }
        }
      });
    }
  }

  /**
   * Attaches serialized `message`, `close`, and `error` listeners to `_ws`,
   * chaining event processing in arrival order and surfacing unexpected
   * disconnects or transport errors through the processor step queue.
   */
  private attachWebSocketListeners(): void {
    let processChain = Promise.resolve();
    this._ws.on("message", (raw) => {
      const str = typeof raw === "string" ? raw : raw.toString("utf8");
      processChain = processChain
        .then(async () => {
          const parsed = JSON.parse(str) as WireOutputEvent;
          await this._processor.processEvent(parsed);
        })
        .catch((err) => {
          this._processor.stepQueue.put(
            new AntigravityConnectionError(
              `Error in WebSocket reader loop: ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
        });
    });

    this._ws.on("close", (code) => {
      this._wsClosed = true;
      if (!this._disconnecting) {
        const stderrTail = this._stderrLines.join("\n") || "(no stderr output)";
        this._processor.stepQueue.put(
          new AntigravityConnectionError(
            `Harness process exited unexpectedly (WS close code ${code}).\nHarness stderr:\n${stderrTail}`,
          ),
        );
      }
      this._processor.stepQueue.put(CLOSE_SENTINEL);
    });

    this._ws.on("error", (err) => {
      if (!this._disconnecting) {
        this._processor.stepQueue.put(
          new AntigravityConnectionError(`WebSocket transport error: ${err.message}`),
        );
      }
    });
  }

  /** Whether the event processor currently considers the agent idle. */
  override get isIdle(): boolean {
    return this._processor.isIdle.isSet();
  }

  /** Initial conversation steps loaded when resuming an existing trajectory. */
  override get _initialHistory(): readonly Step[] {
    return this.__initialHistory;
  }

  /** Debug and tracing configuration attached to this connection, if any. */
  override get debugConfig(): DebugConfig | null {
    return this._debugConfig;
  }

  /** Active main trajectory/cascade ID reported by the harness, or `""` if not yet known. */
  override get conversationId(): string {
    return this._processor.mainTrajectoryId ?? "";
  }

  /** Cumulative token usage across all turns on this connection. */
  override get cumulativeUsage(): UsageMetadata {
    return this._processor.cumulativeUsage;
  }

  /** Per-trajectory token usage map keyed by trajectory ID. */
  override get trajectoryUsages(): Record<string, UsageMetadata> {
    return this._processor.trajectoryUsages;
  }

  /** OS sandbox availability status reported at harness startup. */
  override get sandboxStatus(): SandboxStatus | null {
    return this._sandboxStatus;
  }

  /** Stop reason recorded at the end of the last completed turn. */
  override get _lastTurnStopReason(): StopReason {
    return this._processor._lastTurnStopReason;
  }

  /** Underlying {@link BaseLocalEventProcessor} handling incoming harness events. */
  get processor(): BaseLocalEventProcessor {
    return this._processor;
  }

  /**
   * Serializes and transmits a raw {@link WireInputEvent} frame over the
   * harness WebSocket.
   *
   * @param event - ProtoJSON input event to send.
   */
  async sendInputEvent(event: WireInputEvent): Promise<void> {
    await this._ws.send(JSON.stringify(event));
  }

  /**
   * Resets turn state and sends a user prompt to `localharness`.
   *
   * @param prompt - Content primitive, list of primitives, or `null` (sent as `[""]`).
   * @throws {TypeError} If any prompt item is an unsupported content primitive.
   */
  async send(prompt: Content | null): Promise<void> {
    this._clientCancelled = false;
    this._processor.resetForTurn();

    let contentList: readonly ContentPrimitive[];
    if (prompt === null) {
      contentList = [""];
    } else if (Array.isArray(prompt)) {
      contentList = prompt;
    } else {
      contentList = [prompt as ContentPrimitive];
    }

    await this.sendInputEvent({
      userInput: {
        parts: contentList.map((c) => toProtoInputContent(c)),
      },
    });
  }

  /**
   * Streams {@link LocalConnectionStep} events for the current turn until the
   * harness becomes idle or the socket closes.
   *
   * @returns Async iterator of harness execution steps.
   * @throws {Error} If called concurrently while another `receiveSteps()` iterator is active.
   * @throws {AntigravityCancelledError} If the turn terminated after {@link cancel} was called.
   * @throws {AntigravityConnectionError} On transport failures or fatal system HTTP 400/401/403 step errors.
   */
  async *receiveSteps(): AsyncIterableIterator<LocalConnectionStep> {
    if (this._isReceiving) {
      throw new Error(
        "Concurrent receiveSteps() calls are not supported on this connection.",
      );
    }
    this._isReceiving = true;
    try {
      while (true) {
        if (this.isIdle && this._processor.stepQueue.empty()) {
          if (this._clientCancelled) {
            throw new AntigravityCancelledError();
          }
          return;
        }

        const item = await this._processor.stepQueue.get();
        if (item instanceof Error) {
          throw item;
        }
        if (item === IDLE_SENTINEL) {
          continue;
        }
        if (item === CLOSE_SENTINEL) {
          if (this._clientCancelled) {
            throw new AntigravityCancelledError();
          }
          return;
        }

        yield item;

        if (item.status === StepStatus.ERROR && item.source === StepSource.SYSTEM) {
          if (item.httpCode === 400 || item.httpCode === 401 || item.httpCode === 403) {
            throw new AntigravityConnectionError(item.error || "System error occurred.");
          }
          console.warn(`System step error (HTTP ${item.httpCode}): ${item.error}`);
        }
      }
    } finally {
      this._isReceiving = false;
    }
  }

  /**
   * Waits until the event processor enters the idle state and drains any
   * remaining buffered step queue entries.
   */
  override async waitForIdle(): Promise<void> {
    await this._processor.isIdle.wait();
    this._processor.stepQueue.drain();
  }

  /**
   * Marks the turn as client-cancelled and sends a `haltRequest` to `localharness`.
   */
  override async cancel(): Promise<void> {
    this._clientCancelled = true;
    await this.sendInputEvent({ haltRequest: true });
  }

  /**
   * Sends an `automatedTrigger` event into the active `localharness` session.
   *
   * @param content - Trigger notification message payload.
   */
  async sendTriggerNotification(content: string): Promise<void> {
    await this.sendInputEvent({ automatedTrigger: content });
  }

  /**
   * Gracefully shuts down the connection: triggers `onSessionEnd` hooks (with
   * a 2 s timeout), cancels background processor tasks, closes the WebSocket,
   * ends child stdin, and waits for `localharness` to exit (force-killing on
   * timeout or error).
   *
   * @throws {AntigravityExecutionError} If the `localharness` process exits with a non-zero exit code.
   */
  override async disconnect(): Promise<void> {
    this._disconnecting = true;
    let hookError: unknown = null;

    try {
      if (this._hookRunner && this._hookRunner.onSessionEndHooks.length > 0 && !this._wsClosed) {
        try {
          await this.sendInputEvent({ sessionEndRequest: true });
          await Promise.race([
            this._processor.sessionEndDone.wait(),
            new Promise((r) => setTimeout(r, 2000)),
          ]);
        } catch (err) {
          hookError = err;
        }
      }

      await this._processor.cancelBackgroundTasks();

      try {
        await Promise.race([
          Promise.resolve(this._ws.close()),
          new Promise((r) => setTimeout(r, 500)),
        ]);
      } catch {
        // ignore close errors
      }

      if (this._process) {
        try {
          this._process.stdin?.end();
        } catch {
          // ignore
        }

        const exitCode = await waitForProcessExit(this._process, PROCESS_WAIT_TIMEOUT_MS);
        if (exitCode !== null && exitCode !== 0) {
          const stderrTail = this._stderrLines.join("\n") || "(no stderr output)";
          throw new AntigravityExecutionError(
            `Harness process exited with code ${exitCode}.\nHarness stderr:\n${stderrTail}`,
          );
        }
      }
    } finally {
      if (this._process && this._process.exitCode === null && !this._process.killed) {
        try {
          this._process.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }

    if (hookError !== null) {
      throw hookError;
    }
  }
}

/**
 * Waits for `proc` to exit within `timeoutMs`, escalating to `SIGTERM` and
 * then `SIGKILL` (after a 1 s grace period) if the process remains alive.
 */
async function waitForProcessExit(
  proc: ChildProcess,
  timeoutMs: number,
): Promise<number | null> {
  if (proc.exitCode !== null) return proc.exitCode;
  return await new Promise<number | null>((resolve) => {
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(code);
    };
    proc.once("exit", (code) => finish(code));
    proc.once("error", () => finish(proc.exitCode));

    const timer = setTimeout(() => {
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (!settled) {
          try {
            proc.kill("SIGKILL");
          } catch {
            // ignore
          }
          finish(proc.exitCode);
        }
      }, 1000);
    }, timeoutMs);
  });
}

/**
 * Reads exactly `count` bytes from a readable stream, rejecting on premature
 * EOF or stream error. Used to read length-prefixed binary protobuf frames
 * from `localharness` stdout during startup handshake.
 */
function readExactBytes(stream: NodeJS.ReadableStream, count: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;

    const cleanup = () => {
      stream.off("readable", onReadable);
      stream.off("end", onEnd);
      stream.off("error", onError);
    };

    const onReadable = () => {
      while (total < count) {
        const needed = count - total;
        const chunk = stream.read(needed) as Buffer | null;
        if (chunk === null) return;
        chunks.push(chunk);
        total += chunk.length;
      }
      cleanup();
      resolve(Buffer.concat(chunks, count));
    };

    const onEnd = () => {
      cleanup();
      reject(
        new Error(
          `Unexpected EOF while reading ${count} bytes from harness stdout (got ${total}).`,
        ),
      );
    };

    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };

    stream.on("readable", onReadable);
    stream.on("end", onEnd);
    stream.on("error", onError);
    onReadable();
  });
}

// =============================================================================
// LocalConnectionStrategy
// =============================================================================

/**
 * Initialization options for {@link LocalConnectionStrategy}.
 */
export interface LocalConnectionStrategyInit {
  /** Custom tool runner bound to the session. */
  toolRunner?: ToolRunner | null;
  /** Lifecycle hook runner bound to the session. */
  hookRunner?: HookRunner | null;
  /** Configured model targets serialized into the harness config. */
  models?: ModelTarget[] | null;
  /** Filesystem paths searched for skill files. */
  skillsPaths?: string[] | null;
  /** Inline skill definitions embedded into the harness config. */
  inlineSkills?: readonly InlineSkill[] | null;
  /** System instructions supplied as plain text or structured {@link SystemInstructions}. */
  systemInstructions?: string | SystemInstructions | null;
  /** Root agent built-in tool and behavior capability configuration. */
  capabilitiesConfig?: CapabilitiesConfig | null;
  /** Context compaction configuration. */
  compactionConfig?: CompactionConfig | null;
  /** Explicit conversation/cascade ID. */
  conversationId?: string | null;
  /** Session creation vs. resumption mode for {@link conversationId}. */
  sessionContinuationMode?: SessionContinuationMode | null;
  /** Storage directory passed in the `localharness` startup `InputConfig`. */
  saveDir?: string | null;
  /** Workspace root paths exposed to the harness. */
  workspaces?: string[] | null;
  /** Harness application data directory override. */
  appDataDir?: string | null;
  /** External MCP server configurations. */
  mcpServers?: readonly McpServerConfig[] | null;
  /** Extra environment variables passed to the `localharness` process and startup config. */
  env?: Record<string, string> | null;
  /** Custom subagent definitions serialized into `customSubagents`. */
  subagents?: SubagentConfig[] | null;
  /** Debug and tracing configuration. */
  debugConfig?: DebugConfig | null;
  /** Retry and backoff configuration. */
  retryConfig?: RetryConfig | null;
  /** Session budget constraints. */
  budgetConfig?: BudgetConfig | null;
  /** Execution policies compiled into `policyConfig` and dynamic policy evaluators. */
  policies?: Policy[] | null;
  /** Explicit list of custom tools (or tool names) scoped to the root agent. */
  tools?: ReadonlyArray<RegisteredTool | string> | null;
  /** Explicit path override for the `localharness` executable. */
  binaryPath?: string | null;
}

/**
 * {@link ConnectionStrategy} that spawns the Go `localharness` binary, performs
 * the length-prefixed binary protobuf stdin/stdout handshake, establishes an
 * authenticated loopback WebSocket session, initializes the conversation, and
 * returns a {@link LocalConnection}.
 */
export class LocalConnectionStrategy extends ConnectionStrategy {
  /** Optional explicit filesystem path override for the `localharness` binary. */
  protected readonly _binaryPath: string | null;
  /** Runner for client-side custom tools, if configured. */
  protected readonly _toolRunner: ToolRunner | null;
  /** Runner for lifecycle hooks, if configured. */
  protected readonly _hookRunner: HookRunner | null;
  /** Explicit root agent tool allowlist, or `null` to derive from `_toolRunner`. */
  protected readonly _tools: ReadonlyArray<RegisteredTool | string> | null;
  /** Active {@link LocalConnection} created by {@link start}, or `null` before start / after close. */
  protected _connection: LocalConnection | null = null;
  /** Configured external MCP servers. */
  protected readonly _mcpServers: McpServerConfig[];
  /** Configured model targets. */
  protected readonly _models: ModelTarget[];
  /** Configured skill directory paths. */
  protected readonly _skillsPaths: string[];
  /** Configured inline skills. */
  protected readonly _inlineSkills: InlineSkill[];
  /** Extra environment variables passed to `localharness`. */
  protected readonly _env: Record<string, string> | null;
  /** Debug and tracing configuration. */
  protected readonly _debugConfig: DebugConfig | null;
  /** Retry and backoff configuration. */
  protected readonly _retryConfig: RetryConfig | null;
  /** Token and call-count budget configuration. */
  protected readonly _budgetConfig: BudgetConfig | null;
  /** Execution policies to compile into harness policy rules. */
  protected readonly _policies: Policy[];
  /** Dynamic policy evaluator map produced when compiling `_policies`. */
  protected _dynamicPolicyMap: Map<string, Policy> = new Map();
  /** Normalized system instructions for the root agent. */
  protected readonly _systemInstructions: SystemInstructions | null;
  /** Root agent capability settings. */
  protected readonly _capabilitiesConfig: CapabilitiesConfig;
  /** Effective compaction configuration. */
  protected readonly _compactionConfig: CompactionConfig | null;
  /** Explicit conversation/cascade ID, if any. */
  protected readonly _conversationId: string | null;
  /** Session continuation mode for `_conversationId`. */
  protected readonly _sessionContinuationMode: SessionContinuationMode | null;
  /** Session storage directory path. */
  protected readonly _saveDir: string | null;
  /** Normalized workspace paths. */
  protected readonly _workspaces: string[];
  /** Harness application data directory override. */
  protected readonly _appDataDir: string | null;
  /** Custom subagent definitions. */
  protected readonly _subagents: SubagentConfig[];

  /**
   * Creates a {@link LocalConnectionStrategy} with cloned configuration collections.
   *
   * @param init - Strategy configuration options.
   */
  constructor(init: LocalConnectionStrategyInit = {}) {
    super();
    this._binaryPath = init.binaryPath ?? null;
    this._toolRunner = init.toolRunner ?? null;
    this._hookRunner = init.hookRunner ?? null;
    this._tools = init.tools ?? null;
    this._mcpServers = init.mcpServers ? [...init.mcpServers] : [];
    this._models = init.models ? [...init.models] : [];
    this._skillsPaths = init.skillsPaths ? [...init.skillsPaths] : [];
    this._inlineSkills = init.inlineSkills ? [...init.inlineSkills] : [];
    this._env = init.env ? { ...init.env } : null;
    this._debugConfig = init.debugConfig ?? null;
    this._retryConfig = init.retryConfig ?? null;
    this._budgetConfig = init.budgetConfig ?? null;
    this._policies = init.policies ? [...init.policies] : [];
    this._systemInstructions =
      typeof init.systemInstructions === "string"
        ? new TemplatedSystemInstructions({
            sections: [new SystemInstructionSection({ content: init.systemInstructions })],
          })
        : (init.systemInstructions ?? null);
    this._capabilitiesConfig = init.capabilitiesConfig ?? new CapabilitiesConfig();
    this._compactionConfig = init.compactionConfig ?? null;
    this._conversationId = init.conversationId ?? null;
    this._sessionContinuationMode = init.sessionContinuationMode ?? null;
    this._saveDir = init.saveDir ?? null;
    this._workspaces = normalizeWorkspacePaths(init.workspaces ?? null);
    this._appDataDir = init.appDataDir ?? null;
    this._subagents = init.subagents ? [...init.subagents] : [];
  }

  /** Debug and tracing configuration attached to this strategy, if any. */
  override get debugConfig(): DebugConfig | null {
    return this._debugConfig;
  }

  /**
   * Returns the active {@link LocalConnection} established by {@link start}.
   *
   * @returns The active {@link LocalConnection}.
   * @throws {Error} If called before {@link start} succeeds or after {@link close}.
   */
  connect(): LocalConnection {
    if (!this._connection) {
      throw new Error("Connection not established. Call start() first.");
    }
    return this._connection;
  }

  /**
   * Validates configured model targets and their endpoints before spawning
   * `localharness`.
   *
   * @throws {AntigravityValidationError} If any model target lacks an endpoint or fails endpoint validation.
   */
  protected _validateConnection(): void {
    if (this._models.length === 0) return;
    for (const m of this._models) {
      if (!m.endpoint) {
        throw new AntigravityValidationError(
          `Model '${m.name}' must have an endpoint configured.`,
        );
      }
      try {
        m.endpoint.validateEndpoint();
      } catch (err) {
        throw new AntigravityValidationError(
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  /**
   * Resolves the active set of built-in tools for either the root agent or a
   * subagent, applying minimal subagent defaults when `cfg` is `null`.
   *
   * @param cfg - Root or subagent capabilities config, or `null`.
   * @param isSubagent - Whether to use subagent default tools when `cfg` is `null`.
   * @returns Set of active {@link BuiltinTools}.
   */
  protected _resolveActiveTools(
    cfg: CapabilitiesConfig | SubagentCapabilities | null,
    isSubagent = false,
  ): Set<BuiltinTools> {
    if (!cfg) {
      return resolveActiveTools(
        isSubagent
          ? new SubagentCapabilities({ enabledTools: [BuiltinTools.VIEW_FILE, BuiltinTools.READ_URL_CONTENT, BuiltinTools.SCHEDULE, BuiltinTools.FINISH] })
          : new CapabilitiesConfig(),
      );
    }
    return resolveActiveTools(cfg);
  }

  /**
   * Translates SDK capabilities into the ProtoJSON {@link WireHarnessSideTools}
   * feature-flag structure understood by `localharness`.
   *
   * @param cfg - Root or subagent capabilities config, or `null`.
   * @param isSubagent - Whether this configuration applies to a subagent rather than the root agent.
   * @returns Encoded {@link WireHarnessSideTools} object.
   */
  protected _toHarnessSideToolsProto(
    cfg: CapabilitiesConfig | SubagentCapabilities | null,
    isSubagent = false,
  ): WireHarnessSideTools {
    const activeTools = this._resolveActiveTools(cfg, isSubagent);
    let subagentEnabled = false;
    let runWorkflowEnabled = false;
    let maxDepth: number | null = null;
    let allowedSubagents: string[] = [];

    if (cfg instanceof CapabilitiesConfig) {
      subagentEnabled = cfg.enableSubagents && activeTools.has(BuiltinTools.INVOKE_SUBAGENT);
      runWorkflowEnabled = cfg.enableSubagents && activeTools.has(BuiltinTools.RUN_WORKFLOW);
      maxDepth = cfg.maxSubagentDepth;
      allowedSubagents = cfg.allowedSubagents ?? [];
    } else if (cfg instanceof SubagentCapabilities) {
      subagentEnabled = activeTools.has(BuiltinTools.INVOKE_SUBAGENT);
      runWorkflowEnabled = activeTools.has(BuiltinTools.RUN_WORKFLOW);
      allowedSubagents = cfg.allowedSubagents ?? [];
    }

    const runCmdCfg = cfg?.runCommandConfig ?? null;
    const timeoutMs =
      runCmdCfg?.timeoutSeconds != null ? Math.round(runCmdCfg.timeoutSeconds * 1000) : 0;

    return {
      subagents: {
        enabled: subagentEnabled,
        ...(maxDepth !== null ? { maxNestingDepth: maxDepth } : {}),
        ...(allowedSubagents.length > 0 ? { allowedSubagents } : {}),
      },
      runWorkflow: { enabled: runWorkflowEnabled },
      find: { enabled: activeTools.has(BuiltinTools.FIND_FILE) },
      userQuestions: { enabled: activeTools.has(BuiltinTools.ASK_QUESTION) },
      runCommand: {
        enabled: activeTools.has(BuiltinTools.RUN_COMMAND),
        enableDaemonCommands: runCmdCfg?.enableDaemons ?? false,
        maxTimeoutMs: timeoutMs,
        enableSandbox: runCmdCfg?.enableSandbox ?? false,
      },
      manageTask: {
        enabled:
          activeTools.has(BuiltinTools.RUN_COMMAND) || activeTools.has(BuiltinTools.SCHEDULE),
      },
      schedule: { enabled: activeTools.has(BuiltinTools.SCHEDULE) },
      fileEdit: { enabled: activeTools.has(BuiltinTools.EDIT_FILE) },
      viewFile: { enabled: activeTools.has(BuiltinTools.VIEW_FILE) },
      writeToFile: { enabled: activeTools.has(BuiltinTools.CREATE_FILE) },
      grepSearch: { enabled: activeTools.has(BuiltinTools.SEARCH_DIR) },
      listDir: { enabled: activeTools.has(BuiltinTools.LIST_DIR) },
      generateImage: { enabled: activeTools.has(BuiltinTools.GENERATE_IMAGE) },
      searchWeb: { enabled: activeTools.has(BuiltinTools.SEARCH_WEB) },
      readUrlContent: { enabled: activeTools.has(BuiltinTools.READ_URL_CONTENT) },
    };
  }

  /** Serializes a subagent's {@link SubagentSkillsConfig} into its ProtoJSON wire representation. */
  private _toSubagentSkillsConfigProto(
    skillsConfig: SubagentSkillsConfig | null,
  ): WireSubagentSkillsConfig | undefined {
    if (!skillsConfig) return undefined;
    if (skillsConfig.noneConfig) {
      return { noneConfig: {} };
    }
    if (skillsConfig.inheritConfig) {
      return {
        inheritConfig: {
          ...(skillsConfig.inheritConfig.skillNames.length > 0
            ? { skillNames: [...skillsConfig.inheritConfig.skillNames] }
            : {}),
          ...(skillsConfig.inheritConfig.extraSkillsPaths.length > 0
            ? { extraSkillsPaths: [...skillsConfig.inheritConfig.extraSkillsPaths] }
            : {}),
        },
      };
    }
    if (skillsConfig.overrideConfig) {
      if (skillsConfig.overrideConfig.inlineSkills.length > 0) {
        throw new Error(
          "inlineSkills in SubagentOverrideSkillsConfig is not supported by LocalConnectionStrategy; use skillsPaths instead.",
        );
      }
      return {
        overrideConfig: {
          skillsPaths: [...skillsConfig.overrideConfig.skillsPaths],
        },
      };
    }
    return undefined;
  }

  /** Collects the list of active {@link WireLifecycleHook} enum names registered on `_hookRunner`. */
  private _getEnabledHooks(): WireLifecycleHook[] {
    if (!this._hookRunner) return [];
    const hooks: WireLifecycleHook[] = [];
    if (this._hookRunner.onSessionStartHooks.length > 0) {
      hooks.push("LIFECYCLE_HOOK_ON_SESSION_START");
    }
    if (this._hookRunner.onSessionEndHooks.length > 0) {
      hooks.push("LIFECYCLE_HOOK_ON_SESSION_END");
    }
    if (this._hookRunner.preTurnHooks.length > 0) hooks.push("LIFECYCLE_HOOK_PRE_TURN");
    if (this._hookRunner.postTurnHooks.length > 0) hooks.push("LIFECYCLE_HOOK_POST_TURN");
    if (this._hookRunner.preToolCallDecideHooks.length > 0) hooks.push("LIFECYCLE_HOOK_PRE_TOOL");
    if (this._hookRunner.postToolCallHooks.length > 0) hooks.push("LIFECYCLE_HOOK_POST_TOOL");
    if (this._hookRunner.onToolErrorHooks.length > 0) hooks.push("LIFECYCLE_HOOK_ON_TOOL_ERROR");
    if (this._hookRunner.onCompactionHooks.length > 0) hooks.push("LIFECYCLE_HOOK_ON_COMPACTION");
    if (this._hookRunner.stopHooks.length > 0) hooks.push("LIFECYCLE_HOOK_STOP");
    return hooks;
  }

  /**
   * Builds the full ProtoJSON {@link WireHarnessConfig} sent inside the
   * `initializeConversation` event, populating tools, subagents, models,
   * workspaces, skills, MCP servers, hooks, retries, budgets, truncation, and
   * compiled policies (recording dynamic evaluators in {@link _dynamicPolicyMap}).
   *
   * @returns Serialized {@link WireHarnessConfig} payload.
   * @throws {Error} If both `inlineSkills` and `skillsPaths` are configured, or
   *   if a subagent specifies unsupported `overrideConfig.inlineSkills`.
   */
  _buildHarnessConfig(): WireHarnessConfig {
    const allToolProtos = new Map<string, WireToolProto>();
    if (this._toolRunner) {
      for (const fn of Object.values(this._toolRunner.tools)) {
        const proto = callableToToolProto(fn, this._toolRunner);
        allToolProtos.set(proto.name, proto);
      }
    }

    let rootToolProtos: WireToolProto[] = [];
    if (this._tools !== null) {
      for (const tool of this._tools) {
        if (typeof tool === "string") {
          rootToolProtos.push(allToolProtos.get(tool) ?? { name: tool });
        } else if (isRegisteredTool(tool)) {
          const proto = callableToToolProto(tool, this._toolRunner);
          allToolProtos.set(proto.name, proto);
          rootToolProtos.push(proto);
        }
      }
    } else if (this._toolRunner) {
      const subagentToolNames = new Set<string>();
      for (const sa of this._subagents) {
        for (const t of sa.tools) {
          if (typeof t === "string") subagentToolNames.add(t);
          else if (isRegisteredTool(t)) {
            subagentToolNames.add(callableToToolProto(t, this._toolRunner).name);
          }
        }
      }
      rootToolProtos = [...allToolProtos.entries()]
        .filter(([name]) => !subagentToolNames.has(name))
        .map(([, proto]) => proto);
    }

    if (this._inlineSkills.length > 0 && this._skillsPaths.length > 0) {
      throw new Error(
        "combining inlineSkills and skillsPaths is not supported by LocalHarness; provide either inlineSkills or skillsPaths, not both.",
      );
    }

    const customSubagents: WireCustomAgent[] = this._subagents.map((sub) => {
      const subTools: WireToolProto[] = [];
      for (const t of sub.tools) {
        if (typeof t === "string") {
          subTools.push(allToolProtos.get(t) ?? { name: t });
        } else if (isRegisteredTool(t)) {
          const proto = callableToToolProto(t, this._toolRunner);
          allToolProtos.set(proto.name, proto);
          subTools.push(proto);
        }
      }
      const skillsProto = this._toSubagentSkillsConfigProto(sub.skillsConfig);
      return {
        name: sub.name,
        description: sub.description,
        ...(sub.systemInstructions
          ? { systemInstructions: toSystemInstructionsProto(sub.systemInstructions) }
          : {}),
        harnessSideTools: this._toHarnessSideToolsProto(sub.capabilities, true),
        ...(subTools.length > 0 ? { tools: subTools } : {}),
        ...(skillsProto ? { skillsConfig: skillsProto } : {}),
        agentBehavior: toProtoAgentBehavior(sub.capabilities?.agentBehavior),
        ...(sub.model ? { model: { name: sub.model } } : {}),
      };
    });

    const harnessEnv: Record<string, string | undefined> = this._env
      ? { ...process.env, ...this._env }
      : process.env;
    const modelsProtos =
      this._models.length > 0 ? buildModelsProto(this._models, harnessEnv) : [];

    const [compactionProto, legacyThreshold] = toProtoCompactionConfig(
      this._compactionConfig,
      this._capabilitiesConfig,
    );

    const cfg: WireHarnessConfig = {
      ...(this._conversationId ? { cascadeId: this._conversationId } : {}),
      ...(toProtoSessionContinuationMode(this._sessionContinuationMode)
        ? { sessionContinuationMode: toProtoSessionContinuationMode(this._sessionContinuationMode) }
        : {}),
      ...(this._systemInstructions
        ? { systemInstructions: toSystemInstructionsProto(this._systemInstructions) }
        : {}),
      ...(rootToolProtos.length > 0 ? { tools: rootToolProtos } : {}),
      harnessSideTools: this._toHarnessSideToolsProto(this._capabilitiesConfig, false),
      ...(legacyThreshold > 0 ? { compactionThreshold: legacyThreshold } : {}),
      ...(compactionProto ? { compactionConfig: compactionProto } : {}),
      workspaces: this._workspaces.map((p) => ({
        filesystemWorkspace: { directory: p.split(path.sep).join("/") },
      })),
      ...(this._skillsPaths.length > 0 ? { skillsPaths: [...this._skillsPaths] } : {}),
      ...(this._capabilitiesConfig.finishToolSchemaJson
        ? { finishToolSchemaJson: this._capabilitiesConfig.finishToolSchemaJson }
        : {}),
      appDataDir:
        this._appDataDir || path.resolve(path.join(os.homedir(), ".gemini", "antigravity")),
      ...(this._mcpServers.length > 0
        ? { mcpServers: this._mcpServers.map((s) => toMcpServerProto(s)) }
        : {}),
      ...(modelsProtos.length > 0 ? { models: modelsProtos } : {}),
      ...(this._getEnabledHooks().length > 0 ? { enabledHooks: this._getEnabledHooks() } : {}),
      ...(customSubagents.length > 0 ? { customSubagents } : {}),
      agentBehavior: toProtoAgentBehavior(this._capabilitiesConfig.agentBehavior),
    };

    if (this._inlineSkills.length > 0) {
      cfg.skillsConfig = {
        enabled: true,
        skills: this._inlineSkills.map((s) => {
          const metadata = { ...s.metadata };
          if (s.dependentTools.length > 0 && !("dependent_tools" in metadata)) {
            metadata.dependent_tools = JSON.stringify(s.dependentTools);
          }
          if (s.dependentSkills.length > 0 && !("dependent_skills" in metadata)) {
            metadata.dependent_skills = JSON.stringify(s.dependentSkills);
          }
          return {
            skill: {
              name: s.name,
              description: s.description,
              content: s.content,
              ...(s.allowedTools.length > 0 ? { allowedTools: [...s.allowedTools] } : {}),
              ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
            },
          };
        }),
      };
    }

    const retryProto = buildRetryConfigProto(this._retryConfig);
    if (retryProto) cfg.retryConfig = retryProto;

    const budgetProto = buildBudgetConfigProto(this._budgetConfig);
    if (budgetProto) cfg.budgetConfig = budgetProto;

    const truncProto = buildToolOutputTruncationProto(
      this._capabilitiesConfig.toolOutputTruncationConfig,
    );
    if (truncProto) cfg.toolOutputTruncation = truncProto;

    if (this._capabilitiesConfig.mcpMaxOutputBytes !== null) {
      cfg.mcpMaxOutputBytes = this._capabilitiesConfig.mcpMaxOutputBytes;
    }

    if (this._policies.length > 0) {
      const { policyConfig, dynamicPolicyMap } = toPolicyConfigProto(this._policies);
      cfg.policyConfig = policyConfig;
      this._dynamicPolicyMap = dynamicPolicyMap;
    }

    return cfg;
  }

  /**
   * Connects to the `localharness` loopback WebSocket server with exponential
   * backoff, trying both `localhost` and `127.0.0.1` on each attempt.
   */
  private async connectWebSocket(
    port: number,
    apiKey: string,
  ): Promise<{ ws: WebSocket; wsUrl: string }> {
    let lastErr: unknown = null;
    let lastUrl = `ws://localhost:${port}/`;

    for (let attempt = 0; attempt < MAX_WEBSOCKET_CONNECT_RETRIES; attempt++) {
      for (const host of ["localhost", "127.0.0.1"]) {
        const wsUrl = `ws://${host}:${port}/`;
        lastUrl = wsUrl;
        try {
          const ws = await new Promise<WebSocket>((resolve, reject) => {
            const socket = new WebSocket(wsUrl, {
              headers: { "x-goog-api-key": apiKey },
              maxPayload: 0, // unlimited (matches Python max_size=None)
            });
            socket.once("open", () => resolve(socket));
            socket.once("error", (err) => reject(err));
          });
          return { ws, wsUrl };
        } catch (err) {
          lastErr = err;
        }
      }
      await new Promise((r) => setTimeout(r, 100 * 2 ** attempt));
    }

    throw new Error(
      `Failed to connect to WebSocket at ${lastUrl} after ${MAX_WEBSOCKET_CONNECT_RETRIES} attempts: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
    );
  }

  /**
   * Validates configuration, discovers and spawns `localharness`, completes the
   * binary stdin/stdout bootstrap handshake, connects over WebSocket, sends
   * `initializeConversation`, and initializes {@link _connection}.
   *
   * Cleans up the socket and kills the child process if any startup step fails.
   *
   * @throws {AntigravityValidationError} If pre-flight connection validation fails.
   * @throws {Error} If binary discovery, process startup, WebSocket connection, or initialization fails.
   */
  async start(): Promise<void> {
    this._validateConnection();
    const binaryPath = discoverLocalHarnessBinary(this._env, this._binaryPath);
    const harnessConfig = this._buildHarnessConfig();

    const envMap = this._env ? { ...this._env } : {};
    const mergedEnv = this._env ? { ...process.env, ...envMap } : process.env;

    const inputConfigBuf = encodeInputConfig({
      storageDirectory: this._saveDir ?? "",
      clientInfo: {
        language: "typescript",
        version: SDK_VERSION,
        languageVersion: process.version,
        os: process.platform,
        osVersion: os.release(),
      },
      env: envMap,
    });

    const proc = spawn(binaryPath, [], {
      stdio: ["pipe", "pipe", "pipe"],
      env: mergedEnv,
    });

    const stderrChunks: string[] = [];
    proc.stderr?.on("data", (chunk: Buffer | string) => {
      stderrChunks.push(chunk.toString("utf8"));
    });

    let ws: WebSocket | null = null;
    let wsUrl = "";

    try {
      proc.stdin!.write(frameBinaryMessage(inputConfigBuf));

      const lenBuf = await readExactBytes(proc.stdout!, 4);
      const outLen = lenBuf.readUInt32LE(0);
      const outBuf = await readExactBytes(proc.stdout!, outLen);
      const outputConfig = decodeOutputConfig(outBuf);

      const connected = await this.connectWebSocket(outputConfig.port, outputConfig.apiKey);
      ws = connected.ws;
      wsUrl = connected.wsUrl;

      const initEvent: WireInitializeConversationEvent = { config: harnessConfig };
      const rawInitResp = await new Promise<string>((resolve, reject) => {
        ws!.once("message", (data) => {
          resolve(typeof data === "string" ? data : data.toString("utf8"));
        });
        ws!.once("error", reject);
        ws!.once("close", (code) =>
          reject(new Error(`WebSocket closed during initialization (code ${code})`)),
        );
        ws!.send(JSON.stringify(initEvent));
      });

      const initRespEvent = JSON.parse(rawInitResp) as WireOutputEvent;
      const initResp =
        initRespEvent.initializeConversationResponse ??
        initRespEvent.initialize_conversation_response;
      const parsed = parseInitializeResponse(initResp);

      warnIfSandboxUnavailable(harnessConfig.harnessSideTools?.runCommand, parsed.sandboxStatus);

      this._connection = new LocalConnection({
        process: proc,
        ws,
        toolRunner: this._toolRunner,
        hookRunner: this._hookRunner,
        initialHistory: parsed.history,
        env: this._env,
        debugConfig: this._debugConfig,
        dynamicPolicyMap: this._dynamicPolicyMap.size > 0 ? this._dynamicPolicyMap : null,
        initialUsage: parsed.cumulativeUsage,
        initialTrajectoryUsages: parsed.trajectoryUsages,
        sandboxStatus: parsed.sandboxStatus,
      });
    } catch (err) {
      try {
        ws?.close();
      } catch {
        // ignore
      }
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      const stderrText = stderrChunks.join("").trim();
      throw new Error(
        `Failed to initialize localharness${wsUrl ? ` at ${wsUrl}` : ""}: ${err instanceof Error ? err.message : String(err)}${stderrText ? `\nStderr: ${stderrText}` : ""}`,
      );
    }
  }

  /**
   * Disconnects and clears the active {@link LocalConnection} if one is open.
   */
  async close(): Promise<void> {
    if (this._connection) {
      const conn = this._connection;
      this._connection = null;
      await conn.disconnect();
    }
  }
}

registerLocalStrategyFactory((cfg: LocalAgentConfig, deps) => {
  return new LocalConnectionStrategy({
    toolRunner: deps.toolRunner,
    hookRunner: deps.hookRunner,
    models: cfg.models,
    systemInstructions: cfg._getSystemInstructions(),
    capabilitiesConfig: cfg.capabilities,
    compactionConfig: cfg._getEffectiveCompactionConfig(),
    conversationId: cfg.conversationId,
    sessionContinuationMode: cfg.sessionContinuationMode,
    saveDir: cfg._getOrCreateSaveDir(),
    workspaces: cfg.workspaces,
    appDataDir: cfg.appDataDir,
    skillsPaths: cfg.skillsPaths,
    inlineSkills: cfg.inlineSkills,
    mcpServers: cfg.mcpServers,
    env: cfg.env,
    subagents: cfg.subagents,
    debugConfig: cfg.debugConfig,
    retryConfig: cfg.retryConfig,
    budgetConfig: cfg.budgetConfig,
    policies: [...cfg.policies],
    tools: cfg.tools,
    binaryPath: cfg.binaryPath,
  });
});
