import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import {
  MediaStreamTrack,
  RTCPeerConnection,
  RTCSessionDescription,
  RtpHeader,
  RtpPacket,
  useOPUS,
} from "werift";
import {
  Connection,
  Content,
  Conversation,
  Step,
  StepSource,
  StepStatus,
  StepTarget,
  StepType,
  voice,
} from "../index.js";

class StubConnection extends Connection {
  async send(_prompt: Content | null): Promise<void> {}
  async *receiveSteps(): AsyncIterableIterator<Step> {
    yield new Step({
      id: "s1",
      stepIndex: 1,
      trajectoryId: "t1",
      type: StepType.TEXT_RESPONSE,
      source: StepSource.MODEL,
      target: StepTarget.USER,
      status: StepStatus.DONE,
      content: "Done.",
      contentDelta: "Done.",
      isCompleteResponse: true,
    });
  }
  async sendTriggerNotification(): Promise<void> {}
}

function makeSinePcm16(sampleRate: number, freqHz: number, durationMs: number, amp = 10_000): Buffer {
  const numSamples = Math.round((sampleRate * durationMs) / 1000);
  const buf = Buffer.allocUnsafe(numSamples * 2);
  for (let i = 0; i < numSamples; i++) {
    const val = Math.round(amp * Math.sin((2 * Math.PI * freqHz * i) / sampleRate));
    buf.writeInt16LE(val, i * 2);
  }
  return buf;
}

function rmsPcm16(pcm: Buffer): number {
  const n = Math.floor(pcm.length / 2);
  if (n === 0) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const s = pcm.readInt16LE(i * 2);
    sum += s * s;
  }
  return Math.sqrt(sum / n);
}

describe("WebRTC audio codecs & resampling", () => {
  it("resamples 48kHz -> 16kHz and 24kHz -> 48kHz cleanly and parses PCM sample rates", () => {
    const sine48 = makeSinePcm16(48_000, 440, 20);
    const down16 = voice.linearResamplePcm16(sine48, 48_000, 16_000);
    expect(down16.length).toBe(320 * 2); // 20ms @ 16kHz = 320 samples
    expect(rmsPcm16(down16)).toBeGreaterThan(5000);

    const sine24 = makeSinePcm16(24_000, 440, 20);
    const up48 = voice.linearResamplePcm16(sine24, 24_000, 48_000);
    expect(up48.length).toBe(960 * 2); // 20ms @ 48kHz = 960 samples
    expect(rmsPcm16(up48)).toBeGreaterThan(5000);

    expect(voice.parsePcmSampleRate("audio/pcm;rate=24000")).toBe(24_000);
    expect(voice.parsePcmSampleRate("audio/pcm;rate=16000")).toBe(16_000);
    expect(voice.parsePcmSampleRate("audio/pcm", 24_000)).toBe(24_000);
  });

  it("round-trips G.711 µ-law (PCMU) and Opus 48kHz <-> Gemini PCM16", () => {
    const sine8k = makeSinePcm16(8_000, 440, 20);
    const ulaw = voice.pcm16EncodeToMulaw(sine8k);
    expect(ulaw.length).toBe(160);
    const decoded8k = voice.mulawDecodeToPcm16(ulaw);
    expect(decoded8k.length).toBe(320);
    expect(rmsPcm16(decoded8k)).toBeGreaterThan(5000);

    const transcoder = new voice.OpusAudioTranscoder();
    try {
      // 60ms @ 24kHz -> 3 x 20ms Opus frames
      const sine24k = makeSinePcm16(24_000, 500, 60);
      const opusFrames = transcoder.encodePcmToOpusFrames(sine24k, 24_000);
      expect(opusFrames.length).toBe(3);

      const decodedChunks = opusFrames.map((f) => transcoder.decodeOpusTo16kPcm(f));
      const all16k = Buffer.concat(decodedChunks);
      expect(all16k.length).toBe(3 * 320 * 2);
      expect(rmsPcm16(all16k)).toBeGreaterThan(2500);

      // Partial frame + flush tail
      const partial = makeSinePcm16(24_000, 500, 10);
      expect(transcoder.encodePcmToOpusFrames(partial, 24_000).length).toBe(0);
      const flushed = transcoder.flushEncodeTail();
      expect(flushed).not.toBeNull();
      expect(flushed!.length).toBeGreaterThan(0);

      // Reset clears buffered partial audio
      transcoder.encodePcmToOpusFrames(partial, 24_000);
      transcoder.resetEncodeBuffer();
      expect(transcoder.flushEncodeTail()).toBeNull();
    } finally {
      transcoder.dispose();
    }
  });
});

describe("mintGeminiLiveEphemeralToken", () => {
  it("mints a constrained ephemeral token with locked setup without leaking the master key", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};

    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(JSON.stringify({ name: "auth_tokens/ephemeral-test-token-123" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const res = await voice.mintGeminiLiveEphemeralToken({
      apiKey: "SUPER_SECRET_SERVER_KEY",
      model: "gemini-2.5-flash-native-audio-preview-12-2025",
      voiceName: "Aoede",
      systemInstruction: "Be a concise voice assistant.",
      functionDeclarations: voice.VOICE_BRIDGE_FUNCTION_DECLARATIONS,
      realtimeInputConfig: {
        automaticActivityDetection: { disabled: true },
        turnCoverage: "TURN_INCLUDES_ONLY_ACTIVITY",
      },
      fetchFn: mockFetch,
    });

    expect(capturedUrl).toContain("v1alpha/auth_tokens?key=SUPER_SECRET_SERVER_KEY");
    expect(capturedBody.uses).toBe(1);
    const setup = capturedBody.bidiGenerateContentSetup as Record<string, unknown>;
    expect(setup.model).toBe("models/gemini-2.5-flash-native-audio-preview-12-2025");
    expect(setup.realtimeInputConfig).toEqual({
      automaticActivityDetection: { disabled: true },
      turnCoverage: "TURN_INCLUDES_ONLY_ACTIVITY",
    });
    expect(res.token).toBe("auth_tokens/ephemeral-test-token-123");
    expect(res.wsUrl).toContain("BidiGenerateContentConstrained?access_token=auth_tokens%2Fephemeral-test-token-123");
    expect(res.wsUrl).not.toContain("SUPER_SECRET_SERVER_KEY");
  });

  it("throws a clear error when auth_tokens returns non-2xx", async () => {
    const mockFetch: typeof fetch = async () =>
      new Response("API key not valid", { status: 403 });

    await expect(
      voice.mintGeminiLiveEphemeralToken({
        apiKey: "BAD_KEY",
        fetchFn: mockFetch,
      }),
    ).rejects.toThrow(/HTTP 403/);
  });
});

describe("WebRtcVoicePeer & WebRtcVoiceGateway end-to-end loopback", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => {});
    }
  });

  it("negotiates Opus WebRTC audio + voice-control DataChannel bidirectionally with Gemini Live", async () => {
    const liveMessages: Array<Record<string, unknown>> = [];
    let liveWsRef: import("ws").WebSocket | null = null;

    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const wsPort = (wss.address() as import("node:net").AddressInfo).port;
    cleanups.push(() => new Promise<void>((r) => wss.close(() => r())));

    wss.on("connection", (ws) => {
      liveWsRef = ws;
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        liveMessages.push(msg);
        if (msg.setup) {
          ws.send(JSON.stringify({ setupComplete: {} }));
        }
      });
    });

    const conv = new Conversation(new StubConnection());
    const voiceSession = new voice.VoiceSession({
      target: conv,
      liveOptions: {
        wsUrl: `ws://127.0.0.1:${wsPort}`,
        model: "models/test-live",
      },
      settings: { fullDuplex: true },
    });

    const gateway = new voice.WebRtcVoiceGateway();
    const peer = gateway.registerPeer(
      new voice.WebRtcVoicePeer({
        voiceSession,
        iceGatheringTimeoutMs: 500,
      }),
    );
    cleanups.push(() => gateway.closeAll());

    // Simulated browser RTCPeerConnection
    const clientPc = new RTCPeerConnection({
      iceServers: [],
      codecs: { audio: [useOPUS()] },
    });
    cleanups.push(() => clientPc.close());

    const clientOutboundTrack = new MediaStreamTrack({ kind: "audio" });
    const transceiver = clientPc.addTransceiver(clientOutboundTrack, { direction: "sendrecv" });

    const receivedServerRtp: RtpPacket[] = [];
    const subscribeRemote = (track: MediaStreamTrack) => {
      track.onReceiveRtp.subscribe((rtp) => receivedServerRtp.push(rtp));
    };
    subscribeRemote(transceiver.receiver.track);
    clientPc.onTrack.subscribe((track) => {
      if (track.kind === "audio") subscribeRemote(track);
    });

    const controlEvents: Array<Record<string, unknown>> = [];
    const clientDc = clientPc.createDataChannel("voice-control");
    const dcOpenPromise = new Promise<void>((resolve) => {
      clientDc.stateChanged.subscribe((st) => {
        if (st === "open") resolve();
      });
    });
    clientDc.onMessage.subscribe((raw) => {
      const txt = typeof raw === "string" ? raw : raw.toString("utf8");
      controlEvents.push(JSON.parse(txt) as Record<string, unknown>);
    });

    const offer = await clientPc.createOffer();
    await clientPc.setLocalDescription(offer);
    // Wait briefly for host ICE candidates in offer SDP
    await new Promise((r) => setTimeout(r, 150));

    const answer = await peer.acceptOffer(clientPc.localDescription!.sdp);
    expect(answer.type).toBe("answer");
    expect(answer.codec).toBe("opus");
    expect(gateway.activeSessionIds).toContain(answer.sessionId);

    await clientPc.setRemoteDescription(new RTCSessionDescription(answer.sdp, "answer"));
    await Promise.race([
      dcOpenPromise,
      new Promise<void>((_, reject) =>
        setTimeout(() => reject(new Error("Timed out waiting for DataChannel open")), 5000),
      ),
    ]);

    // Wait briefly for initial sync control message
    await new Promise((r) => setTimeout(r, 100));
    expect(controlEvents.some((e) => e.type === "sync" && e.codec === "opus")).toBe(true);

    // 1. Browser -> Server -> Gemini Live audio path (send 4 Opus RTP packets)
    const clientCodec = new voice.OpusAudioTranscoder();
    cleanups.push(async () => clientCodec.dispose());
    const clientSine24 = makeSinePcm16(24_000, 600, 80);
    const clientOpusFrames = clientCodec.encodePcmToOpusFrames(clientSine24, 24_000);
    const opusMatch = /a=rtpmap:(\d+)\s+opus\/48000/i.exec(answer.sdp);
    const opusPt = opusMatch ? Number.parseInt(opusMatch[1]!, 10) : 111;

    for (let i = 0; i < clientOpusFrames.length; i++) {
      const hdr = new RtpHeader({
        version: 2,
        marker: i === 0,
        payloadType: opusPt,
        sequenceNumber: 100 + i,
        timestamp: 48_000 + i * 960,
        ssrc: 0x12345678,
      });
      clientOutboundTrack.writeRtp(new RtpPacket(hdr, clientOpusFrames[i]!));
    }

    await new Promise((r) => setTimeout(r, 200));
    const audioInboundToLive = liveMessages.filter((m) => Boolean(m.realtimeInput));
    expect(audioInboundToLive.length).toBeGreaterThanOrEqual(1);

    // 2. Gemini Live -> Server -> Browser audio path (send 100ms 24kHz PCM)
    const modelSine24 = makeSinePcm16(24_000, 440, 100);
    liveWsRef!.send(
      JSON.stringify({
        serverContent: {
          modelTurn: {
            parts: [
              {
                inlineData: {
                  mimeType: "audio/pcm;rate=24000",
                  data: modelSine24.toString("base64"),
                },
              },
            ],
          },
          outputTranscription: { text: "Hello from WebRTC voice!", finished: true },
        },
      }),
    );

    await new Promise((r) => setTimeout(r, 260));
    expect(receivedServerRtp.length).toBeGreaterThanOrEqual(2);
    expect(
      controlEvents.some(
        (e) =>
          e.type === "transcript" &&
          (e.entry as { text?: string } | undefined)?.text === "Hello from WebRTC voice!",
      ),
    ).toBe(true);

    // 3. Control channel commands (mute_mic + send_text) & barge-in interruption
    clientDc.send(JSON.stringify({ type: "mute_mic", muted: true }));
    clientDc.send(JSON.stringify({ type: "send_text", text: "Summarize the open build errors." }));
    liveWsRef!.send(JSON.stringify({ serverContent: { interrupted: true } }));

    await new Promise((r) => setTimeout(r, 150));
    expect(voiceSession.isMicMuted).toBe(true);
    expect(controlEvents.some((e) => e.type === "interrupted")).toBe(true);
    expect(
      liveMessages.some((m) => {
        const cc = m.clientContent as { turns?: Array<{ parts?: Array<{ text?: string }> }> } | undefined;
        return cc?.turns?.[0]?.parts?.[0]?.text === "Summarize the open build errors.";
      }),
    ).toBe(true);

    // 4. Clean teardown removes peer from gateway
    const closed = await gateway.closePeer(answer.sessionId);
    expect(closed).toBe(true);
    expect(gateway.activeSessionIds).not.toContain(answer.sessionId);
  }, 15_000);
});
