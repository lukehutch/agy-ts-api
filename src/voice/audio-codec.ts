/**
 * Zero-native-dependency audio resampling & codec transcoding for WebRTC <-> Gemini Live:
 *  - Linear PCM16 resampler (48 kHz <-> 16 kHz / 24 kHz, 8 kHz <-> 16 kHz / 24 kHz)
 *  - ITU-T G.711 µ-law (PCMU) encoder/decoder fallback
 *  - Opus 48 kHz encoder/decoder via `opusscript` (Emscripten libopus 1.4)
 */

import OpusScript from "opusscript";

/** Standard Opus RTP clock and internal codec sample rate in Hz (48 kHz). */
export const OPUS_SAMPLE_RATE = 48_000;
/** Channel count used for Opus voice streams (mono). */
export const OPUS_CHANNELS = 1;
/** Duration of a single Opus RTP audio frame in milliseconds. */
export const OPUS_FRAME_DURATION_MS = 20;
/** Number of mono PCM samples per 20 ms Opus frame at 48 kHz (`960`). */
export const OPUS_FRAME_SAMPLES = (OPUS_SAMPLE_RATE * OPUS_FRAME_DURATION_MS) / 1000; // 960
/** Byte length of one 16-bit signed mono 20 ms Opus PCM frame (`1920` bytes). */
export const OPUS_FRAME_BYTES = OPUS_FRAME_SAMPLES * 2; // 1920 bytes (int16 mono)

/** PCM sample rate in Hz expected by Gemini Live `realtimeInput` (`16000`). */
export const GEMINI_INPUT_SAMPLE_RATE = 16_000;
/** Default PCM sample rate in Hz emitted by Gemini Live audio output (`24000`). */
export const GEMINI_OUTPUT_SAMPLE_RATE = 24_000;
/** ITU-T G.711 µ-law (PCMU) telephony sample rate in Hz (`8000`). */
export const PCMU_SAMPLE_RATE = 8_000;
/** Number of samples per 20 ms PCMU RTP frame at 8 kHz (`160`). */
export const PCMU_FRAME_SAMPLES = 160; // 20ms @ 8kHz

/**
 * Resamples mono 16-bit signed little-endian PCM between sample rates using
 * linear interpolation (clean, deterministic, low-latency for speech).
 *
 * Interpolated samples are rounded and clamped to the signed 16-bit range
 * `[-32768, 32767]`. When `fromRate === toRate`, returns a copied buffer of the
 * complete 16-bit samples without resampling.
 *
 * @param input - Input mono signed 16-bit little-endian PCM byte buffer.
 * @param fromRate - Source sample rate in Hz.
 * @param toRate - Destination sample rate in Hz.
 * @returns Newly allocated `Buffer` containing resampled mono PCM16 bytes (empty if input has fewer than 2 bytes).
 */
export function linearResamplePcm16(
  input: Uint8Array | Buffer,
  fromRate: number,
  toRate: number,
): Buffer {
  const srcBuf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const srcSamples = Math.floor(srcBuf.length / 2);
  if (srcSamples === 0) return Buffer.alloc(0);
  if (fromRate === toRate) return Buffer.from(srcBuf.subarray(0, srcSamples * 2));

  const ratio = fromRate / toRate;
  const dstSamples = Math.max(1, Math.round(srcSamples / ratio));
  const out = Buffer.allocUnsafe(dstSamples * 2);

  for (let i = 0; i < dstSamples; i++) {
    const srcPos = i * ratio;
    const idx0 = Math.min(srcSamples - 1, Math.floor(srcPos));
    const idx1 = Math.min(srcSamples - 1, idx0 + 1);
    const frac = srcPos - idx0;
    const s0 = srcBuf.readInt16LE(idx0 * 2);
    const s1 = srcBuf.readInt16LE(idx1 * 2);
    const val = Math.round(s0 + (s1 - s0) * frac);
    const clamped = val > 32767 ? 32767 : val < -32768 ? -32768 : val;
    out.writeInt16LE(clamped, i * 2);
  }
  return out;
}

/**
 * Downmixes interleaved stereo 16-bit signed little-endian PCM to mono 16-bit
 * PCM by averaging each left/right sample pair.
 *
 * @param stereo - Interleaved stereo PCM16 bytes (`[L0, R0, L1, R1, ...]`).
 * @returns Newly allocated mono PCM16 `Buffer` (half the byte length of complete stereo frames).
 */
export function stereoToMonoPcm16(stereo: Uint8Array | Buffer): Buffer {
  const src = Buffer.isBuffer(stereo) ? stereo : Buffer.from(stereo);
  const frames = Math.floor(src.length / 4);
  const out = Buffer.allocUnsafe(frames * 2);
  for (let i = 0; i < frames; i++) {
    const l = src.readInt16LE(i * 4);
    const r = src.readInt16LE(i * 4 + 2);
    out.writeInt16LE((l + r) >> 1, i * 2);
  }
  return out;
}

// =============================================================================
// ITU-T G.711 µ-law (PCMU) Codec (Fallback when peer negotiates PCMU)
// =============================================================================

/** Linear quantization bias added before ITU-T G.711 µ-law segment compression. */
const MULAW_BIAS = 0x84;
/** Maximum positive 16-bit magnitude clamped prior to µ-law encoding. */
const MULAW_MAX = 0x7fff;

/**
 * Decodes a single ITU-T G.711 µ-law (PCMU) byte into a signed 16-bit linear
 * PCM sample.
 *
 * @param uVal - 8-bit µ-law encoded codeword (`0..255`).
 * @returns Decoded signed 16-bit linear PCM sample.
 */
export function mulawByteToPcm16(uVal: number): number {
  const u = (~uVal) & 0xff;
  const sign = u & 0x80;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  let sample = ((mantissa << 3) + MULAW_BIAS) << exponent;
  sample -= MULAW_BIAS;
  return sign !== 0 ? -sample : sample;
}

/**
 * Encodes a single signed 16-bit linear PCM sample into an ITU-T G.711 µ-law
 * (PCMU) byte.
 *
 * @param sample - Signed 16-bit linear PCM sample (`-32768..32767`).
 * @returns 8-bit µ-law encoded codeword (`0..255`).
 */
export function pcm16ToMulawByte(sample: number): number {
  let sign = 0;
  let s = sample;
  if (s < 0) {
    sign = 0x80;
    s = -s;
  }
  if (s > MULAW_MAX) s = MULAW_MAX;
  s += MULAW_BIAS;

  let exponent = 7;
  for (let expMask = 0x4000; (s & expMask) === 0 && exponent > 0; exponent--, expMask >>= 1) {
    // find highest set bit
  }
  const mantissa = (s >> (exponent + 3)) & 0x0f;
  return (~(sign | (exponent << 4) | mantissa)) & 0xff;
}

/**
 * Decodes a buffer of ITU-T G.711 µ-law (PCMU) bytes into mono 16-bit signed
 * little-endian PCM.
 *
 * @param mulaw - Raw 8-bit µ-law encoded bytes.
 * @returns Decoded PCM16 `Buffer` (2 bytes per input byte).
 */
export function mulawDecodeToPcm16(mulaw: Uint8Array | Buffer): Buffer {
  const out = Buffer.allocUnsafe(mulaw.length * 2);
  for (let i = 0; i < mulaw.length; i++) {
    out.writeInt16LE(mulawByteToPcm16(mulaw[i]!), i * 2);
  }
  return out;
}

/**
 * Encodes a mono 16-bit signed little-endian PCM buffer into ITU-T G.711 µ-law
 * (PCMU) bytes.
 *
 * @param pcm - Mono PCM16 byte buffer.
 * @returns Encoded 8-bit µ-law `Buffer` (1 byte per complete 16-bit input sample).
 */
export function pcm16EncodeToMulaw(pcm: Uint8Array | Buffer): Buffer {
  const buf = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm);
  const samples = Math.floor(buf.length / 2);
  const out = Buffer.allocUnsafe(samples);
  for (let i = 0; i < samples; i++) {
    out[i] = pcm16ToMulawByte(buf.readInt16LE(i * 2));
  }
  return out;
}

// =============================================================================
// Opus Audio Transcoder (48 kHz Opus <-> 16 kHz / 24 kHz Gemini Live PCM)
// =============================================================================

/** Sample rates supported by `libopus` / `opusscript` in Hz. */
export type OpusSampleRate = 8000 | 12000 | 16000 | 24000 | 48000;

/**
 * Stateful Opus <-> PCM transcoder backed by Emscripten `opusscript` (`VOIP`
 * application profile) for bridging 48 kHz WebRTC Opus RTP packets with
 * Gemini Live 16 kHz input / 24 kHz output PCM streams.
 *
 * Call {@link dispose} when finished to release the underlying WebAssembly
 * encoder/decoder memory.
 */
export class OpusAudioTranscoder {
  private readonly opus: OpusScript;
  private encodeAccumulator: Buffer = Buffer.alloc(0);
  private disposed = false;

  /**
   * Creates a new Opus transcoder instance configured for low-latency VOIP speech.
   *
   * @param sampleRate - Internal Opus codec sample rate in Hz (default `48000`).
   * @param channels - Channel count (default `1`, mono).
   */
  constructor(sampleRate: OpusSampleRate = OPUS_SAMPLE_RATE, channels = OPUS_CHANNELS) {
    this.opus = new OpusScript(sampleRate, channels, OpusScript.Application.VOIP);
  }

  /**
   * Decodes an incoming Opus RTP payload (48 kHz mono) and resamples it to
   * 16 kHz mono 16-bit PCM for Gemini Live `realtimeInput`.
   *
   * @param opusPayload - Encoded Opus packet payload extracted from an RTP packet.
   * @returns Resampled 16 kHz mono PCM16 `Buffer`, or an empty `Buffer` if disposed or empty.
   */
  decodeOpusTo16kPcm(opusPayload: Buffer): Buffer {
    if (this.disposed || opusPayload.length === 0) return Buffer.alloc(0);
    const decoded48k = this.opus.decode(opusPayload);
    return linearResamplePcm16(decoded48k, OPUS_SAMPLE_RATE, GEMINI_INPUT_SAMPLE_RATE);
  }

  /**
   * Resamples Gemini Live output PCM (typically 24 kHz mono) to 48 kHz mono,
   * buffers across calls, and returns zero or more complete 20 ms (960-sample)
   * Opus payloads ready for RTP transmission.
   *
   * Any trailing partial frame (< 1920 bytes at 48 kHz) remains buffered until
   * subsequent audio arrives or {@link flushEncodeTail} is called.
   *
   * @param pcm - Mono 16-bit signed little-endian PCM bytes from Gemini Live.
   * @param inputSampleRate - Sample rate of `pcm` in Hz (default `24000`).
   * @returns Array of encoded 20 ms Opus packet payloads (empty if disposed or not enough samples yet).
   */
  encodePcmToOpusFrames(pcm: Buffer, inputSampleRate = GEMINI_OUTPUT_SAMPLE_RATE): Buffer[] {
    if (this.disposed || pcm.length === 0) return [];
    const pcm48k = linearResamplePcm16(pcm, inputSampleRate, OPUS_SAMPLE_RATE);
    this.encodeAccumulator = Buffer.concat([this.encodeAccumulator, pcm48k]);

    const frames: Buffer[] = [];
    while (this.encodeAccumulator.length >= OPUS_FRAME_BYTES) {
      const framePcm = this.encodeAccumulator.subarray(0, OPUS_FRAME_BYTES);
      this.encodeAccumulator = this.encodeAccumulator.subarray(OPUS_FRAME_BYTES);
      const encoded = this.opus.encode(framePcm, OPUS_FRAME_SAMPLES);
      frames.push(Buffer.from(encoded));
    }
    return frames;
  }

  /**
   * Flushes any trailing partial frame padded with silence into one final
   * 20 ms Opus packet and clears the internal accumulator.
   *
   * @returns Final Opus packet `Buffer`, or `null` if disposed or no partial audio is buffered.
   */
  flushEncodeTail(): Buffer | null {
    if (this.disposed || this.encodeAccumulator.length === 0) return null;
    const padded = Buffer.alloc(OPUS_FRAME_BYTES);
    this.encodeAccumulator.copy(padded, 0, 0, Math.min(this.encodeAccumulator.length, OPUS_FRAME_BYTES));
    this.encodeAccumulator = Buffer.alloc(0);
    return Buffer.from(this.opus.encode(padded, OPUS_FRAME_SAMPLES));
  }

  /**
   * Discards any buffered partial outbound PCM immediately (typically called
   * on user barge-in interruption so stale speech is not emitted).
   */
  resetEncodeBuffer(): void {
    this.encodeAccumulator = Buffer.alloc(0);
  }

  /**
   * Idempotently frees the underlying `opusscript` WebAssembly codec instance
   * and discards any buffered audio. Subsequent encode/decode calls become no-ops.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.encodeAccumulator = Buffer.alloc(0);
    try {
      this.opus.delete();
    } catch {
      // ignore
    }
  }
}

/**
 * Parses the numeric `rate=<Hz>` parameter from an audio MIME type such as
 * `"audio/pcm;rate=24000"`.
 *
 * @param mimeType - MIME type string potentially containing a `rate=` parameter.
 * @param fallback - Sample rate in Hz returned if absent or outside `[8000, 96000]` (default `24000`).
 * @returns Validated sample rate in Hz.
 */
export function parsePcmSampleRate(mimeType: string, fallback = GEMINI_OUTPUT_SAMPLE_RATE): number {
  const m = /rate=(\d+)/i.exec(mimeType);
  if (!m) return fallback;
  const parsed = Number.parseInt(m[1]!, 10);
  return Number.isFinite(parsed) && parsed >= 8000 && parsed <= 96000 ? parsed : fallback;
}
