/**
 * Background event triggers, lifecycle runner, and built-in trigger helpers.
 *
 * Re-exports:
 * - Core trigger types and decorators ({@link Trigger}, {@link TriggerContext},
 *   {@link TriggerConnection}, {@link trigger}, {@link FileChange}, {@link FileChangeKind}) from `./triggers.js`.
 * - {@link TriggerRunner} from `./trigger-runner.js`.
 * - Built-in factories ({@link every}, {@link onFileChange}) from `./helpers.js`.
 *
 * @module triggers
 */

export * from "./triggers.js";
export * from "./trigger-runner.js";
export * from "./helpers.js";
