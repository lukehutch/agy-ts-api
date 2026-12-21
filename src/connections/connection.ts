/**
 * Base interfaces for connections, strategies, and `AgentConfig`.
 *
 * Port of `google.antigravity.connections.connection` (v0.1.24).
 */

import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  BudgetConfig,
  BudgetConfigInit,
  BuiltinTools,
  BuiltinToolSets,
  CapabilitiesConfig,
  CapabilitiesConfigInit,
  CompactionConfig,
  Content,
  GeminiAPIEndpoint,
  GeminiModelOptions,
  InlineSkill,
  InlineSkillInit,
  McpServerConfig,
  ModelTarget,
  ModelType,
  RetryConfig,
  RetryConfigInit,
  RunCommandConfig,
  SandboxStatus,
  SessionContinuationMode,
  Step,
  StopReason,
  SubagentCapabilities,
  SubagentConfig,
  SubagentConfigInit,
  SystemInstructions,
  ThinkingLevel,
  ToolResult,
  UsageMetadata,
  VertexEndpoint,
  AgentBehavior,
} from "../types.js";
import type { Hook } from "../hooks/hooks.js";
import type { HookRunner } from "../hooks/hook-runner.js";
import {
  Policy,
  PolicyOrList,
  allowAll,
  flattenPolicies,
} from "../hooks/policy.js";
import { isZodSchema, zodToJsonSchema } from "../tools/schema-utils.js";
import {
  RegisteredTool,
  ToolRunner,
  getToolName,
  isRegisteredTool,
} from "../tools/tool-runner.js";
import type { Trigger } from "../triggers/triggers.js";

// =============================================================================
// Path Normalization Utilities
// =============================================================================

/**
 * Normalizes a native filesystem path and collapses redundant leading double
 * slashes on POSIX platforms (which `path.normalize` may preserve).
 */
function normNativePath(p: string): string {
  const normalized = path.normalize(p);
  if (path.sep === "/" && normalized.startsWith("//")) {
    return "/" + normalized.replace(/^\/+/, "");
  }
  return normalized;
}

/**
 * Normalizes a wire-level path or URI into a canonical local/CNS path string.
 *
 * - `file://` URIs are decoded to native filesystem paths.
 * - `cns://` URIs are converted to normalized `/cns/...` POSIX paths.
 * - Plain paths without a URI scheme are normalized natively.
 * - Other URI schemes (e.g., `http://`, `gs://`) are returned unchanged.
 *
 * @param rawPath - Raw path or URI string from wire messages or user config.
 * @returns Normalized path string (or empty string if `rawPath` is empty).
 */
export function normalizeWirePath(rawPath: string): string {
  if (!rawPath) return rawPath;
  if (rawPath.startsWith("file://")) {
    try {
      return normNativePath(fileURLToPath(rawPath));
    } catch {
      const stripped = rawPath.slice("file://".length);
      return normNativePath(decodeURIComponent(stripped));
    }
  }
  if (rawPath.startsWith("cns://")) {
    const rest = decodeURIComponent(rawPath.slice("cns://".length));
    const normalizedSub = path.posix.normalize("/" + rest.replace(/^\/+/, ""));
    return normalizedSub === "/" ? "/cns" : `/cns${normalizedSub}`;
  }
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(rawPath);
  if (!schemeMatch) {
    return normNativePath(rawPath);
  }
  return rawPath;
}

/**
 * Normalizes a workspace path into an absolute filesystem path, `/cns/...`
 * path, or preserved non-file URI.
 *
 * Expands leading `~`, `~/`, and `~\` to `os.homedir()` and resolves relative
 * local paths against `process.cwd()`.
 *
 * @param rawPath - Raw workspace path or URI.
 * @returns Normalized workspace path (or `""` if `rawPath` is empty).
 */
export function normalizeWorkspacePath(rawPath: string): string {
  if (!rawPath) return "";
  const normalized = normalizeWirePath(rawPath);
  if (normalized.startsWith("/cns/")) {
    return normalized;
  }
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(normalized);
  if (!schemeMatch) {
    const expanded =
      normalized === "~"
        ? os.homedir()
        : normalized.startsWith("~/") || normalized.startsWith("~\\")
          ? path.join(os.homedir(), normalized.slice(2))
          : normalized;
    return path.resolve(expanded);
  }
  return normalized;
}

/**
 * Normalizes a workspace configuration value (single path, array of paths, or
 * nullish) into an array of canonical workspace paths.
 *
 * @param workspaces - Single workspace path, array of paths, or `null`/`undefined`.
 * @param options - Optional behavior flags (`defaultToCwd` falls back to `[process.cwd()]` when unset).
 * @returns Normalized list of workspace paths.
 * @throws {Error} If `workspaces` is neither nullish, a string, nor an array.
 */
export function normalizeWorkspacePaths(
  workspaces: readonly string[] | string | null | undefined,
  options?: { defaultToCwd?: boolean },
): string[] {
  if (workspaces === null || workspaces === undefined) {
    return options?.defaultToCwd ? [process.cwd()] : [];
  }
  if (typeof workspaces === "string") {
    return [normalizeWorkspacePath(workspaces)];
  }
  if (Array.isArray(workspaces)) {
    return workspaces.map((ws) => normalizeWorkspacePath(ws));
  }
  throw new Error(`workspaces must be a sequence of paths, got ${typeof workspaces}`);
}

/**
 * Constructs a stable step identifier by combining `trajectoryId` and
 * `stepIndex` (`"<trajectoryId>:<stepIndex>"`, or `"<stepIndex>"` when
 * `trajectoryId` is empty).
 *
 * @param trajectoryId - Conversation/trajectory identifier.
 * @param stepIndex - Zero-based step index within the trajectory.
 * @returns Formatted step identifier string.
 */
export function makeStepId(trajectoryId: string, stepIndex: number): string {
  return trajectoryId ? `${trajectoryId}:${stepIndex}` : String(stepIndex);
}

/**
 * Resolves the effective set of enabled built-in tools from a capability
 * configuration and optional fallback defaults.
 *
 * When `cfg.enabledTools` is non-null, it is used verbatim as an allowlist;
 * otherwise when `cfg.disabledTools` is non-null, those tools are subtracted
 * from `defaults` (or {@link BuiltinToolSets.default}).
 *
 * @param cfg - Root or subagent capability configuration, or nullish.
 * @param defaults - Optional fallback default built-in tools when `cfg.enabledTools` is unset.
 * @returns Set of active {@link BuiltinTools}.
 */
export function resolveActiveTools(
  cfg: CapabilitiesConfig | SubagentCapabilities | null | undefined,
  defaults?: readonly BuiltinTools[],
): Set<BuiltinTools> {
  const defaultSet = new Set<BuiltinTools>(defaults ?? BuiltinToolSets.default());
  if (cfg) {
    if (cfg.enabledTools !== null) {
      return new Set(cfg.enabledTools);
    }
    if (cfg.disabledTools !== null) {
      const result = new Set(defaultSet);
      for (const tool of cfg.disabledTools) {
        result.delete(tool);
      }
      return result;
    }
  }
  return defaultSet;
}

// =============================================================================
// DebugConfig
// =============================================================================

/**
 * Initialization options for {@link DebugConfig}.
 */
export interface DebugConfigInit {
  /** Whether to request server/harness-side trace recording. Defaults to `true`. */
  enableServerSideTracing?: boolean;
  /** Client logging verbosity level (or numeric level / `null` to leave unchanged). Defaults to `"debug"`. */
  loggingLevel?: "debug" | "info" | "warn" | "error" | number | null;
}

/**
 * Debugging and diagnostic tracing configuration attached to an {@link AgentConfig}
 * and exposed on active {@link Connection} instances.
 */
export class DebugConfig {
  /** Whether server/harness-side execution tracing is enabled. */
  enableServerSideTracing: boolean;
  /** Configured SDK logging level, or `null` if disabled. */
  loggingLevel: "debug" | "info" | "warn" | "error" | number | null;

  /**
   * Creates a {@link DebugConfig} instance.
   *
   * @param init - Optional tracing and logging overrides.
   */
  constructor(init: DebugConfigInit = {}) {
    this.enableServerSideTracing = init.enableServerSideTracing ?? true;
    this.loggingLevel = init.loggingLevel !== undefined ? init.loggingLevel : "debug";
  }

  /**
   * Extension hook invoked during {@link AgentConfig} construction to apply
   * structured logging settings in host applications.
   */
  applyLogging(): void {
    // Hook point for applications configuring structured SDK logging.
  }

  /**
   * Returns a shallow copy of this {@link DebugConfig}.
   *
   * @returns Cloned {@link DebugConfig} instance.
   */
  clone(): DebugConfig {
    return new DebugConfig({
      enableServerSideTracing: this.enableServerSideTracing,
      loggingLevel: this.loggingLevel,
    });
  }
}

// =============================================================================
// AgentConfig
// =============================================================================

/** Validation pattern requiring ASCII alphanumeric characters and hyphens for `conversationId`. */
const CONVERSATION_ID_RE = /^[a-zA-Z0-9-]+$/;

/**
 * Accepted input formats for configuring a structured JSON response schema on
 * {@link AgentConfigInit.responseSchema}: a plain JSON Schema object, a Zod
 * schema, a JSON-encoded schema string, or nullish.
 */
export type ResponseSchemaInput =
  | Record<string, unknown>
  | z.ZodTypeAny
  | string
  | null
  | undefined;

/**
 * Base initialization options shared by all concrete {@link AgentConfig}
 * subclasses.
 */
export interface AgentConfigInit {
  /** System prompt instructions supplied as plain text or structured {@link SystemInstructions}. */
  systemInstructions?: string | SystemInstructions | null;
  /** Built-in tool permissions, subagent limits, and execution behavior settings. */
  capabilities?: CapabilitiesConfig | CapabilitiesConfigInit | null;
  /** Custom tools (registered tool objects or tool names) exposed to the root agent. */
  tools?: Array<RegisteredTool | string>;
  /** Execution policies (or nested policy lists) governing tool approval and safety rules. */
  policies?: readonly PolicyOrList[];
  /** Lifecycle hooks invoked around session, turn, tool, compaction, and stop events. */
  hooks?: Hook[];
  /** Automated triggers capable of sending notifications to the active session. */
  triggers?: Trigger[];
  /** External Model Context Protocol (MCP) server definitions available to the agent. */
  mcpServers?: McpServerConfig[];
  /** Workspace root path or list of workspace paths accessible to the agent. */
  workspaces?: string[] | string;
  /** Explicit conversation/cascade ID (minimum 32 chars matching `[a-zA-Z0-9-]`). */
  conversationId?: string | null;
  /** Controls whether an existing conversation ID is resumed or strictly created anew. */
  sessionContinuationMode?: SessionContinuationMode | null;
  /** Directory used to persist conversation trajectories and session artifacts. */
  saveDir?: string | null;
  /** Absolute path to the harness application data directory. */
  appDataDir?: string | null;
  /** Optional structured output schema enforced for final agent responses. */
  responseSchema?: ResponseSchemaInput;
  /** Filesystem directories searched for skill definitions. */
  skillsPaths?: string[];
  /** Skill definitions embedded directly in configuration rather than loaded from disk. */
  inlineSkills?: Array<InlineSkill | InlineSkillInit>;
  /** Custom subagent definitions invokable by the root agent. */
  subagents?: Array<SubagentConfig | SubagentConfigInit>;
  /** Debug/tracing configuration (`true` enables default {@link DebugConfig}, `false`/`null` disables). */
  debugConfig?: DebugConfig | DebugConfigInit | boolean | null;
  /** Retry and backoff settings for model API and model output failures. */
  retryConfig?: RetryConfig | RetryConfigInit | null;
  /** Token and call-count budget limits enforced across the session. */
  budgetConfig?: BudgetConfig | BudgetConfigInit | null;
  /** Context compaction configuration overriding legacy `CapabilitiesConfig.compactionThreshold`. */
  compactionConfig?: CompactionConfig | { tokenThreshold?: number | null } | null;
}

/**
 * Validates and serializes a {@link ResponseSchemaInput} (JSON string, Zod
 * schema, or plain object) into a JSON Schema string, or `null` when unset.
 */
function normalizeResponseSchema(v: ResponseSchemaInput): string | null {
  if (v === null || v === undefined) {
    return null;
  }
  if (typeof v === "string") {
    try {
      JSON.parse(v);
      return v;
    } catch (err) {
      throw new Error(
        `responseSchema string is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (isZodSchema(v)) {
    return JSON.stringify(zodToJsonSchema(v));
  }
  if (typeof v === "object" && !Array.isArray(v)) {
    return JSON.stringify(v);
  }
  throw new Error(
    `Unsupported responseSchema format: ${typeof v}. Expected a JSON string, plain object, or Zod schema.`,
  );
}

/** Coerces a boolean, init object, or existing {@link DebugConfig} into a cloned {@link DebugConfig} or `null`. */
function coerceDebugConfig(
  v: DebugConfig | DebugConfigInit | boolean | null | undefined,
): DebugConfig | null {
  if (v === null || v === undefined || v === false) return null;
  if (v === true) return new DebugConfig();
  if (v instanceof DebugConfig) return v.clone();
  return new DebugConfig(v);
}

/**
 * Abstract base configuration shared across all Antigravity agent connection
 * types.
 *
 * Normalizes workspaces, response schemas, policies, skills, subagents, and
 * diagnostic settings, tracks explicitly supplied fields for preset builders
 * ({@link lightweight}, {@link eval}), and delegates transport creation to
 * {@link createStrategy}.
 */
export abstract class AgentConfig {
  /** System instructions supplied as raw text or structured {@link SystemInstructions}. */
  systemInstructions: string | SystemInstructions | null;
  /** Built-in tool permissions and execution capabilities for the root agent. */
  capabilities: CapabilitiesConfig;
  /** Custom tools (registered tool instances or names) exposed to the root agent. */
  tools: Array<RegisteredTool | string>;
  /** Flattened execution policies governing tool approvals and restrictions. */
  policies: Policy[];
  /** Lifecycle hooks registered for the agent session. */
  hooks: Hook[];
  /** Automated triggers registered for the agent session. */
  triggers: Trigger[];
  /** External MCP server configurations cloned for isolation. */
  mcpServers: McpServerConfig[];
  /** Normalized workspace paths accessible to the agent. */
  workspaces: string[];
  /** Explicit conversation/cascade identifier, if configured. */
  conversationId: string | null;
  /** Session creation vs. resumption policy for {@link conversationId}. */
  sessionContinuationMode: SessionContinuationMode | null;
  /** Directory used to persist conversation history and artifacts. */
  saveDir: string | null;
  /** Harness application data directory override. */
  appDataDir: string | null;
  /** Serialized JSON Schema string for structured final responses, or `null`. */
  responseSchema: string | null;
  /** Filesystem directories containing skill definitions. */
  skillsPaths: string[];
  /** Inline skill definitions embedded directly in configuration. */
  inlineSkills: InlineSkill[];
  /** Custom subagent definitions available to the root agent. */
  subagents: SubagentConfig[];
  /** Active debug/tracing configuration, or `null` when disabled. */
  debugConfig: DebugConfig | null;
  /** Retry/backoff configuration for model API and output errors. */
  retryConfig: RetryConfig | null;
  /** Token and call-count budget constraints for the session. */
  budgetConfig: BudgetConfig | null;
  /** Context compaction configuration, or `null` when unset. */
  compactionConfig: CompactionConfig | null;
  /** Set of init field names explicitly passed by the caller (used by {@link lightweight} and {@link eval}). */
  readonly _explicitFields: Set<string>;

  /**
   * Initializes common {@link AgentConfig} fields and validates session
   * continuation and conversation ID invariants.
   *
   * @param init - User-supplied configuration options.
   * @param defaults - Subclass-supplied default factories for capabilities, policies, and cwd workspace fallback.
   * @throws {Error} If `responseSchema` is invalid, if `conversationId` is shorter than
   *   32 characters or contains illegal characters, or if `sessionContinuationMode` is
   *   `RESUME` without a `conversationId`.
   */
  constructor(
    init: AgentConfigInit = {},
    defaults?: {
      defaultCapabilities?: () => CapabilitiesConfig;
      defaultPolicies?: () => Policy[];
      defaultWorkspacesToCwd?: boolean;
    },
  ) {
    this._explicitFields = new Set(
      Object.entries(init)
        .filter(([, v]) => v !== undefined)
        .map(([k]) => k),
    );

    this.systemInstructions = init.systemInstructions ?? null;
    this.capabilities = init.capabilities
      ? init.capabilities instanceof CapabilitiesConfig
        ? init.capabilities.clone()
        : new CapabilitiesConfig(init.capabilities)
      : defaults?.defaultCapabilities
        ? defaults.defaultCapabilities()
        : new CapabilitiesConfig({ enabledTools: BuiltinToolSets.readOnly() });

    this.tools = init.tools ? [...init.tools] : [];
    this.policies =
      init.policies !== undefined
        ? flattenPolicies(init.policies)
        : defaults?.defaultPolicies
          ? defaults.defaultPolicies()
          : [];
    this.hooks = init.hooks ? [...init.hooks] : [];
    this.triggers = init.triggers ? [...init.triggers] : [];
    this.mcpServers = init.mcpServers ? init.mcpServers.map((s) => s.clone()) : [];
    this.workspaces = normalizeWorkspacePaths(init.workspaces, {
      defaultToCwd: defaults?.defaultWorkspacesToCwd ?? false,
    });
    this.conversationId = init.conversationId ?? null;
    this.sessionContinuationMode = init.sessionContinuationMode ?? null;
    this.saveDir = init.saveDir ?? null;
    this.appDataDir = init.appDataDir ?? null;
    this.responseSchema = normalizeResponseSchema(init.responseSchema);
    this.skillsPaths = init.skillsPaths ? [...init.skillsPaths] : [];
    this.inlineSkills = (init.inlineSkills ?? []).map((s) =>
      s instanceof InlineSkill ? s.clone() : new InlineSkill(s),
    );
    this.subagents = (init.subagents ?? []).map((s) =>
      s instanceof SubagentConfig ? s.clone() : new SubagentConfig(s),
    );
    this.debugConfig = coerceDebugConfig(init.debugConfig);
    this.retryConfig = init.retryConfig
      ? init.retryConfig instanceof RetryConfig
        ? init.retryConfig.clone()
        : new RetryConfig(init.retryConfig)
      : null;
    this.budgetConfig = init.budgetConfig
      ? init.budgetConfig instanceof BudgetConfig
        ? init.budgetConfig.clone()
        : new BudgetConfig(init.budgetConfig)
      : null;
    this.compactionConfig = init.compactionConfig
      ? init.compactionConfig instanceof CompactionConfig
        ? init.compactionConfig.clone()
        : new CompactionConfig(init.compactionConfig)
      : null;

    if (this.conversationId) {
      if (this.conversationId.length < 32) {
        throw new Error(
          `conversationId must be at least 32 characters long, got ${this.conversationId.length}`,
        );
      }
      if (!CONVERSATION_ID_RE.test(this.conversationId)) {
        throw new Error(
          `conversationId must match [a-zA-Z0-9-], got '${this.conversationId}'`,
        );
      }
    }

    if (
      this.sessionContinuationMode === SessionContinuationMode.RESUME &&
      !this.conversationId
    ) {
      throw new Error(
        "conversationId must be specified when sessionContinuationMode is RESUME",
      );
    }

    if (this.debugConfig) {
      this.debugConfig.applyLogging();
    }
  }

  /**
   * Resolves the effective {@link CompactionConfig}, falling back (with a
   * deprecation warning) to `capabilities.compactionThreshold` when
   * {@link compactionConfig} is `null`.
   *
   * @returns Effective {@link CompactionConfig}, or `null` if compaction is not configured.
   */
  _getEffectiveCompactionConfig(): CompactionConfig | null {
    if (this.compactionConfig !== null) {
      return this.compactionConfig;
    }
    const legacy = this.capabilities._getExplicitCompactionThreshold();
    if (legacy !== null) {
      console.warn(
        "CapabilitiesConfig.compactionThreshold is deprecated. Configure CompactionConfig({ tokenThreshold }) directly on AgentConfig instead.",
      );
      return new CompactionConfig({ tokenThreshold: legacy });
    }
    return null;
  }

  /**
   * Collects all unique {@link RegisteredTool} instances across the root agent
   * and every configured subagent, rejecting conflicting definitions with the
   * same tool name.
   *
   * @returns Deduplicated array of registered custom tools.
   * @throws {Error} If two distinct tool instances share the same name across root or subagent configs.
   */
  _getAllCustomTools(): RegisteredTool[] {
    const tools: RegisteredTool[] = [];
    const seenNames = new Map<string, RegisteredTool>();

    for (const t of this.tools) {
      if (isRegisteredTool(t)) {
        const name = getToolName(t);
        const prev = seenNames.get(name);
        if (prev && prev !== t) {
          throw new Error(
            `Duplicate custom tool name '${name}' detected across agent and subagent configurations.`,
          );
        }
        if (!prev) {
          seenNames.set(name, t);
          tools.push(t);
        }
      }
    }
    for (const sub of this.subagents) {
      for (const t of sub.tools) {
        if (isRegisteredTool(t)) {
          const name = getToolName(t);
          const prev = seenNames.get(name);
          if (prev && prev !== t) {
            throw new Error(
              `Duplicate custom tool name '${name}' detected across agent and subagent '${sub.name}' configurations.`,
            );
          }
          if (!prev) {
            seenNames.set(name, t);
            tools.push(t);
          }
        }
      }
    }
    return tools;
  }

  /**
   * Returns the default {@link CompactionConfig} applied by {@link lightweight}
   * when no explicit compaction setting was provided (`65536` tokens by default).
   *
   * Subclasses (such as `LiteRTAgentConfig`) may override this to match smaller
   * model KV-cache windows.
   *
   * @returns Default lightweight {@link CompactionConfig}, or `null`.
   */
  protected _defaultLightweightCompactionConfig(): CompactionConfig | null {
    return new CompactionConfig({ tokenThreshold: 65536 });
  }

  /**
   * Computes capability and compaction overrides for the {@link lightweight}
   * preset (`BuiltinToolSets.minimal()`, `AgentBehavior.MINIMAL`, subagents
   * disabled) while preserving any capability or compaction fields explicitly
   * configured by the caller.
   *
   * @returns Partial update object containing `capabilities` and optionally `compactionConfig`.
   */
  protected _computeLightweightPresets(): {
    capabilities: CapabilitiesConfig;
    compactionConfig?: CompactionConfig;
  } {
    const presetInit: CapabilitiesConfigInit = {
      enabledTools: BuiltinToolSets.minimal(),
      agentBehavior: AgentBehavior.MINIMAL,
      enableSubagents: false,
    };

    if (this._explicitFields.has("capabilities")) {
      const explicit = this.capabilities._explicitFields;
      if (explicit.has("disabledTools") && !explicit.has("enabledTools")) {
        const disabled = new Set(this.capabilities.disabledTools ?? []);
        presetInit.enabledTools = BuiltinToolSets.minimal().filter((t) => !disabled.has(t));
      } else if (explicit.has("enabledTools")) {
        presetInit.enabledTools = this.capabilities.enabledTools
          ? [...this.capabilities.enabledTools]
          : null;
      }
      if (explicit.has("agentBehavior")) presetInit.agentBehavior = this.capabilities.agentBehavior;
      if (explicit.has("enableSubagents")) {
        presetInit.enableSubagents = this.capabilities.enableSubagents;
      }
      if (explicit.has("compactionThreshold")) {
        presetInit.compactionThreshold = this.capabilities.compactionThreshold;
      }
      if (explicit.has("finishToolSchemaJson")) {
        presetInit.finishToolSchemaJson = this.capabilities.finishToolSchemaJson;
      }
      if (explicit.has("maxSubagentDepth")) {
        presetInit.maxSubagentDepth = this.capabilities.maxSubagentDepth;
      }
      if (explicit.has("allowedSubagents")) {
        presetInit.allowedSubagents = this.capabilities.allowedSubagents
          ? [...this.capabilities.allowedSubagents]
          : null;
      }
      if (explicit.has("runCommandConfig")) {
        presetInit.runCommandConfig = this.capabilities.runCommandConfig
          ? this.capabilities.runCommandConfig.clone()
          : null;
      }
      if (explicit.has("toolOutputTruncationConfig")) {
        presetInit.toolOutputTruncationConfig = this.capabilities.toolOutputTruncationConfig
          ? this.capabilities.toolOutputTruncationConfig.clone()
          : null;
      }
      if (explicit.has("mcpMaxOutputBytes")) {
        presetInit.mcpMaxOutputBytes = this.capabilities.mcpMaxOutputBytes;
      }
    }

    const updates: {
      capabilities: CapabilitiesConfig;
      compactionConfig?: CompactionConfig;
    } = {
      capabilities: new CapabilitiesConfig(presetInit),
    };

    const hasExplicitCompaction =
      this.compactionConfig !== null ||
      this.capabilities._getExplicitCompactionThreshold() !== null;
    if (!hasExplicitCompaction) {
      const defCompaction = this._defaultLightweightCompactionConfig();
      if (defCompaction) {
        updates.compactionConfig = defCompaction;
      }
    }
    return updates;
  }

  /**
   * Creates a deep copy of this configuration with optional field overrides.
   *
   * @param updates - Partial property overrides to apply to the cloned config.
   * @returns Cloned configuration instance of the same concrete subclass.
   */
  abstract clone(updates?: Record<string, unknown>): this;

  /**
   * Returns a cloned configuration tuned for lightweight / resource-constrained
   * execution (`minimal` built-in toolset, `MINIMAL` agent behavior, subagents
   * disabled, and a default compaction ceiling) without overriding explicitly
   * specified fields.
   *
   * @returns A new lightweight-configured clone of this config.
   */
  lightweight(): this {
    const updates = this._computeLightweightPresets();
    return this.clone(updates);
  }

  /**
   * Returns a cloned configuration tuned for automated evaluation/benchmarking:
   * disables `GENERATE_IMAGE` and subagents, enables daemon commands in
   * `run_command`, applies `allowAll()` policies and `RetryConfig.benchmark()`
   * unless explicitly set, and optionally applies `thinkingLevel` to all
   * `ModelType.TEXT` Gemini/Vertex model targets.
   *
   * @param thinkingLevel - Thinking level to apply to text targets, or `null` to skip modifying thinking level. Defaults to {@link ThinkingLevel.HIGH}.
   * @returns A new evaluation-configured clone of this config.
   * @throws {Error} If `thinkingLevel` is non-null on a config lacking Gemini/Vertex
   *   `ModelType.TEXT` targets, or if a target already specifies a `thinkingLevel`.
   */
  eval(thinkingLevel: ThinkingLevel | null = ThinkingLevel.HIGH): this {
    const presetCaps: CapabilitiesConfigInit = {
      disabledTools: [BuiltinTools.GENERATE_IMAGE],
      enableSubagents: false,
      runCommandConfig: new RunCommandConfig({ enableDaemons: true }),
    };

    if (this._explicitFields.has("capabilities")) {
      const explicit = this.capabilities._explicitFields;
      if (explicit.has("enabledTools")) {
        delete presetCaps.disabledTools;
        presetCaps.enabledTools = this.capabilities.enabledTools
          ? [...this.capabilities.enabledTools]
          : null;
      }
      if (explicit.has("disabledTools")) {
        presetCaps.disabledTools = this.capabilities.disabledTools
          ? [...this.capabilities.disabledTools]
          : null;
      }
      if (explicit.has("enableSubagents")) {
        presetCaps.enableSubagents = this.capabilities.enableSubagents;
      }
      if (explicit.has("agentBehavior")) {
        presetCaps.agentBehavior = this.capabilities.agentBehavior;
      }
      if (explicit.has("runCommandConfig") && this.capabilities.runCommandConfig) {
        presetCaps.runCommandConfig = this.capabilities.runCommandConfig.clone();
      }
      if (explicit.has("maxSubagentDepth")) {
        presetCaps.maxSubagentDepth = this.capabilities.maxSubagentDepth;
      }
      if (explicit.has("allowedSubagents")) {
        presetCaps.allowedSubagents = this.capabilities.allowedSubagents
          ? [...this.capabilities.allowedSubagents]
          : null;
      }
      if (explicit.has("finishToolSchemaJson")) {
        presetCaps.finishToolSchemaJson = this.capabilities.finishToolSchemaJson;
      }
      if (explicit.has("toolOutputTruncationConfig")) {
        presetCaps.toolOutputTruncationConfig = this.capabilities.toolOutputTruncationConfig
          ? this.capabilities.toolOutputTruncationConfig.clone()
          : null;
      }
      if (explicit.has("mcpMaxOutputBytes")) {
        presetCaps.mcpMaxOutputBytes = this.capabilities.mcpMaxOutputBytes;
      }
    }

    const updates: Record<string, unknown> = {
      capabilities: new CapabilitiesConfig(presetCaps),
    };
    if (!this._explicitFields.has("policies")) {
      updates.policies = [allowAll()];
    }
    if (!this._explicitFields.has("retryConfig")) {
      updates.retryConfig = RetryConfig.benchmark();
    }

    if (thinkingLevel !== null) {
      const models = (this as unknown as { models?: ModelTarget[] | null }).models;
      if (!models || models.length === 0) {
        throw new Error(
          `Cannot apply thinkingLevel in eval() on ${this.constructor.name}: thinkingLevel is only supported on configs with Gemini or Vertex model targets (pass thinkingLevel=null to disable).`,
        );
      }
      const textTargets = models.filter((t) => t.types.includes(ModelType.TEXT));
      if (textTargets.length === 0) {
        throw new Error(
          "Cannot apply thinkingLevel in eval(): no ModelType.TEXT target found in models.",
        );
      }

      const withThinkingLevel = (target: ModelTarget): ModelTarget => {
        const copy = target.clone();
        if (!copy.types.includes(ModelType.TEXT)) {
          return copy;
        }
        if (
          !(copy.endpoint instanceof GeminiAPIEndpoint) &&
          !(copy.endpoint instanceof VertexEndpoint)
        ) {
          throw new Error(
            `Cannot apply thinkingLevel to ModelTarget '${target.name}': endpoint must be GeminiAPIEndpoint or VertexEndpoint.`,
          );
        }
        if (copy.endpoint.options?.thinkingLevel != null) {
          throw new Error(
            `ModelTarget '${target.name}' already sets thinkingLevel='${copy.endpoint.options.thinkingLevel}'; pass eval(null) to keep it.`,
          );
        }
        if (!copy.endpoint.options) {
          copy.endpoint.options = new GeminiModelOptions({ thinkingLevel });
        } else {
          copy.endpoint.options.thinkingLevel = thinkingLevel;
        }
        return copy;
      };

      updates.models = models.map(withThinkingLevel);
      const shorthand = (this as unknown as { model?: string | ModelTarget | null }).model;
      if (shorthand instanceof ModelTarget) {
        let copy = shorthand.clone();
        const buildEndpoint = (this as unknown as { _buildShorthandEndpoint?: () => any })
          ._buildShorthandEndpoint;
        if (!copy.endpoint && typeof buildEndpoint === "function") {
          copy.endpoint = buildEndpoint.call(this);
        }
        updates.model = withThinkingLevel(copy);
      }
    }

    return this.clone(updates);
  }

  /**
   * Creates the transport-specific {@link ConnectionStrategy} for this agent
   * configuration.
   *
   * @param deps - Runtime tool runner and lifecycle hook runner bound to the session.
   * @returns A configured {@link ConnectionStrategy} ready to be started.
   */
  abstract createStrategy(deps: {
    toolRunner: ToolRunner;
    hookRunner: HookRunner;
  }): ConnectionStrategy;
}

// =============================================================================
// Connection & ConnectionStrategy Interfaces
// =============================================================================

/**
 * Abstract active connection to an Antigravity runtime/harness session.
 *
 * Manages sending user prompts and trigger notifications, streaming execution
 * {@link Step} objects, reporting token usage and sandbox metadata, and
 * coordinating turn cancellation and graceful teardown.
 */
export abstract class Connection {
  /** Whether the agent is currently idle (not actively processing a turn). */
  get isIdle(): boolean {
    return true;
  }

  /** Initial conversation history replayed when resuming an existing session. */
  get _initialHistory(): readonly Step[] {
    return [];
  }

  /** Active conversation/cascade identifier assigned by the backend, or `""` before initialization. */
  get conversationId(): string {
    return "";
  }

  /** Debug and tracing configuration attached to this connection, if any. */
  get debugConfig(): DebugConfig | null {
    return null;
  }

  /** Cumulative token usage across all turns and trajectories on this connection. */
  get cumulativeUsage(): UsageMetadata {
    return new UsageMetadata();
  }

  /** Per-trajectory token usage map keyed by trajectory/cascade ID. */
  get trajectoryUsages(): Record<string, UsageMetadata> {
    return {};
  }

  /** OS sandbox availability metadata reported by the harness, or `null` if unavailable. */
  get sandboxStatus(): SandboxStatus | null {
    return null;
  }

  /** Stop reason recorded at the conclusion of the most recent turn. */
  get _lastTurnStopReason(): StopReason {
    return StopReason.UNSPECIFIED;
  }

  /**
   * Sends a user prompt (or empty continuation when `null`) to start a new turn.
   *
   * @param prompt - Text, media, slash command, or array of content primitives, or `null`.
   * @param options - Optional backend-specific send options.
   */
  abstract send(prompt: Content | null, options?: Record<string, unknown>): Promise<void>;

  /**
   * Streams execution {@link Step} updates for the active turn until the
   * connection becomes idle or closes.
   *
   * @returns Async iterator yielding {@link Step} instances as they arrive.
   */
  abstract receiveSteps(): AsyncIterableIterator<Step>;

  /**
   * Delivers an automated trigger notification payload into the active session.
   *
   * @param content - Trigger notification message content.
   */
  abstract sendTriggerNotification(content: string): Promise<void>;

  /**
   * Gracefully closes the connection and releases underlying transport resources.
   */
  async disconnect(): Promise<void> {}

  /**
   * Requests cancellation/halting of the currently executing turn.
   */
  async cancel(): Promise<void> {}

  /**
   * Waits until the connection transitions to the idle state and drains any
   * queued step events.
   */
  async waitForIdle(): Promise<void> {}

  /**
   * Waits for an asynchronous background wakeup event (e.g., scheduled task or trigger).
   *
   * @param _timeoutSeconds - Maximum time to wait in seconds. Defaults to `300`.
   * @returns `true` if a wakeup occurred before timeout; otherwise `false`.
   */
  async waitForWakeup(_timeoutSeconds = 300): Promise<boolean> {
    return false;
  }

  /**
   * Submits client-executed tool results back to the connection transport.
   *
   * @param _results - Completed {@link ToolResult} entries.
   */
  async _sendToolResults(_results: readonly ToolResult[]): Promise<void> {}
}

/**
 * Lifecycle manager responsible for starting, exposing, and shutting down a
 * {@link Connection} transport (such as spawning `localharness` or connecting
 * to an external runtime).
 */
export abstract class ConnectionStrategy {
  /**
   * Starts the underlying runtime/transport and initializes the connection.
   */
  abstract start(): Promise<void>;

  /**
   * Closes the active connection and tears down any managed child processes or sockets.
   */
  abstract close(): Promise<void>;

  /**
   * Returns the established {@link Connection} instance created by {@link start}.
   *
   * @returns Active {@link Connection}.
   */
  abstract connect(): Connection;

  /** Debug and tracing configuration associated with this strategy, if any. */
  get debugConfig(): DebugConfig | null {
    return null;
  }

  /**
   * Supports explicit resource management (`await using`) by delegating to {@link close}.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}
