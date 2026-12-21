/**
 * Bidirectional WebRTC Voice Gateway (`werift`) bridging browser WebRTC audio
 * tracks (SRTP Opus 48 kHz + G.711 PCMU fallback) and an `RTCDataChannel`
 * (`"voice-control"`) directly to an Antigravity `VoiceSession` -> Gemini Live.
 *
 * Security benefit: The Gemini API key stays strictly on the TypeScript server
 * and is NEVER exposed to the browser, while the browser gets full hardware
 * Acoustic Echo Cancellation (AEC3) via native WebRTC `<audio>` track playback.
 */

import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import {
  MediaStreamTrack,
  RTCDataChannel,
  RTCPeerConnection,
  RTCRtpCodecParameters,
  RTCSessionDescription,
  RtpHeader,
  RtpPacket,
  useOPUS,
} from "werift";
import {
  GEMINI_INPUT_SAMPLE_RATE,
  OPUS_FRAME_DURATION_MS,
  OPUS_FRAME_SAMPLES,
  OpusAudioTranscoder,
  PCMU_FRAME_SAMPLES,
  PCMU_SAMPLE_RATE,
  linearResamplePcm16,
  mulawDecodeToPcm16,
  parsePcmSampleRate,
  pcm16EncodeToMulaw,
} from "./audio-codec.js";
import { QuestionHookResult, QuestionResponse } from "../types.js";
import type { VoiceApprovalScope, VoiceSessionEvent } from "./types.js";
import type { VoiceSession } from "./voice-session.js";

/**
 * Discriminated union of JSON control messages sent by the browser over the
 * `"voice-control"` `RTCDataChannel` to manipulate the server-side {@link VoiceSession}.
 */
export type VoiceControlInboundMessage =
  /** Mutes or unmutes inbound microphone audio forwarded to Gemini Live. */
  | { type: "mute_mic"; muted: boolean }
  /** Mutes or unmutes outbound speaker audio from Gemini Live. */
  | { type: "mute_speaker"; muted: boolean }
  /** Toggles full-duplex barge-in vs. half-duplex echo protection. */
  | { type: "set_full_duplex"; enabled: boolean }
  /** Updates preferred playback volume (`0..100`). */
  | { type: "set_volume"; volume: number }
  /** Updates preferred playback speed multiplier (`0.5..3.0`). */
  | { type: "set_speed"; speed: number }
  /** Injects a typed text message into the active voice session. */
  | { type: "send_text"; text: string }
  /** Resolves a pending tool permission prompt from on-screen browser UI. */
  | {
      type: "resolve_approval";
      id: string;
      approved: boolean;
      scope?: VoiceApprovalScope;
    }
  /** Resolves a pending `ask_question` prompt from on-screen browser UI. */
  | {
      type: "resolve_question";
      id: string;
      selectedOptionIds?: string[] | null;
      freeformResponse?: string;
      skipped?: boolean;
    }
  /** Gracefully closes the WebRTC peer and underlying voice session. */
  | { type: "stop" };

/**
 * Trickle ICE candidate payload exchanged during WebRTC signaling.
 */
export interface WebRtcIceCandidateInit {
  /** SDP `a=candidate:...` attribute string. */
  candidate: string;
  /** Media stream identification tag (`mid`), if present. */
  sdpMid?: string | null;
  /** Zero-based index of the m-line in the SDP, if present. */
  sdpMLineIndex?: number | null;
}

/**
 * Signaling answer returned by {@link WebRtcVoicePeer.acceptOffer} for a
 * browser WebRTC SDP offer.
 */
export interface WebRtcOfferAnswerResult {
  /** Unique server-side peer session identifier. */
  sessionId: string;
  /** Local SDP answer string (typically including gathered local ICE candidates). */
  sdp: string;
  /** SDP description type (always `"answer"`). */
  type: "answer";
  /** Local ICE candidates gathered prior to returning the SDP answer. */
  iceCandidates: WebRtcIceCandidateInit[];
  /** Negotiated audio RTP codec (`"opus"` 48 kHz preferred, `"pcmu"` 8 kHz fallback). */
  codec: "opus" | "pcmu";
}

/**
 * Configuration options for constructing a {@link WebRtcVoicePeer}.
 */
export interface WebRtcVoicePeerOptions {
  /** Optional caller-chosen session identifier (defaults to a random `"webrtc_<uuid>"` ID). */
  sessionId?: string;
  /** Underlying {@link VoiceSession} bridged to the WebRTC audio tracks and DataChannel. */
  voiceSession: VoiceSession;
  /** Optional STUN/TURN ICE server configurations passed to `RTCPeerConnection`. */
  iceServers?: Array<{ urls: string | string[]; username?: string; credential?: string }>;
  /** Max time to wait for local ICE candidates before returning SDP answer (ms). Default `1200`. */
  iceGatheringTimeoutMs?: number;
  /** Whether to automatically call `voiceSession.start()` on {@link WebRtcVoicePeer.acceptOffer} (default `true`). */
  autoStartVoiceSession?: boolean;
}

/**
 * Server-side WebRTC peer (`werift`) bridging a browser's bidirectional SRTP
 * audio track (Opus 48 kHz or G.711 PCMU 8 kHz) and `"voice-control"`
 * `RTCDataChannel` to a server-hosted {@link VoiceSession}.
 *
 * Emits:
 * - `"iceCandidate"` ({@link WebRtcIceCandidateInit}): Local ICE candidate discovered.
 * - `"connectionState"` (`string`): `RTCPeerConnection` connection state transitions.
 * - `"closed"` (`string`): Emitted with `sessionId` once the peer and session have closed.
 *
 * @example
 * ```ts
 * import {
 *   VoiceSession,
 *   WebRtcVoiceGateway,
 *   WebRtcVoicePeer,
 * } from "@lukehutch/agy-ts-api/voice";
 *
 * const gateway = new WebRtcVoiceGateway();
 * const voiceSession = new VoiceSession({
 *   target: agent,
 *   liveOptions: { apiKey: process.env.GEMINI_API_KEY },
 * });
 * const peer = gateway.registerPeer(new WebRtcVoicePeer({ voiceSession }));
 *
 * const answer = await peer.acceptOffer(browserOfferSdp);
 * // Send `answer` back to the browser over HTTP/WebSocket signaling.
 * ```
 */
export class WebRtcVoicePeer extends EventEmitter {
  /** Unique identifier for this WebRTC peer session. */
  readonly sessionId: string;
  /** Underlying Antigravity {@link VoiceSession} controlled by this peer. */
  readonly voiceSession: VoiceSession;
  /** Underlying `werift` `RTCPeerConnection` instance. */
  readonly pc: RTCPeerConnection;

  private readonly outboundAudioTrack: MediaStreamTrack;
  private readonly opusTranscoder: OpusAudioTranscoder;
  private readonly iceGatheringTimeoutMs: number;
  private readonly autoStartVoiceSession: boolean;

  private controlChannel: RTCDataChannel | null = null;
  private negotiatedCodec: "opus" | "pcmu" = "opus";
  private negotiatedPayloadType = 111;
  private negotiatedSsrc = crypto.randomInt(100_000, 0x7fffffff);
  private rtpSeq = crypto.randomInt(0, 65535);
  private rtpTimestamp = crypto.randomInt(0, 0x7fffffff);
  private nextPacketMarker = true;

  private outboundPayloadQueue: Buffer[] = [];
  private pcmuEncodeAccumulator: Buffer = Buffer.alloc(0);
  private pacerTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  private readonly gatheredCandidates: WebRtcIceCandidateInit[] = [];
  private readonly pendingControlOutbox: string[] = [];
  private readonly subscribedInboundTracks = new WeakSet<MediaStreamTrack>();

  /**
   * Creates a new `WebRtcVoicePeer` with Opus (48 kHz) and G.711 PCMU (8 kHz)
   * audio codec negotiation and wires it to `options.voiceSession`.
   *
   * @param options - Peer session ID, bound {@link VoiceSession}, ICE servers, and startup flags.
   */
  constructor(options: WebRtcVoicePeerOptions) {
    super();
    this.sessionId = options.sessionId ?? `webrtc_${crypto.randomUUID().slice(0, 12)}`;
    this.voiceSession = options.voiceSession;
    this.iceGatheringTimeoutMs = options.iceGatheringTimeoutMs ?? 1200;
    this.autoStartVoiceSession = options.autoStartVoiceSession ?? true;
    this.opusTranscoder = new OpusAudioTranscoder();

    const opusCodec = useOPUS();
    const pcmuCodec = new RTCRtpCodecParameters({
      mimeType: "audio/PCMU",
      clockRate: PCMU_SAMPLE_RATE,
      channels: 1,
      payloadType: 0,
    });

    this.pc = new RTCPeerConnection({
      iceServers: options.iceServers ?? [],
      codecs: {
        audio: [opusCodec, pcmuCodec],
      },
    });

    this.outboundAudioTrack = new MediaStreamTrack({ kind: "audio" });
    this.wirePeerEvents();
    this.wireVoiceSessionEvents();
  }

  /**
   * Whether this WebRTC peer has been closed.
   *
   * @returns `true` if {@link close} has been invoked.
   */
  get isClosed(): boolean {
    return this.closed;
  }

  /**
   * Audio RTP codec negotiated from the local SDP answer (`"opus"` or `"pcmu"`).
   *
   * @returns The active negotiated codec identifier.
   */
  get codec(): "opus" | "pcmu" {
    return this.negotiatedCodec;
  }

  /** Subscribes to ICE candidate, connection state, DataChannel, and inbound audio track events. */
  private wirePeerEvents(): void {
    this.pc.onIceCandidate.subscribe((cand) => {
      if (!cand) return;
      const init: WebRtcIceCandidateInit = {
        candidate: cand.candidate,
        sdpMid: cand.sdpMid ?? null,
        sdpMLineIndex: cand.sdpMLineIndex ?? null,
      };
      this.gatheredCandidates.push(init);
      this.emit("iceCandidate", init);
    });

    this.pc.connectionStateChange.subscribe((state) => {
      this.emit("connectionState", state);
      if (state === "failed" || state === "closed") {
        void this.close();
      }
    });

    this.pc.onDataChannel.subscribe((channel) => {
      this.attachControlChannel(channel);
    });

    this.pc.onTrack.subscribe((track) => {
      if (track.kind !== "audio") return;
      this.subscribeInboundTrack(track);
    });
  }

  /** Attaches an RTP listener once per inbound audio `MediaStreamTrack` (deduplicated via WeakSet). */
  private subscribeInboundTrack(track: MediaStreamTrack): void {
    if (this.subscribedInboundTracks.has(track)) return;
    this.subscribedInboundTracks.add(track);
    track.onReceiveRtp.subscribe((rtp: RtpPacket) => {
      this.handleIncomingRtp(rtp);
    });
  }

  /**
   * Binds the browser's `"voice-control"` `RTCDataChannel`, flushing any queued
   * outbound events and sending an initial `"sync"` state snapshot on open.
   */
  private attachControlChannel(channel: RTCDataChannel): void {
    this.controlChannel = channel;

    const flushOutbox = () => {
      if (!this.controlChannel || this.controlChannel.readyState !== "open") return;
      while (this.pendingControlOutbox.length > 0) {
        const msg = this.pendingControlOutbox.shift()!;
        try {
          this.controlChannel.send(msg);
        } catch {
          break;
        }
      }
      try {
        this.controlChannel.send(
          JSON.stringify({
            type: "sync",
            sessionId: this.sessionId,
            codec: this.negotiatedCodec,
            state: this.voiceSession.state,
            micMuted: this.voiceSession.isMicMuted,
            speakerMuted: this.voiceSession.isSpeakerMuted,
            fullDuplex: this.voiceSession.voiceSettings.fullDuplex,
            pendingApprovals: this.voiceSession.getPendingApprovals(),
            pendingQuestions: this.voiceSession.getPendingQuestions(),
          }),
        );
      } catch {
        // ignore transient close
      }
    };

    channel.stateChanged.subscribe((state) => {
      if (state === "open") {
        flushOutbox();
      }
    });
    if (channel.readyState === "open") {
      flushOutbox();
    }

    channel.onMessage.subscribe((raw) => {
      const text = typeof raw === "string" ? raw : raw.toString("utf8");
      try {
        const msg = JSON.parse(text) as VoiceControlInboundMessage;
        this.handleControlMessage(msg);
      } catch {
        // Ignore malformed client messages
      }
    });
  }

  /** Sends a JSON event over the open DataChannel or buffers up to 100 messages until open. */
  private sendControlEvent(event: Record<string, unknown>): void {
    if (this.closed) return;
    const payload = JSON.stringify(event);
    if (this.controlChannel && this.controlChannel.readyState === "open") {
      try {
        this.controlChannel.send(payload);
        return;
      } catch {
        // Fall through to queue
      }
    }
    this.pendingControlOutbox.push(payload);
    if (this.pendingControlOutbox.length > 100) {
      this.pendingControlOutbox.shift();
    }
  }

  /** Applies an inbound browser DataChannel control message to the bound `VoiceSession`. */
  private handleControlMessage(msg: VoiceControlInboundMessage): void {
    switch (msg.type) {
      case "mute_mic":
        this.voiceSession.setMicMuted(Boolean(msg.muted));
        break;
      case "mute_speaker":
        this.voiceSession.setSpeakerMuted(Boolean(msg.muted));
        break;
      case "set_full_duplex":
        this.voiceSession.setFullDuplex(Boolean(msg.enabled));
        break;
      case "set_volume":
        this.voiceSession.setVolume(Number(msg.volume));
        break;
      case "set_speed":
        this.voiceSession.setPlaybackSpeed(Number(msg.speed));
        break;
      case "send_text":
        if (msg.text?.trim()) {
          this.voiceSession.sendTextMessage(msg.text.trim());
        }
        break;
      case "resolve_approval":
        this.voiceSession.resolveApprovalOnScreen(
          msg.id,
          Boolean(msg.approved),
          msg.scope ?? "once",
        );
        break;
      case "resolve_question":
        this.voiceSession.resolveQuestionOnScreen(
          msg.id,
          new QuestionHookResult({
            responses: [
              new QuestionResponse({
                selectedOptionIds: msg.selectedOptionIds ?? null,
                freeformResponse: msg.freeformResponse ?? "",
                skipped: Boolean(msg.skipped),
              }),
            ],
          }),
        );
        break;
      case "stop":
        void this.close();
        break;
    }
  }

  /** Forwards `VoiceSession` audio to the RTP pacer, flushes on barge-in, and relays control events. */
  private wireVoiceSessionEvents(): void {
    this.voiceSession.on("event", (event: VoiceSessionEvent) => {
      if (this.closed) return;

      if (event.type === "audioOut") {
        this.enqueueOutboundAudioPcm(event.data, event.mimeType);
        return;
      }

      if (event.type === "interrupted") {
        this.flushOutboundAudioQueue();
      }

      if (event.type === "error") {
        this.sendControlEvent({
          type: "error",
          message: event.error.message,
        });
        return;
      }

      this.sendControlEvent(event as unknown as Record<string, unknown>);
    });
  }

  /** Decodes an inbound Opus or PCMU RTP packet into 16 kHz mono PCM16 and pushes it to `VoiceSession`. */
  private handleIncomingRtp(rtp: RtpPacket): void {
    if (this.closed || !rtp.payload || rtp.payload.length === 0) return;
    try {
      const pt = rtp.header.payloadType;
      let pcm16k: Buffer;
      if (pt === 0 || this.negotiatedCodec === "pcmu") {
        const pcm8k = mulawDecodeToPcm16(rtp.payload);
        pcm16k = linearResamplePcm16(pcm8k, PCMU_SAMPLE_RATE, GEMINI_INPUT_SAMPLE_RATE);
      } else {
        pcm16k = this.opusTranscoder.decodeOpusTo16kPcm(rtp.payload);
      }
      if (pcm16k.length > 0) {
        this.voiceSession.pushAudioPcm(pcm16k);
      }
    } catch {
      // Ignore corrupt or DTX comfort-noise packets
    }
  }

  /** Transcodes Gemini Live output PCM into 20 ms Opus or PCMU frames and queues them for paced RTP transmission. */
  private enqueueOutboundAudioPcm(pcm: Buffer, mimeType: string): void {
    const sampleRate = parsePcmSampleRate(mimeType);
    if (this.negotiatedCodec === "pcmu") {
      const pcm8k = linearResamplePcm16(pcm, sampleRate, PCMU_SAMPLE_RATE);
      this.pcmuEncodeAccumulator = Buffer.concat([this.pcmuEncodeAccumulator, pcm8k]);
      const frameBytes = PCMU_FRAME_SAMPLES * 2;
      while (this.pcmuEncodeAccumulator.length >= frameBytes) {
        const chunk = this.pcmuEncodeAccumulator.subarray(0, frameBytes);
        this.pcmuEncodeAccumulator = this.pcmuEncodeAccumulator.subarray(frameBytes);
        this.outboundPayloadQueue.push(pcm16EncodeToMulaw(chunk));
      }
    } else {
      const frames = this.opusTranscoder.encodePcmToOpusFrames(pcm, sampleRate);
      for (const frame of frames) {
        this.outboundPayloadQueue.push(frame);
      }
    }
    this.ensurePacerRunning();
  }

  /** Immediately drops queued outbound RTP frames and resets encoder accumulators on barge-in. */
  private flushOutboundAudioQueue(): void {
    this.outboundPayloadQueue.length = 0;
    this.pcmuEncodeAccumulator = Buffer.alloc(0);
    this.opusTranscoder.resetEncodeBuffer();
    this.nextPacketMarker = true;
  }

  /** Starts the 20 ms interval timer that dequeues and writes paced RTP packets to the outbound audio track. */
  private ensurePacerRunning(): void {
    if (this.pacerTimer || this.closed) return;
    this.pacerTimer = setInterval(() => {
      if (this.closed) {
        this.stopPacer();
        return;
      }
      const payload = this.outboundPayloadQueue.shift();
      if (!payload) {
        this.nextPacketMarker = true;
        return;
      }

      const header = new RtpHeader({
        version: 2,
        marker: this.nextPacketMarker,
        payloadType: this.negotiatedPayloadType,
        sequenceNumber: this.rtpSeq,
        timestamp: this.rtpTimestamp,
        ssrc: this.negotiatedSsrc,
      });
      this.nextPacketMarker = false;
      this.rtpSeq = (this.rtpSeq + 1) & 0xffff;
      const tsStep =
        this.negotiatedCodec === "pcmu" ? PCMU_FRAME_SAMPLES : OPUS_FRAME_SAMPLES;
      this.rtpTimestamp = (this.rtpTimestamp + tsStep) >>> 0;

      try {
        this.outboundAudioTrack.writeRtp(new RtpPacket(header, payload));
      } catch {
        // Ignore transient write errors while DTLS completes
      }
    }, OPUS_FRAME_DURATION_MS);
  }

  /** Stops the outbound RTP packet pacer interval timer if running. */
  private stopPacer(): void {
    if (this.pacerTimer) {
      clearInterval(this.pacerTimer);
      this.pacerTimer = null;
    }
  }

  /**
   * Accepts a browser WebRTC SDP offer, configures a `sendrecv` audio
   * transceiver and inbound RTP listener, waits up to `iceGatheringTimeoutMs`
   * for local ICE candidates, detects the negotiated codec, optionally starts
   * the underlying {@link VoiceSession}, and returns the SDP answer.
   *
   * @param offerSdp - Remote SDP offer string generated by the browser's `RTCPeerConnection`.
   * @returns Promise resolving to a {@link WebRtcOfferAnswerResult} containing the local SDP answer,
   *   session ID, gathered ICE candidates, and negotiated codec.
   * @throws {Error} If SDP negotiation fails or `voiceSession.start()` rejects.
   */
  async acceptOffer(offerSdp: string): Promise<WebRtcOfferAnswerResult> {
    // Set remote offer first so transceivers created by the browser are matched
    await this.pc.setRemoteDescription(new RTCSessionDescription(offerSdp, "offer"));

    // Attach our outbound audio track to the first audio transceiver (or add one)
    const audioTransceiver = this.pc
      .getTransceivers()
      .find((t) => t.kind === "audio");

    let activeAudioTransceiver = audioTransceiver;
    if (activeAudioTransceiver) {
      activeAudioTransceiver.direction = "sendrecv";
      await activeAudioTransceiver.sender.replaceTrack(this.outboundAudioTrack);
      this.subscribeInboundTrack(activeAudioTransceiver.receiver.track);
    } else {
      activeAudioTransceiver = this.pc.addTransceiver(this.outboundAudioTrack, {
        direction: "sendrecv",
      });
      this.subscribeInboundTrack(activeAudioTransceiver.receiver.track);
    }

    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
    if (activeAudioTransceiver.sender.ssrc) {
      this.negotiatedSsrc = activeAudioTransceiver.sender.ssrc;
    }

    // Wait briefly for local host ICE candidates so single-POST signaling works cleanly
    if (this.pc.iceGatheringState !== "complete") {
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, this.iceGatheringTimeoutMs);
        this.pc.iceGatheringStateChange.subscribe((st) => {
          if (st === "complete") finish();
        });
      });
    }

    const localSdp = this.pc.localDescription?.sdp ?? answer.sdp;
    this.detectNegotiatedCodec(localSdp);

    if (this.autoStartVoiceSession && this.voiceSession.state === "disconnected") {
      await this.voiceSession.start();
    }

    return {
      sessionId: this.sessionId,
      sdp: localSdp,
      type: "answer",
      iceCandidates: [...this.gatheredCandidates],
      codec: this.negotiatedCodec,
    };
  }

  /** Parses `a=rtpmap` lines in the local SDP answer to identify the active codec and RTP payload type. */
  private detectNegotiatedCodec(sdp: string): void {
    const opusMatch = /a=rtpmap:(\d+)\s+opus\/48000/i.exec(sdp);
    if (opusMatch) {
      this.negotiatedCodec = "opus";
      this.negotiatedPayloadType = Number.parseInt(opusMatch[1]!, 10);
      return;
    }
    const pcmuMatch = /a=rtpmap:(\d+)\s+PCMU\/8000/i.exec(sdp);
    if (pcmuMatch) {
      this.negotiatedCodec = "pcmu";
      this.negotiatedPayloadType = Number.parseInt(pcmuMatch[1]!, 10);
    }
  }

  /**
   * Adds a trickled remote ICE candidate from the browser peer. Silently
   * ignored if the peer is already closed or `cand.candidate` is empty.
   *
   * @param cand - Remote ICE candidate init payload.
   * @returns Promise that resolves once the candidate has been applied.
   */
  async addIceCandidate(cand: WebRtcIceCandidateInit): Promise<void> {
    if (this.closed || !cand.candidate) return;
    await this.pc.addIceCandidate({
      candidate: cand.candidate,
      sdpMid: cand.sdpMid ?? undefined,
      sdpMLineIndex: cand.sdpMLineIndex ?? undefined,
    });
  }

  /**
   * Idempotently closes the WebRTC peer, stops the RTP pacer, disposes the Opus
   * transcoder, stops the outbound audio track and bound {@link VoiceSession},
   * closes the `RTCPeerConnection`, and emits `"closed"`.
   *
   * @returns Promise that resolves once all resources have been torn down.
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopPacer();
    this.outboundPayloadQueue.length = 0;
    this.opusTranscoder.dispose();
    try {
      this.outboundAudioTrack.stop();
    } catch {
      // ignore
    }
    try {
      await this.voiceSession.stop();
    } catch {
      // ignore
    }
    try {
      await this.pc.close();
    } catch {
      // ignore
    }
    this.emit("closed", this.sessionId);
  }
}

/**
 * In-memory registry managing active {@link WebRtcVoicePeer} sessions indexed
 * by `sessionId`, automatically pruning peers when they emit `"closed"`.
 */
export class WebRtcVoiceGateway {
  private readonly peers = new Map<string, WebRtcVoicePeer>();

  /**
   * Identifiers of all currently registered active WebRTC voice sessions.
   *
   * @returns Snapshot array of active `sessionId` strings.
   */
  get activeSessionIds(): string[] {
    return [...this.peers.keys()];
  }

  /**
   * Looks up an active {@link WebRtcVoicePeer} by its session identifier.
   *
   * @param sessionId - Session identifier assigned to the peer.
   * @returns The matching peer, or `undefined` if not found or already closed.
   */
  getPeer(sessionId: string): WebRtcVoicePeer | undefined {
    return this.peers.get(sessionId);
  }

  /**
   * Registers a {@link WebRtcVoicePeer} under its `sessionId` and subscribes to
   * its `"closed"` event to automatically remove it upon teardown.
   *
   * @param peer - Peer instance to track.
   * @returns The same registered `peer` instance for convenient chaining.
   */
  registerPeer(peer: WebRtcVoicePeer): WebRtcVoicePeer {
    this.peers.set(peer.sessionId, peer);
    peer.once("closed", () => {
      this.peers.delete(peer.sessionId);
    });
    return peer;
  }

  /**
   * Deregisters and closes a single peer session by ID.
   *
   * @param sessionId - Identifier of the peer session to close.
   * @returns Promise resolving to `true` if a matching peer existed and was closed, `false` otherwise.
   */
  async closePeer(sessionId: string): Promise<boolean> {
    const peer = this.peers.get(sessionId);
    if (!peer) return false;
    this.peers.delete(sessionId);
    await peer.close();
    return true;
  }

  /**
   * Closes and deregisters all active WebRTC voice peers concurrently.
   *
   * @returns Promise that resolves once every peer's `close()` attempt has settled.
   */
  async closeAll(): Promise<void> {
    const list = [...this.peers.values()];
    this.peers.clear();
    await Promise.allSettled(list.map((p) => p.close()));
  }
}
