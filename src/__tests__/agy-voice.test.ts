import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgyDictationClient, AgyVoiceClient, VoiceDictationSession, VoiceSession } from "../index.js";
import {
  decodeVoiceServerMessage,
  encodeMicAudio,
  encodePlanModel,
  encodePlaybackSpeed,
  encodeQuestionProgress,
  extractSpokenRequest,
} from "../voice/agy-voice-wire.js";
import type { AgyQuestionRequest } from "../connections/local/agy-hub.js";
import type { LiveTranscription } from "../voice/live-voice-client.js";
import { FakeAgyHub, connectFrame, next, proto, voiceStatus } from "./fake-agy-hub.js";

let fake: FakeAgyHub;
beforeEach(async () => {
  fake = await FakeAgyHub.start();
});
afterEach(async () => {
  await fake.close();
});

describe("agy voice wire format", () => {
  it("encodes microphone audio and playback speed", () => {
    expect(encodeMicAudio(Buffer.alloc(3200)).subarray(0, 3).toString("hex")).toBe("128019");
    const speed = encodePlaybackSpeed(1.5);
    expect(speed.subarray(0, 2).toString("hex")).toBe("1a09");
    expect(speed.readDoubleLE(3)).toBe(1.5);
    expect(encodePlanModel(1532).toString("hex")).toBe("1a0308fc0b");
  });

  it("encodes and decodes the answers given so far to a question", () => {
    const answer = (fields: Parameters<typeof proto>[0]) => proto(fields);
    const message = proto([
      [1, 300],
      [2, answer([[1, "a"], [1, "b"]])],
      [2, answer([[2, "Zoë"]])],
      [2, answer([[3, 1]])],
    ]);
    const answers = [
      { selectedOptionIds: ["a", "b"] },
      { freeformResponse: "Zoë" },
      { skipped: true },
    ];
    expect(encodeQuestionProgress(300, answers)).toEqual(proto([[6, message]]));
    expect(decodeVoiceServerMessage(proto([[11, message]]))).toEqual([
      {
        kind: "questionProgress",
        stepIndex: 300,
        answers: [
          { selectedOptionIds: ["a", "b"], freeformResponse: "", skipped: false },
          { selectedOptionIds: [], freeformResponse: "Zoë", skipped: false },
          { selectedOptionIds: [], freeformResponse: "", skipped: true },
        ],
      },
    ]);
  });

  it("decodes every message kind that the client uses", () => {
    const pcm = Buffer.alloc(300, 7);
    expect(decodeVoiceServerMessage(proto([[1, pcm]]))).toEqual([{ kind: "audio", data: pcm }]);
    expect(decodeVoiceServerMessage(voiceStatus(5, 2, "busy"))[0]).toMatchObject({
      kind: "status",
      state: "failed",
      failureReason: "throttled",
      message: "busy",
    });
    expect(decodeVoiceServerMessage(proto([[8, proto([[1, "hi"], [2, 300], [3, 1]])]]))[0]).toEqual({
      kind: "userSpeech",
      text: "hi",
      seq: 300,
      interim: true,
    });
    expect(decodeVoiceServerMessage(proto([[9, ""], [30, "x"], [4, 12]]))).toEqual([
      { kind: "clearAudio" },
      { kind: "other", field: 30 },
    ]);
    expect(() => decodeVoiceServerMessage(Buffer.from([0x0a, 5, 1]))).toThrow(/Truncated/);
  });

  it("extracts the last thing the user said", () => {
    const wrapped = (lines: string[]) =>
      "<voice_instructions>\nThe lines in <talker_agent_context> are a log. See <talker_agent_context>.\n" +
      `</voice_instructions>\n<talker_agent_context>\n${lines.join("\n")}\n</talker_agent_context>`;
    expect(
      extractSpokenRequest(
        wrapped([
          '[2026-12-21T04:19:00-08:00] user: "Hello"',
          '[2026-12-21T04:19:05-08:00] talker: "Hi"',
          '[2026-12-21T04:19:23-08:00] user: "What is"',
          '[2026-12-21T04:19:24-08:00] user: "the \\"word\\"?"',
          '[2026-12-21T04:19:25-08:00] talker: "To uncover the details"',
        ]),
      ),
    ).toBe('What is the "word"?');
    expect(extractSpokenRequest("typed text")).toBe("typed text");
  });
});

/** Audio timing message that reports the speech speed of an utterance. */
function encodedSpeed(seq: number, speed: number): Buffer {
  const double = Buffer.alloc(8);
  double.writeDoubleLE(speed);
  return proto([[10, Buffer.concat([proto([[1, seq]]), Buffer.from([3 * 8 + 1]), double])]]);
}

describe("AgyVoiceClient", () => {
  it("opens a call on a new conversation and sends audio", async () => {
    const client = new AgyVoiceClient({
      hub: await fake.attach(),
      voice: "Puck",
      playbackSpeed: 1.25,
      speakProgress: false,
      language: "de-DE",
    });
    await client.connect();
    expect(client.isConnected).toBe(true);
    expect(Object.fromEntries(fake.voiceRequests[0]!.searchParams)).toEqual({
      conversation_id: "conv-1",
      plan_model: "1532",
      sample_rate: "16000",
      voice: "Puck",
      speed: "1.25",
      speak_progress: "false",
    });
    expect(fake.voiceHeaders[0]!["accept-language"]).toBe("de-DE");
    client.sendAudioPcm(Buffer.alloc(3200));
    await expect.poll(() => fake.voiceFrames.length).toBe(1);
    expect(fake.voiceFrames[0]).toHaveLength(3203);
    client.setPlaybackSpeed(2);
    await expect.poll(() => fake.voiceFrames.length).toBe(2);
    expect(fake.voiceFrames[1]).toEqual(encodePlaybackSpeed(2));
    await client.close();
    expect(client.isConnected).toBe(false);
  });

  it("applies a speed that is set while the call is connecting", async () => {
    const client = new AgyVoiceClient({ hub: await fake.attach(), playbackSpeed: 1.25 });
    fake.onVoiceOpen = (ws) => {
      client.setPlaybackSpeed(2);
      ws.send(voiceStatus(2));
    };
    await client.connect();
    expect(fake.voiceRequests[0]!.searchParams.get("speed")).toBe("1.25");
    await expect.poll(() => fake.voiceFrames).toEqual([encodePlaybackSpeed(2)]);
    await client.close();
  });

  it("changes the model during a call and keeps it for typed messages and reconnects", async () => {
    const client = new AgyVoiceClient({ hub: await fake.attach() });
    await expect(client.setModel("gemini-4-neon-low")).rejects.toThrow(/not connected/);
    await client.connect();
    await client.setModel("gemini-4-neon-low");
    await expect.poll(() => fake.voiceFrames).toEqual([encodePlanModel(1531)]);
    client.sendClientText("hi");
    await expect.poll(() => fake.callsOf("SendUserCascadeMessage").length).toBe(1);
    expect(fake.callsOf("SendUserCascadeMessage")[0]!.cascadeConfig.plannerConfig.planModel).toBe(
      "MODEL_PLACEHOLDER_M531",
    );
    const closed = next(client, "close");
    fake.voiceSocket!.close(1011);
    await closed;
    await client.connect();
    expect(fake.voiceRequests[1]!.searchParams.get("plan_model")).toBe("1531");
    await client.close();
  });

  it("exchanges question progress and reports the audio length", async () => {
    const client = new AgyVoiceClient({ hub: await fake.attach() });
    const status = next(client, "status");
    fake.onVoiceOpen = (ws) => ws.send(proto([[2, proto([[1, 2], [6, "conv-1"]])]]));
    await client.connect();
    expect(await status).toMatchObject({ state: "listening", conversationId: "conv-1" });

    const asked = next<AgyQuestionRequest>(client.conversation!, "question");
    fake.pushState("RUNNING", [
      [
        4,
        {
          status: "CORTEX_STEP_STATUS_WAITING",
          requestedInteraction: { askQuestion: { questions: [{ question: "Which?" }] } },
        },
      ],
    ]);
    client.sendQuestionProgress(await asked, [{ freeformResponse: "x" }]);
    await expect.poll(() => fake.voiceFrames).toEqual([encodeQuestionProgress(4, [{ freeformResponse: "x" }])]);

    const progress = next(client, "questionProgress");
    fake.voiceSocket!.send(proto([[11, proto([[1, 4], [2, proto([[1, "a"]])]])]]));
    expect(await progress).toMatchObject({ stepIndex: 4, answers: [{ selectedOptionIds: ["a"] }] });

    const said = next<LiveTranscription>(client, "outputTranscription");
    const timing = next<{ key: string }>(client, "audioTiming");
    fake.voiceSocket!.send(proto([[7, proto([[1, "Hi"], [2, 3]])]]));
    fake.voiceSocket!.send(proto([[10, proto([[1, 3], [2, 900]])]]));
    expect(await timing).toEqual({ key: (await said).key, audioMs: 900 });
    const speed = next<{ key: string }>(client, "audioTiming");
    fake.voiceSocket!.send(encodedSpeed(3, 1.5));
    expect(await speed).toEqual({ key: (await said).key, playbackSpeed: 1.5 });
    await client.close();
  });

  it("derives the number of a model that is newer than the generated types", async () => {
    fake.unary.GetCascadeModelConfigData = () => ({
      clientModelConfigs: [{ modelId: "new", modelOrAlias: { model: "MODEL_PLACEHOLDER_M99999" } }],
    });
    const client = new AgyVoiceClient({ hub: await fake.attach() });
    await client.connect();
    expect(fake.voiceRequests[0]!.searchParams.get("plan_model")).toBe("100999");
    await client.close();
  });

  it("reports whole transcripts under stable keys, audio, interruption and the end of speech", async () => {
    const client = new AgyVoiceClient({ hub: await fake.attach() });
    await client.connect();
    const said: LiveTranscription[] = [];
    client.on("outputTranscription", (t: LiveTranscription) => said.push(t));
    const audio = next<{ mimeType: string }>(client, "audio");
    const ended = next(client, "turnComplete");
    fake.voiceSocket!.send(proto([[7, proto([[1, "Hello "], [2, 1]])]]));
    fake.voiceSocket!.send(proto([[7, proto([[1, "there"], [2, 1]])], [1, Buffer.alloc(480)]]));
    expect((await audio).mimeType).toMatch(/24000/);
    await ended;
    expect(said.map((t) => [t.text, t.finished])).toEqual([
      ["Hello ", false],
      ["Hello there", false],
      ["Hello there", true],
    ]);
    expect(new Set(said.map((t) => t.key)).size).toBe(1);

    const interrupted = next(client, "interrupted");
    fake.voiceSocket!.send(proto([[9, ""]]));
    await interrupted;
    await client.close();
  });

  it("fails to connect when agy reports a failure or refuses the socket", async () => {
    const hub = await fake.attach();
    fake.onVoiceOpen = (ws) => ws.send(voiceStatus(5, 5, "no voice for this account"));
    await expect(new AgyVoiceClient({ hub }).connect()).rejects.toThrow(/access_denied.*no voice/);
    fake.onVoiceOpen = (ws) => ws.close(1011, "broken");
    await expect(new AgyVoiceClient({ hub }).connect()).rejects.toThrow(/1011.*broken/);
    fake.healthStatus = 503;
    await expect(new AgyVoiceClient({ hub, connectTimeoutMs: 500 }).connect()).rejects.toThrow(/HTTP 503/);
  });
});

describe("AgyDictationClient", () => {
  it("numbers the audio and returns the final text", async () => {
    let stream: import("node:http").ServerResponse;
    fake.streams.StreamAudioTranscription = (_b, res) => {
      stream = res;
      res.write(connectFrame({ ready: { sessionId: "s1" } }));
    };
    fake.unary.SendAudioChunk = () => ({});
    fake.unary.EndAudioSession = () => {
      stream.write(connectFrame({ transcription: { text: "Hello world.", isFinal: true } }));
      stream.end(connectFrame({}, 2));
      return {};
    };
    const session = new VoiceDictationSession({ agy: { hub: await fake.attach() } });
    await session.start();
    session.pushAudioPcm(Buffer.from([1, 2]));
    session.pushAudioPcm(Buffer.from([3, 4]));
    expect(await session.stop()).toBe("Hello world.");
    expect(fake.callsOf("SendAudioChunk")).toEqual([
      { sessionId: "s1", data: "AQI=", sequenceNumber: 0 },
      { sessionId: "s1", data: "AwQ=", sequenceNumber: 1 },
    ]);
    expect(fake.callsOf("EndAudioSession")).toEqual([{ sessionId: "s1", lastSequenceNumber: 1 }]);
  });

  it("reports a refused stream", async () => {
    const client = new AgyDictationClient({ hub: await fake.attach() });
    fake.streams.StreamAudioTranscription = (_b, res) =>
      res.end(connectFrame({ error: { code: "resource_exhausted", message: "busy" } }, 2));
    await expect(client.connect()).rejects.toMatchObject({ code: "resource_exhausted" });
  });
});

describe("VoiceSession with agy", () => {
  it("needs exactly one of target and agy", () => {
    expect(() => new VoiceSession({})).toThrow(/required/);
    expect(() => new VoiceSession({ agy: {}, liveOptions: {} as any })).toThrow(/cannot be combined/);
  });

  it("reports tasks, shows prompts and withdraws a prompt answered by voice", async () => {
    const session = new VoiceSession({ agy: { hub: await fake.attach() } });
    const events: any[] = [];
    session.on("event", (e) => events.push(e));
    const of = (type: string) => events.filter((e) => e.type === type);
    await session.start();

    const spoken =
      '<talker_agent_context>\n[2026-12-21T04:19:23-08:00] user: "List files"\n</talker_agent_context>';
    const waiting = {
      status: "CORTEX_STEP_STATUS_WAITING",
      requestedInteraction: { permission: { resource: { action: "command", target: "ls" } } },
    };
    fake.pushState("RUNNING", [
      [0, { userInput: { userResponse: spoken, tags: ["voice_turn"], media: [{ mimeType: "audio/wav" }] } }],
      [1, waiting],
    ]);
    await expect.poll(() => of("approvalRequested").length).toBe(1);
    expect(of("taskStarted")[0]).toMatchObject({ request: "List files", includesAudioClip: true });

    fake.pushState("RUNNING", [
      [
        1,
        {
          status: "CORTEX_STEP_STATUS_DONE",
          completedInteractions: [{ response: { permission: { allow: true } } }],
        },
      ],
    ]);
    await expect.poll(() => of("approvalResolved").length).toBe(1);
    expect(of("approvalResolved")[0]).toMatchObject({ approved: true, via: "voice" });
    expect(fake.callsOf("HandleCascadeUserInteraction")).toEqual([]);

    fake.pushState("RUNNING", [
      [2, { type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", plannerResponse: { response: "Two files" } }],
    ]);
    fake.pushState("IDLE");
    await expect.poll(() => of("taskCompleted").length).toBe(1);
    expect(of("taskCompleted")[0].responseText).toBe("Two files");
    await session.stop();
  });
});
