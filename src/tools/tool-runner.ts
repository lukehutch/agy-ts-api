/**
 * In-process custom tool registry and executor with {@link ToolContext} injection
 * and JSON Schema / Zod parameter validation support.
 *
 * Port of `google.antigravity.tools.tool_runner` (v0.1.24).
 *
 * @module tools/tool-runner
 */

import { z } from "zod";
import { ToolCall, ToolResult } from "../types.js";
import { isZodSchema, normalizeSchema, zodToJsonSchema } from "./schema-utils.js";
import { ToolContext } from "./tool-context.js";

/**
 * Executable function signature for a custom in-process tool.
 *
 * When a handler declares 2 or more parameters (or `injectContext: true`), the active
 * {@link ToolContext} is passed automatically as the second argument.
 *
 * @typeParam TArgs - Validated argument object type received by the tool.
 * @typeParam TResult - Return value type serialized back to the model.
 * @param args - Tool arguments supplied by the model (validated via Zod if configured).
 * @param ctx - Optional {@link ToolContext} bound to the current conversation.
 * @returns The tool result, or a `Promise` resolving to it.
 */
export type ToolHandler<TArgs = Record<string, unknown>, TResult = unknown> = (
  args: TArgs,
  ctx?: ToolContext,
) => Promise<TResult> | TResult;

/**
 * Configuration object for constructing a {@link ToolWithSchema}.
 *
 * @typeParam TArgs - Argument object type passed to {@link fn}.
 * @typeParam TResult - Return type produced by {@link fn}.
 */
export interface ToolWithSchemaInit<TArgs = Record<string, unknown>, TResult = unknown> {
  /** Tool name exposed to the model (defaults to `fn.name || "anonymous_tool"`). */
  name?: string;
  /** Human-readable description instructing the model when and how to invoke the tool. */
  description?: string;
  /** Parameter schema as either a raw JSON Schema object or a Zod schema. */
  inputSchema: Record<string, unknown> | z.ZodTypeAny;
  /** Implementation function executed when the model calls the tool. */
  fn: ToolHandler<TArgs, TResult>;
  /**
   * Explicitly control whether {@link ToolContext} is passed as the second argument to {@link fn}.
   * Defaults to `fn.length >= 2`.
   */
  injectContext?: boolean;
}

/**
 * Wraps a custom tool handler with its normalized JSON Schema, optional Zod validator,
 * metadata, and {@link ToolContext} injection configuration.
 *
 * @typeParam TArgs - Validated argument object type.
 * @typeParam TResult - Return type of the underlying handler.
 */
export class ToolWithSchema<TArgs = Record<string, unknown>, TResult = unknown> {
  /** Resolved tool name exposed to the model and used as the registry key. */
  readonly name: string;
  /** Description surfaced in the tool declaration sent to the model. */
  readonly description: string;
  /** Normalized JSON Schema describing accepted tool input arguments. */
  readonly inputSchema: Record<string, unknown>;
  /** Original Zod schema used for runtime input validation, or `null` if raw JSON Schema was provided. */
  readonly zodSchema: z.ZodTypeAny | null;
  /** Underlying tool implementation function. */
  readonly fn: ToolHandler<TArgs, TResult>;
  /** Whether {@link call} forwards the {@link ToolContext} argument to {@link fn}. */
  readonly injectContext: boolean;

  /**
   * Constructs a {@link ToolWithSchema} from an initialization object.
   *
   * @param init - Tool metadata, schema, and handler configuration.
   */
  constructor(init: ToolWithSchemaInit<TArgs, TResult>);
  /**
   * Constructs a {@link ToolWithSchema} from positional arguments.
   *
   * @param fn - Tool handler function.
   * @param inputSchema - Parameter JSON Schema object or Zod schema.
   * @param options - Optional name, description, and `injectContext` override.
   */
  constructor(
    fn: ToolHandler<TArgs, TResult>,
    inputSchema: Record<string, unknown> | z.ZodTypeAny,
    options?: { name?: string; description?: string; injectContext?: boolean },
  );
  constructor(
    fnOrInit: ToolHandler<TArgs, TResult> | ToolWithSchemaInit<TArgs, TResult>,
    inputSchemaArg?: Record<string, unknown> | z.ZodTypeAny,
    options?: { name?: string; description?: string; injectContext?: boolean },
  ) {
    const init: ToolWithSchemaInit<TArgs, TResult> =
      typeof fnOrInit === "function"
        ? {
            fn: fnOrInit,
            inputSchema: inputSchemaArg ?? { type: "object", properties: {} },
            name: options?.name,
            description: options?.description,
            injectContext: options?.injectContext,
          }
        : fnOrInit;

    this.fn = init.fn;
    this.name = init.name || init.fn.name || "anonymous_tool";
    this.description = init.description ?? "";
    if (isZodSchema(init.inputSchema)) {
      this.zodSchema = init.inputSchema;
      this.inputSchema = normalizeSchema(zodToJsonSchema(init.inputSchema));
    } else {
      this.zodSchema = null;
      this.inputSchema = normalizeSchema(init.inputSchema);
    }
    this.injectContext = init.injectContext ?? init.fn.length >= 2;
  }

  /**
   * Validates `args` (when backed by a {@link zodSchema}) and invokes {@link fn},
   * forwarding `ctx` iff {@link injectContext} is `true`.
   *
   * @param args - Raw invocation arguments supplied by the caller or model.
   * @param ctx - Optional {@link ToolContext} for the active conversation.
   * @returns The return value or promise produced by {@link fn}.
   * @throws {z.ZodError} If {@link zodSchema} is present and `args` fails validation.
   */
  call(args: TArgs, ctx?: ToolContext): Promise<TResult> | TResult {
    const validatedArgs = this.zodSchema ? (this.zodSchema.parse(args) as TArgs) : args;
    return this.injectContext ? this.fn(validatedArgs, ctx) : this.fn(validatedArgs);
  }
}

/**
 * Any custom tool accepted by {@link ToolRunner} and `AgentConfig.tools`:
 * either a schema-wrapped {@link ToolWithSchema} (e.g. from {@link defineTool}) or a plain {@link ToolHandler}.
 */
export type RegisteredTool = ToolWithSchema<any, any> | ToolHandler<any, any>;

/**
 * Defines a strongly-typed custom tool backed by a Zod parameter schema.
 *
 * The Zod schema is automatically converted to normalized JSON Schema for the model
 * and used to validate arguments at runtime before calling `execute`.
 *
 * @typeParam TSchema - Zod schema describing the tool's input arguments.
 * @typeParam TResult - Return value type of `execute`.
 * @param options - Tool definition containing `name`, optional `description`, Zod `parameters`, and `execute`.
 * @returns A {@link ToolWithSchema} instance ready to pass to `AgentConfig.tools` or {@link ToolRunner}.
 *
 * @example
 * ```ts
 * import { z } from "zod";
 * import { defineTool } from "@lukehutch/agy-ts-api";
 *
 * const lookupIssue = defineTool({
 *   name: "lookup_issue",
 *   description: "Look up an issue in the tracker by project key and number.",
 *   parameters: z.object({
 *     project: z.string().describe("Project key, e.g. ENG"),
 *     issueNumber: z.number().int().optional(),
 *   }),
 *   execute: async ({ project, issueNumber }, ctx) => {
 *     ctx?.setState("lastProject", project);
 *     return { project, issueNumber, matches: [] };
 *   },
 * });
 * ```
 */
export function defineTool<TSchema extends z.ZodTypeAny, TResult = unknown>(options: {
  name: string;
  description?: string;
  parameters: TSchema;
  execute: (args: z.infer<TSchema>, ctx?: ToolContext) => Promise<TResult> | TResult;
}): ToolWithSchema<z.infer<TSchema>, TResult>;
/**
 * Defines a custom tool using an optional raw JSON Schema object (or no parameters).
 *
 * @typeParam TArgs - Expected argument object type.
 * @typeParam TResult - Return value type of `execute`.
 * @param options - Tool definition containing `name`, optional `description`, optional JSON Schema `parameters`, and `execute`.
 * @returns A {@link ToolWithSchema} instance ready to pass to `AgentConfig.tools` or {@link ToolRunner}.
 *
 * @example
 * ```ts
 * const pingTool = defineTool({
 *   name: "ping",
 *   description: "Returns a healthcheck timestamp.",
 *   execute: () => ({ ok: true, now: Date.now() }),
 * });
 * ```
 */
export function defineTool<TArgs = Record<string, unknown>, TResult = unknown>(options: {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
  execute: (args: TArgs, ctx?: ToolContext) => Promise<TResult> | TResult;
}): ToolWithSchema<TArgs, TResult>;
export function defineTool(options: {
  name: string;
  description?: string;
  parameters?: Record<string, unknown> | z.ZodTypeAny;
  execute: ToolHandler<any, any>;
}): ToolWithSchema<any, any> {
  return new ToolWithSchema({
    name: options.name,
    description: options.description ?? "",
    inputSchema: options.parameters ?? { type: "object", properties: {} },
    fn: options.execute,
    injectContext: options.execute.length >= 2,
  });
}

/**
 * Extracts the resolved name of a {@link RegisteredTool}.
 *
 * @param tool - A {@link ToolWithSchema} or plain {@link ToolHandler}.
 * @returns The configured name, function name, or `"anonymous_tool"`.
 */
export function getToolName(tool: RegisteredTool): string {
  if (tool instanceof ToolWithSchema) {
    return tool.name;
  }
  return tool.name || "anonymous_tool";
}

/**
 * Extracts the documentation description of a {@link RegisteredTool}.
 *
 * @param tool - A {@link ToolWithSchema} or plain {@link ToolHandler}.
 * @returns The tool's description string, or `""` for plain function handlers.
 */
export function getToolDoc(tool: RegisteredTool): string {
  if (tool instanceof ToolWithSchema) {
    return tool.description;
  }
  return "";
}

/**
 * Runtime type guard checking whether `value` is a {@link RegisteredTool}.
 *
 * @param value - Arbitrary candidate value.
 * @returns `true` if `value` is a {@link ToolWithSchema} instance or a function.
 */
export function isRegisteredTool(value: unknown): value is RegisteredTool {
  return value instanceof ToolWithSchema || typeof value === "function";
}

/**
 * In-process registry and concurrent executor for custom SDK tools.
 *
 * Manages tool registration by unique name, injects a shared {@link ToolContext} into
 * handlers that accept one, and converts execution failures into structured {@link ToolResult}
 * error payloads during batch dispatch.
 */
export class ToolRunner {
  private readonly _tools = new Map<string, RegisteredTool>();
  private _context: ToolContext | null = null;

  /**
   * Creates a {@link ToolRunner} and optionally registers an initial list of tools.
   *
   * @param tools - Optional array of {@link RegisteredTool} items to register immediately.
   * @throws {Error} If two tools in `tools` resolve to the same name.
   */
  constructor(tools?: readonly RegisteredTool[]) {
    if (tools) {
      for (const tool of tools) {
        this.register(tool);
      }
    }
  }

  /**
   * Binds the {@link ToolContext} injected into context-accepting tool handlers on subsequent executions.
   *
   * @param ctx - Active conversation {@link ToolContext}.
   */
  setContext(ctx: ToolContext): void {
    this._context = ctx;
  }

  /**
   * Registers a custom tool under `name` (or its derived name via {@link getToolName}).
   *
   * @param tool - Tool wrapper or plain handler function.
   * @param name - Optional explicit registration name overriding the tool's own name.
   * @throws {Error} If a tool with the resolved name is already registered.
   */
  register(tool: RegisteredTool, name?: string): void {
    const toolName = name || getToolName(tool);
    if (this._tools.has(toolName)) {
      throw new Error(`Tool '${toolName}' is already registered.`);
    }
    this._tools.set(toolName, tool);
  }

  /**
   * Removes a registered tool by name.
   *
   * @param name - Name of the tool to remove.
   * @throws {Error} If no tool with `name` is currently registered.
   */
  unregister(name: string): void {
    if (!this._tools.has(name)) {
      throw new Error(`Tool '${name}' is not registered.`);
    }
    this._tools.delete(name);
  }

  /** Array of all currently registered tool names in insertion order. */
  get toolNames(): string[] {
    return [...this._tools.keys()];
  }

  /** Shallow record snapshot mapping registered tool names to their {@link RegisteredTool} entries. */
  get tools(): Record<string, RegisteredTool> {
    return Object.fromEntries(this._tools.entries());
  }

  /**
   * Checks whether a tool with the given name is registered.
   *
   * @param name - Tool name to query.
   * @returns `true` if registered, `false` otherwise.
   */
  hasTool(name: string): boolean {
    return this._tools.has(name);
  }

  /**
   * Retrieves the registered tool object or handler for `toolName`.
   *
   * @param toolName - Name of the registered tool.
   * @returns The registered {@link RegisteredTool}.
   * @throws {Error} If `toolName` is not registered.
   */
  getPublicCallable(toolName: string): RegisteredTool {
    const tool = this._tools.get(toolName);
    if (!tool) {
      throw new Error(`Tool '${toolName}' is not registered.`);
    }
    return tool;
  }

  /**
   * Executes a single registered tool by name with the supplied arguments.
   *
   * Passes the configured {@link ToolContext} when the tool opts into context injection
   * (`ToolWithSchema.injectContext` or `fn.length >= 2`).
   *
   * @param toolName - Name of the registered tool to invoke.
   * @param args - Input arguments object (defaults to `{}`).
   * @returns The tool's resolved return value.
   * @throws {Error} If `toolName` is not registered, Zod validation fails, or the handler throws.
   */
  async execute(toolName: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const tool = this._tools.get(toolName);
    if (!tool) {
      throw new Error(`Tool '${toolName}' is not registered.`);
    }
    if (tool instanceof ToolWithSchema) {
      return await tool.call(args, this._context ?? undefined);
    }
    return await (tool.length >= 2 ? tool(args, this._context ?? undefined) : tool(args));
  }

  /**
   * Executes a batch of {@link ToolCall} requests concurrently and returns aligned {@link ToolResult} entries.
   *
   * Never rejects due to unknown tool names or handler exceptions; instead, errors are captured
   * on the corresponding {@link ToolResult}'s `error` and `exception` properties so other calls
   * in the batch still complete.
   *
   * @param toolCalls - Ordered list of tool calls requested by the model.
   * @returns Array of {@link ToolResult} objects in the same order as `toolCalls`.
   */
  async processToolCalls(toolCalls: readonly ToolCall[]): Promise<ToolResult[]> {
    if (toolCalls.length === 0) {
      return [];
    }
    return await Promise.all(
      toolCalls.map(async (tc) => {
        try {
          if (!this._tools.has(tc.name)) {
            return new ToolResult({
              id: tc.id,
              stepId: tc.stepId,
              serverName: tc.serverName,
              name: tc.name,
              error: `Unknown tool: '${tc.name}'`,
            });
          }
          const result = await this.execute(tc.name, tc.args);
          return new ToolResult({
            id: tc.id,
            stepId: tc.stepId,
            serverName: tc.serverName,
            name: tc.name,
            result,
          });
        } catch (err) {
          const errorObj = err instanceof Error ? err : new Error(String(err));
          return new ToolResult({
            id: tc.id,
            stepId: tc.stepId,
            serverName: tc.serverName,
            name: tc.name,
            error: errorObj.message,
            exception: errorObj,
          });
        }
      }),
    );
  }
}
