/**
 * Configuration classes and path normalization helpers for `localharness`.
 *
 * Port of `google.antigravity.connections.local.local_connection_config` (v0.1.24).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_IMAGE_GENERATION_MODEL,
  DEFAULT_MODEL,
  GeminiAPIEndpoint,
  ModelEndpoint,
  ModelTarget,
  ModelType,
  VertexEndpoint,
} from "../../models.js";
import {
  BuiltinTools,
  CapabilitiesConfig,
  SystemInstructionSection,
  SystemInstructions,
  TemplatedSystemInstructions,
} from "../../types.js";
import type { HookRunner } from "../../hooks/hook-runner.js";
import { confirmRunCommand } from "../../hooks/policy.js";
import type { ToolRunner } from "../../tools/tool-runner.js";
import {
  AgentConfig,
  AgentConfigInit,
  ConnectionStrategy,
  makeStepId,
  normalizeWirePath,
  normalizeWorkspacePath,
  normalizeWorkspacePaths,
} from "../connection.js";

/**
 * Default absolute path to the Antigravity application data directory
 * (`~/.gemini/antigravity`) used by `localharness` when `appDataDir` is omitted.
 */
export const DEFAULT_APP_DATA_DIR = path.resolve(
  path.join(os.homedir(), ".gemini", "antigravity"),
);

/**
 * Maps canonical {@link BuiltinTools} SDK names to their snake_case protobuf
 * step action field names used by `localharness`.
 */
export const BUILTIN_TOOL_PROTO_FIELDS: Record<string, string> = {
  [BuiltinTools.CREATE_FILE]: "create_file",
  [BuiltinTools.EDIT_FILE]: "edit_file",
  [BuiltinTools.FIND_FILE]: "find_file",
  [BuiltinTools.LIST_DIR]: "list_directory",
  [BuiltinTools.RUN_COMMAND]: "run_command",
  [BuiltinTools.SEARCH_DIR]: "search_directory",
  [BuiltinTools.VIEW_FILE]: "view_file",
  [BuiltinTools.INVOKE_SUBAGENT]: "invoke_subagent",
  [BuiltinTools.RUN_WORKFLOW]: "run_workflow",
  [BuiltinTools.GENERATE_IMAGE]: "generate_image",
  [BuiltinTools.SEARCH_WEB]: "search_web",
  [BuiltinTools.READ_URL_CONTENT]: "read_url_content",
  [BuiltinTools.FINISH]: "finish",
};

/**
 * Maps both snake_case and camelCase `StepUpdate` protobuf action field keys
 * to their canonical SDK tool names (including {@link BuiltinTools} and
 * `"skill_lookup"`).
 */
export const PROTO_FIELD_TO_SDK_NAME: Record<string, string> = {
  create_file: BuiltinTools.CREATE_FILE,
  createFile: BuiltinTools.CREATE_FILE,
  edit_file: BuiltinTools.EDIT_FILE,
  editFile: BuiltinTools.EDIT_FILE,
  find_file: BuiltinTools.FIND_FILE,
  findFile: BuiltinTools.FIND_FILE,
  list_directory: BuiltinTools.LIST_DIR,
  listDirectory: BuiltinTools.LIST_DIR,
  run_command: BuiltinTools.RUN_COMMAND,
  runCommand: BuiltinTools.RUN_COMMAND,
  search_directory: BuiltinTools.SEARCH_DIR,
  searchDirectory: BuiltinTools.SEARCH_DIR,
  view_file: BuiltinTools.VIEW_FILE,
  viewFile: BuiltinTools.VIEW_FILE,
  invoke_subagent: BuiltinTools.INVOKE_SUBAGENT,
  invokeSubagent: BuiltinTools.INVOKE_SUBAGENT,
  run_workflow: BuiltinTools.RUN_WORKFLOW,
  runWorkflow: BuiltinTools.RUN_WORKFLOW,
  generate_image: BuiltinTools.GENERATE_IMAGE,
  generateImage: BuiltinTools.GENERATE_IMAGE,
  search_web: BuiltinTools.SEARCH_WEB,
  searchWeb: BuiltinTools.SEARCH_WEB,
  read_url_content: BuiltinTools.READ_URL_CONTENT,
  readUrlContent: BuiltinTools.READ_URL_CONTENT,
  finish: BuiltinTools.FINISH,
  skill_lookup: "skill_lookup",
  skillLookup: "skill_lookup",
};

/**
 * Tool argument keys whose string values may carry wire URIs (`file://`,
 * `cns://`) and should be normalized in-place by {@link normalizePathArguments}.
 */
export const WIRE_PATH_ARGUMENT_KEYS: readonly string[] = [
  "path",
  "file_path",
  "filePath",
  "directory_path",
  "directoryPath",
  "TargetFile",
  "output_path",
  "outputPath",
  "script_path",
  "scriptPath",
  "ScriptPath",
];

export {
  makeStepId,
  normalizeWirePath,
  normalizeWorkspacePath,
  normalizeWorkspacePaths,
};

/**
 * Normalizes known path-bearing argument keys (listed in
 * {@link WIRE_PATH_ARGUMENT_KEYS}) in-place using {@link normalizeWirePath}.
 *
 * @param args - Mutable tool call arguments object.
 * @returns The first normalized path encountered across {@link WIRE_PATH_ARGUMENT_KEYS}, or `null` if none were present.
 */
export function normalizePathArguments(args: Record<string, unknown>): string | null {
  let canonicalPath: string | null = null;
  for (const key of WIRE_PATH_ARGUMENT_KEYS) {
    const val = args[key];
    if (typeof val === "string" && val.length > 0) {
      const normalized = normalizeWirePath(val);
      args[key] = normalized;
      if (canonicalPath === null) {
        canonicalPath = normalized;
      }
    }
  }
  return canonicalPath;
}

/**
 * Shared initialization options for all local `localharness`-backed agent
 * configurations ({@link LocalAgentConfig}, {@link LocalOpenAIAgentConfig},
 * and {@link LiteRTAgentConfig}).
 */
export interface BaseLocalAgentConfigInit extends AgentConfigInit {
  /** Extra environment variables merged into the spawned `localharness` process environment. */
  env?: Record<string, string> | null;
}

/**
 * Abstract base configuration for agent configs backed by the local
 * `localharness` binary.
 *
 * Defaults capabilities to the full local toolset, defaults policies to
 * {@link confirmRunCommand}, defaults `workspaces` to `process.cwd()`, and
 * enforces local-harness validation constraints.
 */
export abstract class BaseLocalAgentConfig extends AgentConfig {
  /** Optional environment variables overlaid onto the `localharness` child process. */
  env: Record<string, string> | null;

  /**
   * Initializes shared local agent settings and validates `appDataDir`,
   * skill source mutual exclusion, and `allowedSubagents` references.
   *
   * @param init - Base local agent configuration options.
   * @throws {Error} If `appDataDir` is not an absolute path, if both `inlineSkills`
   *   and `skillsPaths` are provided, or if any `allowedSubagents` entry names an
   *   undeclared subagent.
   */
  constructor(init: BaseLocalAgentConfigInit = {}) {
    super(init, {
      defaultCapabilities: () => new CapabilitiesConfig(),
      defaultPolicies: () => confirmRunCommand(),
      defaultWorkspacesToCwd: true,
    });
    this.env = init.env ? { ...init.env } : null;

    if (this.appDataDir !== null && !path.isAbsolute(this.appDataDir)) {
      throw new Error(`appDataDir must be an absolute path, got '${this.appDataDir}'`);
    }

    if (this.skillsPaths.length > 0 && this.inlineSkills.length > 0) {
      throw new Error(
        "combining inlineSkills and skillsPaths is not supported by LocalHarness; provide either inlineSkills or skillsPaths, not both.",
      );
    }

    // Validate allowedSubagents references
    const declaredNames = new Set(this.subagents.map((s) => s.name).filter(Boolean));
    if (this.capabilities.allowedSubagents !== null) {
      const unknown = this.capabilities.allowedSubagents.filter((n) => !declaredNames.has(n));
      if (unknown.length > 0) {
        throw new Error(
          `Unknown subagent name(s) in CapabilitiesConfig.allowedSubagents: ${JSON.stringify(unknown.sort())}. Valid subagents are: ${JSON.stringify([...declaredNames].sort())}`,
        );
      }
    }
    for (const sub of this.subagents) {
      if (sub.capabilities?.allowedSubagents) {
        const unknown = sub.capabilities.allowedSubagents.filter((n) => !declaredNames.has(n));
        if (unknown.length > 0) {
          throw new Error(
            `Unknown subagent name(s) in SubagentConfig('${sub.name}').capabilities.allowedSubagents: ${JSON.stringify(unknown.sort())}. Valid subagents are: ${JSON.stringify([...declaredNames].sort())}`,
          );
        }
      }
    }
  }

  /**
   * Returns {@link systemInstructions} normalized as a {@link SystemInstructions}
   * object (wrapping plain strings in {@link TemplatedSystemInstructions}), or `null`.
   *
   * @returns Normalized {@link SystemInstructions} instance or `null`.
   */
  _getSystemInstructions(): SystemInstructions | null {
    if (typeof this.systemInstructions === "string") {
      return new TemplatedSystemInstructions({
        sections: [new SystemInstructionSection({ content: this.systemInstructions })],
      });
    }
    return this.systemInstructions;
  }

  /**
   * Returns {@link saveDir} if configured, or creates and returns a fresh
   * temporary directory under `os.tmpdir()` prefixed with `antigravity_`.
   *
   * @returns Path to the session storage directory.
   */
  _getOrCreateSaveDir(): string {
    if (this.saveDir) {
      return this.saveDir;
    }
    return fs.mkdtempSync(path.join(os.tmpdir(), "antigravity_"));
  }
}

/**
 * Initialization options for {@link LocalAgentConfig}.
 */
export interface LocalAgentConfigInit extends BaseLocalAgentConfigInit {
  /** Shorthand text model name or {@link ModelTarget} override. */
  model?: string | ModelTarget | null;
  /** Explicit list of {@link ModelTarget} definitions (merged with shorthand and default models). */
  models?: ModelTarget[] | null;
  /** API key applied to shorthand and default endpoints (Gemini API or Vertex AI). */
  apiKey?: string | null;
  /**
   * Whether shorthand/default endpoints target Vertex AI instead of the Gemini Developer API.
   * When omitted or `null`, auto-detected from `GOOGLE_GENAI_USE_VERTEXAI` / `GOOGLE_GENAI_USE_ENTERPRISE`.
   */
  vertex?: boolean | null;
  /** Google Cloud project ID used when {@link vertex} is enabled. */
  project?: string | null;
  /** Google Cloud region/location used when {@link vertex} is enabled. */
  location?: string | null;
  /** Optional explicit path override for the `localharness` binary. */
  binaryPath?: string | null;
}

/** Factory signature used to lazily bind {@link LocalAgentConfig.createStrategy} without circular imports. */
type LocalStrategyFactory = (
  cfg: LocalAgentConfig,
  deps: { toolRunner: ToolRunner; hookRunner: HookRunner },
) => ConnectionStrategy;

let _localStrategyFactory: LocalStrategyFactory | null = null;

/**
 * Registers the concrete {@link ConnectionStrategy} factory used by
 * {@link LocalAgentConfig.createStrategy}.
 *
 * Called automatically when `local-connection.ts` is imported to avoid a
 * circular dependency between configuration and strategy modules.
 *
 * @param factory - Factory constructing a strategy for a given {@link LocalAgentConfig}.
 */
export function registerLocalStrategyFactory(factory: LocalStrategyFactory): void {
  _localStrategyFactory = factory;
}

/**
 * Standard local agent configuration running via the `localharness` binary
 * against Gemini Developer API or Vertex AI model endpoints.
 */
export class LocalAgentConfig extends BaseLocalAgentConfig {
  /** Shorthand text model name or cloned {@link ModelTarget}, if configured. */
  model: string | ModelTarget | null;
  /** Resolved list of {@link ModelTarget} entries merged from explicit, shorthand, and default models. */
  models: ModelTarget[];
  /** API key used for shorthand and default model endpoints. */
  apiKey: string | null;
  /** Whether Vertex AI endpoints are used for shorthand and default models. */
  vertex: boolean | null;
  /** Google Cloud project ID for Vertex AI endpoints. */
  project: string | null;
  /** Google Cloud location/region for Vertex AI endpoints. */
  location: string | null;
  /** Optional explicit filesystem path override for the `localharness` binary. */
  binaryPath: string | null;

  /**
   * Creates a {@link LocalAgentConfig}, auto-detecting Vertex AI mode from
   * environment variables when `vertex` is omitted and merging explicit,
   * shorthand, and default text/image model targets.
   *
   * @param init - Local agent and model endpoint options.
   */
  constructor(init: LocalAgentConfigInit = {}) {
    let vertex = init.vertex ?? null;
    if (vertex === null) {
      const v1 = (process.env.GOOGLE_GENAI_USE_VERTEXAI ?? "").toLowerCase();
      const v2 = (process.env.GOOGLE_GENAI_USE_ENTERPRISE ?? "").toLowerCase();
      if (v1 === "true" || v1 === "1" || v2 === "true" || v2 === "1") {
        vertex = true;
      }
    }

    super(init);
    this.model =
      init.model instanceof ModelTarget ? init.model.clone() : (init.model ?? null);
    this.apiKey = init.apiKey ?? null;
    this.vertex = vertex;
    this.project = init.project ?? null;
    this.location = init.location ?? null;
    this.binaryPath = init.binaryPath ?? null;
    this.models = this._mergeModelsList(init.models ?? null);
  }

  /**
   * Builds the default {@link ModelEndpoint} ({@link VertexEndpoint} when
   * {@link vertex} is truthy, otherwise {@link GeminiAPIEndpoint}) used for
   * shorthand and fallback model targets.
   *
   * @returns A newly constructed {@link ModelEndpoint}.
   */
  _buildShorthandEndpoint(): ModelEndpoint {
    if (this.vertex) {
      return new VertexEndpoint({
        project: this.project,
        location: this.location,
        apiKey: this.apiKey,
      });
    }
    return new GeminiAPIEndpoint({ apiKey: this.apiKey });
  }

  /** Resolves the optional shorthand {@link model} setting into zero or one {@link ModelTarget}. */
  private _buildShorthandModels(endpoint: ModelEndpoint): ModelTarget[] {
    if (this.model === null) return [];
    if (this.model instanceof ModelTarget) {
      const copy = this.model.clone();
      if (!copy.endpoint) {
        copy.endpoint = endpoint.clone();
      }
      return [copy];
    }
    return [
      new ModelTarget({
        name: this.model,
        types: [ModelType.TEXT],
        endpoint: endpoint.clone(),
      }),
    ];
  }

  /** Builds fallback default text and image-generation {@link ModelTarget} entries. */
  private _buildDefaultModels(endpoint: ModelEndpoint): ModelTarget[] {
    return [
      new ModelTarget({
        name: DEFAULT_MODEL,
        types: [ModelType.TEXT],
        endpoint: endpoint.clone(),
      }),
      new ModelTarget({
        name: DEFAULT_IMAGE_GENERATION_MODEL,
        types: [ModelType.IMAGE],
        endpoint: endpoint.clone(),
      }),
    ];
  }

  /**
   * Combines explicit `models`, shorthand `model`, and fallback defaults for
   * any {@link ModelType} (`TEXT`/`IMAGE`) not yet covered.
   */
  private _mergeModelsList(explicitModels: ModelTarget[] | null): ModelTarget[] {
    const endpoint = this._buildShorthandEndpoint();
    const merged: ModelTarget[] = [
      ...(explicitModels ? explicitModels.map((m) => m.clone()) : []),
      ...this._buildShorthandModels(endpoint),
    ];

    const existingTypes = new Set<ModelType>();
    for (const m of merged) {
      for (const t of m.types) existingTypes.add(t);
    }

    for (const defModel of this._buildDefaultModels(endpoint)) {
      if (!defModel.types.some((t) => existingTypes.has(t))) {
        merged.push(defModel);
      }
    }
    return merged;
  }

  /**
   * Creates a deep copy of this configuration with optional field overrides,
   * preserving {@link _explicitFields} tracking for preset methods.
   *
   * @param updates - Partial property overrides applied to the cloned configuration.
   * @returns A new {@link LocalAgentConfig} instance with merged settings.
   */
  clone(updates: Record<string, unknown> = {}): this {
    const next = new LocalAgentConfig({
      systemInstructions:
        "systemInstructions" in updates
          ? (updates.systemInstructions as any)
          : typeof this.systemInstructions === "string" || this.systemInstructions === null
            ? this.systemInstructions
            : this.systemInstructions.clone(),
      capabilities:
        "capabilities" in updates
          ? (updates.capabilities as any)
          : this.capabilities.clone(),
      tools: "tools" in updates ? (updates.tools as any) : [...this.tools],
      policies: "policies" in updates ? (updates.policies as any) : [...this.policies],
      hooks: "hooks" in updates ? (updates.hooks as any) : [...this.hooks],
      triggers: "triggers" in updates ? (updates.triggers as any) : [...this.triggers],
      mcpServers:
        "mcpServers" in updates
          ? (updates.mcpServers as any)
          : this.mcpServers.map((m) => m.clone()),
      workspaces: "workspaces" in updates ? (updates.workspaces as any) : [...this.workspaces],
      env: "env" in updates ? (updates.env as any) : this.env ? { ...this.env } : null,
      conversationId:
        "conversationId" in updates ? (updates.conversationId as any) : this.conversationId,
      sessionContinuationMode:
        "sessionContinuationMode" in updates
          ? (updates.sessionContinuationMode as any)
          : this.sessionContinuationMode,
      saveDir: "saveDir" in updates ? (updates.saveDir as any) : this.saveDir,
      appDataDir: "appDataDir" in updates ? (updates.appDataDir as any) : this.appDataDir,
      responseSchema:
        "responseSchema" in updates ? (updates.responseSchema as any) : this.responseSchema,
      skillsPaths: "skillsPaths" in updates ? (updates.skillsPaths as any) : [...this.skillsPaths],
      inlineSkills:
        "inlineSkills" in updates
          ? (updates.inlineSkills as any)
          : this.inlineSkills.map((s) => s.clone()),
      subagents:
        "subagents" in updates
          ? (updates.subagents as any)
          : this.subagents.map((s) => s.clone()),
      debugConfig:
        "debugConfig" in updates
          ? (updates.debugConfig as any)
          : this.debugConfig
            ? this.debugConfig.clone()
            : null,
      retryConfig:
        "retryConfig" in updates
          ? (updates.retryConfig as any)
          : this.retryConfig
            ? this.retryConfig.clone()
            : null,
      budgetConfig:
        "budgetConfig" in updates
          ? (updates.budgetConfig as any)
          : this.budgetConfig
            ? this.budgetConfig.clone()
            : null,
      compactionConfig:
        "compactionConfig" in updates
          ? (updates.compactionConfig as any)
          : this.compactionConfig
            ? this.compactionConfig.clone()
            : null,
      model:
        "model" in updates
          ? (updates.model as any)
          : this.model instanceof ModelTarget
            ? this.model.clone()
            : this.model,
      models:
        "models" in updates
          ? (updates.models as any)
          : this.models.map((m) => m.clone()),
      apiKey: "apiKey" in updates ? (updates.apiKey as any) : this.apiKey,
      vertex: "vertex" in updates ? (updates.vertex as any) : this.vertex,
      project: "project" in updates ? (updates.project as any) : this.project,
      location: "location" in updates ? (updates.location as any) : this.location,
      binaryPath: "binaryPath" in updates ? (updates.binaryPath as any) : this.binaryPath,
    });
    next._explicitFields.clear();
    for (const f of this._explicitFields) next._explicitFields.add(f);
    for (const [k, v] of Object.entries(updates)) {
      if (v !== undefined) next._explicitFields.add(k);
    }
    return next as this;
  }

  /**
   * Instantiates the registered `LocalConnectionStrategy` for this configuration.
   *
   * @param deps - Runtime tool and hook runners bound to the session.
   * @returns A configured {@link ConnectionStrategy}.
   * @throws {Error} If `registerLocalStrategyFactory` has not been invoked yet.
   */
  createStrategy(deps: {
    toolRunner: ToolRunner;
    hookRunner: HookRunner;
  }): ConnectionStrategy {
    if (!_localStrategyFactory) {
      throw new Error(
        "LocalConnectionStrategy is not registered. Import from '@lukehutch/agy-ts-api' or '@lukehutch/agy-ts-api/connections/local'.",
      );
    }
    return _localStrategyFactory(this, deps);
  }
}
