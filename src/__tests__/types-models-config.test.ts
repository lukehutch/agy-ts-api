import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AgentBehavior,
  Audio,
  BudgetConfig,
  BudgetScope,
  BuiltinTools,
  BuiltinToolSets,
  CapabilitiesConfig,
  ChatResponse,
  CompactionConfig,
  DEFAULT_IMAGE_GENERATION_MODEL,
  DEFAULT_MODEL,
  Document,
  GeminiAPIEndpoint,
  GeminiModelOptions,
  Image,
  LiteRTAgentConfig,
  LiteRTBackend,
  LocalAgentConfig,
  LocalOpenAIAgentConfig,
  McpStdioServer,
  ModelTarget,
  ModelType,
  RetryConfig,
  ServiceTier,
  SessionContinuationMode,
  StopDecision,
  StopHookResult,
  SubagentCapabilities,
  SubagentConfig,
  SubagentInheritSkillsConfig,
  SubagentOverrideSkillsConfig,
  SubagentSkillsConfig,
  Text,
  ThinkingLevel,
  Thought,
  ToolCall,
  UsageMetadata,
  VertexEndpoint,
  Video,
  fromBytes,
  fromFile,
  policy,
} from "../index.js";
import {
  normalizeWirePath,
  normalizeWorkspacePaths,
  resolveActiveTools,
} from "../connections/connection.js";

describe("models & endpoints", () => {
  it("validates GeminiModelOptions maxOutputTokens range", () => {
    const opts = new GeminiModelOptions({
      thinkingLevel: ThinkingLevel.EXTRA_HIGH,
      serviceTier: ServiceTier.PRIORITY,
      maxOutputTokens: 8192,
    });
    expect(opts.hasAnyOption()).toBe(true);
    expect(() => new GeminiModelOptions({ maxOutputTokens: 0 })).toThrow();
    expect(() => new GeminiModelOptions({ maxOutputTokens: -1 })).toThrow();
  });

  it("validates GeminiAPIEndpoint with apiKey, env, or custom baseUrl", () => {
    const prev = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    try {
      expect(() => new GeminiAPIEndpoint().validateEndpoint()).toThrow(/API key/i);
      expect(() => new GeminiAPIEndpoint({ apiKey: "k" }).validateEndpoint()).not.toThrow();
      expect(() =>
        new GeminiAPIEndpoint({ baseUrl: "https://proxy.local" }).validateEndpoint(),
      ).not.toThrow();
    } finally {
      if (prev !== undefined) process.env.GEMINI_API_KEY = prev;
    }
  });

  it("enforces VertexEndpoint mutual exclusivity between Express Mode and Standard Mode", () => {
    const prevProj = process.env.GOOGLE_CLOUD_PROJECT;
    const prevLoc = process.env.GOOGLE_CLOUD_LOCATION;
    process.env.GOOGLE_CLOUD_PROJECT = "ambient-proj";
    process.env.GOOGLE_CLOUD_LOCATION = "us-central1";
    try {
      // Express Mode ignores ambient project/location
      const express = new VertexEndpoint({ apiKey: "v-key" });
      expect(express.project).toBeNull();
      expect(express.location).toBeNull();
      expect(() => express.validateEndpoint()).not.toThrow();

      // Standard Mode inherits ambient env
      const std = new VertexEndpoint();
      expect(std.project).toBe("ambient-proj");
      expect(std.location).toBe("us-central1");
      expect(() => std.validateEndpoint()).not.toThrow();

      // Explicit conflict throws
      expect(() =>
        new VertexEndpoint({ apiKey: "v-key", project: "p", location: "us-central1" }).validateEndpoint(),
      ).toThrow(/Cannot specify both/);

      // Custom baseUrl skips ambient project/location
      const gw = new VertexEndpoint({ baseUrl: "https://gw.internal" });
      expect(gw.project).toBeNull();
      expect(() => gw.validateEndpoint()).not.toThrow();
    } finally {
      if (prevProj === undefined) delete process.env.GOOGLE_CLOUD_PROJECT;
      else process.env.GOOGLE_CLOUD_PROJECT = prevProj;
      if (prevLoc === undefined) delete process.env.GOOGLE_CLOUD_LOCATION;
      else process.env.GOOGLE_CLOUD_LOCATION = prevLoc;
    }
  });
});

describe("types, BuiltinTools, UsageMetadata, Multimodal, ChatResponse", () => {
  it("normalizes deprecated start_subagent unless MCP serverName is set", () => {
    const builtinCall = new ToolCall({ name: "start_subagent" });
    expect(builtinCall.name).toBe(BuiltinTools.INVOKE_SUBAGENT);

    const mcpCall = new ToolCall({ name: "start_subagent", serverName: "custom_mcp" });
    expect(mcpCall.name).toBe("start_subagent");
  });

  it("enforces CapabilitiesConfig and SubagentCapabilities invariants", () => {
    expect(
      () =>
        new CapabilitiesConfig({
          enabledTools: [BuiltinTools.VIEW_FILE],
          disabledTools: [BuiltinTools.RUN_COMMAND],
        }),
    ).toThrow(/mutually exclusive/);

    expect(
      () =>
        new CapabilitiesConfig({
          enableSubagents: false,
          maxSubagentDepth: 2,
        }),
    ).toThrow(/maxSubagentDepth/);

    const active = resolveActiveTools(
      new CapabilitiesConfig({ disabledTools: [BuiltinTools.GENERATE_IMAGE] }),
    );
    expect(active.has(BuiltinTools.VIEW_FILE)).toBe(true);
    expect(active.has(BuiltinTools.GENERATE_IMAGE)).toBe(false);
    expect(active.has(BuiltinTools.ASK_QUESTION)).toBe(false);
    expect(active.has(BuiltinTools.LIST_DIR)).toBe(false);
  });

  it("supports UsageMetadata arithmetic and mixed ServiceTier fallback", () => {
    const a = new UsageMetadata({
      promptTokenCount: 100,
      candidatesTokenCount: 50,
      thoughtsTokenCount: 25,
      totalTokenCount: 175,
      serviceTier: ServiceTier.PRIORITY,
    });
    const b = new UsageMetadata({
      promptTokenCount: 200,
      candidatesTokenCount: 100,
      totalTokenCount: 300,
      serviceTier: ServiceTier.FLEX,
    });

    const sum = UsageMetadata.sum([a, b]);
    expect(sum.promptTokenCount).toBe(300);
    expect(sum.candidatesTokenCount).toBe(150);
    expect(sum.thoughtsTokenCount).toBe(25);
    expect(sum.totalTokenCount).toBe(475);
    expect(sum.serviceTier).toBe(ServiceTier.STANDARD);

    const diff = sum.sub(a);
    expect(diff.promptTokenCount).toBe(200);
    expect(diff.totalTokenCount).toBe(300);

    const scaled = a.mul(2);
    expect(scaled.totalTokenCount).toBe(350);
    expect(() => a.mul(-1)).toThrow();
  });

  it("validates multimodal MIME types and fromFile/fromBytes resolution", () => {
    const img = fromBytes(Buffer.from([1, 2, 3]), " IMAGE/PNG ", "avatar");
    expect(img).toBeInstanceOf(Image);
    expect(img.mimeType).toBe("image/png");
    expect(img.description).toBe("avatar");

    expect(fromBytes(Buffer.from("hi"), "text/plain")).toBeInstanceOf(Document);
    expect(fromBytes(Buffer.from([0, 1]), "audio/wav")).toBeInstanceOf(Audio);
    expect(fromBytes(Buffer.from([0, 1]), "video/mp4")).toBeInstanceOf(Video);
    expect(() => fromBytes(Buffer.from([0]), "application/x-unknown")).toThrow(/Unsupported MIME/);

    const tmpFile = path.join(os.tmpdir(), `agy-test-${Date.now()}.txt`);
    fs.writeFileSync(tmpFile, "hello world");
    try {
      const doc = fromFile(tmpFile);
      expect(doc).toBeInstanceOf(Document);
      expect(Buffer.from(doc.data).toString("utf8")).toBe("hello world");
    } finally {
      fs.unlinkSync(tmpFile);
    }
  });

  it("supports concurrent independent cursors on ChatResponse", async () => {
    async function* stream() {
      yield new Thought({ stepIndex: 1, text: "thinking..." });
      yield new ToolCall({ id: "t1", name: "view_file", args: { path: "a.ts" } });
      yield new Text({ stepIndex: 2, text: "Hello " });
      yield new Text({ stepIndex: 2, text: "world!" });
    }

    const resp = new ChatResponse(stream());
    const [textRes, thoughtsRes, toolsRes] = await Promise.all([
      resp.text(),
      (async () => {
        const out: string[] = [];
        for await (const th of resp.thoughts) out.push(th);
        return out;
      })(),
      (async () => {
        const out: ToolCall[] = [];
        for await (const tc of resp.toolCalls) out.push(tc);
        return out;
      })(),
    ]);

    expect(textRes).toBe("Hello world!");
    expect(thoughtsRes).toEqual(["thinking..."]);
    expect(toolsRes.map((t) => t.name)).toEqual(["view_file"]);

    // Subsequent cursor replays buffer cleanly
    const replay: string[] = [];
    for await (const delta of resp) replay.push(delta);
    expect(replay).toEqual(["Hello ", "world!"]);
  });

  it("validates StopHookResult, BudgetConfig, RetryConfig, McpStdioServer", () => {
    expect(() => new StopHookResult({ decision: StopDecision.CONTINUE, reason: "   " })).toThrow();
    const ok = new StopHookResult({ decision: StopDecision.CONTINUE, reason: "Keep going" });
    expect(ok.decision).toBe(StopDecision.CONTINUE);

    const budget = new BudgetConfig({ maxModelCalls: 10, scope: BudgetScope.FORWARD_LOOKING });
    expect(budget.maxModelCalls).toBe(10);
    expect(() => new BudgetConfig({ maxModelCalls: 0 })).toThrow();

    const bench = RetryConfig.benchmark();
    expect(bench.apiRetry?.initialSleepDurationMs).toBe(1000);

    expect(() => new McpStdioServer({ name: "bad name!", command: "node" })).toThrow();
    const mcp = new McpStdioServer({ name: "good_mcp-1", command: "node", args: ["srv.js"] });
    expect(mcp.type).toBe("stdio");
  });
});

describe("AgentConfig presets, path normalization, Local/OpenAI/LiteRT configs", () => {
  it("normalizes file:// and cns:// wire paths", () => {
    expect(normalizeWirePath("file:///tmp/a/../b.txt")).toBe("/tmp/b.txt");
    expect(normalizeWirePath("cns://el-d/home/user/doc.md")).toBe("/cns/el-d/home/user/doc.md");
    expect(normalizeWorkspacePaths(null, { defaultToCwd: true })).toEqual([process.cwd()]);
  });

  it("merges models with priority Explicit > Shorthand > Default and supports .eval() & .lightweight()", () => {
    const schema = z.object({ answer: z.string(), score: z.number().int() });
    const cfg = new LocalAgentConfig({
      apiKey: "test-key",
      model: "gemini-4-neon",
      responseSchema: schema,
      conversationId: "a".repeat(32),
      sessionContinuationMode: SessionContinuationMode.RESUME,
      subagents: [
        new SubagentConfig({
          name: "researcher",
          description: "Researches code",
          capabilities: new SubagentCapabilities({ enabledTools: BuiltinToolSets.readOnly() }),
          skillsConfig: new SubagentSkillsConfig({
            inheritConfig: new SubagentInheritSkillsConfig({ skillNames: ["s1"] }),
          }),
        }),
      ],
    });

    expect(cfg.models.map((m) => m.name)).toEqual([
      "gemini-4-neon",
      DEFAULT_IMAGE_GENERATION_MODEL,
    ]);
    expect(JSON.parse(cfg.responseSchema!)).toMatchObject({
      type: "object",
      required: ["answer", "score"],
    });

    const evalCfg = cfg.eval(ThinkingLevel.HIGH);
    expect(evalCfg.capabilities.enableSubagents).toBe(false);
    expect(evalCfg.capabilities.runCommandConfig?.enableDaemons).toBe(true);
    expect(
      (evalCfg.models[0]!.endpoint as GeminiAPIEndpoint).options?.thinkingLevel,
    ).toBe(ThinkingLevel.HIGH);

    const lightCfg = cfg.lightweight();
    expect(lightCfg.capabilities.agentBehavior).toBe(AgentBehavior.MINIMAL);
    expect(lightCfg.capabilities.enabledTools).toEqual(BuiltinToolSets.minimal());
    expect(lightCfg.compactionConfig?.tokenThreshold).toBe(65536);

    // Default model fallback when no shorthand specified
    const defaultCfg = new LocalAgentConfig({ apiKey: "test-key" });
    expect(defaultCfg.models[0]!.name).toBe(DEFAULT_MODEL);
  });

  it("applies LiteRT lightweight presets with 40960 compaction threshold and validates configs", () => {
    const litert = new LiteRTAgentConfig({
      modelPath: "/models/gemma4.litertlm",
      backend: "cpu",
    });
    expect(litert.backend).toBe(LiteRTBackend.CPU);
    expect(litert.capabilities.agentBehavior).toBe(AgentBehavior.MINIMAL);
    expect(litert.compactionConfig?.tokenThreshold).toBe(40960);

    const openai = new LocalOpenAIAgentConfig({
      model: new ModelTarget({ name: "gemma4:26b" }),
      baseUrl: "http://localhost:11434/v1",
    }).lightweight();
    expect(openai.compactionConfig?.tokenThreshold).toBe(65536);

    expect(
      () =>
        new LocalAgentConfig({
          apiKey: "k",
          skillsPaths: ["/a"],
          inlineSkills: [{ name: "s", description: "d", content: "c" }],
        }),
    ).toThrow(/combining inlineSkills and skillsPaths/);

    expect(
      () =>
        new LocalAgentConfig({
          apiKey: "k",
          sessionContinuationMode: SessionContinuationMode.RESUME,
        }),
    ).toThrow(/conversationId must be specified/);

    expect(() => new SubagentOverrideSkillsConfig({})).toThrow(/at least one/);
  });

  it("rejects duplicate custom tool names with distinct callables", () => {
    const fn1 = () => "a";
    const fn2 = () => "b";
    Object.defineProperty(fn1, "name", { value: "dup_tool" });
    Object.defineProperty(fn2, "name", { value: "dup_tool" });

    const cfg = new LocalAgentConfig({
      apiKey: "k",
      tools: [fn1],
      subagents: [{ name: "sub", description: "d", tools: [fn2] }],
      policies: [policy.allowAll()],
    });
    expect(() => cfg._getAllCustomTools()).toThrow(/Duplicate custom tool name/);
  });
});
