/**
 * Interface shared by the clients that carry a live voice call.
 *
 * @module voice/live-voice-client
 */

import type { EventEmitter } from "node:events";
import type { GeminiLiveFunctionResponse } from "./gemini-live-client.js";

/** Payload of the `"inputTranscription"` and `"outputTranscription"` events. */
export interface LiveTranscription {
  /** Recognized or spoken text. */
  text: string;
  /** Whether this text is final. */
  finished: boolean;
  /**
   * Identifies the utterance. When present, `text` is everything recognized so
   * far for that utterance and replaces the earlier text with the same key.
   * When absent, `text` is a new piece.
   */
  key?: string;
}

/**
 * Connection to a live voice model, as used by `VoiceSession` and
 * `VoiceDictationSession`.
 *
 * Implemented by `GeminiLiveClient` (Gemini API key) and by `AgyVoiceClient` and
 * `AgyDictationClient` (`agy` login). `GeminiLiveClient` documents the events.
 */
export interface LiveVoiceClient extends EventEmitter {
  /** Whether audio can be sent now. */
  readonly isConnected: boolean;
  /** Opens the connection and waits until it is ready. */
  connect(): Promise<void>;
  /** Sends microphone audio. */
  sendAudioPcm(pcm: Uint8Array | Buffer, mimeType?: string): void;
  /** Marks the start of user speech when using client-side VAD (`activityStart`). */
  sendActivityStart?(): void;
  /** Marks the end of user speech when using client-side VAD (`activityEnd`). */
  sendActivityEnd?(): void;
  /** Tells the server that no more audio follows. */
  sendAudioStreamEnd(): void;
  /** Sends text to the voice model. */
  sendClientText(text: string, turnComplete?: boolean): void;
  /** Returns results for a `"toolCall"` event. */
  sendToolResponses(responses: readonly GeminiLiveFunctionResponse[]): void;
  /** Closes the connection. */
  close(): void | Promise<void>;
}
