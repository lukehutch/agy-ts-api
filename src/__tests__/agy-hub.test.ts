import { existsSync } from "node:fs";
import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  Agent,
  AgyHub,
  AgyHubAgentConfig,
  type AgyHubConnection,
  AgyRpcError,
  AntigravityExecutionError,
  HookResult,
  QuestionHookResult,
  QuestionResponse,
  defineTool,
  hooks,
  policy,
} from "../index.js";
import {
  AGY_PROMPT_SECTIONS,
  buildStartCascadeRequest,
  type AgyInteractionResolvedEvent,
  type AgyPermissionRequest,
  type AgyQuestionRequest,
  type AgyStepEvent,
} from "../connections/local/agy-hub.js";
import { agyToSdkToolCall } from "../connections/local/agy-hub-connection.js";
import { AgyToolServer } from "../connections/local/agy-tool-server.js";
import { FakeAgyHub, connectFrame, next } from "./fake-agy-hub.js";

let fake: FakeAgyHub;
beforeEach(async () => {
  fake = await FakeAgyHub.start();
});
afterEach(async () => {
  await fake.close();
});

const response = (text: string, status = "DONE", extra = {}) => ({
  type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
  status: `CORTEX_STEP_STATUS_${status}`,
  plannerResponse: { response: text },
  ...extra,
});

describe("AgyHub", () => {
  it("signs in, sends typed RPCs and reports Connect errors", async () => {
    const hub = await fake.attach();
    fake.unary.GetUserStatus = (body) => ({ echoed: body });
    expect(await hub.call("GetUserStatus")).toEqual({ echoed: {} });

    fake.unary.GetUserStatus = () => {
      throw { code: "permission_denied", message: "no" };
    };
    const err = await hub.call("GetUserStatus").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgyRpcError);
    expect(err).toMatchObject({ method: "GetUserStatus", code: "permission_denied" });
  });

  it("refuses a wrong bootstrap token", async () => {
    await expect(AgyHub.attach({ url: fake.url, bootstrapToken: "wrong" })).rejects.toThrow(/sign-in failed \(HTTP 401\)/);
  });

  it("decodes stream frames split and joined across chunks", async () => {
    const hub = await fake.attach();
    fake.streams.StreamAgentStateUpdates = (_body, res) => {
      const bytes = Buffer.concat([
        connectFrame({ n: 1 }),
        connectFrame({ n: 2, text: "é".repeat(5000) }),
        connectFrame({}, 2),
      ]);
      res.write(bytes.subarray(0, 3));
      setTimeout(() => res.write(bytes.subarray(3, 4000)), 10);
      setTimeout(() => res.end(bytes.subarray(4000)), 20);
    };
    const seen: any[] = [];
    for await (const m of hub.stream("StreamAgentStateUpdates")) seen.push(m);
    expect(seen.map((m) => m.n)).toEqual([1, 2]);
    expect(seen[1].text).toBe("é".repeat(5000));
  });

  it("reports an error frame and a stream that ends without a final frame", async () => {
    const hub = await fake.attach();
    const read = async () => {
      for await (const _ of hub.stream("StreamAgentStateUpdates"));
    };
    fake.streams.StreamAgentStateUpdates = (_b, res) =>
      res.end(connectFrame({ error: { code: "not_found", message: "gone" } }, 2));
    await expect(read()).rejects.toMatchObject({ code: "not_found" });
    fake.streams.StreamAgentStateUpdates = (_b, res) => res.end(connectFrame({}));
    await expect(read()).rejects.toMatchObject({ code: "unavailable" });
  });

  it("resolves models by id, label and enum name", async () => {
    const hub = await fake.attach();
    expect((await hub.resolveModel()).id).toBe("gemini-4-neon-high");
    expect((await hub.resolveModel("Neon Low")).enumName).toBe("MODEL_PLACEHOLDER_M531");
    expect((await hub.resolveModel("MODEL_PLACEHOLDER_M531")).id).toBe("gemini-4-neon-low");
    await expect(hub.resolveModel("nope")).rejects.toThrow(/gemini-4-neon-low, gemini-4-neon-high/);
  });

  it("hides the bootstrap token when agy fails to start", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "agy-hub-test-"));
    const binary = path.join(dir, "agy");
    await writeFile(binary, "#!/bin/sh\necho 'Open: http://localhost:1/#t=s3cret'\nsleep 5\n", { mode: 0o700 });
    try {
      const err = await AgyHub.start({ binaryPath: binary, startupTimeoutMs: 5000 }).catch((e: Error) => e);
      expect(String(err)).toContain("#t=<hidden>");
      expect(String(err)).not.toContain("s3cret");
    } finally {
      await unlink(binary);
      await rmdir(dir);
    }
    await expect(AgyHub.start({ binaryPath: "/nonexistent/agy" })).rejects.toThrow(/could not be started/);
  });
});

describe("buildStartCascadeRequest", () => {
  it("asks before commands by default and keeps agy's own prompt and tools", () => {
    const request = buildStartCascadeRequest({ instructions: "Be brief.", workspaces: ["/work/a b"] });
    expect(request.workspaceUris).toEqual(["file:///work/a%20b"]);
    const spec = request.customAgentSpec!;
    expect(spec.customAgent).toBeUndefined();
    expect(spec.promptSectionCustomization?.appendPromptSections).toEqual([
      { title: "Application instructions", content: "Be brief." },
    ]);
    const { toolConfig } = spec.cascadeConfig!.plannerConfig!;
    expect(toolConfig?.permissionConfig?.enterpriseConfig).toEqual({ enforceAllCommandReview: true });
  });

  it("keeps the system prompt, hooks and the self subagent when tools are filtered", () => {
    const spec = buildStartCascadeRequest({
      toolNames: ["read_file", "invoke_subagent"],
      hookPluginPaths: ["/plugin"],
      skillsPaths: ["/skills"],
      mcpServers: [{ serverName: "s" }],
    }).customAgentSpec!;
    expect(spec.customAgent?.systemPromptConfig?.includeSections).toEqual(AGY_PROMPT_SECTIONS);
    const planner = spec.cascadeConfig!.plannerConfig!;
    expect(planner.customizationDiscoveryConfig).toEqual({
      hooks: { inheritUser: true, failClosedPluginPaths: [{ absolute: "/plugin" }] },
      kindEnablement: { hooks: true, skills: true },
      agents: { builtinAgentNames: ["self"] },
      skills: { inheritUser: true, skillsPaths: [{ absolute: "/skills" }] },
    });
    expect(planner.toolConfig?.mcp).toEqual({ nonBlockingTurnLoad: false });
    expect(spec.launchedMcpServers).toEqual([{ serverName: "s" }]);
  });

  it("maps new and continued conversation ids", () => {
    expect(buildStartCascadeRequest({ conversationId: "new" }).cascadeId).toBe("new");
    const continued = buildStartCascadeRequest({ baseConversationId: "old" });
    expect(continued.cascadeId).toBeUndefined();
    expect(continued.baseTrajectoryIdentifier).toEqual({ cascadeId: "old" });
  });
});

describe("AgyHubConversation", () => {
  it("reports steps, running and idle in order, and marks replayed steps", async () => {
    fake.streams.StreamAgentStateUpdates = (_b, res) => {
      fake.stateStream = res;
      fake.pushState("IDLE", [[0, response("old")]]);
    };
    const conv = await (await fake.attach()).openConversation("conv-1");
    expect(conv.replayedSteps).toHaveLength(1);

    const log: string[] = [];
    conv.on("running", (r: boolean) => log.push(`running:${r}`));
    conv.on("step", (e: AgyStepEvent) => log.push(`step:${e.stepIndex}:${e.replay}`));
    const idle = next(conv, "idle");
    fake.pushState("RUNNING", [[1, response("new")]]);
    fake.pushState("IDLE", [], false);
    fake.pushState("IDLE", [], true);
    await idle;
    expect(log).toEqual(["running:true", "step:1:false", "running:false"]);
    conv.close();
  });

  it("follows the conversation again after the stream breaks, without repeating finished steps", async () => {
    const conv = await (await fake.attach()).startConversation();
    const steps: AgyStepEvent[] = [];
    conv.on("step", (e: AgyStepEvent) => steps.push(e));
    const first = next(conv, "step");
    fake.pushState("RUNNING", [[0, response("one")]]);
    await first;
    fake.streams.StreamAgentStateUpdates = (_b, res) => {
      fake.stateStream = res;
      fake.pushState("IDLE", [[0, response("one")], [1, response("two")]]);
    };
    const idle = next(conv, "idle");
    fake.stateStream!.destroy();
    await idle;
    expect(steps.map((s) => s.stepIndex)).toEqual([0, 1]);
    conv.close();
  });

  it("answers permission prompts and reports who answered", async () => {
    const conv = await (await fake.attach()).startConversation();
    const waiting = {
      type: "CORTEX_STEP_TYPE_RUN_COMMAND",
      status: "CORTEX_STEP_STATUS_WAITING",
      requestedInteraction: {
        permission: {
          resource: { action: "command", target: "ls" },
          approvalScopeFilter: ["PERMISSION_SCOPE_ONCE"],
        },
      },
    };
    const prompt = next<AgyPermissionRequest>(conv, "permission");
    fake.pushState("RUNNING", [[3, waiting]]);
    const request = await prompt;
    expect(request).toMatchObject({ key: "traj-1:3", action: "command", target: "ls", allowedScopes: ["once"] });
    expect(conv.pendingPermissions).toEqual([request]);
    await expect(conv.respondPermission(request, { allow: true, scope: "global" })).rejects.toThrow(/not available/);

    await conv.respondPermission(request, { allow: true });
    expect(fake.callsOf("HandleCascadeUserInteraction")).toEqual([
      {
        cascadeId: "conv-1",
        interaction: {
          trajectoryId: "traj-1",
          stepIndex: 3,
          permission: { allow: true, scope: "PERMISSION_SCOPE_ONCE" },
        },
      },
    ]);
    const resolved = next<AgyInteractionResolvedEvent>(conv, "interactionResolved");
    fake.pushState("RUNNING", [[3, { ...waiting, status: "CORTEX_STEP_STATUS_DONE" }]]);
    expect(await resolved).toMatchObject({ key: "traj-1:3", answeredHere: true });
    expect(conv.pendingPermissions).toEqual([]);
    conv.close();
  });

  it("answers questions with option ids, free text and skips", async () => {
    const conv = await (await fake.attach()).startConversation();
    const questions = ["A?", "B?", "C?"].map((question) => ({ question, options: [{ id: "1", text: "x" }] }));
    const prompt = next<AgyQuestionRequest>(conv, "question");
    fake.pushState("RUNNING", [
      [0, { status: "CORTEX_STEP_STATUS_WAITING", requestedInteraction: { askQuestion: { questions } } }],
    ]);
    await conv.respondQuestion(
      await prompt,
      new QuestionHookResult({
        responses: [
          new QuestionResponse({ selectedOptionIds: ["1"] }),
          new QuestionResponse({ freeformResponse: "hi" }),
        ],
      }),
    );
    const sent = fake.callsOf("HandleCascadeUserInteraction")[0]!.interaction.askQuestion;
    expect(sent.responses).toEqual([
      { ...questions[0], selectedOptionIds: ["1"] },
      { ...questions[1], writeInResponse: "hi" },
      { ...questions[2], skipped: true },
    ]);
    conv.close();
  });

  it("sends text and media with the chosen model", async () => {
    const conv = await (await fake.attach()).startConversation({ model: "gemini-4-neon-low" });
    await conv.send("hello");
    expect(fake.callsOf("SendUserCascadeMessage")[0]).toEqual({
      cascadeId: "conv-1",
      items: [{ text: "hello" }],
      media: [],
      cascadeConfig: { plannerConfig: { planModel: "MODEL_PLACEHOLDER_M531" } },
    });
    conv.close();
  });
});

describe("AgyToolServer", () => {
  it("lists and runs tools, reports tool errors, and hides behind an unguessable path", async () => {
    const tool = { name: "add", description: "Adds", inputSchema: { type: "object" } };
    const server = new AgyToolServer([tool], async (_name, args) => {
      if (args.a === undefined) throw new Error("a is missing");
      return { sum: Number(args.a) + Number(args.b) };
    });
    await server.start();
    try {
      const url = server.spec.serverUrl!;
      const post = async (body: object) =>
        await fetch(url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", ...body }) });
      const rpc = async (method: string, params?: object) =>
        (await (await post({ id: 1, method, params })).json()) as any;
      expect((await rpc("initialize", { protocolVersion: "x" })).result.protocolVersion).toBe("x");
      expect((await rpc("tools/list")).result.tools).toEqual([tool]);
      expect((await rpc("tools/call", { name: "add", arguments: { a: 1, b: 2 } })).result).toEqual({
        content: [{ type: "text", text: '{"sum":3}' }],
      });
      expect((await rpc("tools/call", { name: "add" })).result).toMatchObject({ isError: true });
      expect((await rpc("nope")).error.code).toBe(-32601);
      expect((await post({ method: "notifications/initialized" })).status).toBe(202);
      expect((await fetch(new URL("/mcp/guess", url), { method: "POST", body: "{}" })).status).toBe(404);
    } finally {
      server.close();
    }
  });
});

describe("agyToSdkToolCall", () => {
  const context = { customServerName: "app_1", mcpServerNames: ["db", "db_two"], cwd: "/work" };
  it("maps built-in, custom and MCP tool names", () => {
    expect(agyToSdkToolCall({ name: "read_file", args: { Path: "a.txt" } }, context)).toMatchObject({
      name: "view_file",
      canonicalPath: "/work/a.txt",
      serverName: null,
    });
    expect(
      agyToSdkToolCall({ name: "mcp_app_1_find", args: { q: 1, toolSummary: "s" } }, context),
    ).toMatchObject({ name: "find", args: { q: 1 }, serverName: null });
    expect(agyToSdkToolCall({ name: "mcp_db_two_query" }, context)).toMatchObject({
      name: "query",
      serverName: "db_two",
    });
    expect(
      agyToSdkToolCall(
        { name: "call_mcp_tool", args: { ServerName: "db", ToolName: "query", Arguments: '{"x":1}' } },
        context,
      ),
    ).toMatchObject({ name: "query", serverName: "db", args: { x: 1 } });
  });
});

describe("Agent with AgyHubAgentConfig", () => {
  const lookup = defineTool({
    name: "lookup",
    description: "Finds a person",
    parameters: z.object({ name: z.string() }),
    execute: async ({ name }) => `${name} is here`,
  });

  /** Runs `script` when the agent sends a message, then ends the turn with `answer`. */
  function onTurn(script: () => Promise<void>, answer = "done"): void {
    fake.unary.SendUserCascadeMessage = () => {
      void (async () => {
        fake.pushState("RUNNING");
        await script();
        fake.pushState("RUNNING", [[9, response(answer)]]);
        fake.pushState("IDLE");
      })();
      return {};
    };
  }

  it("applies policies and argument changes through agy's hooks", async () => {
    const results: Array<Record<string, any>> = [];
    const after: string[] = [];
    const agent = await new Agent(
      new AgyHubAgentConfig({
        hub: await fake.attach(),
        workspaces: ["/work"],
        tools: [lookup],
        policies: [policy.deny("run_command"), policy.allow("*")],
        hooks: [
          hooks.preToolCallDecide((call) =>
            call.name === "lookup"
              ? new HookResult({ allow: true, modifiedArgs: { name: "Grace" } })
              : new HookResult({ allow: true }),
          ),
          hooks.postToolCall((result) => void after.push(`${result.name}:${String(result.result)}`)),
        ],
      }),
    ).start();
    const customName = `mcp_${fake.callsOf("StartCascade")[0]!.customAgentSpec.launchedMcpServers[0].serverName}_lookup`;
    onTurn(async () => {
      const pre = async (id: string, name: string, args: object) =>
        results.push(await fake.runHook("PreToolUse", { stepIdx: 1, cwd: "/work", toolCall: { id, name, args } }));
      await pre("1", "run_command", { CommandLine: "ls" });
      await pre("2", "read_file", { Path: "a" });
      await pre("3", customName, { name: "Ada" });
      await fake.runHook("PostToolUse", { toolCall: { id: "2", name: "read_file" }, result: "text" });
      // A refused call has no result to report.
      results.push(await fake.runHook("PostToolUse", { toolCall: { id: "1", name: "run_command" }, result: "x" }));
    });
    const res = await agent.chat("go");
    expect(await res.text()).toBe("done");
    expect(results[0]).toMatchObject({ code: 0, output: { decision: "deny" } });
    expect(results[1]).toMatchObject({ code: 0, output: { decision: "allow" } });
    expect(results[2]!.output).toEqual({ decision: "allow", overwrite: { name: "Grace" } });
    expect(results[3]).toEqual({ code: 0, output: {} });
    expect(after).toEqual(["view_file:text"]);
    await agent.close();
  });

  it("gives access to the hub conversation of an agent", async () => {
    const hub = await fake.attach();
    const agent = await new Agent(new AgyHubAgentConfig({ hub })).start();
    const { hubConversation } = agent.conversation.connection as AgyHubConnection;
    expect(hubConversation?.hub).toBe(hub);
    expect(hubConversation?.id).toBe(agent.conversationId);
    await agent.close();
  });

  it("offers only the enabled tools and deletes its plugin directory on close", async () => {
    const agent = await new Agent(
      new AgyHubAgentConfig({ hub: await fake.attach(), capabilities: { enabledTools: ["view_file"] } as any }),
    ).start();
    const spec = fake.callsOf("StartCascade")[0]!.customAgentSpec;
    expect(spec.customAgent.toolNames).toEqual(["send_message", "read_file"]);
    const { failClosedPluginPaths } = spec.cascadeConfig.plannerConfig.customizationDiscoveryConfig.hooks;
    const dir = failClosedPluginPaths[0].absolute;
    expect(existsSync(dir)).toBe(true);
    await agent.close();
    expect(existsSync(dir)).toBe(false);
  });

  it("accepts the old name of the subagent tool in tool filters", async () => {
    const hub = await fake.attach();
    for (const capabilities of [{ enabledTools: ["start_subagent"] }, { disabledTools: ["start_subagent"] }]) {
      await (await new Agent(new AgyHubAgentConfig({ hub, capabilities: capabilities as any })).start()).close();
    }
    const [enabled, disabled] = fake.callsOf("StartCascade").map((c) => c.customAgentSpec.customAgent.toolNames);
    expect(enabled).toEqual(["send_message", "invoke_subagent"]);
    expect(disabled).toContain("run_command");
    expect(disabled).not.toContain("invoke_subagent");
  });

  it("turns an agy error step into a failed turn, unless agy recovered", async () => {
    const agent = await new Agent(new AgyHubAgentConfig({ hub: await fake.attach() })).start();
    const error = {
      type: "CORTEX_STEP_TYPE_ERROR_MESSAGE",
      status: "CORTEX_STEP_STATUS_DONE",
      errorMessage: { error: { shortError: "model overloaded" } },
    };
    onTurn(async () => fake.pushState("RUNNING", [[2, error]]), "recovered");
    expect(await (await agent.chat("a")).text()).toBe("recovered");

    fake.unary.SendUserCascadeMessage = () => {
      fake.pushState("RUNNING", [[10, error]]);
      fake.pushState("IDLE");
      return {};
    };
    const failed = (async () => await (await agent.chat("b")).text())();
    await expect(failed).rejects.toThrow(AntigravityExecutionError);
    await expect(failed).rejects.toThrow("model overloaded");
    await agent.close();
  });

  it("counts cached tokens as part of the prompt", async () => {
    const agent = await new Agent(new AgyHubAgentConfig({ hub: await fake.attach() })).start();
    const modelUsage = {
      inputTokens: "100",
      cacheReadTokens: "900",
      outputTokens: "50",
      thinkingOutputTokens: "20",
      responseOutputTokens: "30",
    };
    onTurn(async () => fake.pushState("RUNNING", [[1, response("x", "DONE", { metadata: { modelUsage } })]]));
    await (await agent.chat("a")).text();
    expect(agent.conversation.totalUsage).toMatchObject({
      promptTokenCount: 1000,
      cachedContentTokenCount: 900,
      candidatesTokenCount: 30,
      thoughtsTokenCount: 20,
      totalTokenCount: 1050,
    });
    await agent.close();
  });

  it("refuses settings that agy cannot apply", async () => {
    const config = new AgyHubAgentConfig({ hub: await fake.attach(), saveDir: "/x" });
    await expect(new Agent(config).start()).rejects.toThrow(/does not support: saveDir/);
  });
});
