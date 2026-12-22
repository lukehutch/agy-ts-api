/**
 * Official Gemini Live API (`BidiGenerateContent` WebSocket) client for
 * real-time two-way audio conversation, transcription, barge-in interruption,
 * and tool calling.
 */

import { EventEmitter } from "node:events";
import WebSocket from "ws";
import { MIC_SERVE_MIME_TYPE } from "./mic-serve-client.js";

/** Default native-audio Gemini Live model resource name. */
export const DEFAULT_GEMINI_LIVE_MODEL =
  "models/gemini-2.5-flash-native-audio-preview-12-2025";

/** Official Gemini API `v1beta` bidirectional Live WebSocket endpoint base URL. */
export const DEFAULT_GEMINI_LIVE_WS_BASE =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

/**
 * Function/tool declaration schema registered in the Gemini Live `setup` frame.
 */
export interface GeminiLiveFunctionDeclaration {
  /** Unique function name invoked by the Live model. */
  name: string;
  /** Natural-language description guiding when and how the model invokes the tool. */
  description: string;
  /** Optional JSON Schema object describing the function's arguments. */
  parameters?: Record<string, unknown>;
}

/**
 * Tool invocation emitted by the Gemini Live model in a `toolCall` message.
 */
export interface GeminiLiveFunctionCall {
  /** Server-assigned invocation ID echoed back in {@link GeminiLiveFunctionResponse}. */
  id: string;
  /** Name of the declared function to execute. */
  name: string;
  /** Parsed argument map supplied by the model. */
  args: Record<string, unknown>;
}

/**
 * Result returned to Gemini Live in response to a {@link GeminiLiveFunctionCall}.
 */
export interface GeminiLiveFunctionResponse {
  /** Invocation ID matching the originating {@link GeminiLiveFunctionCall.id}. */
  id: string;
  /** Name of the executed function matching {@link GeminiLiveFunctionCall.name}. */
  name: string;
  /** Structured JSON-serializable tool execution result payload. */
  response: Record<string, unknown>;
}

/** Start-of-speech sensitivity for Gemini Live server-side automatic VAD. */
export type GeminiLiveStartSensitivity =
  | "START_SENSITIVITY_UNSPECIFIED"
  | "START_SENSITIVITY_HIGH"
  | "START_SENSITIVITY_LOW";

/** End-of-speech sensitivity for Gemini Live server-side automatic VAD. */
export type GeminiLiveEndSensitivity =
  | "END_SENSITIVITY_UNSPECIFIED"
  | "END_SENSITIVITY_HIGH"
  | "END_SENSITIVITY_LOW";

/** How Gemini Live handles incoming user speech while the model is generating. */
export type GeminiLiveActivityHandling =
  | "ACTIVITY_HANDLING_UNSPECIFIED"
  | "START_OF_ACTIVITY_INTERRUPTS"
  | "NO_INTERRUPTION";

/** Which realtime input audio is retained inside Gemini Live turn history. */
export type GeminiLiveTurnCoverage =
  | "TURN_COVERAGE_UNSPECIFIED"
  | "TURN_INCLUDES_ONLY_ACTIVITY"
  | "TURN_INCLUDES_ALL_INPUT";

/** Server-side automatic voice activity detection settings in `setup.realtimeInputConfig`. */
export interface GeminiLiveAutomaticActivityDetection {
  /**
   * Set to `true` when using client-side VAD with explicit `activityStart` / `activityEnd`
   * signals so silent stretches are never streamed or billed.
   */
  disabled?: boolean;
  startOfSpeechSensitivity?: GeminiLiveStartSensitivity;
  prefixPaddingMs?: number;
  endOfSpeechSensitivity?: GeminiLiveEndSensitivity;
  silenceDurationMs?: number;
}

/** Realtime input activity & turn-coverage configuration sent in Gemini Live `setup`. */
export interface GeminiLiveRealtimeInputConfig {
  automaticActivityDetection?: GeminiLiveAutomaticActivityDetection;
  activityHandling?: GeminiLiveActivityHandling;
  turnCoverage?: GeminiLiveTurnCoverage;
}

/**
 * Configuration options for {@link GeminiLiveClient}.
 */
export interface GeminiLiveClientOptions {
  /** Gemini API key (falls back to `process.env.GEMINI_API_KEY` if `wsUrl` is unset). */
  apiKey?: string;
  /** Explicit WebSocket URL override (e.g., an ephemeral-token constrained endpoint or proxy). */
  wsUrl?: string;
  /** Extra HTTP upgrade headers passed when opening the WebSocket connection. */
  headers?: Record<string, string>;
  /** Gemini Live model identifier (defaults to {@link DEFAULT_GEMINI_LIVE_MODEL}). */
  model?: string;
  /** Optional prebuilt Gemini voice name used when `"AUDIO"` modality is enabled. */
  voiceName?: string;
  /** Requested response modalities (defaults to `["AUDIO"]`). */
  responseModalities?: Array<"AUDIO" | "TEXT">;
  /** Optional system instruction text sent in the initial `setup` frame. */
  systemInstruction?: string;
  /** Optional tool function declarations exposed to the Live model. */
  functionDeclarations?: GeminiLiveFunctionDeclaration[];
  /** Whether to request transcription of inbound user audio (default `true`). */
  enableInputAudioTranscription?: boolean;
  /** Whether to request transcription of outbound model audio (default `true`). */
  enableOutputAudioTranscription?: boolean;
  /**
   * Realtime input VAD & turn-coverage settings sent in `setup.realtimeInputConfig`.
   * `turnCoverage` defaults to `"TURN_INCLUDES_ONLY_ACTIVITY"` so silent stretches
   * do not accumulate in turn history.
   */
  realtimeInputConfig?: GeminiLiveRealtimeInputConfig;
  /** Optional custom WebSocket factory (used in unit tests or proxied environments). */
  webSocketFactory?: (url: string, headers: Record<string, string>) => WebSocket;
}

/**
 * Low-level EventEmitter client for the Gemini Live `BidiGenerateContent`
 * WebSocket protocol.
 *
 * Handles the initial `setup` handshake, real-time PCM audio streaming, text
 * turns, function call round-trips, and server-side event parsing. Emits:
 * - `"setupComplete"` (): Server acknowledged the session `setup` frame.
 * - `"toolCall"` (`GeminiLiveFunctionCall[]`): Model requested one or more tool invocations.
 * - `"toolCallCancellation"` (`string[]`): Model cancelled in-flight tool call IDs.
 * - `"interrupted"` (): Model output was interrupted by user barge-in.
 * - `"inputTranscription"` (`{ text: string; finished: boolean }`): User speech transcript chunk.
 * - `"outputTranscription"` (`{ text: string; finished: boolean }`): Model speech transcript chunk.
 * - `"audio"` (`{ data: Buffer; mimeType: string }`): Decoded PCM audio chunk from the model.
 * - `"text"` (`string`): Text content part emitted by the model.
 * - `"turnComplete"` (): Model completed its current response turn.
 * - `"error"` (`Error`): WebSocket transport error occurring after handshake completion.
 * - `"close"` (`{ code: number; reason: string }`): WebSocket connection closed.
 */
export class GeminiLiveClient extends EventEmitter {
  private readonly options: GeminiLiveClientOptions;
  private ws: WebSocket | null = null;
  private _isSetupComplete = false;

  /**
   * Creates a new `GeminiLiveClient` with the provided connection and session options.
   *
   * @param options - Connection credentials, model/voice configuration, and tool declarations.
   */
  constructor(options: GeminiLiveClientOptions = {}) {
    super();
    this.options = options;
  }

  /**
   * Whether the underlying WebSocket is currently in the `OPEN` state.
   *
   * @returns `true` if the WebSocket connection is open.
   */
  get isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  /**
   * Whether the Gemini Live server has acknowledged the initial `setup` message.
   *
   * @returns `true` once `setupComplete` has been received and while still connected.
   */
  get isSetupComplete(): boolean {
    return this._isSetupComplete;
  }

  /** Configured `realtimeInputConfig` (if any) passed to this client. */
  get realtimeInputConfig(): GeminiLiveRealtimeInputConfig | undefined {
    return this.options.realtimeInputConfig;
  }

  /**
   * Resolves the target WebSocket URL from `options.wsUrl`, `options.apiKey`,
   * or `process.env.GEMINI_API_KEY`.
   */
  private resolveWsUrl(): string {
    if (this.options.wsUrl) return this.options.wsUrl;
    const apiKey = this.options.apiKey ?? process.env.GEMINI_API_KEY ?? "";
    if (!apiKey) {
      throw new Error(
        "GeminiLiveClient requires apiKey (or GEMINI_API_KEY env var) or an explicit wsUrl.",
      );
    }
    return `${DEFAULT_GEMINI_LIVE_WS_BASE}?key=${encodeURIComponent(apiKey)}`;
  }

  /**
   * Opens the Gemini Live WebSocket, transmits the `setup` payload generated by
   * {@link buildSetupMessage}, and waits for the server's `setupComplete`
   * acknowledgment. No-op if a socket already exists.
   *
   * @returns Promise that resolves once the session setup handshake succeeds.
   * @throws {Error} If no API key or `wsUrl` is configured, the socket errors
   *   during handshake, or the server closes the connection before `setupComplete`.
   */
  async connect(): Promise<void> {
    if (this.ws) return;
    const url = this.resolveWsUrl();
    const headers = this.options.headers ? { ...this.options.headers } : {};

    await new Promise<void>((resolve, reject) => {
      const socket = this.options.webSocketFactory
        ? this.options.webSocketFactory(url, headers)
        : new WebSocket(url, { headers });

      let settled = false;
      const fail = (err: Error) => {
        if (!settled) {
          settled = true;
          reject(err);
        } else {
          this.emit("error", err);
        }
      };

      socket.once("error", fail);
      socket.once("open", () => {
        this.ws = socket;
        const setupPayload = this.buildSetupMessage();
        socket.send(JSON.stringify(setupPayload));
      });

      socket.on("message", (raw) => {
        const text = typeof raw === "string" ? raw : raw.toString("utf8");
        let msg: Record<string, any>;
        try {
          msg = JSON.parse(text) as Record<string, any>;
        } catch {
          return;
        }

        if (msg.setupComplete !== undefined) {
          this._isSetupComplete = true;
          this.emit("setupComplete");
          if (!settled) {
            settled = true;
            resolve();
          }
          return;
        }

        if (msg.toolCall?.functionCalls) {
          const calls: GeminiLiveFunctionCall[] = (msg.toolCall.functionCalls as any[]).map(
            (fc) => ({
              id: String(fc.id ?? ""),
              name: String(fc.name ?? ""),
              args:
                fc.args && typeof fc.args === "object"
                  ? (fc.args as Record<string, unknown>)
                  : {},
            }),
          );
          this.emit("toolCall", calls);
        }

        if (msg.toolCallCancellation?.ids) {
          this.emit("toolCallCancellation", msg.toolCallCancellation.ids as string[]);
        }

        const sc = msg.serverContent;
        if (sc) {
          if (sc.interrupted) {
            this.emit("interrupted");
          }
          if (sc.inputTranscription?.text) {
            this.emit("inputTranscription", {
              text: String(sc.inputTranscription.text),
              finished: Boolean(sc.inputTranscription.finished),
            });
          }
          if (sc.outputTranscription?.text) {
            this.emit("outputTranscription", {
              text: String(sc.outputTranscription.text),
              finished: Boolean(sc.outputTranscription.finished),
            });
          }
          const parts = sc.modelTurn?.parts;
          if (Array.isArray(parts)) {
            for (const part of parts) {
              if (part.inlineData?.data) {
                this.emit("audio", {
                  data: Buffer.from(String(part.inlineData.data), "base64"),
                  mimeType: String(part.inlineData.mimeType || "audio/pcm;rate=24000"),
                });
              }
              if (typeof part.text === "string" && part.text) {
                this.emit("text", part.text);
              }
            }
          }
          if (sc.turnComplete) {
            this.emit("turnComplete");
          }
        }
      });

      socket.on("close", (code, reason) => {
        this.ws = null;
        this._isSetupComplete = false;
        const reasonText = reason?.toString("utf8") || "";
        if (!settled) {
          settled = true;
          reject(new Error(`Gemini Live WebSocket closed before setup (code ${code}): ${reasonText}`));
        }
        this.emit("close", { code, reason: reasonText });
      });
    });
  }

  /**
   * Builds the initial `{ setup: ... }` JSON handshake payload sent upon
   * opening the WebSocket, including model, modalities, speech voice config,
   * system instruction, tool declarations, and audio transcription flags.
   *
   * @returns Serialized-ready `setup` message object for `BidiGenerateContent`.
   */
  buildSetupMessage(): Record<string, unknown> {
    const model = this.options.model ?? DEFAULT_GEMINI_LIVE_MODEL;
    const responseModalities = this.options.responseModalities ?? ["AUDIO"];
    const setup: Record<string, unknown> = {
      model: model.startsWith("models/") ? model : `models/${model}`,
      generationConfig: {
        responseModalities,
        ...(responseModalities.includes("AUDIO") && this.options.voiceName
          ? {
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: this.options.voiceName },
                },
              },
            }
          : {}),
      },
    };

    if (this.options.systemInstruction) {
      setup.systemInstruction = {
        parts: [{ text: this.options.systemInstruction }],
      };
    }

    if (this.options.functionDeclarations && this.options.functionDeclarations.length > 0) {
      setup.tools = [{ functionDeclarations: this.options.functionDeclarations }];
    }

    if (this.options.enableInputAudioTranscription ?? true) {
      setup.inputAudioTranscription = {};
    }
    if (this.options.enableOutputAudioTranscription ?? true) {
      setup.outputAudioTranscription = {};
    }

    setup.realtimeInputConfig = {
      turnCoverage: "TURN_INCLUDES_ONLY_ACTIVITY",
      ...this.options.realtimeInputConfig,
    };

    return { setup };
  }

  /**
   * Streams a raw PCM audio chunk to Gemini Live via `realtimeInput.audio`.
   *
   * @param pcmData - Raw PCM audio sample bytes (base64-encoded before sending).
   * @param mimeType - Audio MIME type including sample rate (default `"audio/pcm;rate=16000"`).
   * @throws {Error} If the WebSocket is not currently open.
   */
  sendAudioPcm(pcmData: Uint8Array | Buffer, mimeType = MIC_SERVE_MIME_TYPE): void {
    this.sendRaw({
      realtimeInput: {
        audio: {
          mimeType,
          data: Buffer.from(pcmData).toString("base64"),
        },
      },
    });
  }

  /**
   * Marks the start of user speech (`realtimeInput.activityStart: {}`) when using
   * client-side VAD (`realtimeInputConfig.automaticActivityDetection.disabled = true`).
   *
   * @throws {Error} If the WebSocket is not currently open.
   */
  sendActivityStart(): void {
    this.sendRaw({
      realtimeInput: {
        activityStart: {},
      },
    });
  }

  /**
   * Marks the end of user speech (`realtimeInput.activityEnd: {}`) when using
   * client-side VAD (`realtimeInputConfig.automaticActivityDetection.disabled = true`).
   *
   * @throws {Error} If the WebSocket is not currently open.
   */
  sendActivityEnd(): void {
    this.sendRaw({
      realtimeInput: {
        activityEnd: {},
      },
    });
  }

  /**
   * Signals end-of-audio-stream (`realtimeInput.audioStreamEnd: true`) to flush
   * any pending server-side voice activity detection or transcription.
   *
   * @throws {Error} If the WebSocket is not currently open.
   */
  sendAudioStreamEnd(): void {
    this.sendRaw({
      realtimeInput: {
        audioStreamEnd: true,
      },
    });
  }

  /**
   * Sends a user text turn via `clientContent`.
   *
   * @param text - Text content to inject into the Live conversation.
   * @param turnComplete - Whether the model should immediately respond to this turn (default `true`).
   * @throws {Error} If the WebSocket is not currently open.
   */
  sendClientText(text: string, turnComplete = true): void {
    this.sendRaw({
      clientContent: {
        turns: [{ role: "user", parts: [{ text }] }],
        turnComplete,
      },
    });
  }

  /**
   * Returns one or more function execution results to Gemini Live via `toolResponse`.
   *
   * @param responses - Tool responses matching previously received {@link GeminiLiveFunctionCall} items.
   * @throws {Error} If the WebSocket is not currently open.
   */
  sendToolResponses(responses: readonly GeminiLiveFunctionResponse[]): void {
    this.sendRaw({
      toolResponse: {
        functionResponses: responses.map((r) => ({
          id: r.id,
          name: r.name,
          response: r.response,
        })),
      },
    });
  }

  /** Serializes and transmits a JSON protocol frame, throwing if the socket is not open. */
  private sendRaw(payload: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("GeminiLiveClient WebSocket is not open.");
    }
    this.ws.send(JSON.stringify(payload));
  }

  /**
   * Closes the WebSocket connection idempotently and resets setup state.
   */
  close(): void {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this._isSetupComplete = false;
  }
}
