/**
 * Authoring utilities, source validation, and compile-time stubs for `run_workflow` scripts.
 *
 * Workflows are Python orchestration scripts executed inside the Antigravity harness via
 * `await agent.beta.runWorkflow(...)`. Use {@link define} or {@link WorkflowDefinition} to
 * validate and package workflow scripts ahead of execution; the primitive functions exported
 * here (`log`, `phase`, `agent`, `callTool`, `parallel`, `pipeline`, `args`) act as
 * typed compile-time stubs documenting the runtime primitives available inside workflow scripts.
 *
 * Port of `google.antigravity.workflows` (v0.1.24).
 *
 * @example
 * ```ts
 * import { beta } from "@lukehutch/agy-ts-api";
 *
 * const reviewWorkflow = beta.workflows.define({
 *   name: "parallel_review",
 *   description: "Review each file concurrently and summarize findings.",
 *   source: `
 * async def review(path):
 *   return await agent(prompt=f"Review {path} for bugs")
 *
 * results = await parallel(args["files"], review)
 * log(results)
 * `,
 * });
 *
 * const result = await agent.beta.runWorkflow({
 *   workflow: reviewWorkflow,
 *   args: { files: ["src/index.ts", "src/agent.ts"] },
 * });
 * ```
 *
 * @module beta/workflows
 */

/**
 * Workspace isolation mode for subagents spawned inside a workflow script:
 * - `"inherit"` — Share the parent agent's workspace directly.
 * - `"branch"` — Create an isolated branched/cloned copy of the workspace.
 * - `"share"` — Create an isolated working copy sharing the parent's repository storage.
 */
export type WorkspaceMode = "inherit" | "branch" | "share";

/**
 * Error raised when a workflow definition fails static validation or runtime orchestration.
 */
export class WorkflowError extends Error {
  /**
   * Creates a {@link WorkflowError}.
   *
   * @param message - Human-readable error description.
   */
  constructor(message: string) {
    super(message);
    this.name = "WorkflowError";
  }
}

/**
 * Error raised when a tool invocation inside a workflow fails.
 */
export class ToolError extends WorkflowError {
  /** Name of the tool that failed. */
  readonly tool: string;
  /** Underlying error message reported by the tool. */
  readonly errorMessage: string;

  /**
   * Creates a {@link ToolError} formatted as `"<tool>: <message>"`.
   *
   * @param tool - Name of the failing tool.
   * @param message - Failure details returned by the tool.
   */
  constructor(tool: string, message: string) {
    super(`${tool}: ${message}`);
    this.name = "ToolError";
    this.tool = tool;
    this.errorMessage = message;
  }
}

/** Builds a consistent error explaining that workflow primitives cannot run directly in Node. */
function outsideRuntimeError(name: string): Error {
  return new Error(
    `workflows.${name}() is a compile-time stub for the 'run_workflow' tool and cannot be called directly in the host process. Pass a validated workflow script to 'await agent.beta.runWorkflow(...)'.`,
  );
}

/**
 * Compile-time stub representing the runtime `args` dictionary injected into a workflow script
 * from `agent.beta.runWorkflow({ args })`. Always empty in the host process.
 */
export const args: Record<string, unknown> = {};

/**
 * Awaitable and callable subagent handle returned by the {@link agent} workflow primitive.
 *
 * Awaiting the handle resolves the initial prompt output; calling the handle sends a
 * follow-up prompt (with optional structured output `schema`) to the same subagent.
 */
export interface WorkflowAgentHandle {
  /**
   * Sends a follow-up prompt to the subagent within the workflow runtime.
   *
   * @param prompt - Follow-up instruction text.
   * @param schema - Optional JSON Schema constraining the structured response.
   * @returns Promise resolving to the subagent's response.
   */
  (prompt: string, schema?: Record<string, unknown>): Promise<unknown>;
  /** Promise `then` method enabling direct `await` of the handle's initial execution. */
  then: Promise<unknown>["then"];
}

/**
 * Compile-time stub for the workflow runtime `log(...)` primitive, which emits output
 * from a workflow script (replacing disallowed `print()` calls).
 *
 * Cannot be executed directly in the host Node process.
 *
 * @param values - One or more values to emit to the workflow output stream.
 * @throws {TypeError} If called with zero arguments.
 * @throws {Error} Always throws when called outside the `run_workflow` runtime.
 */
export function log(...values: unknown[]): void {
  if (values.length === 0) {
    throw new TypeError("log: requires at least 1 argument");
  }
  throw outsideRuntimeError("log");
}

/**
 * Compile-time stub for the workflow runtime `phase(name)` primitive, which marks
 * a named execution stage for progress reporting.
 *
 * Cannot be executed directly in the host Node process.
 *
 * @param _name - Descriptive name of the workflow phase.
 * @returns Never returns in the host process.
 * @throws {Error} Always throws when called outside the `run_workflow` runtime.
 */
export function phase(_name: string): string {
  throw outsideRuntimeError("phase");
}

/**
 * Compile-time stub for the workflow runtime `agent(options)` primitive, which launches
 * a subagent task inside a workflow script.
 *
 * Cannot be executed directly in the host Node process.
 *
 * @param _options - Optional subagent prompt, output schema, role, type name, and {@link WorkspaceMode}.
 * @returns Never returns in the host process.
 * @throws {Error} Always throws when called outside the `run_workflow` runtime.
 */
export function agent(_options?: {
  prompt?: string;
  schema?: Record<string, unknown>;
  role?: string;
  typeName?: string;
  workspace?: WorkspaceMode;
}): WorkflowAgentHandle {
  throw outsideRuntimeError("agent");
}

/**
 * Compile-time stub for the workflow runtime `call_tool(name, args)` primitive, which
 * invokes a registered tool directly from a workflow script.
 *
 * Cannot be executed directly in the host Node process.
 *
 * @param name - Non-empty name of the tool to invoke.
 * @param _toolArgs - Optional keyword arguments passed to the tool.
 * @returns Never returns in the host process.
 * @throws {Error} If `name` is empty/whitespace, or whenever called outside the `run_workflow` runtime.
 */
export function callTool(name: string, _toolArgs?: Record<string, unknown>): Promise<string> {
  if (!name || !name.trim()) {
    throw new Error("callTool: name must be a non-empty string");
  }
  throw outsideRuntimeError("callTool");
}

/**
 * Compile-time stub for the workflow runtime `parallel(items, fn)` primitive, which
 * fans out an async function across all `items` concurrently and returns ordered results.
 *
 * Cannot be executed directly in the host Node process.
 *
 * @typeParam T - Input item type.
 * @typeParam R - Per-item result type.
 * @param _items - Iterable of inputs to process in parallel.
 * @param _fn - Async callback invoked for each item.
 * @returns Never returns in the host process.
 * @throws {Error} Always throws when called outside the `run_workflow` runtime.
 */
export function parallel<T, R>(
  _items: Iterable<T>,
  _fn: (item: T) => Promise<R>,
): Promise<R[]> {
  throw outsideRuntimeError("parallel");
}

/**
 * Compile-time stub for the workflow runtime `pipeline(items, fn)` primitive, which
 * processes `items` sequentially in staged order.
 *
 * Cannot be executed directly in the host Node process.
 *
 * @typeParam T - Input item type.
 * @typeParam R - Per-item result type.
 * @param _items - Iterable of inputs to process sequentially.
 * @param _fn - Async callback invoked for each item.
 * @returns Never returns in the host process.
 * @throws {Error} Always throws when called outside the `run_workflow` runtime.
 */
export function pipeline<T, R>(
  _items: Iterable<T>,
  _fn: (item: T) => Promise<R>,
): Promise<R[]> {
  throw outsideRuntimeError("pipeline");
}

// Structural line-level patterns for disallowed Python workflow constructs.
const PRINT_CALL_RE = /(?:^|[^.\w])(?:(?:builtins|__builtins__)\.)?print\s*\(/m;
const YIELD_STMT_RE = /(?:^|[;\s])yield(?:\s+from|\s|$|\()/m;
const TOP_LEVEL_RETURN_RE = /^return(?:\s|$)/m;

/**
 * Validates Python workflow script source against `run_workflow` restrictions:
 * - Rejects empty or whitespace-only scripts.
 * - Rejects calls to `print(...)` (use `log(...)` instead).
 * - Rejects `yield` / `yield from` anywhere in the script.
 * - Rejects top-level `return` statements (`return` inside indented `def`/`async def` helpers is allowed).
 *
 * @param source - Raw Python workflow script source text.
 * @throws {WorkflowError} If the source is empty or uses a disallowed construct.
 */
export function validateWorkflowSource(source: string): void {
  const trimmed = source.trim();
  if (!trimmed) {
    throw new WorkflowError("workflow source cannot be empty");
  }

  // Strip comments and string literals superficially for structural line checks
  const lines = source.split(/\r?\n/);
  for (const rawLine of lines) {
    const codePart = rawLine.replace(/#.*$/, "");
    if (!codePart.trim()) continue;

    if (PRINT_CALL_RE.test(codePart)) {
      throw new WorkflowError(
        "print() is not allowed in workflow scripts; use workflows.log(...) to emit output",
      );
    }
    if (YIELD_STMT_RE.test(codePart)) {
      throw new WorkflowError(
        "return/yield statements are not allowed in workflow scripts; use workflows.log(...) to emit output",
      );
    }
    if (TOP_LEVEL_RETURN_RE.test(codePart)) {
      throw new WorkflowError(
        "return/yield statements are not allowed in workflow scripts; use workflows.log(...) to emit output",
      );
    }
  }
}

/**
 * Immutable, validated Python workflow script packaged with a name and description
 * for execution via `agent.beta.runWorkflow({ workflow })`.
 *
 * Prefer constructing instances via {@link define}, which also strips qualified
 * `workflows.<primitive>` prefixes via {@link extractWorkflowSource}.
 *
 * @example
 * ```ts
 * const wf = new WorkflowDefinition({
 *   name: "hello",
 *   description: "Logs a greeting from workflow args.",
 *   source: 'log(f"Hello, {args.get(\'target\', \'world\')}!")',
 * });
 * ```
 */
export class WorkflowDefinition {
  /** Identifier used when naming temporary script files and diagnostics. */
  readonly name: string;
  /** Trimmed human-readable description shown in workflow progress metadata. */
  readonly description: string;
  /** Validated Python workflow script source guaranteed to end with a trailing newline. */
  readonly source: string;

  /**
   * Validates `init.source`, normalizes its trailing newline, and freezes the instance.
   *
   * @param init - Workflow name, optional description, and Python script source.
   * @throws {WorkflowError} If `init.source` fails {@link validateWorkflowSource}.
   */
  constructor(init: { name: string; description?: string; source: string }) {
    validateWorkflowSource(init.source);
    this.name = init.name;
    this.description = init.description?.trim() ?? "";
    this.source = init.source.endsWith("\n") ? init.source : `${init.source}\n`;
    Object.freeze(this);
  }
}

/**
 * Extracts executable Python workflow source from a {@link WorkflowDefinition} or raw string.
 *
 * For raw strings, rewrites qualified `(beta.)workflow(s).<primitive>` references
 * (`phase`, `log`, `agent`, `parallel`, `pipeline`, `call_tool`, `ToolError`, `args`)
 * into bare runtime identifiers, validates the result with {@link validateWorkflowSource},
 * and ensures a trailing newline.
 *
 * @param sourceOrDef - Pre-validated {@link WorkflowDefinition} or raw Python script string.
 * @returns Normalized, validated workflow Python source ending with `"\n"`.
 * @throws {WorkflowError} If a raw source string fails validation.
 */
export function extractWorkflowSource(
  sourceOrDef: string | WorkflowDefinition,
): string {
  if (sourceOrDef instanceof WorkflowDefinition) {
    return sourceOrDef.source;
  }
  const rewritten = sourceOrDef.replace(
    /\b(?:beta\.)?workflows?\.(phase|log|agent|parallel|pipeline|call_tool|ToolError|args)\b/g,
    "$1",
  );
  validateWorkflowSource(rewritten);
  return rewritten.endsWith("\n") ? rewritten : `${rewritten}\n`;
}

/**
 * Defines a normalized, validated Python {@link WorkflowDefinition} for execution via
 * `agent.beta.runWorkflow(...)`.
 *
 * Automatically strips qualified `workflows.<primitive>` / `beta.workflows.<primitive>`
 * prefixes before validating the script.
 *
 * @param options - Workflow metadata (`name`, optional `description`) and Python `source`.
 * @returns A frozen {@link WorkflowDefinition} instance.
 * @throws {WorkflowError} If `options.source` fails validation.
 *
 * @example
 * ```ts
 * const summarize = workflows.define({
 *   name: "summarize_docs",
 *   description: "Summarizes a list of files in parallel.",
 *   source: `
 * workflows.phase("summarize")
 * items = await workflows.parallel(workflows.args["paths"], lambda p: workflows.agent(prompt=f"Summarize {p}"))
 * workflows.log(items)
 * `,
 * });
 * ```
 */
export function define(options: {
  name: string;
  description?: string;
  source: string;
}): WorkflowDefinition {
  const normalizedSource = extractWorkflowSource(options.source);
  return new WorkflowDefinition({
    name: options.name,
    description: options.description,
    source: normalizedSource,
  });
}
