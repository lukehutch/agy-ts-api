/**
 * Canonical SDK boundary types, enums, capability/retry/budget/MCP configs,
 * step & usage models, hook payloads, streaming `ChatResponse` / `WorkflowResult`,
 * multimodal content primitives, and the exception hierarchy.
 *
 * Port of `google.antigravity.types` (v0.1.24).
 *
 * @module
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_IMAGE_GENERATION_MODEL,
  DEFAULT_MODEL,
  GeminiAPIEndpoint,
  GeminiModelOptions,
  MAX_INT32,
  MAX_INT64,
  MAX_UINT32,
  ModelEndpoint,
  ModelTarget,
  ModelType,
  ServiceTier,
  ThinkingLevel,
  VertexEndpoint,
} from "./models.js";

/** Re-exported model defaults, enums, and endpoint types for parity with `google.antigravity.types`. */
export {
  DEFAULT_IMAGE_GENERATION_MODEL,
  DEFAULT_MODEL,
  GeminiAPIEndpoint,
  GeminiModelOptions,
  ModelEndpoint,
  ModelTarget,
  ModelType,
  ServiceTier,
  ThinkingLevel,
  VertexEndpoint,
};

/**
 * Legacy builtin tool name superseded by {@link BuiltinTools.INVOKE_SUBAGENT}.
 * Normalized automatically by {@link normalizeBuiltinToolName} when no MCP server name is present.
 */
export const DEPRECATED_START_SUBAGENT = "start_subagent";

// =============================================================================
// System Instructions & Behavior
// =============================================================================

/**
 * Initialization options for {@link SystemInstructionSection}.
 */
export interface SystemInstructionSectionInit {
  /** Instruction body text injected into the prompt section. */
  content: string;
  /** Optional XML/tag section title. Defaults to `"user_system_instructions"`. */
  title?: string;
}

/**
 * A titled section appended to {@link TemplatedSystemInstructions}.
 */
export class SystemInstructionSection {
  /** Instruction body text. */
  content: string;
  /** Section header/tag title. */
  title: string;

  /**
   * Creates a `SystemInstructionSection`.
   *
   * @param init - Section content and optional title (defaults to `"user_system_instructions"`).
   */
  constructor(init: SystemInstructionSectionInit) {
    this.content = init.content;
    this.title = init.title ?? "user_system_instructions";
  }

  /**
   * Creates an independent copy of this section.
   *
   * @returns A cloned `SystemInstructionSection`.
   */
  clone(): SystemInstructionSection {
    return new SystemInstructionSection({ content: this.content, title: this.title });
  }
}

/**
 * Initialization options for {@link CustomSystemInstructions}.
 */
export interface CustomSystemInstructionsInit {
  /** Complete custom system prompt text replacing the default prompt template. */
  text: string;
  /** Optional title metadata for the custom instruction block. */
  title?: string | null;
}

/**
 * Full-replacement custom system instructions overriding the built-in Antigravity prompt template.
 */
export class CustomSystemInstructions {
  /** Discriminant tag identifying custom instructions. */
  readonly kind = "custom" as const;
  /** Complete system instruction text. */
  text: string;
  /** Optional title label, or `null`. */
  title: string | null;

  /**
   * Creates a `CustomSystemInstructions` instance.
   *
   * @param init - Custom prompt text and optional title.
   */
  constructor(init: CustomSystemInstructionsInit) {
    this.text = init.text;
    this.title = init.title ?? null;
  }

  /**
   * Creates an independent copy of these custom instructions.
   *
   * @returns A cloned `CustomSystemInstructions`.
   */
  clone(): CustomSystemInstructions {
    return new CustomSystemInstructions({ text: this.text, title: this.title });
  }
}

/**
 * Initialization options for {@link TemplatedSystemInstructions}.
 */
export interface TemplatedSystemInstructionsInit {
  /** Optional custom persona/identity preamble replacing the default identity section. */
  identity?: string | null;
  /** Additional titled sections appended to the default Antigravity system prompt. */
  sections?: Array<SystemInstructionSection | SystemInstructionSectionInit>;
}

/**
 * Structured system instructions that preserve the built-in Antigravity prompt
 * template while customizing the agent's identity and appending extra sections.
 */
export class TemplatedSystemInstructions {
  /** Discriminant tag identifying templated instructions. */
  readonly kind = "templated" as const;
  /** Custom identity preamble, or `null` to keep the default identity. */
  identity: string | null;
  /** Appended instruction sections. */
  sections: SystemInstructionSection[];

  /**
   * Creates a `TemplatedSystemInstructions` instance.
   *
   * @param init - Optional custom identity string and additional sections.
   */
  constructor(init: TemplatedSystemInstructionsInit = {}) {
    this.identity = init.identity ?? null;
    this.sections = (init.sections ?? []).map((s) =>
      s instanceof SystemInstructionSection ? s.clone() : new SystemInstructionSection(s),
    );
  }

  /**
   * Creates an independent deep copy of these templated instructions.
   *
   * @returns A cloned `TemplatedSystemInstructions`.
   */
  clone(): TemplatedSystemInstructions {
    return new TemplatedSystemInstructions({
      identity: this.identity,
      sections: this.sections.map((s) => s.clone()),
    });
  }
}

/**
 * Union of supported structured system instruction forms accepted by `AgentConfig` and `SubagentConfig`.
 */
export type SystemInstructions = CustomSystemInstructions | TemplatedSystemInstructions;

/**
 * High-level operating mode controlling how an agent interacts with the user and tools.
 */
export enum AgentBehavior {
  /** Executes tasks end-to-end without pausing for interactive clarification. */
  AUTONOMOUS = "autonomous",
  /** May invoke `ask_question` to gather clarifying input from the user mid-turn. */
  INTERACTIVE = "interactive",
  /** Minimal-scaffolding mode with reduced prompt/behavioral guidance. */
  MINIMAL = "minimal",
}

// =============================================================================
// BuiltinTools & Capabilities
// =============================================================================

/**
 * Canonical wire names of all built-in tools provided by the Antigravity runtime.
 */
export enum BuiltinTools {
  /** @deprecated Lists files/directories; prefer `RUN_COMMAND` or modern file tools. */
  LIST_DIR = "list_directory",
  /** @deprecated Searches directory contents; prefer `RUN_COMMAND` or modern file tools. */
  SEARCH_DIR = "search_directory",
  /** @deprecated Finds files by pattern; prefer `RUN_COMMAND` or modern file tools. */
  FIND_FILE = "find_file",
  /** Reads text or media file contents from the workspace. */
  VIEW_FILE = "view_file",
  /** Creates or overwrites files in the workspace. */
  CREATE_FILE = "create_file",
  /** Applies targeted edits to existing files. */
  EDIT_FILE = "edit_file",
  /** Executes shell commands inside the workspace (optionally sandboxed). */
  RUN_COMMAND = "run_command",
  /** Prompts the user with structured multiple-choice or freeform questions. */
  ASK_QUESTION = "ask_question",
  /** Spawns and communicates with a subagent. */
  INVOKE_SUBAGENT = "invoke_subagent",
  /** Executes an orchestrated Python workflow script. */
  RUN_WORKFLOW = "run_workflow",
  /** Generates or edits images via the configured image model. */
  GENERATE_IMAGE = "generate_image",
  /** Searches the web for up-to-date information. */
  SEARCH_WEB = "search_web",
  /** Fetches and extracts readable content from a URL. */
  READ_URL_CONTENT = "read_url_content",
  /** Schedules deferred one-shot timers or recurring wakeups. */
  SCHEDULE = "schedule",
  /** Terminates a turn with a schema-validated structured output payload. */
  FINISH = "finish",
}

/**
 * Predefined {@link BuiltinTools} collections matching `BuiltinTools.<classmethod>()`
 * from the Python SDK.
 */
export const BuiltinToolSets = {
  /** Deprecated alias for `BuiltinTools.INVOKE_SUBAGENT`. */
  START_SUBAGENT: BuiltinTools.INVOKE_SUBAGENT,

  /**
   * Returns built-in tools that do not modify local files or run arbitrary commands.
   *
   * @returns `[VIEW_FILE, READ_URL_CONTENT, SCHEDULE, FINISH]`.
   */
  readOnly(): BuiltinTools[] {
    return [
      BuiltinTools.VIEW_FILE,
      BuiltinTools.READ_URL_CONTENT,
      BuiltinTools.SCHEDULE,
      BuiltinTools.FINISH,
    ];
  },

  /**
   * Returns all built-in tools except `RUN_COMMAND` and deprecated directory tools.
   *
   * @returns List of non-shell built-in tools.
   */
  nondestructive(): BuiltinTools[] {
    return [
      BuiltinTools.VIEW_FILE,
      BuiltinTools.CREATE_FILE,
      BuiltinTools.EDIT_FILE,
      BuiltinTools.ASK_QUESTION,
      BuiltinTools.INVOKE_SUBAGENT,
      BuiltinTools.RUN_WORKFLOW,
      BuiltinTools.GENERATE_IMAGE,
      BuiltinTools.SEARCH_WEB,
      BuiltinTools.READ_URL_CONTENT,
      BuiltinTools.SCHEDULE,
      BuiltinTools.FINISH,
    ];
  },

  /**
   * Returns every member of {@link BuiltinTools}, including deprecated tools and `ASK_QUESTION`.
   *
   * @returns All built-in tools.
   */
  allTools(): BuiltinTools[] {
    return Object.values(BuiltinTools);
  },

  /**
   * Returns the core file inspection and modification tools.
   *
   * @returns `[VIEW_FILE, CREATE_FILE, EDIT_FILE]`.
   */
  fileTools(): BuiltinTools[] {
    return [BuiltinTools.VIEW_FILE, BuiltinTools.CREATE_FILE, BuiltinTools.EDIT_FILE];
  },

  /**
   * Returns an empty tool list (disabling all built-in tools).
   *
   * @returns `[]`.
   */
  none(): BuiltinTools[] {
    return [];
  },

  /**
   * Returns the minimal coding toolset: shell command execution plus core file tools.
   *
   * @returns `[RUN_COMMAND, VIEW_FILE, CREATE_FILE, EDIT_FILE]`.
   */
  minimal(): BuiltinTools[] {
    return [
      BuiltinTools.RUN_COMMAND,
      BuiltinTools.VIEW_FILE,
      BuiltinTools.CREATE_FILE,
      BuiltinTools.EDIT_FILE,
    ];
  },

  /**
   * Returns the legacy directory tools superseded by modern workflows.
   *
   * @returns `[LIST_DIR, SEARCH_DIR, FIND_FILE]`.
   */
  deprecated(): BuiltinTools[] {
    return [BuiltinTools.LIST_DIR, BuiltinTools.SEARCH_DIR, BuiltinTools.FIND_FILE];
  },

  /**
   * Returns the default active built-in toolset (all tools except `ASK_QUESTION`
   * and deprecated directory tools).
   *
   * @returns Default enabled built-in tools.
   */
  default(): BuiltinTools[] {
    const excluded = new Set<BuiltinTools>([
      BuiltinTools.ASK_QUESTION,
      ...BuiltinToolSets.deprecated(),
    ]);
    return BuiltinToolSets.allTools().filter((t) => !excluded.has(t));
  },
} as const;

/**
 * Normalizes deprecated built-in tool names (`"start_subagent"` -> `"invoke_subagent"`)
 * when the tool does not belong to an MCP server.
 *
 * @param name - Raw tool name or {@link BuiltinTools} value.
 * @param options - Optional context specifying an MCP `serverName` (when present, names are preserved verbatim).
 * @returns Normalized tool name string.
 */
export function normalizeBuiltinToolName(
  name: BuiltinTools | string,
  options?: { serverName?: string | null },
): string {
  if (name === DEPRECATED_START_SUBAGENT && !options?.serverName) {
    return BuiltinTools.INVOKE_SUBAGENT;
  }
  return name;
}

/**
 * Type guard checking whether `name` is a recognized {@link BuiltinTools} wire name.
 *
 * @param name - Tool name string to test.
 * @returns `true` if `name` is one of the `BuiltinTools` enum values.
 */
export function isBuiltinTool(name: string): name is BuiltinTools {
  return (Object.values(BuiltinTools) as string[]).includes(name);
}

/**
 * Initialization options for {@link ToolOutputTruncationConfig}.
 */
export interface ToolOutputTruncationConfigInit {
  /** Maximum number of tokens retained from a single tool output; integer in `[0, MAX_INT32]`. */
  maxTokens: number;
}

/**
 * Controls truncation of large tool outputs before they are fed back to the model.
 */
export class ToolOutputTruncationConfig {
  /** Maximum token count kept per tool output (`0` disables output retention). */
  maxTokens: number;

  /**
   * Constructs and validates a `ToolOutputTruncationConfig`.
   *
   * @param init - Configuration object or raw `maxTokens` integer.
   * @throws `RangeError` if `maxTokens` is not an integer in `[0, MAX_INT32]`.
   */
  constructor(init: ToolOutputTruncationConfigInit | number) {
    const maxTokens = typeof init === "number" ? init : init.maxTokens;
    if (!Number.isInteger(maxTokens) || maxTokens < 0 || maxTokens > MAX_INT32) {
      throw new RangeError(
        `maxTokens must be an integer in [0, ${MAX_INT32}], got ${maxTokens}`,
      );
    }
    this.maxTokens = maxTokens;
  }

  /**
   * Creates an independent copy of this truncation config.
   *
   * @returns A cloned `ToolOutputTruncationConfig`.
   */
  clone(): ToolOutputTruncationConfig {
    return new ToolOutputTruncationConfig({ maxTokens: this.maxTokens });
  }
}

/**
 * Initialization options for {@link RunCommandConfig}.
 */
export interface RunCommandConfigInit {
  /** Whether background daemon commands (`IsDaemon`) are permitted. Defaults to `false`. */
  enableDaemons?: boolean;
  /** Optional per-command execution timeout in seconds (must be finite and `> 0`). */
  timeoutSeconds?: number | null;
  /** Whether shell commands execute inside the OS sandbox when available. Defaults to `false`. */
  enableSandbox?: boolean;
}

/**
 * Runtime configuration for the built-in `run_command` shell execution tool.
 */
export class RunCommandConfig {
  /** Whether long-running background daemon commands are enabled. */
  enableDaemons: boolean;
  /** Per-command timeout in seconds, or `null` for backend default. */
  timeoutSeconds: number | null;
  /** Whether command sandboxing is requested. */
  enableSandbox: boolean;

  /**
   * Constructs and validates a `RunCommandConfig`.
   *
   * @param init - Optional daemon, timeout, and sandbox settings.
   * @throws `RangeError` if `timeoutSeconds` is provided and is not a finite positive number.
   */
  constructor(init: RunCommandConfigInit = {}) {
    this.enableDaemons = init.enableDaemons ?? false;
    this.timeoutSeconds = init.timeoutSeconds ?? null;
    this.enableSandbox = init.enableSandbox ?? false;

    if (this.timeoutSeconds !== null) {
      if (!Number.isFinite(this.timeoutSeconds) || this.timeoutSeconds <= 0) {
        throw new RangeError(
          `timeoutSeconds must be > 0, got ${this.timeoutSeconds}`,
        );
      }
    }
  }

  /**
   * Creates an independent copy of this `RunCommandConfig`.
   *
   * @returns A cloned `RunCommandConfig`.
   */
  clone(): RunCommandConfig {
    return new RunCommandConfig({
      enableDaemons: this.enableDaemons,
      timeoutSeconds: this.timeoutSeconds,
      enableSandbox: this.enableSandbox,
    });
  }
}

/**
 * Initialization options for {@link SubagentCapabilities}.
 */
export interface SubagentCapabilitiesInit {
  /** Behavioral mode for the subagent. Defaults to {@link AgentBehavior.AUTONOMOUS}. */
  agentBehavior?: AgentBehavior;
  /** Allowlist of child subagent type names this subagent may invoke, or `null` for unrestricted. */
  allowedSubagents?: string[] | null;
  /** Explicit allowlist of built-in tools (mutually exclusive with `disabledTools`). */
  enabledTools?: BuiltinTools[] | null;
  /** Explicit denylist of built-in tools removed from the defaults (mutually exclusive with `enabledTools`). */
  disabledTools?: BuiltinTools[] | null;
  /** Optional `run_command` configuration override for this subagent. */
  runCommandConfig?: RunCommandConfig | RunCommandConfigInit | null;
}

/**
 * Tooling and behavioral restrictions applied to a configured {@link SubagentConfig}.
 */
export class SubagentCapabilities {
  /** Operating mode for the subagent. */
  agentBehavior: AgentBehavior;
  /** Permitted nested subagent type names, or `null`. */
  allowedSubagents: string[] | null;
  /** Explicit allowlist of enabled built-in tools, or `null`. */
  enabledTools: BuiltinTools[] | null;
  /** Explicit denylist of disabled built-in tools, or `null`. */
  disabledTools: BuiltinTools[] | null;
  /** Optional `run_command` settings for this subagent. */
  runCommandConfig: RunCommandConfig | null;

  /**
   * Constructs and validates `SubagentCapabilities`.
   *
   * @param init - Optional behavior, subagent allowlist, tool filters, and command config.
   * @throws `Error` if both `enabledTools` and `disabledTools` are specified, or if `allowedSubagents` is set while subagent/workflow invocation tools are disabled.
   */
  constructor(init: SubagentCapabilitiesInit = {}) {
    this.agentBehavior = init.agentBehavior ?? AgentBehavior.AUTONOMOUS;
    this.allowedSubagents = init.allowedSubagents ? [...init.allowedSubagents] : null;
    this.enabledTools = init.enabledTools ? [...init.enabledTools] : null;
    this.disabledTools = init.disabledTools ? [...init.disabledTools] : null;
    this.runCommandConfig = init.runCommandConfig
      ? init.runCommandConfig instanceof RunCommandConfig
        ? init.runCommandConfig.clone()
        : new RunCommandConfig(init.runCommandConfig)
      : null;

    if (this.enabledTools !== null && this.disabledTools !== null) {
      throw new Error("enabledTools and disabledTools should be mutually exclusive.");
    }

    const subagentDisabled =
      (this.disabledTools !== null &&
        this.disabledTools.includes(BuiltinTools.INVOKE_SUBAGENT) &&
        this.disabledTools.includes(BuiltinTools.RUN_WORKFLOW)) ||
      (this.enabledTools !== null &&
        !this.enabledTools.includes(BuiltinTools.INVOKE_SUBAGENT) &&
        !this.enabledTools.includes(BuiltinTools.RUN_WORKFLOW));

    if (subagentDisabled && this.allowedSubagents !== null) {
      throw new Error(
        "allowedSubagents cannot be specified when INVOKE_SUBAGENT is disabled or omitted from enabledTools.",
      );
    }

    if (
      this.enabledTools !== null &&
      this.enabledTools.includes(BuiltinTools.ASK_QUESTION) &&
      this.agentBehavior !== AgentBehavior.INTERACTIVE
    ) {
      console.warn(
        "BuiltinTools.ASK_QUESTION is enabled on subagent, but agentBehavior is not INTERACTIVE.",
      );
    }
  }

  /**
   * Creates an independent deep copy of these subagent capabilities.
   *
   * @returns A cloned `SubagentCapabilities`.
   */
  clone(): SubagentCapabilities {
    return new SubagentCapabilities({
      agentBehavior: this.agentBehavior,
      allowedSubagents: this.allowedSubagents ? [...this.allowedSubagents] : null,
      enabledTools: this.enabledTools ? [...this.enabledTools] : null,
      disabledTools: this.disabledTools ? [...this.disabledTools] : null,
      runCommandConfig: this.runCommandConfig ? this.runCommandConfig.clone() : null,
    });
  }
}

/**
 * Initialization options for {@link InlineSkill}.
 */
export interface InlineSkillInit {
  /** Unique identifier name of the skill. */
  name: string;
  /** Short summary explaining when the agent should activate this skill. */
  description: string;
  /** Full Markdown/instruction body of the skill. */
  content: string;
  /** Optional list of tool names explicitly allowed by this skill. */
  allowedTools?: string[];
  /** Optional list of tool names required for this skill to function. */
  dependentTools?: string[];
  /** Optional list of other skill names this skill depends on. */
  dependentSkills?: string[];
  /** Optional arbitrary string key-value metadata attached to the skill. */
  metadata?: Record<string, string>;
}

/**
 * In-memory skill definition supplied directly in code rather than loaded from a `SKILL.md` path.
 */
export class InlineSkill {
  /** Skill name. */
  name: string;
  /** Skill discovery description. */
  description: string;
  /** Full skill instruction body. */
  content: string;
  /** Explicitly allowed tool names. */
  allowedTools: string[];
  /** Required tool names. */
  dependentTools: string[];
  /** Required sibling skill names. */
  dependentSkills: string[];
  /** Key-value string metadata. */
  metadata: Record<string, string>;

  /**
   * Creates an `InlineSkill` instance, defensively copying arrays and metadata.
   *
   * @param init - Skill name, description, content, and optional dependencies/metadata.
   */
  constructor(init: InlineSkillInit) {
    this.name = init.name;
    this.description = init.description;
    this.content = init.content;
    this.allowedTools = init.allowedTools ? [...init.allowedTools] : [];
    this.dependentTools = init.dependentTools ? [...init.dependentTools] : [];
    this.dependentSkills = init.dependentSkills ? [...init.dependentSkills] : [];
    this.metadata = init.metadata ? { ...init.metadata } : {};
  }

  /**
   * Creates an independent deep copy of this `InlineSkill`.
   *
   * @returns A cloned `InlineSkill`.
   */
  clone(): InlineSkill {
    return new InlineSkill({
      name: this.name,
      description: this.description,
      content: this.content,
      allowedTools: [...this.allowedTools],
      dependentTools: [...this.dependentTools],
      dependentSkills: [...this.dependentSkills],
      metadata: { ...this.metadata },
    });
  }
}

/**
 * Subagent skill policy that inherits skills from the parent agent (optionally
 * filtered by `skillNames` and augmented with `extraSkillsPaths`).
 */
export class SubagentInheritSkillsConfig {
  /** Specific parent skill names to inherit (empty means inherit all parent skills). */
  skillNames: string[];
  /** Additional filesystem paths scanned for extra skills available to this subagent. */
  extraSkillsPaths: string[];

  /**
   * Creates a `SubagentInheritSkillsConfig`.
   *
   * @param init - Optional subset of `skillNames` and `extraSkillsPaths`.
   */
  constructor(init: { skillNames?: string[]; extraSkillsPaths?: string[] } = {}) {
    this.skillNames = init.skillNames ? [...init.skillNames] : [];
    this.extraSkillsPaths = init.extraSkillsPaths ? [...init.extraSkillsPaths] : [];
  }

  /**
   * Creates an independent deep copy of this configuration.
   *
   * @returns A cloned `SubagentInheritSkillsConfig`.
   */
  clone(): SubagentInheritSkillsConfig {
    return new SubagentInheritSkillsConfig({
      skillNames: [...this.skillNames],
      extraSkillsPaths: [...this.extraSkillsPaths],
    });
  }
}

/**
 * Subagent skill policy that disables all skills for the subagent.
 */
export class SubagentNoneSkillsConfig {
  /** Discriminant tag indicating no skills are exposed. */
  readonly kind = "none" as const;

  /**
   * Creates a new `SubagentNoneSkillsConfig` instance.
   *
   * @returns A cloned `SubagentNoneSkillsConfig`.
   */
  clone(): SubagentNoneSkillsConfig {
    return new SubagentNoneSkillsConfig();
  }
}

/**
 * Subagent skill policy that replaces parent skills with an explicit set of
 * skill paths and/or {@link InlineSkill} definitions.
 */
export class SubagentOverrideSkillsConfig {
  /** Filesystem directories/files containing replacement skills. */
  skillsPaths: string[];
  /** Inline replacement skills. */
  inlineSkills: InlineSkill[];

  /**
   * Constructs and validates a `SubagentOverrideSkillsConfig`.
   *
   * @param init - Replacement `skillsPaths` and/or `inlineSkills` (at least one must be non-empty).
   * @throws `Error` if both `skillsPaths` and `inlineSkills` are empty.
   */
  constructor(init: { skillsPaths?: string[]; inlineSkills?: Array<InlineSkill | InlineSkillInit> } = {}) {
    this.skillsPaths = init.skillsPaths ? [...init.skillsPaths] : [];
    this.inlineSkills = (init.inlineSkills ?? []).map((s) =>
      s instanceof InlineSkill ? s.clone() : new InlineSkill(s),
    );
    if (this.skillsPaths.length === 0 && this.inlineSkills.length === 0) {
      throw new Error(
        "SubagentOverrideSkillsConfig requires at least one of skillsPaths or inlineSkills to be non-empty. Use SubagentNoneSkillsConfig to disable all skills.",
      );
    }
  }

  /**
   * Creates an independent deep copy of this override configuration.
   *
   * @returns A cloned `SubagentOverrideSkillsConfig`.
   */
  clone(): SubagentOverrideSkillsConfig {
    return new SubagentOverrideSkillsConfig({
      skillsPaths: [...this.skillsPaths],
      inlineSkills: this.inlineSkills.map((s) => s.clone()),
    });
  }
}

/**
 * Initialization options for {@link SubagentSkillsConfig}.
 * At most one of `inheritConfig`, `noneConfig`, or `overrideConfig` may be set.
 */
export interface SubagentSkillsConfigInit {
  /** Inherit parent agent skills (optionally filtered/augmented). */
  inheritConfig?: SubagentInheritSkillsConfig | null;
  /** Disable all skills for the subagent. */
  noneConfig?: SubagentNoneSkillsConfig | null;
  /** Replace parent skills with explicit paths and/or inline skills. */
  overrideConfig?: SubagentOverrideSkillsConfig | null;
}

/**
 * Discriminated wrapper holding a subagent's mutually exclusive skill configuration
 * (`inheritConfig`, `noneConfig`, or `overrideConfig`).
 */
export class SubagentSkillsConfig {
  /** Inherit-mode configuration, or `null`. */
  inheritConfig: SubagentInheritSkillsConfig | null;
  /** Disable-all-skills marker, or `null`. */
  noneConfig: SubagentNoneSkillsConfig | null;
  /** Override-mode configuration, or `null`. */
  overrideConfig: SubagentOverrideSkillsConfig | null;

  /**
   * Constructs and validates a `SubagentSkillsConfig`.
   *
   * @param init - At most one of `inheritConfig`, `noneConfig`, or `overrideConfig`.
   * @throws `Error` if more than one mode is simultaneously populated.
   */
  constructor(init: SubagentSkillsConfigInit = {}) {
    this.inheritConfig = init.inheritConfig ? init.inheritConfig.clone() : null;
    this.noneConfig = init.noneConfig ? init.noneConfig.clone() : null;
    this.overrideConfig = init.overrideConfig ? init.overrideConfig.clone() : null;

    const setFields = [
      this.inheritConfig !== null ? "inheritConfig" : null,
      this.noneConfig !== null ? "noneConfig" : null,
      this.overrideConfig !== null ? "overrideConfig" : null,
    ].filter((x): x is string => x !== null);

    if (setFields.length > 1) {
      throw new Error(
        `At most one of inheritConfig, noneConfig, or overrideConfig may be set; got ${JSON.stringify(setFields)}.`,
      );
    }
  }

  /**
   * Coerces any shorthand skill configuration variant (`SubagentInheritSkillsConfig`,
   * `SubagentNoneSkillsConfig`, `SubagentOverrideSkillsConfig`, plain init object,
   * or existing `SubagentSkillsConfig`) into a normalized `SubagentSkillsConfig`.
   *
   * @param v - Input skill config variant, or `null`/`undefined`.
   * @returns Normalized `SubagentSkillsConfig`, or `null` if `v` is nullish.
   */
  static coerce(
    v:
      | SubagentSkillsConfig
      | SubagentInheritSkillsConfig
      | SubagentNoneSkillsConfig
      | SubagentOverrideSkillsConfig
      | SubagentSkillsConfigInit
      | null
      | undefined,
  ): SubagentSkillsConfig | null {
    if (v === null || v === undefined) {
      return null;
    }
    if (v instanceof SubagentSkillsConfig) {
      return v.clone();
    }
    if (v instanceof SubagentInheritSkillsConfig) {
      return new SubagentSkillsConfig({ inheritConfig: v });
    }
    if (v instanceof SubagentNoneSkillsConfig) {
      return new SubagentSkillsConfig({ noneConfig: v });
    }
    if (v instanceof SubagentOverrideSkillsConfig) {
      return new SubagentSkillsConfig({ overrideConfig: v });
    }
    return new SubagentSkillsConfig(v);
  }

  /**
   * Creates an independent deep copy of this `SubagentSkillsConfig`.
   *
   * @returns A cloned `SubagentSkillsConfig`.
   */
  clone(): SubagentSkillsConfig {
    return new SubagentSkillsConfig({
      inheritConfig: this.inheritConfig,
      noneConfig: this.noneConfig,
      overrideConfig: this.overrideConfig,
    });
  }
}

/**
 * Tool reference accepted by {@link SubagentConfig}: a callable function,
 * a schema-bearing tool descriptor object, or a registered tool name string.
 */
export type ToolLike = ((...args: any[]) => any) | { name: string; fn?: (...args: any[]) => any; inputSchema?: Record<string, unknown> } | string;

/**
 * Initialization options for {@link SubagentConfig}.
 */
export interface SubagentConfigInit {
  /** Unique subagent type identifier referenced by `invoke_subagent`. */
  name: string;
  /** Description guiding the parent agent on when to delegate to this subagent. */
  description: string;
  /** Optional custom or templated system instructions for the subagent. */
  systemInstructions?: string | SystemInstructions | null;
  /** Optional tool and behavior restrictions for the subagent. */
  capabilities?: SubagentCapabilities | SubagentCapabilitiesInit | null;
  /** Optional custom tools (or tool names) available to the subagent. */
  tools?: ToolLike[] | null;
  /** Optional model identifier override for this subagent. */
  model?: string | null;
  /** Optional skill inheritance/override policy (coerced via {@link SubagentSkillsConfig.coerce}). */
  skillsConfig?:
    | SubagentSkillsConfig
    | SubagentInheritSkillsConfig
    | SubagentNoneSkillsConfig
    | SubagentOverrideSkillsConfig
    | SubagentSkillsConfigInit
    | null;
}

/**
 * Declarative definition of a custom subagent type registered on an `AgentConfig`.
 */
export class SubagentConfig {
  /** Unique subagent type name. */
  name: string;
  /** Purpose description shown to the parent agent. */
  description: string;
  /** System instructions override, or `null` to inherit defaults. */
  systemInstructions: string | SystemInstructions | null;
  /** Subagent capabilities override, or `null`. */
  capabilities: SubagentCapabilities | null;
  /** Tools granted to the subagent. */
  tools: ToolLike[];
  /** Model override for the subagent, or `null` to inherit the parent model. */
  model: string | null;
  /** Normalized skills configuration, or `null`. */
  skillsConfig: SubagentSkillsConfig | null;

  /**
   * Constructs a `SubagentConfig` with cloned nested configurations.
   *
   * @param init - Subagent name, description, and optional instruction/capability/tool/model/skill overrides.
   */
  constructor(init: SubagentConfigInit) {
    this.name = init.name;
    this.description = init.description;
    this.systemInstructions = init.systemInstructions ?? null;
    this.capabilities = init.capabilities
      ? init.capabilities instanceof SubagentCapabilities
        ? init.capabilities.clone()
        : new SubagentCapabilities(init.capabilities)
      : null;
    this.tools = init.tools ? [...init.tools] : [];
    this.model = init.model ?? null;
    this.skillsConfig = SubagentSkillsConfig.coerce(init.skillsConfig);
  }

  /**
   * Creates an independent deep copy of this `SubagentConfig`.
   *
   * @returns A cloned `SubagentConfig`.
   */
  clone(): SubagentConfig {
    return new SubagentConfig({
      name: this.name,
      description: this.description,
      systemInstructions:
        typeof this.systemInstructions === "string" || this.systemInstructions === null
          ? this.systemInstructions
          : this.systemInstructions.clone(),
      capabilities: this.capabilities ? this.capabilities.clone() : null,
      tools: [...this.tools],
      model: this.model,
      skillsConfig: this.skillsConfig ? this.skillsConfig.clone() : null,
    });
  }
}

/**
 * Initialization options for {@link CapabilitiesConfig}.
 */
export interface CapabilitiesConfigInit {
  /** Whether subagents and workflows may be invoked. Defaults to `true`. */
  enableSubagents?: boolean;
  /** High-level agent operating mode. Defaults to {@link AgentBehavior.AUTONOMOUS}. */
  agentBehavior?: AgentBehavior;
  /** Explicit allowlist of built-in tools (mutually exclusive with `disabledTools`). */
  enabledTools?: BuiltinTools[] | null;
  /** Explicit denylist of built-in tools removed from defaults (mutually exclusive with `enabledTools`). */
  disabledTools?: BuiltinTools[] | null;
  /** @deprecated Configure CompactionConfig(tokenThreshold) directly on AgentConfig. */
  compactionThreshold?: number | null;
  /** JSON Schema string enforced on the built-in `finish` tool for structured output. */
  finishToolSchemaJson?: string | null;
  /** Maximum subagent nesting depth (`>= 1`). Requires subagents to be enabled. */
  maxSubagentDepth?: number | null;
  /** Allowlist of subagent type names that may be spawned. Requires subagents to be enabled. */
  allowedSubagents?: string[] | null;
  /** Configuration for the built-in `run_command` tool. */
  runCommandConfig?: RunCommandConfig | RunCommandConfigInit | null;
  /** Token truncation limit for tool outputs (config object, init object, or raw token count). */
  toolOutputTruncationConfig?: ToolOutputTruncationConfig | ToolOutputTruncationConfigInit | number | null;
  /** Maximum byte size of MCP tool responses; integer in `(0, MAX_INT32]`. */
  mcpMaxOutputBytes?: number | null;
}

/**
 * Controls which built-in tools, subagent settings, command execution options,
 * and output limits are enabled on a root agent.
 *
 * @example
 * ```ts
 * const capabilities = new CapabilitiesConfig({
 *   enabledTools: BuiltinToolSets.fileTools(),
 *   enableSubagents: false,
 *   toolOutputTruncationConfig: 4096,
 * });
 * ```
 */
export class CapabilitiesConfig {
  /** Whether subagent spawning is enabled. */
  enableSubagents: boolean;
  /** Agent operating behavior preset. */
  agentBehavior: AgentBehavior;
  /** Explicit built-in tool allowlist, or `null` to use defaults minus `disabledTools`. */
  enabledTools: BuiltinTools[] | null;
  /** Explicit built-in tool denylist, or `null`. */
  disabledTools: BuiltinTools[] | null;
  /** @deprecated Legacy token threshold for context compaction; prefer `CompactionConfig`. */
  compactionThreshold: number | null;
  /** JSON Schema string applied to the `finish` structured-output tool, or `null`. */
  finishToolSchemaJson: string | null;
  /** Maximum allowed subagent recursion depth, or `null` for backend default. */
  maxSubagentDepth: number | null;
  /** Permitted subagent type names, or `null` for unrestricted. */
  allowedSubagents: string[] | null;
  /** Shell execution configuration for `run_command`, or `null`. */
  runCommandConfig: RunCommandConfig | null;
  /** Tool output token truncation configuration, or `null`. */
  toolOutputTruncationConfig: ToolOutputTruncationConfig | null;
  /** Maximum byte length for MCP tool responses, or `null`. */
  mcpMaxOutputBytes: number | null;
  /** @internal Tracks which fields were explicitly provided at construction/clone time. */
  readonly _explicitFields: Set<string>;

  /**
   * Constructs and validates a `CapabilitiesConfig`.
   *
   * @param init - Optional capability flags, tool filters, and limits.
   * @throws `RangeError` if `compactionThreshold`, `maxSubagentDepth`, or `mcpMaxOutputBytes` is out of range.
   * @throws `Error` if `enabledTools` and `disabledTools` are both set, or if subagent-only options are set while subagents are disabled.
   */
  constructor(init: CapabilitiesConfigInit = {}) {
    this._explicitFields = new Set(
      Object.entries(init)
        .filter(([, v]) => v !== undefined)
        .map(([k]) => k),
    );
    this.enableSubagents = init.enableSubagents ?? true;
    this.agentBehavior = init.agentBehavior ?? AgentBehavior.AUTONOMOUS;
    this.enabledTools = init.enabledTools !== undefined && init.enabledTools !== null
      ? [...init.enabledTools]
      : null;
    this.disabledTools = init.disabledTools !== undefined && init.disabledTools !== null
      ? [...init.disabledTools]
      : null;
    this.compactionThreshold = init.compactionThreshold ?? null;
    this.finishToolSchemaJson = init.finishToolSchemaJson ?? null;
    this.maxSubagentDepth = init.maxSubagentDepth ?? null;
    this.allowedSubagents = init.allowedSubagents ? [...init.allowedSubagents] : null;
    this.runCommandConfig = init.runCommandConfig
      ? init.runCommandConfig instanceof RunCommandConfig
        ? init.runCommandConfig.clone()
        : new RunCommandConfig(init.runCommandConfig)
      : null;

    if (init.toolOutputTruncationConfig === null || init.toolOutputTruncationConfig === undefined) {
      this.toolOutputTruncationConfig = null;
    } else if (init.toolOutputTruncationConfig instanceof ToolOutputTruncationConfig) {
      this.toolOutputTruncationConfig = init.toolOutputTruncationConfig.clone();
    } else if (typeof init.toolOutputTruncationConfig === "number") {
      this.toolOutputTruncationConfig = new ToolOutputTruncationConfig(init.toolOutputTruncationConfig);
    } else {
      this.toolOutputTruncationConfig = new ToolOutputTruncationConfig(init.toolOutputTruncationConfig);
    }

    this.mcpMaxOutputBytes = init.mcpMaxOutputBytes ?? null;

    if (this.compactionThreshold !== null && (!Number.isInteger(this.compactionThreshold) || this.compactionThreshold <= 0)) {
      throw new RangeError(`compactionThreshold must be > 0, got ${this.compactionThreshold}`);
    }
    if (this.maxSubagentDepth !== null && (!Number.isInteger(this.maxSubagentDepth) || this.maxSubagentDepth < 1)) {
      throw new RangeError(`maxSubagentDepth must be >= 1, got ${this.maxSubagentDepth}`);
    }
    if (
      this.mcpMaxOutputBytes !== null &&
      (!Number.isInteger(this.mcpMaxOutputBytes) ||
        this.mcpMaxOutputBytes <= 0 ||
        this.mcpMaxOutputBytes > MAX_INT32)
    ) {
      throw new RangeError(
        `mcpMaxOutputBytes must be an integer in (0, ${MAX_INT32}], got ${this.mcpMaxOutputBytes}`,
      );
    }
    if (this.enabledTools !== null && this.disabledTools !== null) {
      throw new Error("enabledTools and disabledTools should be mutually exclusive.");
    }

    const subagentDisabled =
      !this.enableSubagents ||
      (this.disabledTools !== null &&
        this.disabledTools.includes(BuiltinTools.INVOKE_SUBAGENT) &&
        this.disabledTools.includes(BuiltinTools.RUN_WORKFLOW)) ||
      (this.enabledTools !== null &&
        !this.enabledTools.includes(BuiltinTools.INVOKE_SUBAGENT) &&
        !this.enabledTools.includes(BuiltinTools.RUN_WORKFLOW));

    if (subagentDisabled) {
      if (this.maxSubagentDepth !== null) {
        throw new Error(
          "maxSubagentDepth cannot be configured when subagents are disabled (enableSubagents=false or INVOKE_SUBAGENT not enabled).",
        );
      }
      if (this.allowedSubagents !== null) {
        throw new Error("allowedSubagents cannot be specified when subagents are disabled.");
      }
    }

    if (
      this.enabledTools !== null &&
      this.enabledTools.includes(BuiltinTools.ASK_QUESTION) &&
      this.agentBehavior !== AgentBehavior.INTERACTIVE
    ) {
      console.warn(
        "BuiltinTools.ASK_QUESTION is enabled, but agentBehavior is not INTERACTIVE.",
      );
    }
  }

  /**
   * Returns `compactionThreshold` only if it was explicitly supplied in `init`/`clone`.
   *
   * @internal Used during `AgentConfig` normalization to detect deprecated threshold overrides.
   */
  _getExplicitCompactionThreshold(): number | null {
    if (!this._explicitFields.has("compactionThreshold")) {
      return null;
    }
    return this.compactionThreshold;
  }

  /**
   * Creates an independent deep copy of this `CapabilitiesConfig`, optionally
   * applying partial field overrides while preserving explicit-field tracking.
   *
   * @param updates - Optional fields to override on the cloned instance.
   * @returns A new validated `CapabilitiesConfig`.
   */
  clone(updates?: Partial<CapabilitiesConfigInit>): CapabilitiesConfig {
    const base: CapabilitiesConfigInit = {
      enableSubagents: this.enableSubagents,
      agentBehavior: this.agentBehavior,
      enabledTools: this.enabledTools ? [...this.enabledTools] : null,
      disabledTools: this.disabledTools ? [...this.disabledTools] : null,
      compactionThreshold: this.compactionThreshold,
      finishToolSchemaJson: this.finishToolSchemaJson,
      maxSubagentDepth: this.maxSubagentDepth,
      allowedSubagents: this.allowedSubagents ? [...this.allowedSubagents] : null,
      runCommandConfig: this.runCommandConfig ? this.runCommandConfig.clone() : null,
      toolOutputTruncationConfig: this.toolOutputTruncationConfig
        ? this.toolOutputTruncationConfig.clone()
        : null,
      mcpMaxOutputBytes: this.mcpMaxOutputBytes,
      ...updates,
    };
    const next = new CapabilitiesConfig(base);
    next._explicitFields.clear();
    for (const f of this._explicitFields) {
      next._explicitFields.add(f);
    }
    if (updates) {
      for (const [k, v] of Object.entries(updates)) {
        if (v !== undefined) next._explicitFields.add(k);
      }
    }
    return next;
  }
}

// =============================================================================
// Compaction, Retries, Budgets, Sessions
// =============================================================================

/**
 * Configuration controlling automatic conversation context compaction.
 */
export class CompactionConfig {
  /** Prompt token count above which context compaction is triggered, or `null` for backend default. */
  tokenThreshold: number | null;

  /**
   * Constructs and validates a `CompactionConfig`.
   *
   * @param init - Optional positive integer `tokenThreshold`.
   * @throws `RangeError` if `tokenThreshold` is provided and not a positive integer.
   */
  constructor(init: { tokenThreshold?: number | null } = {}) {
    this.tokenThreshold = init.tokenThreshold ?? null;
    if (
      this.tokenThreshold !== null &&
      (!Number.isInteger(this.tokenThreshold) || this.tokenThreshold <= 0)
    ) {
      throw new RangeError(`tokenThreshold must be a positive integer, got ${this.tokenThreshold}`);
    }
  }

  /**
   * Creates an independent copy of this `CompactionConfig`.
   *
   * @returns A cloned `CompactionConfig`.
   */
  clone(): CompactionConfig {
    return new CompactionConfig({ tokenThreshold: this.tokenThreshold });
  }
}

/**
 * Initialization options for {@link ModelAPIRetryConfig}.
 */
export interface ModelAPIRetryConfigInit {
  /** Maximum number of retry attempts on transient API errors; integer in `[0, MAX_UINT32]`. */
  maxRetries?: number | null;
  /** Initial backoff delay in milliseconds; integer in `[0, MAX_UINT32]`. */
  initialSleepDurationMs?: number | null;
  /** Exponential backoff factor applied per retry (`>= 0`). */
  exponentialMultiplier?: number | null;
  /** Fractional random jitter applied to backoff sleep durations (`>= 0`). */
  jitterRange?: number | null;
}

/**
 * Exponential-backoff retry configuration for transient model API failures
 * (such as HTTP 429 or 5xx responses).
 */
export class ModelAPIRetryConfig {
  /** Maximum retry attempts, or `null` for backend default. */
  maxRetries: number | null;
  /** Initial backoff delay in milliseconds, or `null` for backend default. */
  initialSleepDurationMs: number | null;
  /** Backoff multiplier, or `null` for backend default. */
  exponentialMultiplier: number | null;
  /** Jitter fraction, or `null` for backend default. */
  jitterRange: number | null;

  /**
   * Constructs and validates a `ModelAPIRetryConfig`.
   *
   * @param init - Optional retry count and backoff timing parameters.
   * @throws `RangeError` if any numeric parameter is negative or exceeds unsigned 32-bit integer bounds.
   */
  constructor(init: ModelAPIRetryConfigInit = {}) {
    this.maxRetries = init.maxRetries ?? null;
    this.initialSleepDurationMs = init.initialSleepDurationMs ?? null;
    this.exponentialMultiplier = init.exponentialMultiplier ?? null;
    this.jitterRange = init.jitterRange ?? null;

    if (
      this.maxRetries !== null &&
      (!Number.isInteger(this.maxRetries) || this.maxRetries < 0 || this.maxRetries > MAX_UINT32)
    ) {
      throw new RangeError(`maxRetries must be in [0, ${MAX_UINT32}]`);
    }
    if (
      this.initialSleepDurationMs !== null &&
      (!Number.isInteger(this.initialSleepDurationMs) ||
        this.initialSleepDurationMs < 0 ||
        this.initialSleepDurationMs > MAX_UINT32)
    ) {
      throw new RangeError(`initialSleepDurationMs must be in [0, ${MAX_UINT32}]`);
    }
    if (this.exponentialMultiplier !== null && this.exponentialMultiplier < 0) {
      throw new RangeError("exponentialMultiplier must be >= 0");
    }
    if (this.jitterRange !== null && this.jitterRange < 0) {
      throw new RangeError("jitterRange must be >= 0");
    }
  }

  /**
   * Creates an independent copy of this `ModelAPIRetryConfig`.
   *
   * @returns A cloned `ModelAPIRetryConfig`.
   */
  clone(): ModelAPIRetryConfig {
    return new ModelAPIRetryConfig({
      maxRetries: this.maxRetries,
      initialSleepDurationMs: this.initialSleepDurationMs,
      exponentialMultiplier: this.exponentialMultiplier,
      jitterRange: this.jitterRange,
    });
  }
}

/**
 * Retry policy for malformed or invalid model outputs (e.g., broken tool call JSON
 * or schema violations).
 */
export class ModelOutputRetryConfig {
  /** Maximum retries on invalid model output, or `null` for backend default. */
  maxRetries: number | null;

  /**
   * Constructs and validates a `ModelOutputRetryConfig`.
   *
   * @param init - Optional `maxRetries` integer in `[0, MAX_UINT32]`.
   * @throws `RangeError` if `maxRetries` is not an integer in `[0, MAX_UINT32]`.
   */
  constructor(init: { maxRetries?: number | null } = {}) {
    this.maxRetries = init.maxRetries ?? null;
    if (
      this.maxRetries !== null &&
      (!Number.isInteger(this.maxRetries) || this.maxRetries < 0 || this.maxRetries > MAX_UINT32)
    ) {
      throw new RangeError(`maxRetries must be in [0, ${MAX_UINT32}]`);
    }
  }

  /**
   * Creates an independent copy of this `ModelOutputRetryConfig`.
   *
   * @returns A cloned `ModelOutputRetryConfig`.
   */
  clone(): ModelOutputRetryConfig {
    return new ModelOutputRetryConfig({ maxRetries: this.maxRetries });
  }
}

/**
 * Initialization options for {@link RetryConfig}.
 */
export interface RetryConfigInit {
  /** Retry policy for transient model API/network errors. */
  apiRetry?: ModelAPIRetryConfig | ModelAPIRetryConfigInit | null;
  /** Retry policy for malformed or invalid model output responses. */
  modelOutputRetry?: ModelOutputRetryConfig | { maxRetries?: number | null } | null;
}

/**
 * Combined retry configuration covering both transport-level API retries and
 * semantic model-output retries.
 */
export class RetryConfig {
  /** Transient API retry policy, or `null` for backend default. */
  apiRetry: ModelAPIRetryConfig | null;
  /** Invalid model output retry policy, or `null` for backend default. */
  modelOutputRetry: ModelOutputRetryConfig | null;

  /**
   * Constructs a `RetryConfig` with cloned sub-configurations.
   *
   * @param init - Optional `apiRetry` and `modelOutputRetry` policies.
   */
  constructor(init: RetryConfigInit = {}) {
    this.apiRetry = init.apiRetry
      ? init.apiRetry instanceof ModelAPIRetryConfig
        ? init.apiRetry.clone()
        : new ModelAPIRetryConfig(init.apiRetry)
      : null;
    this.modelOutputRetry = init.modelOutputRetry
      ? init.modelOutputRetry instanceof ModelOutputRetryConfig
        ? init.modelOutputRetry.clone()
        : new ModelOutputRetryConfig(init.modelOutputRetry)
      : null;
  }

  /**
   * Returns a preset `RetryConfig` tailored for long-running benchmarks:
   * virtually unlimited API retries (`MAX_UINT32`) with a 1-second initial sleep.
   *
   * @returns Benchmark retry preset.
   */
  static benchmark(): RetryConfig {
    return new RetryConfig({
      apiRetry: new ModelAPIRetryConfig({
        maxRetries: MAX_UINT32,
        initialSleepDurationMs: 1000,
      }),
    });
  }

  /**
   * Creates an independent deep copy of this `RetryConfig`.
   *
   * @returns A cloned `RetryConfig`.
   */
  clone(): RetryConfig {
    return new RetryConfig({
      apiRetry: this.apiRetry ? this.apiRetry.clone() : null,
      modelOutputRetry: this.modelOutputRetry ? this.modelOutputRetry.clone() : null,
    });
  }
}

// =============================================================================
// MCP Servers
// =============================================================================

/** Valid identifier pattern for MCP server names (`^[a-zA-Z0-9_-]+$`). */
const MCP_SERVER_NAME_RE = /^[a-zA-Z0-9_-]+$/;

/**
 * Common initialization fields shared by all MCP server configurations.
 */
export interface BaseMcpServerConfigInit {
  /** Unique server identifier matching `^[a-zA-Z0-9_-]+$`. */
  name: string;
  /** Optional per-tool-call timeout in seconds. */
  timeoutSeconds?: number | null;
  /** Optional allowlist of MCP tool names exposed from this server (mutually exclusive with `disabledTools`). */
  enabledTools?: string[] | null;
  /** Optional denylist of MCP tool names hidden from this server (mutually exclusive with `enabledTools`). */
  disabledTools?: string[] | null;
  /** When `true`, forces all discovered tools from this server to be loaded eagerly into context. Defaults to `false`. */
  forceAllToolsEager?: boolean;
}

/**
 * Abstract base class for Model Context Protocol (MCP) server configurations.
 */
export abstract class BaseMcpServerConfig {
  /** Validated unique MCP server name. */
  name: string;
  /** Per-call timeout in seconds, or `null` for backend default. */
  timeoutSeconds: number | null;
  /** Explicit allowlist of exposed tool names, or `null`. */
  enabledTools: string[] | null;
  /** Explicit denylist of hidden tool names, or `null`. */
  disabledTools: string[] | null;
  /** Whether all tools on this server are eagerly registered instead of lazy-loaded. */
  forceAllToolsEager: boolean;

  /**
   * Constructs and validates base MCP server fields.
   *
   * @param init - Server name and optional timeout, tool filters, and eager-loading flag.
   * @throws `Error` if `name` fails `^[a-zA-Z0-9_-]+$` or if both `enabledTools` and `disabledTools` are specified.
   */
  constructor(init: BaseMcpServerConfigInit) {
    if (!MCP_SERVER_NAME_RE.test(init.name)) {
      throw new Error(
        `MCP server name '${init.name}' must match pattern ^[a-zA-Z0-9_-]+$.`,
      );
    }
    if (init.enabledTools != null && init.disabledTools != null) {
      throw new Error("enabledTools and disabledTools should be mutually exclusive.");
    }
    this.name = init.name;
    this.timeoutSeconds = init.timeoutSeconds ?? null;
    this.enabledTools = init.enabledTools ? [...init.enabledTools] : null;
    this.disabledTools = init.disabledTools ? [...init.disabledTools] : null;
    this.forceAllToolsEager = init.forceAllToolsEager ?? false;
  }

  /**
   * Creates an independent deep copy of this MCP server configuration.
   *
   * @returns A cloned concrete {@link McpServerConfig}.
   */
  abstract clone(): McpServerConfig;
}

/**
 * Initialization options for {@link McpStdioServer}.
 */
export interface McpStdioServerInit extends BaseMcpServerConfigInit {
  /** Executable command launched to run the stdio MCP server. */
  command: string;
  /** Command-line arguments passed to `command`. Defaults to `[]`. */
  args?: string[];
  /** Optional environment variables merged/passed to the server subprocess. */
  env?: Record<string, string> | null;
}

/**
 * Configuration for an MCP server communicated with over local subprocess `stdin`/`stdout`.
 */
export class McpStdioServer extends BaseMcpServerConfig {
  /** Transport discriminant tag (`"stdio"`). */
  readonly type = "stdio" as const;
  /** Subprocess executable path or command name. */
  command: string;
  /** CLI arguments passed to `command`. */
  args: string[];
  /** Extra environment variables for the subprocess, or `null`. */
  env: Record<string, string> | null;

  /**
   * Creates an `McpStdioServer` configuration.
   *
   * @param init - Server name, executable `command`, optional `args`, `env`, and base MCP options.
   * @throws `Error` if base MCP name or tool filter validation fails.
   */
  constructor(init: McpStdioServerInit) {
    super(init);
    this.command = init.command;
    this.args = init.args ? [...init.args] : [];
    this.env = init.env ? { ...init.env } : null;
  }

  /**
   * Creates an independent deep copy of this `McpStdioServer`.
   *
   * @returns A cloned `McpStdioServer`.
   */
  clone(): McpStdioServer {
    return new McpStdioServer({
      name: this.name,
      command: this.command,
      args: [...this.args],
      env: this.env ? { ...this.env } : null,
      timeoutSeconds: this.timeoutSeconds,
      enabledTools: this.enabledTools ? [...this.enabledTools] : null,
      disabledTools: this.disabledTools ? [...this.disabledTools] : null,
      forceAllToolsEager: this.forceAllToolsEager,
    });
  }
}

/**
 * Initialization options for {@link McpStreamableHttpServer}.
 */
export interface McpStreamableHttpServerInit extends BaseMcpServerConfigInit {
  /** Remote MCP Streamable HTTP endpoint URL. */
  url: string;
  /** Optional HTTP headers (e.g., `Authorization`) sent to the MCP server. */
  headers?: Record<string, string> | null;
  /** Request timeout in seconds. Defaults to `30.0`. */
  timeout?: number;
  /** SSE stream idle read timeout in seconds. Defaults to `300.0`. */
  sseReadTimeout?: number;
  /** Whether to send an explicit session termination request when closing. Defaults to `true`. */
  terminateOnClose?: boolean;
}

/**
 * Configuration for a remote MCP server using the Streamable HTTP (SSE) transport.
 */
export class McpStreamableHttpServer extends BaseMcpServerConfig {
  /** Transport discriminant tag (`"http"`). */
  readonly type = "http" as const;
  /** Remote MCP endpoint URL. */
  url: string;
  /** Extra HTTP headers attached to requests, or `null`. */
  headers: Record<string, string> | null;
  /** HTTP request timeout in seconds. */
  timeout: number;
  /** SSE stream read timeout in seconds. */
  sseReadTimeout: number;
  /** Whether to terminate the remote MCP session on close. */
  terminateOnClose: boolean;

  /**
   * Creates an `McpStreamableHttpServer` configuration.
   *
   * @param init - Server name, `url`, optional headers, timeouts, and base MCP options.
   * @throws `Error` if base MCP name or tool filter validation fails.
   */
  constructor(init: McpStreamableHttpServerInit) {
    super(init);
    this.url = init.url;
    this.headers = init.headers ? { ...init.headers } : null;
    this.timeout = init.timeout ?? 30.0;
    this.sseReadTimeout = init.sseReadTimeout ?? 300.0;
    this.terminateOnClose = init.terminateOnClose ?? true;
  }

  /**
   * Creates an independent deep copy of this `McpStreamableHttpServer`.
   *
   * @returns A cloned `McpStreamableHttpServer`.
   */
  clone(): McpStreamableHttpServer {
    return new McpStreamableHttpServer({
      name: this.name,
      url: this.url,
      headers: this.headers ? { ...this.headers } : null,
      timeout: this.timeout,
      sseReadTimeout: this.sseReadTimeout,
      terminateOnClose: this.terminateOnClose,
      timeoutSeconds: this.timeoutSeconds,
      enabledTools: this.enabledTools ? [...this.enabledTools] : null,
      disabledTools: this.disabledTools ? [...this.disabledTools] : null,
      forceAllToolsEager: this.forceAllToolsEager,
    });
  }
}

/**
 * Union of supported MCP server transport configurations.
 */
export type McpServerConfig = McpStdioServer | McpStreamableHttpServer;

// =============================================================================
// ToolCall & ToolResult
// =============================================================================

/**
 * Initialization options for {@link ToolCall}.
 */
export interface ToolCallInit {
  /** Tool name (normalized via {@link normalizeBuiltinToolName} when `serverName` is unset). */
  name: BuiltinTools | string;
  /** Key-value arguments supplied by the model for the tool invocation. */
  args?: Record<string, unknown>;
  /** Optional provider-assigned tool call correlation ID. */
  id?: string | null;
  /** Optional step identifier (`"<trajectoryId>:<stepIndex>"`) in which this call occurred. */
  stepId?: string | null;
  /** Optional canonical resolved filesystem path targeted by file tools. */
  canonicalPath?: string | null;
  /** Optional MCP server name if this call targets an MCP tool. */
  serverName?: string | null;
}

/**
 * Represents a single tool invocation requested by the model.
 */
export class ToolCall {
  /** Normalized tool name. */
  name: string;
  /** Shallow-copied argument dictionary passed to the tool. */
  args: Record<string, unknown>;
  /** Correlation ID linking this call to its {@link ToolResult}, or `null`. */
  id: string | null;
  /** Enclosing step ID, or `null`. */
  stepId: string | null;
  /** Canonical path resolved for path-based tools, or `null`. */
  canonicalPath: string | null;
  /** Owning MCP server name, or `null` for built-in/custom local tools. */
  serverName: string | null;

  /**
   * Constructs a `ToolCall`, normalizing deprecated built-in tool names when `serverName` is unset.
   *
   * @param init - Tool name, arguments, and optional correlation/server metadata.
   */
  constructor(init: ToolCallInit) {
    this.serverName = init.serverName ?? null;
    this.name = normalizeBuiltinToolName(init.name, { serverName: this.serverName });
    this.args = init.args ? { ...init.args } : {};
    this.id = init.id ?? null;
    this.stepId = init.stepId ?? null;
    this.canonicalPath = init.canonicalPath ?? null;
  }

  /**
   * Creates a shallow-cloned copy of this `ToolCall` with optional field overrides.
   *
   * @param updates - Partial fields to override on the cloned call.
   * @returns A new `ToolCall` instance.
   */
  clone(updates?: Partial<ToolCallInit>): ToolCall {
    return new ToolCall({
      name: updates?.name ?? this.name,
      args: updates?.args ?? { ...this.args },
      id: updates?.id !== undefined ? updates.id : this.id,
      stepId: updates?.stepId !== undefined ? updates.stepId : this.stepId,
      canonicalPath:
        updates?.canonicalPath !== undefined ? updates.canonicalPath : this.canonicalPath,
      serverName: updates?.serverName !== undefined ? updates.serverName : this.serverName,
    });
  }
}

/**
 * Initialization options for {@link ToolResult}.
 */
export interface ToolResultInit {
  /** Tool name (normalized via {@link normalizeBuiltinToolName} when `serverName` is unset). */
  name: BuiltinTools | string;
  /** Correlation ID matching the originating {@link ToolCall.id}. */
  id?: string | null;
  /** Enclosing step ID. */
  stepId?: string | null;
  /** Successful tool return payload. */
  result?: unknown;
  /** Human-readable error message if the tool failed. */
  error?: string | null;
  /** Underlying `Error` object caught during local tool execution, if any. */
  exception?: Error | null;
  /** Owning MCP server name, or `null` for built-in/custom local tools. */
  serverName?: string | null;
}

/**
 * Outcome of executing a {@link ToolCall}, containing either a return `result`
 * or an `error`/`exception`.
 */
export class ToolResult {
  /** Normalized tool name. */
  name: string;
  /** Correlation ID matching the originating call, or `null`. */
  id: string | null;
  /** Enclosing step ID, or `null`. */
  stepId: string | null;
  /** Tool return value, or `null` if none/failed. */
  result: unknown;
  /** Error message reported back to the model, or `null` on success. */
  error: string | null;
  /** Original JavaScript `Error` thrown by a local tool handler, or `null`. */
  exception: Error | null;
  /** Owning MCP server name, or `null`. */
  serverName: string | null;

  /**
   * Constructs a `ToolResult`.
   *
   * @param init - Tool name, optional result/error payload, and correlation metadata.
   */
  constructor(init: ToolResultInit) {
    this.serverName = init.serverName ?? null;
    this.name = normalizeBuiltinToolName(init.name, { serverName: this.serverName });
    this.id = init.id ?? null;
    this.stepId = init.stepId ?? null;
    this.result = init.result ?? null;
    this.error = init.error ?? null;
    this.exception = init.exception ?? null;
  }

  /**
   * Creates a copy of this `ToolResult` with optional field overrides.
   *
   * @param updates - Partial fields to override on the cloned result.
   * @returns A new `ToolResult` instance.
   */
  clone(updates?: Partial<ToolResultInit>): ToolResult {
    return new ToolResult({
      name: updates?.name ?? this.name,
      id: updates?.id !== undefined ? updates.id : this.id,
      stepId: updates?.stepId !== undefined ? updates.stepId : this.stepId,
      result: updates?.result !== undefined ? updates.result : this.result,
      error: updates?.error !== undefined ? updates.error : this.error,
      exception: updates?.exception !== undefined ? updates.exception : this.exception,
      serverName: updates?.serverName !== undefined ? updates.serverName : this.serverName,
    });
  }
}

// =============================================================================
// Step, UsageMetadata, SandboxStatus, Budgets, StopReason
// =============================================================================

/**
 * Initialization options for {@link SandboxStatus}.
 */
export interface SandboxStatusInit {
  /** Whether command sandboxing is active and available on this host/backend. */
  available: boolean;
  /** Diagnostic explanation when `available` is `false`. */
  unavailableReason?: string | null;
}

/**
 * Reports whether OS-level command sandboxing is available for the active session.
 */
export class SandboxStatus {
  /** `true` if command sandboxing is available. */
  readonly available: boolean;
  /** Explanation when sandboxing is unavailable, or `null`. */
  readonly unavailableReason: string | null;

  /**
   * Creates a `SandboxStatus` record.
   *
   * @param init - Availability flag and optional diagnostic reason.
   */
  constructor(init: SandboxStatusInit) {
    this.available = init.available;
    this.unavailableReason = init.unavailableReason ?? null;
  }
}

/**
 * Initialization options for {@link UsageMetadata}.
 */
export interface UsageMetadataInit {
  /** Input prompt token count. */
  promptTokenCount?: number | null;
  /** Input tokens served from prompt cache. */
  cachedContentTokenCount?: number | null;
  /** Output candidate token count. */
  candidatesTokenCount?: number | null;
  /** Internal reasoning/thought token count. */
  thoughtsTokenCount?: number | null;
  /** Combined total token count. */
  totalTokenCount?: number | null;
  /** Service tier billed for this usage record. */
  serviceTier?: ServiceTier | null;
}

/**
 * Token accounting metadata with value-arithmetic helpers (`add`, `sub`, `mul`, `sum`)
 * for aggregating usage across turns and subagent trajectories.
 *
 * @example
 * ```ts
 * const total = UsageMetadata.sum([turn1Usage, turn2Usage]);
 * console.log(total.totalTokenCount);
 * ```
 */
export class UsageMetadata {
  /** Prompt/input tokens, or `null` if unreported. */
  promptTokenCount: number | null;
  /** Cached prompt tokens, or `null` if unreported. */
  cachedContentTokenCount: number | null;
  /** Output/candidate tokens, or `null` if unreported. */
  candidatesTokenCount: number | null;
  /** Reasoning/thinking tokens, or `null` if unreported. */
  thoughtsTokenCount: number | null;
  /** Total tokens consumed, or `null` if unreported. */
  totalTokenCount: number | null;
  /** Associated {@link ServiceTier}, or `null` if unreported. */
  serviceTier: ServiceTier | null;

  /**
   * Creates a `UsageMetadata` record.
   *
   * @param init - Optional token counts and service tier.
   */
  constructor(init: UsageMetadataInit = {}) {
    this.promptTokenCount = init.promptTokenCount ?? null;
    this.cachedContentTokenCount = init.cachedContentTokenCount ?? null;
    this.candidatesTokenCount = init.candidatesTokenCount ?? null;
    this.thoughtsTokenCount = init.thoughtsTokenCount ?? null;
    this.totalTokenCount = init.totalTokenCount ?? null;
    this.serviceTier = init.serviceTier ?? null;
  }

  /**
   * Creates an independent copy of this `UsageMetadata`.
   *
   * @returns A cloned `UsageMetadata`.
   */
  clone(): UsageMetadata {
    return new UsageMetadata({
      promptTokenCount: this.promptTokenCount,
      cachedContentTokenCount: this.cachedContentTokenCount,
      candidatesTokenCount: this.candidatesTokenCount,
      thoughtsTokenCount: this.thoughtsTokenCount,
      totalTokenCount: this.totalTokenCount,
      serviceTier: this.serviceTier,
    });
  }

  /**
   * Returns a new `UsageMetadata` whose counts are the element-wise sum of `this`
   * and `other` (treating `null` counts as `0`). When the two records specify
   * differing non-null service tiers, the merged tier falls back to {@link ServiceTier.STANDARD}.
   *
   * @param other - Usage record to add.
   * @returns Combined `UsageMetadata`.
   */
  add(other: UsageMetadata): UsageMetadata {
    let mergedTier: ServiceTier | null;
    if (this.serviceTier === other.serviceTier) {
      mergedTier = this.serviceTier;
    } else if (this.serviceTier === null || other.serviceTier === null) {
      mergedTier = this.serviceTier ?? other.serviceTier;
    } else {
      mergedTier = ServiceTier.STANDARD;
    }
    return new UsageMetadata({
      promptTokenCount: (this.promptTokenCount ?? 0) + (other.promptTokenCount ?? 0),
      cachedContentTokenCount:
        (this.cachedContentTokenCount ?? 0) + (other.cachedContentTokenCount ?? 0),
      candidatesTokenCount: (this.candidatesTokenCount ?? 0) + (other.candidatesTokenCount ?? 0),
      thoughtsTokenCount: (this.thoughtsTokenCount ?? 0) + (other.thoughtsTokenCount ?? 0),
      totalTokenCount: (this.totalTokenCount ?? 0) + (other.totalTokenCount ?? 0),
      serviceTier: mergedTier,
    });
  }

  /**
   * Returns a new `UsageMetadata` whose counts are the element-wise difference
   * `this - other` (treating `null` counts as `0`).
   *
   * @param other - Baseline usage record to subtract.
   * @returns Delta `UsageMetadata`.
   */
  sub(other: UsageMetadata): UsageMetadata {
    return new UsageMetadata({
      promptTokenCount: (this.promptTokenCount ?? 0) - (other.promptTokenCount ?? 0),
      cachedContentTokenCount:
        (this.cachedContentTokenCount ?? 0) - (other.cachedContentTokenCount ?? 0),
      candidatesTokenCount: (this.candidatesTokenCount ?? 0) - (other.candidatesTokenCount ?? 0),
      thoughtsTokenCount: (this.thoughtsTokenCount ?? 0) - (other.thoughtsTokenCount ?? 0),
      totalTokenCount: (this.totalTokenCount ?? 0) - (other.totalTokenCount ?? 0),
      serviceTier: this.serviceTier ?? other.serviceTier,
    });
  }

  /**
   * Scales all non-null token counts by a non-negative `factor` (rounded to the nearest integer).
   *
   * @param factor - Finite, non-negative scale multiplier.
   * @returns Scaled `UsageMetadata` preserving `null` fields and `serviceTier`.
   * @throws `RangeError` if `factor` is negative, `NaN`, or infinite.
   */
  mul(factor: number): UsageMetadata {
    if (!Number.isFinite(factor) || factor < 0) {
      throw new RangeError(
        `Multiplication factor must be a finite, non-negative number, got ${factor}`,
      );
    }
    return new UsageMetadata({
      promptTokenCount:
        this.promptTokenCount !== null ? Math.round(this.promptTokenCount * factor) : null,
      cachedContentTokenCount:
        this.cachedContentTokenCount !== null
          ? Math.round(this.cachedContentTokenCount * factor)
          : null,
      candidatesTokenCount:
        this.candidatesTokenCount !== null ? Math.round(this.candidatesTokenCount * factor) : null,
      thoughtsTokenCount:
        this.thoughtsTokenCount !== null ? Math.round(this.thoughtsTokenCount * factor) : null,
      totalTokenCount:
        this.totalTokenCount !== null ? Math.round(this.totalTokenCount * factor) : null,
      serviceTier: this.serviceTier,
    });
  }

  /**
   * Sums an iterable of `UsageMetadata` instances via {@link add}.
   *
   * @param items - Zero or more usage records to sum.
   * @returns Totaled `UsageMetadata` (or an empty `UsageMetadata` if `items` is empty).
   */
  static sum(items: Iterable<UsageMetadata>): UsageMetadata {
    let acc: UsageMetadata | null = null;
    for (const item of items) {
      acc = acc === null ? item.clone() : acc.add(item);
    }
    return acc ?? new UsageMetadata();
  }
}

/**
 * Semantic category of a {@link Step} in a conversation trajectory.
 */
export enum StepType {
  /** Assistant natural-language text response. */
  TEXT_RESPONSE = "TEXT_RESPONSE",
  /** Tool call request and/or execution step. */
  TOOL_CALL = "TOOL_CALL",
  /** System-injected control or status message. */
  SYSTEM_MESSAGE = "SYSTEM_MESSAGE",
  /** Context window compaction summary step. */
  COMPACTION = "COMPACTION",
  /** Terminal `finish` tool step carrying structured output. */
  FINISH = "FINISH",
  /** Model reasoning/thinking step. */
  THINKING = "THINKING",
  /** Unrecognized or unset step type. */
  UNKNOWN = "UNKNOWN",
}

/**
 * Originator that produced a {@link Step}.
 */
export enum StepSource {
  /** Runtime/harness system event. */
  SYSTEM = "SYSTEM",
  /** User prompt or interaction response. */
  USER = "USER",
  /** Language model output. */
  MODEL = "MODEL",
  /** Unrecognized or unset source. */
  UNKNOWN = "UNKNOWN",
}

/**
 * Intended recipient of a {@link Step}.
 */
export enum StepTarget {
  /** User-visible output. */
  USER = "TARGET_USER",
  /** Internal runtime/environment or tool execution. */
  ENVIRONMENT = "TARGET_ENVIRONMENT",
  /** Target not explicitly specified. */
  UNSPECIFIED = "TARGET_UNSPECIFIED",
  /** Unrecognized or unset target. */
  UNKNOWN = "UNKNOWN",
}

/**
 * Execution lifecycle state of a {@link Step}.
 */
export enum StepStatus {
  /** Step is currently streaming or executing. */
  ACTIVE = "ACTIVE",
  /** Step completed successfully. */
  DONE = "DONE",
  /** Step is paused awaiting user input (e.g., `ask_question` or approval). */
  WAITING_FOR_USER = "WAITING_FOR_USER",
  /** Step terminated with an error. */
  ERROR = "ERROR",
  /** Step was cancelled before completion. */
  CANCELED = "CANCELED",
  /** Unrecognized or unset status. */
  UNKNOWN = "UNKNOWN",
}

/**
 * Policy controlling how an agent opens a session when `conversationId` is specified.
 */
export enum SessionContinuationMode {
  /** Fail if the specified session does not already exist. */
  RESUME = "resume",
  /** Resume the session if it exists, otherwise create a new one with that ID. */
  CREATE_OR_RESUME = "create_or_resume",
  /** Always require creating a brand-new session (fail if ID already exists). */
  CREATE_ONLY = "create_only",
}

/**
 * Accounting window over which {@link BudgetConfig} limits are enforced.
 */
export enum BudgetScope {
  /** Enforces limits against cumulative usage across the entire session lifetime (including prior resumed turns). */
  LIFETIME = "LIFETIME",
  /** Enforces limits only against usage incurred from this connection forward. */
  FORWARD_LOOKING = "FORWARD_LOOKING",
}

/**
 * Initialization options for {@link BudgetConfig}.
 */
export interface BudgetConfigInit {
  /** Maximum number of model API calls (`[1, MAX_INT32]`). */
  maxModelCalls?: number | null;
  /** Maximum number of tool executions (`[1, MAX_INT32]`). */
  maxToolCalls?: number | null;
  /** Maximum input/prompt tokens (`[1, MAX_INT64]`). */
  maxInputTokens?: number | null;
  /** Maximum output tokens (`[1, MAX_INT64]`). */
  maxOutputTokens?: number | null;
  /** Maximum total tokens (`[1, MAX_INT64]`). */
  maxTotalTokens?: number | null;
  /** Accounting scope (`LIFETIME` or `FORWARD_LOOKING`). Defaults to {@link BudgetScope.LIFETIME}. */
  scope?: BudgetScope;
}

/**
 * Hard execution and token budget ceilings that halt a turn with a corresponding
 * {@link StopReason} once exceeded.
 */
export class BudgetConfig {
  /** Maximum permitted model calls, or `null` for unlimited. */
  maxModelCalls: number | null;
  /** Maximum permitted tool calls, or `null` for unlimited. */
  maxToolCalls: number | null;
  /** Maximum permitted input tokens, or `null` for unlimited. */
  maxInputTokens: number | null;
  /** Maximum permitted output tokens, or `null` for unlimited. */
  maxOutputTokens: number | null;
  /** Maximum permitted total tokens, or `null` for unlimited. */
  maxTotalTokens: number | null;
  /** Whether limits count lifetime usage or only usage from this session onward. */
  scope: BudgetScope;

  /**
   * Constructs and validates a `BudgetConfig`.
   *
   * @param init - Optional integer budget limits and scope.
   * @throws `RangeError` if any specified limit is not an integer within `[1, MAX_INT32]` (calls) or `[1, MAX_INT64]` (tokens).
   */
  constructor(init: BudgetConfigInit = {}) {
    this.maxModelCalls = init.maxModelCalls ?? null;
    this.maxToolCalls = init.maxToolCalls ?? null;
    this.maxInputTokens = init.maxInputTokens ?? null;
    this.maxOutputTokens = init.maxOutputTokens ?? null;
    this.maxTotalTokens = init.maxTotalTokens ?? null;
    this.scope = init.scope ?? BudgetScope.LIFETIME;

    const checkInt = (name: string, val: number | null, max: number) => {
      if (val !== null && (!Number.isInteger(val) || val < 1 || val > max)) {
        throw new RangeError(`${name} must be an integer in [1, ${max}], got ${val}`);
      }
    };
    checkInt("maxModelCalls", this.maxModelCalls, MAX_INT32);
    checkInt("maxToolCalls", this.maxToolCalls, MAX_INT32);
    checkInt("maxInputTokens", this.maxInputTokens, MAX_INT64);
    checkInt("maxOutputTokens", this.maxOutputTokens, MAX_INT64);
    checkInt("maxTotalTokens", this.maxTotalTokens, MAX_INT64);
  }

  /**
   * Creates an independent copy of this `BudgetConfig`.
   *
   * @returns A cloned `BudgetConfig`.
   */
  clone(): BudgetConfig {
    return new BudgetConfig({
      maxModelCalls: this.maxModelCalls,
      maxToolCalls: this.maxToolCalls,
      maxInputTokens: this.maxInputTokens,
      maxOutputTokens: this.maxOutputTokens,
      maxTotalTokens: this.maxTotalTokens,
      scope: this.scope,
    });
  }
}

/**
 * Reason why an agent turn terminated early (or `UNSPECIFIED` on normal completion).
 */
export enum StopReason {
  /** Normal completion or no special stop condition triggered. */
  UNSPECIFIED = "UNSPECIFIED",
  /** Stopped because {@link BudgetConfig.maxModelCalls} was reached. */
  MAX_MODEL_CALLS_EXCEEDED = "MAX_MODEL_CALLS_EXCEEDED",
  /** Stopped because {@link BudgetConfig.maxToolCalls} was reached. */
  MAX_TOOL_CALLS_EXCEEDED = "MAX_TOOL_CALLS_EXCEEDED",
  /** Stopped because {@link BudgetConfig.maxInputTokens} was reached. */
  MAX_INPUT_TOKENS_EXCEEDED = "MAX_INPUT_TOKENS_EXCEEDED",
  /** Stopped because {@link BudgetConfig.maxOutputTokens} was reached. */
  MAX_OUTPUT_TOKENS_EXCEEDED = "MAX_OUTPUT_TOKENS_EXCEEDED",
  /** Stopped because {@link BudgetConfig.maxTotalTokens} was reached. */
  MAX_TOTAL_TOKENS_EXCEEDED = "MAX_TOTAL_TOKENS_EXCEEDED",
  /** Stopped because upstream API quota was exhausted. */
  QUOTA_EXHAUSTED = "QUOTA_EXHAUSTED",
}

/**
 * Initialization options for {@link WorkflowProgress}.
 */
export interface WorkflowProgressInit {
  /** Path to the executed Python workflow script. */
  scriptPath?: string;
  /** Inline Python source of the executed workflow script. */
  script?: string;
  /** Description associated with the workflow execution. */
  description?: string;
  /** Accumulated stdout/`log(...)` output emitted by the workflow. */
  output?: string;
}

/**
 * Progress and output metadata attached to a `run_workflow` {@link Step}.
 */
export class WorkflowProgress {
  /** Executed script file path (empty string if inline-only). */
  scriptPath: string;
  /** Executed workflow script source (empty string if path-only). */
  script: string;
  /** Human-readable workflow description. */
  description: string;
  /** Emitted workflow log output. */
  output: string;

  /**
   * Creates a `WorkflowProgress` snapshot.
   *
   * @param init - Optional script path, source, description, and captured output.
   */
  constructor(init: WorkflowProgressInit = {}) {
    this.scriptPath = init.scriptPath ?? "";
    this.script = init.script ?? "";
    this.description = init.description ?? "";
    this.output = init.output ?? "";
  }
}

/**
 * Initialization options for {@link Step}.
 */
export interface StepInit {
  /** Unique step identifier (typically `"<trajectoryId>:<stepIndex>"`). */
  id?: string;
  /** Zero-based sequential index of this step within its trajectory. */
  stepIndex?: number;
  /** Identifier of the trajectory that owns this step. */
  trajectoryId?: string;
  /** Parent trajectory identifier when emitted by a subagent (empty for root steps). */
  parentTrajectoryId?: string;
  /** Nesting depth (`0` for root agent, `>= 1` for subagents). */
  depth?: number;
  /** Semantic step category. */
  type?: StepType;
  /** Originator of the step. */
  source?: StepSource;
  /** Intended recipient of the step. */
  target?: StepTarget;
  /** Current lifecycle status of the step. */
  status?: StepStatus;
  /** Full accumulated text content for this step. */
  content?: string;
  /** Incremental text delta newly arrived in this emission. */
  contentDelta?: string;
  /** Full accumulated reasoning/thinking content for this step. */
  thinking?: string;
  /** Incremental reasoning/thinking delta newly arrived in this emission. */
  thinkingDelta?: string;
  /** Tool calls requested in this step. */
  toolCalls?: ToolCall[];
  /** Error message if `status === StepStatus.ERROR`. */
  error?: string;
  /** Indicates whether `content` represents a complete assistant response. */
  isCompleteResponse?: boolean | null;
  /** Parsed structured output produced by a `FINISH` step. */
  structuredOutput?: unknown;
  /** Workflow execution metadata attached to `run_workflow` steps. */
  workflowProgress?: WorkflowProgress | null;
  /** @deprecated Step-level usage metadata; prefer `ChatResponse.usageMetadata` or `Conversation.totalUsage`. */
  usageMetadata?: UsageMetadata | null;
}

/**
 * Atomic event/record in a conversation trajectory streamed by `Connection.receiveSteps()`
 * and retained in `Conversation.history`.
 */
export class Step {
  /** Unique step identifier. */
  id: string;
  /** Zero-based step index within its trajectory. */
  stepIndex: number;
  /** Trajectory identifier. */
  trajectoryId: string;
  /** Parent trajectory ID for subagent steps, or `""` for root steps. */
  parentTrajectoryId: string;
  /** Subagent recursion depth (`0` for root). */
  depth: number;
  /** Step type classification. */
  type: StepType;
  /** Step originator. */
  source: StepSource;
  /** Step recipient target. */
  target: StepTarget;
  /** Step execution status. */
  status: StepStatus;
  /** Accumulated text content. */
  content: string;
  /** Incremental text delta. */
  contentDelta: string;
  /** Accumulated reasoning text. */
  thinking: string;
  /** Incremental reasoning delta. */
  thinkingDelta: string;
  /** Tool calls emitted in this step. */
  toolCalls: ToolCall[];
  /** Error message string (empty if no error). */
  error: string;
  /** Whether this step holds a completed assistant response, or `null` if unknown. */
  isCompleteResponse: boolean | null;
  /** Structured JSON output from a `FINISH` step, or `null`. */
  structuredOutput: unknown;
  /** Workflow execution details for `run_workflow` steps, or `null`. */
  workflowProgress: WorkflowProgress | null;
  /** @deprecated Use ChatResponse.usageMetadata or Conversation.totalUsage. */
  usageMetadata: UsageMetadata | null;

  /**
   * Creates a `Step` with sensible defaults for any omitted fields.
   *
   * @param init - Partial step fields.
   */
  constructor(init: StepInit = {}) {
    this.id = init.id ?? "";
    this.stepIndex = init.stepIndex ?? 0;
    this.trajectoryId = init.trajectoryId ?? "";
    this.parentTrajectoryId = init.parentTrajectoryId ?? "";
    this.depth = init.depth ?? 0;
    this.type = init.type ?? StepType.UNKNOWN;
    this.source = init.source ?? StepSource.UNKNOWN;
    this.target = init.target ?? StepTarget.UNKNOWN;
    this.status = init.status ?? StepStatus.UNKNOWN;
    this.content = init.content ?? "";
    this.contentDelta = init.contentDelta ?? "";
    this.thinking = init.thinking ?? "";
    this.thinkingDelta = init.thinkingDelta ?? "";
    this.toolCalls = init.toolCalls ? [...init.toolCalls] : [];
    this.error = init.error ?? "";
    this.isCompleteResponse = init.isCompleteResponse ?? null;
    this.structuredOutput = init.structuredOutput ?? null;
    this.workflowProgress = init.workflowProgress ?? null;
    this.usageMetadata = init.usageMetadata ?? null;
  }

  /**
   * Creates a shallow-cloned copy of this `Step` with optional field overrides.
   *
   * @param updates - Partial fields to override on the cloned step.
   * @returns A new `Step` instance.
   */
  clone(updates?: Partial<StepInit>): Step {
    return new Step({
      id: updates?.id ?? this.id,
      stepIndex: updates?.stepIndex ?? this.stepIndex,
      trajectoryId: updates?.trajectoryId ?? this.trajectoryId,
      parentTrajectoryId: updates?.parentTrajectoryId ?? this.parentTrajectoryId,
      depth: updates?.depth ?? this.depth,
      type: updates?.type ?? this.type,
      source: updates?.source ?? this.source,
      target: updates?.target ?? this.target,
      status: updates?.status ?? this.status,
      content: updates?.content ?? this.content,
      contentDelta: updates?.contentDelta ?? this.contentDelta,
      thinking: updates?.thinking ?? this.thinking,
      thinkingDelta: updates?.thinkingDelta ?? this.thinkingDelta,
      toolCalls: updates?.toolCalls ?? [...this.toolCalls],
      error: updates?.error ?? this.error,
      isCompleteResponse:
        updates?.isCompleteResponse !== undefined
          ? updates.isCompleteResponse
          : this.isCompleteResponse,
      structuredOutput:
        updates?.structuredOutput !== undefined ? updates.structuredOutput : this.structuredOutput,
      workflowProgress:
        updates?.workflowProgress !== undefined ? updates.workflowProgress : this.workflowProgress,
      usageMetadata:
        updates?.usageMetadata !== undefined ? updates.usageMetadata : this.usageMetadata,
    });
  }
}

// =============================================================================
// Hook Payload Types
// =============================================================================

/**
 * Initialization options for {@link HookResult}.
 */
export interface HookResultInit {
  /** Whether the intercepted tool call is permitted to proceed. Defaults to `true`. */
  allow?: boolean;
  /** Optional message returned to the model (typically explaining a denial or annotation). */
  message?: string;
  /** Optional replacement argument dictionary overriding the tool call's arguments. */
  modifiedArgs?: Record<string, unknown> | null;
}

/**
 * Decision returned by pre-tool-call hooks to allow, deny, or rewrite tool arguments.
 */
export class HookResult {
  /** `true` to allow the tool call, `false` to block it. */
  allow: boolean;
  /** Optional explanatory message passed to the model. */
  message: string;
  /** Replacement tool arguments, or `null` to keep the original arguments. */
  modifiedArgs: Record<string, unknown> | null;

  /**
   * Creates a `HookResult`.
   *
   * @param init - Optional allow flag, message, and modified arguments.
   */
  constructor(init: HookResultInit = {}) {
    this.allow = init.allow ?? true;
    this.message = init.message ?? "";
    this.modifiedArgs = init.modifiedArgs ? { ...init.modifiedArgs } : null;
  }

  /**
   * Creates a copy of this `HookResult` with optional field overrides.
   *
   * @param updates - Partial fields to override on the cloned result.
   * @returns A new `HookResult` instance.
   */
  clone(updates?: Partial<HookResultInit>): HookResult {
    return new HookResult({
      allow: updates?.allow ?? this.allow,
      message: updates?.message ?? this.message,
      modifiedArgs:
        updates?.modifiedArgs !== undefined
          ? updates.modifiedArgs
          : this.modifiedArgs
            ? { ...this.modifiedArgs }
            : null,
    });
  }
}

/**
 * Initialization options for {@link QuestionResponse}.
 */
export interface QuestionResponseInit {
  /** IDs of selected {@link AskQuestionOption} entries, or `null` for freeform/skipped answers. */
  selectedOptionIds?: string[] | null;
  /** Freeform text answer provided by the user. */
  freeformResponse?: string;
  /** Whether the user skipped this question. Defaults to `false`. */
  skipped?: boolean;
}

/**
 * Answer to a single {@link AskQuestionEntry} inside a {@link QuestionHookResult}.
 */
export class QuestionResponse {
  /** Selected option identifiers, or `null`. */
  selectedOptionIds: string[] | null;
  /** Freeform response text. */
  freeformResponse: string;
  /** Whether the question was skipped. */
  skipped: boolean;

  /**
   * Creates a `QuestionResponse`.
   *
   * @param init - Optional selected option IDs, freeform text, and skip flag.
   */
  constructor(init: QuestionResponseInit = {}) {
    this.selectedOptionIds = init.selectedOptionIds ? [...init.selectedOptionIds] : null;
    this.freeformResponse = init.freeformResponse ?? "";
    this.skipped = init.skipped ?? false;
  }
}

/**
 * Aggregate return value from an `ask_question` hook containing answers for each
 * prompted question or a cancellation flag.
 */
export class QuestionHookResult {
  /** Ordered responses corresponding to {@link AskQuestionInteractionSpec.questions}. */
  responses: QuestionResponse[];
  /** `true` if the user cancelled the entire interaction prompt. */
  cancelled: boolean;

  /**
   * Creates a `QuestionHookResult`.
   *
   * @param init - Responses array and optional `cancelled` flag (defaults to `false`).
   */
  constructor(init: { responses: QuestionResponse[]; cancelled?: boolean }) {
    this.responses = [...init.responses];
    this.cancelled = init.cancelled ?? false;
  }
}

/**
 * Immutable selectable choice presented in an {@link AskQuestionEntry}.
 */
export class AskQuestionOption {
  /** Unique option identifier returned in {@link QuestionResponse.selectedOptionIds}. */
  readonly id: string;
  /** Human-readable option label displayed to the user. */
  readonly text: string;

  /**
   * Creates a frozen `AskQuestionOption`.
   *
   * @param init - Option `id` and display `text`.
   */
  constructor(init: { id: string; text: string }) {
    this.id = init.id;
    this.text = init.text;
    Object.freeze(this);
  }
}

/**
 * Immutable single question definition presented by the `ask_question` tool.
 */
export class AskQuestionEntry {
  /** Question prompt shown to the user. */
  readonly question: string;
  /** Frozen list of selectable choices. */
  readonly options: readonly AskQuestionOption[];
  /** Whether multiple options may be selected simultaneously. */
  readonly isMultiSelect: boolean;

  /**
   * Creates a frozen `AskQuestionEntry`.
   *
   * @param init - Question text, selectable options, and optional `isMultiSelect` flag (defaults to `false`).
   */
  constructor(init: {
    question: string;
    options: AskQuestionOption[];
    isMultiSelect?: boolean;
  }) {
    this.question = init.question;
    this.options = Object.freeze([...init.options]);
    this.isMultiSelect = init.isMultiSelect ?? false;
    Object.freeze(this);
  }
}

/**
 * Immutable interaction payload passed to `ask_question` hooks containing one or more questions.
 */
export class AskQuestionInteractionSpec {
  /** Frozen list of questions to present to the user. */
  readonly questions: readonly AskQuestionEntry[];

  /**
   * Creates a frozen `AskQuestionInteractionSpec`.
   *
   * @param init - List of {@link AskQuestionEntry} items.
   */
  constructor(init: { questions: AskQuestionEntry[] }) {
    this.questions = Object.freeze([...init.questions]);
    Object.freeze(this);
  }
}

/**
 * Action returned by a stop hook via {@link StopHookResult}.
 */
export enum StopDecision {
  /** Permit the agent to finish the turn normally. */
  ALLOW_STOP = "ALLOW_STOP",
  /** Reject stopping and feed {@link StopHookResult.reason} back to the agent to continue working. */
  CONTINUE = "CONTINUE",
}

/**
 * Result returned by a stop hook indicating whether the agent may end its turn
 * or must continue with a follow-up reason.
 */
export class StopHookResult {
  /** Whether to allow stopping or force continuation. */
  decision: StopDecision;
  /** Follow-up instruction fed to the model when `decision === StopDecision.CONTINUE`. */
  reason: string;

  /**
   * Constructs and validates a `StopHookResult`.
   *
   * @param init - Optional decision (defaults to {@link StopDecision.ALLOW_STOP}) and continuation reason.
   * @throws `Error` if `decision === StopDecision.CONTINUE` and `reason` is empty or whitespace-only.
   */
  constructor(init: { decision?: StopDecision; reason?: string } = {}) {
    this.decision = init.decision ?? StopDecision.ALLOW_STOP;
    this.reason = init.reason ?? "";
    if (this.decision === StopDecision.CONTINUE && !this.reason.trim()) {
      throw new Error(
        "StopHookResult with decision=CONTINUE requires a non-empty reason.",
      );
    }
  }
}

/**
 * Initialization options for {@link StopArgs}.
 */
export interface StopArgsInit {
  /** Assistant's candidate final text response for the turn. */
  responseText?: string;
  /** Identifier of the stopping trajectory. */
  trajectoryId?: string;
  /** Number of prior stop-hook continuations already triggered in this turn. */
  continuationCount?: number;
  /** Reason the turn is stopping. */
  stopReason?: StopReason;
  /** Error message if the turn stopped due to an error. */
  errorMessage?: string;
}

/**
 * Context payload passed to registered stop hooks when the agent attempts to conclude a turn.
 */
export class StopArgs {
  /** Candidate final response text. */
  responseText: string;
  /** Stopping trajectory ID. */
  trajectoryId: string;
  /** Count of previous `StopDecision.CONTINUE` responses in this turn. */
  continuationCount: number;
  /** Underlying {@link StopReason}. */
  stopReason: StopReason;
  /** Associated error message, or `""`. */
  errorMessage: string;

  /**
   * Creates a `StopArgs` payload.
   *
   * @param init - Optional stop metadata fields.
   */
  constructor(init: StopArgsInit = {}) {
    this.responseText = init.responseText ?? "";
    this.trajectoryId = init.trajectoryId ?? "";
    this.continuationCount = init.continuationCount ?? 0;
    this.stopReason = init.stopReason ?? StopReason.UNSPECIFIED;
    this.errorMessage = init.errorMessage ?? "";
  }
}

// =============================================================================
// Error Types
// =============================================================================

/**
 * Error thrown when establishing, maintaining, or communicating over a backend
 * connection fails.
 */
export class AntigravityConnectionError extends Error {
  /**
   * Creates an `AntigravityConnectionError`.
   *
   * @param message - Diagnostic error description.
   */
  constructor(message: string) {
    super(message);
    this.name = "AntigravityConnectionError";
  }
}

/**
 * Error thrown when an in-flight turn or stream is cancelled by the client.
 */
export class AntigravityCancelledError extends Error {
  /**
   * Creates an `AntigravityCancelledError`.
   *
   * @param message - Optional cancellation message. Defaults to `"The request was cancelled by the client."`.
   */
  constructor(message = "The request was cancelled by the client.") {
    super(message);
    this.name = "AntigravityCancelledError";
  }
}

/**
 * Error thrown when the agent runtime fails while executing a turn or model call.
 */
export class AntigravityExecutionError extends Error {
  /**
   * Creates an `AntigravityExecutionError`.
   *
   * @param message - Diagnostic error description.
   */
  constructor(message: string) {
    super(message);
    this.name = "AntigravityExecutionError";
  }
}

/**
 * Error raised when a built-in, custom, or MCP tool fails during execution.
 */
export class ToolExecutionError extends Error {
  /** Name of the tool that failed. */
  readonly toolName: string;
  /** MCP server name if the failed tool belonged to an MCP server, or `null`. */
  readonly serverName: string | null;
  /** Correlation ID of the failed tool call, or `null`. */
  readonly callId: string | null;
  /** Step identifier in which the failure occurred, or `null`. */
  readonly stepId: string | null;

  /**
   * Creates a `ToolExecutionError`.
   *
   * @param message - Human-readable error message.
   * @param toolName - Name of the failing tool.
   * @param options - Optional MCP `serverName`, `callId`, and `stepId` metadata.
   */
  constructor(
    message: string,
    toolName: string,
    options?: {
      serverName?: string | null;
      callId?: string | null;
      stepId?: string | null;
    },
  ) {
    super(message);
    this.name = "ToolExecutionError";
    this.toolName = toolName;
    this.serverName = options?.serverName ?? null;
    this.callId = options?.callId ?? null;
    this.stepId = options?.stepId ?? null;
  }
}

/**
 * Error raised when input arguments, configuration, or structured tool outputs
 * fail schema validation.
 */
export class AntigravityValidationError extends Error {
  /** Structured per-field validation error entries. */
  readonly errors: Array<Record<string, unknown>>;

  /**
   * Creates an `AntigravityValidationError`.
   *
   * @param message - Summary validation failure message.
   * @param errors - Optional structured list of underlying validation issues.
   */
  constructor(message: string, errors: Array<Record<string, unknown>> = []) {
    super(message);
    this.name = "AntigravityValidationError";
    this.errors = errors;
  }
}

// =============================================================================
// Streaming Chunks & ChatResponse
// =============================================================================

/**
 * Base class for incremental output chunks emitted by `Conversation.receiveChunks()`
 * and {@link ChatResponse.chunks}.
 */
export class StreamChunk {
  /** Zero-based step index from which this chunk originated. */
  readonly stepIndex: number;

  /**
   * Creates a `StreamChunk`.
   *
   * @param stepIndex - Originating step index.
   */
  constructor(stepIndex: number) {
    this.stepIndex = stepIndex;
  }
}

/**
 * Immutable incremental reasoning/thinking chunk emitted during a model turn.
 */
export class Thought extends StreamChunk {
  /** Incremental thinking text delta. */
  readonly text: string;
  /** Optional cryptographic thought signature bytes returned by the model API. */
  readonly signature: Uint8Array | null;

  /**
   * Creates a frozen `Thought` chunk.
   *
   * @param init - Originating `stepIndex`, thinking `text`, and optional `signature`.
   */
  constructor(init: { stepIndex: number; text: string; signature?: Uint8Array | null }) {
    super(init.stepIndex);
    this.text = init.text;
    this.signature = init.signature ?? null;
    Object.freeze(this);
  }
}

/**
 * Immutable incremental user-facing text chunk emitted during a model turn.
 */
export class Text extends StreamChunk {
  /** Incremental assistant text delta. */
  readonly text: string;

  /**
   * Creates a frozen `Text` chunk.
   *
   * @param init - Originating `stepIndex` and assistant `text` delta.
   */
  constructor(init: { stepIndex: number; text: string }) {
    super(init.stepIndex);
    this.text = init.text;
    Object.freeze(this);
  }
}

/**
 * Union of all item types yielded by {@link ChatResponse.chunks}.
 */
export type ChatStreamItem = StreamChunk | ToolCall | ToolResult;

/**
 * Minimal conversation interface consumed by {@link ChatResponse} to finalize
 * turn metadata (`structuredOutput`, `usageMetadata`, `stopReason`) and cancel turns.
 */
export interface ChatResponseConversationLike {
  /** Returns the parsed structured output captured from the root `FINISH` step, if any. */
  getLastStructuredOutput(): unknown;
  /** Usage delta for the current turn, or `null` if unreported. */
  readonly lastTurnUsage: UsageMetadata | null;
  /** @internal Stop reason recorded by the connection for the current turn. */
  readonly _lastTurnStopReason: StopReason;
  /** Requests cancellation of the active turn. */
  cancel(): Promise<void>;
}

/**
 * Multi-cursor, lazily-buffered async streaming response returned by
 * `Agent.chat()` and `Conversation.chat()`.
 *
 * Every iterator (`for await (const text of response)`, `response.chunks`,
 * `response.thoughts`, `response.toolCalls`) maintains an independent cursor
 * over a shared buffer and serializes upstream pulls, allowing multiple
 * consumers (or repeated `.text()` / `.resolve()` calls) without losing data.
 *
 * @example
 * ```ts
 * const response = await agent.chat("Analyze this directory.");
 *
 * // Stream text chunks as they arrive:
 * for await (const delta of response) {
 *   process.stdout.write(delta);
 * }
 *
 * // Re-read buffered results or inspect metadata afterwards:
 * const fullText = await response.text();
 * console.log("Tokens:", response.usageMetadata?.totalTokenCount);
 * console.log("Stop reason:", response.stopReason);
 * ```
 */
export class ChatResponse implements AsyncIterable<string> {
  /** Underlying single-pass upstream async iterator. */
  protected _chunkStream: AsyncIterator<ChatStreamItem>;
  /** Owning conversation handle used for metadata snapshots and cancellation. */
  protected _conversation: ChatResponseConversationLike | null;
  /** Shared buffer of all chunks pulled from `_chunkStream` so far. */
  protected _bufferedChunks: ChatStreamItem[] = [];
  /** Whether the upstream iterator has completed or terminated with an error. */
  protected _isDone = false;
  /** Terminal error thrown by the upstream iterator, if any. */
  protected _streamError: unknown = null;
  private _pullPromise: Promise<void> | null = null;
  /** Snapshot of structured output captured on finalization. */
  protected _structuredOutput: unknown = null;
  /** Snapshot of per-turn token usage captured on finalization. */
  protected _usageMetadata: UsageMetadata | null = null;
  /** Snapshot of turn stop reason captured on finalization. */
  protected _stopReason: StopReason = StopReason.UNSPECIFIED;

  /**
   * Creates a `ChatResponse` wrapping an async chunk stream.
   *
   * @param chunkStream - Async iterable or iterator yielding `ChatStreamItem`s.
   * @param conversation - Optional conversation handle for metadata capture and cancellation.
   */
  constructor(
    chunkStream: AsyncIterable<ChatStreamItem> | AsyncIterator<ChatStreamItem>,
    conversation: ChatResponseConversationLike | null = null,
  ) {
    this._chunkStream =
      Symbol.asyncIterator in chunkStream
        ? chunkStream[Symbol.asyncIterator]()
        : chunkStream;
    this._conversation = conversation;
  }

  /**
   * `true` once the underlying chunk stream has finished (or errored) and
   * terminal metadata has been snapshotted.
   */
  get isDone(): boolean {
    return this._isDone;
  }

  /**
   * Captures terminal structured output, usage metadata, stop reason, and any
   * stream error, then marks the response done.
   *
   * @param error - Terminal error thrown while draining `_chunkStream`, or `null` on normal EOF.
   */
  protected _finalize(error: unknown = null): void {
    this._streamError = error;
    if (this._conversation !== null) {
      if (error === null) {
        this._structuredOutput = this._conversation.getLastStructuredOutput();
      }
      const usage = this._conversation.lastTurnUsage;
      this._usageMetadata = usage instanceof UsageMetadata ? usage.clone() : usage;
      this._stopReason = this._conversation._lastTurnStopReason;
    }
    this._isDone = true;
  }

  /**
   * Serializes concurrent pulls from `_chunkStream` across independent cursors
   * so only one `.next()` call is in flight at a time.
   */
  private async _pullNextSerialized(expectedPos: number): Promise<void> {
    while (this._pullPromise !== null) {
      await this._pullPromise;
      if (expectedPos < this._bufferedChunks.length || this._isDone) {
        return;
      }
    }
    if (expectedPos < this._bufferedChunks.length || this._isDone) {
      return;
    }

    let resolvePull!: () => void;
    this._pullPromise = new Promise<void>((r) => {
      resolvePull = r;
    });
    try {
      const next = await this._chunkStream.next();
      if (next.done) {
        this._finalize(null);
      } else {
        this._bufferedChunks.push(next.value);
      }
    } catch (err) {
      this._finalize(err);
      throw err;
    } finally {
      this._pullPromise = null;
      resolvePull();
    }
  }

  /**
   * Returns an independent async iterator over every {@link ChatStreamItem}
   * (`Text`, `Thought`, `ToolCall`, `ToolResult`) emitted in this turn.
   *
   * Re-throws the terminal stream error if the underlying stream failed.
   */
  get chunks(): AsyncIterableIterator<ChatStreamItem> {
    const self = this;
    async function* gen(): AsyncIterableIterator<ChatStreamItem> {
      let pos = 0;
      while (true) {
        if (pos < self._bufferedChunks.length) {
          yield self._bufferedChunks[pos]!;
          pos += 1;
        } else if (self._isDone) {
          if (self._streamError !== null) {
            throw self._streamError;
          }
          return;
        } else {
          await self._pullNextSerialized(pos);
        }
      }
    }
    return gen();
  }

  /**
   * Default async iterator yielding assistant {@link Text} deltas (`for await (const s of response)`).
   *
   * @returns Independent async iterator of assistant text strings.
   */
  [Symbol.asyncIterator](): AsyncIterableIterator<string> {
    const chunks = this.chunks;
    async function* gen(): AsyncIterableIterator<string> {
      for await (const chunk of chunks) {
        if (chunk instanceof Text) {
          yield chunk.text;
        }
      }
    }
    return gen();
  }

  /**
   * Independent async iterator yielding model {@link Thought} text deltas.
   */
  get thoughts(): AsyncIterableIterator<string> {
    const chunks = this.chunks;
    async function* gen(): AsyncIterableIterator<string> {
      for await (const chunk of chunks) {
        if (chunk instanceof Thought) {
          yield chunk.text;
        }
      }
    }
    return gen();
  }

  /**
   * Independent async iterator yielding deduplicated {@link ToolCall} items from this turn.
   */
  get toolCalls(): AsyncIterableIterator<ToolCall> {
    const chunks = this.chunks;
    async function* gen(): AsyncIterableIterator<ToolCall> {
      for await (const chunk of chunks) {
        if (chunk instanceof ToolCall) {
          yield chunk;
        }
      }
    }
    return gen();
  }

  /**
   * Drains the stream to completion and returns all buffered {@link ChatStreamItem}s.
   *
   * @returns Array of all chunks emitted during the turn.
   * @throws Rethrows any terminal error emitted by the underlying stream.
   */
  async resolve(): Promise<ChatStreamItem[]> {
    const out: ChatStreamItem[] = [];
    for await (const chunk of this.chunks) {
      out.push(chunk);
    }
    return out;
  }

  /**
   * Drains the response and returns the concatenated assistant {@link Text} output.
   *
   * @returns Full assistant text string for the turn.
   * @throws Rethrows any terminal error emitted by the underlying stream.
   */
  async text(): Promise<string> {
    const items = await this.resolve();
    let out = "";
    for (const item of items) {
      if (item instanceof Text) {
        out += item.text;
      }
    }
    return out;
  }

  /**
   * Waits for the turn to complete and returns the parsed structured output from
   * the `finish` tool (when `responseSchema` was configured), or `null`.
   *
   * @typeParam T - Expected shape of the parsed structured output object.
   * @returns Parsed structured output payload, or `null`.
   * @throws Rethrows any terminal error emitted by the underlying stream.
   */
  async structuredOutput<T = unknown>(): Promise<T | null> {
    if (!this._isDone) {
      await this.resolve();
    }
    if (this._streamError !== null) {
      throw this._streamError;
    }
    return (this._structuredOutput as T | null) ?? null;
  }

  /**
   * Cloned token usage metadata for this turn (live from the conversation while
   * streaming, or the finalized snapshot once `isDone` is `true`), or `null`.
   */
  get usageMetadata(): UsageMetadata | null {
    const usage = this._isDone
      ? this._usageMetadata
      : this._conversation !== null
        ? this._conversation.lastTurnUsage
        : null;
    return usage instanceof UsageMetadata ? usage.clone() : usage;
  }

  /**
   * Turn termination {@link StopReason} (finalized once `isDone` is `true`, or
   * queried live from the conversation while in progress).
   */
  get stopReason(): StopReason {
    if (this._isDone) {
      return this._stopReason;
    }
    return this._conversation !== null
      ? this._conversation._lastTurnStopReason
      : StopReason.UNSPECIFIED;
  }

  /**
   * Requests cancellation of this turn if it is still running and attached to a conversation.
   */
  async cancel(): Promise<void> {
    if (!this._isDone && this._conversation !== null) {
      await this._conversation.cancel();
    }
  }
}

/** Empty async iterator used when constructing a pre-finalized {@link WorkflowResult}. */
async function* emptyChunkStream(): AsyncIterableIterator<ChatStreamItem> {
  // intentionally empty
}

/**
 * Initialization options for {@link WorkflowResult}.
 */
export interface WorkflowResultInit {
  /** Optional underlying chunk stream; when omitted, the result is immediately finalized from `responseText`. */
  chunkStream?: AsyncIterable<ChatStreamItem> | AsyncIterator<ChatStreamItem> | null;
  /** Optional owning conversation handle. */
  conversation?: ChatResponseConversationLike | null;
  /** Path to the executed Python workflow script. */
  scriptPath?: string;
  /** Source text of the executed workflow script. */
  script?: string;
  /** Description associated with the workflow execution. */
  description?: string;
  /** Captured workflow stdout/`log(...)` output. */
  output?: string;
  /** Assistant's final summary text for the workflow turn. */
  responseText?: string;
}

/**
 * Result returned by `agent.beta.runWorkflow()`, extending {@link ChatResponse}
 * with executed workflow script metadata and captured log output.
 */
export class WorkflowResult extends ChatResponse {
  /** Resolved script path of the executed workflow. */
  scriptPath: string;
  /** Executed script source, if provided by the runtime. */
  script: string;
  /** Human-readable workflow description. */
  description: string;
  /** Captured `log(...)` output emitted by the workflow script. */
  output: string;
  /** Assistant's final summary text for the turn. */
  responseText: string;

  /**
   * Creates a `WorkflowResult`.
   *
   * When `init.chunkStream` is omitted, pre-populates the response buffer with
   * `responseText` (if non-empty) and marks the response immediately done.
   *
   * @param init - Optional chunk stream, conversation handle, and workflow metadata.
   */
  constructor(init: WorkflowResultInit = {}) {
    super(init.chunkStream ?? emptyChunkStream(), init.conversation ?? null);
    this.scriptPath = init.scriptPath ?? "";
    this.script = init.script ?? "";
    this.description = init.description ?? "";
    this.output = init.output ?? "";
    this.responseText = init.responseText ?? "";

    if (!init.chunkStream) {
      this._bufferedChunks = this.responseText
        ? [new Text({ stepIndex: 0, text: this.responseText })]
        : [];
      this._finalize(null);
    }
  }

  /**
   * Promotes a completed {@link ChatResponse} into a {@link WorkflowResult},
   * copying all buffered chunks and finalized turn metadata.
   *
   * @internal Used by `Agent.beta.runWorkflow()`.
   * @param chatResp - Underlying completed chat response.
   * @param meta - Workflow script and output metadata extracted from the workflow step.
   * @returns A `WorkflowResult` preserving `chatResp`'s buffer and metadata.
   */
  static _fromChatResponse(
    chatResp: ChatResponse,
    meta: {
      scriptPath?: string;
      script?: string;
      description?: string;
      output?: string;
      responseText?: string;
    },
  ): WorkflowResult {
    const res = new WorkflowResult({
      chunkStream: (chatResp as any)._chunkStream,
      conversation: (chatResp as any)._conversation,
      ...meta,
    });
    res._bufferedChunks = [...(chatResp as any)._bufferedChunks];
    res._isDone = (chatResp as any)._isDone;
    res._streamError = (chatResp as any)._streamError;
    res._structuredOutput = (chatResp as any)._structuredOutput;
    res._usageMetadata = (chatResp as any)._usageMetadata;
    res._stopReason = (chatResp as any)._stopReason;
    return res;
  }
}

// =============================================================================
// Multimodal Input Content Primitives
// =============================================================================

/** Set of lowercase MIME types supported by {@link Image}. */
export const SUPPORTED_IMAGE_MIMES = new Set<string>([
  "image/bmp",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

/** Set of lowercase MIME types supported by {@link Document}. */
export const SUPPORTED_DOCUMENT_MIMES = new Set<string>([
  "application/pdf",
  "application/json",
  "text/css",
  "text/csv",
  "text/html",
  "text/javascript",
  "text/plain",
  "text/rtf",
  "text/xml",
]);

/** Set of lowercase MIME types supported by {@link Audio}. */
export const SUPPORTED_AUDIO_MIMES = new Set<string>([
  "audio/wav",
  "audio/x-wav",
  "audio/wave",
  "audio/vnd.wave",
  "audio/mp3",
  "audio/mp4",
  "audio/webm",
  "audio/aac",
  "audio/ogg",
  "audio/flac",
  "audio/opus",
  "audio/mpeg",
  "audio/m4a",
  "audio/l16",
]);

/** Set of lowercase MIME types supported by {@link Video}. */
export const SUPPORTED_VIDEO_MIMES = new Set<string>([
  "video/3gpp",
  "video/avi",
  "video/mp4",
  "video/mpeg",
  "video/mpg",
  "video/quicktime",
  "video/webm",
  "video/wmv",
  "video/x-flv",
]);

/** Lowercase file extension to canonical MIME type lookup used by `fromFile()` helpers. */
const EXTENSION_TO_MIME: Record<string, string> = {
  ".bmp": "image/bmp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".json": "application/json",
  ".css": "text/css",
  ".csv": "text/csv",
  ".htm": "text/html",
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".txt": "text/plain",
  ".md": "text/plain",
  ".rtf": "text/rtf",
  ".xml": "text/xml",
  ".wav": "audio/wav",
  ".mp3": "audio/mp3",
  ".m4a": "audio/m4a",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".opus": "audio/opus",
  ".l16": "audio/l16",
  ".pcm": "audio/l16",
  ".3gp": "video/3gpp",
  ".3gpp": "video/3gpp",
  ".avi": "video/avi",
  ".mp4": "video/mp4",
  ".mpeg": "video/mpeg",
  ".mpg": "video/mpg",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".wmv": "video/wmv",
  ".flv": "video/x-flv",
};

/** Expands a leading `~` or `~/` home-directory prefix using `os.homedir()`. */
function expandUserPath(filePath: string): string {
  if (filePath === "~") return os.homedir();
  if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return filePath;
}

/** Reads a file from disk (rejecting directories) and infers its MIME type from its extension. */
function readFileAndGuessMime(filePath: string): { data: Uint8Array; mimeType: string } {
  const expanded = expandUserPath(filePath);
  const stat = fs.statSync(expanded);
  if (stat.isDirectory()) {
    throw new Error(`Path is a directory, not a file: '${expanded}'`);
  }
  const data = new Uint8Array(fs.readFileSync(expanded));
  const ext = path.extname(expanded).toLowerCase();
  const mimeType = EXTENSION_TO_MIME[ext];
  if (!mimeType) {
    throw new Error(`Could not infer a valid MIME type for extension: '${ext}'`);
  }
  return { data, mimeType };
}

/**
 * Initialization options shared by all multimodal media primitives ({@link Image},
 * {@link Document}, {@link Audio}, {@link Video}).
 */
export interface MediaInit {
  /** Raw binary file bytes (defensively copied into a `Uint8Array`). */
  data: Uint8Array | Buffer;
  /** MIME type string (trimmed and lowercased before validation). */
  mimeType: string;
  /** Optional caption or contextual description sent alongside the media. */
  description?: string | null;
}

/**
 * Abstract base class for immutable binary multimodal prompt attachments.
 */
export abstract class BaseMedia {
  /** Copied raw media bytes. */
  readonly data: Uint8Array;
  /** Normalized lowercase MIME type. */
  readonly mimeType: string;
  /** Optional description or caption, or `null`. */
  readonly description: string | null;

  /**
   * Validates `init.mimeType` against `supportedMimes` and copies `init.data`.
   *
   * @param init - Raw bytes, MIME type, and optional description.
   * @param supportedMimes - Set of permitted lowercase MIME types for the subclass.
   * @param kindName - Human-readable media class name used in error messages.
   * @throws `Error` if `init.mimeType` is not in `supportedMimes`.
   */
  protected constructor(init: MediaInit, supportedMimes: Set<string>, kindName: string) {
    const normalized = init.mimeType.trim().toLowerCase();
    if (!supportedMimes.has(normalized)) {
      throw new Error(`Unsupported ${kindName} MIME type: '${init.mimeType}'`);
    }
    this.data = init.data instanceof Uint8Array ? new Uint8Array(init.data) : new Uint8Array(init.data);
    this.mimeType = normalized;
    this.description = init.description ?? null;
  }
}

/**
 * Immutable image attachment (`image/bmp`, `image/jpeg`, `image/png`, `image/webp`)
 * for multimodal prompts.
 */
export class Image extends BaseMedia {
  /** Discriminant tag identifying an image attachment. */
  readonly mediaKind = "image" as const;

  /**
   * Creates a frozen `Image` from raw bytes and a supported image MIME type.
   *
   * @param init - Image bytes, MIME type, and optional description.
   * @throws `Error` if `init.mimeType` is not in {@link SUPPORTED_IMAGE_MIMES}.
   */
  constructor(init: MediaInit) {
    super(init, SUPPORTED_IMAGE_MIMES, "Image");
    Object.freeze(this);
  }

  /**
   * Loads an {@link Image} from disk, inferring its MIME type from the file extension.
   *
   * @param filePath - Path to the image file (supports `~` home expansion).
   * @param description - Optional caption or description.
   * @returns A frozen `Image` instance.
   * @throws `Error` if the path is a directory, cannot be read, or does not have a supported image extension.
   */
  static fromFile(filePath: string, description?: string | null): Image {
    const { data, mimeType } = readFileAndGuessMime(filePath);
    return new Image({ data, mimeType, description });
  }
}

/**
 * Immutable document attachment (PDF, JSON, HTML, CSV, plain text, etc.)
 * for multimodal prompts.
 */
export class Document extends BaseMedia {
  /** Discriminant tag identifying a document attachment. */
  readonly mediaKind = "document" as const;

  /**
   * Creates a frozen `Document` from raw bytes and a supported document MIME type.
   *
   * @param init - Document bytes, MIME type, and optional description.
   * @throws `Error` if `init.mimeType` is not in {@link SUPPORTED_DOCUMENT_MIMES}.
   */
  constructor(init: MediaInit) {
    super(init, SUPPORTED_DOCUMENT_MIMES, "Document");
    Object.freeze(this);
  }

  /**
   * Loads a {@link Document} from disk, inferring its MIME type from the file extension.
   *
   * @param filePath - Path to the document file (supports `~` home expansion).
   * @param description - Optional description.
   * @returns A frozen `Document` instance.
   * @throws `Error` if the path is a directory, cannot be read, or does not have a supported document extension.
   */
  static fromFile(filePath: string, description?: string | null): Document {
    const { data, mimeType } = readFileAndGuessMime(filePath);
    return new Document({ data, mimeType, description });
  }
}

/**
 * Immutable audio attachment (WAV, MP3, OGG, FLAC, Opus, PCM L16, etc.)
 * for multimodal prompts.
 */
export class Audio extends BaseMedia {
  /** Discriminant tag identifying an audio attachment. */
  readonly mediaKind = "audio" as const;

  /**
   * Creates a frozen `Audio` from raw bytes and a supported audio MIME type.
   *
   * @param init - Audio bytes, MIME type, and optional description.
   * @throws `Error` if `init.mimeType` is not in {@link SUPPORTED_AUDIO_MIMES}.
   */
  constructor(init: MediaInit) {
    super(init, SUPPORTED_AUDIO_MIMES, "Audio");
    Object.freeze(this);
  }

  /**
   * Loads an {@link Audio} attachment from disk, inferring its MIME type from the file extension.
   *
   * @param filePath - Path to the audio file (supports `~` home expansion).
   * @param description - Optional description.
   * @returns A frozen `Audio` instance.
   * @throws `Error` if the path is a directory, cannot be read, or does not have a supported audio extension.
   */
  static fromFile(filePath: string, description?: string | null): Audio {
    const { data, mimeType } = readFileAndGuessMime(filePath);
    return new Audio({ data, mimeType, description });
  }
}

/**
 * Immutable video attachment (MP4, WebM, MOV, AVI, etc.) for multimodal prompts.
 */
export class Video extends BaseMedia {
  /** Discriminant tag identifying a video attachment. */
  readonly mediaKind = "video" as const;

  /**
   * Creates a frozen `Video` from raw bytes and a supported video MIME type.
   *
   * @param init - Video bytes, MIME type, and optional description.
   * @throws `Error` if `init.mimeType` is not in {@link SUPPORTED_VIDEO_MIMES}.
   */
  constructor(init: MediaInit) {
    super(init, SUPPORTED_VIDEO_MIMES, "Video");
    Object.freeze(this);
  }

  /**
   * Loads a {@link Video} attachment from disk, inferring its MIME type from the file extension.
   *
   * @param filePath - Path to the video file (supports `~` home expansion).
   * @param description - Optional description.
   * @returns A frozen `Video` instance.
   * @throws `Error` if the path is a directory, cannot be read, or does not have a supported video extension.
   */
  static fromFile(filePath: string, description?: string | null): Video {
    const { data, mimeType } = readFileAndGuessMime(filePath);
    return new Video({ data, mimeType, description });
  }
}

/**
 * Union of all concrete multimodal binary attachment classes.
 */
export type MediaPrimitive = Image | Document | Audio | Video;

/**
 * Type guard checking whether `value` is a {@link MediaPrimitive} (`Image`,
 * `Document`, `Audio`, or `Video`).
 *
 * @param value - Value to inspect.
 * @returns `true` if `value` is an instance of {@link BaseMedia}.
 */
export function isMediaPrimitive(value: unknown): value is MediaPrimitive {
  return value instanceof BaseMedia;
}

/**
 * Built-in slash commands recognized inside prompt content.
 */
export enum BuiltinSlashCommandName {
  /** Requests an explicit implementation plan before taking action (`/plan`). */
  PLAN = "plan",
}

/**
 * Immutable slash-command content token that can be included in `Agent.chat()`
 * or `Conversation.send()` prompts.
 */
export class SlashCommand {
  /** Built-in slash command identifier. */
  readonly name: BuiltinSlashCommandName;

  /**
   * Creates a frozen `SlashCommand`.
   *
   * @param init - A {@link BuiltinSlashCommandName} value or `{ name }` wrapper object.
   */
  constructor(init: { name: BuiltinSlashCommandName } | BuiltinSlashCommandName) {
    this.name = typeof init === "string" ? init : init.name;
    Object.freeze(this);
  }
}

/**
 * Single element accepted in a prompt: plain text, a {@link MediaPrimitive}, or a {@link SlashCommand}.
 */
export type ContentPrimitive = string | Image | Document | Audio | Video | SlashCommand;

/**
 * Prompt content accepted by `Agent.chat()` and `Conversation.send()`: either a
 * single {@link ContentPrimitive} or an ordered sequence of primitives.
 */
export type Content = ContentPrimitive | readonly ContentPrimitive[];

/**
 * Constructs the appropriate {@link MediaPrimitive} subclass (`Image`, `Document`,
 * `Audio`, or `Video`) from raw bytes by matching `mimeType` against the SDK's
 * supported MIME registries.
 *
 * @param data - Raw binary payload.
 * @param mimeType - MIME type string (case-insensitive).
 * @param description - Optional caption or description.
 * @returns A frozen `Image`, `Document`, `Audio`, or `Video` instance.
 * @throws `Error` if `mimeType` is not supported by any media class.
 *
 * @example
 * ```ts
 * const img = fromBytes(pngBuffer, "image/png", "Screenshot of the error");
 * await agent.chat(["What is wrong here?", img]);
 * ```
 */
export function fromBytes(
  data: Uint8Array | Buffer,
  mimeType: string,
  description?: string | null,
): MediaPrimitive {
  const normalized = mimeType.trim().toLowerCase();
  if (SUPPORTED_IMAGE_MIMES.has(normalized)) {
    return new Image({ data, mimeType: normalized, description });
  }
  if (SUPPORTED_DOCUMENT_MIMES.has(normalized)) {
    return new Document({ data, mimeType: normalized, description });
  }
  if (SUPPORTED_AUDIO_MIMES.has(normalized)) {
    return new Audio({ data, mimeType: normalized, description });
  }
  if (SUPPORTED_VIDEO_MIMES.has(normalized)) {
    return new Video({ data, mimeType: normalized, description });
  }
  const all = [
    ...SUPPORTED_IMAGE_MIMES,
    ...SUPPORTED_DOCUMENT_MIMES,
    ...SUPPORTED_AUDIO_MIMES,
    ...SUPPORTED_VIDEO_MIMES,
  ].sort();
  throw new Error(
    `Unsupported MIME type: '${mimeType}'. Supported file formats in the SDK are: ${JSON.stringify(all)}`,
  );
}

/**
 * Loads a file from disk, infers its MIME type from its extension, and returns
 * the matching {@link MediaPrimitive} (`Image`, `Document`, `Audio`, or `Video`).
 *
 * @param filePath - Path to the file on disk (supports `~` home expansion).
 * @param description - Optional caption or description.
 * @returns A frozen `Image`, `Document`, `Audio`, or `Video` instance.
 * @throws `Error` if the path is a directory, cannot be read, or has an unsupported extension.
 *
 * @example
 * ```ts
 * const pdf = fromFile("./spec.pdf", "API specification");
 * const res = await agent.chat(["Summarize this document.", pdf]);
 * ```
 */
export function fromFile(filePath: string, description?: string | null): MediaPrimitive {
  const { data, mimeType } = readFileAndGuessMime(filePath);
  return fromBytes(data, mimeType, description);
}
