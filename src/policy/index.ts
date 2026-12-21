/**
 * Public declarative tool-call policy namespace matching `google.antigravity.policy`.
 *
 * Re-exports the core policy builders ({@link allow}, {@link deny}, {@link askUser},
 * {@link auto}), presets ({@link allowAll}, {@link denyAll}, {@link safeDefaults},
 * {@link confirmRunCommand}, {@link workspaceOnly}), enforcement hook compiler
 * ({@link enforce}), and supporting classes and types from `../hooks/policy.js`.
 *
 * @example
 * ```ts
 * import { policy } from "@lukehutch/agy-ts-api";
 *
 * const policies = [
 *   policy.denyAll(),
 *   policy.allow("view_file"),
 *   policy.confirmRunCommand(async (call) => {
 *     console.log("Run command?", call.args.CommandLine);
 *     return true;
 *   }),
 * ];
 * ```
 *
 * @module policy
 */

export {
  AutoPolicy,
  Decision,
  Policy,
  WORKSPACE_ONLY_POLICY_NAME,
  allow,
  allowAll,
  askUser,
  auto,
  confirmRunCommand,
  deny,
  denyAll,
  enforce,
  flattenPolicies,
  safeDefaults,
  workspaceOnly,
} from "../hooks/policy.js";
export type {
  AskUserHandler,
  AutoPolicyInit,
  PolicyInit,
  PolicyOrList,
  Predicate,
} from "../hooks/policy.js";
