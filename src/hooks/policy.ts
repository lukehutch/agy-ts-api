/**
 * Declarative tool call policy system for the Google Antigravity TypeScript SDK.
 *
 * Precedence:
 *   Specific Deny > Specific Ask > Specific Allow >
 *   Server Wildcard Deny > Server Wildcard Ask > Server Wildcard Allow >
 *   Global Wildcard Deny > Global Wildcard Ask > Global Wildcard Allow
 *
 * Port of `google.antigravity.hooks.policy` (v0.1.24).
 */

import {
  BaseMcpServerConfig,
  BuiltinTools,
  BuiltinToolSets,
  HookResult,
  ToolCall,
  normalizeBuiltinToolName,
} from "../types.js";
import { HookContext, PreToolCallDecideHook } from "./hooks.js";

/**
 * Conditional predicate evaluated against a tool call's arguments to determine
 * whether a {@link Policy} rule applies.
 *
 * @param args - Parsed tool invocation arguments.
 * @param toolCall - Full {@link ToolCall} metadata, if needed by the predicate.
 * @returns `true` if the policy rule should match this invocation, or a `Promise` resolving to it.
 */
export type Predicate = (
  args: Record<string, unknown>,
  toolCall?: ToolCall,
) => boolean | Promise<boolean>;

/**
 * Interactive approval callback invoked when an {@link Decision.ASK_USER} policy matches.
 *
 * @param toolCall - The {@link ToolCall} awaiting user confirmation.
 * @param reason - Optional explanation configured on the matching policy.
 * @returns `true` to approve the call or `false` to deny it (sync or async).
 */
export type AskUserHandler = (
  toolCall: ToolCall,
  reason?: string,
) => boolean | Promise<boolean>;

/** Global wildcard tool target matching every built-in, custom, and MCP tool. */
export const WILDCARD = "*";

/**
 * Reserved policy name emitted by {@link workspaceOnly} to keep harness workspace
 * containment active alongside broad allow rules.
 */
export const WORKSPACE_ONLY_POLICY_NAME = "workspace_only";

/**
 * Action taken when a {@link Policy} rule matches a tool call.
 */
export enum Decision {
  /** Automatically permit the tool call to execute. */
  APPROVE = "APPROVE",
  /** Automatically reject the tool call and return the denial reason to the model. */
  DENY = "DENY",
  /** Defer to an interactive {@link AskUserHandler} to approve or deny the call. */
  ASK_USER = "ASK_USER",
}

/**
 * Initialization options for constructing a {@link Policy} rule.
 */
export interface PolicyInit {
  /**
   * Tool target selector: a built-in or custom tool name, `"<server>/<tool>"`,
   * `"<server>/*"`, or {@link WILDCARD} (`"*"`).
   */
  tool: string;
  /** Decision applied when this rule matches. */
  decision: Decision;
  /** Optional predicate further constraining when the rule matches. */
  when?: Predicate | null;
  /** Confirmation callback required when {@link decision} is {@link Decision.ASK_USER}. */
  askUser?: AskUserHandler | null;
  /** Optional human-readable identifier reported in denial messages and wire rules. */
  name?: string;
  /** Optional explanation returned to the model or shown to the user on match. */
  reason?: string;
}

/**
 * Immutable declarative rule controlling whether a matching tool call is approved,
 * denied, or escalated to a user confirmation handler.
 */
export class Policy {
  /** Normalized tool target selector (built-in aliases resolved via `normalizeBuiltinToolName`). */
  readonly tool: string;
  /** Decision enforced when this rule matches. */
  readonly decision: Decision;
  /** Optional predicate evaluated against tool arguments before applying this rule. */
  readonly when: Predicate | null;
  /** Interactive confirmation handler for {@link Decision.ASK_USER} rules. */
  readonly askUser: AskUserHandler | null;
  /** Human-readable name for diagnostics and serialization. */
  readonly name: string;
  /** Reason surfaced on denial or passed to the {@link askUser} handler. */
  readonly reason: string;

  /**
   * Creates a new {@link Policy} rule, normalizing deprecated built-in tool aliases.
   *
   * @param init - Rule configuration.
   */
  constructor(init: PolicyInit) {
    this.tool = normalizeBuiltinToolName(init.tool);
    this.decision = init.decision;
    this.when = init.when ?? null;
    this.askUser = init.askUser ?? null;
    this.name = init.name ?? "";
    this.reason = init.reason ?? "";
  }

  /** Whether this policy represents an LLM-assisted {@link AutoPolicy}. Always `false` on base `Policy`. */
  get auto(): boolean {
    return false;
  }
}

/**
 * Initialization options for constructing an {@link AutoPolicy}.
 */
export interface AutoPolicyInit {
  /** Optional fallback confirmation handler invoked when the auto-classifier escalates. */
  askUser?: AskUserHandler | null;
  /** Optional rule name (defaults to `"auto"`). */
  name?: string;
  /** Optional model identifier used by the harness auto-approval classifier. */
  model?: string | null;
}

/**
 * Model-assisted wildcard policy that delegates safety classification to the harness's
 * automated reviewer, falling back to `ASK_USER` (if `askUser` is supplied) or `DENY`.
 *
 * At most one {@link AutoPolicy} may be configured per agent session.
 */
export class AutoPolicy extends Policy {
  /** Optional model name override for the automated policy evaluator, or `null` for harness default. */
  readonly model: string | null;

  /**
   * Creates an {@link AutoPolicy} targeting {@link WILDCARD}.
   *
   * @param init - Optional auto-policy configuration.
   */
  constructor(init: AutoPolicyInit = {}) {
    super({
      tool: WILDCARD,
      decision: init.askUser ? Decision.ASK_USER : Decision.DENY,
      when: null,
      askUser: init.askUser ?? null,
      name: init.name ?? "auto",
      reason: "",
    });
    this.model = init.model ?? null;
  }

  /** Always `true` for {@link AutoPolicy} instances. */
  override get auto(): boolean {
    return true;
  }
}

/**
 * Recursive type allowing single {@link Policy} rules and arbitrarily nested arrays of
 * policies (such as presets returned by {@link safeDefaults} or {@link allow} on MCP servers)
 * to be composed freely.
 */
export type PolicyOrList = Policy | readonly PolicyOrList[];

// =============================================================================
// Policy Builders & Presets
// =============================================================================

/**
 * Expands an MCP server configuration and optional tool allow-list into one or more
 * `<server>/<tool>` or `<server>/*` {@link Policy} rules.
 */
function mcpPolicies(
  decision: Decision,
  mcpConfig: BaseMcpServerConfig,
  mcpTools?: readonly string[] | null,
  options?: {
    when?: Predicate | null;
    name?: string;
    handler?: AskUserHandler | null;
    reason?: string;
  },
): Policy[] {
  const server = mcpConfig.name;
  if (typeof (mcpTools as unknown) === "string") {
    throw new Error(
      `mcpTools must be an array of strings (e.g., ['${String(mcpTools)}']), not a single string.`,
    );
  }
  if (!mcpTools) {
    const policyName = options?.name || `${decision.toLowerCase()}_${server}_all`;
    return [
      new Policy({
        tool: `${server}/*`,
        decision,
        when: options?.when,
        name: policyName,
        askUser: options?.handler,
        reason: options?.reason,
      }),
    ];
  }
  return mcpTools.map((t) => {
    const policyName = options?.name
      ? `${options.name}_${t}`
      : `${decision.toLowerCase()}_${server}_${t}`;
    return new Policy({
      tool: `${server}/${t}`,
      decision,
      when: options?.when,
      name: policyName,
      askUser: options?.handler,
      reason: options?.reason,
    });
  });
}

/**
 * Creates a {@link Decision.APPROVE} policy for a named tool or wildcard pattern.
 *
 * @param tool - Built-in/custom tool name, `"<server>/<tool>"`, `"<server>/*"`, or `"*"`.
 * @param options - Optional predicate (`when`) and diagnostic `name`.
 * @returns A single {@link Policy} rule.
 * @throws {Error} If an array of `mcpTools` is mistakenly passed for a string tool target.
 *
 * @example
 * ```ts
 * const p = policy.allow("run_command", {
 *   when: (args) => String(args.CommandLine).startsWith("git status"),
 *   name: "allow_git_status",
 * });
 * ```
 */
export function allow(
  tool: string,
  options?: { when?: Predicate | null; name?: string },
): Policy;
/**
 * Creates {@link Decision.APPROVE} policies for all tools or specific tools on an MCP server.
 *
 * @param tool - Registered {@link BaseMcpServerConfig} describing the MCP server.
 * @param mcpTools - Specific tool names on the server, or `null`/`undefined` for `<server>/*`.
 * @param options - Optional predicate (`when`) and diagnostic `name` prefix.
 * @returns One or more {@link Policy} rules targeting the MCP server.
 * @throws {Error} If `mcpTools` is passed as a single string instead of an array of strings.
 *
 * @example
 * ```ts
 * const mcpRules = policy.allow(githubServer, ["list_issues", "get_pull_request"]);
 * ```
 */
export function allow(
  tool: BaseMcpServerConfig,
  mcpTools?: readonly string[] | null,
  options?: { when?: Predicate | null; name?: string },
): Policy[];
export function allow(
  tool: string | BaseMcpServerConfig,
  mcpToolsOrOptions?: readonly string[] | null | { when?: Predicate | null; name?: string },
  options?: { when?: Predicate | null; name?: string },
): Policy | Policy[] {
  if (typeof tool === "string") {
    if (Array.isArray(mcpToolsOrOptions)) {
      throw new Error("mcpTools cannot be specified when tool is a string.");
    }
    const opts = (mcpToolsOrOptions as { when?: Predicate | null; name?: string } | undefined) ?? options;
    return new Policy({
      tool,
      decision: Decision.APPROVE,
      when: opts?.when,
      name: opts?.name,
    });
  }
  const mcpTools = Array.isArray(mcpToolsOrOptions) ? mcpToolsOrOptions : null;
  const opts =
    mcpToolsOrOptions && !Array.isArray(mcpToolsOrOptions)
      ? (mcpToolsOrOptions as { when?: Predicate | null; name?: string })
      : options;
  return mcpPolicies(Decision.APPROVE, tool, mcpTools, opts);
}

/**
 * Creates a {@link Decision.DENY} policy for a named tool or wildcard pattern.
 *
 * @param tool - Built-in/custom tool name, `"<server>/<tool>"`, `"<server>/*"`, or `"*"`.
 * @param options - Optional predicate (`when`), diagnostic `name`, and denial `reason`.
 * @returns A single {@link Policy} rule.
 * @throws {Error} If an array of `mcpTools` is mistakenly passed for a string tool target.
 *
 * @example
 * ```ts
 * const p = policy.deny("run_command", {
 *   when: (args) => String(args.CommandLine).includes("sudo"),
 *   reason: "Elevated shell commands are forbidden.",
 * });
 * ```
 */
export function deny(
  tool: string,
  options?: { when?: Predicate | null; name?: string; reason?: string },
): Policy;
/**
 * Creates {@link Decision.DENY} policies for all tools or specific tools on an MCP server.
 *
 * @param tool - Registered {@link BaseMcpServerConfig} describing the MCP server.
 * @param mcpTools - Specific tool names on the server, or `null`/`undefined` for `<server>/*`.
 * @param options - Optional predicate (`when`), diagnostic `name` prefix, and denial `reason`.
 * @returns One or more {@link Policy} rules targeting the MCP server.
 * @throws {Error} If `mcpTools` is passed as a single string instead of an array of strings.
 */
export function deny(
  tool: BaseMcpServerConfig,
  mcpTools?: readonly string[] | null,
  options?: { when?: Predicate | null; name?: string; reason?: string },
): Policy[];
export function deny(
  tool: string | BaseMcpServerConfig,
  mcpToolsOrOptions?:
    | readonly string[]
    | null
    | { when?: Predicate | null; name?: string; reason?: string },
  options?: { when?: Predicate | null; name?: string; reason?: string },
): Policy | Policy[] {
  if (typeof tool === "string") {
    if (Array.isArray(mcpToolsOrOptions)) {
      throw new Error("mcpTools cannot be specified when tool is a string.");
    }
    const opts =
      (mcpToolsOrOptions as { when?: Predicate | null; name?: string; reason?: string } | undefined) ??
      options;
    return new Policy({
      tool,
      decision: Decision.DENY,
      when: opts?.when,
      name: opts?.name,
      reason: opts?.reason,
    });
  }
  const mcpTools = Array.isArray(mcpToolsOrOptions) ? mcpToolsOrOptions : null;
  const opts =
    mcpToolsOrOptions && !Array.isArray(mcpToolsOrOptions)
      ? (mcpToolsOrOptions as { when?: Predicate | null; name?: string; reason?: string })
      : options;
  return mcpPolicies(Decision.DENY, tool, mcpTools, opts);
}

/**
 * Creates a {@link Decision.ASK_USER} policy that prompts an interactive handler before
 * allowing a named tool or wildcard pattern.
 *
 * @param tool - Built-in/custom tool name, `"<server>/<tool>"`, `"<server>/*"`, or `"*"`.
 * @param options - Optional confirmation `handler`, predicate (`when`), `name`, and `reason`.
 * @returns A single {@link Policy} rule.
 * @throws {Error} If an array of `mcpTools` is mistakenly passed for a string tool target.
 *
 * @example
 * ```ts
 * const p = policy.askUser("edit_file", {
 *   handler: async (call) => confirm(`Allow editing ${call.canonicalPath}?`),
 *   reason: "File modification requires explicit approval.",
 * });
 * ```
 */
export function askUser(
  tool: string,
  options?: {
    handler?: AskUserHandler | null;
    when?: Predicate | null;
    name?: string;
    reason?: string;
  },
): Policy;
/**
 * Creates {@link Decision.ASK_USER} policies for all tools or specific tools on an MCP server.
 *
 * @param tool - Registered {@link BaseMcpServerConfig} describing the MCP server.
 * @param mcpTools - Specific tool names on the server, or `null`/`undefined` for `<server>/*`.
 * @param options - Optional confirmation `handler`, predicate (`when`), `name` prefix, and `reason`.
 * @returns One or more {@link Policy} rules targeting the MCP server.
 * @throws {Error} If `mcpTools` is passed as a single string instead of an array of strings.
 */
export function askUser(
  tool: BaseMcpServerConfig,
  mcpTools?: readonly string[] | null,
  options?: {
    handler?: AskUserHandler | null;
    when?: Predicate | null;
    name?: string;
    reason?: string;
  },
): Policy[];
export function askUser(
  tool: string | BaseMcpServerConfig,
  mcpToolsOrOptions?:
    | readonly string[]
    | null
    | {
        handler?: AskUserHandler | null;
        when?: Predicate | null;
        name?: string;
        reason?: string;
      },
  options?: {
    handler?: AskUserHandler | null;
    when?: Predicate | null;
    name?: string;
    reason?: string;
  },
): Policy | Policy[] {
  if (typeof tool === "string") {
    if (Array.isArray(mcpToolsOrOptions)) {
      throw new Error("mcpTools cannot be specified when tool is a string.");
    }
    const opts =
      (mcpToolsOrOptions as {
        handler?: AskUserHandler | null;
        when?: Predicate | null;
        name?: string;
        reason?: string;
      } | undefined) ?? options;
    return new Policy({
      tool,
      decision: Decision.ASK_USER,
      when: opts?.when,
      askUser: opts?.handler,
      name: opts?.name,
      reason: opts?.reason,
    });
  }
  const mcpTools = Array.isArray(mcpToolsOrOptions) ? mcpToolsOrOptions : null;
  const opts =
    mcpToolsOrOptions && !Array.isArray(mcpToolsOrOptions)
      ? (mcpToolsOrOptions as {
          handler?: AskUserHandler | null;
          when?: Predicate | null;
          name?: string;
          reason?: string;
        })
      : options;
  return mcpPolicies(Decision.ASK_USER, tool, mcpTools, opts);
}

/**
 * Creates a global wildcard rule (`"*"`) approving every tool call not matched by a
 * higher-precedence deny or ask-user policy.
 *
 * Note: When combined with no {@link workspaceOnly} rule, {@link toPolicyConfigProto}
 * also disables harness workspace containment.
 *
 * @returns A wildcard {@link Policy} with {@link Decision.APPROVE}.
 *
 * @example
 * ```ts
 * const config = new LocalAgentConfig({ policies: [policy.allowAll()] });
 * ```
 */
export function allowAll(): Policy {
  return allow(WILDCARD, { name: "allow_all" });
}

/**
 * Creates a global wildcard rule (`"*"`) denying every tool call not matched by a
 * higher-precedence specific allow or ask-user policy.
 *
 * @returns A wildcard {@link Policy} with {@link Decision.DENY}.
 *
 * @example
 * ```ts
 * const policies = [policy.denyAll(), policy.allow("view_file")];
 * ```
 */
export function denyAll(): Policy {
  return deny(WILDCARD, { name: "deny_all" });
}

/**
 * Preset policy list that automatically approves all read-only (and deprecated read-only)
 * built-in tools while prompting the user via `handler` for everything else.
 *
 * @param handler - Interactive {@link AskUserHandler} invoked for non-read-only tools.
 * @returns Array of {@link Policy} rules.
 *
 * @example
 * ```ts
 * const policies = policy.safeDefaults(async (call) => {
 *   console.log("Approve tool?", call.name, call.args);
 *   return true;
 * });
 * ```
 */
export function safeDefaults(handler: AskUserHandler): Policy[] {
  const readOnly = [...BuiltinToolSets.readOnly(), ...BuiltinToolSets.deprecated()];
  return [...readOnly.map((t) => allow(t)), askUser(WILDCARD, { handler })];
}

/**
 * Preset policy list that allows all tools except `run_command`, which either prompts
 * `handler` (when provided) or is unconditionally denied (when omitted).
 *
 * @param handler - Optional {@link AskUserHandler} for approving shell commands.
 * @returns Array of two {@link Policy} rules (`run_command` gate + wildcard allow).
 *
 * @example
 * ```ts
 * const policies = policy.confirmRunCommand((call) => !String(call.args.CommandLine).includes("rm"));
 * ```
 */
export function confirmRunCommand(handler?: AskUserHandler | null): Policy[] {
  if (handler) {
    return [
      askUser(BuiltinTools.RUN_COMMAND, { handler, name: "confirm_run_command" }),
      allow(WILDCARD, { name: "confirm_run_command" }),
    ];
  }
  return [
    deny(BuiltinTools.RUN_COMMAND, { name: "confirm_run_command" }),
    allow(WILDCARD, { name: "confirm_run_command" }),
  ];
}

/**
 * Preset policy list instructing the harness to keep workspace containment enabled
 * for built-in file tools (`view_file`, `create_file`, `edit_file`).
 *
 * These sentinel rules carry {@link WORKSPACE_ONLY_POLICY_NAME} so client-side
 * {@link enforce} ignores them while {@link toPolicyConfigProto} preserves harness-level
 * workspace containment even alongside {@link allowAll}.
 *
 * @param _workspaces - Reserved for API parity with the Python SDK; containment uses the agent's configured workspaces.
 * @returns Array of sentinel {@link Policy} rules for built-in file tools.
 *
 * @example
 * ```ts
 * const policies = [policy.allowAll(), policy.workspaceOnly()];
 * ```
 */
export function workspaceOnly(_workspaces?: readonly string[]): Policy[] {
  return BuiltinToolSets.fileTools().map((tool) =>
    deny(tool, { name: WORKSPACE_ONLY_POLICY_NAME }),
  );
}

/**
 * Creates an {@link AutoPolicy} enabling model-assisted safety approval in the harness.
 *
 * @param options - Optional rule `name`, fallback `handler` for uncertain calls, and classifier `model`.
 * @returns An {@link AutoPolicy} instance.
 *
 * @example
 * ```ts
 * const policies = [
 *   policy.auto({
 *     handler: async (call) => askTerminalConfirmation(call),
 *   }),
 * ];
 * ```
 */
export function auto(options?: {
  name?: string;
  handler?: AskUserHandler | null;
  model?: string | null;
}): AutoPolicy {
  return new AutoPolicy({
    name: options?.name ?? "auto",
    askUser: options?.handler ?? null,
    model: options?.model ?? null,
  });
}

// =============================================================================
// Flattening, Evaluation & Enforcement
// =============================================================================

/**
 * Recursively flattens a mix of individual {@link Policy} objects and nested arrays
 * into a single ordered array of {@link Policy} instances.
 *
 * @param policies - Policies and/or nested policy arrays to flatten.
 * @returns Flat array of {@link Policy} rules in traversal order.
 * @throws {Error} If any element is neither a {@link Policy} instance nor an array.
 */
export function flattenPolicies(policies: readonly PolicyOrList[]): Policy[] {
  const flat: Policy[] = [];
  const walk = (item: PolicyOrList) => {
    if (item instanceof Policy) {
      flat.push(item);
    } else if (Array.isArray(item)) {
      for (const sub of item) {
        walk(sub);
      }
    } else {
      throw new Error(`Expected Policy or array of Policies, got ${typeof item}`);
    }
  };
  for (const p of policies) {
    walk(p);
  }
  return flat;
}

/**
 * Evaluates a policy's optional {@link Policy.when} predicate against a tool call.
 *
 * @param policy - The {@link Policy} whose predicate should be checked.
 * @param toolCall - The incoming {@link ToolCall}.
 * @returns `true` when the policy has no predicate or the predicate returns a truthy value.
 */
export async function evaluatePolicyPredicate(
  policy: Policy,
  toolCall: ToolCall,
): Promise<boolean> {
  if (!policy.when) {
    return true;
  }
  const result = await policy.when(toolCall.args, toolCall);
  return Boolean(result);
}

/**
 * Invokes a policy's {@link Policy.askUser} confirmation callback for a tool call.
 *
 * @param policy - The {@link Decision.ASK_USER} policy to execute.
 * @param toolCall - The {@link ToolCall} requiring user confirmation.
 * @param reason - Optional reason string forwarded to the handler.
 * @returns `true` if the user approved the call, `false` otherwise.
 * @throws {Error} If the policy has no `askUser` handler attached.
 */
export async function executeAskUserHandler(
  policy: Policy,
  toolCall: ToolCall,
  reason = "",
): Promise<boolean> {
  if (!policy.askUser) {
    throw new Error(`Policy '${policy.name || policy.tool}' has no askUser handler.`);
  }
  const result = await policy.askUser(toolCall, reason);
  return Boolean(result);
}

/** Checks whether a normalized policy target selector matches a concrete `ToolCall`. */
function matchesTarget(policyTool: string, toolCall: ToolCall): boolean {
  if (policyTool === WILDCARD) {
    return true;
  }
  if (toolCall.serverName) {
    if (policyTool.endsWith("/*")) {
      return policyTool.slice(0, -2) === toolCall.serverName;
    }
    return policyTool === `${toolCall.serverName}/${toolCall.name}`;
  }
  return policyTool === toolCall.name;
}

/**
 * Computes a `[scopeRank, decisionRank]` precedence tuple for sorting policies:
 * specific (0) < server wildcard (1) < global wildcard (2), then DENY (0) < ASK_USER (1) < APPROVE (2).
 */
function policySortKey(p: Policy): [number, number] {
  const scope = p.tool === WILDCARD ? 2 : p.tool.endsWith("/*") ? 1 : 0;
  const order =
    p.decision === Decision.DENY
      ? 0
      : p.decision === Decision.ASK_USER
        ? 1
        : p.decision === Decision.APPROVE
          ? 2
          : 3;
  return [scope, order];
}

/**
 * Client-side `PreToolCallDecideHook` that evaluates sorted declarative policies
 * (skipping harness-only `workspace_only` and `auto` policies).
 */
class PolicyDecideHook extends PreToolCallDecideHook {
  private readonly policies: Policy[];

  constructor(policies: readonly Policy[]) {
    super();
    this.policies = [...policies];
  }

  async run(_context: HookContext, data: ToolCall): Promise<HookResult> {
    for (const p of this.policies) {
      if (p.name === WORKSPACE_ONLY_POLICY_NAME || p.auto) {
        continue;
      }
      if (!matchesTarget(p.tool, data)) {
        continue;
      }
      try {
        if (!(await evaluatePolicyPredicate(p, data))) {
          continue;
        }
        const label = p.name || p.tool;
        if (p.decision === Decision.DENY) {
          return new HookResult({
            allow: false,
            message: p.reason || `Denied by policy '${label}'.`,
          });
        }
        if (p.decision === Decision.APPROVE) {
          return new HookResult({ allow: true });
        }
        if (p.decision === Decision.ASK_USER && p.askUser) {
          const approved = await executeAskUserHandler(p, data, p.reason);
          if (approved) {
            return new HookResult({ allow: true });
          }
          return new HookResult({
            allow: false,
            message: p.reason || `User denied tool '${data.name}' (policy '${label}').`,
          });
        }
      } catch (err) {
        return new HookResult({
          allow: false,
          message: `Policy evaluation failed for policy '${p.name || p.tool}': ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
    return new HookResult({ allow: true });
  }
}

/**
 * Compiles one or more declarative {@link Policy} rules into a {@link PreToolCallDecideHook}
 * sorted by specificity and decision precedence.
 *
 * Precedence order (highest to lowest):
 * 1. Specific tool (`tool` or `server/tool`): DENY > ASK_USER > APPROVE
 * 2. Server wildcard (`server/*`): DENY > ASK_USER > APPROVE
 * 3. Global wildcard (`*`): DENY > ASK_USER > APPROVE
 *
 * @param policies - Declarative policies or nested policy presets to enforce.
 * @param options - Optional enforcement context; `mcpServers` is required whenever any rule targets an MCP tool (`server/tool` or `server/*`).
 * @returns A {@link PreToolCallDecideHook} ready to attach to a {@link HookRunner} or `AgentConfig.hooks`.
 * @throws {Error} If MCP-scoped policies are supplied without `options.mcpServers`, or if an `ASK_USER` policy lacks an `askUser` handler.
 *
 * @example
 * ```ts
 * const hook = policy.enforce([
 *   policy.denyAll(),
 *   policy.allow("view_file"),
 *   policy.askUser("edit_file", { handler: async () => true }),
 * ]);
 * ```
 */
export function enforce(
  policies: readonly PolicyOrList[],
  options?: { mcpServers?: readonly BaseMcpServerConfig[] | null },
): PreToolCallDecideHook {
  const flatPolicies = flattenPolicies(policies).sort((a, b) => {
    const [as, ad] = policySortKey(a);
    const [bs, bd] = policySortKey(b);
    return as !== bs ? as - bs : ad - bd;
  });

  const hasMcpPolicy = flatPolicies.some((p) => p.tool.includes("/") && p.tool !== WILDCARD);
  if (hasMcpPolicy && options?.mcpServers === undefined) {
    throw new Error(
      "MCP policies (containing '/') were detected, but 'mcpServers' was not provided to enforce(). You must pass the registered MCP servers to enable secure policy matching and prevent silent bypasses.",
    );
  }

  for (const p of flatPolicies) {
    if (p.decision === Decision.ASK_USER && !p.askUser) {
      throw new Error(
        `ASK_USER policy '${p.name || p.tool}' is missing an askUser handler. Provide one via policy.askUser(tool, { handler }).`,
      );
    }
  }

  return new PolicyDecideHook(flatPolicies);
}

// =============================================================================
// ProtoJSON Serialization for localharness.PolicyConfig
// =============================================================================

/**
 * ProtoJSON wire representation of a single rule inside `localharness.PolicyConfig`.
 */
export interface WirePolicyRule {
  /** Unqualified tool name or `"*"`. */
  tool: string;
  /** Optional MCP server name when targeting an MCP tool or server wildcard. */
  serverName?: string;
  /** Diagnostic rule name. */
  name?: string;
  /** Wire enum string for the rule decision. */
  decision: "POLICY_DECISION_ALLOW" | "POLICY_DECISION_DENY" | "POLICY_DECISION_ASK_USER";
  /** Optional explanation surfaced when the rule denies a tool call. */
  denyReason?: string;
  /** `true` when the harness must call back into the SDK to evaluate a predicate or `askUser` handler. */
  isDynamic?: boolean;
  /** Lookup key in `dynamicPolicyMap` for dynamic callback rules. */
  ruleId?: string;
}

/**
 * ProtoJSON wire representation of `localharness.AutoPolicyConfig`.
 */
export interface WireAutoPolicyConfig {
  /** Whether automated model-based policy classification is enabled. */
  enabled: boolean;
  /** Optional classifier model identifier. */
  model?: string;
}

/**
 * ProtoJSON wire representation of `localharness.PolicyConfig`.
 */
export interface WirePolicyConfig {
  /** Serialized static and dynamic policy rules. */
  rules?: WirePolicyRule[];
  /** Harness workspace containment mode derived from {@link allowAll} / {@link workspaceOnly}. */
  workspaceContainment?:
    | "WORKSPACE_CONTAINMENT_UNSPECIFIED"
    | "WORKSPACE_CONTAINMENT_ENABLED"
    | "WORKSPACE_CONTAINMENT_DISABLED";
  /** Optional model-assisted auto-policy configuration. */
  autoConfig?: WireAutoPolicyConfig;
}

/** Maps SDK {@link Decision} enum values to their `localharness` ProtoJSON wire strings. */
const DECISION_TO_WIRE: Record<
  Decision,
  "POLICY_DECISION_ALLOW" | "POLICY_DECISION_DENY" | "POLICY_DECISION_ASK_USER"
> = {
  [Decision.APPROVE]: "POLICY_DECISION_ALLOW",
  [Decision.DENY]: "POLICY_DECISION_DENY",
  [Decision.ASK_USER]: "POLICY_DECISION_ASK_USER",
};

/** Splits a policy selector into `[toolName, serverName]` for wire serialization. */
function parseToolTarget(tool: string): [string, string] {
  if (tool === WILDCARD) {
    return ["*", ""];
  }
  const slash = tool.indexOf("/");
  if (slash !== -1) {
    return [tool.slice(slash + 1), tool.slice(0, slash)];
  }
  return [tool, ""];
}

/**
 * Serializes declarative SDK policies into a `localharness.PolicyConfig` ProtoJSON payload
 * plus a lookup map of dynamic rules requiring client-side callbacks (`when` predicates,
 * `ASK_USER` handlers, or an `AutoPolicy` fallback).
 *
 * Sets `workspaceContainment` to `"WORKSPACE_CONTAINMENT_DISABLED"` when an unconditional
 * {@link allowAll} rule is present without {@link workspaceOnly}.
 *
 * @param policies - Declarative policies or nested policy presets to serialize.
 * @returns An object containing the serialized `policyConfig` and `dynamicPolicyMap` keyed by `ruleId` (or `"auto"`).
 * @throws {Error} If more than one {@link AutoPolicy} is supplied or if any element is not a valid {@link Policy}.
 */
export function toPolicyConfigProto(policies: readonly PolicyOrList[]): {
  policyConfig: WirePolicyConfig;
  dynamicPolicyMap: Map<string, Policy>;
} {
  const flat = flattenPolicies(policies);
  const dynamicPolicyMap = new Map<string, Policy>();
  const rules: WirePolicyRule[] = [];
  let autoPolicy: AutoPolicy | null = null;
  let hasWorkspaceOnly = false;
  let hasAllowAll = false;

  for (let i = 0; i < flat.length; i++) {
    const p = flat[i]!;
    if (p instanceof AutoPolicy) {
      if (autoPolicy !== null) {
        throw new Error(
          "Multiple AutoPolicy rules found; at most one policy.auto() rule may be specified.",
        );
      }
      autoPolicy = p;
      continue;
    }

    const [toolName, serverName] = parseToolTarget(p.tool);
    const isWorkspaceOnly = p.name === WORKSPACE_ONLY_POLICY_NAME;
    if (isWorkspaceOnly) hasWorkspaceOnly = true;
    if (
      p.name === "allow_all" &&
      p.tool === WILDCARD &&
      p.decision === Decision.APPROVE &&
      p.when === null
    ) {
      hasAllowAll = true;
    }

    const isDynamic = (p.when !== null || p.decision === Decision.ASK_USER) && !isWorkspaceOnly;
    let ruleId = "";
    if (isDynamic) {
      ruleId = `rule_${i}`;
      dynamicPolicyMap.set(ruleId, p);
    }

    const rule: WirePolicyRule = {
      tool: toolName,
      decision: DECISION_TO_WIRE[p.decision],
      name: p.name || p.tool,
    };
    if (serverName) rule.serverName = serverName;
    if (isDynamic) {
      rule.isDynamic = true;
      rule.ruleId = ruleId;
    }
    if (p.reason) rule.denyReason = p.reason;
    rules.push(rule);
  }

  const policyConfig: WirePolicyConfig = {};
  if (rules.length > 0) {
    policyConfig.rules = rules;
  }
  if (autoPolicy !== null) {
    policyConfig.autoConfig = {
      enabled: true,
      ...(autoPolicy.model ? { model: autoPolicy.model } : {}),
    };
    dynamicPolicyMap.set("auto", autoPolicy);
  }
  if (hasAllowAll && !hasWorkspaceOnly) {
    policyConfig.workspaceContainment = "WORKSPACE_CONTAINMENT_DISABLED";
  }

  return { policyConfig, dynamicPolicyMap };
}
