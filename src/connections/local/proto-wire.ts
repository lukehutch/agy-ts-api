/**
 * Wire protocol definitions for `antigravity.localharness`:
 *   1. Binary Protobuf encoder/decoder for the 4-byte LE length-prefixed
 *      stdio bootstrap (`InputConfig` -> `OutputConfig`).
 *   2. Canonical ProtoJSON TypeScript interfaces matching `localharness.proto`.
 */

import type { WirePolicyConfig } from "../../hooks/policy.js";
import type { WireStruct } from "../struct-converter.js";

// =============================================================================
// Binary Protobuf Codec (for stdio InputConfig / OutputConfig handshake)
// =============================================================================

/** Encodes an unsigned 32-bit integer using Protobuf base-128 varint encoding. */
function encodeVarint(value: number): number[] {
  const bytes: number[] = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return bytes;
}

/** Encodes a Protobuf field key tag `(fieldNumber << 3) | wireType` as a varint. */
function encodeTag(fieldNumber: number, wireType: number): number[] {
  return encodeVarint((fieldNumber << 3) | wireType);
}

/** Encodes a length-delimited UTF-8 string field (omitted when empty per proto3 defaults). */
function encodeStringField(fieldNumber: number, value: string): Buffer {
  if (!value) return Buffer.alloc(0);
  const strBuf = Buffer.from(value, "utf8");
  return Buffer.concat([
    Buffer.from(encodeTag(fieldNumber, 2)),
    Buffer.from(encodeVarint(strBuf.length)),
    strBuf,
  ]);
}

/** Encodes a varint uint32/int32 field (omitted when zero per proto3 defaults). */
function encodeUint32Field(fieldNumber: number, value: number): Buffer {
  if (!value) return Buffer.alloc(0);
  return Buffer.concat([
    Buffer.from(encodeTag(fieldNumber, 0)),
    Buffer.from(encodeVarint(value)),
  ]);
}

/** Encodes an embedded length-delimited submessage field (omitted when empty). */
function encodeMessageField(fieldNumber: number, payload: Buffer): Buffer {
  if (payload.length === 0) return Buffer.alloc(0);
  return Buffer.concat([
    Buffer.from(encodeTag(fieldNumber, 2)),
    Buffer.from(encodeVarint(payload.length)),
    payload,
  ]);
}

/**
 * SDK client metadata embedded in the binary `InputConfig` stdio bootstrap message.
 */
export interface ClientInfoProto {
  /** Client SDK language identifier (for example, `"typescript"`). */
  language?: string;
  /** Client SDK version string. */
  version?: string;
  /** Runtime version string (for example, Node.js version). */
  languageVersion?: string;
  /** Host operating system name. */
  os?: string;
  /** Host operating system release/version string. */
  osVersion?: string;
}

/**
 * Bootstrap configuration sent over `stdin` to launch the `localharness` WebSocket server.
 */
export interface InputConfigProto {
  /** Filesystem directory where `localharness` persists session storage. */
  storageDirectory?: string;
  /** Preferred TCP port to bind (`0` or omitted requests an ephemeral port). */
  port?: number;
  /** Network interface address to bind (for example, `"127.0.0.1"`). */
  bindAddress?: string;
  /** Optional SDK and host platform metadata reported to the harness. */
  clientInfo?: ClientInfoProto;
  /** Additional environment variables forwarded into the harness runtime. */
  env?: Record<string, string>;
}

/**
 * Bootstrap response returned by `localharness` over `stdout` once its server is listening.
 */
export interface OutputConfigProto {
  /** TCP port on which the harness WebSocket server is listening. */
  port: number;
  /** Ephemeral API key required to authenticate WebSocket connections. */
  apiKey: string;
}

/**
 * Encodes a {@link ClientInfoProto} submessage into binary Protobuf wire format.
 *
 * @param info - Client metadata fields to serialize.
 * @returns Binary Protobuf payload for `ClientInfo`.
 */
export function encodeClientInfo(info: ClientInfoProto): Buffer {
  return Buffer.concat([
    encodeStringField(1, info.language ?? ""),
    encodeStringField(2, info.version ?? ""),
    encodeStringField(3, info.languageVersion ?? ""),
    encodeStringField(4, info.os ?? ""),
    encodeStringField(5, info.osVersion ?? ""),
  ]);
}

/**
 * Encodes `antigravity.localharness.InputConfig` into binary Protobuf wire format.
 *
 * @param cfg - Bootstrap configuration fields to serialize.
 * @returns Unframed binary Protobuf payload (wrap with {@link frameBinaryMessage} before writing to stdio).
 */
export function encodeInputConfig(cfg: InputConfigProto): Buffer {
  const parts: Buffer[] = [];
  if (cfg.storageDirectory) {
    parts.push(encodeStringField(1, cfg.storageDirectory));
  }
  if (cfg.port) {
    parts.push(encodeUint32Field(2, cfg.port));
  }
  if (cfg.bindAddress) {
    parts.push(encodeStringField(3, cfg.bindAddress));
  }
  if (cfg.clientInfo) {
    parts.push(encodeMessageField(4, encodeClientInfo(cfg.clientInfo)));
  }
  if (cfg.env) {
    for (const [k, v] of Object.entries(cfg.env)) {
      // map<string, string> entry: key=1 (string), value=2 (string)
      const entryBuf = Buffer.concat([
        encodeStringField(1, k),
        encodeStringField(2, v),
      ]);
      parts.push(encodeMessageField(5, entryBuf));
    }
  }
  return Buffer.concat(parts);
}

/** Decodes a Protobuf base-128 varint starting at `offset` and returns its value and next byte offset. */
function decodeVarint(buf: Buffer, offset: number): { value: number; nextOffset: number } {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos++]!;
    result += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) {
      return { value: result, nextOffset: pos };
    }
    shift += 7;
    if (shift > 53) {
      throw new Error("Varint overflow while decoding protobuf message.");
    }
  }
  throw new Error("Truncated varint while decoding protobuf message.");
}

/**
 * Decodes `antigravity.localharness.OutputConfig` from binary Protobuf wire format
 * (`int32 port = 1; string api_key = 2;`), skipping unknown fields of standard wire types.
 *
 * @param buf - Unframed binary Protobuf payload read from `localharness` stdout.
 * @returns Decoded {@link OutputConfigProto} containing the listening port and API key.
 * @throws {Error} When a varint overflows/truncates or an unsupported wire type is encountered.
 */
export function decodeOutputConfig(buf: Buffer): OutputConfigProto {
  let port = 0;
  let apiKey = "";
  let pos = 0;
  while (pos < buf.length) {
    const tag = decodeVarint(buf, pos);
    pos = tag.nextOffset;
    const fieldNumber = tag.value >>> 3;
    const wireType = tag.value & 0x07;

    if (wireType === 0) {
      const val = decodeVarint(buf, pos);
      pos = val.nextOffset;
      if (fieldNumber === 1) {
        port = val.value | 0;
      }
    } else if (wireType === 2) {
      const len = decodeVarint(buf, pos);
      pos = len.nextOffset;
      const slice = buf.subarray(pos, pos + len.value);
      pos += len.value;
      if (fieldNumber === 2) {
        apiKey = slice.toString("utf8");
      }
    } else if (wireType === 1) {
      pos += 8;
    } else if (wireType === 5) {
      pos += 4;
    } else {
      throw new Error(`Unsupported protobuf wire type ${wireType} at offset ${pos}`);
    }
  }
  return { port, apiKey };
}

/**
 * Encodes `antigravity.localharness.OutputConfig` into binary Protobuf wire format
 * (primarily used for testing and mock harnesses).
 *
 * @param cfg - Output configuration containing the port and API key.
 * @returns Unframed binary Protobuf payload.
 */
export function encodeOutputConfig(cfg: OutputConfigProto): Buffer {
  return Buffer.concat([
    encodeUint32Field(1, cfg.port),
    encodeStringField(2, cfg.apiKey),
  ]);
}

/**
 * Wraps a binary Protobuf payload with the 4-byte little-endian uint32 length prefix
 * required by the `localharness` stdio bootstrap protocol.
 *
 * @param payload - Raw serialized Protobuf bytes.
 * @returns Length-prefixed frame buffer.
 */
export function frameBinaryMessage(payload: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

// =============================================================================
// ProtoJSON Wire Interfaces for WebSocket (`localharness.proto`)
// =============================================================================

/** ProtoJSON enum names for harness lifecycle hook callbacks. */
export type WireLifecycleHook =
  | "LIFECYCLE_HOOK_UNSPECIFIED"
  | "LIFECYCLE_HOOK_ON_SESSION_START"
  | "LIFECYCLE_HOOK_ON_SESSION_END"
  | "LIFECYCLE_HOOK_PRE_TURN"
  | "LIFECYCLE_HOOK_POST_TURN"
  | "LIFECYCLE_HOOK_PRE_TOOL"
  | "LIFECYCLE_HOOK_POST_TOOL"
  | "LIFECYCLE_HOOK_ON_TOOL_ERROR"
  | "LIFECYCLE_HOOK_ON_COMPACTION"
  | "LIFECYCLE_HOOK_STOP";

/** ProtoJSON enum names controlling agent autonomy vs. interactive behavior. */
export type WireAgentBehavior =
  | "AGENT_BEHAVIOR_UNSPECIFIED"
  | "AGENT_BEHAVIOR_AUTONOMOUS"
  | "AGENT_BEHAVIOR_INTERACTIVE"
  | "AGENT_BEHAVIOR_MINIMAL";

/** ProtoJSON enum names identifying the capability modality of a configured model. */
export type WireModelType =
  | "MODEL_TYPE_UNSPECIFIED"
  | "MODEL_TYPE_TEXT"
  | "MODEL_TYPE_IMAGE";

/** ProtoJSON enum names controlling how a conversation ID is created or resumed. */
export type WireSessionContinuationMode =
  | "SESSION_CONTINUATION_MODE_UNSPECIFIED"
  | "RESUME"
  | "CREATE_OR_RESUME"
  | "CREATE_ONLY";

/** ProtoJSON enum names returned to the harness in response to dynamic policy checks. */
export type WirePolicyEvaluationOutcome =
  | "POLICY_EVALUATION_OUTCOME_UNSPECIFIED"
  | "POLICY_EVALUATION_OUTCOME_ALLOW"
  | "POLICY_EVALUATION_OUTCOME_DENY"
  | "POLICY_EVALUATION_OUTCOME_NO_MATCH";

/** Optional generation parameters attached to Gemini API or Vertex endpoints. */
export interface WireGeminiModelOptions {
  thinkingLevel?: string;
  serviceTier?: string;
  maxOutputTokens?: number;
}

/** ProtoJSON endpoint specification for direct Gemini Developer API calls. */
export interface WireGeminiAPIEndpoint {
  baseUrl?: string;
  httpHeaders?: Record<string, string>;
  apiKey?: string;
  options?: WireGeminiModelOptions;
}

/** ProtoJSON endpoint specification for Google Cloud Vertex AI model calls. */
export interface WireVertexEndpoint {
  baseUrl?: string;
  httpHeaders?: Record<string, string>;
  project?: string;
  location?: string;
  apiKey?: string;
  options?: WireGeminiModelOptions;
}

/** ProtoJSON endpoint specification for self-hosted Gemma model endpoints. */
export interface WireGemmaEndpoint {
  baseUrl?: string;
}

/** ProtoJSON model binding entry mapping a model identifier to its backend endpoint and modalities. */
export interface WireModelConfig {
  name?: string;
  types?: WireModelType[];
  geminiApiEndpoint?: WireGeminiAPIEndpoint;
  vertexEndpoint?: WireVertexEndpoint;
  gemmaEndpoint?: WireGemmaEndpoint;
}

/** ProtoJSON representation of either full custom system instructions or appended prompt sections. */
export interface WireSystemInstructions {
  custom?: {
    part: Array<{ text?: string; title?: string }>;
  };
  appended?: {
    customIdentity?: string;
    appendedSections?: Array<{ title: string; content: string }>;
  };
}

/** ProtoJSON declaration for a client-executed custom tool exposed to the harness. */
export interface WireToolProto {
  name: string;
  description?: string;
  parametersJsonSchema?: string;
  responseJsonSchema?: string;
  deferLoading?: boolean;
}

/** ProtoJSON configuration for the harness-side `run_command` shell execution tool. */
export interface WireRunCommandToolConfig {
  enabled: boolean;
  maxTimeoutMs?: number;
  enableDaemonCommands?: boolean;
  enableSandbox?: boolean;
}

/** ProtoJSON configuration for harness-side subagent orchestration tools. */
export interface WireSubagentsConfig {
  enabled: boolean;
  maxNestingDepth?: number;
  allowedSubagents?: string[];
  disableDefineSubagentTool?: boolean;
  disableManageSubagentsTool?: boolean;
}

/** ProtoJSON capability toggles enabling or configuring built-in harness-side tools. */
export interface WireHarnessSideTools {
  find?: { enabled: boolean };
  runCommand?: WireRunCommandToolConfig;
  subagents?: WireSubagentsConfig;
  userQuestions?: { enabled: boolean };
  fileEdit?: { enabled: boolean };
  viewFile?: { enabled: boolean };
  writeToFile?: { enabled: boolean };
  grepSearch?: { enabled: boolean };
  listDir?: { enabled: boolean };
  generateImage?: { enabled: boolean };
  searchWeb?: { enabled: boolean };
  readUrlContent?: { enabled: boolean };
  manageTask?: { enabled: boolean };
  schedule?: { enabled: boolean };
  runWorkflow?: { enabled: boolean };
}

/** ProtoJSON connection and tool-filtering configuration for an MCP server. */
export interface WireMcpServerConfig {
  name: string;
  stdio?: {
    command: string;
    args?: string[];
    env?: Record<string, string>;
  };
  http?: {
    url: string;
    headers?: Record<string, string>;
  };
  enabledTools?: string[];
  disabledTools?: string[];
  timeoutSeconds?: number;
  forceAllToolsEager?: boolean;
}

/** ProtoJSON skills inheritance strategy for a custom subagent definition. */
export interface WireSubagentSkillsConfig {
  inheritConfig?: {
    extraSkillsPaths?: string[];
    skillNames?: string[];
  };
  noneConfig?: Record<string, never>;
  overrideConfig?: {
    skillsPaths?: string[];
  };
}

/** ProtoJSON definition for a named custom subagent available to the harness. */
export interface WireCustomAgent {
  name: string;
  description: string;
  systemInstructions?: WireSystemInstructions;
  harnessSideTools?: WireHarnessSideTools;
  tools?: WireToolProto[];
  skillsConfig?: WireSubagentSkillsConfig;
  agentBehavior?: WireAgentBehavior;
  model?: { name?: string };
}

/** ProtoJSON configuration for inline and directory-backed agent skills. */
export interface WireSkillsConfig {
  enabled?: boolean;
  skills?: Array<{
    skill?: {
      name: string;
      description: string;
      content: string;
      allowedTools?: string[];
      metadata?: Record<string, string>;
    };
    directoryPath?: string;
  }>;
}

/** ProtoJSON retry policy for model API calls and malformed model outputs. */
export interface WireRetryConfig {
  apiRetry?: {
    maxRetries?: number;
    initialSleepDurationMs?: number;
    exponentialMultiplier?: number;
    jitterRange?: number;
  };
  modelOutputRetry?: {
    maxRetries?: number;
  };
}

/** ProtoJSON execution and token budget limits enforced by the harness. */
export interface WireBudgetConfig {
  maxModelCalls?: number;
  maxToolCalls?: number;
  maxInputTokens?: string | number;
  maxOutputTokens?: string | number;
  maxTotalTokens?: string | number;
  scope?: "BUDGET_SCOPE_UNSPECIFIED" | "BUDGET_SCOPE_LIFETIME" | "BUDGET_SCOPE_FORWARD_LOOKING";
}

/** ProtoJSON context-compaction settings for long trajectories. */
export interface WireCompactionConfig {
  tokenThreshold?: number;
}

/** ProtoJSON configuration governing automatic truncation of oversized tool outputs. */
export interface WireToolOutputTruncation {
  truncate?: {
    maxTokens: number;
    saveFullOutput?: boolean;
  };
}

/** Top-level ProtoJSON harness initialization configuration sent in {@link WireInitializeConversationEvent}. */
export interface WireHarnessConfig {
  cascadeId?: string;
  sessionContinuationMode?: WireSessionContinuationMode;
  systemInstructions?: WireSystemInstructions;
  tools?: WireToolProto[];
  harnessSideTools?: WireHarnessSideTools;
  compactionThreshold?: number;
  workspaces?: Array<{ filesystemWorkspace: { directory: string } }>;
  skillsPaths?: string[];
  finishToolSchemaJson?: string;
  appDataDir?: string;
  mcpServers?: WireMcpServerConfig[];
  models?: WireModelConfig[];
  enabledHooks?: WireLifecycleHook[];
  customSubagents?: WireCustomAgent[];
  toolOutputTruncation?: WireToolOutputTruncation;
  retryConfig?: WireRetryConfig;
  policyConfig?: WirePolicyConfig;
  agentBehavior?: WireAgentBehavior;
  budgetConfig?: WireBudgetConfig;
  compactionConfig?: WireCompactionConfig;
  skillsConfig?: WireSkillsConfig;
  mcpMaxOutputBytes?: number;
}

/** Initial WebSocket handshake message sent from the SDK to initialize a conversation. */
export interface WireInitializeConversationEvent {
  config: WireHarnessConfig;
}

/** ProtoJSON media attachment inside a {@link WireUserInputPart} (accepts camelCase or snake_case keys). */
export interface WireUserInputMedia {
  mimeType?: string;
  mime_type?: string;
  description?: string;
  data?: string; // base64
}

/** Single multimodal element inside a {@link WireUserInput} message (text, media, or slash command). */
export interface WireUserInputPart {
  text?: string;
  media?: WireUserInputMedia;
  slashCommand?: { name: string };
  slash_command?: { name: string };
}

/** ProtoJSON user prompt message consisting of one or more {@link WireUserInputPart} entries. */
export interface WireUserInput {
  parts?: WireUserInputPart[];
}

/** Base64-encoded media blob attached to outbound {@link WireToolResponse} payloads. */
export interface WireMedia {
  mimeType: string;
  description?: string;
  data: string; // base64
}

/** ProtoJSON tool invocation request sent from `localharness` to execute a client-side tool. */
export interface WireToolCall {
  id?: string;
  name?: string;
  argumentsJson?: string;
  arguments_json?: string;
  arguments?: WireStruct | Record<string, unknown>;
  trajectoryId?: string;
  trajectory_id?: string;
}

/** ProtoJSON tool execution response returned by the SDK for a prior {@link WireToolCall}. */
export interface WireToolResponse {
  id: string;
  responseJson?: string;
  supplementalMedia?: WireMedia[];
  response?: WireStruct;
  errorMessage?: string;
}

/** Client-to-harness WebSocket input event envelope (`oneof` payload). */
export interface WireInputEvent {
  userInput?: WireUserInput;
  toolConfirmation?: {
    trajectoryId: string;
    stepIndex: number;
    accepted: boolean;
  };
  toolResponse?: WireToolResponse;
  questionResponse?: {
    trajectoryId: string;
    stepIndex: number;
    cancelled?: boolean;
    response?: {
      answers: Array<
        | { unanswered: true }
        | {
            multipleChoiceAnswer: {
              selectedChoiceIndices?: number[];
              freeformResponse?: string;
            };
          }
      >;
    };
  };
  haltRequest?: boolean;
  automatedTrigger?: string;
  callHookResponse?: WireCallHookResponse;
  sessionEndRequest?: boolean;
  policyDecisionResponse?: {
    requestId: string;
    outcome: WirePolicyEvaluationOutcome;
    denyReason?: string;
  };
}

/** ProtoJSON response correlating with a prior {@link WireCallHookRequest} by `requestId`. */
export interface WireCallHookResponse {
  requestId: string;
  preTurnResult?: {
    decision: "ALLOW" | "DENY" | "DECISION_UNSPECIFIED";
    reason?: string;
  };
  preToolResult?: {
    decision: "ALLOW" | "DENY" | "DECISION_UNSPECIFIED";
    reason?: string;
    modifiedArgs?: WireStruct;
  };
  emptyResult?: Record<string, never>;
  errorMessage?: string;
  onToolErrorResult?: {
    customErrorMessage: string;
  };
  stopResult?: {
    decision: "ALLOW_STOP" | "CONTINUE" | "DECISION_UNSPECIFIED";
    reason?: string;
  };
}

/** ProtoJSON token usage counters and service tier (accepts camelCase or snake_case keys). */
export interface WireUsageMetadata {
  promptTokenCount?: string | number;
  prompt_token_count?: string | number;
  cachedContentTokenCount?: string | number;
  cached_content_token_count?: string | number;
  candidatesTokenCount?: string | number;
  candidates_token_count?: string | number;
  thoughtsTokenCount?: string | number;
  thoughts_token_count?: string | number;
  totalTokenCount?: string | number;
  total_token_count?: string | number;
  serviceTier?: string;
  service_tier?: string;
}

/** Per-trajectory token usage entry associating a trajectory ID with its {@link WireUsageMetadata}. */
export interface WireTrajectoryUsageEntry {
  trajectoryId?: string;
  trajectory_id?: string;
  usage?: WireUsageMetadata;
}

/** ProtoJSON status indicating whether OS sandboxing is available in the local harness environment. */
export interface WireSandboxStatus {
  available?: boolean;
  unavailableReason?: string;
  unavailable_reason?: string;
}

/** Harness response to {@link WireInitializeConversationEvent}, including resumed history, usage, and sandbox status. */
export interface WireInitializeConversationResponse {
  cascadeId?: string;
  cascade_id?: string;
  history?: WireStepUpdate[];
  cumulativeUsage?: WireUsageMetadata;
  cumulative_usage?: WireUsageMetadata;
  trajectoryUsage?: WireTrajectoryUsageEntry[];
  trajectory_usage?: WireTrajectoryUsageEntry[];
  sandboxStatus?: WireSandboxStatus;
  sandbox_status?: WireSandboxStatus;
}

/** ProtoJSON interactive question entry presented to the user during `STATE_WAITING_FOR_USER`. */
export interface WireUserQuestion {
  multipleChoice?: {
    question?: string;
    choices?: string[];
    isMultiSelect?: boolean;
  };
  multiple_choice?: {
    question?: string;
    choices?: string[];
    is_multi_select?: boolean;
  };
}

/**
 * ProtoJSON streaming step-update frame emitted by `localharness`.
 *
 * Includes an index signature to carry oneof built-in tool submessages (`runCommand`,
 * `mcpTool`, `customTool`, `compaction`, `finish`, etc.) in either camelCase or snake_case.
 */
export interface WireStepUpdate {
  [key: string]: unknown;
  cascadeId?: string;
  cascade_id?: string;
  trajectoryId?: string;
  trajectory_id?: string;
  parentTrajectoryId?: string;
  parent_trajectory_id?: string;
  depth?: number;
  stepIndex?: number;
  step_index?: number;
  state?: string;
  source?: string;
  target?: string;
  errorMessage?: string;
  error_message?: string;
  thinking?: string;
  textDelta?: string;
  text_delta?: string;
  thinkingDelta?: string;
  thinking_delta?: string;
  text?: string;
  questionsRequest?: { questions?: WireUserQuestion[] };
  questions_request?: { questions?: WireUserQuestion[] };
  toolConfirmationRequest?: Record<string, unknown>;
  tool_confirmation_request?: Record<string, unknown>;
}

/** ProtoJSON trajectory lifecycle transition frame (`STATE_RUNNING`, `STATE_FULLY_IDLE`, `STATE_CANCELLED`). */
export interface WireTrajectoryStateUpdate {
  trajectoryId?: string;
  trajectory_id?: string;
  parentTrajectoryId?: string;
  parent_trajectory_id?: string;
  depth?: number;
  state?: string;
  error?: string;
  errorCode?: string;
  error_code?: string;
  stopReason?: string | number;
  stop_reason?: string | number;
}

/** Harness-to-client request invoking one of the registered SDK lifecycle hooks. */
export interface WireCallHookRequest {
  requestId?: string;
  request_id?: string;
  name?: string;
  type?: WireLifecycleHook | number;
  clientId?: string;
  client_id?: string;
  preTurnArgs?: { userInput?: WireUserInput; user_input?: WireUserInput; trajectoryId?: string };
  pre_turn_args?: { userInput?: WireUserInput; user_input?: WireUserInput; trajectory_id?: string };
  postTurnArgs?: { responseText?: string; response_text?: string; trajectoryId?: string };
  post_turn_args?: { responseText?: string; response_text?: string; trajectory_id?: string };
  preToolArgs?: {
    toolName?: string;
    tool_name?: string;
    argumentsJson?: string;
    arguments_json?: string;
    serverName?: string;
    server_name?: string;
    callId?: string;
    call_id?: string;
    trajectoryId?: string;
    trajectory_id?: string;
    stepIndex?: number;
    step_index?: number;
  };
  pre_tool_args?: WireCallHookRequest["preToolArgs"];
  postToolArgs?: {
    toolName?: string;
    tool_name?: string;
    result?: string;
    error?: string;
    serverName?: string;
    server_name?: string;
    callId?: string;
    call_id?: string;
    trajectoryId?: string;
    trajectory_id?: string;
    stepIndex?: number;
    step_index?: number;
  };
  post_tool_args?: WireCallHookRequest["postToolArgs"];
  onToolErrorArgs?: {
    toolName?: string;
    tool_name?: string;
    errorMessage?: string;
    error_message?: string;
    serverName?: string;
    server_name?: string;
    callId?: string;
    call_id?: string;
    trajectoryId?: string;
    trajectory_id?: string;
    stepIndex?: number;
    step_index?: number;
  };
  on_tool_error_args?: WireCallHookRequest["onToolErrorArgs"];
  onCompactionArgs?: {
    trajectoryId?: string;
    trajectory_id?: string;
    stepIndex?: number;
    step_index?: number;
    summary?: string;
  };
  on_compaction_args?: WireCallHookRequest["onCompactionArgs"];
  stopArgs?: {
    responseText?: string;
    response_text?: string;
    trajectoryId?: string;
    trajectory_id?: string;
    continuationCount?: number;
    continuation_count?: number;
    stopReason?: string | number;
    stop_reason?: string | number;
    errorMessage?: string;
    error_message?: string;
  };
  stop_args?: WireCallHookRequest["stopArgs"];
}

/** Harness-to-client request asking the SDK to evaluate a dynamic policy predicate or `askUser` handler. */
export interface WirePolicyDecisionRequest {
  requestId?: string;
  request_id?: string;
  ruleId?: string;
  rule_id?: string;
  toolArgs?: WireCallHookRequest["preToolArgs"];
  tool_args?: WireCallHookRequest["preToolArgs"];
  reason?: string;
}

/** ProtoJSON token usage delta/snapshot broadcast by `localharness`. */
export interface WireUsageUpdate {
  agents?: WireTrajectoryUsageEntry[];
  total?: WireUsageMetadata;
}

/** Harness-to-client WebSocket output event envelope (accepts camelCase or snake_case oneof fields). */
export interface WireOutputEvent {
  seqNum?: string | number;
  seq_num?: string | number;
  timestampMicros?: string | number;
  timestamp_micros?: string | number;
  stepUpdate?: WireStepUpdate;
  step_update?: WireStepUpdate;
  trajectoryStateUpdate?: WireTrajectoryStateUpdate;
  trajectory_state_update?: WireTrajectoryStateUpdate;
  toolCall?: WireToolCall;
  tool_call?: WireToolCall;
  initializeConversationResponse?: WireInitializeConversationResponse;
  initialize_conversation_response?: WireInitializeConversationResponse;
  callHookRequest?: WireCallHookRequest;
  call_hook_request?: WireCallHookRequest;
  sessionEndResponse?: boolean;
  session_end_response?: boolean;
  policyDecisionRequest?: WirePolicyDecisionRequest;
  policy_decision_request?: WirePolicyDecisionRequest;
  usageUpdate?: WireUsageUpdate;
  usage_update?: WireUsageUpdate;
}
