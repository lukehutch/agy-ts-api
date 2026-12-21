/**
 * Converts registered TypeScript tools into function tool schema dictionaries.
 *
 * Port of `google.antigravity.connections.local.interactions_config_converter` (v0.1.24).
 */

import { normalizeSchema } from "../../tools/schema-utils.js";
import {
  RegisteredTool,
  ToolRunner,
  ToolWithSchema,
  getToolDoc,
  getToolName,
} from "../../tools/tool-runner.js";

/**
 * JSON-serializable function tool declaration sent to model interaction endpoints.
 */
export interface FunctionToolDict {
  /** Discriminator identifying this entry as a callable function tool. */
  type: "function";
  /** Unique tool name exposed to the model. */
  name: string;
  /** Optional natural-language description explaining when and how to call the tool. */
  description?: string;
  /** Normalized JSON Schema object describing the tool's input parameters. */
  parameters: Record<string, unknown>;
}

/**
 * Converts a registered SDK tool callable into a normalized {@link FunctionToolDict}.
 *
 * When `toolRunner` has registered a tool under the same name, its public callable
 * (which may carry an explicit schema wrapper) is preferred over `fn`. Tools without
 * a {@link ToolWithSchema} wrapper default to an empty object parameter schema.
 *
 * @param fn - Registered tool function or {@link ToolWithSchema} descriptor.
 * @param toolRunner - Optional runner used to look up the canonical public callable for `fn`.
 * @returns Function tool declaration dictionary ready for serialization.
 */
export function callableToFunctionToolDict(
  fn: RegisteredTool,
  toolRunner?: ToolRunner | null,
): FunctionToolDict {
  const toolName = getToolName(fn);
  const target: RegisteredTool =
    toolRunner && toolRunner.hasTool(toolName) ? toolRunner.getPublicCallable(toolName) : fn;

  if (target instanceof ToolWithSchema) {
    const out: FunctionToolDict = {
      type: "function",
      name: target.name,
      parameters: normalizeSchema(target.inputSchema),
    };
    if (target.description) {
      out.description = target.description;
    }
    return out;
  }

  const desc = getToolDoc(target);
  const out: FunctionToolDict = {
    type: "function",
    name: toolName,
    parameters: { type: "object", properties: {} },
  };
  if (desc) {
    out.description = desc;
  }
  return out;
}
