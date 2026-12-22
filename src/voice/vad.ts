/**
 * Client-side PCM Voice Activity Detection (VAD) and silence suppression for
 * Gemini Live (`BidiGenerateContent`) so idle room silence, muted microphones,
 * and half-duplex speaker intervals do NOT stream silent PCM frames and do NOT
 * incur audio input token billing.
 *
 * Supports two Gemini Live silence-avoidance strategies:
 * - `"client_vad"` (default for `GeminiLiveClient`): pairs with
 *   `realtimeInputConfig.automaticActivityDetection.disabled = true` and
 *   `turnCoverage = "TURN_INCLUDES_ONLY_ACTIVITY"`, wrapping detected speech
 *   bursts (with pre-roll padding and silence hangover) in explicit
 *   `activityStart` / `activityEnd` messages and sending zero audio during silence.
 * - `"pause_stream"`: keeps server-side automatic VAD enabled with
 *   `turnCoverage = "TURN_INCLUDES_ONLY_ACTIVITY"`, stops streaming audio during
 *   silence/mute, and sends `audioStreamEnd: true` when pausing to flush cached
 *   audio without closing the session.
 * - `"off"`: forwards all PCM frames continuously (required by `agy --hub`'s
 *   `jetski-voice-proto` backend).
 *
 * @module voice/vad
 */

/** Silence-suppression mode for live voice audio streaming. */
export type VoiceSilenceSuppressionMode = "client_vad" | "pause_stream" | "off";

/**
 * Configuration options for {@link PcmVoiceActivityDetector} and
 * `VoiceSession` / `VoiceDictationSession` silence suppression.
 */
export interface VoiceSilenceSuppressionOptions {
  /**
   * Silence suppression strategy:
   * - `"client_vad"`: local VAD + `activityStart` / `activityEnd` with server-side
   *   `automaticActivityDetection.disabled = true` (zero silence billed).
   * - `"pause_stream"`: local VAD + pause audio during silence with `audioStreamEnd: true`
   *   (keeps server-side VAD enabled while avoiding silence billing).
   * - `"off"`: disable silence suppression and stream all PCM frames continuously.
   */
  mode?: VoiceSilenceSuppressionMode;
  /**
   * Minimum normalized RMS amplitude (`[0, 1]`) required to trigger speech onset.
   * Default `0.015` (~−36 dBFS).
   */
  speechThresholdRms?: number;
  /**
   * Hysteresis multiplier applied to the active onset threshold while speech is
   * already in progress so quiet word tails are not prematurely cut off.
   * Default `0.65`.
   */
  releaseRatio?: number;
  /**
   * Whether to adaptively track ambient room noise floor during silence frames
   * (preventing fan/HVAC hum from triggering continuous streaming). Default `true`.
   */
  adaptiveNoiseFloor?: boolean;
  /**
   * Multiplier over the estimated ambient noise floor used for speech onset
   * when `adaptiveNoiseFloor` is enabled. Default `2.6`.
   */
  noiseMultiplier?: number;
  /**
   * Upper clamp on the adaptive noise floor (`[0, 1]`) so loud transient bursts
   * cannot push the threshold out of reach of normal speech. Default `0.035`.
   */
  maxNoiseFloorRms?: number;
  /**
   * Minimum consecutive voiced duration (ms) before emitting `activityStart` and
   * forwarding audio (filters out isolated clicks/keystrokes). Default `60` ms.
   */
  minSpeechMs?: number;
  /**
   * Rolling pre-speech ring buffer duration (ms) flushed immediately upon speech
   * onset so opening consonants are never clipped. Default `240` ms.
   */
  preSpeechPaddingMs?: number;
  /**
   * Trailing silence duration (ms) kept open after speech drops below threshold
   * before emitting `activityEnd` / `audioStreamEnd` and pausing the stream.
   * Default `700` ms.
   */
  silenceHangoverMs?: number;
}

/** Cumulative silence-suppression telemetry for diagnostics and billing verification. */
export interface VoiceVadStats {
  /** Active silence suppression mode. */
  mode: VoiceSilenceSuppressionMode;
  /** Total PCM frames inspected. */
  framesProcessed: number;
  /** Frames forwarded to the remote voice endpoint (including pre-roll & hangover). */
  framesForwarded: number;
  /** Silent frames dropped locally without transmitting bytes. */
  framesSuppressed: number;
  /** Total PCM bytes forwarded over the wire. */
  bytesForwarded: number;
  /** Total silent PCM bytes suppressed locally. */
  bytesSuppressed: number;
  /** Number of distinct speech bursts (`activityStart` / resumed streams) emitted. */
  speechSegments: number;
  /** Current adaptive ambient noise-floor RMS estimate (`[0, 1]`). */
  noiseFloorRms: number;
  /** Whether speech is currently open/active. */
  isSpeechActive: boolean;
}

/** Output returned by {@link PcmVoiceActivityDetector.processPcm16} for a single PCM chunk. */
export interface VoiceVadProcessResult {
  /** True when the caller should send `realtimeInput.activityStart` BEFORE `chunksToSend`. */
  sendActivityStart: boolean;
  /** Ordered PCM chunks to transmit (may include buffered pre-roll chunks on speech onset). */
  chunksToSend: Buffer[];
  /** True when the caller should send `realtimeInput.activityEnd` AFTER `chunksToSend`. */
  sendActivityEnd: boolean;
  /** True when the caller should send `realtimeInput.audioStreamEnd` AFTER `chunksToSend`. */
  sendAudioStreamEnd: boolean;
  /** Whether a speech segment is active after processing this frame. */
  isSpeechActive: boolean;
  /** Normalized RMS energy (`[0, 1]`) of the input chunk. */
  rms: number;
}

/** Output returned by {@link PcmVoiceActivityDetector.flush}. */
export interface VoiceVadFlushResult {
  sendActivityEnd: boolean;
  sendAudioStreamEnd: boolean;
}

/**
 * Computes normalized root-mean-square (RMS) amplitude in `[0, 1]` for a mono
 * signed 16-bit little-endian PCM buffer.
 */
export function computePcm16Rms(pcm: Uint8Array | Buffer): number {
  const byteLen = pcm.byteLength - (pcm.byteLength % 2);
  const sampleCount = byteLen / 2;
  if (sampleCount <= 0) return 0;
  const view = new DataView(pcm.buffer, pcm.byteOffset, byteLen);
  let sumSq = 0;
  for (let i = 0; i < byteLen; i += 2) {
    const normalized = view.getInt16(i, true) / 32768;
    sumSq += normalized * normalized;
  }
  return Math.sqrt(sumSq / sampleCount);
}

/**
 * Computes normalized root-mean-square (RMS) amplitude in `[0, 1]` for a mono
 * WebAudio `Float32Array` buffer.
 */
export function computeFloat32Rms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / samples.length);
}

interface BufferedFrame {
  data: Buffer;
  durationMs: number;
}

/**
 * Stateful, zero-dependency PCM16 Voice Activity Detector with adaptive ambient
 * noise-floor tracking, pre-speech ring buffering, onset debouncing, and
 * trailing silence hangover.
 */
export class PcmVoiceActivityDetector {
  readonly mode: VoiceSilenceSuppressionMode;
  private readonly speechThresholdRms: number;
  private readonly releaseRatio: number;
  private readonly adaptiveNoiseFloor: boolean;
  private readonly noiseMultiplier: number;
  private readonly maxNoiseFloorRms: number;
  private readonly minSpeechMs: number;
  private readonly preSpeechPaddingMs: number;
  private readonly silenceHangoverMs: number;

  private noiseFloorRms: number;
  private speechActive = false;
  private consecutiveSpeechMs = 0;
  private trailingSilenceMs = 0;
  private preRoll: BufferedFrame[] = [];
  private preRollMs = 0;
  private pendingOnset: BufferedFrame[] = [];

  private framesProcessed = 0;
  private framesForwarded = 0;
  private framesSuppressed = 0;
  private bytesForwarded = 0;
  private bytesSuppressed = 0;
  private speechSegments = 0;

  constructor(options: VoiceSilenceSuppressionOptions = {}) {
    this.mode = options.mode ?? "client_vad";
    this.speechThresholdRms = Math.max(0.001, options.speechThresholdRms ?? 0.015);
    this.releaseRatio = Math.max(0.2, Math.min(0.95, options.releaseRatio ?? 0.65));
    this.adaptiveNoiseFloor = options.adaptiveNoiseFloor ?? true;
    this.noiseMultiplier = Math.max(1.2, options.noiseMultiplier ?? 2.6);
    this.maxNoiseFloorRms = Math.max(this.speechThresholdRms, options.maxNoiseFloorRms ?? 0.035);
    this.minSpeechMs = Math.max(0, options.minSpeechMs ?? 60);
    this.preSpeechPaddingMs = Math.max(0, options.preSpeechPaddingMs ?? 240);
    this.silenceHangoverMs = Math.max(0, options.silenceHangoverMs ?? 700);
    this.noiseFloorRms = Math.min(this.speechThresholdRms * 0.4, 0.006);
  }

  /** Whether a speech segment is currently open. */
  get isSpeechActive(): boolean {
    return this.speechActive;
  }

  /** Processes a single 16-bit mono PCM buffer and decides what frames/events to transmit. */
  processPcm16(pcm: Uint8Array | Buffer, sampleRate = 16_000): VoiceVadProcessResult {
    const buf = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm);
    const rms = computePcm16Rms(buf);
    this.framesProcessed++;

    if (this.mode === "off") {
      this.framesForwarded++;
      this.bytesForwarded += buf.length;
      return {
        sendActivityStart: false,
        chunksToSend: [buf],
        sendActivityEnd: false,
        sendAudioStreamEnd: false,
        isSpeechActive: true,
        rms,
      };
    }

    const safeRate = Math.max(8_000, sampleRate);
    const samples = Math.floor(buf.length / 2);
    const durationMs = samples > 0 ? (samples / safeRate) * 1000 : 0;

    const onsetThreshold = this.adaptiveNoiseFloor
      ? Math.max(this.speechThresholdRms, this.noiseFloorRms * this.noiseMultiplier)
      : this.speechThresholdRms;
    const releaseThreshold = onsetThreshold * this.releaseRatio;

    if (this.speechActive) {
      if (rms >= releaseThreshold) {
        this.trailingSilenceMs = 0;
        this.framesForwarded++;
        this.bytesForwarded += buf.length;
        return {
          sendActivityStart: false,
          chunksToSend: [buf],
          sendActivityEnd: false,
          sendAudioStreamEnd: false,
          isSpeechActive: true,
          rms,
        };
      }

      // Silence inside hangover window: keep forwarding briefly to preserve natural speech pauses
      this.trailingSilenceMs += durationMs;
      if (this.trailingSilenceMs < this.silenceHangoverMs) {
        this.framesForwarded++;
        this.bytesForwarded += buf.length;
        return {
          sendActivityStart: false,
          chunksToSend: [buf],
          sendActivityEnd: false,
          sendAudioStreamEnd: false,
          isSpeechActive: true,
          rms,
        };
      }

      // Hangover elapsed -> close speech segment and suppress subsequent silence!
      this.speechActive = false;
      this.consecutiveSpeechMs = 0;
      this.trailingSilenceMs = 0;
      this.framesSuppressed++;
      this.bytesSuppressed += buf.length;
      this.updateNoiseFloor(rms);
      this.pushPreRoll(buf, durationMs);
      return {
        sendActivityStart: false,
        chunksToSend: [],
        sendActivityEnd: this.mode === "client_vad",
        sendAudioStreamEnd: this.mode === "pause_stream",
        isSpeechActive: false,
        rms,
      };
    }

    // Currently idle (silent)
    if (rms >= onsetThreshold) {
      this.consecutiveSpeechMs += durationMs;
      this.pendingOnset.push({ data: buf, durationMs });

      if (this.consecutiveSpeechMs >= this.minSpeechMs) {
        // Confirmed speech onset! Emit activityStart + flush pre-roll + pending onset frames.
        this.speechActive = true;
        this.trailingSilenceMs = 0;
        this.speechSegments++;

        const chunksToSend: Buffer[] = [];
        for (const frame of this.preRoll) {
          chunksToSend.push(frame.data);
        }
        for (const frame of this.pendingOnset) {
          chunksToSend.push(frame.data);
        }
        this.preRoll = [];
        this.preRollMs = 0;
        this.pendingOnset = [];

        this.framesForwarded += chunksToSend.length;
        for (const c of chunksToSend) this.bytesForwarded += c.length;
        return {
          sendActivityStart: this.mode === "client_vad",
          chunksToSend,
          sendActivityEnd: false,
          sendAudioStreamEnd: false,
          isSpeechActive: true,
          rms,
        };
      }

      // Waiting for onset debounce confirmation (do not transmit yet)
      this.framesSuppressed++;
      this.bytesSuppressed += buf.length;
      return {
        sendActivityStart: false,
        chunksToSend: [],
        sendActivityEnd: false,
        sendAudioStreamEnd: false,
        isSpeechActive: false,
        rms,
      };
    }

    // Sub-threshold idle silence -> demote any transient click back into pre-roll and suppress!
    if (this.pendingOnset.length > 0) {
      for (const frame of this.pendingOnset) {
        this.pushPreRoll(frame.data, frame.durationMs);
      }
      this.pendingOnset = [];
      this.consecutiveSpeechMs = 0;
    }

    this.updateNoiseFloor(rms);
    this.pushPreRoll(buf, durationMs);
    this.framesSuppressed++;
    this.bytesSuppressed += buf.length;

    return {
      sendActivityStart: false,
      chunksToSend: [],
      sendActivityEnd: false,
      sendAudioStreamEnd: false,
      isSpeechActive: false,
      rms,
    };
  }

  /**
   * Immediately closes any active speech segment (e.g. when the user mutes their
   * microphone, half-duplex suppresses mic input while the model speaks, or the
   * session closes) and clears buffered pre-roll audio.
   */
  flush(): VoiceVadFlushResult {
    const wasActive = this.speechActive;
    this.speechActive = false;
    this.consecutiveSpeechMs = 0;
    this.trailingSilenceMs = 0;
    this.preRoll = [];
    this.preRollMs = 0;
    this.pendingOnset = [];
    if (!wasActive || this.mode === "off") {
      return { sendActivityEnd: false, sendAudioStreamEnd: false };
    }
    return {
      sendActivityEnd: this.mode === "client_vad",
      sendAudioStreamEnd: this.mode === "pause_stream",
    };
  }

  /** Resets detector state and telemetry counters. */
  reset(): void {
    this.flush();
    this.noiseFloorRms = Math.min(this.speechThresholdRms * 0.4, 0.006);
    this.framesProcessed = 0;
    this.framesForwarded = 0;
    this.framesSuppressed = 0;
    this.bytesForwarded = 0;
    this.bytesSuppressed = 0;
    this.speechSegments = 0;
  }

  /** Returns cumulative silence-suppression statistics. */
  getStats(): VoiceVadStats {
    return {
      mode: this.mode,
      framesProcessed: this.framesProcessed,
      framesForwarded: this.framesForwarded,
      framesSuppressed: this.framesSuppressed,
      bytesForwarded: this.bytesForwarded,
      bytesSuppressed: this.bytesSuppressed,
      speechSegments: this.speechSegments,
      noiseFloorRms: this.noiseFloorRms,
      isSpeechActive: this.speechActive,
    };
  }

  private updateNoiseFloor(rms: number): void {
    if (!this.adaptiveNoiseFloor) return;
    const clampedSample = Math.min(rms, this.maxNoiseFloorRms);
    this.noiseFloorRms = Math.max(
      0.001,
      Math.min(this.maxNoiseFloorRms, this.noiseFloorRms * 0.95 + clampedSample * 0.05),
    );
  }

  private pushPreRoll(data: Buffer, durationMs: number): void {
    if (this.preSpeechPaddingMs <= 0) return;
    this.preRoll.push({ data, durationMs });
    this.preRollMs += durationMs;
    while (this.preRollMs > this.preSpeechPaddingMs && this.preRoll.length > 1) {
      const dropped = this.preRoll.shift()!;
      this.preRollMs -= dropped.durationMs;
    }
  }
}
