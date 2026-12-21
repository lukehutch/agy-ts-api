import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import {
  Agent,
  AgyAcpClient,
  AgyCliAgentConfig,
  AntigravityCancelledError,
  BuiltinTools,
  Conversation,
  HookResult,
  Image,
  QuestionHookResult,
  QuestionResponse,
  StepSource,
  StepStatus,
  StopDecision,
  StopHookResult,
  defineTool,
  hooks,
  policy,
} from "../index.js";
import {
  LocalConnection,
  RunCommandResult,
  decodeOutputConfig,
  encodeInputConfig,
  encodeOutputConfig,
  frameBinaryMessage,
} from "../connections/local/index.js";
import {
  formatDiffBlocks,
  toJsonFallback,
  toStruct,
  unwrapWireStruct,
} from "../connections/struct-converter.js";
import { HookRunner } from "../hooks/hook-runner.js";
import { toPolicyConfigProto } from "../hooks/policy.js";
import { ToolContext } from "../tools/tool-context.js";
import { ToolRunner } from "../tools/tool-runner.js";

describe("Binary Protobuf stdio codec & struct-converter", () => {
  it("encodes InputConfig and round-trips OutputConfig with 4-byte LE framing", () => {
    const inputBuf = encodeInputConfig({
      storageDirectory: "/tmp/save",
      port: 8123,
      bindAddress: "127.0.0.1",
      clientInfo: {
        language: "typescript",
        version: "0.1.24",
        languageVersion: "v22.0.0",
        os: "linux",
        osVersion: "6.8",
      },
      env: { FOO: "BAR", HELLO: "WORLD" },
    });
    const framed = frameBinaryMessage(inputBuf);
    expect(framed.readUInt32LE(0)).toBe(inputBuf.length);

    const outBuf = encodeOutputConfig({ port: 44321, apiKey: "secret-session-key" });
    const decoded = decodeOutputConfig(outBuf);
    expect(decoded).toEqual({ port: 44321, apiKey: "secret-session-key" });
  });

  it("round-trips genai.Struct, Media fallback, and unified diff blocks", () => {
    const s = toStruct({ name: "Hugh", age: 72, active: true, tags: ["nz", null] });
    expect(unwrapWireStruct(s)).toEqual({
      name: "Hugh",
      age: 72,
      active: true,
      tags: ["nz", null],
    });

    const img = new Image({ data: Buffer.from([1, 2, 3]), mimeType: "image/png" });
    expect(toJsonFallback({ photo: img })).toEqual({ photo: { mime_type: "image/png" } });

    const diff = formatDiffBlocks([
      {
        start_line: 10,
        end_line: 12,
        lines: [
          { action: "LINE_ACTION_NONE", text: "const a = 1;" },
          { action: "LINE_ACTION_DELETE", text: "const b = 2;" },
          { action: "LINE_ACTION_INSERT", text: "const b = 3;" },
        ],
      },
    ]);
    expect(diff).toBe("@@ -10 +12 @@\n const a = 1;\n-const b = 2;\n+const b = 3;");
  });
});

describe("LocalConnection end-to-end over real WebSocket", () => {
  const servers: WebSocketServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop()!;
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("handles streaming text/thoughts, custom tools + media, hooks, dynamic policy, questions, and structured output", async () => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    servers.push(wss);
    await new Promise<void>((r) => wss.once("listening", r));
    const addr = wss.address() as { port: number };

    const receivedFromClient: any[] = [];
    let serverWs!: WebSocket;

    const serverConnected = new Promise<void>((resolve) => {
      wss.once("connection", (ws) => {
        serverWs = ws;
        ws.on("message", (raw) => {
          const msg = JSON.parse(raw.toString("utf8"));
          receivedFromClient.push(msg);

          if (msg.userInput) {
            // 1. Send hook PRE_TOOL request
            ws.send(
              JSON.stringify({
                callHookRequest: {
                  requestId: "hk-1",
                  type: "LIFECYCLE_HOOK_PRE_TOOL",
                  preToolArgs: {
                    toolName: "view_file",
                    argumentsJson: JSON.stringify({ file_path: "file:///tmp/demo.txt" }),
                    callId: "c-pre",
                    trajectoryId: "traj-main",
                    stepIndex: 0,
                  },
                },
              }),
            );
            // 2. Send dynamic policy request
            ws.send(
              JSON.stringify({
                policyDecisionRequest: {
                  requestId: "pol-1",
                  ruleId: "rule_0",
                  toolArgs: {
                    toolName: "run_command",
                    argumentsJson: JSON.stringify({ CommandLine: "echo ok" }),
                  },
                },
              }),
            );
            // 3. Send custom tool call returning text + Image attachment
            ws.send(
              JSON.stringify({
                toolCall: {
                  id: "tc-img-1",
                  name: "render_chart",
                  argumentsJson: JSON.stringify({ title: "Pedigree" }),
                  trajectoryId: "traj-main",
                },
              }),
            );
            // 4. Send question request
            ws.send(
              JSON.stringify({
                stepUpdate: {
                  trajectoryId: "traj-main",
                  stepIndex: 1,
                  state: "STATE_WAITING_FOR_USER",
                  source: "SOURCE_MODEL",
                  target: "TARGET_USER",
                  questionsRequest: {
                    questions: [
                      {
                        multipleChoice: {
                          question: "Which view?",
                          choices: ["Generations", "Timeline"],
                        },
                      },
                    ],
                  },
                },
              }),
            );
            // 5. Send POST_TOOL hook with structured RunCommandResult
            ws.send(
              JSON.stringify({
                callHookRequest: {
                  requestId: "hk-post",
                  type: "LIFECYCLE_HOOK_POST_TOOL",
                  postToolArgs: {
                    toolName: "run_command",
                    result: JSON.stringify({ combined_output: "all green" }),
                  },
                },
              }),
            );
            // 6. Send thinking + streaming text + FINISH structured output + usage + IDLE
            ws.send(
              JSON.stringify({
                stepUpdate: {
                  trajectoryId: "traj-main",
                  stepIndex: 2,
                  state: "STATE_ACTIVE",
                  source: "SOURCE_MODEL",
                  target: "TARGET_USER",
                  thinkingDelta: "checking tree",
                  textDelta: "Found ",
                },
              }),
            );
            ws.send(
              JSON.stringify({
                stepUpdate: {
                  trajectoryId: "traj-main",
                  stepIndex: 2,
                  state: "STATE_DONE",
                  source: "SOURCE_MODEL",
                  target: "TARGET_USER",
                  text: "Found Edward.",
                  textDelta: "Edward.",
                },
              }),
            );
            ws.send(
              JSON.stringify({
                stepUpdate: {
                  trajectoryId: "traj-main",
                  stepIndex: 3,
                  state: "STATE_DONE",
                  source: "SOURCE_MODEL",
                  target: "TARGET_USER",
                  finish: { outputString: JSON.stringify({ status: "ok", owner: "alice" }) },
                },
              }),
            );
            ws.send(
              JSON.stringify({
                usageUpdate: {
                  total: { promptTokenCount: "120", candidatesTokenCount: "30", totalTokenCount: "150" },
                },
              }),
            );
            ws.send(
              JSON.stringify({
                trajectoryStateUpdate: {
                  trajectoryId: "traj-main",
                  state: "STATE_FULLY_IDLE",
                },
              }),
            );
          } else if (msg.sessionEndRequest) {
            ws.send(JSON.stringify({ sessionEndResponse: true }));
          }
        });
        resolve();
      });
    });

    const clientWs = await new Promise<WebSocket>((resolve, reject) => {
      const sock = new WebSocket(`ws://127.0.0.1:${addr.port}/`);
      sock.once("open", () => resolve(sock));
      sock.once("error", reject);
    });
    await serverConnected;

    let observedPostToolResult: unknown = null;
    const hookRunner = new HookRunner([
      hooks.preToolCallDecide((tc) => {
        expect(tc.canonicalPath).toBe("/tmp/demo.txt");
        return new HookResult({ allow: true, modifiedArgs: { safe: true } });
      }),
      hooks.postToolCall((tr) => {
        observedPostToolResult = tr.result;
      }),
      hooks.onInteraction(() =>
        new QuestionHookResult({
          responses: [new QuestionResponse({ selectedOptionIds: ["2"] })],
        }),
      ),
      hooks.onSessionEnd(() => {}),
    ]);

    const renderChart = defineTool({
      name: "render_chart",
      parameters: { type: "object", properties: { title: { type: "string" } } },
      execute: async ({ title }) => ({
        summary: `Rendered ${title}`,
        image: new Image({ data: Buffer.from([137, 80, 78, 71]), mimeType: "image/png" }),
      }),
    });
    const toolRunner = new ToolRunner([renderChart]);

    const { dynamicPolicyMap } = toPolicyConfigProto([
      policy.askUser("run_command", { handler: () => true }),
    ]);

    const conn = new LocalConnection({
      process: null,
      ws: clientWs,
      toolRunner,
      hookRunner,
      dynamicPolicyMap,
    });
    const conv = new Conversation(conn);
    toolRunner.setContext(new ToolContext(conv));

    const resp = await conv.chat("Find Edward");
    const text = await resp.text();
    const structured = await resp.structuredOutput<{ person: string }>();

    expect(text).toBe("Found Edward.");
    expect(structured).toEqual({ status: "ok", owner: "alice" });
    expect(resp.usageMetadata?.totalTokenCount).toBe(150);
    expect(conv.conversationId).toBe("traj-main");

    // Allow background hook/tool/policy responses to flush
    await new Promise((r) => setTimeout(r, 50));

    expect(observedPostToolResult).toBeInstanceOf(RunCommandResult);
    expect((observedPostToolResult as RunCommandResult).output).toBe("all green");

    const toolRespMsg = receivedFromClient.find((m) => m.toolResponse?.id === "tc-img-1");
    expect(toolRespMsg).toBeDefined();
    expect(toolRespMsg.toolResponse.supplementalMedia).toHaveLength(1);
    expect(toolRespMsg.toolResponse.supplementalMedia[0].mimeType).toBe("image/png");
    expect(JSON.parse(toolRespMsg.toolResponse.responseJson)).toEqual({
      summary: "Rendered Pedigree",
    });

    const policyRespMsg = receivedFromClient.find(
      (m) => m.policyDecisionResponse?.requestId === "pol-1",
    );
    expect(policyRespMsg.policyDecisionResponse.outcome).toBe(
      "POLICY_EVALUATION_OUTCOME_ALLOW",
    );

    const qRespMsg = receivedFromClient.find((m) => m.questionResponse);
    expect(
      qRespMsg.questionResponse.response.answers[0].multipleChoiceAnswer.selectedChoiceIndices,
    ).toEqual([1]);

    await conn.disconnect();
    expect(receivedFromClient.some((m) => m.sessionEndRequest === true)).toBe(true);
    void serverWs;
  });

  it("raises AntigravityCancelledError when turn is cancelled", async () => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    servers.push(wss);
    await new Promise<void>((r) => wss.once("listening", r));
    const addr = wss.address() as { port: number };

    wss.once("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8"));
        if (msg.haltRequest) {
          ws.send(
            JSON.stringify({
              trajectoryStateUpdate: {
                trajectoryId: "t-cancel",
                state: "STATE_FULLY_IDLE",
              },
            }),
          );
        }
      });
    });

    const clientWs = await new Promise<WebSocket>((resolve, reject) => {
      const sock = new WebSocket(`ws://127.0.0.1:${addr.port}/`);
      sock.once("open", () => resolve(sock));
      sock.once("error", reject);
    });

    const conn = new LocalConnection({ process: null, ws: clientWs });
    const conv = new Conversation(conn);
    const resp = await conv.chat("Long task");
    await resp.cancel();
    await expect(resp.text()).rejects.toBeInstanceOf(AntigravityCancelledError);
    await conn.disconnect();
  });
});

describe("AgyCliConnection & AgyAcpClient (documented agy CLI extensions)", () => {
  it("builds CLI flags cleanly and runs multi-turn stream-json session via Agent", async () => {
    const mockScript = path.join(os.tmpdir(), `mock-agy-cli-${Date.now()}.mjs`);
    fs.writeFileSync(
      mockScript,
      `#!/usr/bin/env node
import readline from "node:readline";
console.log(JSON.stringify({ event: "init", conversation_id: "conv-cli-1", init: { cwd: process.cwd(), tools: ["view_file"] } }));
const rl = readline.createInterface({ input: process.stdin });
let turn = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  turn += 1;
  const msg = JSON.parse(line);
  const text = "Echo " + turn + ": " + msg.message.content;
  console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "conv-cli-1", step_index: turn, state: "DONE", step_type: "agent_response", text_delta: text } }));
  console.log(JSON.stringify({ event: "result", result: { conversation_id: "conv-cli-1", status: "SUCCESS", response: text, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } }));
});
`,
      { mode: 0o755 },
    );

    try {
      const cfg = new AgyCliAgentConfig({
        binaryPath: mockScript,
        model: "gemini-4-neon-xhigh",
        effort: "xhigh",
        mode: "auto",
        sandbox: true,
        sessionSettings: { queuedMessages: "send-immediately" },
      });
      const cliArgs = cfg.buildCliArgs();
      expect(cliArgs).toContain("--effort");
      expect(cliArgs).toContain("xhigh");
      expect(cliArgs).toContain("--mode");
      expect(cliArgs).toContain("auto");
      expect(cliArgs).toContain("--sandbox");

      await Agent.run(cfg, async (agent) => {
        const r1 = await agent.chat("first");
        expect(await r1.text()).toBe("Echo 1: first");
        expect(agent.conversationId).toBe("conv-cli-1");

        const r2 = await agent.chat("second");
        expect(await r2.text()).toBe("Echo 2: second");
        expect(agent.conversation.turnCount).toBe(2);
      });
    } finally {
      fs.unlinkSync(mockScript);
    }
  });

  it("communicates with agy acp over JSON-RPC 2.0 stdio", async () => {
    const mockAcp = path.join(os.tmpdir(), `mock-agy-acp-${Date.now()}.mjs`);
    fs.writeFileSync(
      mockAcp,
      `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1, serverInfo: { name: "agy-acp" } } }));
  } else if (req.method === "session/new") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { sessionId: "acp-s1" } }));
  } else if (req.method === "session/prompt") {
    console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-s1", text: "working" } }));
    console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } }));
  }
});
`,
      { mode: 0o755 },
    );

    const notifications: string[] = [];
    const client = new AgyAcpClient({
      binaryPath: mockAcp,
      onNotification: (method) => notifications.push(method),
    });

    try {
      await client.start();
      const initRes = (await client.initialize()) as any;
      expect(initRes.serverInfo.name).toBe("agy-acp");
      const sess = (await client.newSession()) as any;
      expect(sess.sessionId).toBe("acp-s1");
      const promptRes = (await client.prompt("acp-s1", "hello")) as any;
      expect(promptRes.stopReason).toBe("end_turn");
      expect(notifications).toContain("session/update");
    } finally {
      await client.close();
      fs.unlinkSync(mockAcp);
    }
  });
});

// Keep unused imports check clean
void BuiltinTools;
void StepSource;
void StepStatus;
void StopDecision;
void StopHookResult;
