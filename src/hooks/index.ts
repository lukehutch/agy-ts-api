/**
 * Lifecycle hooks, hook execution runner, and declarative tool-call policy namespace.
 *
 * Re-exports:
 * - {@link policy} — Declarative tool-call approval/denial/prompting rules and presets.
 * - All hook base classes, context classes, and callback factories from `./hooks.js`.
 * - {@link HookRunner} and {@link HookRunnerInit} from `./hook-runner.js`.
 *
 * @module hooks
 */

export * as policy from "./policy.js";
export * from "./hooks.js";
export * from "./hook-runner.js";
