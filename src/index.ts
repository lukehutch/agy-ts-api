/**
 * Google Antigravity SDK for TypeScript (`@lukehutch/agy-ts-api`).
 *
 * Full port of the `google-antigravity` Python SDK v0.1.24, plus documented
 * `agy` CLI v1.6.1 extensions (`AgyCliAgentConfig`, `AgyAcpClient`,
 * `AgyCliManager`) and Gemini Live Voice Mode (`VoiceSession`,
 * `VoiceDictationSession`, `AgyMicServeClient`).
 *
 * Importing this entrypoint automatically registers all local connection
 * strategy factories (`LocalAgentConfig`, `LocalOpenAIAgentConfig`,
 * `LiteRTAgentConfig`).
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
 * await Agent.run(config, async (agent) => {
 *   const response = await agent.chat("Summarize this repository.");
 *   console.log(await response.text());
 * });
 * ```
 *
 * @packageDocumentation
 */

// Ensure all local connection strategy factories register on top-level import
import "./connections/local/local-connection.js";
import "./connections/local/local-openai-connection.js";
import "./connections/local/litert-connection.js";

// =============================================================================
// Submodule namespaces (matching `from google.antigravity import types, models, policy, hooks, triggers, beta`)
// =============================================================================

/** Canonical SDK boundary types, multimodal primitives, `ChatResponse`, and errors. */
export * as types from "./types.js";
/** Model selection, endpoint configuration (`GeminiAPIEndpoint`, `VertexEndpoint`), and defaults. */
export * as models from "./models.js";
/** Tool approval policies (`allow`, `deny`, `allowAll`, `denyAll`, `workspaceOnly`, etc.). */
export * as policy from "./policy/index.js";
/** Lifecycle hooks (`Hook`, `HookRunner`) and policy integration. */
export * as hooks from "./hooks/index.js";
/** Background triggers (`Trigger`, `TriggerRunner`) for asynchronous event notifications. */
export * as triggers from "./triggers/index.js";
/** Custom tool definition, schema validation, and execution (`defineTool`, `ToolRunner`, `ToolContext`). */
export * as tools from "./tools/index.js";
/** Layer 2 stateful `Conversation` session management. */
export * as conversation from "./conversation/index.js";
/** Connection strategies, `AgentConfig`, and backend implementations (local, OpenAI, LiteRT, `agy` CLI). */
export * as connections from "./connections/index.js";
/** Experimental SDK features such as workflow authoring helpers (`beta.workflows`). */
export * as beta from "./beta/index.js";
/** Shared SDK utility helpers. */
export * as utils from "./utils/index.js";
/** Gemini Live Voice Mode sessions, WebRTC gateway, audio codecs, and ephemeral token helpers. */
export * as voice from "./voice/index.js";

// =============================================================================
// Top-level exports matching `google.antigravity.__all__` (39 symbols)
// =============================================================================

/** Layer 1 high-level managed agent lifecycle class and workflow options. */
export { Agent } from "./agent.js";
export type { RunWorkflowOptions, AgentBetaNamespace } from "./agent.js";

/** Core connection, strategy, debug, and local backend configuration classes. */
export { AgentConfig, Connection, ConnectionStrategy, DebugConfig } from "./connections/connection.js";
export { LocalAgentConfig } from "./connections/local/local-connection-config.js";
export { LiteRTAgentConfig, LiteRTBackend } from "./connections/local/litert-connection-config.js";
export { LocalOpenAIAgentConfig } from "./connections/local/local-openai-connection-config.js";

// Bonus CLI & Voice top-level exports
/** `agy` CLI connection, ACP client, and process manager extensions. */
export {
  AgyCliAgentConfig,
  AgyCliConnection,
  AgyCliConnectionStrategy,
  AgyAcpClient,
  AgyCliManager,
} from "./connections/local/agy-cli-connection.js";
/** `agy --hub` server client: every backend RPC, agents, voice calls and dictation with the `agy` login. */
export { AgyHub, AgyHubConversation, AgyRpcError } from "./connections/local/agy-hub.js";
export {
  AgyHubAgentConfig,
  AgyHubConnection,
  AgyHubConnectionStrategy,
} from "./connections/local/agy-hub-connection.js";
export { AgyVoiceClient } from "./voice/agy-voice-client.js";
export { AgyDictationClient } from "./voice/agy-dictation-client.js";
/** Gemini Live Voice Mode sessions, microphone server client, WebRTC gateway, and audio utilities. */
export { VoiceSession, VoiceDictationSession } from "./voice/voice-session.js";
export { AgyMicServeClient } from "./voice/mic-serve-client.js";
export { GeminiLiveClient } from "./voice/gemini-live-client.js";
export { WebRtcVoicePeer, WebRtcVoiceGateway } from "./voice/webrtc-voice-gateway.js";
export { mintGeminiLiveEphemeralToken } from "./voice/ephemeral-token.js";
export { OpusAudioTranscoder, linearResamplePcm16 } from "./voice/audio-codec.js";

/** Custom tool authoring and execution primitives. */
export { ToolContext } from "./tools/tool-context.js";
export { defineTool, ToolRunner, ToolWithSchema } from "./tools/tool-runner.js";
/** Layer 2 stateful conversation session class and multi-turn sequential prompt queue. */
export { Conversation } from "./conversation/conversation.js";
export { PromptQueueSession } from "./conversation/prompt-queue.js";
export type {
  EnqueuedPromptOptions,
  PromptQueueSessionOptions,
  PromptQueueSnapshot,
  QueuedPromptHandle,
  QueuedPromptResult,
  QueuedPromptSnapshot,
  QueuedPromptStatus,
  SequentialTurnContext,
  SequentialTurnOutput,
  SequentialTurnRunner,
} from "./conversation/prompt-queue.js";

/** Re-exported canonical types, enums, media primitives, responses, and errors. */
export {
  AgentBehavior,
  AntigravityCancelledError,
  AntigravityConnectionError,
  AntigravityExecutionError,
  AntigravityValidationError,
  AskQuestionEntry,
  AskQuestionInteractionSpec,
  AskQuestionOption,
  Audio,
  BudgetConfig,
  BudgetScope,
  BuiltinSlashCommandName,
  BuiltinTools,
  BuiltinToolSets,
  CapabilitiesConfig,
  ChatResponse,
  CompactionConfig,
  CustomSystemInstructions,
  DEFAULT_IMAGE_GENERATION_MODEL,
  DEFAULT_MODEL,
  Document,
  GeminiAPIEndpoint,
  GeminiModelOptions,
  HookResult,
  Image,
  InlineSkill,
  McpStdioServer,
  McpStreamableHttpServer,
  ModelAPIRetryConfig,
  ModelEndpoint,
  ModelOutputRetryConfig,
  ModelTarget,
  ModelType,
  QuestionHookResult,
  QuestionResponse,
  RetryConfig,
  RunCommandConfig,
  SandboxStatus,
  ServiceTier,
  SessionContinuationMode,
  SlashCommand,
  Step,
  StepSource,
  StepStatus,
  StepTarget,
  StepType,
  StopArgs,
  StopDecision,
  StopHookResult,
  StopReason,
  StreamChunk,
  SubagentCapabilities,
  SubagentConfig,
  SubagentInheritSkillsConfig,
  SubagentNoneSkillsConfig,
  SubagentOverrideSkillsConfig,
  SubagentSkillsConfig,
  SystemInstructionSection,
  TemplatedSystemInstructions,
  Text,
  ThinkingLevel,
  Thought,
  ToolCall,
  ToolExecutionError,
  ToolOutputTruncationConfig,
  ToolResult,
  UsageMetadata,
  VertexEndpoint,
  Video,
  WorkflowProgress,
  WorkflowResult,
  fromBytes,
  fromFile,
} from "./types.js";

/** Re-exported canonical union types for prompt content, MCP servers, media, and instructions. */
export type {
  Content,
  ContentPrimitive,
  McpServerConfig,
  MediaPrimitive,
  SystemInstructions,
} from "./types.js";
