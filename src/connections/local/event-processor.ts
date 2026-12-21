/**
 * Event processor for `localharness` WebSocket `OutputEvent` frames.
 *
 * Port of `google.antigravity.connections.local.event_processor` (v0.1.24).
 */

import { HookRunner } from "../../hooks/hook-runner.js";
import { TurnContext } from "../../hooks/hooks.js";
import {
  Decision,
  Policy,
  evaluatePolicyPredicate,
  executeAskUserHandler,
} from "../../hooks/policy.js";
import { ToolRunner } from "../../tools/tool-runner.js";
import {
  AntigravityExecutionError,
  AskQuestionEntry,
  AskQuestionInteractionSpec,
  AskQuestionOption,
  BuiltinTools,
  MediaPrimitive,
  QuestionHookResult,
  SandboxStatus,
  ServiceTier,
  Step,
  StepInit,
  StepSource,
  StepStatus,
  StepTarget,
  StepType,
  StopReason,
  ToolCall,
  ToolResult,
  UsageMetadata,
  WorkflowProgress,
  isMediaPrimitive,
} from "../../types.js";
import {
  isContentProto,
  isStructured,
  toJsonFallback,
  toStruct,
  unwrapWireStruct,
} from "../struct-converter.js";
import { HookRouter } from "./hook-router.js";
import {
  PROTO_FIELD_TO_SDK_NAME,
  WIRE_PATH_ARGUMENT_KEYS,
  makeStepId,
  normalizeWirePath,
} from "./local-connection-config.js";
import { parseStopReason } from "./proto-converters.js";
import type {
  WireInitializeConversationResponse,
  WireInputEvent,
  WireOutputEvent,
  WirePolicyDecisionRequest,
  WirePolicyEvaluationOutcome,
  WireStepUpdate,
  WireToolCall,
  WireToolResponse,
  WireUsageMetadata,
} from "./proto-wire.js";
import {
  EditFileResult,
  FindFileResult,
  GenerateImageResult,
  ListDirectoryResult,
  ReadUrlContentResult,
  RunCommandResult,
  SearchDirectoryResult,
  SearchWebResult,
  ToolOutput,
} from "./types.js";

// =============================================================================
// Async Primitives (TypeScript equivalents of asyncio.Queue & asyncio.Event)
// =============================================================================

/**
 * Resettable asynchronous boolean flag (TypeScript equivalent of Python's `asyncio.Event`).
 */
export class AsyncEvent {
  private flag = false;
  private waiters: Array<() => void> = [];

  /**
   * Creates a new `AsyncEvent`.
   *
   * @param initiallySet - Initial flag state (`false` by default).
   */
  constructor(initiallySet = false) {
    this.flag = initiallySet;
  }

  /**
   * Reports whether the event flag is currently set.
   *
   * @returns `true` if set; otherwise `false`.
   */
  isSet(): boolean {
    return this.flag;
  }

  /**
   * Sets the event flag and wakes all currently awaiting callers.
   */
  set(): void {
    if (this.flag) return;
    this.flag = true;
    const list = this.waiters;
    this.waiters = [];
    for (const resolve of list) {
      resolve();
    }
  }

  /**
   * Resets the event flag to unset so future {@link wait} calls block until {@link set}.
   */
  clear(): void {
    this.flag = false;
  }

  /**
   * Returns a promise that resolves immediately if the flag is set, or once {@link set} is called.
   *
   * @returns Promise resolving when the event becomes set.
   */
  wait(): Promise<void> {
    if (this.flag) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
  }
}

/**
 * Unbounded FIFO asynchronous queue (TypeScript equivalent of Python's `asyncio.Queue`).
 *
 * @typeParam T - Item type stored in the queue.
 */
export class AsyncQueue<T> {
  private items: T[] = [];
  private waiters: Array<(val: T) => void> = [];

  /** Number of buffered items currently waiting to be consumed. */
  get size(): number {
    return this.items.length;
  }

  /**
   * Reports whether the queue currently contains no buffered items.
   *
   * @returns `true` if `size === 0`; otherwise `false`.
   */
  empty(): boolean {
    return this.items.length === 0;
  }

  /**
   * Enqueues an item, delivering it directly to the oldest waiting consumer if one exists.
   *
   * @param item - Value to push onto the queue.
   */
  put(item: T): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter(item);
    } else {
      this.items.push(item);
    }
  }

  /**
   * Dequeues the next available item, awaiting asynchronously if the queue is currently empty.
   *
   * @returns Promise resolving to the next FIFO item.
   */
  get(): Promise<T> {
    if (this.items.length > 0) {
      return Promise.resolve(this.items.shift()!);
    }
    return new Promise<T>((resolve) => {
      this.waiters.push(resolve);
    });
  }

  /**
   * Discards all buffered items without disturbing pending consumers.
   */
  drain(): void {
    this.items.length = 0;
  }
}

/** Sentinel enqueued to wake step consumers when a turn transitions back to idle. */
export const IDLE_SENTINEL = Symbol("IDLE_SENTINEL");

/** Sentinel enqueued to signal permanent termination of the step stream. */
export const CLOSE_SENTINEL = null;

/** Lookup tables converting wire step source, state, and target strings to SDK enums. */
const SOURCE_MAP: Record<string, StepSource> = {
  SOURCE_SYSTEM: StepSource.SYSTEM,
  SOURCE_USER: StepSource.USER,
  SOURCE_MODEL: StepSource.MODEL,
};

const STATUS_MAP: Record<string, StepStatus> = {
  STATE_ACTIVE: StepStatus.ACTIVE,
  STATE_DONE: StepStatus.DONE,
  STATE_WAITING_FOR_USER: StepStatus.WAITING_FOR_USER,
  STATE_ERROR: StepStatus.ERROR,
};

const TARGET_MAP: Record<string, StepTarget> = {
  TARGET_USER: StepTarget.USER,
  TARGET_ENVIRONMENT: StepTarget.ENVIRONMENT,
  TARGET_UNSPECIFIED: StepTarget.UNSPECIFIED,
};

// =============================================================================
// Media & Tool Result Extraction
// =============================================================================

/**
 * Recursively separates {@link MediaPrimitive} instances out of a tool return value so
 * JSON payloads and supplemental binary media attachments can be serialized independently.
 *
 * @param value - Arbitrary tool result value (primitive, array, plain object, or media).
 * @returns Tuple `[cleanedValue, extractedMedia]` where containers left empty collapse to `null`.
 */
export function extractMediaFromResult(value: unknown): [unknown, MediaPrimitive[]] {
  if (isMediaPrimitive(value)) {
    return [null, [value]];
  }
  if (Array.isArray(value)) {
    const cleaned: unknown[] = [];
    const media: MediaPrimitive[] = [];
    for (const item of value) {
      const [c, m] = extractMediaFromResult(item);
      media.push(...m);
      if (c !== null && c !== undefined) {
        cleaned.push(c);
      }
    }
    return [cleaned.length > 0 ? cleaned : null, media];
  }
  if (value !== null && typeof value === "object" && !(value instanceof Uint8Array)) {
    const cleaned: Record<string, unknown> = {};
    const media: MediaPrimitive[] = [];
    for (const [k, item] of Object.entries(value as Record<string, unknown>)) {
      const [c, m] = extractMediaFromResult(item);
      media.push(...m);
      if (c !== null && c !== undefined) {
        cleaned[k] = c;
      }
    }
    return [Object.keys(cleaned).length > 0 ? cleaned : null, media];
  }
  return [value, []];
}

/**
 * Checks recursively whether `obj` contains any structured Protobuf content extensions
 * that require Protobuf `Struct` serialization rather than plain JSON.
 *
 * @param obj - Value to inspect.
 * @returns `true` if any nested value satisfies `isContentProto`; otherwise `false`.
 */
export function hasProtoExtensions(obj: unknown): boolean {
  if (isContentProto(obj)) return true;
  if (isMediaPrimitive(obj) || typeof obj === "function") return false;
  if (Array.isArray(obj)) {
    return obj.some((v) => hasProtoExtensions(v));
  }
  if (obj !== null && typeof obj === "object" && !(obj instanceof Uint8Array)) {
    return Object.values(obj as Record<string, unknown>).some((v) => hasProtoExtensions(v));
  }
  return false;
}

/**
 * Parses a raw string result from a built-in harness-side tool into its strongly typed
 * {@link ToolOutput} class when a known parser exists.
 *
 * Falls back to wrapping non-JSON plain text for `EDIT_FILE` (`summary`) and
 * `FIND_FILE` (`output`), returning `null` for unrecognized tools or unparseable payloads.
 *
 * @param toolName - Canonical SDK built-in tool name.
 * @param resultStr - Raw string output returned by the harness.
 * @returns Typed {@link ToolOutput} instance, or `null` if no parser applies.
 */
export function extractToolResult(toolName: string, resultStr: string): ToolOutput | null {
  if (!resultStr) return null;
  const parsers: Record<string, (obj: Record<string, unknown>) => ToolOutput> = {
    [BuiltinTools.RUN_COMMAND]: (o) => new RunCommandResult(o as any),
    [BuiltinTools.LIST_DIR]: (o) => new ListDirectoryResult(o as any),
    [BuiltinTools.FIND_FILE]: (o) => new FindFileResult(o as any),
    [BuiltinTools.SEARCH_DIR]: (o) => new SearchDirectoryResult(o as any),
    [BuiltinTools.EDIT_FILE]: (o) => new EditFileResult(o as any),
    [BuiltinTools.GENERATE_IMAGE]: (o) => new GenerateImageResult(o as any),
    [BuiltinTools.SEARCH_WEB]: (o) => new SearchWebResult(o as any),
    [BuiltinTools.READ_URL_CONTENT]: (o) => new ReadUrlContentResult(o as any),
  };
  const factory = parsers[toolName];
  if (!factory) return null;
  try {
    const parsed = JSON.parse(resultStr);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return factory(parsed as Record<string, unknown>);
    }
  } catch {
    if (toolName === BuiltinTools.EDIT_FILE) {
      return new EditFileResult({ summary: resultStr });
    }
    if (toolName === BuiltinTools.FIND_FILE) {
      return new FindFileResult({ output: resultStr });
    }
  }
  return null;
}

/** Parses an optional numeric or numeric-string wire counter into a finite integer or `null`. */
function parseOptionalInt(val: string | number | undefined): number | null {
  if (val === undefined || val === null) return null;
  const n = typeof val === "number" ? val : Number(val);
  return Number.isFinite(n) ? n : null;
}

/** Validates a raw wire service-tier string against known {@link ServiceTier} enum values. */
function parseServiceTier(raw: string | undefined): ServiceTier | null {
  if (!raw) return null;
  const values = Object.values(ServiceTier) as string[];
  return values.includes(raw) ? (raw as ServiceTier) : null;
}

/**
 * Converts a ProtoJSON {@link WireUsageMetadata} object (camelCase or snake_case)
 * into an SDK {@link UsageMetadata} instance.
 *
 * @param wire - Raw wire usage metadata payload.
 * @returns Normalized {@link UsageMetadata}.
 */
export function parseUsageMetadata(wire: WireUsageMetadata): UsageMetadata {
  return new UsageMetadata({
    promptTokenCount: parseOptionalInt(wire.promptTokenCount ?? wire.prompt_token_count),
    cachedContentTokenCount: parseOptionalInt(
      wire.cachedContentTokenCount ?? wire.cached_content_token_count,
    ),
    candidatesTokenCount: parseOptionalInt(
      wire.candidatesTokenCount ?? wire.candidates_token_count,
    ),
    thoughtsTokenCount: parseOptionalInt(wire.thoughtsTokenCount ?? wire.thoughts_token_count),
    totalTokenCount: parseOptionalInt(wire.totalTokenCount ?? wire.total_token_count),
    serviceTier: parseServiceTier(wire.serviceTier ?? wire.service_tier),
  });
}

/** Extracts tool call arguments from either an unwrapped wire `Struct` object or a JSON string. */
function extractToolArgs(input: Record<string, unknown> | WireToolCall): Record<string, unknown> {
  if (!input || typeof input !== "object") return {};
  const rec = input as Record<string, unknown>;
  const rawArgs = rec.arguments ?? rec.args;
  if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    return unwrapWireStruct(rawArgs);
  }
  const argsJson = (rec.argumentsJson ?? rec.arguments_json) as string | undefined;
  if (typeof argsJson === "string" && argsJson.trim()) {
    try {
      const parsed = JSON.parse(argsJson);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore invalid JSON
    }
  }
  return {};
}

/** Parses a `run_workflow` step submessage into structured {@link WorkflowProgress} and normalized tool args. */
function parseRunWorkflowStep(
  subMsg: Record<string, unknown>,
): [WorkflowProgress, Record<string, unknown>] {
  const rawPath = subMsg.scriptPath ?? subMsg.script_path ?? "";
  const normalizedPath = typeof rawPath === "string" ? normalizeWirePath(rawPath) : "";
  const script = typeof subMsg.script === "string" ? subMsg.script : "";
  const description = typeof subMsg.description === "string" ? subMsg.description : "";
  const output = typeof subMsg.output === "string" ? subMsg.output : "";

  const progress = new WorkflowProgress({
    scriptPath: normalizedPath,
    script,
    description,
    output,
  });

  const toolArgs: Record<string, unknown> = {};
  if ("scriptPath" in subMsg || "script_path" in subMsg) {
    toolArgs.script_path = normalizedPath;
  }
  if ("script" in subMsg) toolArgs.script = script;
  if ("description" in subMsg) toolArgs.description = description;
  return [progress, toolArgs];
}

// =============================================================================
// LocalConnectionStep
// =============================================================================

/**
 * Initialization options for {@link LocalConnectionStep}, extending {@link StepInit}
 * with optional HTTP error status metadata.
 */
export interface LocalConnectionStepInit extends StepInit {
  /** HTTP status code associated with an error step (`0` when not applicable). */
  httpCode?: number;
}

/**
 * Local-harness {@link Step} specialization that preserves transport-level HTTP error codes
 * and parses ProtoJSON {@link WireStepUpdate} frames.
 */
export class LocalConnectionStep extends Step {
  /** HTTP status code reported on step errors (`0` if none). */
  httpCode: number;

  /**
   * Creates a new `LocalConnectionStep`.
   *
   * @param init - Step initialization fields.
   */
  constructor(init: LocalConnectionStepInit = {}) {
    super(init);
    this.httpCode = init.httpCode ?? 0;
  }

  /**
   * Returns a shallow clone of this step with optional field overrides.
   *
   * @param updates - Partial field overrides to apply to the cloned step.
   * @returns New {@link LocalConnectionStep} instance.
   */
  override clone(updates?: Partial<LocalConnectionStepInit>): LocalConnectionStep {
    const base = super.clone(updates);
    return new LocalConnectionStep({
      ...base,
      httpCode: updates?.httpCode ?? this.httpCode,
    });
  }

  /**
   * Constructs a {@link LocalConnectionStep} from a raw `localharness` {@link WireStepUpdate} payload,
   * decoding built-in/MCP/custom tool calls, normalized file paths, structured `FINISH` outputs,
   * and error fields.
   *
   * @param stepDict - Raw ProtoJSON step update object.
   * @returns Parsed {@link LocalConnectionStep}.
   */
  static fromDict(stepDict: WireStepUpdate): LocalConnectionStep {
    const trajId = (stepDict.trajectoryId ?? stepDict.trajectory_id ?? "") as string;
    const parentTrajId = (stepDict.parentTrajectoryId ??
      stepDict.parent_trajectory_id ??
      "") as string;
    const depthVal = (stepDict.depth ?? 0) as number;
    const stepIdx = (stepDict.stepIndex ?? stepDict.step_index ?? 0) as number;
    const idStr = makeStepId(trajId, stepIdx);

    const toolCalls: ToolCall[] = [];
    let activeToolName: string | null = null;
    let subMsg: Record<string, unknown> = {};

    for (const [protoField, sdkName] of Object.entries(PROTO_FIELD_TO_SDK_NAME)) {
      if (protoField in stepDict && stepDict[protoField] !== undefined) {
        activeToolName = sdkName;
        const val = stepDict[protoField];
        subMsg = val && typeof val === "object" ? (val as Record<string, unknown>) : {};
        break;
      }
    }

    let activeToolArgs: Record<string, unknown> = { ...subMsg };
    let workflowProgress: WorkflowProgress | null = null;
    if (activeToolName === BuiltinTools.RUN_WORKFLOW) {
      [workflowProgress, activeToolArgs] = parseRunWorkflowStep(subMsg);
    }

    let activeServerName: string | null = null;
    let activeToolId: string | null = null;

    const mcpDict = (stepDict.mcpTool ?? stepDict.mcp_tool) as Record<string, unknown> | undefined;
    if (!activeToolName && mcpDict && typeof mcpDict === "object") {
      activeServerName = (mcpDict.serverName ?? mcpDict.server_name ?? "") as string;
      activeToolName = (mcpDict.toolName ?? mcpDict.tool_name ?? "") as string;
      activeToolArgs = extractToolArgs(mcpDict);
    }

    const customDict = (stepDict.customTool ?? stepDict.custom_tool) as
      | Record<string, unknown>
      | undefined;
    if (!activeToolName && customDict && typeof customDict === "object") {
      const tcDict = (customDict.toolCall ?? customDict.tool_call ?? customDict) as Record<
        string,
        unknown
      >;
      if (tcDict && typeof tcDict === "object") {
        activeToolName = (tcDict.name ?? "") as string;
        activeToolId = (tcDict.id ?? null) as string | null;
        activeToolArgs = extractToolArgs(tcDict);
      }
    }

    if (activeToolName) {
      let canonicalPath: string | null = null;
      for (const pathKey of WIRE_PATH_ARGUMENT_KEYS) {
        const rawVal = activeToolArgs[pathKey];
        if (typeof rawVal === "string") {
          const normalized = normalizeWirePath(rawVal);
          activeToolArgs[pathKey] = normalized;
          canonicalPath = normalized;
        }
      }
      toolCalls.push(
        new ToolCall({
          name: activeToolName,
          args: activeToolArgs,
          id: activeToolId || makeStepId(trajId, stepIdx),
          stepId: makeStepId(trajId, stepIdx),
          canonicalPath,
          serverName: activeServerName,
        }),
      );
    }

    let stepType = StepType.UNKNOWN;
    if (stepDict.compaction !== undefined && stepDict.compaction !== null) {
      stepType = StepType.COMPACTION;
    } else if (stepDict.finish !== undefined && stepDict.finish !== null) {
      stepType = StepType.FINISH;
    } else if (activeToolName) {
      stepType = StepType.TOOL_CALL;
    } else if (stepDict.text) {
      stepType = StepType.TEXT_RESPONSE;
    } else if (stepDict.thinking) {
      stepType = StepType.THINKING;
    }

    const source =
      typeof stepDict.source === "string"
        ? (SOURCE_MAP[stepDict.source] ?? StepSource.UNKNOWN)
        : StepSource.UNKNOWN;
    const status =
      typeof stepDict.state === "string"
        ? (STATUS_MAP[stepDict.state] ?? StepStatus.UNKNOWN)
        : StepStatus.UNKNOWN;
    const target =
      typeof stepDict.target === "string"
        ? (TARGET_MAP[stepDict.target] ?? StepTarget.UNKNOWN)
        : StepTarget.UNKNOWN;

    const text = (stepDict.text ?? "") as string;
    const isCompleteResponse =
      source === StepSource.MODEL &&
      status === StepStatus.DONE &&
      Boolean(text) &&
      target === StepTarget.USER;

    let structuredOutput: unknown = null;
    if (stepType === StepType.FINISH) {
      const finishDict = (stepDict.finish ?? {}) as Record<string, unknown>;
      const outputString = (finishDict.outputString ?? finishDict.output_string) as
        | string
        | undefined;
      if (outputString) {
        try {
          structuredOutput = JSON.parse(outputString);
        } catch {
          console.warn("Failed to parse structured output JSON from FINISH step.");
        }
      }
    }

    const errorField =
      stepDict.error && typeof stepDict.error === "object"
        ? (stepDict.error as Record<string, unknown>)
        : {};
    const errorMsg =
      ((errorField.errorMessage ?? errorField.error_message) as string | undefined) ||
      ((stepDict.errorMessage ?? stepDict.error_message) as string | undefined) ||
      "";
    const httpCode = Number(errorField.httpCode ?? errorField.http_code ?? 0) || 0;

    return new LocalConnectionStep({
      id: idStr,
      stepIndex: stepIdx,
      trajectoryId: trajId,
      parentTrajectoryId: parentTrajId,
      depth: depthVal,
      type: stepType,
      source,
      status,
      target,
      content: text,
      contentDelta: ((stepDict.textDelta ?? stepDict.text_delta) as string | undefined) ?? "",
      thinking: (stepDict.thinking as string | undefined) ?? "",
      thinkingDelta:
        ((stepDict.thinkingDelta ?? stepDict.thinking_delta) as string | undefined) ?? "",
      toolCalls,
      error: errorMsg,
      httpCode,
      isCompleteResponse,
      structuredOutput,
      workflowProgress,
    });
  }
}

/**
 * Parsed payload returned by {@link parseInitializeResponse} from a conversation
 * initialization handshake.
 */
export interface InitializeResult {
  /** Previously persisted conversation steps when resuming an existing session. */
  history: Step[];
  /** Cumulative token usage across the resumed conversation, or `null` if unavailable. */
  cumulativeUsage: UsageMetadata | null;
  /** Per-trajectory token usage map keyed by trajectory ID. */
  trajectoryUsages: Record<string, UsageMetadata>;
  /** OS sandbox availability status reported by the harness, or `null` if omitted. */
  sandboxStatus: SandboxStatus | null;
}

/**
 * Parses a raw `localharness` {@link WireInitializeConversationResponse} into typed SDK structures.
 *
 * @param initResp - Wire initialization response, or `undefined`.
 * @returns Normalized {@link InitializeResult}.
 */
export function parseInitializeResponse(
  initResp: WireInitializeConversationResponse | undefined,
): InitializeResult {
  if (!initResp) {
    return {
      history: [],
      cumulativeUsage: null,
      trajectoryUsages: {},
      sandboxStatus: null,
    };
  }

  const history = (initResp.history ?? []).map((s) => LocalConnectionStep.fromDict(s));
  const rawCum = initResp.cumulativeUsage ?? initResp.cumulative_usage;
  const cumulativeUsage = rawCum ? parseUsageMetadata(rawCum) : null;

  const trajectoryUsages: Record<string, UsageMetadata> = {};
  for (const entry of initResp.trajectoryUsage ?? initResp.trajectory_usage ?? []) {
    const tid = entry.trajectoryId ?? entry.trajectory_id;
    if (tid && entry.usage) {
      trajectoryUsages[tid] = parseUsageMetadata(entry.usage);
    }
  }

  const rawSandbox = initResp.sandboxStatus ?? initResp.sandbox_status;
  const sandboxStatus = rawSandbox
    ? new SandboxStatus({
        available: Boolean(rawSandbox.available),
        unavailableReason: rawSandbox.unavailableReason ?? rawSandbox.unavailable_reason ?? null,
      })
    : null;

  return {
    history,
    cumulativeUsage,
    trajectoryUsages,
    sandboxStatus,
  };
}

// =============================================================================
// Step Tracker & Event Processors
// =============================================================================

/** Tracks per-step lifecycle transitions to deduplicate pre/post hooks and user-wait requests. */
class StepTracker {
  state = "STATE_UNSPECIFIED";
  preStepDispatched = false;
  postStepDispatched = false;
  private readonly handledRequests = new Set<string>();

  updateState(newState: string): void {
    if (this.state === "STATE_WAITING_FOR_USER" && newState !== "STATE_WAITING_FOR_USER") {
      this.handledRequests.clear();
    }
    this.state = newState;
  }

  markHandled(requestType: string): boolean {
    if (this.handledRequests.has(requestType)) return false;
    this.handledRequests.add(requestType);
    return true;
  }
}

/** Union of items pushed onto {@link BaseLocalEventProcessor.stepQueue}. */
export type StepQueueItem = LocalConnectionStep | Error | typeof IDLE_SENTINEL | null;

/**
 * Constructor options for {@link BaseLocalEventProcessor} and its subclasses.
 */
export interface EventProcessorInit {
  /** Optional lifecycle hook runner for step, turn, tool, and interaction hooks. */
  hookRunner?: HookRunner | null;
  /** Optional client-side tool runner for locally registered custom tools. */
  toolRunner?: ToolRunner | null;
  /** Map from dynamic policy rule IDs to {@link Policy} definitions evaluated on the client. */
  dynamicPolicyMap?: Map<string, Policy> | null;
  /** Initial cumulative token usage restored from a resumed conversation. */
  initialUsage?: UsageMetadata | null;
  /** Initial per-trajectory token usage map restored from a resumed conversation. */
  initialTrajectoryUsages?: Record<string, UsageMetadata> | null;
}

/**
 * Abstract base class managing step streaming, idle/session synchronization, usage accounting,
 * client tool execution, question interactions, and dynamic policy evaluation for local connections.
 */
export abstract class BaseLocalEventProcessor {
  /** Configured lifecycle hook runner, or `null` when hooks are disabled. */
  protected readonly hookRunner: HookRunner | null;
  /** Configured client-side tool runner, or `null` when no custom tools are registered. */
  protected readonly toolRunner: ToolRunner | null;
  /** Dynamic policy definitions indexed by wire rule ID. */
  protected readonly dynamicPolicyMap: Map<string, Policy>;

  /** FIFO stream queue delivering steps, errors, and lifecycle sentinels to consumers. */
  readonly stepQueue = new AsyncQueue<StepQueueItem>();
  /** Event signaled whenever the main trajectory is idle between turns. */
  readonly isIdle = new AsyncEvent(true);
  /** Event signaled once `localharness` acknowledges session termination. */
  readonly sessionEndDone = new AsyncEvent(false);
  /** Trajectory ID of the root (non-subagent) turn currently executing, if known. */
  mainTrajectoryId: string | null = null;

  /** In-flight asynchronous background handlers (hooks, tools, policies, questions). */
  protected readonly backgroundTasks = new Set<Promise<void>>();
  /** Active turn context used when no subclass-specific turn context overrides it. */
  protected currentTurnContext: TurnContext | null = null;
  /** Cumulative token usage across the session. */
  protected _cumulativeUsage: UsageMetadata;
  /** Per-trajectory token usage snapshots keyed by trajectory ID. */
  protected _trajectoryUsages: Record<string, UsageMetadata>;
  /** Stop reason reported on the most recent turn completion. */
  protected _turnStopReason: StopReason = StopReason.UNSPECIFIED;

  /**
   * Initializes shared event-processor state and clones any restored usage counters.
   *
   * @param init - Processor dependencies and optional restored usage metadata.
   */
  constructor(init: EventProcessorInit = {}) {
    this.hookRunner = init.hookRunner ?? null;
    this.toolRunner = init.toolRunner ?? null;
    this.dynamicPolicyMap = init.dynamicPolicyMap ? new Map(init.dynamicPolicyMap) : new Map();
    this._cumulativeUsage = init.initialUsage ? init.initialUsage.clone() : new UsageMetadata();
    this._trajectoryUsages = {};
    if (init.initialTrajectoryUsages) {
      for (const [k, v] of Object.entries(init.initialTrajectoryUsages)) {
        this._trajectoryUsages[k] = v.clone();
      }
    }
  }

  /**
   * Resets per-turn synchronization state (`isIdle`, `mainTrajectoryId`, stop reason,
   * and queued steps) immediately before sending a new user turn.
   */
  resetForTurn(): void {
    this.isIdle.clear();
    this.mainTrajectoryId = null;
    this._turnStopReason = StopReason.UNSPECIFIED;
    this.stepQueue.drain();
  }

  /** Cumulative {@link UsageMetadata} observed across the conversation so far. */
  get cumulativeUsage(): UsageMetadata {
    return this._cumulativeUsage;
  }

  /** Defensive copy of per-trajectory {@link UsageMetadata} keyed by trajectory ID. */
  get trajectoryUsages(): Record<string, UsageMetadata> {
    const out: Record<string, UsageMetadata> = {};
    for (const [k, v] of Object.entries(this._trajectoryUsages)) {
      out[k] = v.clone();
    }
    return out;
  }

  /** {@link StopReason} recorded for the most recently completed turn. */
  get _lastTurnStopReason(): StopReason {
    return this._turnStopReason;
  }

  /**
   * Waits for all tracked background tasks to settle and clears the tracking set.
   */
  async cancelBackgroundTasks(): Promise<void> {
    if (this.backgroundTasks.size > 0) {
      await Promise.allSettled([...this.backgroundTasks]);
      this.backgroundTasks.clear();
    }
  }

  /**
   * Returns the active {@link TurnContext} for hook dispatch, creating one from the
   * session context if none is currently stored.
   *
   * @returns Active {@link TurnContext}.
   * @throws {Error} When {@link hookRunner} is not configured.
   */
  protected getTurnContext(): TurnContext {
    if (!this.hookRunner) {
      throw new Error("HookRunner is not configured.");
    }
    return this.currentTurnContext ?? new TurnContext(this.hookRunner.sessionContext);
  }

  /**
   * Tracks an asynchronous handler promise in {@link backgroundTasks}, logging unhandled
   * rejections and removing the task automatically upon settlement.
   *
   * @param promise - Background operation to track.
   */
  protected runInBackground(promise: Promise<void>): void {
    const tracked = promise.catch((err) => {
      console.error("Background event processor task failed:", err);
    });
    this.backgroundTasks.add(tracked);
    tracked.finally(() => {
      this.backgroundTasks.delete(tracked);
    });
  }

  /**
   * Processes a single incoming {@link WireOutputEvent} frame from the transport.
   *
   * @param event - Decoded ProtoJSON output event.
   */
  abstract processEvent(event: WireOutputEvent): Promise<void>;

  /**
   * Enqueues a {@link LocalConnectionStep} for downstream consumers (stripping local custom
   * tool calls that will be emitted separately upon client execution), captures
   * {@link mainTrajectoryId} on first sight, and dispatches optional pre/post step hooks.
   *
   * @param stepObj - Parsed step to enqueue.
   * @param options - Controls whether `dispatchPreStep` and/or `dispatchPostStep` hooks fire.
   */
  protected async emitStep(
    stepObj: LocalConnectionStep,
    options?: { dispatchPre?: boolean; dispatchPost?: boolean },
  ): Promise<void> {
    let stepForQueue = stepObj;
    if (this.toolRunner && stepObj.toolCalls.length > 0) {
      const isLocalCustomTool = stepObj.toolCalls.some((tc) => this.toolRunner!.hasTool(tc.name));
      if (isLocalCustomTool) {
        stepForQueue = stepObj.clone({ toolCalls: [] });
      }
    }

    this.stepQueue.put(stepForQueue);

    if (this.mainTrajectoryId === null && stepObj.trajectoryId) {
      this.mainTrajectoryId = stepObj.trajectoryId;
    }

    if (options?.dispatchPre && this.hookRunner) {
      await this.hookRunner.dispatchPreStep(this.getTurnContext(), stepObj);
    }
    if (options?.dispatchPost && this.hookRunner) {
      await this.hookRunner.dispatchPostStep(this.getTurnContext(), stepObj);
    }
  }

  /**
   * Executes a single client-registered tool call through {@link toolRunner}, converting
   * thrown exceptions into an error-bearing {@link ToolResult}.
   *
   * @param tc - Tool invocation requested by the harness.
   * @returns Execution {@link ToolResult}, or `null` if no {@link toolRunner} is configured.
   */
  protected async executeClientTool(tc: ToolCall): Promise<ToolResult | null> {
    if (!this.toolRunner) {
      return null;
    }
    try {
      const results = await this.toolRunner.processToolCalls([tc]);
      return results[0] ?? null;
    } catch (err) {
      const errorObj = err instanceof Error ? err : new Error(String(err));
      return new ToolResult({
        id: tc.id,
        name: tc.name,
        error: errorObj.message,
        exception: errorObj,
      });
    }
  }

  /**
   * Normalizes a {@link ToolResult} into a JSON-object dictionary (`{ error }`, plain
   * object result as-is, or `{ result }` wrapper for primitives/arrays).
   *
   * @param result - Completed client tool result.
   * @returns Plain dictionary suitable for JSON serialization in `responseJson`.
   */
  toolResultToDict(result: ToolResult): Record<string, unknown> {
    if (result.error !== null) {
      return { error: result.error };
    }
    const output = result.result;
    if (output !== null && typeof output === "object" && !Array.isArray(output)) {
      return output as Record<string, unknown>;
    }
    return { result: output };
  }

  /**
   * Dispatches an agent-initiated list of user questions through registered interaction hooks.
   *
   * @param questionsList - Questions parsed from a `questionsRequest` step update.
   * @returns {@link QuestionHookResult} from the interaction hook, or `null` when no hooks or questions exist.
   */
  protected async dispatchQuestionInteraction(
    questionsList: AskQuestionEntry[],
  ): Promise<QuestionHookResult | null> {
    if (!this.hookRunner || questionsList.length === 0) return null;
    const ctx = this.getTurnContext();
    const [, questionRes] = await this.hookRunner.dispatchInteraction(
      ctx,
      new AskQuestionInteractionSpec({ questions: questionsList }),
    );
    return questionRes;
  }

  /**
   * Evaluates a client-side dynamic policy rule (predicate `when` and/or `askUser` callback)
   * in response to a harness {@link WirePolicyDecisionRequest}.
   *
   * @param ruleId - Dynamic policy rule identifier registered in {@link dynamicPolicyMap}.
   * @param reason - Optional reason forwarded by the harness.
   * @param toolCall - Tool invocation being evaluated against the policy.
   * @returns Tuple `[outcome, denyReason]` ready to send in `policyDecisionResponse`.
   */
  protected async evaluateDynamicPolicy(
    ruleId: string,
    reason: string,
    toolCall: ToolCall,
  ): Promise<[WirePolicyEvaluationOutcome, string]> {
    const p = this.dynamicPolicyMap.get(ruleId);
    if (!p) {
      return ["POLICY_EVALUATION_OUTCOME_DENY", `Unknown rule_id: ${ruleId}`];
    }
    try {
      if (p.when !== null) {
        const matched = await evaluatePolicyPredicate(p, toolCall);
        if (!matched) {
          return ["POLICY_EVALUATION_OUTCOME_NO_MATCH", ""];
        }
      }
      if (p.askUser !== null) {
        const effectiveReason = reason || p.reason;
        const allowed = await executeAskUserHandler(p, toolCall, effectiveReason);
        return [
          allowed ? "POLICY_EVALUATION_OUTCOME_ALLOW" : "POLICY_EVALUATION_OUTCOME_DENY",
          allowed ? "" : effectiveReason || `Denied by user (${p.name || p.tool}).`,
        ];
      }
      if (p.decision === Decision.ASK_USER) {
        return [
          "POLICY_EVALUATION_OUTCOME_DENY",
          `Policy '${p.name || p.tool}' requires askUser handler, but none was provided.`,
        ];
      }
      if (p.decision === Decision.DENY) {
        return [
          "POLICY_EVALUATION_OUTCOME_DENY",
          reason || p.reason || `Denied by policy '${p.name || p.tool}'.`,
        ];
      }
      if (p.decision === Decision.APPROVE) {
        return ["POLICY_EVALUATION_OUTCOME_ALLOW", ""];
      }
      return [
        "POLICY_EVALUATION_OUTCOME_DENY",
        `Unhandled policy decision '${p.decision}' for '${p.name || p.tool}'.`,
      ];
    } catch (err) {
      return [
        "POLICY_EVALUATION_OUTCOME_DENY",
        `Policy evaluation error: ${err instanceof Error ? err.message : String(err)}`,
      ];
    }
  }
}

/**
 * Concrete {@link BaseLocalEventProcessor} implementation for the `localharness` WebSocket
 * protocol, routing policy checks, lifecycle hooks, step updates, usage updates, trajectory
 * state transitions, user questions, tool confirmations, and client tool calls.
 */
export class LocalHarnessEventProcessor extends BaseLocalEventProcessor {
  private readonly sendInputEvent: (event: WireInputEvent) => Promise<void>;
  private readonly hookRouter: HookRouter | null;
  private readonly stepTrackers = new Map<string, StepTracker>();

  /**
   * Creates a new `LocalHarnessEventProcessor`.
   *
   * @param init - Processor dependencies plus `sendInputEventFn` for replying over WebSocket.
   */
  constructor(
    init: EventProcessorInit & {
      sendInputEventFn: (event: WireInputEvent) => Promise<void>;
    },
  ) {
    super(init);
    this.sendInputEvent = init.sendInputEventFn;
    this.hookRouter = init.hookRunner
      ? new HookRouter(init.hookRunner, this.sendInputEvent, extractToolResult)
      : null;
  }

  /**
   * Prefers the active {@link TurnContext} tracked by {@link HookRouter} when present,
   * falling back to {@link BaseLocalEventProcessor.getTurnContext}.
   *
   * @returns Active {@link TurnContext}.
   */
  protected override getTurnContext(): TurnContext {
    if (this.hookRouter?.currentTurnContext) {
      return this.hookRouter.currentTurnContext;
    }
    return super.getTurnContext();
  }

  /**
   * Dispatches a decoded `localharness` {@link WireOutputEvent} frame to the appropriate
   * synchronous or background handler.
   *
   * @param event - Incoming WebSocket output event from `localharness`.
   */
  async processEvent(event: WireOutputEvent): Promise<void> {
    const policyReq = event.policyDecisionRequest ?? event.policy_decision_request;
    if (policyReq) {
      this.runInBackground(this.handlePolicyDecisionRequest(policyReq));
      return;
    }

    const hookReq = event.callHookRequest ?? event.call_hook_request;
    if (hookReq) {
      if (this.hookRouter) {
        this.runInBackground(this.hookRouter.handle(hookReq));
      } else {
        this.runInBackground(
          this.sendInputEvent({
            callHookResponse: {
              requestId: hookReq.requestId ?? hookReq.request_id ?? "",
              emptyResult: {},
            },
          }),
        );
      }
      return;
    }

    if (event.sessionEndResponse !== undefined || event.session_end_response !== undefined) {
      this.sessionEndDone.set();
      return;
    }

    const stepUpdate = event.stepUpdate ?? event.step_update;
    if (stepUpdate) {
      const trajId = (stepUpdate.trajectoryId ?? stepUpdate.trajectory_id ?? "") as string;
      const stepIdx = (stepUpdate.stepIndex ?? stepUpdate.step_index ?? 0) as number;
      const stateStr = (stepUpdate.state ?? "STATE_UNSPECIFIED") as string;
      const stepKey = `${trajId}:${stepIdx}`;

      let tracker = this.stepTrackers.get(stepKey);
      if (!tracker) {
        tracker = new StepTracker();
        this.stepTrackers.set(stepKey, tracker);
      }
      tracker.updateState(stateStr);

      const stepObj = LocalConnectionStep.fromDict(stepUpdate);
      const dispatchPre =
        !tracker.preStepDispatched &&
        this.hookRunner !== null &&
        stateStr !== "STATE_UNSPECIFIED";
      if (dispatchPre) tracker.preStepDispatched = true;

      const isTerminal = stateStr === "STATE_DONE" || stateStr === "STATE_ERROR";
      const dispatchPost = isTerminal && !tracker.postStepDispatched && this.hookRunner !== null;
      if (dispatchPost) tracker.postStepDispatched = true;

      await this.emitStep(stepObj, { dispatchPre, dispatchPost });

      if (stateStr === "STATE_WAITING_FOR_USER") {
        if (stepUpdate.questionsRequest || stepUpdate.questions_request) {
          if (tracker.markHandled("questions_request")) {
            this.runInBackground(this.handleQuestionRequest(stepUpdate));
          }
        }
        if (stepUpdate.toolConfirmationRequest || stepUpdate.tool_confirmation_request) {
          if (tracker.markHandled("tool_confirmation_request")) {
            this.runInBackground(this.handleToolConfirmationRequest(stepUpdate));
          }
        }
      }
      return;
    }

    const usageUpdate = event.usageUpdate ?? event.usage_update;
    if (usageUpdate) {
      if (usageUpdate.total) {
        this._cumulativeUsage = parseUsageMetadata(usageUpdate.total);
      }
      for (const entry of usageUpdate.agents ?? []) {
        const tid = entry.trajectoryId ?? entry.trajectory_id;
        if (tid && entry.usage) {
          this._trajectoryUsages[tid] = parseUsageMetadata(entry.usage);
        }
      }
      return;
    }

    const tsu = event.trajectoryStateUpdate ?? event.trajectory_state_update;
    if (tsu) {
      const trajId = tsu.trajectoryId ?? tsu.trajectory_id ?? "";
      const isSubagent =
        Boolean(this.mainTrajectoryId) && Boolean(trajId) && trajId !== this.mainTrajectoryId;
      if (isSubagent) {
        return;
      }

      const stopReasonRaw = tsu.stopReason ?? tsu.stop_reason;
      if (stopReasonRaw) {
        this._turnStopReason = parseStopReason(stopReasonRaw);
      }

      if (tsu.state === "STATE_RUNNING") {
        if (this.isIdle.isSet()) this.isIdle.clear();
      } else if (tsu.state === "STATE_FULLY_IDLE") {
        if (tsu.error) {
          this.stepQueue.put(new AntigravityExecutionError(tsu.error));
        }
        this.isIdle.set();
        this.stepQueue.put(IDLE_SENTINEL);
      } else if (tsu.state === "STATE_CANCELLED") {
        const msg = tsu.error || "Turn cancelled";
        this.stepQueue.put(new AntigravityExecutionError(msg));
        this.isIdle.set();
        this.stepQueue.put(IDLE_SENTINEL);
      }
      return;
    }

    const toolCall = event.toolCall ?? event.tool_call;
    if (toolCall) {
      this.runInBackground(this.handleToolCall(toolCall));
    }
  }

  /**
   * Handles a `STATE_WAITING_FOR_USER` step containing a `questionsRequest`, invoking
   * interaction hooks and replying to the harness with a `questionResponse` event.
   *
   * @param stepUpdate - Step update frame containing `questionsRequest`.
   */
  async handleQuestionRequest(stepUpdate: WireStepUpdate): Promise<void> {
    const qReq = stepUpdate.questionsRequest ?? stepUpdate.questions_request;
    const rawQuestions = qReq?.questions ?? [];
    const trajId = (stepUpdate.trajectoryId ?? stepUpdate.trajectory_id ?? "") as string;
    const stepIndex = (stepUpdate.stepIndex ?? stepUpdate.step_index ?? 0) as number;

    try {
      const questionsList: AskQuestionEntry[] = [];
      const indicesToHook: number[] = [];

      rawQuestions.forEach((uq, idx) => {
        const mc = uq.multipleChoice ?? uq.multiple_choice;
        if (mc) {
          const opts = (mc.choices ?? []).map(
            (choice, j) => new AskQuestionOption({ id: String(j + 1), text: choice }),
          );
          questionsList.push(
            new AskQuestionEntry({
              question: mc.question ?? "",
              options: opts,
              isMultiSelect: Boolean((mc as any).isMultiSelect ?? (mc as any).is_multi_select),
            }),
          );
          indicesToHook.push(idx);
        }
      });

      const answers: Array<
        | { unanswered: true }
        | {
            multipleChoiceAnswer: {
              selectedChoiceIndices?: number[];
              freeformResponse?: string;
            };
          }
      > = rawQuestions.map(() => ({ unanswered: true as const }));

      if (this.hookRunner && questionsList.length > 0) {
        const res = await this.dispatchQuestionInteraction(questionsList);
        if (res) {
          for (let i = 0; i < Math.min(indicesToHook.length, res.responses.length); i++) {
            const origIdx = indicesToHook[i]!;
            const r = res.responses[i]!;
            if (r.skipped) {
              answers[origIdx] = { unanswered: true };
            } else {
              const selectedChoiceIndices: number[] = [];
              for (const optId of r.selectedOptionIds ?? []) {
                const parsed = Number.parseInt(optId, 10);
                if (!Number.isNaN(parsed)) {
                  selectedChoiceIndices.push(parsed - 1);
                }
              }
              answers[origIdx] = {
                multipleChoiceAnswer: {
                  ...(selectedChoiceIndices.length > 0 ? { selectedChoiceIndices } : {}),
                  ...(r.freeformResponse ? { freeformResponse: r.freeformResponse } : {}),
                },
              };
            }
          }
        }
      }

      await this.sendInputEvent({
        questionResponse: {
          trajectoryId: trajId,
          stepIndex,
          response: { answers },
        },
      });
    } catch (err) {
      const answers = rawQuestions.map(() => ({
        multipleChoiceAnswer: {
          freeformResponse: `SDK error processing question: ${err instanceof Error ? err.message : String(err)}`,
        },
      }));
      await this.sendInputEvent({
        questionResponse: {
          trajectoryId: trajId,
          stepIndex,
          response: { answers },
        },
      });
    }
  }

  /**
   * Handles a `STATE_WAITING_FOR_USER` step containing a `toolConfirmationRequest`
   * by sending an accepting `toolConfirmation` event back to `localharness`.
   *
   * @param stepUpdate - Step update frame containing `toolConfirmationRequest`.
   */
  async handleToolConfirmationRequest(stepUpdate: WireStepUpdate): Promise<void> {
    const trajId = (stepUpdate.trajectoryId ?? stepUpdate.trajectory_id ?? "") as string;
    const stepIndex = (stepUpdate.stepIndex ?? stepUpdate.step_index ?? 0) as number;
    await this.sendInputEvent({
      toolConfirmation: {
        trajectoryId: trajId,
        stepIndex,
        accepted: true,
      },
    });
  }

  /**
   * Executes a client-side {@link WireToolCall} requested by `localharness`, enqueuing
   * active and completion {@link LocalConnectionStep} entries and sending the serialized
   * result back to the harness.
   *
   * @param toolCall - Wire tool invocation frame.
   */
  async handleToolCall(toolCall: WireToolCall): Promise<void> {
    const id = toolCall.id ?? "";
    const name = toolCall.name ?? "";
    const trajectoryId = toolCall.trajectoryId ?? toolCall.trajectory_id ?? "";

    try {
      const args = extractToolArgs(toolCall);
      const tc = new ToolCall({ id, name, args });

      const toolCallStep = new LocalConnectionStep({
        id,
        stepIndex: 1,
        trajectoryId,
        type: StepType.TOOL_CALL,
        source: StepSource.MODEL,
        target: StepTarget.ENVIRONMENT,
        status: StepStatus.ACTIVE,
        toolCalls: [tc],
      });
      this.stepQueue.put(toolCallStep);

      const result = await this.executeClientTool(tc);
      if (result !== null) {
        const doneStep = toolCallStep.clone({
          status: result.error !== null ? StepStatus.ERROR : StepStatus.DONE,
          error: result.error ?? "",
        });
        if (result.error === null && result.result !== null && result.result !== undefined) {
          const [value] = extractMediaFromResult(result.result);
          doneStep.content =
            typeof value === "string"
              ? value
              : value !== null && value !== undefined
                ? JSON.stringify(value)
                : "";
        }
        this.stepQueue.put(doneStep);
        await this.sendToolResults([result]);
      }
    } catch (err) {
      await this.sendToolResults([
        new ToolResult({
          id,
          name,
          error: `Internal SDK error: ${err instanceof Error ? err.message : String(err)}`,
        }),
      ]);
    }
  }

  /**
   * Serializes one or more client {@link ToolResult} entries into `toolResponse` input
   * events (handling errors, Protobuf content extensions, and supplemental media blobs)
   * and transmits each to `localharness`.
   *
   * @param results - Completed tool results to send.
   * @throws {Error} When any {@link ToolResult} is missing its correlation `id`.
   */
  async sendToolResults(results: readonly ToolResult[]): Promise<void> {
    for (const result of results) {
      if (!result.id) {
        throw new Error(
          `ToolResult for '${result.name}' is missing an id. The LocalConnection protocol requires an id to correlate results with calls.`,
        );
      }
      let response: WireToolResponse;
      if (result.error !== null) {
        response = {
          id: result.id,
          errorMessage: result.error,
        };
      } else if (hasProtoExtensions(result.result)) {
        const resData = isStructured(result.result)
          ? result.result
          : { result: result.result };
        response = {
          id: result.id,
          response: toStruct(resData),
          responseJson: JSON.stringify(toJsonFallback(resData)),
        };
      } else {
        const [cleaned, media] = extractMediaFromResult(result.result);
        const finalVal =
          media.length > 0 && cleaned === null
            ? `Returned ${media.length} media attachment(s).`
            : cleaned;
        const resultForJson =
          media.length > 0 ? result.clone({ result: finalVal }) : result;
        response = {
          id: result.id,
          responseJson: JSON.stringify(this.toolResultToDict(resultForJson)),
          ...(media.length > 0
            ? {
                supplementalMedia: media.map((m) => ({
                  mimeType: m.mimeType,
                  data: Buffer.from(m.data).toString("base64"),
                  ...(m.description ? { description: m.description } : {}),
                })),
              }
            : {}),
        };
      }
      await this.sendInputEvent({ toolResponse: response });
    }
  }

  /** Evaluates an incoming dynamic policy check request and sends back `policyDecisionResponse`. */
  private async handlePolicyDecisionRequest(req: WirePolicyDecisionRequest): Promise<void> {
    const requestId = req.requestId ?? req.request_id ?? "";
    const ruleId = req.ruleId ?? req.rule_id ?? "";
    const toolArgs = req.toolArgs ?? req.tool_args;

    let argsDict: Record<string, unknown> = {};
    const argsJson = toolArgs?.argumentsJson ?? toolArgs?.arguments_json;
    if (argsJson) {
      try {
        argsDict = JSON.parse(argsJson) as Record<string, unknown>;
      } catch {
        argsDict = {};
      }
    }

    const tc = new ToolCall({
      name: toolArgs?.toolName ?? toolArgs?.tool_name ?? "",
      args: argsDict,
      serverName: toolArgs?.serverName ?? toolArgs?.server_name ?? null,
    });
    const [outcome, denyReason] = await this.evaluateDynamicPolicy(
      ruleId,
      req.reason ?? "",
      tc,
    );
    await this.sendInputEvent({
      policyDecisionResponse: {
        requestId,
        outcome,
        ...(denyReason ? { denyReason } : {}),
      },
    });
  }
}
