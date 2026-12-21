/**
 * Protobuf encoding of the `agy` voice WebSocket (`jetski-voice-proto`).
 *
 * Covers the messages of `exa.remote_agent_proxy_pb` that a local voice client
 * sends and receives. Every WebSocket frame holds one message.
 *
 * @module voice/agy-voice-wire
 */

import { QuestionResponse, type QuestionResponseInit } from "../types.js";

/** Call state reported by `agy`. */
export type AgyVoiceState = "unspecified" | "starting" | "listening" | "retrying" | "stopping" | "failed";

const STATES: readonly AgyVoiceState[] = [
  "unspecified",
  "starting",
  "listening",
  "retrying",
  "stopping",
  "failed",
];

const FAILURE_REASONS = [
  "unspecified",
  "server_unavailable",
  "throttled",
  "setup_stalled",
  "connection_failed",
  "access_denied",
  "timeout",
  "other",
  "voice_stalled",
  "conversation_gone",
] as const;

/** Message received from the `agy` voice WebSocket. */
export type AgyVoiceServerMessage =
  /** 24 kHz mono PCM16 speech, sent faster than real time. */
  | { kind: "audio"; data: Buffer }
  /** Call state change. */
  | {
      kind: "status";
      state: AgyVoiceState;
      failureReason: string;
      message: string;
      attempt: number;
      maxAttempts: number;
      /** Conversation of the call, or `""` if `agy` did not name it. */
      conversationId: string;
    }
  /** Piece of the spoken text. Pieces with the same `seq` belong to one utterance. */
  | { kind: "voiceTranscript"; text: string; seq: number; audioMs: number }
  /** Everything recognized so far for one user utterance. */
  | { kind: "userSpeech"; text: string; seq: number; interim: boolean }
  /** The user interrupted: discard audio that has not been played. */
  | { kind: "clearAudio" }
  /**
   * Speech length so far, or speed, of the utterance whose transcript has the same `seq`.
   * `agy` sends them in separate messages; the value that is not in this one is missing.
   */
  | { kind: "audioTiming"; seq: number; audioMs?: number; playbackSpeed?: number }
  /** Answers given so far, by voice, to the `ask_question` step at `stepIndex`. */
  | { kind: "questionProgress"; stepIndex: number; answers: QuestionResponse[] }
  /** A message that this client does not use, with its protobuf field number. */
  | { kind: "other"; field: number };

/** Encodes a non-negative integer as a protobuf varint. */
function varint(value: number): Buffer {
  const out: number[] = [];
  let rest = value;
  while (rest > 127) {
    out.push((rest % 128) | 128);
    rest = Math.floor(rest / 128);
  }
  out.push(rest);
  return Buffer.from(out);
}

/** Encodes a length-delimited protobuf field. */
function bytesField(field: number, value: Uint8Array): Buffer {
  return Buffer.concat([varint(field * 8 + 2), varint(value.length), value]);
}

/**
 * Encodes microphone audio.
 *
 * @param pcm - 16-bit little-endian mono PCM at the call's sample rate.
 * @returns WebSocket frame.
 */
export function encodeMicAudio(pcm: Uint8Array): Buffer {
  return bytesField(2, pcm);
}

/**
 * Encodes a playback speed change.
 *
 * @param speed - Speed multiplier.
 * @returns WebSocket frame.
 */
export function encodePlaybackSpeed(speed: number): Buffer {
  const value = Buffer.alloc(9);
  value[0] = 2 * 8 + 1;
  value.writeDoubleLE(speed, 1);
  return bytesField(3, value);
}

/**
 * Encodes a change of the model that does the agent's work.
 *
 * @param model - Number of the model in `agy`'s `Model` enum.
 * @returns WebSocket frame.
 */
export function encodePlanModel(model: number): Buffer {
  return bytesField(3, Buffer.concat([varint(1 * 8), varint(model)]));
}

/**
 * Encodes the answers that the user has entered so far for a waiting question.
 *
 * @param stepIndex - Index of the `ask_question` step.
 * @param answers - One entry per question, in order.
 * @returns WebSocket frame.
 */
export function encodeQuestionProgress(stepIndex: number, answers: readonly QuestionResponseInit[]): Buffer {
  const encoded = answers.map((a) =>
    bytesField(
      2,
      Buffer.concat([
        ...(a.selectedOptionIds ?? []).map((id) => bytesField(1, Buffer.from(id))),
        ...(a.freeformResponse ? [bytesField(2, Buffer.from(a.freeformResponse))] : []),
        ...(a.skipped ? [varint(3 * 8), varint(1)] : []),
      ]),
    ),
  );
  return bytesField(6, Buffer.concat([varint(1 * 8), varint(stepIndex), ...encoded]));
}

/** Splits a protobuf message into fields. Integers are returned as numbers. */
function readFields(buf: Buffer): Array<{ field: number; value: number | Buffer }> {
  const fields: Array<{ field: number; value: number | Buffer }> = [];
  let pos = 0;
  const need = (length: number) => {
    if (pos + length > buf.length) throw new Error("Truncated agy voice message");
  };
  const readVarint = (): number => {
    let result = 0;
    let scale = 1;
    for (;;) {
      need(1);
      const byte = buf[pos++]!;
      result += (byte & 127) * scale;
      if (byte < 128) return result;
      scale *= 128;
    }
  };
  while (pos < buf.length) {
    const tag = readVarint();
    const field = Math.floor(tag / 8);
    const wireType = tag % 8;
    if (wireType === 0) {
      fields.push({ field, value: readVarint() });
    } else if (wireType === 1) {
      need(8);
      fields.push({ field, value: buf.readDoubleLE(pos) });
      pos += 8;
    } else if (wireType === 2) {
      const length = readVarint();
      need(length);
      fields.push({ field, value: buf.subarray(pos, pos + length) });
      pos += length;
    } else if (wireType === 5) {
      need(4);
      fields.push({ field, value: buf.readFloatLE(pos) });
      pos += 4;
    } else {
      throw new Error(`Unsupported protobuf wire type ${wireType} in agy voice message`);
    }
  }
  return fields;
}

/** Reads a message into accessors that apply protobuf defaults. */
function readMessage(buf: Buffer) {
  const fields = readFields(buf);
  const values = new Map(fields.map((f) => [f.field, f.value]));
  return {
    /** All values of a repeated string or message field. */
    all: (field: number): Buffer[] =>
      fields.flatMap((f) => (f.field === field && Buffer.isBuffer(f.value) ? [f.value] : [])),
    text: (field: number): string => {
      const v = values.get(field);
      return Buffer.isBuffer(v) ? v.toString("utf8") : "";
    },
    number: (field: number): number => {
      const v = values.get(field);
      return typeof v === "number" ? v : 0;
    },
  };
}

/**
 * Decodes one WebSocket frame sent by `agy`.
 *
 * @param frame - Binary frame.
 * @returns The messages in the frame. Acknowledgement counters are omitted.
 * @throws {Error} If the frame is not valid protobuf.
 */
export function decodeVoiceServerMessage(frame: Buffer): AgyVoiceServerMessage[] {
  const out: AgyVoiceServerMessage[] = [];
  for (const { field, value } of readFields(frame)) {
    if (!Buffer.isBuffer(value)) continue;
    if (field === 1) {
      out.push({ kind: "audio", data: value });
    } else if (field === 2) {
      const m = readMessage(value);
      out.push({
        kind: "status",
        state: STATES[m.number(1)] ?? "unspecified",
        failureReason: FAILURE_REASONS[m.number(2)] ?? "other",
        message: m.text(3),
        attempt: m.number(4),
        maxAttempts: m.number(5),
        conversationId: m.text(6),
      });
    } else if (field === 7) {
      const m = readMessage(value);
      out.push({ kind: "voiceTranscript", text: m.text(1), seq: m.number(2), audioMs: m.number(3) });
    } else if (field === 8) {
      const m = readMessage(value);
      out.push({ kind: "userSpeech", text: m.text(1), seq: m.number(2), interim: m.number(3) !== 0 });
    } else if (field === 9) {
      out.push({ kind: "clearAudio" });
    } else if (field === 10) {
      const m = readMessage(value);
      out.push({
        kind: "audioTiming",
        seq: m.number(1),
        ...(m.number(2) ? { audioMs: m.number(2) } : {}),
        ...(m.number(3) ? { playbackSpeed: m.number(3) } : {}),
      });
    } else if (field === 11) {
      const m = readMessage(value);
      const answers = m.all(2).map((buf) => {
        const a = readMessage(buf);
        return new QuestionResponse({
          selectedOptionIds: a.all(1).map(String),
          freeformResponse: a.text(2),
          skipped: a.number(3) !== 0,
        });
      });
      out.push({ kind: "questionProgress", stepIndex: m.number(1), answers });
    } else {
      out.push({ kind: "other", field });
    }
  }
  return out;
}

const CONTEXT_LINE = /^\[[^\]]*\] (user|talker): (".*")$/;

/**
 * Extracts what the user said from the text that `agy` records for a spoken turn.
 *
 * `agy` wraps spoken turns in instructions for the agent and a log of the recent
 * user and talker lines. The current request is the last run of user lines.
 *
 * @param userResponse - `userInput.userResponse` of a step tagged `voice_turn`.
 * @returns The user's words, or `userResponse` unchanged if it has another format.
 */
export function extractSpokenRequest(userResponse: string): string {
  const context = /<talker_agent_context>\n([\s\S]*)\n<\/talker_agent_context>/.exec(userResponse)?.[1];
  const words: string[] = [];
  for (const line of (context ?? "").split("\n").reverse()) {
    const match = CONTEXT_LINE.exec(line);
    if (!match) continue;
    if (match[1] === "user") words.unshift(unquote(match[2]!));
    else if (words.length) break;
  }
  return words.length ? words.join(" ") : userResponse;
}

function unquote(quoted: string): string {
  try {
    return JSON.parse(quoted) as string;
  } catch {
    return quoted.slice(1, -1);
  }
}
