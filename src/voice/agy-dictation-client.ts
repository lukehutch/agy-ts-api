/**
 * Speech-to-text through `agy`, using the login of the Antigravity CLI or
 * desktop app instead of a Gemini API key.
 *
 * @module voice/agy-dictation-client
 */

import { EventEmitter } from "node:events";
import { AgyHub, type AgyHubOptions } from "../connections/local/agy-hub.js";
import { AntigravityConnectionError } from "../types.js";
import type { LiveTranscription, LiveVoiceClient } from "./live-voice-client.js";
import { MIC_SERVE_MIME_TYPE } from "./mic-serve-client.js";

const READY_TIMEOUT_MS = 15_000;
const FINAL_TEXT_TIMEOUT_MS = 5_000;

/** Options for {@link AgyDictationClient}. */
export interface AgyDictationClientOptions {
  /** Running server to use. It is not stopped by `close()`. Default: start one. */
  hub?: AgyHub;
  /** How to start the server when `hub` is not given. */
  hubOptions?: AgyHubOptions;
  /** Expected languages as BCP 47 codes, e.g. `["en-US"]`. */
  languageCodes?: string[];
}

/**
 * Client for the `StreamAudioTranscription` RPC of `agy --hub`.
 *
 * Emits `"inputTranscription"` with everything recognized so far, `"error"` and
 * `"close"`. The account can have only one dictation stream open at a time: a
 * second one fails with `resource_exhausted`.
 */
export class AgyDictationClient extends EventEmitter implements LiveVoiceClient {
  private readonly options: AgyDictationClientOptions;
  private hub: AgyHub | null = null;
  private abort: AbortController | null = null;
  private stream: Promise<void> | null = null;
  private sessionId = "";
  private sequenceNumber = 0;
  private readonly sending = new Set<Promise<unknown>>();
  private text = "";
  private dictationNumber = 0;

  /**
   * Creates a client. Nothing is started until {@link connect}.
   *
   * @param options - Server and language options.
   */
  constructor(options: AgyDictationClientOptions = {}) {
    super();
    this.options = options;
  }

  /** Whether audio can be sent now. */
  get isConnected(): boolean {
    return this.sessionId !== "";
  }

  /**
   * Starts the server if needed and opens a dictation stream.
   *
   * @throws {AntigravityConnectionError} If `agy` refuses the stream or does not answer in time.
   */
  async connect(): Promise<void> {
    if (this.stream) return;
    try {
      this.hub ??= this.options.hub ?? (await AgyHub.start(this.options.hubOptions));
      this.text = "";
      this.sequenceNumber = 0;
      this.dictationNumber++;
      const abort = new AbortController();
      this.abort = abort;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new AntigravityConnectionError("agy dictation did not become ready in time.")),
          READY_TIMEOUT_MS,
        );
        this.stream = this.readStream(this.hub!, abort.signal, resolve)
          .catch((err: unknown) => {
            if (abort.signal.aborted) return;
            if (this.isConnected) this.emit("error", err);
            else reject(err);
          })
          .finally(() => {
            clearTimeout(timer);
            reject(new AntigravityConnectionError("agy ended the dictation stream."));
            const wasConnected = this.isConnected;
            this.sessionId = "";
            this.stream = null;
            if (wasConnected) this.emit("close", { code: 1000, reason: "" });
          });
      });
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  private async readStream(hub: AgyHub, signal: AbortSignal, ready: () => void): Promise<void> {
    const messages = hub.stream(
      "StreamAudioTranscription",
      // `continuous: true` was observed to stop after the first few words with agy 1.6.1.
      { mimeType: MIC_SERVE_MIME_TYPE, continuous: false, languageCodes: this.options.languageCodes ?? [] },
      { signal },
    );
    for await (const message of messages) {
      if (message.ready) {
        this.sessionId = message.ready.sessionId ?? "";
        ready();
      } else if (message.transcription) {
        const { text = "", isFinal = false } = message.transcription;
        // The final message holds only the last utterance, while the ones before it hold
        // the whole text. Its better formatting is used only when no words are lost.
        if (!isFinal || text.length >= this.text.length) this.text = text;
        const payload: LiveTranscription = {
          text: this.text,
          finished: isFinal,
          key: `dictation:${this.dictationNumber}`,
        };
        this.emit("inputTranscription", payload);
      }
    }
  }

  /**
   * Sends microphone audio.
   *
   * @param pcm - 16 kHz 16-bit little-endian mono PCM.
   * @throws {Error} If the client is not connected.
   */
  sendAudioPcm(pcm: Uint8Array | Buffer): void {
    if (!this.hub || !this.isConnected) throw new Error("agy dictation is not connected.");
    const request = this.hub
      .call("SendAudioChunk", {
        sessionId: this.sessionId,
        data: Buffer.from(pcm).toString("base64"),
        sequenceNumber: this.sequenceNumber++,
      })
      .catch((err: unknown) => this.emit("error", err))
      .finally(() => this.sending.delete(request));
    this.sending.add(request);
  }

  /** Ends the audio without waiting. Use {@link finish} to wait for the final text. */
  sendAudioStreamEnd(): void {
    this.finish().catch((err: unknown) => this.emit("error", err));
  }

  /** Ends the audio and waits up to 5 seconds until the final text has arrived. */
  async finish(): Promise<void> {
    if (!this.hub || !this.isConnected) return;
    await Promise.all(this.sending);
    if (this.isConnected && this.sequenceNumber > 0) {
      await this.hub.call("EndAudioSession", {
        sessionId: this.sessionId,
        lastSequenceNumber: this.sequenceNumber - 1,
      });
      let timer: ReturnType<typeof setTimeout>;
      const timeout = new Promise<void>((resolve) => (timer = setTimeout(resolve, FINAL_TEXT_TIMEOUT_MS)));
      await Promise.race([this.stream, timeout]);
      clearTimeout(timer!);
    }
  }

  /** Does nothing: dictation has no text input. */
  sendClientText(): void {}

  /** Does nothing: dictation has no tools. */
  sendToolResponses(): void {}

  /** Ends the stream, and stops the server if this client started it. */
  async close(): Promise<void> {
    this.abort?.abort();
    this.abort = null;
    this.sessionId = "";
    await this.stream;
    const hub = this.hub;
    this.hub = null;
    if (hub !== this.options.hub) await hub?.close();
  }
}
