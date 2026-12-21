/**
 * Lifecycle manager for background {@link Trigger} tasks with cooperative
 * `AbortController` cancellation and async disposal support.
 *
 * Port of `google.antigravity.triggers.trigger_runner` (v0.1.24).
 *
 * @module triggers/trigger-runner
 */

import { Trigger, TriggerConnection, TriggerContext } from "./triggers.js";

/**
 * Starts, supervises, and cleanly shuts down a set of concurrent {@link Trigger} coroutines
 * bound to a {@link TriggerConnection}.
 *
 * Supports `await using` via {@link Symbol.asyncDispose}.
 *
 * @example
 * ```ts
 * await using runner = new TriggerRunner([every(30, (ctx) => ctx.send("tick"))], connection);
 * await runner.start();
 * ```
 */
export class TriggerRunner {
  private readonly triggers: Trigger[];
  private readonly connection: TriggerConnection;
  private controller: AbortController | null = null;
  private tasks: Array<{ promise: Promise<void>; done: boolean }> = [];

  /**
   * Creates a {@link TriggerRunner} for the supplied triggers and connection.
   *
   * @param triggers - Collection of {@link Trigger} functions to run concurrently on {@link start}.
   * @param connection - Connection used by triggers to deliver notifications.
   */
  constructor(triggers: readonly Trigger[], connection: TriggerConnection) {
    this.triggers = [...triggers];
    this.connection = connection;
  }

  /** Whether at least one launched trigger task is still actively running. */
  get isRunning(): boolean {
    return this.tasks.some((t) => !t.done);
  }

  /**
   * Launches all configured triggers concurrently under a shared `AbortController`.
   *
   * @returns A promise that resolves once all trigger coroutines have been scheduled.
   * @throws {Error} If the runner has already been started and not yet stopped.
   */
  async start(): Promise<void> {
    if (this.tasks.length > 0) {
      throw new Error("TriggerRunner is already started.");
    }
    this.controller = new AbortController();
    const signal = this.controller.signal;

    for (const trig of this.triggers) {
      const ctx = new TriggerContext(this.connection, signal);
      const entry = { done: false, promise: Promise.resolve() };
      entry.promise = TriggerRunner.runTrigger(trig, ctx).finally(() => {
        entry.done = true;
      });
      this.tasks.push(entry);
    }
  }

  /**
   * Signals cancellation to all running triggers and waits for every task to settle.
   *
   * Safe to call multiple times or when no triggers are running.
   *
   * @returns A promise that resolves once all trigger tasks have terminated.
   */
  async stop(): Promise<void> {
    if (this.tasks.length === 0) {
      return;
    }
    this.controller?.abort();
    await Promise.allSettled(this.tasks.map((t) => t.promise));
    this.tasks = [];
    this.controller = null;
  }

  /**
   * Async disposal hook (`await using`) delegating to {@link stop}.
   *
   * @returns A promise that resolves once all triggers have stopped.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.stop();
  }

  /**
   * Executes a single trigger while isolating unhandled rejections so one failing
   * trigger never crashes sibling triggers (suppressing errors after abort).
   */
  private static async runTrigger(trig: Trigger, ctx: TriggerContext): Promise<void> {
    const name = trig.triggerName || trig.name || "trigger";
    try {
      await trig(ctx);
    } catch (err) {
      if (ctx.signal.aborted) {
        return;
      }
      console.error(`Trigger '${name}' failed with unhandled exception:`, err);
    }
  }
}
