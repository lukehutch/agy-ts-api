/**
 * Antigravity Voice Mode (`VoiceSession`) and Voice Dictation
 * (`VoiceDictationSession`) built on official Gemini Live API + SDK Agent/Conversation
 * + optional `agy mic-serve` PCM transport.
 *
 * Implements the full documented Antigravity Voice Mode architecture:
 *  - Spoken task submission (optionally attaching the recent spoken Audio WAV clip)
 *  - Mid-flight task steering and cancellation
 *  - On-demand status queries & optional periodic spoken progress updates (30s default)
 *  - Voice permission approval bridge (`PreToolCallDecideHook` & `AskUserHandler`)
 *    with strict destructive-action safety gating (destructive commands cannot be
 *    approved by voice; they require on-screen confirmation, though voice denial works)
 *  - Voice `ask_question` bridge (`OnInteractionHook`)
 *  - Half-duplex echo-safe mic muting while the agent speaks (or full-duplex barge-in)
 *  - Session transcript capture
 */

import { EventEmitter } from "node:events";
import type { Agent } from "../agent.js";
import type { Conversation } from "../conversation/conversation.js";
import {
  HookContext,
  OnInteractionHook,
  PreToolCallDecideHook,
} from "../hooks/hooks.js";
import type { AskUserHandler } from "../hooks/policy.js";
import type {
  AgyHubConversation,
  AgyInteractionResolvedEvent,
  AgyPermissionRequest,
  AgyQuestionRequest,
  AgyStepEvent,
} from "../connections/local/agy-hub.js";
import {
  AskQuestionEntry,
  AskQuestionInteractionSpec,
  AskQuestionOption,
  Audio,
  BuiltinTools,
  ChatResponse,
  Content,
  HookResult,
  QuestionHookResult,
  QuestionResponse,
  ToolCall,
} from "../types.js";
import { AgyDictationClient, type AgyDictationClientOptions } from "./agy-dictation-client.js";
import { AgyVoiceClient, type AgyVoiceClientOptions } from "./agy-voice-client.js";
import { extractSpokenRequest } from "./agy-voice-wire.js";
import { GEMINI_INPUT_SAMPLE_RATE, parsePcmSampleRate } from "./audio-codec.js";
import {
  GeminiLiveClient,
  GeminiLiveClientOptions,
  GeminiLiveFunctionCall,
  GeminiLiveFunctionDeclaration,
  GeminiLiveRealtimeInputConfig,
} from "./gemini-live-client.js";
import type { LiveTranscription, LiveVoiceClient } from "./live-voice-client.js";
import {
  AgyMicServeClient,
  MIC_SERVE_BYTES_PER_SECOND,
  MIC_SERVE_MIME_TYPE,
  pcm16ToWav,
} from "./mic-serve-client.js";
import {
  DEFAULT_VOICE_SETTINGS,
  PendingVoiceApproval,
  PendingVoiceQuestion,
  VoiceApprovalScope,
  VoiceCallState,
  VoiceSessionEvent,
  VoiceSettings,
  VoiceTranscriptEntry,
} from "./types.js";
import {
  PcmVoiceActivityDetector,
  type VoiceSilenceSuppressionMode,
  type VoiceSilenceSuppressionOptions,
  type VoiceVadStats,
} from "./vad.js";
import { classifyVoiceApprovalSafety } from "./voice-safety.js";

/**
 * Default system prompt instructing the Gemini Live partner on natural speech,
 * background task delegation, steering, permission safety rules, and question prompts.
 */
const DEFAULT_VOICE_SYSTEM_INSTRUCTION = `You are Antigravity's spoken Voice Mode partner.
Speak concisely, naturally, and warmly, like a teammate on a call.
- Answer small talk or questions about prior results directly without starting a background task.
- For any request that inspects files, edits code, runs commands, searches the web, or needs tools, call \`submit_task\` immediately, confirm briefly what you're starting, and tell the user on the first task that you work quietly by default unless they ask for progress updates.
- If the user steers, corrects, or adds detail while a task is running, call \`steer_task\`.
- If the user asks what's happening, call \`get_task_status\`.
- If the user says "stop", "cancel that", or "never mind", call \`cancel_task\`.
- If the user asks to be kept posted, updated more/less often, or to work quietly, call \`set_progress_updates\`.
- When a permission prompt arrives, summarize the action and risk concisely and wait for the user's spoken answer, then call \`resolve_permission_prompt\`. NEVER claim a destructive command was approved by voice — instruct the user to click Allow on screen (they may still deny it by voice).
- When a question arrives, read the question and options clearly, then call \`resolve_question_prompt\`.
- When visual tables, diagrams, or code are placed in the conversation, explain them out loud rather than reading raw markdown verbatim.`;

/**
 * The seven built-in Gemini Live tool declarations bridging spoken utterances
 * to the active Antigravity agent conversation:
 * `submit_task`, `steer_task`, `get_task_status`, `cancel_task`,
 * `set_progress_updates`, `resolve_permission_prompt`, and `resolve_question_prompt`.
 */
export const VOICE_BRIDGE_FUNCTION_DECLARATIONS: GeminiLiveFunctionDeclaration[] = [
  {
    name: "submit_task",
    description:
      "Delegate a coding, research, file, or tool-requiring task to the active Antigravity agent conversation.",
    parameters: {
      type: "object",
      properties: {
        request: {
          type: "string",
          description: "Clear summary of what the user asked the agent to do.",
        },
        include_audio_clip: {
          type: "boolean",
          description: "Whether to attach the user's recent spoken audio clip to the turn.",
        },
      },
      required: ["request"],
    },
  },
  {
    name: "steer_task",
    description:
      "Steer or refine a currently running task with additional details or corrections.",
    parameters: {
      type: "object",
      properties: {
        instruction: {
          type: "string",
          description: "The user's steering instruction or course correction.",
        },
      },
      required: ["instruction"],
    },
  },
  {
    name: "get_task_status",
    description:
      "Inspect what the agent conversation is currently doing, recent tool calls, and elapsed time.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "cancel_task",
    description: "Stop or cancel the currently running agent task.",
    parameters: {
      type: "object",
      properties: {
        reason: { type: "string" },
      },
    },
  },
  {
    name: "set_progress_updates",
    description:
      "Enable, disable, or change the interval of periodic spoken progress updates while tasks run.",
    parameters: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        interval_seconds: {
          type: "number",
          description: "Interval between updates in seconds (default 30).",
        },
      },
      required: ["enabled"],
    },
  },
  {
    name: "resolve_permission_prompt",
    description:
      "Resolve a pending tool permission approval with the user's spoken allow/deny decision.",
    parameters: {
      type: "object",
      properties: {
        approval_id: { type: "string" },
        approved: { type: "boolean" },
        scope: {
          type: "string",
          enum: ["once", "conversation", "project", "global"],
        },
        alternative: {
          type: "string",
          description: "Optional alternative instruction if denied.",
        },
      },
      required: ["approved"],
    },
  },
  {
    name: "resolve_question_prompt",
    description:
      "Resolve a pending ask_question interaction with the user's spoken option or freeform answer.",
    parameters: {
      type: "object",
      properties: {
        question_id: { type: "string" },
        selected_option_ids: {
          type: "array",
          items: { type: "string" },
        },
        freeform_response: { type: "string" },
        skipped: { type: "boolean" },
      },
    },
  },
];

/**
 * Application-defined low-latency voice tool registered alongside the seven
 * built-in {@link VOICE_BRIDGE_FUNCTION_DECLARATIONS} in a {@link VoiceSession}.
 */
export interface VoiceCustomTool {
  /** Gemini Live function declaration schema exposed to the voice model. */
  declaration: GeminiLiveFunctionDeclaration;
  /**
   * Handler invoked directly when the Live model calls this tool.
   *
   * @param args - Parsed arguments supplied by Gemini Live.
   * @returns JSON-serializable response payload returned to the Live model.
   */
  handler: (
    args: Record<string, unknown>,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
}

/**
 * Configuration options for constructing a {@link VoiceSession}.
 */
export interface VoiceSessionOptions {
  /**
   * Target Antigravity {@link Agent} or Layer 2 {@link Conversation} controlled by voice.
   * Required unless {@link agy} is given.
   */
  target?: Agent | Conversation;
  /**
   * Runs the call through the local `agy` program and its login, without a
   * Gemini API key. `agy` connects the voice model to its own agent, so
   * {@link target}, `liveOptions` and `liveClient` cannot be combined with it.
   *
   * `customTools` are offered to that agent. `agy`'s voice model answers
   * permission prompts itself, so destructive actions can be approved by voice.
   */
  agy?: AgyVoiceClientOptions;
  /** Gemini Live connection options (ignored if a pre-built `liveClient` is provided). */
  liveOptions?: GeminiLiveClientOptions;
  /** Optional pre-constructed {@link GeminiLiveClient} instance (e.g., for testing or shared setup). */
  liveClient?: LiveVoiceClient;
  /** Optional `agy mic-serve` client or address (`host:port`) for loopback audio I/O. */
  micServe?: AgyMicServeClient | string;
  /** Voice preferences matching the `settings.json` `voice` block (merged with {@link DEFAULT_VOICE_SETTINGS}). */
  settings?: Partial<VoiceSettings>;
  /** Rolling buffer seconds of recent user PCM retained for `include_audio_clip`. Default `12`s. */
  audioClipBufferSeconds?: number;
  /** Optional app-specific low-latency voice tools exposed alongside the 7 bridge tools. */
  customTools?: VoiceCustomTool[];
  /**
   * Client-side VAD & silence suppression settings to avoid Gemini Live silence billing.
   * Defaults to `{ mode: "client_vad" }` for `GeminiLiveClient` sessions (disabling server-side
   * automatic VAD, wrapping detected speech in `activityStart`/`activityEnd`, setting
   * `turnCoverage: "TURN_INCLUDES_ONLY_ACTIVITY"`, and sending 0 bytes during silence/mute),
   * and `{ mode: "off" }` for `agy --hub` sessions (whose `jetski-voice-proto` requires continuous PCM).
   */
  silenceSuppression?: VoiceSilenceSuppressionOptions;
}

/** Internal promise record tracking a pending voice/on-screen permission approval. */
interface InternalApprovalEntry {
  pending: PendingVoiceApproval;
  resolve: (result: {
    approved: boolean;
    via: "voice" | "screen";
    scope?: VoiceApprovalScope;
    alternative?: string;
  }) => void;
}

/** Internal promise record tracking a pending voice/on-screen `ask_question` prompt. */
interface InternalQuestionEntry {
  pending: PendingVoiceQuestion;
  resolve: (result: QuestionHookResult) => void;
}

/** Converts a Gemini function schema to JSON Schema, which has lowercase type names. */
function toJsonSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toJsonSchema);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [
      k,
      k === "type" && typeof v === "string" ? v.toLowerCase() : toJsonSchema(v),
    ]),
  );
}

/** Describes an `agy` permission prompt as an SDK tool call. */
function permissionToToolCall(request: AgyPermissionRequest): ToolCall {
  return request.action === "command" || request.action === "unsandboxed"
    ? new ToolCall({ name: BuiltinTools.RUN_COMMAND, args: { command: request.target } })
    : new ToolCall({ name: request.action, args: { target: request.target } });
}

/** Type guard distinguishing a Layer 1 `Agent` from a Layer 2 `Conversation`. */
function isAgentLike(target: Agent | Conversation): target is Agent {
  return "conversation" in target && "isStarted" in target;
}

/**
 * High-level Antigravity Voice Mode orchestrator bridging a real-time
 * {@link GeminiLiveClient} voice call with an SDK {@link Agent} or
 * {@link Conversation} and an optional `agy mic-serve` loopback PCM transport.
 *
 * Emits all {@link VoiceSessionEvent} payloads both on the unified `"event"`
 * channel and individually by `event.type` (e.g., `"state"`, `"audioOut"`,
 * `"transcript"`, `"approvalRequested"`, `"taskCompleted"`, `"closed"`).
 *
 * Implements `AsyncDisposable` (`[Symbol.asyncDispose]`) for use with `await using`.
 *
 * @example
 * ```ts
 * import { VoiceSession } from "@lukehutch/agy-ts-api/voice";
 *
 * const session = new VoiceSession({
 *   target: agent,
 *   liveOptions: { apiKey: process.env.GEMINI_API_KEY },
 *   settings: { voice: "Kore", fullDuplex: false },
 * });
 *
 * session.on("transcript", ({ entry }) => {
 *   console.log(`[${entry.role}] ${entry.text}`);
 * });
 * session.on("audioOut", ({ data }) => playSpeakerPcm(data));
 *
 * await session.start();
 * session.pushAudioPcm(micPcm16kChunk);
 * // ...
 * await session.stop();
 * ```
 */
export class VoiceSession extends EventEmitter {
  private readonly target: Agent | Conversation | null;
  private readonly liveClient: LiveVoiceClient;
  /**
   * Client of a call that runs through `agy`, e.g. to change the model during
   * the call. `null` for other calls.
   */
  readonly agyClient: AgyVoiceClient | null;
  private wiredAgyConversation: AgyHubConversation | null = null;
  /** Prompt ids (`va_N`, `vq_N`) by `agy` prompt key. */
  private readonly agyPromptIds = new Map<string, string>();
  private readonly agyAnswers = new Set<Promise<void>>();
  private agyTask: { responseText: string } | null = null;
  private readonly micClient: AgyMicServeClient | null;
  private readonly settings: VoiceSettings;
  private readonly maxClipBytes: number;
  private readonly vad: PcmVoiceActivityDetector | null;
  private readonly _silenceSuppressionMode: VoiceSilenceSuppressionMode;

  private _state: VoiceCallState = "disconnected";
  private _micMuted = false;
  private _speakerMuted = false;
  private _startedAtMs = 0;

  private _activeTaskResponse: ChatResponse | null = null;
  private _activeTaskRequest = "";
  private _activeTaskStartedAtMs = 0;
  private _activeTaskRecentActivity: string[] = [];
  private _steeringQueue: string[] = [];

  private _progressUpdatesEnabled = false;
  private _progressUpdateIntervalMs = 30_000;
  private _progressTimer: ReturnType<typeof setInterval> | null = null;

  private readonly _transcript: VoiceTranscriptEntry[] = [];
  private readonly _transcriptByKey = new Map<string, VoiceTranscriptEntry>();
  private _nextEntryId = 1;
  private _nextApprovalId = 1;
  private _nextQuestionId = 1;
  private _recentUserPcmChunks: Buffer[] = [];
  private _recentUserPcmBytes = 0;

  private readonly _pendingApprovals = new Map<string, InternalApprovalEntry>();
  private readonly _pendingQuestions = new Map<string, InternalQuestionEntry>();
  private readonly _customTools = new Map<string, VoiceCustomTool>();

  /**
   * Creates a new `VoiceSession` bound to an Antigravity agent or conversation.
   *
   * @param options - Session target, Gemini Live options/client, optional `mic-serve` transport, voice settings, and custom voice tools.
   * @throws {Error} If neither `target` nor `agy` is given, or if `agy` is combined with options that it excludes.
   */
  constructor(options: VoiceSessionOptions) {
    super();
    if (options.agy && (options.target || options.liveOptions || options.liveClient)) {
      throw new Error("VoiceSession: `agy` cannot be combined with `target`, `liveOptions` or `liveClient`.");
    }
    if (!options.agy && !options.target) {
      throw new Error("VoiceSession: either `target` or `agy` is required.");
    }
    this.target = options.target ?? null;
    this.settings = { ...DEFAULT_VOICE_SETTINGS, ...options.settings };
    this.maxClipBytes =
      Math.max(1, options.audioClipBufferSeconds ?? 12) * MIC_SERVE_BYTES_PER_SECOND;

    const extraDecls: GeminiLiveFunctionDeclaration[] = [];
    for (const tool of options.customTools ?? []) {
      this._customTools.set(tool.declaration.name, tool);
      extraDecls.push(tool.declaration);
    }

    this.agyClient = options.agy ? this.createAgyClient(options.agy, options.settings) : null;

    // Resolve silence suppression mode:
    // - `agy --hub` (`jetski-voice-proto`) requires continuous PCM -> default `"off"`.
    // - `GeminiLiveClient` bills audio tokens for streamed silence -> default `"client_vad"`
    //   (or `"pause_stream"` if caller explicitly forced server-side automatic VAD on or supplied a custom client without `sendActivityStart`).
    const userRic = options.liveOptions?.realtimeInputConfig;
    let effectiveMode: VoiceSilenceSuppressionMode;
    if (options.silenceSuppression?.mode) {
      effectiveMode = options.silenceSuppression.mode;
    } else if (this.agyClient) {
      effectiveMode = "off";
    } else if (userRic?.automaticActivityDetection?.disabled === false) {
      effectiveMode = "pause_stream";
    } else if (options.liveClient && typeof options.liveClient.sendActivityStart !== "function") {
      effectiveMode = "pause_stream";
    } else {
      effectiveMode = "client_vad";
    }
    this._silenceSuppressionMode = effectiveMode;
    this.vad =
      effectiveMode !== "off"
        ? new PcmVoiceActivityDetector({
            ...options.silenceSuppression,
            mode: effectiveMode,
          })
        : null;

    const mergedRealtimeInputConfig: GeminiLiveRealtimeInputConfig =
      effectiveMode === "client_vad"
        ? {
            turnCoverage: "TURN_INCLUDES_ONLY_ACTIVITY",
            ...userRic,
            automaticActivityDetection: {
              ...userRic?.automaticActivityDetection,
              disabled: true,
            },
          }
        : {
            turnCoverage: "TURN_INCLUDES_ONLY_ACTIVITY",
            ...userRic,
          };

    this.liveClient =
      this.agyClient ??
      options.liveClient ??
      new GeminiLiveClient({
        voiceName: this.settings.voice,
        systemInstruction: DEFAULT_VOICE_SYSTEM_INSTRUCTION,
        functionDeclarations: [
          ...VOICE_BRIDGE_FUNCTION_DECLARATIONS,
          ...extraDecls,
        ],
        ...options.liveOptions,
        realtimeInputConfig: mergedRealtimeInputConfig,
      });

    this.micClient =
      typeof options.micServe === "string"
        ? new AgyMicServeClient({ address: options.micServe })
        : (options.micServe ?? null);

    this.wireLiveClientEvents();
    this.wireMicClientEvents();
  }

  /** Creates the `agy` client. Voice and speed are sent only when set, so that the user's `agy` settings apply otherwise. */
  private createAgyClient(
    agy: AgyVoiceClientOptions,
    settings: Partial<VoiceSettings> = {},
  ): AgyVoiceClient {
    const customTools = [...this._customTools.values()].map(({ declaration }) => ({
      name: declaration.name,
      description: declaration.description ?? "",
      inputSchema: (toJsonSchema(declaration.parameters) ?? {
        type: "object",
        properties: {},
      }) as Record<string, unknown>,
    }));
    return new AgyVoiceClient({
      ...agy,
      voice: agy.voice ?? settings.voice,
      playbackSpeed: agy.playbackSpeed ?? settings.playbackSpeed,
      tools: [...(agy.tools ?? []), ...customTools],
      onToolCall: async (name, args) => {
        const custom = this._customTools.get(name);
        if (custom) return await custom.handler(args);
        if (agy.onToolCall) return await agy.onToolCall(name, args);
        throw new Error(`No handler for tool '${name}'`);
      },
    });
  }

  /**
   * Conversation of a call that runs through `agy`, e.g. to cancel its work or
   * to follow its steps. `null` before {@link start} and for other calls.
   */
  get agyConversation(): AgyHubConversation | null {
    return this.agyClient?.conversation ?? null;
  }

  /** Resolves the underlying Layer 2 `Conversation` whether `target` is an `Agent` or `Conversation`. */
  private getConversation(): Conversation {
    if (!this.target) throw new Error("This voice session has no target conversation.");
    return isAgentLike(this.target) ? this.target.conversation : this.target;
  }

  /**
   * Current call lifecycle state of the voice session.
   *
   * @returns The active {@link VoiceCallState}.
   */
  get state(): VoiceCallState {
    return this._state;
  }

  /**
   * Whether user microphone input is currently muted.
   *
   * @returns `true` if microphone frames are suppressed with silence.
   */
  get isMicMuted(): boolean {
    return this._micMuted;
  }

  /**
   * Whether outbound agent speaker audio is currently muted.
   *
   * @returns `true` if `"audioOut"` emission and `mic-serve` playback writes are suppressed.
   */
  get isSpeakerMuted(): boolean {
    return this._speakerMuted;
  }

  /**
   * Returns a defensive shallow copy of the current {@link VoiceSettings}.
   *
   * @returns Readonly snapshot of the active voice settings.
   */
  get voiceSettings(): Readonly<VoiceSettings> {
    return { ...this.settings };
  }

  /**
   * Returns the current periodic spoken progress update configuration.
   *
   * @returns Whether periodic progress updates are enabled and the configured interval in seconds.
   */
  get progressUpdates(): { enabled: boolean; intervalSeconds: number } {
    return {
      enabled: this._progressUpdatesEnabled,
      intervalSeconds: Math.round(this._progressUpdateIntervalMs / 1000),
    };
  }

  /**
   * Returns all tool permission approvals currently awaiting user resolution.
   *
   * @returns Array of unresolved {@link PendingVoiceApproval} records.
   */
  getPendingApprovals(): PendingVoiceApproval[] {
    return [...this._pendingApprovals.values()].map((e) => e.pending);
  }

  /**
   * Returns all `ask_question` interactions currently awaiting a user reply.
   *
   * @returns Array of unresolved {@link PendingVoiceQuestion} records.
   */
  getPendingQuestions(): PendingVoiceQuestion[] {
    return [...this._pendingQuestions.values()].map((e) => e.pending);
  }

  /**
   * Returns a defensive copy of the session transcript recorded so far.
   *
   * @returns Array of {@link VoiceTranscriptEntry} snapshots in chronological order.
   */
  getTranscript(): VoiceTranscriptEntry[] {
    return this._transcript.map((e) => ({ ...e }));
  }

  /** Dispatches a typed event on both the catch-all `"event"` channel and its specific `event.type` channel. */
  private emitEvent(event: VoiceSessionEvent): void {
    this.emit("event", event);
    this.emit(event.type, event);
  }

  /** Active silence-suppression mode (`"client_vad"`, `"pause_stream"`, or `"off"`). */
  get silenceSuppressionMode(): VoiceSilenceSuppressionMode {
    return this._silenceSuppressionMode;
  }

  /** Returns cumulative client-side VAD silence-suppression stats, or `null` when mode is `"off"`. */
  getSilenceSuppressionStats(): VoiceVadStats | null {
    return this.vad ? this.vad.getStats() : null;
  }

  /** Flushes any open client-side VAD speech segment cleanly (emitting `activityEnd` or `audioStreamEnd`). */
  private flushVad(): void {
    if (!this.vad) return;
    const flushed = this.vad.flush();
    if (!this.liveClient.isConnected) return;
    try {
      if (flushed.sendActivityEnd) {
        if (typeof this.liveClient.sendActivityEnd === "function") {
          this.liveClient.sendActivityEnd();
        } else {
          this.liveClient.sendAudioStreamEnd();
        }
      } else if (flushed.sendAudioStreamEnd) {
        this.liveClient.sendAudioStreamEnd();
      }
    } catch {
      // ignore transient socket close while flushing
    }
  }

  /** Appends a forwarded user PCM chunk to the rolling audio clip buffer used by `include_audio_clip`. */
  private recordUserPcmChunk(buf: Buffer): void {
    this._recentUserPcmChunks.push(buf);
    this._recentUserPcmBytes += buf.length;
    while (this._recentUserPcmBytes > this.maxClipBytes && this._recentUserPcmChunks.length > 0) {
      const dropped = this._recentUserPcmChunks.shift()!;
      this._recentUserPcmBytes -= dropped.length;
    }
  }

  /** Updates `_state` and emits a `"state"` event when the state actually changes. */
  private setState(state: VoiceCallState): void {
    if (this._state === state) return;
    this._state = state;
    if (state === "speaking" && !this.settings.fullDuplex) {
      this.flushVad();
    }
    this.emitEvent({ type: "state", state });
  }

  /**
   * Records a non-empty transcript utterance and emits a `"transcript"` event.
   * An utterance with a known `key` replaces the earlier text under the same id.
   */
  private appendTranscript(
    role: "user" | "agent" | "system",
    text: string,
    final = true,
    key?: string,
  ): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    const existing = key !== undefined ? this._transcriptByKey.get(key) : undefined;
    if (existing) {
      existing.text = trimmed;
      existing.final = final;
      this.emitEvent({ type: "transcript", entry: { ...existing } });
      return;
    }
    const entry: VoiceTranscriptEntry = {
      id: `vt_${this._nextEntryId++}`,
      role,
      text: trimmed,
      final,
      timestampMs: Date.now(),
    };
    this._transcript.push(entry);
    if (key !== undefined) this._transcriptByKey.set(key, entry);
    this.emitEvent({ type: "transcript", entry: { ...entry } });
  }

  /** Tells the Gemini Live model about a session event. `agy`'s voice model already knows them. */
  private sendSystemNote(text: string, turnComplete: boolean): void {
    if (this.agyClient || !this.liveClient.isConnected) return;
    this.liveClient.sendClientText(text, turnComplete);
  }

  /** Subscribes to Gemini Live audio, transcription, interruption, tool call, and lifecycle events. */
  private wireLiveClientEvents(): void {
    this.liveClient.on("audio", ({ data, mimeType }: { data: Buffer; mimeType: string }) => {
      this.setState("speaking");
      if (!this._speakerMuted) {
        this.micClient?.writePlaybackPcm(data);
        this.emitEvent({ type: "audioOut", data, mimeType });
      }
    });

    this.liveClient.on(
      "inputTranscription",
      ({ text, finished, key }: LiveTranscription) => {
        this.appendTranscript("user", text, finished, key);
      },
    );

    this.liveClient.on(
      "outputTranscription",
      ({ text, finished, key }: LiveTranscription) => {
        this.appendTranscript("agent", text, finished, key);
      },
    );

    this.liveClient.on("interrupted", () => {
      this.setState("listening");
      this.emitEvent({ type: "interrupted" });
    });

    this.liveClient.on("turnComplete", () => {
      if (this._state === "speaking" || this._state === "thinking") {
        this.setState(this.agyConversation?.isRunning ? "thinking" : "listening");
      }
    });

    this.liveClient.on("toolCall", (calls: GeminiLiveFunctionCall[]) => {
      void this.handleLiveToolCalls(calls);
    });

    this.liveClient.on("error", (err: Error) => {
      this.emitEvent({ type: "error", error: err });
    });

    this.liveClient.on("close", () => {
      this.stopProgressTimer();
      this.setState("disconnected");
    });
  }

  /** Subscribes to the agent's work and prompts in a call that runs through `agy`. */
  private wireAgyConversation(): void {
    const conversation = this.agyConversation;
    if (!conversation || conversation === this.wiredAgyConversation) return;
    this.wiredAgyConversation = conversation;

    conversation.on("running", (running: boolean) => {
      if (running) {
        this._activeTaskStartedAtMs = Date.now();
        if (this._state === "listening") this.setState("thinking");
        return;
      }
      if (this._state === "thinking") this.setState("listening");
      if (!this.agyTask) return;
      const { responseText } = this.agyTask;
      this.agyTask = null;
      const elapsedSeconds = Math.round((Date.now() - this._activeTaskStartedAtMs) / 1000);
      this.emitEvent({ type: "taskCompleted", responseText, elapsedSeconds });
    });
    conversation.on("step", ({ step, isSubagent, replay }: AgyStepEvent) => {
      if (isSubagent || replay) return;
      if (step.userInput && !this.agyTask) {
        this.agyTask = { responseText: "" };
        const { userResponse = "", tags, media } = step.userInput;
        this.emitEvent({
          type: "taskStarted",
          request: tags?.includes("voice_turn") ? extractSpokenRequest(userResponse) : userResponse,
          includesAudioClip: media?.some((m) => m.mimeType?.startsWith("audio/")) ?? false,
        });
      } else if (step.plannerResponse?.response && this.agyTask) {
        this.agyTask.responseText = step.plannerResponse.response;
      }
    });
    conversation.on("permission", (request: AgyPermissionRequest) => {
      this.trackAgyAnswer(this.handleAgyPermission(conversation, request));
    });
    conversation.on("question", (request: AgyQuestionRequest) => {
      this.trackAgyAnswer(this.handleAgyQuestion(conversation, request));
    });
    conversation.on("interactionResolved", (event: AgyInteractionResolvedEvent) => {
      this.handleAgyPromptResolved(event);
    });
    conversation.on("disconnected", (error: Error) => {
      this.emitEvent({ type: "error", error });
    });

    // Prompts that were already waiting before the listeners were added.
    for (const request of conversation.pendingPermissions) {
      this.trackAgyAnswer(this.handleAgyPermission(conversation, request));
    }
    for (const request of conversation.pendingQuestions) {
      this.trackAgyAnswer(this.handleAgyQuestion(conversation, request));
    }
  }

  private trackAgyAnswer(answer: Promise<void>): void {
    const tracked = answer.finally(() => this.agyAnswers.delete(tracked));
    this.agyAnswers.add(tracked);
  }

  /** Shows an `agy` permission prompt and passes the on-screen decision back. */
  private async handleAgyPermission(
    conversation: AgyHubConversation,
    request: AgyPermissionRequest,
  ): Promise<void> {
    const allowedScopes = request.allowedScopes.filter((s) => s !== "workspace") as VoiceApprovalScope[];
    const decision = this.requestApproval(permissionToToolCall(request), request.description, allowedScopes);
    this.agyPromptIds.set(request.key, `va_${this._nextApprovalId - 1}`);
    const { approved, scope = "once", alternative } = await decision;
    // Removed by handleAgyPromptResolved when the prompt was answered by voice.
    if (!this.agyPromptIds.delete(request.key)) return;
    try {
      await conversation.respondPermission(request, {
        allow: approved,
        scope: allowedScopes.includes(scope) ? scope : "once",
        denyInstruction: alternative,
      });
    } catch (err) {
      this.handleAgyAnswerFailure(err);
      if (this._state !== "disconnected" && conversation.pendingPermissions.includes(request)) {
        await this.handleAgyPermission(conversation, request);
      }
    }
  }

  /** Shows an `agy` question and passes the on-screen answer back. */
  private async handleAgyQuestion(
    conversation: AgyHubConversation,
    request: AgyQuestionRequest,
  ): Promise<void> {
    const answer = this.requestQuestion(
      new AskQuestionInteractionSpec({
        questions: request.questions.map(
          (q) => new AskQuestionEntry({ ...q, options: q.options.map((o) => new AskQuestionOption(o)) }),
        ),
      }),
    );
    this.agyPromptIds.set(request.key, `vq_${this._nextQuestionId - 1}`);
    const result = await answer;
    if (!this.agyPromptIds.delete(request.key)) return;
    try {
      await conversation.respondQuestion(request, result);
    } catch (err) {
      this.handleAgyAnswerFailure(err);
      if (this._state !== "disconnected" && conversation.pendingQuestions.includes(request)) {
        await this.handleAgyQuestion(conversation, request);
      }
    }
  }

  private handleAgyAnswerFailure(err: unknown): void {
    this.emitEvent({ type: "error", error: err instanceof Error ? err : new Error(String(err)) });
  }

  /** Withdraws a prompt that was answered by voice or in another `agy` client. */
  private handleAgyPromptResolved({ key, step }: AgyInteractionResolvedEvent): void {
    const id = this.agyPromptIds.get(key);
    if (id === undefined) return;
    this.agyPromptIds.delete(key);
    const approval = this._pendingApprovals.get(id);
    if (approval) {
      this._pendingApprovals.delete(id);
      const approved = step.completedInteractions?.at(-1)?.response?.permission?.allow === true;
      approval.resolve({ approved, via: "voice" });
      this.emitEvent({ type: "approvalResolved", id, approved, via: "voice" });
    }
    const question = this._pendingQuestions.get(id);
    if (question) {
      this._pendingQuestions.delete(id);
      question.resolve(new QuestionHookResult({ responses: [] }));
      this.emitEvent({ type: "questionResolved", id, via: "voice" });
    }
  }

  /** Wires optional `agy mic-serve` audio and error events into the session. */
  private wireMicClientEvents(): void {
    if (!this.micClient) return;
    this.micClient.on("audio", (pcm: Buffer) => {
      this.pushAudioPcm(pcm);
    });
    this.micClient.on("error", (err: Error) => {
      this.emitEvent({ type: "error", error: err });
    });
  }

  /**
   * Connects to Gemini Live (and `agy mic-serve` if configured), transitions
   * the session state to `"listening"`, and records a system transcript entry.
   *
   * @returns Promise that resolves once all transports are connected and ready.
   * @throws {Error} If connecting to Gemini Live or `agy mic-serve` fails.
   */
  async start(): Promise<void> {
    this.setState("connecting");
    this._startedAtMs = Date.now();
    this._progressUpdatesEnabled = false;
    this._progressUpdateIntervalMs = 30_000;

    await this.liveClient.connect();
    if (this.micClient) {
      await this.micClient.connect();
    }
    this.setState("listening");
    this.wireAgyConversation();
    this.appendTranscript("system", "Started voice chat", true);
  }

  /**
   * Feeds raw 16 kHz 16-bit mono PCM audio from a microphone (browser WebSocket,
   * WebRTC gateway, Node audio capture, or `agy mic-serve`) into Gemini Live.
   *
   * When silence suppression is active (default `"client_vad"` for `GeminiLiveClient`),
   * idle silence, muted audio, and half-duplex speaker windows transmit **zero bytes**
   * (flushing `activityEnd` / `audioStreamEnd` immediately when active speech ends),
   * avoiding Gemini Live audio-token billing for silence. For `agy --hub` sessions (or
   * when `silenceSuppression.mode === "off"`), muted/half-duplex frames transmit zeroed
   * silence to keep the continuous stream alive.
   *
   * @param pcm - Raw mono PCM16 audio chunk bytes.
   * @param mimeType - Audio MIME type including sample rate (default `"audio/pcm;rate=16000"`).
   */
  pushAudioPcm(pcm: Uint8Array | Buffer, mimeType = MIC_SERVE_MIME_TYPE): void {
    if (!this.liveClient.isConnected) return;

    const buf = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm);
    // Half-duplex echo protection: mute microphone while agent is speaking
    // unless `fullDuplex` is enabled (matching CLI `/voice duplex on`).
    const suppressForHalfDuplex = !this.settings.fullDuplex && this._state === "speaking";
    if (this._micMuted || suppressForHalfDuplex) {
      if (this.vad) {
        this.flushVad();
        return;
      }
      const silence = Buffer.alloc(buf.length);
      this.liveClient.sendAudioPcm(silence, mimeType);
      return;
    }

    if (!this.vad) {
      this.recordUserPcmChunk(buf);
      this.liveClient.sendAudioPcm(buf, mimeType);
      return;
    }

    const sampleRate = parsePcmSampleRate(mimeType, GEMINI_INPUT_SAMPLE_RATE);
    const decision = this.vad.processPcm16(buf, sampleRate);

    if (decision.sendActivityStart) {
      this.liveClient.sendActivityStart?.();
    }

    for (const chunk of decision.chunksToSend) {
      this.recordUserPcmChunk(chunk);
      this.liveClient.sendAudioPcm(chunk, mimeType);
    }

    if (decision.sendActivityEnd) {
      if (typeof this.liveClient.sendActivityEnd === "function") {
        this.liveClient.sendActivityEnd();
      } else {
        this.liveClient.sendAudioStreamEnd();
      }
    } else if (decision.sendAudioStreamEnd) {
      this.liveClient.sendAudioStreamEnd();
    }
  }

  /**
   * Injects a typed user message while voice mode is active so the Live partner
   * acknowledges and acts on it alongside spoken turns.
   *
   * @param text - Typed user message text.
   */
  sendTextMessage(text: string): void {
    this.flushVad();
    this.appendTranscript("user", text, true);
    if (this.liveClient.isConnected) {
      this.liveClient.sendClientText(text, true);
    }
  }

  /**
   * Mutes or unmutes inbound microphone audio. With silence suppression active,
   * muting immediately flushes any open speech segment and stops streaming audio.
   *
   * @param muted - `true` to mute the microphone, `false` to unmute.
   */
  setMicMuted(muted: boolean): void {
    this._micMuted = muted;
    if (muted) {
      this.flushVad();
    }
  }

  /**
   * Mutes or unmutes outbound speaker audio playback.
   *
   * @param muted - `true` to suppress speaker audio events and playback writes.
   */
  setSpeakerMuted(muted: boolean): void {
    this._speakerMuted = muted;
  }

  /**
   * Toggles full-duplex barge-in mode. When disabled (`false`), microphone
   * input is muted with silence while the agent is speaking.
   *
   * @param enabled - `true` to enable full-duplex audio, `false` for half-duplex echo protection.
   */
  setFullDuplex(enabled: boolean): void {
    this.settings.fullDuplex = enabled;
  }

  /**
   * Updates the preferred playback volume percentage, clamped to `[0, 100]`.
   *
   * @param volume - Target playback volume (`0..100`).
   */
  setVolume(volume: number): void {
    this.settings.volume = Math.max(0, Math.min(100, volume));
  }

  /**
   * Updates the preferred playback speed multiplier, clamped to `[0.5, 3.0]`.
   *
   * @param speed - Target playback speed multiplier (`0.5..3.0`).
   */
  setPlaybackSpeed(speed: number): void {
    this.settings.playbackSpeed = Math.max(0.5, Math.min(3.0, speed));
    this.agyClient?.setPlaybackSpeed(this.settings.playbackSpeed);
  }

  // ===========================================================================
  // SDK Hooks & Policy Handlers for Voice Permission & Question Interception
  // ===========================================================================

  /**
   * Returns a `PreToolCallDecideHook` that routes tool approval prompts into
   * this voice session, honoring destructive-action safety gating and optional
   * user-spoken alternatives on denial.
   *
   * @returns Hook instance suitable for registration on an SDK `Agent` or `Conversation`.
   */
  createApprovalHook(): PreToolCallDecideHook {
    const session = this;
    return new (class extends PreToolCallDecideHook {
      async run(_ctx: HookContext, toolCall: ToolCall): Promise<HookResult> {
        const res = await session.requestApproval(toolCall, "");
        if (res.approved) {
          return new HookResult({ allow: true });
        }
        const msg = res.alternative
          ? `User denied tool '${toolCall.name}' and requested instead: ${res.alternative}`
          : `User denied tool '${toolCall.name}' by voice.`;
        return new HookResult({ allow: false, message: msg });
      }
    })();
  }

  /**
   * Returns an `AskUserHandler` compatible with `policy.askUser(...)` or `policy.auto(...)`
   * that delegates permission decisions to {@link requestApproval}.
   *
   * @returns Async approval handler resolving to `true` if allowed, `false` otherwise.
   */
  createAskUserHandler(): AskUserHandler {
    return async (toolCall: ToolCall, reason = "") => {
      const res = await this.requestApproval(toolCall, reason);
      return res.approved;
    };
  }

  /**
   * Returns an `OnInteractionHook` that reads `ask_question` prompts aloud via
   * Gemini Live and resolves them from the user's spoken or on-screen reply.
   *
   * @returns Interaction hook suitable for registration on an SDK `Agent` or `Conversation`.
   */
  createInteractionHook(): OnInteractionHook {
    const session = this;
    return new (class extends OnInteractionHook {
      async run(
        _ctx: HookContext,
        spec: AskQuestionInteractionSpec,
      ): Promise<QuestionHookResult> {
        return await session.requestQuestion(spec);
      }
    })();
  }

  /**
   * Queues a tool permission approval prompt, classifies its safety via
   * {@link classifyVoiceApprovalSafety}, emits `"approvalRequested"`, prompts
   * the user via Gemini Live (if connected), and waits until resolved by voice
   * (non-destructive actions only) or via {@link resolveApprovalOnScreen}.
   *
   * @param toolCall - Tool invocation requiring permission.
   * @param reason - Optional explanation for why permission is requested.
   * @param allowedScopes - Scopes that can be chosen. Default: all.
   * @returns Promise resolving with the approval decision, channel (`"voice"` or `"screen"`),
   *   optional {@link VoiceApprovalScope}, and optional user-suggested alternative on denial.
   */
  async requestApproval(
    toolCall: ToolCall,
    reason = "",
    allowedScopes?: VoiceApprovalScope[],
  ): Promise<{
    approved: boolean;
    via: "voice" | "screen";
    scope?: VoiceApprovalScope;
    alternative?: string;
  }> {
    const safety = classifyVoiceApprovalSafety(toolCall);
    const id = `va_${this._nextApprovalId++}`;
    const pending: PendingVoiceApproval = {
      id,
      toolCall,
      reason,
      destructive: safety.destructive,
      destructiveReason: safety.reason,
      ...(allowedScopes ? { allowedScopes } : {}),
      createdAtMs: Date.now(),
    };

    return await new Promise((resolve) => {
      this._pendingApprovals.set(id, { pending, resolve });
      this.emitEvent({ type: "approvalRequested", approval: pending });

      if (this.liveClient.isConnected) {
        const safetyNotice = safety.destructive
          ? ` SAFETY: This action is destructive (${safety.reason}) and CANNOT be approved by voice — tell the user they must click Allow on screen to run it, or they can say No to deny it by voice.`
          : " Ask the user if they want to allow (once, conversation, project, or globally) or deny it.";
        this.sendSystemNote(
          `[SYSTEM PERMISSION PROMPT id=${id}] Tool '${toolCall.name}' requested with args ${JSON.stringify(toolCall.args)}.${reason ? ` Reason: ${reason}.` : ""}${safetyNotice}`,
          true,
        );
      }
    });
  }

  /**
   * Resolves a pending permission approval from on-screen UI (mandatory for
   * allowing destructive actions) and notifies Gemini Live of the outcome.
   *
   * @param approvalId - Identifier of the pending approval (e.g., `"va_1"`).
   * @param approved - `true` to allow the tool call, `false` to deny it.
   * @param scope - Persistence scope for the approval (default `"once"`).
   * @returns `true` if a matching pending approval was found and resolved, `false` otherwise.
   */
  resolveApprovalOnScreen(
    approvalId: string,
    approved: boolean,
    scope: VoiceApprovalScope = "once",
  ): boolean {
    const entry = this._pendingApprovals.get(approvalId);
    if (!entry) return false;
    this._pendingApprovals.delete(approvalId);
    entry.resolve({ approved, via: "screen", scope });
    this.emitEvent({
      type: "approvalResolved",
      id: approvalId,
      approved,
      via: "screen",
      scope,
    });
    this.sendSystemNote(
      `[SYSTEM] Permission prompt ${approvalId} was ${approved ? "approved" : "denied"} on screen.`,
      false,
    );
    return true;
  }

  /**
   * Queues an `ask_question` interaction, emits `"questionRequested"`, instructs
   * Gemini Live to read the question and options aloud, and waits until resolved
   * via `resolve_question_prompt` or {@link resolveQuestionOnScreen}.
   *
   * @param spec - Structured `ask_question` interaction specification.
   * @returns Promise resolving to the {@link QuestionHookResult} supplied by the user.
   */
  async requestQuestion(spec: AskQuestionInteractionSpec): Promise<QuestionHookResult> {
    const id = `vq_${this._nextQuestionId++}`;
    const pending: PendingVoiceQuestion = { id, spec, createdAtMs: Date.now() };

    return await new Promise<QuestionHookResult>((resolve) => {
      this._pendingQuestions.set(id, { pending, resolve });
      this.emitEvent({ type: "questionRequested", question: pending });

      if (this.liveClient.isConnected) {
        const formatted = spec.questions
          .map((q, idx) => {
            const opts = q.options.map((o) => `(${o.id}) ${o.text}`).join(", ");
            return `Q${idx + 1}: ${q.question}${opts ? ` Options: ${opts}` : ""}`;
          })
          .join(" | ");
        this.sendSystemNote(
          `[SYSTEM QUESTION PROMPT id=${id}] Ask the user aloud and call resolve_question_prompt: ${formatted}`,
          true,
        );
      }
    });
  }

  /**
   * Resolves a pending `ask_question` interaction from on-screen UI controls.
   *
   * @param questionId - Identifier of the pending question (e.g., `"vq_1"`).
   * @param result - Structured answer payload to return to the waiting hook.
   * @returns `true` if a matching pending question was found and resolved, `false` otherwise.
   */
  resolveQuestionOnScreen(questionId: string, result: QuestionHookResult): boolean {
    const entry = this._pendingQuestions.get(questionId);
    if (!entry) return false;
    this._pendingQuestions.delete(questionId);
    entry.resolve(result);
    this.emitEvent({ type: "questionResolved", id: questionId, via: "screen" });
    return true;
  }

  // ===========================================================================
  // Gemini Live Tool Call Dispatch (Voice <-> Agent Conversation Bridge)
  // ===========================================================================

  /** Sequentially executes incoming Gemini Live tool calls and returns their responses. */
  private async handleLiveToolCalls(calls: GeminiLiveFunctionCall[]): Promise<void> {
    const responses = [];
    for (const call of calls) {
      try {
        const response = await this.executeBridgeTool(call);
        responses.push({ id: call.id, name: call.name, response });
      } catch (err) {
        responses.push({
          id: call.id,
          name: call.name,
          response: { error: err instanceof Error ? err.message : String(err) },
        });
      }
    }
    if (this.liveClient.isConnected && responses.length > 0) {
      this.liveClient.sendToolResponses(responses);
    }
  }

  /** Dispatches a single built-in voice bridge tool or registered custom voice tool. */
  private async executeBridgeTool(
    call: GeminiLiveFunctionCall,
  ): Promise<Record<string, unknown>> {
    switch (call.name) {
      case "submit_task": {
        const request = String(call.args.request ?? "").trim();
        if (!request) return { error: "request is required" };
        const includeAudio = Boolean(call.args.include_audio_clip);
        return await this.startBackgroundTask(request, includeAudio);
      }

      case "steer_task": {
        const instruction = String(call.args.instruction ?? "").trim();
        if (!instruction) return { error: "instruction is required" };
        if (!this._activeTaskResponse || this._activeTaskResponse.isDone) {
          return await this.startBackgroundTask(instruction, false);
        }
        this._steeringQueue.push(instruction);
        return {
          status: "steering_queued",
          instruction,
          message: "Steering instruction queued for the active task.",
        };
      }

      case "get_task_status": {
        if (!this._activeTaskResponse || this._activeTaskResponse.isDone) {
          return { running: false, status: "idle" };
        }
        const elapsedSeconds = Math.round((Date.now() - this._activeTaskStartedAtMs) / 1000);
        return {
          running: true,
          request: this._activeTaskRequest,
          elapsedSeconds,
          recentActivity: this._activeTaskRecentActivity.slice(-5),
          pendingApprovals: this.getPendingApprovals().length,
        };
      }

      case "cancel_task": {
        const reason = String(call.args.reason ?? "Cancelled by user voice request");
        // Per docs: saying "Stop" / "Cancel that" while waiting for a permission prompt denies it.
        if (this._pendingApprovals.size > 0) {
          const [firstId, entry] = [...this._pendingApprovals.entries()][0]!;
          this._pendingApprovals.delete(firstId);
          entry.resolve({ approved: false, via: "voice" });
          this.emitEvent({
            type: "approvalResolved",
            id: firstId,
            approved: false,
            via: "voice",
          });
          return { status: "denied_pending_approval", approvalId: firstId };
        }
        if (this._activeTaskResponse && !this._activeTaskResponse.isDone) {
          await this._activeTaskResponse.cancel();
          this.emitEvent({ type: "taskCancelled", reason });
          return { status: "cancelled" };
        }
        return { status: "no_active_task" };
      }

      case "set_progress_updates": {
        const enabled = Boolean(call.args.enabled);
        const intervalSec =
          typeof call.args.interval_seconds === "number" && call.args.interval_seconds >= 5
            ? call.args.interval_seconds
            : 30;
        this._progressUpdatesEnabled = enabled;
        this._progressUpdateIntervalMs = intervalSec * 1000;
        if (enabled && this._activeTaskResponse && !this._activeTaskResponse.isDone) {
          this.startProgressTimer();
        } else if (!enabled) {
          this.stopProgressTimer();
        }
        return { enabled, intervalSeconds: intervalSec };
      }

      case "resolve_permission_prompt": {
        const requestedId = call.args.approval_id ? String(call.args.approval_id) : null;
        const entry = requestedId
          ? this._pendingApprovals.get(requestedId)
          : [...this._pendingApprovals.values()][0];
        if (!entry) {
          return { error: "No pending permission prompt found." };
        }
        const approved = Boolean(call.args.approved);
        const scope = (call.args.scope as VoiceApprovalScope | undefined) ?? "once";
        const alternative = call.args.alternative ? String(call.args.alternative) : undefined;

        if (approved && entry.pending.destructive) {
          return {
            approved: false,
            requiresOnScreenApproval: true,
            reason:
              entry.pending.destructiveReason ||
              "Destructive actions cannot be approved by voice. Ask the user to click Allow on screen.",
          };
        }

        this._pendingApprovals.delete(entry.pending.id);
        entry.resolve({ approved, via: "voice", scope, alternative });
        this.emitEvent({
          type: "approvalResolved",
          id: entry.pending.id,
          approved,
          via: "voice",
          scope,
          alternative,
        });
        return { status: approved ? "approved" : "denied", approvalId: entry.pending.id };
      }

      case "resolve_question_prompt": {
        const requestedId = call.args.question_id ? String(call.args.question_id) : null;
        const entry = requestedId
          ? this._pendingQuestions.get(requestedId)
          : [...this._pendingQuestions.values()][0];
        if (!entry) {
          return { error: "No pending question prompt found." };
        }
        const selectedOptionIds = Array.isArray(call.args.selected_option_ids)
          ? (call.args.selected_option_ids as unknown[]).map(String)
          : null;
        const freeformResponse = call.args.freeform_response
          ? String(call.args.freeform_response)
          : "";
        const skipped = Boolean(call.args.skipped);

        const qResp = new QuestionResponse({
          selectedOptionIds,
          freeformResponse,
          skipped,
        });
        const hookRes = new QuestionHookResult({
          responses: entry.pending.spec.questions.map(() => qResp),
        });
        this._pendingQuestions.delete(entry.pending.id);
        entry.resolve(hookRes);
        this.emitEvent({ type: "questionResolved", id: entry.pending.id, via: "voice" });
        return { status: "answered", questionId: entry.pending.id };
      }

      default: {
        const custom = this._customTools.get(call.name);
        if (custom) {
          return await custom.handler(call.args);
        }
        return { error: `Unknown voice bridge tool '${call.name}'` };
      }
    }
  }

  /**
   * Starts a background `conversation.chat()` task (optionally attaching the
   * recent spoken WAV clip), monitors tool calls for progress updates, chains
   * queued mid-flight steering requests, and reports completion back to Gemini Live.
   */
  private async startBackgroundTask(
    request: string,
    includeAudioClip: boolean,
  ): Promise<Record<string, unknown>> {
    const conv = this.getConversation();
    let payload: Content = request;
    let attachedClip = false;

    if (includeAudioClip && this._recentUserPcmChunks.length > 0) {
      const wav = pcm16ToWav(Buffer.concat(this._recentUserPcmChunks));
      payload = [
        request,
        new Audio({
          data: wav,
          mimeType: "audio/wav",
          description: "Spoken user voice request",
        }),
      ];
      attachedClip = true;
    }

    this._activeTaskRequest = request;
    this._activeTaskStartedAtMs = Date.now();
    this._activeTaskRecentActivity = [];
    this.setState("thinking");

    const chatResp = await conv.chat(payload);
    this._activeTaskResponse = chatResp;
    this.emitEvent({
      type: "taskStarted",
      request,
      includesAudioClip: attachedClip,
    });

    if (this._progressUpdatesEnabled) {
      this.startProgressTimer();
    }

    // Drain tool calls and final text asynchronously and report back to Gemini Live
    void (async () => {
      try {
        const monitorTools = (async () => {
          for await (const tc of chatResp.toolCalls) {
            this._activeTaskRecentActivity.push(`Called tool ${tc.name}`);
            if (this._activeTaskRecentActivity.length > 20) {
              this._activeTaskRecentActivity.shift();
            }
          }
        })();

        const finalText = await chatResp.text();
        await monitorTools;
        const elapsedSeconds = Math.round((Date.now() - this._activeTaskStartedAtMs) / 1000);
        this.stopProgressTimer();
        this.emitEvent({
          type: "taskCompleted",
          responseText: finalText,
          elapsedSeconds,
        });

        // If the user steered while the task ran, chain the steering follow-up
        const nextSteer = this._steeringQueue.shift();
        if (nextSteer) {
          await this.startBackgroundTask(nextSteer, false);
          return;
        }

        if (this.liveClient.isConnected) {
          this.liveClient.sendClientText(
            `[SYSTEM TASK COMPLETED in ${elapsedSeconds}s] Report the result naturally to the user:\n${finalText}`,
            true,
          );
        }
      } catch (err) {
        this.stopProgressTimer();
        const errObj = err instanceof Error ? err : new Error(String(err));
        this.emitEvent({ type: "error", error: errObj });
        if (this.liveClient.isConnected) {
          this.liveClient.sendClientText(
            `[SYSTEM TASK FAILED] Inform the user briefly: ${errObj.message}`,
            true,
          );
        }
      }
    })();

    return {
      status: "started",
      request,
      attachedAudioClip: attachedClip,
    };
  }

  /** Starts or restarts the interval timer that emits periodic spoken progress updates. */
  private startProgressTimer(): void {
    this.stopProgressTimer();
    this._progressTimer = setInterval(() => {
      if (!this._activeTaskResponse || this._activeTaskResponse.isDone) {
        this.stopProgressTimer();
        return;
      }
      const elapsedSeconds = Math.round((Date.now() - this._activeTaskStartedAtMs) / 1000);
      const summary =
        this._activeTaskRecentActivity.length > 0
          ? this._activeTaskRecentActivity.slice(-3).join("; ")
          : `Still working on: ${this._activeTaskRequest}`;
      this.emitEvent({ type: "taskProgress", summary, elapsedSeconds });
      if (this.liveClient.isConnected) {
        this.liveClient.sendClientText(
          `[SYSTEM PROGRESS UPDATE (${elapsedSeconds}s elapsed)] Give a brief one-sentence spoken progress update: ${summary}`,
          true,
        );
      }
    }, this._progressUpdateIntervalMs);
  }

  /** Clears the periodic progress update interval timer if active. */
  private stopProgressTimer(): void {
    if (this._progressTimer) {
      clearInterval(this._progressTimer);
      this._progressTimer = null;
    }
  }

  /**
   * Stops the voice session, cleanly denies/cancels any unresolved pending
   * approvals or questions, closes `agy mic-serve` and Gemini Live connections,
   * records total duration in the transcript, and emits `"closed"`.
   *
   * @returns Promise that resolves once teardown completes.
   */
  async stop(): Promise<void> {
    this.stopProgressTimer();
    this._progressUpdatesEnabled = false;
    this.flushVad();

    // Deny any unresolved pending voice approvals/questions cleanly
    for (const [id, entry] of this._pendingApprovals.entries()) {
      this._pendingApprovals.delete(id);
      entry.resolve({ approved: false, via: "voice" });
    }
    for (const [id, entry] of this._pendingQuestions.entries()) {
      this._pendingQuestions.delete(id);
      entry.resolve(new QuestionHookResult({ responses: [], cancelled: true }));
    }

    // Send the refusals above to agy before its connection is closed.
    await Promise.allSettled(this.agyAnswers);

    this.micClient?.close();
    await this.liveClient.close();
    this.wiredAgyConversation = null;
    this.agyTask = null;
    const durationSeconds =
      this._startedAtMs > 0 ? Math.round((Date.now() - this._startedAtMs) / 1000) : 0;
    this.appendTranscript("system", `Stopped voice chat · ${durationSeconds}s`, true);
    this.setState("disconnected");
    this.emitEvent({ type: "closed", durationSeconds });
  }

  /**
   * Implements `AsyncDisposable` for `await using` blocks by delegating to {@link stop}.
   *
   * @returns Promise that resolves when the session has stopped.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.stop();
  }
}

// =============================================================================
// VoiceDictationSession (`/voice dictate` / F5 equivalent)
// =============================================================================

/**
 * Configuration options for {@link VoiceDictationSession}.
 */
export interface VoiceDictationOptions {
  /**
   * Transcribes through the local `agy` program and its login, without a
   * Gemini API key. Cannot be combined with `liveOptions` or `liveClient`.
   */
  agy?: AgyDictationClientOptions;
  /** Gemini Live connection options (ignored if a pre-built `liveClient` is provided). */
  liveOptions?: GeminiLiveClientOptions;
  /** Optional pre-constructed {@link GeminiLiveClient} instance. */
  liveClient?: LiveVoiceClient;
  /** Optional `agy mic-serve` client or address (`host:port`) for loopback audio input. */
  micServe?: AgyMicServeClient | string;
  /**
   * Silence suppression settings for Gemini Live dictation (defaults to `"pause_stream"`
   * with `turnCoverage: "TURN_INCLUDES_ONLY_ACTIVITY"` so pauses during dictation do not
   * stream silent audio tokens). Ignored when `agy` is used.
   */
  silenceSuppression?: VoiceSilenceSuppressionOptions;
}

/**
 * Real-time voice dictation session streaming 16 kHz PCM audio into Gemini Live
 * input transcription and emitting interim & final draft text (without
 * auto-submitting to the agent, matching CLI `/voice dictate`).
 *
 * Emits:
 * - `"recording"` (): Dictation stream started and accepting PCM audio.
 * - `"transcript"` (`{ delta: string; text: string; finished: boolean }`): Incremental and accumulated draft text.
 * - `"done"` (`string`): Final trimmed dictated draft returned by {@link stop}.
 * - `"discarded"` (): Session aborted and draft cleared by {@link discard}.
 * - `"error"` (`Error`): The connection failed or closed while recording. Emitted only if there is a listener.
 */
export class VoiceDictationSession extends EventEmitter {
  private readonly liveClient: LiveVoiceClient;
  private readonly agyClient: AgyDictationClient | null;
  private readonly micClient: AgyMicServeClient | null;
  private readonly vad: PcmVoiceActivityDetector | null;
  private _draftText = "";
  private _active = false;

  /**
   * Creates a new one-way voice dictation session configured for silent input
   * audio transcription.
   *
   * @param options - `agy` or Gemini Live options, and optional `agy mic-serve` source.
   * @throws {Error} If `agy` is combined with `liveOptions` or `liveClient`.
   */
  constructor(options: VoiceDictationOptions = {}) {
    super();
    if (options.agy && (options.liveOptions || options.liveClient)) {
      throw new Error("VoiceDictationSession: `agy` cannot be combined with `liveOptions` or `liveClient`.");
    }
    this.agyClient = options.agy ? new AgyDictationClient(options.agy) : null;
    const effectiveMode: VoiceSilenceSuppressionMode = this.agyClient
      ? "off"
      : (options.silenceSuppression?.mode ?? "pause_stream");
    this.vad =
      effectiveMode !== "off"
        ? new PcmVoiceActivityDetector({
            ...options.silenceSuppression,
            mode: effectiveMode,
          })
        : null;
    const userRic = options.liveOptions?.realtimeInputConfig;
    const mergedRic: GeminiLiveRealtimeInputConfig =
      effectiveMode === "client_vad"
        ? {
            turnCoverage: "TURN_INCLUDES_ONLY_ACTIVITY",
            ...userRic,
            automaticActivityDetection: {
              ...userRic?.automaticActivityDetection,
              disabled: true,
            },
          }
        : {
            turnCoverage: "TURN_INCLUDES_ONLY_ACTIVITY",
            ...userRic,
          };

    this.liveClient =
      this.agyClient ??
      options.liveClient ??
      new GeminiLiveClient({
        responseModalities: ["TEXT"],
        enableInputAudioTranscription: true,
        enableOutputAudioTranscription: false,
        systemInstruction:
          "You are a silent transcription sink. Do not reply unless explicitly asked.",
        ...options.liveOptions,
        realtimeInputConfig: mergedRic,
      });

    this.micClient =
      typeof options.micServe === "string"
        ? new AgyMicServeClient({ address: options.micServe })
        : (options.micServe ?? null);

    this.liveClient.on(
      "inputTranscription",
      ({ text, finished, key }: LiveTranscription) => {
        const chunk = text.trim();
        if (!chunk) return;
        if (key !== undefined) {
          // `text` is the whole draft so far.
          const delta = chunk.startsWith(this._draftText) ? chunk.slice(this._draftText.length) : chunk;
          this._draftText = chunk;
          this.emit("transcript", { delta, text: chunk, finished });
          return;
        }
        // Avoid double spaces across pauses (matches CLI 1.5.28 fix)
        this._draftText = this._draftText
          ? `${this._draftText.trimEnd()} ${chunk}`
          : chunk;
        this.emit("transcript", { delta: chunk, text: this._draftText, finished });
      },
    );

    this.liveClient.on("error", (err: Error) => this.reportError(err));
    this.liveClient.on("close", () => {
      if (!this._active) return;
      this._active = false;
      this.reportError(new Error("The dictation connection closed while recording."));
    });

    if (this.micClient) {
      this.micClient.on("audio", (pcm: Buffer) => this.pushAudioPcm(pcm));
    }
  }

  private reportError(err: Error): void {
    if (this.listenerCount("error") > 0) this.emit("error", err);
  }

  /**
   * Accumulated draft transcript captured during the current dictation run.
   *
   * @returns Current transcribed draft string.
   */
  get draftText(): string {
    return this._draftText;
  }

  /**
   * Whether dictation is actively recording and accepting audio chunks.
   *
   * @returns `true` while recording is active.
   */
  get isRecording(): boolean {
    return this._active;
  }

  /**
   * Clears any previous draft, connects Gemini Live (and optional `mic-serve`),
   * and begins recording audio for transcription.
   *
   * @returns Promise that resolves once recording has begun.
   * @throws {Error} If connecting to Gemini Live or `agy mic-serve` fails.
   */
  async start(): Promise<void> {
    this._draftText = "";
    this._active = true;
    await this.liveClient.connect();
    if (this.micClient) {
      await this.micClient.connect();
    }
    this.emit("recording");
  }

  /**
   * Feeds a raw 16 kHz mono PCM16 audio chunk into the active dictation stream.
   * Silent stretches are suppressed locally when silence suppression is enabled.
   *
   * @param pcm - Raw mono PCM16 audio bytes.
   * @param mimeType - Audio MIME type including sample rate (default `"audio/pcm;rate=16000"`).
   */
  pushAudioPcm(pcm: Uint8Array | Buffer, mimeType = MIC_SERVE_MIME_TYPE): void {
    if (!this._active || !this.liveClient.isConnected) return;
    if (!this.vad) {
      this.liveClient.sendAudioPcm(pcm, mimeType);
      return;
    }
    const sampleRate = parsePcmSampleRate(mimeType, GEMINI_INPUT_SAMPLE_RATE);
    const decision = this.vad.processPcm16(pcm, sampleRate);
    if (decision.sendActivityStart) {
      this.liveClient.sendActivityStart?.();
    }
    for (const chunk of decision.chunksToSend) {
      this.liveClient.sendAudioPcm(chunk, mimeType);
    }
    if (decision.sendActivityEnd) {
      this.liveClient.sendActivityEnd?.();
    } else if (decision.sendAudioStreamEnd) {
      this.liveClient.sendAudioStreamEnd();
    }
  }

  /**
   * Stops dictation, signals end-of-audio-stream to Gemini Live, closes open
   * connections, emits `"done"`, and returns the final trimmed draft text.
   *
   * @returns Promise resolving to the finalized trimmed draft string.
   */
  async stop(): Promise<string> {
    this._active = false;
    try {
      if (this.agyClient) {
        await this.agyClient.finish();
      } else if (this.liveClient.isConnected) {
        const flushed = this.vad?.flush();
        if (flushed?.sendActivityEnd) {
          this.liveClient.sendActivityEnd?.();
        } else {
          this.liveClient.sendAudioStreamEnd();
        }
      }
    } catch {
      // ignore flush errors on closing stream
    }
    this.vad?.reset();
    this.micClient?.close();
    await this.liveClient.close();
    const finalDraft = this._draftText.trim();
    this.emit("done", finalDraft);
    return finalDraft;
  }

  /**
   * Cancels recording immediately, discards the accumulated draft text, closes
   * connections, and emits `"discarded"`.
   */
  discard(): void {
    this._active = false;
    this._draftText = "";
    this.vad?.reset();
    this.micClient?.close();
    void this.liveClient.close();
    this.emit("discarded");
  }
}
