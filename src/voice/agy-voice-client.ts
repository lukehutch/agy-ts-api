/**
 * Live voice call through `agy`, using the login of the Antigravity CLI or
 * desktop app instead of a Gemini API key.
 *
 * `agy` runs the voice model and connects it to its own agent. This client only
 * exchanges audio, transcripts and prompts with the local `agy --hub` server.
 *
 * @module voice/agy-voice-client
 */

import { EventEmitter } from "node:events";
import WebSocket from "ws";
import {
  AgyHub,
  type AgyConversationOptions,
  type AgyHubConversation,
  type AgyHubOptions,
  type AgyModel,
  type AgyQuestionRequest,
} from "../connections/local/agy-hub.js";
import { AGY_MODEL_NUMBERS } from "../connections/local/agy-rpc-types.js";
import {
  AgyToolServer,
  type AgyToolCallHandler,
  type AgyToolDefinition,
} from "../connections/local/agy-tool-server.js";
import { AntigravityConnectionError, type QuestionResponseInit } from "../types.js";
import {
  decodeVoiceServerMessage,
  encodeMicAudio,
  encodePlanModel,
  encodePlaybackSpeed,
  encodeQuestionProgress,
  type AgyVoiceServerMessage,
} from "./agy-voice-wire.js";
import { GEMINI_INPUT_SAMPLE_RATE, linearResamplePcm16, parsePcmSampleRate } from "./audio-codec.js";
import type { LiveTranscription, LiveVoiceClient } from "./live-voice-client.js";
import { MIC_SERVE_MIME_TYPE } from "./mic-serve-client.js";

const VOICE_SUBPROTOCOL = "jetski-voice-proto";
const OUTPUT_MIME_TYPE = "audio/pcm;rate=24000";
const OUTPUT_BYTES_PER_MS = 48;
/** Silence after the last audio before the agent's speech counts as finished. */
const SPEECH_END_DELAY_MS = 300;

/** Options for {@link AgyVoiceClient}. */
export interface AgyVoiceClientOptions extends AgyConversationOptions {
  /** Running server to use. It is not stopped by `close()`. Default: start one for this call. */
  hub?: AgyHub;
  /** How to start the server when `hub` is not given. */
  hubOptions?: AgyHubOptions;
  /**
   * Conversation to talk to. Requires `hub`. It keeps the instructions,
   * permissions and tools that it was started with. Default: start a new one.
   */
  conversation?: AgyHubConversation;
  /** Voice name, e.g. `"Puck"`. Default: the voice chosen in the user's `agy` settings. */
  voice?: string;
  /** Speech speed multiplier. `agy` limits it to `0.5`..`3.0`. */
  playbackSpeed?: number;
  /** Whether the voice also reports progress while the agent works. Default: `agy` decides. */
  speakProgress?: boolean;
  /** Expected spoken languages, as an `Accept-Language` value such as `"de-DE, en;q=0.5"`. Default: `agy` decides. */
  language?: string;
  /** Application tools for the agent. Only possible for a new conversation. */
  tools?: AgyToolDefinition[];
  /** Runs the application tools. */
  onToolCall?: AgyToolCallHandler;
  /** How long to wait for the voice server and for the call to be ready. Default `60000`. */
  connectTimeoutMs?: number;
}

/** Number of a model in `agy`'s `Model` enum. */
function modelNumber(model: AgyModel): number {
  const known = (AGY_MODEL_NUMBERS as Record<string, number | undefined>)[model.enumName];
  if (known !== undefined) return known;
  // Models added after the types were generated follow the same numbering.
  const match = /^MODEL_PLACEHOLDER_M(\d+)$/.exec(model.enumName);
  if (!match) throw new AntigravityConnectionError(`Unknown agy model number for ${model.enumName}`);
  return 1000 + Number(match[1]);
}

/**
 * Client for the voice WebSocket of `agy --hub`.
 *
 * Emits the events of `GeminiLiveClient` except `"toolCall"`,
 * `"toolCallCancellation"` and `"text"`: `agy` runs the tools itself. In addition:
 * - `"status"` (`{ state, failureReason, message, attempt, maxAttempts, conversationId }`): call state reported by `agy`.
 * - `"audioTiming"` (`{ key, audioMs?, playbackSpeed? }`): speech length so far, or speed, of the utterance
 *   whose `"outputTranscription"` has the same `key`, e.g. to highlight words as they are spoken.
 *   Each event holds the value that `agy` sent; `audioMs` grows while the speech arrives.
 * - `"questionProgress"` (`{ stepIndex, answers }`): the user has answered part of a question by voice.
 *   `answers` holds a `QuestionResponse` per question. `stepIndex` matches `AgyQuestionRequest.stepIndex`.
 *
 * Agent steps, permission prompts and questions are events of {@link conversation}.
 *
 * `agy` allows one call per conversation. A second call to the same conversation
 * ends the first one: that client emits `"status"` with state `"stopping"` and
 * then `"close"` with code 1000. Calls to different conversations can run side by side.
 *
 * @example
 * ```ts
 * const client = new AgyVoiceClient({ model: "gemini-4-neon-low" });
 * client.on("audio", ({ data }) => playPcm24k(data));
 * await client.connect();
 * client.sendAudioPcm(mic16kChunk); // keep sending, silence included
 * ```
 */
export class AgyVoiceClient extends EventEmitter implements LiveVoiceClient {
  private readonly options: AgyVoiceClientOptions;
  private hub: AgyHub | null = null;
  private toolServer: AgyToolServer | null = null;
  private _conversation: AgyHubConversation | null = null;
  private ws: WebSocket | null = null;
  private ready = false;
  private playbackSpeed: number | undefined;
  private callNumber = 0;
  /** When the audio received so far will have been played. */
  private playbackEndMs = 0;
  private speechEndTimer: ReturnType<typeof setTimeout> | null = null;
  private agentUtterance: { seq: number; text: string } | null = null;

  /**
   * Creates a client. Nothing is started until {@link connect}.
   *
   * @param options - Server, conversation and voice options.
   * @throws {AntigravityConnectionError} If the options contradict each other.
   */
  constructor(options: AgyVoiceClientOptions = {}) {
    super();
    if (options.conversation && options.conversation.hub !== options.hub) {
      throw new AntigravityConnectionError("`conversation` requires the `hub` that it belongs to.");
    }
    if (options.conversation && options.tools?.length) {
      throw new AntigravityConnectionError("Tools can only be given to a new agy conversation.");
    }
    this.options = options;
    this.playbackSpeed = options.playbackSpeed;
  }

  /** Whether the call is ready to receive audio. */
  get isConnected(): boolean {
    return this.ready && this.ws?.readyState === WebSocket.OPEN;
  }

  /** Conversation of the call. `null` before {@link connect}. */
  get conversation(): AgyHubConversation | null {
    return this._conversation;
  }

  /**
   * Starts what is needed (server, conversation) and opens the call.
   *
   * After the connection was lost, calling this again continues the same conversation.
   *
   * @throws {AntigravityConnectionError} If the call cannot be started.
   */
  async connect(): Promise<void> {
    if (this.ws) return;
    try {
      const deadline = Date.now() + (this.options.connectTimeoutMs ?? 60_000);
      this.hub ??= this.options.hub ?? (await AgyHub.start(this.options.hubOptions));
      this._conversation ??= this.options.conversation ?? (await this.createConversation(this.hub));
      await this.waitForVoiceServer(this.hub, deadline);
      await this.openSocket(this.hub, this._conversation, deadline);
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  private async createConversation(hub: AgyHub): Promise<AgyHubConversation> {
    const { tools, onToolCall, mcpServers = [] } = this.options;
    if (tools?.length) {
      this.toolServer = new AgyToolServer(tools, async (name, args) => {
        if (!onToolCall) throw new Error(`No handler for tool '${name}'`);
        return await onToolCall(name, args);
      });
      await this.toolServer.start();
    }
    return await hub.startConversation({
      ...this.options,
      mcpServers: this.toolServer ? [...mcpServers, this.toolServer.spec] : mcpServers,
    });
  }

  private async waitForVoiceServer(hub: AgyHub, deadline: number): Promise<void> {
    for (;;) {
      const res = await fetch(`${hub.url}/voice/health`, {
        signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
      });
      const body = await res.text();
      if (res.ok) {
        // A build without the voice server answers every path with the web page.
        if (res.headers.get("content-type")?.includes("text/html")) {
          throw new AntigravityConnectionError("This agy version has no voice server.");
        }
        return;
      }
      if (Date.now() + 1000 > deadline) {
        throw new AntigravityConnectionError(
          `The agy voice server is not ready (HTTP ${res.status}): ${body.slice(0, 300)}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  private async openSocket(hub: AgyHub, conversation: AgyHubConversation, deadline: number): Promise<void> {
    const initialSpeed = this.playbackSpeed;
    const query = new URLSearchParams({
      conversation_id: conversation.id,
      plan_model: String(modelNumber(conversation.model)),
      sample_rate: String(GEMINI_INPUT_SAMPLE_RATE),
      ...(this.options.voice ? { voice: this.options.voice } : {}),
      ...(this.playbackSpeed !== undefined ? { speed: String(this.playbackSpeed) } : {}),
      ...(this.options.speakProgress !== undefined ? { speak_progress: String(this.options.speakProgress) } : {}),
    });
    const ws = new WebSocket(`${hub.url.replace(/^http/, "ws")}/voice/ws?${query}`, VOICE_SUBPROTOCOL, {
      origin: hub.url,
      headers: this.options.language ? { "Accept-Language": this.options.language } : {},
    });
    this.ws = ws;
    this.callNumber++;
    await new Promise<void>((resolve, reject) => {
      const fail = (message: string) => {
        clearTimeout(timer);
        reject(new AntigravityConnectionError(message));
      };
      const timer = setTimeout(() => fail("The agy voice call did not become ready in time."), Math.max(1, deadline - Date.now()));
      ws.on("message", (data) => {
        let messages: AgyVoiceServerMessage[];
        try {
          messages = decodeVoiceServerMessage(data as Buffer);
        } catch (err) {
          this.emit("error", err);
          return;
        }
        for (const message of messages) {
          if (message.kind === "status") {
            const { kind: _kind, ...status } = message;
            this.emit("status", status);
            if (status.state === "listening" && !this.ready) {
              this.ready = true;
              clearTimeout(timer);
              // `setPlaybackSpeed` was called while connecting.
              if (this.playbackSpeed !== undefined && this.playbackSpeed !== initialSpeed) {
                this.sendFrame(encodePlaybackSpeed(this.playbackSpeed));
              }
              this.emit("setupComplete");
              resolve();
            } else if (status.state === "failed") {
              const text = `agy voice call failed (${status.failureReason}): ${status.message}`;
              if (this.ready) this.emit("error", new AntigravityConnectionError(text));
              else fail(text);
            }
          } else {
            this.handleMessage(message);
          }
        }
      });
      ws.on("error", (err) => {
        if (this.ready) this.emit("error", err);
        else fail(`Could not open the agy voice call: ${err.message}`);
      });
      ws.on("close", (code, reasonBytes) => {
        const reason = reasonBytes.toString("utf8");
        if (!this.ready) fail(`agy closed the voice call (code ${code}): ${reason}`);
        const wasReady = this.ready;
        if (this.ws === ws) this.ws = null;
        this.ready = false;
        this.endSpeech(false);
        if (wasReady) this.emit("close", { code, reason });
      });
    });
  }

  private handleMessage(message: Exclude<AgyVoiceServerMessage, { kind: "status" }>): void {
    switch (message.kind) {
      case "audio":
        this.playbackEndMs = Math.max(Date.now(), this.playbackEndMs) + message.data.length / OUTPUT_BYTES_PER_MS;
        this.scheduleSpeechEnd();
        this.emit("audio", { data: message.data, mimeType: OUTPUT_MIME_TYPE });
        break;
      case "voiceTranscript":
        if (this.agentUtterance && this.agentUtterance.seq !== message.seq) this.finishAgentUtterance();
        this.agentUtterance ??= { seq: message.seq, text: "" };
        this.agentUtterance.text += message.text;
        this.scheduleSpeechEnd();
        this.emitTranscription("outputTranscription", message.seq, this.agentUtterance.text, false);
        break;
      case "userSpeech":
        this.emitTranscription("inputTranscription", message.seq, message.text, !message.interim);
        break;
      case "clearAudio":
        this.endSpeech(false);
        this.emit("interrupted");
        break;
      case "audioTiming": {
        const { kind: _kind, seq, ...timing } = message;
        this.emit("audioTiming", { key: this.utteranceKey("outputTranscription", seq), ...timing });
        break;
      }
      case "questionProgress":
        this.emit("questionProgress", { stepIndex: message.stepIndex, answers: message.answers });
        break;
    }
  }

  private utteranceKey(event: "inputTranscription" | "outputTranscription", seq: number): string {
    return `${event}:${this.callNumber}:${seq}`;
  }

  private emitTranscription(
    event: "inputTranscription" | "outputTranscription",
    seq: number,
    text: string,
    finished: boolean,
  ): void {
    const payload: LiveTranscription = { text, finished, key: this.utteranceKey(event, seq) };
    this.emit(event, payload);
  }

  private finishAgentUtterance(): void {
    const utterance = this.agentUtterance;
    if (!utterance) return;
    this.agentUtterance = null;
    this.emitTranscription("outputTranscription", utterance.seq, utterance.text, true);
  }

  /** `agy` sends audio faster than real time, so speech ends when playback does, not when audio stops arriving. */
  private scheduleSpeechEnd(): void {
    if (this.speechEndTimer) clearTimeout(this.speechEndTimer);
    const remaining = Math.max(0, this.playbackEndMs - Date.now());
    this.speechEndTimer = setTimeout(() => this.endSpeech(true), remaining + SPEECH_END_DELAY_MS);
  }

  private endSpeech(completed: boolean): void {
    if (this.speechEndTimer) clearTimeout(this.speechEndTimer);
    this.speechEndTimer = null;
    this.playbackEndMs = 0;
    this.finishAgentUtterance();
    if (completed) this.emit("turnComplete");
  }

  /**
   * Sends microphone audio. Audio must be sent continuously during the call,
   * as silence when the microphone is muted.
   *
   * @param pcm - 16-bit little-endian mono PCM.
   * @param mimeType - MIME type with the sample rate. Other rates than 16 kHz are resampled.
   * @throws {Error} If the call is not connected.
   */
  sendAudioPcm(pcm: Uint8Array | Buffer, mimeType = MIC_SERVE_MIME_TYPE): void {
    const rate = parsePcmSampleRate(mimeType, GEMINI_INPUT_SAMPLE_RATE);
    this.sendFrame(
      encodeMicAudio(
        rate === GEMINI_INPUT_SAMPLE_RATE ? pcm : linearResamplePcm16(pcm, rate, GEMINI_INPUT_SAMPLE_RATE),
      ),
    );
  }

  /** Does nothing: an `agy` call has no end-of-audio message. */
  sendAudioStreamEnd(): void {}

  /**
   * Sends a typed message to the agent. The reply is spoken.
   *
   * Failures are reported as an `"error"` event.
   *
   * @param text - Message text.
   */
  sendClientText(text: string): void {
    this._conversation?.send(text).catch((err: unknown) => this.emit("error", err));
  }

  /** Does nothing: `agy` calls the tools itself, so there is never a `"toolCall"` event to answer. */
  sendToolResponses(): void {}

  /**
   * Changes the speed at which `agy` speaks.
   *
   * @param speed - Speed multiplier. `agy` limits it to `0.5`..`3.0`.
   */
  setPlaybackSpeed(speed: number): void {
    this.playbackSpeed = speed;
    if (this.isConnected) this.sendFrame(encodePlaybackSpeed(speed));
  }

  /**
   * Changes the model that does the agent's work, for this call and for typed messages.
   *
   * @param model - Model id, label or enum name. Default: `agy`'s own default model.
   * @throws {Error} If the call is not connected.
   * @throws {AntigravityConnectionError} If `agy` does not offer the model.
   */
  async setModel(model?: string | null): Promise<void> {
    if (!this.hub || !this.isConnected) throw new Error("The agy voice call is not connected.");
    const resolved = await this.hub.resolveModel(model);
    this.sendFrame(encodePlanModel(modelNumber(resolved)));
    this._conversation!.model = resolved;
  }

  /**
   * Tells the voice what the user has entered on screen so far for a waiting
   * question, so that it does not ask for it again. Submit the final answers
   * with `AgyHubConversation.respondQuestion`.
   *
   * @param request - The waiting question.
   * @param answers - One entry per question, in order.
   * @throws {Error} If the call is not connected.
   */
  sendQuestionProgress(request: AgyQuestionRequest, answers: readonly QuestionResponseInit[]): void {
    this.sendFrame(encodeQuestionProgress(request.stepIndex, answers));
  }

  private sendFrame(frame: Buffer): void {
    if (!this.isConnected) throw new Error("The agy voice call is not connected.");
    this.ws!.send(frame);
  }

  /**
   * Ends the call and stops everything that this client started. The
   * conversation stays in the user's `agy` history.
   */
  async close(): Promise<void> {
    this.ws?.close(1000);
    this.ws = null;
    this.ready = false;
    this.endSpeech(false);
    if (this._conversation !== this.options.conversation) this._conversation?.close();
    this._conversation = null;
    this.toolServer?.close();
    this.toolServer = null;
    const hub = this.hub;
    this.hub = null;
    if (hub !== this.options.hub) await hub?.close();
  }
}
