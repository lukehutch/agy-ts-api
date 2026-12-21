import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  BuiltinTools,
  HookResult,
  McpStdioServer,
  Step,
  StepStatus,
  StepType,
  StopArgs,
  StopDecision,
  StopHookResult,
  ToolCall,
  ToolResult,
  beta,
  defineTool,
  hooks,
  policy,
  tools,
  triggers,
  utils,
} from "../index.js";
import { toPolicyConfigProto } from "../hooks/policy.js";
import { normalizeSchema } from "../tools/schema-utils.js";

describe("StateStore & HookRunner", () => {
  it("supports hierarchical StateStore lookup and non-mutating child updates", async () => {
    const session = new hooks.SessionContext();
    session.setState("count", 1);

    const turn = new hooks.TurnContext(session);
    expect(turn.getState("count")).toBe(1);

    const updated = turn.updateState("count", (v: number) => v + 5, 0);
    expect(updated).toBe(6);
    expect(turn.getState("count")).toBe(6);
    expect(session.getState("count")).toBe(1); // parent untouched

    const seq: number[] = [];
    await Promise.all([
      session.withLock(async () => {
        await new Promise((r) => setTimeout(r, 15));
        seq.push(1);
      }),
      session.withLock(async () => {
        seq.push(2);
      }),
    ]);
    expect(seq).toEqual([1, 2]);
  });

  it("chains modifiedArgs across PreToolCallDecideHooks and short-circuits StopHook", async () => {
    const runner = new hooks.HookRunner([
      hooks.preToolCallDecide(() => new HookResult({ allow: true, modifiedArgs: { a: 1 } })),
      hooks.preToolCallDecide((tc) =>
        new HookResult({ allow: true, modifiedArgs: { b: Number(tc.args.a) + 1 } }),
      ),
      hooks.stop(() => new StopHookResult({ decision: StopDecision.ALLOW_STOP })),
      hooks.stop(() => new StopHookResult({ decision: StopDecision.CONTINUE, reason: "Verify tests" })),
      hooks.onToolError((err) => `Recovered: ${err.message}`),
    ]);

    const turnCtx = new hooks.TurnContext(runner.sessionContext);
    const [res, finalCall] = await runner.dispatchPreToolCall(
      turnCtx,
      new ToolCall({ name: "my_tool", args: { x: 0 } }),
    );
    expect(res.allow).toBe(true);
    expect(res.modifiedArgs).toEqual({ x: 0, a: 1, b: 2 });
    expect(finalCall.args).toEqual({ x: 0, a: 1, b: 2 });

    const stopRes = await runner.dispatchStop(turnCtx, new StopArgs({ responseText: "done" }));
    expect(stopRes.decision).toBe(StopDecision.CONTINUE);
    expect(stopRes.reason).toBe("Verify tests");

    const opCtx = new hooks.OperationContext(turnCtx);
    const [errHookRes, customMsg] = await runner.dispatchOnToolError(opCtx, new Error("boom"));
    expect(errHookRes.allow).toBe(true);
    expect(customMsg).toBe("Recovered: boom");
  });
});

describe("Policy system & ProtoJSON serialization", () => {
  it("enforces specificity and safety precedence and MCP fail-closed checks", async () => {
    const mcp = new McpStdioServer({ name: "gh", command: "gh-mcp" });
    const rules = [
      policy.allowAll(),
      policy.deny("run_command", {
        when: (args) => String(args.CommandLine ?? "").includes("rm "),
        reason: "No rm allowed",
      }),
      policy.allow(mcp, ["list_issues"]),
      policy.deny(mcp),
    ];

    expect(() => policy.enforce(rules)).toThrow(/mcpServers/);

    const hook = policy.enforce(rules, { mcpServers: [mcp] });
    const ctx = new hooks.SessionContext();

    const r1 = await hook.run(
      ctx,
      new ToolCall({ name: "run_command", args: { CommandLine: "rm -rf /tmp/x" } }),
    );
    expect(r1.allow).toBe(false);
    expect(r1.message).toBe("No rm allowed");

    const r2 = await hook.run(
      ctx,
      new ToolCall({ name: "run_command", args: { CommandLine: "echo hi" } }),
    );
    expect(r2.allow).toBe(true);

    const r3 = await hook.run(ctx, new ToolCall({ name: "list_issues", serverName: "gh" }));
    expect(r3.allow).toBe(true);

    const r4 = await hook.run(ctx, new ToolCall({ name: "delete_repo", serverName: "gh" }));
    expect(r4.allow).toBe(false);
  });

  it("serializes static vs dynamic policies and autoPolicy into PolicyConfig wire format", () => {
    const { policyConfig, dynamicPolicyMap } = toPolicyConfigProto([
      policy.allowAll(),
      policy.deny("run_command", { when: () => true, name: "dyn_deny" }),
      policy.auto({ model: "gemini-4-hydrogen", handler: () => true }),
    ]);

    expect(policyConfig.workspaceContainment).toBe("WORKSPACE_CONTAINMENT_DISABLED");
    expect(policyConfig.autoConfig).toEqual({ enabled: true, model: "gemini-4-hydrogen" });
    expect(dynamicPolicyMap.has("auto")).toBe(true);
    expect(dynamicPolicyMap.has("rule_1")).toBe(true);

    expect(() => toPolicyConfigProto([policy.auto(), policy.auto()])).toThrow(/Multiple AutoPolicy/);
  });
});

describe("ToolRunner, defineTool, normalizeSchema", () => {
  it("normalizes uppercase GenAI schema types and snake_case keywords", () => {
    const normalized = normalizeSchema({
      type: "OBJECT",
      additional_properties: false,
      properties: {
        status: { type: "STRING", enum: ["OPEN", "CLOSED"], min_length: 1 },
        items: { type: "ARRAY", min_items: 2, items: { type: "INTEGER" } },
      },
    });
    expect(normalized).toEqual({
      type: "object",
      additionalProperties: false,
      properties: {
        status: { type: "string", enum: ["OPEN", "CLOSED"], minLength: 1 },
        items: { type: "array", minItems: 2, items: { type: "integer" } },
      },
    });
  });

  it("injects ToolContext and validates Zod parameters in ToolRunner", async () => {
    const tool = defineTool({
      name: "record_note",
      description: "Saves a note in tool context.",
      parameters: z.object({ note: z.string().min(1) }),
      execute: async ({ note }, ctx) => {
        ctx?.setState("last_note", note);
        return { saved: note, conv: ctx?.conversationId };
      },
    });

    const runner = new tools.ToolRunner([tool]);
    const ctx = new tools.ToolContext({ conversationId: "conv-123" });
    runner.setContext(ctx);

    const results = await runner.processToolCalls([
      new ToolCall({ id: "c1", name: "record_note", args: { note: "hello" } }),
      new ToolCall({ id: "c2", name: "missing_tool", args: {} }),
    ]);

    expect(results[0]!.error).toBeNull();
    expect(results[0]!.result).toEqual({ saved: "hello", conv: "conv-123" });
    expect(ctx.getState("last_note")).toBe("hello");
    expect(results[1]!.error).toContain("Unknown tool");
  });
});

describe("Triggers (every, onFileChange, TriggerRunner)", () => {
  it("runs periodic triggers and stops cleanly", async () => {
    const received: string[] = [];
    const trig = triggers.every(0.02, async (ctx) => {
      await ctx.send(`tick-${received.length + 1}`);
    });
    const runner = new triggers.TriggerRunner([trig], {
      async sendTriggerNotification(content: string) {
        received.push(content);
      },
    });

    await runner.start();
    await new Promise((r) => setTimeout(r, 75));
    await runner.stop();
    expect(received.length).toBeGreaterThanOrEqual(2);
    expect(runner.isRunning).toBe(false);
  });

  it("detects filesystem changes with onFileChange", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-watch-"));
    const observed: triggers.FileChange[] = [];
    const trig = triggers.onFileChange(
      tmpDir,
      async (_ctx, changes) => {
        observed.push(...changes);
      },
      { debounceMs: 20 },
    );

    const runner = new triggers.TriggerRunner([trig], {
      async sendTriggerNotification() {},
    });

    try {
      await runner.start();
      await new Promise((r) => setTimeout(r, 40));
      const f = path.join(tmpDir, "hello.txt");
      fs.writeFileSync(f, "v1");
      await new Promise((r) => setTimeout(r, 120));
      expect(observed.some((c) => c.path.endsWith("hello.txt"))).toBe(true);
    } finally {
      await runner.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Beta Workflows & OTel hooks", () => {
  it("validates and rewrites workflow definitions", () => {
    const wf = beta.workflows.define({
      name: "audit",
      description: "Audit modules",
      source: `
beta.workflows.phase("Scan")
async def helper(m):
    return m
res = await workflows.parallel(["a", "b"], helper)
workflows.log(res)
`,
    });
    expect(wf.source).toContain('phase("Scan")');
    expect(wf.source).toContain('await parallel(["a", "b"], helper)');
    expect(wf.source).toContain("log(res)");

    expect(() =>
      beta.workflows.define({ name: "bad1", source: 'print("nope")' }),
    ).toThrow(/print\(\)/);
    expect(() =>
      beta.workflows.define({ name: "bad2", source: "return 42" }),
    ).toThrow(/return\/yield/);
    expect(() =>
      beta.workflows.define({ name: "bad3", source: "def g():\n  yield 1" }),
    ).toThrow(/return\/yield/);
  });

  it("records OTel session, turn, step, and tool spans", async () => {
    const started: string[] = [];
    const ended: string[] = [];
    const tracer: utils.OTelTracerLike = {
      startSpan(name) {
        started.push(name);
        let rec = true;
        return {
          setAttribute() {},
          setStatus() {},
          recordException() {},
          isRecording: () => rec,
          end() {
            rec = false;
            ended.push(name);
          },
        };
      },
    };

    const runner = new hooks.HookRunner(utils.getOtelHooks("DemoAgent", tracer));
    await runner.dispatchSessionStart();
    const [, turnCtx] = await runner.dispatchPreTurn("hello");
    const step = new Step({
      id: "traj1:0",
      stepIndex: 0,
      trajectoryId: "traj1",
      type: StepType.TOOL_CALL,
      status: StepStatus.ACTIVE,
    });
    await runner.dispatchPreStep(turnCtx, step);
    const [, , opCtx] = await runner.dispatchPreToolCall(
      turnCtx,
      new ToolCall({ id: "traj1:0", name: BuiltinTools.VIEW_FILE }),
    );
    await runner.dispatchPostToolCall(opCtx, new ToolResult({ name: BuiltinTools.VIEW_FILE }));
    await runner.dispatchPostStep(turnCtx, step.clone({ status: StepStatus.DONE }));
    await runner.dispatchPostTurn(turnCtx, "done");
    await runner.dispatchSessionEnd();

    expect(started).toEqual([
      "antigravity.session",
      "invoke_agent DemoAgent",
      "antigravity.step.0",
      "execute_tool view_file",
    ]);
    expect(ended).toEqual([
      "execute_tool view_file",
      "antigravity.step.0",
      "invoke_agent DemoAgent",
      "antigravity.session",
    ]);
  });
});
