import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import {
  AskQuestionEntry,
  AskQuestionInteractionSpec,
  AskQuestionOption,
  Audio,
  BuiltinTools,
  Connection,
  Content,
  Conversation,
  Step,
  StepSource,
  StepStatus,
  StepTarget,
  StepType,
  ToolCall,
  voice,
} from "../index.js";

class StubConversationConnection extends Connection {
  public sentPrompts: Array<Content | null> = [];
  public cancelled = false;
  public replyText = "All tests now pass.";

  async send(prompt: Content | null): Promise<void> {
    this.sentPrompts.push(prompt);
  }

  async *receiveSteps(): AsyncIterableIterator<Step> {
    yield new Step({
      id: "stub:1",
      stepIndex: 1,
      trajectoryId: "stub",
      type: StepType.TEXT_RESPONSE,
      source: StepSource.MODEL,
      target: StepTarget.USER,
      status: StepStatus.DONE,
      content: this.replyText,
      contentDelta: this.replyText,
      isCompleteResponse: true,
    });
  }

  override async cancel(): Promise<void> {
    this.cancelled = true;
  }

  async sendTriggerNotification(): Promise<void> {}
}

describe("Voice safety classifier & agy mic-serve client", () => {
  it("blocks destructive actions from voice approval while allowing safe actions", () => {
    expect(
      voice.classifyVoiceApprovalSafety(
        new ToolCall({ name: BuiltinTools.RUN_COMMAND, args: { CommandLine: "rm -rf ./dist" } }),
      ).destructive,
    ).toBe(true);

    expect(
      voice.classifyVoiceApprovalSafety(
        new ToolCall({ name: BuiltinTools.RUN_COMMAND, args: { CommandLine: "sudo apt update" } }),
      ).destructive,
    ).toBe(true);

    expect(
      voice.classifyVoiceApprovalSafety(
        new ToolCall({
          name: BuiltinTools.RUN_COMMAND,
          args: { CommandLine: "git push --force origin main" },
        }),
      ).destructive,
    ).toBe(true);

    expect(
      voice.classifyVoiceApprovalSafety(
        new ToolCall({ name: BuiltinTools.RUN_COMMAND, args: { CommandLine: "pnpm test" } }),
      ).destructive,
    ).toBe(false);

    expect(
      voice.classifyVoiceApprovalSafety(
        new ToolCall({ name: BuiltinTools.VIEW_FILE, args: { file_path: "README.md" } }),
      ).destructive,
    ).toBe(false);
  });

  it("streams 16kHz PCM chunks from a TCP mic-serve peer and wraps valid WAV headers", async () => {
    const receivedPlayback: Buffer[] = [];
    const tcpServer = net.createServer((socket) => {
      socket.on("data", (d) => receivedPlayback.push(d));
      // Send 6400 bytes (= two 100ms chunks at 32kB/s)
      const pcm = Buffer.alloc(6400, 0x2a);
      socket.write(pcm);
    });

    await new Promise<void>((r) => tcpServer.listen(0, "127.0.0.1", r));
    const port = (tcpServer.address() as net.AddressInfo).port;
    const client = new voice.AgyMicServeClient({
      address: `127.0.0.1:${port}`,
      chunkDurationMs: 100,
    });

    const chunks: Buffer[] = [];
    client.on("audio", (frame: Buffer) => chunks.push(frame));

    try {
      await client.connect();
      await new Promise((r) => setTimeout(r, 50));
      expect(chunks.length).toBe(2);
      expect(chunks[0]!.length).toBe(3200);

      client.writePlaybackPcm(Buffer.from([1, 2, 3, 4]));
      await new Promise((r) => setTimeout(r, 30));
      expect(Buffer.concat(receivedPlayback)).toEqual(Buffer.from([1, 2, 3, 4]));

      const wav = voice.pcm16ToWav(chunks[0]!);
      expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
      expect(wav.subarray(8, 12).toString("ascii")).toBe("WAVE");
      expect(wav.length).toBe(44 + 3200);
    } finally {
      client.close();
      await new Promise<void>((r) => tcpServer.close(() => r()));
    }
  });
});

describe("VoiceSession & VoiceDictationSession over Gemini Live WebSocket", () => {
  const servers: WebSocketServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await new Promise<void>((r) => s.close(() => r()));
    }
  });

  it("bridges Gemini Live tool calls, half-duplex mic muting, task submission with audio clip, and destructive voice approval gating", async () => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    servers.push(wss);
    await new Promise<void>((r) => wss.once("listening", r));
    const port = (wss.address() as { port: number }).port;

    const clientFrames: any[] = [];
    let liveServerWs: any = null;

    wss.once("connection", (ws) => {
      liveServerWs = ws;
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8"));
        clientFrames.push(msg);
        if (msg.setup) {
          ws.send(JSON.stringify({ setupComplete: {} }));
        }
      });
    });

    const stubConn = new StubConversationConnection();
    const conv = new Conversation(stubConn);

    const session = new voice.VoiceSession({
      target: conv,
      liveOptions: { wsUrl: `ws://127.0.0.1:${port}` },
      settings: { voice: "Fola", fullDuplex: false },
    });

    await session.start();
    expect(session.state).toBe("listening");

    // Verify setup sent all 7 Antigravity Voice bridge function declarations AND zero-silence client VAD config
    const setupMsg = clientFrames.find((f) => f.setup);
    expect(setupMsg.setup.realtimeInputConfig).toEqual({
      turnCoverage: "TURN_INCLUDES_ONLY_ACTIVITY",
      automaticActivityDetection: { disabled: true },
    });
    const declNames = setupMsg.setup.tools[0].functionDeclarations.map((d: any) => d.name);
    expect(declNames).toEqual(
      expect.arrayContaining([
        "submit_task",
        "steer_task",
        "get_task_status",
        "cancel_task",
        "set_progress_updates",
        "resolve_permission_prompt",
        "resolve_question_prompt",
      ]),
    );

    // Build an 80 ms speech frame (16 kHz PCM16, 440 Hz tone @ amp 8000 -> RMS ~0.17)
    const makeSpeechFrame = (durationMs: number, amp = 8000): Buffer => {
      const n = Math.round((16_000 * durationMs) / 1000);
      const b = Buffer.alloc(n * 2);
      for (let i = 0; i < n; i++) {
        b.writeInt16LE(Math.round(amp * Math.sin((2 * Math.PI * 440 * i) / 16_000)), i * 2);
      }
      return b;
    };

    const speechChunk = makeSpeechFrame(80);
    // Push spoken PCM audio while listening -> activityStart + audio forwarded intact
    session.pushAudioPcm(speechChunk);

    // Simulate agent speaking -> half-duplex immediately flushes activityEnd & suppresses subsequent mic audio (0 silence bytes!)
    liveServerWs.send(
      JSON.stringify({
        serverContent: {
          modelTurn: {
            parts: [
              { inlineData: { mimeType: "audio/pcm;rate=24000", data: Buffer.from([1, 2]).toString("base64") } },
            ],
          },
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(session.state).toBe("speaking");
    session.pushAudioPcm(makeSpeechFrame(80, 9000));
    await new Promise((r) => setTimeout(r, 20));

    const activityStarts = clientFrames.filter((f) => f.realtimeInput?.activityStart);
    const activityEnds = clientFrames.filter((f) => f.realtimeInput?.activityEnd);
    const audioInputs = clientFrames.filter((f) => f.realtimeInput?.audio);
    expect(activityStarts).toHaveLength(1);
    expect(activityEnds).toHaveLength(1);
    // Only the spoken frame while listening was streamed; ZERO silent frames were sent while speaking!
    expect(audioInputs).toHaveLength(1);
    expect(Buffer.from(audioInputs[0].realtimeInput.audio.data, "base64")).toEqual(speechChunk);

    // Simulate Gemini Live invoking submit_task with include_audio_clip: true
    liveServerWs.send(
      JSON.stringify({
        toolCall: {
          functionCalls: [
            {
              id: "fc-1",
              name: "submit_task",
              args: { request: "Run the unit tests", include_audio_clip: true },
            },
          ],
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 50));

    expect(stubConn.sentPrompts).toHaveLength(1);
    const submitted = stubConn.sentPrompts[0] as any[];
    expect(Array.isArray(submitted)).toBe(true);
    expect(submitted[0]).toBe("Run the unit tests");
    expect(submitted[1]).toBeInstanceOf(Audio);
    expect((submitted[1] as Audio).mimeType).toBe("audio/wav");

    // Destructive approval MUST reject voice approval, then succeed on-screen
    const destructiveApprovalPromise = session.requestApproval(
      new ToolCall({ name: BuiltinTools.RUN_COMMAND, args: { CommandLine: "rm -rf /tmp/foo" } }),
      "Remove temp folder",
    );
    const pendingList = session.getPendingApprovals();
    expect(pendingList).toHaveLength(1);
    expect(pendingList[0]!.destructive).toBe(true);

    // Voice attempts to approve destructive command -> blocked!
    liveServerWs.send(
      JSON.stringify({
        toolCall: {
          functionCalls: [
            {
              id: "fc-2",
              name: "resolve_permission_prompt",
              args: { approval_id: pendingList[0]!.id, approved: true },
            },
          ],
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 40));

    const blockedToolResp = clientFrames.find(
      (f) => f.toolResponse?.functionResponses?.[0]?.id === "fc-2",
    );
    expect(blockedToolResp.toolResponse.functionResponses[0].response.requiresOnScreenApproval).toBe(
      true,
    );
    // Still pending until resolved on screen (or denied by voice)
    expect(session.getPendingApprovals()).toHaveLength(1);

    session.resolveApprovalOnScreen(pendingList[0]!.id, true, "once");
    const resolved = await destructiveApprovalPromise;
    expect(resolved.approved).toBe(true);
    expect(resolved.via).toBe("screen");

    // Test OnInteractionHook voice bridge
    const qHook = session.createInteractionHook();
    const qPromise = qHook.run(
      {} as any,
      new AskQuestionInteractionSpec({
        questions: [
          new AskQuestionEntry({
            question: "Pick a color",
            options: [new AskQuestionOption({ id: "1", text: "Blue" })],
          }),
        ],
      }),
    );
    const pendingQ = session.getPendingQuestions();
    expect(pendingQ).toHaveLength(1);
    liveServerWs.send(
      JSON.stringify({
        toolCall: {
          functionCalls: [
            {
              id: "fc-3",
              name: "resolve_question_prompt",
              args: { question_id: pendingQ[0]!.id, selected_option_ids: ["1"] },
            },
          ],
        },
      }),
    );
    const qRes = await qPromise;
    expect(qRes.responses[0]!.selectedOptionIds).toEqual(["1"]);

    await session.stop();
    expect(session.state).toBe("disconnected");
  });

  it("accumulates VoiceDictationSession transcript cleanly without double spaces", async () => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    servers.push(wss);
    await new Promise<void>((r) => wss.once("listening", r));
    const port = (wss.address() as { port: number }).port;

    let srvWs: any = null;
    wss.once("connection", (ws) => {
      srvWs = ws;
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8"));
        if (msg.setup) ws.send(JSON.stringify({ setupComplete: {} }));
      });
    });

    const dictation = new voice.VoiceDictationSession({
      liveOptions: { wsUrl: `ws://127.0.0.1:${port}` },
    });
    await dictation.start();

    srvWs.send(JSON.stringify({ serverContent: { inputTranscription: { text: "Check the " } } }));
    srvWs.send(JSON.stringify({ serverContent: { inputTranscription: { text: " build logs", finished: true } } }));
    await new Promise((r) => setTimeout(r, 40));

    const finalDraft = await dictation.stop();
    expect(finalDraft).toBe("Check the build logs");
  });

  it("suppresses silence completely with client_vad (activityStart/activityEnd + pre-roll) and pause_stream (audioStreamEnd)", async () => {
    const makeFrame = (durationMs: number, amp: number): Buffer => {
      const n = Math.round((16_000 * durationMs) / 1000);
      const b = Buffer.alloc(n * 2);
      if (amp > 0) {
        for (let i = 0; i < n; i++) {
          b.writeInt16LE(Math.round(amp * Math.sin((2 * Math.PI * 440 * i) / 16_000)), i * 2);
        }
      }
      return b;
    };

    // 1. Direct PcmVoiceActivityDetector unit verification
    const vad = new voice.PcmVoiceActivityDetector({
      mode: "client_vad",
      minSpeechMs: 60,
      preSpeechPaddingMs: 60,
      silenceHangoverMs: 100,
    });
    // 2 seconds of silence (100 x 20 ms frames) -> 0 bytes forwarded!
    for (let i = 0; i < 100; i++) {
      const r = vad.processPcm16(makeFrame(20, 0), 16_000);
      expect(r.sendActivityStart).toBe(false);
      expect(r.chunksToSend).toHaveLength(0);
      expect(r.sendActivityEnd).toBe(false);
    }
    expect(vad.getStats().bytesForwarded).toBe(0);
    expect(vad.getStats().framesSuppressed).toBe(100);

    // Single 20 ms transient click (< 60 ms minSpeechMs) followed by silence -> rejected!
    const click = vad.processPcm16(makeFrame(20, 12_000), 16_000);
    expect(click.sendActivityStart).toBe(false);
    expect(click.chunksToSend).toHaveLength(0);
    const afterClick = vad.processPcm16(makeFrame(20, 0), 16_000);
    expect(afterClick.chunksToSend).toHaveLength(0);

    // Sustained 60 ms speech (3 x 20 ms) -> triggers activityStart + flushes pre-roll + onset!
    expect(vad.processPcm16(makeFrame(20, 10_000), 16_000).chunksToSend).toHaveLength(0);
    expect(vad.processPcm16(makeFrame(20, 10_000), 16_000).chunksToSend).toHaveLength(0);
    const onset = vad.processPcm16(makeFrame(20, 10_000), 16_000);
    expect(onset.sendActivityStart).toBe(true);
    expect(onset.chunksToSend.length).toBeGreaterThanOrEqual(4); // pre-roll + 3 onset frames
    expect(vad.isSpeechActive).toBe(true);

    // Hangover (5 x 20 ms = 100 ms silence): frames 1..4 forwarded, frame 5 emits activityEnd!
    for (let i = 0; i < 4; i++) {
      const h = vad.processPcm16(makeFrame(20, 0), 16_000);
      expect(h.sendActivityEnd).toBe(false);
      expect(h.chunksToSend).toHaveLength(1);
    }
    const end = vad.processPcm16(makeFrame(20, 0), 16_000);
    expect(end.sendActivityEnd).toBe(true);
    expect(end.chunksToSend).toHaveLength(0);
    expect(vad.isSpeechActive).toBe(false);

    // Post-hangover silence -> 0 frames sent again
    expect(vad.processPcm16(makeFrame(20, 0), 16_000).chunksToSend).toHaveLength(0);

    // 2. End-to-end VoiceSession in pause_stream mode (server VAD enabled + audioStreamEnd on silence/mute)
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    servers.push(wss);
    await new Promise<void>((r) => wss.once("listening", r));
    const port = (wss.address() as { port: number }).port;

    const frames: any[] = [];
    wss.once("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8"));
        frames.push(msg);
        if (msg.setup) ws.send(JSON.stringify({ setupComplete: {} }));
      });
    });

    const conv = new Conversation(new StubConversationConnection());
    const pauseSess = new voice.VoiceSession({
      target: conv,
      liveOptions: { wsUrl: `ws://127.0.0.1:${port}` },
      silenceSuppression: { mode: "pause_stream", minSpeechMs: 40, silenceHangoverMs: 60 },
    });
    await pauseSess.start();

    const setup = frames.find((f) => f.setup);
    expect(setup.setup.realtimeInputConfig.turnCoverage).toBe("TURN_INCLUDES_ONLY_ACTIVITY");
    expect(setup.setup.realtimeInputConfig.automaticActivityDetection?.disabled).toBeUndefined();

    // Pure silence sends zero audio frames
    for (let i = 0; i < 10; i++) pauseSess.pushAudioPcm(makeFrame(20, 0));
    await new Promise((r) => setTimeout(r, 20));
    expect(frames.filter((f) => f.realtimeInput?.audio)).toHaveLength(0);

    // Speech sends audio; muting immediately emits audioStreamEnd and sends 0 muted silence frames
    pauseSess.pushAudioPcm(makeFrame(60, 10_000));
    pauseSess.setMicMuted(true);
    pauseSess.pushAudioPcm(makeFrame(60, 10_000));
    await new Promise((r) => setTimeout(r, 30));

    expect(frames.filter((f) => f.realtimeInput?.audio).length).toBeGreaterThanOrEqual(1);
    expect(frames.filter((f) => f.realtimeInput?.audioStreamEnd === true)).toHaveLength(1);
    expect(frames.filter((f) => f.realtimeInput?.activityStart)).toHaveLength(0);
    expect(pauseSess.getSilenceSuppressionStats()!.bytesSuppressed).toBeGreaterThan(0);

    await pauseSess.stop();
  });
});
