/** In-process stand-in for `agy --hub`, using the wire format observed with agy 1.6.1. */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import * as http from "node:http";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { AgyHub } from "../connections/local/agy-hub.js";

export const BOOTSTRAP_TOKEN = "boot+token";
const SESSION_TOKEN = "session-token";
const SERVICE = "/exa.language_server_pb.LanguageServerService/";

type Json = Record<string, any>;

/** Encodes one Connect stream frame. */
export function connectFrame(message: object, flags = 0): Buffer {
  const json = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(5);
  header[0] = flags;
  header.writeUInt32BE(json.length, 1);
  return Buffer.concat([header, json]);
}

export class FakeAgyHub {
  readonly calls: Array<{ method: string; body: Json }> = [];
  /** Unary handlers. A thrown `{ code, message }` becomes a Connect error. */
  readonly unary: Record<string, (body: Json) => unknown> = {
    GetCascadeModelConfigData: () => ({
      clientModelConfigs: [
        { modelId: "gemini-4-neon-low", label: "Neon Low", modelOrAlias: { model: "MODEL_PLACEHOLDER_M531" } },
        { modelId: "gemini-4-neon-high", label: "Neon High", modelOrAlias: { model: "MODEL_PLACEHOLDER_M532" } },
      ],
      defaultOverrideModelConfig: { modelOrAlias: { model: "MODEL_PLACEHOLDER_M532" } },
    }),
    StartCascade: (body) => ({ cascadeId: body.cascadeId ?? "conv-1" }),
    LoadTrajectory: () => ({}),
    SendUserCascadeMessage: () => ({}),
    HandleCascadeUserInteraction: () => ({}),
    CancelCascadeInvocation: () => ({}),
  };
  /** Stream handlers. They write frames to the open response. */
  readonly streams: Record<string, (body: Json, res: http.ServerResponse) => void> = {
    StreamAgentStateUpdates: (_body, res) => {
      this.stateStream = res;
      this.pushState("IDLE", [], true);
    },
  };
  stateStream: http.ServerResponse | null = null;
  readonly voiceRequests: URL[] = [];
  readonly voiceHeaders: http.IncomingHttpHeaders[] = [];
  readonly voiceFrames: Buffer[] = [];
  voiceSocket: WebSocket | null = null;
  onVoiceOpen: (ws: WebSocket) => void = (ws) => ws.send(voiceStatus(2));
  healthStatus = 200;

  private readonly server = http.createServer((req, res) => void this.handle(req, res));
  private readonly wss = new WebSocketServer({ noServer: true });
  url = "";

  static async start(): Promise<FakeAgyHub> {
    const fake = new FakeAgyHub();
    fake.server.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url ?? "", fake.url);
      const valid =
        url.pathname === "/voice/ws" &&
        req.headers.origin === fake.url &&
        req.headers["sec-websocket-protocol"] === "jetski-voice-proto" &&
        url.searchParams.has("conversation_id");
      if (!valid) return void socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      fake.voiceRequests.push(url);
      fake.voiceHeaders.push(req.headers);
      fake.wss.handleUpgrade(req, socket, head, (ws) => {
        fake.voiceSocket = ws;
        ws.on("message", (data) => fake.voiceFrames.push(data as Buffer));
        fake.onVoiceOpen(ws);
      });
    });
    await new Promise<void>((resolve) => fake.server.listen(0, "127.0.0.1", resolve));
    fake.url = `http://127.0.0.1:${(fake.server.address() as { port: number }).port}`;
    return fake;
  }

  attach(): Promise<AgyHub> {
    return AgyHub.attach({ url: this.url, bootstrapToken: BOOTSTRAP_TOKEN });
  }

  callsOf(method: string): Json[] {
    return this.calls.filter((c) => c.method === method).map((c) => c.body);
  }

  /** Sends a state update with steps given as `[index, step]`. */
  pushState(status: string, steps: Array<[number, Json]> = [], fullyIdle = status === "IDLE"): void {
    this.stateStream!.write(
      connectFrame({
        update: {
          trajectoryId: "traj-1",
          status: `CASCADE_RUN_STATUS_${status}`,
          fullyIdle,
          mainTrajectoryUpdate: {
            stepsUpdate: { indices: steps.map(([i]) => i), steps: steps.map(([, s]) => s) },
          },
        },
      }),
    );
  }

  /** Runs the hook command of the plugin given to `StartCascade`, as `agy` does. */
  async runHook(event: "PreToolUse" | "PostToolUse" | "Stop", input: Json): Promise<{ code: number; output: Json }> {
    const spec = this.callsOf("StartCascade").at(-1)!.customAgentSpec;
    const dir = spec.cascadeConfig.plannerConfig.customizationDiscoveryConfig.hooks.failClosedPluginPaths[0].absolute;
    const hooks = JSON.parse(readFileSync(path.join(dir, "hooks.json"), "utf8"))["agy-ts-api"][event][0];
    const { command } = hooks.hooks?.[0] ?? hooks;
    const child = spawn("sh", ["-c", command], { stdio: ["pipe", "pipe", "inherit"] });
    child.stdin.end(JSON.stringify({ conversationId: "conv-1", rootConversationId: "conv-1", ...input }));
    let text = "";
    child.stdout.on("data", (c) => (text += c));
    const code = await new Promise<number>((resolve) => child.once("close", (c) => resolve(c ?? -1)));
    return { code, output: code === 0 ? JSON.parse(text) : { text } };
  }

  async close(): Promise<void> {
    for (const ws of this.wss.clients) ws.terminate();
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    const json = (status: number, body: unknown) =>
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));

    if (req.url === "/voice/health") return void json(this.healthStatus, { ready: this.healthStatus === 200 });
    if (req.headers.origin !== this.url) return void res.writeHead(403).end("Forbidden Origin");
    if (req.url === "/auth") {
      const ok = JSON.parse(raw.toString()).bootstrapToken === BOOTSTRAP_TOKEN;
      return void json(ok ? 200 : 401, ok ? { sessionToken: SESSION_TOKEN } : { message: "bad token" });
    }
    if (req.headers["x-codeium-csrf-token"] !== SESSION_TOKEN) return void json(401, { code: "unauthenticated" });
    const method = req.url!.slice(SERVICE.length);
    if (req.headers["content-type"] === "application/connect+json") {
      const body = JSON.parse(raw.toString("utf8", 5, 5 + raw.readUInt32BE(1)));
      this.calls.push({ method, body });
      res.writeHead(200, { "Content-Type": "application/connect+json" });
      const stream = this.streams[method];
      if (stream) stream(body, res);
      else res.end(connectFrame({ error: { code: "unimplemented", message: method } }, 2));
      return;
    }
    const body = JSON.parse(raw.toString());
    this.calls.push({ method, body });
    try {
      const handler = this.unary[method];
      if (!handler) throw { code: "unimplemented", message: method };
      json(200, (await handler(body)) ?? {});
    } catch (err) {
      json(500, err);
    }
  }
}

/** Encodes a protobuf message with small integer and length-delimited fields. */
export function proto(fields: Array<[number, number | string | Uint8Array]>): Buffer {
  const varint = (n: number): number[] => (n > 127 ? [(n % 128) | 128, ...varint(Math.floor(n / 128))] : [n]);
  return Buffer.concat(
    fields.map(([field, value]) => {
      if (typeof value === "number") return Buffer.from([...varint(field * 8), ...varint(value)]);
      const bytes = Buffer.from(value);
      return Buffer.concat([Buffer.from([...varint(field * 8 + 2), ...varint(bytes.length)]), bytes]);
    }),
  );
}

/** Voice status message. States: 1 starting, 2 listening, 5 failed. */
export const voiceStatus = (state: number, reason = 0, message = ""): Buffer =>
  proto([[2, proto([[1, state], [2, reason], [3, message]])]]);

/** Resolves with the first argument of the next `event`. */
export function next<T>(emitter: NodeJS.EventEmitter, event: string): Promise<T> {
  return new Promise((resolve) => emitter.once(event, resolve));
}
