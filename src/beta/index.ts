/**
 * Beta feature namespace, experimental symbol marker helpers, and workflow exports.
 *
 * Port of `google.antigravity.beta` (v0.1.24).
 *
 * @module beta
 */

import { WorkflowProgress, WorkflowResult } from "../types.js";
import * as workflows from "./workflows.js";

/** Global symbol key used to tag beta classes, functions, and namespaces at runtime. */
const BETA_SYMBOL = Symbol.for("google.antigravity.beta");

/**
 * Checks whether an object or function has been tagged as a beta SDK API via {@link markBeta}.
 *
 * @param obj - Arbitrary value to inspect.
 * @returns `true` if `obj` carries the non-enumerable beta marker symbol.
 */
export function isBeta(obj: unknown): boolean {
  return Boolean(obj && (typeof obj === "object" || typeof obj === "function") && (obj as any)[BETA_SYMBOL]);
}

/**
 * Marks a target object, class, or function as a beta API using a non-enumerable symbol property.
 *
 * Silently ignores frozen or non-extensible objects that reject `Object.defineProperty`.
 *
 * @typeParam T - Object or constructor type being marked.
 * @param obj - Target object to tag.
 * @returns The same `obj` reference for convenient chaining.
 */
export function markBeta<T extends object>(obj: T): T {
  try {
    Object.defineProperty(obj, BETA_SYMBOL, {
      value: true,
      enumerable: false,
      configurable: true,
    });
  } catch {
    // ignore frozen targets
  }
  return obj;
}

markBeta(WorkflowResult);
markBeta(WorkflowProgress);

/**
 * Container grouping experimental SDK APIs under a `.beta` namespace object.
 *
 * Copies all properties from `members` directly onto the instance for ergonomic access
 * while retaining the original map under {@link members}.
 *
 * @typeParam TMembers - Record of beta member names to implementations.
 */
export class BetaNamespace<TMembers extends Record<string, unknown> = Record<string, unknown>> {
  /** Original map of beta namespace members passed to the constructor. */
  readonly members: TMembers;

  /**
   * Creates a {@link BetaNamespace} and attaches all `members` as own properties.
   *
   * @param members - Dictionary of beta properties and methods to expose.
   */
  constructor(members: TMembers) {
    this.members = members;
    Object.assign(this, members);
  }
}

// Re-export beta workflow types, the `workflows` namespace, and all workflow authoring utilities.
export { WorkflowProgress, WorkflowResult, workflows };
export * from "./workflows.js";
