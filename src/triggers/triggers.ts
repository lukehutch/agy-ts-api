/**
 * Core trigger interfaces, context wrapper, validator, and file-change models
 * for the Google Antigravity TypeScript SDK.
 *
 * Port of `google.antigravity.triggers.triggers` (v0.1.24).
 *
 * @module triggers/triggers
 */

/**
 * Minimal connection surface required by {@link TriggerContext} to push asynchronous
 * notifications into an active agent conversation.
 */
export interface TriggerConnection {
  /**
   * Delivers a trigger notification message to the running agent session.
   *
   * @param content - Text payload sent as a trigger event to the agent.
   * @returns A promise that resolves once the notification has been dispatched.
   */
  sendTriggerNotification(content: string): Promise<void>;
}

/**
 * Execution context passed to every running {@link Trigger}, providing a notification
 * channel back to the agent and an {@link AbortSignal} for cooperative shutdown.
 */
export class TriggerContext {
  private readonly connection: TriggerConnection;
  /** Signal aborted when the owning {@link TriggerRunner} stops. */
  readonly signal: AbortSignal;

  /**
   * Creates a {@link TriggerContext} bound to a connection and optional abort signal.
   *
   * @param connection - Connection used to emit trigger notifications.
   * @param signal - Optional {@link AbortSignal}; defaults to a fresh non-aborted signal.
   */
  constructor(connection: TriggerConnection, signal?: AbortSignal) {
    this.connection = connection;
    this.signal = signal ?? new AbortController().signal;
  }

  /**
   * Sends a notification message into the active agent conversation.
   *
   * @param content - Notification text describing the external event that fired.
   * @returns A promise that resolves once the connection accepts the notification.
   */
  async send(content: string): Promise<void> {
    await this.connection.sendTriggerNotification(content);
  }
}

/**
 * Callable background task managed by {@link TriggerRunner}.
 *
 * A trigger runs concurrently alongside the agent session until it returns naturally
 * or its {@link TriggerContext.signal} is aborted.
 */
export interface Trigger {
  /**
   * Executes the trigger loop with the provided {@link TriggerContext}.
   *
   * @param ctx - Context for sending notifications and observing cancellation.
   * @returns A promise that resolves when the trigger terminates.
   */
  (ctx: TriggerContext): Promise<void>;
  /** Internal marker flag set to `true` by {@link trigger} and built-in trigger factories. */
  __isTrigger__?: boolean;
  /** Optional diagnostic name reported in error logs by {@link TriggerRunner}. */
  triggerName?: string;
}

/**
 * Validates and tags an async single-argument function as a {@link Trigger}.
 *
 * @typeParam T - Function type accepting a single {@link TriggerContext} and returning `Promise<void>`.
 * @param fn - Trigger coroutine accepting exactly one parameter (`ctx`).
 * @returns The same function annotated with `__isTrigger__ = true`.
 * @throws {Error} If `fn` is not a function or does not declare exactly one formal parameter.
 *
 * @example
 * ```ts
 * import { triggers } from "@lukehutch/agy-ts-api";
 *
 * const webhookTrigger = triggers.trigger(async (ctx) => {
 *   for await (const event of listenForEvents(ctx.signal)) {
 *     await ctx.send(`Webhook received: ${event.type}`);
 *   }
 * });
 * ```
 */
export function trigger<T extends (ctx: TriggerContext) => Promise<void>>(fn: T): T & Trigger {
  if (typeof fn !== "function") {
    throw new Error("Trigger must be an async function");
  }
  if (fn.length !== 1) {
    throw new Error("Trigger must accept exactly one parameter");
  }
  const tagged = fn as T & Trigger;
  tagged.__isTrigger__ = true;
  return tagged;
}

/**
 * Classification of a filesystem mutation observed by {@link onFileChange}.
 */
export enum FileChangeKind {
  /** A new file or directory path appeared that was not previously tracked. */
  ADDED = "added",
  /** A previously tracked file was updated in place. */
  MODIFIED = "modified",
  /** A previously tracked path no longer exists on disk. */
  DELETED = "deleted",
}

/**
 * Immutable record representing a single filesystem change event delivered by {@link onFileChange}.
 */
export class FileChange {
  /** Whether the file was added, modified, or deleted. */
  readonly kind: FileChangeKind;
  /** Absolute path to the affected file or directory. */
  readonly path: string;

  /**
   * Creates a frozen {@link FileChange} instance.
   *
   * @param init - Change kind and absolute path.
   */
  constructor(init: { kind: FileChangeKind; path: string }) {
    this.kind = init.kind;
    this.path = init.path;
    Object.freeze(this);
  }
}
