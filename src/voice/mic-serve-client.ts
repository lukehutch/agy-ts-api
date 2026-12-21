/**
 * Client for the documented `agy mic-serve` loopback PCM audio server.
 *
 * Per `antigravity.google/docs/cli/commands/voice`:
 * - Default bind address: `127.0.0.1:4713` (configurable via `ANTIGRAVITY_MIC`)
 * - Streams raw uncompressed 16 kHz, 16-bit signed little-endian mono PCM
 *   (~32 kB/s = 16000 samples/sec * 2 bytes/sample) over TCP loopback.
 * - In live mode, also accepts playback audio written back to the socket.
 */

import { EventEmitter } from "node:events";
import net from "node:net";

/** Audio sample rate in Hz streamed by `agy mic-serve` (`16000`). */
export const MIC_SERVE_SAMPLE_RATE = 16_000;
/** Channel count streamed by `agy mic-serve` (`1`, mono). */
export const MIC_SERVE_CHANNELS = 1;
/** Byte size of each signed 16-bit PCM sample (`2`). */
export const MIC_SERVE_BYTES_PER_SAMPLE = 2;
/** Uncompressed PCM byte rate in bytes per second (`32000` B/s). */
export const MIC_SERVE_BYTES_PER_SECOND =
  MIC_SERVE_SAMPLE_RATE * MIC_SERVE_CHANNELS * MIC_SERVE_BYTES_PER_SAMPLE; // 32,000 B/s
/** MIME type string for `agy mic-serve` PCM frames sent to Gemini Live. */
export const MIC_SERVE_MIME_TYPE = "audio/pcm;rate=16000";

/** Parsed TCP host and port for an `agy mic-serve` loopback endpoint. */
export interface AgyMicServeAddress {
  /** Hostname or IP literal (with any surrounding IPv6 brackets stripped). */
  host: string;
  /** TCP port number in `[1, 65535]`. */
  port: number;
}

/**
 * Parses a `host:port` (or `[ipv6]:port`) address string for `agy mic-serve`.
 *
 * @param addr - Address string to parse. Defaults to `process.env.ANTIGRAVITY_MIC` or `"127.0.0.1:4713"`.
 * @returns Parsed {@link AgyMicServeAddress} containing `host` and numeric `port`.
 * @throws {Error} If `addr` does not contain a valid `host:port` pair or the port is outside `1..65535`.
 */
export function parseMicServeAddress(
  addr: string = process.env.ANTIGRAVITY_MIC || "127.0.0.1:4713",
): AgyMicServeAddress {
  const trimmed = addr.trim();
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon <= 0) {
    throw new Error(`Invalid ANTIGRAVITY_MIC address '${addr}'. Expected 'host:port'.`);
  }
  const host = trimmed.slice(0, lastColon).replace(/^\[|\]$/g, "");
  const port = Number.parseInt(trimmed.slice(lastColon + 1), 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid port in ANTIGRAVITY_MIC address '${addr}'.`);
  }
  return { host, port };
}

/**
 * Wraps raw signed 16-bit little-endian PCM bytes in a standard 44-byte RIFF
 * WAV header so spoken audio clips can be attached directly to SDK `Audio`
 * `Content` parts.
 *
 * @param pcmData - Raw 16-bit signed little-endian PCM sample bytes.
 * @param sampleRate - Sample rate in Hz (default `16000`).
 * @param channels - Channel count (default `1`, mono).
 * @returns Newly allocated `Buffer` containing the complete RIFF WAV file bytes.
 */
export function pcm16ToWav(
  pcmData: Uint8Array | Buffer,
  sampleRate = MIC_SERVE_SAMPLE_RATE,
  channels = MIC_SERVE_CHANNELS,
): Buffer {
  const pcmBuf = Buffer.isBuffer(pcmData) ? pcmData : Buffer.from(pcmData);
  const byteRate = sampleRate * channels * 2;
  const blockAlign = channels * 2;
  const header = Buffer.alloc(44);

  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcmBuf.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34); // bits per sample
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcmBuf.length, 40);

  return Buffer.concat([header, pcmBuf]);
}

/**
 * Configuration options for {@link AgyMicServeClient}.
 */
export interface AgyMicServeClientOptions {
  /** Address in `host:port` format. Defaults to `ANTIGRAVITY_MIC` or `127.0.0.1:4713`. */
  address?: string;
  /** Chunk duration in ms before emitting `"audio"`. Default 100 ms (3,200 bytes). */
  chunkDurationMs?: number;
}

/**
 * Bidirectional TCP client for an `agy mic-serve` PCM audio relay.
 *
 * Accumulates incoming 16 kHz mono PCM16 bytes into fixed-size chunks and emits:
 * - `"audio"` (`Buffer`): Fixed-size (or trailing on close) PCM16 microphone chunk.
 * - `"error"` (`Error`): Socket transport error after connection establishment.
 * - `"close"` (): Emitted after the TCP socket closes and any buffered tail is flushed.
 */
export class AgyMicServeClient extends EventEmitter {
  /** Target TCP host for the `agy mic-serve` endpoint. */
  readonly host: string;
  /** Target TCP port for the `agy mic-serve` endpoint. */
  readonly port: number;
  /** Even-aligned byte size of each emitted `"audio"` PCM chunk. */
  readonly chunkSizeBytes: number;
  private socket: net.Socket | null = null;
  private accumulator: Buffer = Buffer.alloc(0);

  /**
   * Creates a new `agy mic-serve` TCP client.
   *
   * @param options - Optional server address and audio chunking duration.
   * @throws {Error} If `options.address` (or `ANTIGRAVITY_MIC`) is malformed.
   */
  constructor(options: AgyMicServeClientOptions = {}) {
    super();
    const parsed = parseMicServeAddress(options.address);
    this.host = parsed.host;
    this.port = parsed.port;
    const ms = options.chunkDurationMs ?? 100;
    this.chunkSizeBytes = Math.max(
      MIC_SERVE_BYTES_PER_SAMPLE,
      Math.floor((MIC_SERVE_BYTES_PER_SECOND * ms) / 1000) & ~1,
    );
  }

  /**
   * Whether the underlying TCP socket is currently open and not destroyed.
   *
   * @returns `true` if connected to `agy mic-serve`.
   */
  get isConnected(): boolean {
    return this.socket !== null && !this.socket.destroyed;
  }

  /**
   * Connects to the `agy mic-serve` TCP server and begins streaming chunked
   * `"audio"` events. Calling `connect()` while already connected is a no-op.
   *
   * @returns Promise that resolves once the TCP connection is established.
   * @throws {Error} If the initial TCP connection attempt fails.
   */
  async connect(): Promise<void> {
    if (this.socket) return;
    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port });
      const onErr = (err: Error) => {
        sock.destroy();
        reject(err);
      };
      sock.once("error", onErr);
      sock.once("connect", () => {
        sock.off("error", onErr);
        this.socket = sock;

        sock.on("data", (chunk: Buffer) => {
          this.accumulator = Buffer.concat([this.accumulator, chunk]);
          while (this.accumulator.length >= this.chunkSizeBytes) {
            const frame = this.accumulator.subarray(0, this.chunkSizeBytes);
            this.accumulator = this.accumulator.subarray(this.chunkSizeBytes);
            this.emit("audio", Buffer.from(frame));
          }
        });

        sock.on("error", (err) => this.emit("error", err));
        sock.on("close", () => {
          if (this.accumulator.length > 0) {
            this.emit("audio", Buffer.from(this.accumulator));
            this.accumulator = Buffer.alloc(0);
          }
          this.socket = null;
          this.emit("close");
        });
        resolve();
      });
    });
  }

  /**
   * Sends PCM playback audio back to the remote `mic-serve` peer if connected.
   * Silently ignored when disconnected.
   *
   * @param pcm - Raw PCM playback audio bytes to write to the socket.
   */
  writePlaybackPcm(pcm: Uint8Array | Buffer): void {
    if (!this.socket || this.socket.destroyed) return;
    this.socket.write(Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm));
  }

  /**
   * Immediately destroys the TCP socket and clears any buffered incoming audio.
   */
  close(): void {
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
    this.accumulator = Buffer.alloc(0);
  }
}
