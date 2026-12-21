/**
 * Types and settings for Antigravity Voice Mode (`/voice live`) and Voice
 * Dictation (`/voice dictate`), aligned with `~/.gemini/antigravity-cli/settings.json`
 * and the Gemini Live API.
 */

import type { AskQuestionInteractionSpec, ToolCall } from "../types.js";

/**
 * Operating mode for Antigravity voice features.
 *
 * - `"auto"`: Automatically selects between live conversation and dictation.
 * - `"live"`: Full two-way conversational Voice Mode backed by Gemini Live.
 * - `"dictation"`: One-way speech-to-text drafting without auto-submission.
 */
export type VoiceMode = "auto" | "live" | "dictation";

/**
 * Current connection and conversational turn state of a {@link VoiceSession}.
 *
 * - `"disconnected"`: Not connected to Gemini Live.
 * - `"connecting"`: Establishing WebSocket / audio transport connections.
 * - `"listening"`: Connected and ready to capture user speech.
 * - `"thinking"`: Executing a delegated background agent task.
 * - `"speaking"`: Streaming spoken audio output from Gemini Live.
 * - `"paused"`: Session temporarily paused.
 */
export type VoiceCallState =
  | "disconnected"
  | "connecting"
  | "listening"
  | "thinking"
  | "speaking"
  | "paused";

/**
 * Persistence scope applied when a user approves a tool permission prompt.
 *
 * - `"once"`: Approve only this single invocation.
 * - `"conversation"`: Approve matching calls for the current conversation.
 * - `"project"`: Approve matching calls within the current project/workspace.
 * - `"global"`: Approve matching calls across all workspaces.
 */
export type VoiceApprovalScope = "once" | "conversation" | "project" | "global";

/**
 * User voice preferences corresponding to the `voice` configuration block in
 * `~/.gemini/antigravity-cli/settings.json`.
 */
export interface VoiceSettings {
  /** Selected voice operating mode (`"auto"`, `"live"`, or `"dictation"`). */
  voiceMode: VoiceMode;
  /** Gemini Live prebuilt voice name (e.g., `"Kore"`). */
  voice: string;
  /**
   * Whether full-duplex barge-in is enabled. When `false`, microphone audio is
   * replaced with silence while the agent is speaking to prevent acoustic echo.
   */
  fullDuplex: boolean;
  /** Playback volume in `[0, 100]`. */
  volume: number;
  /** Playback speed multiplier in `[0.5, 3.0]`. */
  playbackSpeed: number;
}

/**
 * Default {@link VoiceSettings} used when partial or no settings are provided.
 */
export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  voiceMode: "auto",
  voice: "Kore",
  fullDuplex: false,
  volume: 80,
  playbackSpeed: 1.0,
};

/**
 * A single utterance or system status record in a {@link VoiceSession} transcript.
 */
export interface VoiceTranscriptEntry {
  /** Monotonic session-scoped identifier (e.g., `"vt_1"`). */
  id: string;
  /** Originator of the transcript entry (`"user"`, `"agent"`, or `"system"`). */
  role: "user" | "agent" | "system";
  /** Trimmed transcript text. */
  text: string;
  /** Whether the transcription segment is finalized (`true`) or interim (`false`). */
  final: boolean;
  /** Unix epoch timestamp in milliseconds when the entry was recorded. */
  timestampMs: number;
}

/**
 * Represents a tool permission approval prompt currently awaiting user resolution.
 */
export interface PendingVoiceApproval {
  /** Unique session-scoped approval identifier (e.g., `"va_1"`). */
  id: string;
  /** SDK {@link ToolCall} requesting user permission. */
  toolCall: ToolCall;
  /** Optional explanation of why the tool call requires approval. */
  reason: string;
  /**
   * Whether safety classification flagged the tool call as destructive.
   * Destructive approvals cannot be granted by voice and require on-screen confirmation.
   */
  destructive: boolean;
  /** Human-readable reason the tool call was classified as destructive, if applicable. */
  destructiveReason?: string;
  /** Scopes that can be chosen when approving. All when absent. */
  allowedScopes?: VoiceApprovalScope[];
  /** Unix epoch timestamp in milliseconds when the approval prompt was created. */
  createdAtMs: number;
}

/**
 * Represents an `ask_question` interaction currently awaiting a voice or on-screen reply.
 */
export interface PendingVoiceQuestion {
  /** Unique session-scoped question identifier (e.g., `"vq_1"`). */
  id: string;
  /** Structured interaction specification describing questions and selectable options. */
  spec: AskQuestionInteractionSpec;
  /** Unix epoch timestamp in milliseconds when the question prompt was created. */
  createdAtMs: number;
}

/**
 * Discriminated union of all structured events emitted by {@link VoiceSession}
 * on both the catch-all `"event"` channel and each event's own `type` channel.
 */
export type VoiceSessionEvent =
  /** Call lifecycle state transition. */
  | { type: "state"; state: VoiceCallState }
  /** Raw PCM audio chunk synthesized by Gemini Live for playback. */
  | { type: "audioOut"; data: Buffer; mimeType: string }
  /** New user, agent, or system transcript entry. */
  | { type: "transcript"; entry: VoiceTranscriptEntry }
  /** Background agent task was started from a spoken request. */
  | { type: "taskStarted"; request: string; includesAudioClip: boolean }
  /** Periodic spoken progress summary emitted while a background task is running. */
  | { type: "taskProgress"; summary: string; elapsedSeconds: number }
  /** Background agent task finished and produced a final response. */
  | { type: "taskCompleted"; responseText: string; elapsedSeconds: number }
  /** Active background agent task was cancelled. */
  | { type: "taskCancelled"; reason?: string }
  /** A tool call requires user approval via voice or on-screen UI. */
  | { type: "approvalRequested"; approval: PendingVoiceApproval }
  /** A pending tool permission approval was resolved. */
  | {
      type: "approvalResolved";
      id: string;
      approved: boolean;
      via: "voice" | "screen";
      scope?: VoiceApprovalScope;
      alternative?: string;
    }
  /** An `ask_question` interaction was forwarded to the voice session. */
  | { type: "questionRequested"; question: PendingVoiceQuestion }
  /** A pending `ask_question` interaction was resolved. */
  | { type: "questionResolved"; id: string; via: "voice" | "screen" }
  /** Agent speech output was interrupted by user barge-in. */
  | { type: "interrupted" }
  /** Non-fatal or transport error encountered during the session. */
  | { type: "error"; error: Error }
  /** Voice session stopped and closed cleanly. */
  | { type: "closed"; durationSeconds: number };
