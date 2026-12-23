/**
 * Multi-turn sequential prompt queue (`PromptQueueSession`).
 *
 * Allows callers to enqueue multiple independent prompts and execute them strictly
 * in FIFO order as consecutive turns inside a single continuous multi-turn session
 * until the queue drains to empty.
 *
 * Works uniformly with Layer 2 {@link Conversation}, Layer 1 {@link Agent},
 * {@link AgyHubConversation}, or any custom {@link SequentialTurnRunner}.
 *
 * @module
 */

import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import type { Agent } from "../agent.js";
import type { AgyHubConversation, AgyStepEvent } from "../connections/local/agy-hub.js";
import {
  AntigravityCancelledError,
  Content,
  Step,
  StreamChunk,
  Text,
  ToolCall,
  UsageMetadata,
} from "../types.js";
import type { Conversation } from "./conversation.js";

/** Lifecycle status of an item inside a {@link PromptQueueSession}. */
export type QueuedPromptStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

/**
 * Per-prompt configuration accepted by {@link PromptQueueSession.enqueue}.
 */
export interface EnqueuedPromptOptions {
  /** Optional caller-assigned item identifier (auto-generated when omitted). */
  id?: string;
  /** Optional human-readable label for progress displays and logs. */
  label?: string;
  /** Optional backend-specific send options forwarded to the underlying turn runner. */
  sendOptions?: Record<string, unknown>;
  /** Optional caller metadata attached to snapshots, events, and results. */
  metadata?: Record<string, unknown>;
  /** Optional callback invoked for each streamed chunk/tool call during this turn. */
  onChunk?: (chunk: StreamChunk | ToolCall) => void;
  /** Optional callback invoked for each raw step emitted during this turn. */
  onStep?: (step: Step) => void;
}

/**
 * Immutable summary of a queued or active prompt inside {@link PromptQueueSession}.
 */
export interface QueuedPromptSnapshot {
  id: string;
  label?: string;
  status: QueuedPromptStatus;
  enqueuedAt: string;
  startedAt: string | null;
  metadata?: Record<string, unknown>;
}

/**
 * Final outcome of a single turn executed by {@link PromptQueueSession}.
 */
export interface QueuedPromptResult {
  id: string;
  label?: string;
  status: "completed" | "failed" | "cancelled";
  text: string;
  structuredOutput?: unknown;
  usage: UsageMetadata | null;
  enqueuedAt: string;
  startedAt: string;
  finishedAt: string;
  error?: Error;
  metadata?: Record<string, unknown>;
}

/**
 * Handle returned synchronously by {@link PromptQueueSession.enqueue}.
 */
export interface QueuedPromptHandle {
  readonly id: string;
  readonly label?: string;
  /** Resolves with the turn's final {@link QueuedPromptResult} (never rejects on turn error). */
  readonly promise: Promise<QueuedPromptResult>;
  /** Current lifecycle status of this queued prompt. */
  readonly status: QueuedPromptStatus;
  /** Attempts to cancel this prompt (removes immediately if queued, or cancels active turn). */
  cancel(): boolean;
}

/**
 * Point-in-time snapshot of a {@link PromptQueueSession}.
 */
export interface PromptQueueSnapshot {
  isBusy: boolean;
  activeItem: QueuedPromptSnapshot | null;
  queuedItems: QueuedPromptSnapshot[];
  pendingCount: number;
  completedCount: number;
  failedCount: number;
  cancelledCount: number;
}

/**
 * Result returned by a single turn execution in a {@link SequentialTurnRunner}.
 */
export interface SequentialTurnOutput {
  text: string;
  structuredOutput?: unknown;
  usage?: UsageMetadata | null;
}

/**
 * Execution context passed to a custom {@link SequentialTurnRunner}.
 */
export interface SequentialTurnContext {
  id: string;
  label?: string;
  sendOptions?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  signal: AbortSignal;
  emitChunk: (chunk: StreamChunk | ToolCall) => void;
  emitStep: (step: Step) => void;
}

/**
 * Low-level turn execution adapter consumed by {@link PromptQueueSession}.
 */
export interface SequentialTurnRunner {
  runTurn(prompt: Content, ctx: SequentialTurnContext): Promise<SequentialTurnOutput>;
  cancelActiveTurn?: () => Promise<void> | void;
}

/**
 * Configuration options for {@link PromptQueueSession}.
 */
export interface PromptQueueSessionOptions {
  /**
   * Whether to keep draining subsequent queued prompts if one turn throws an error.
   * Defaults to `true`.
   */
  continueOnError?: boolean;
  /**
   * Optional pause in milliseconds between consecutive turns. Defaults to `0`.
   */
  interTurnDelayMs?: number;
  /** Optional lifecycle callbacks. */
  onEnqueued?: (item: QueuedPromptSnapshot) => void;
  onTurnStart?: (item: QueuedPromptSnapshot) => void;
  onTurnComplete?: (result: QueuedPromptResult) => void;
  onQueueDrained?: (stats: { completed: number; failed: number; cancelled: number }) => void;
}

interface InternalQueueEntry {
  id: string;
  label?: string;
  prompt: Content;
  sendOptions?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  onChunk?: (chunk: StreamChunk | ToolCall) => void;
  onStep?: (step: Step) => void;
  status: QueuedPromptStatus;
  enqueuedAt: string;
  startedAt: string | null;
  abortController: AbortController;
  resolve: (result: QueuedPromptResult) => void;
  promise: Promise<QueuedPromptResult>;
}

function makeItemId(): string {
  return `qturn-${crypto.randomBytes(4).toString("hex")}`;
}

function toSnapshot(entry: InternalQueueEntry): QueuedPromptSnapshot {
  return {
    id: entry.id,
    label: entry.label,
    status: entry.status,
    enqueuedAt: entry.enqueuedAt,
    startedAt: entry.startedAt,
    metadata: entry.metadata,
  };
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

/**
 * Multi-turn sequential prompt queue that drains any number of enqueued prompts
 * strictly in order within one continuous session until the queue is empty.
 *
 * Emitted events:
 * - `"enqueued"` (`QueuedPromptSnapshot`)
 * - `"turnStart"` (`QueuedPromptSnapshot`)
 * - `"turnChunk"` (`{ id: string; chunk: StreamChunk | ToolCall }`)
 * - `"turnStep"` (`{ id: string; step: Step }`)
 * - `"turnComplete"` (`QueuedPromptResult`)
 * - `"turnError"` (`QueuedPromptResult`)
 * - `"cancelled"` (`QueuedPromptResult`)
 * - `"queueDrained"` (`{ completed: number; failed: number; cancelled: number }`)
 */
export class PromptQueueSession extends EventEmitter {
  private readonly runner: SequentialTurnRunner;
  private readonly continueOnError: boolean;
  private readonly interTurnDelayMs: number;
  private readonly hooks: PromptQueueSessionOptions;

  private readonly queue: InternalQueueEntry[] = [];
  private active: InternalQueueEntry | null = null;
  private pumping = false;
  private completedCount = 0;
  private failedCount = 0;
  private cancelledCount = 0;
  private drainWaiters: Array<() => void> = [];

  constructor(runner: SequentialTurnRunner, options: PromptQueueSessionOptions = {}) {
    super();
    this.runner = runner;
    this.continueOnError = options.continueOnError ?? true;
    this.interTurnDelayMs = Math.max(0, options.interTurnDelayMs ?? 0);
    this.hooks = options;
  }

  /**
   * Creates a {@link PromptQueueSession} bound to a Layer 2 {@link Conversation}.
   * Every enqueued prompt runs sequentially as a turn on `conversation`.
   */
  static fromConversation(
    conversation: Conversation,
    options?: PromptQueueSessionOptions,
  ): PromptQueueSession {
    return new PromptQueueSession(
      {
        async runTurn(prompt, ctx) {
          await conversation.send(prompt, ctx.sendOptions);
          let text = "";
          for await (const item of conversation.receiveChunks()) {
            if (item instanceof Text) {
              text += item.text;
            }
            ctx.emitChunk(item);
          }
          return {
            text,
            structuredOutput: conversation.getLastStructuredOutput(),
            usage: conversation.lastTurnUsage,
          };
        },
        async cancelActiveTurn() {
          await conversation.cancel();
        },
      },
      options,
    );
  }

  /**
   * Creates a {@link PromptQueueSession} bound to a started Layer 1 {@link Agent}.
   */
  static fromAgent(agent: Agent, options?: PromptQueueSessionOptions): PromptQueueSession {
    return PromptQueueSession.fromConversation(agent.conversation, options);
  }

  /**
   * Creates a {@link PromptQueueSession} bound to an {@link AgyHubConversation}.
   * Each enqueued prompt is sent via `hubConversation.send(...)` and awaited until
   * the conversation reaches its `"idle"` state before advancing to the next prompt.
   */
  static fromHubConversation(
    hubConversation: AgyHubConversation,
    options?: PromptQueueSessionOptions,
  ): PromptQueueSession {
    return new PromptQueueSession(
      {
        async runTurn(prompt, ctx) {
          let latestText = "";
          let sawRunning = false;

          await new Promise<void>((resolve, reject) => {
            const cleanup = () => {
              hubConversation.off("step", onStep);
              hubConversation.off("running", onRunning);
              hubConversation.off("idle", onIdle);
              hubConversation.off("disconnected", onDisconnected);
              ctx.signal.removeEventListener("abort", onAbort);
            };

            const onStep = (ev: AgyStepEvent) => {
              if (ev.replay || ev.isSubagent) return;
              const raw = ev.step as Record<string, unknown>;
              const resp =
                (raw.plannerResponse as { response?: string; modifiedResponse?: string } | undefined)
                  ?.modifiedResponse ??
                (raw.plannerResponse as { response?: string } | undefined)?.response ??
                (raw.notifyUser as { text?: string } | undefined)?.text;
              if (typeof resp === "string" && resp.length > 0) {
                if (resp.startsWith(latestText)) {
                  const delta = resp.slice(latestText.length);
                  if (delta) {
                    ctx.emitChunk(new Text({ stepIndex: ev.stepIndex, text: delta }));
                  }
                } else {
                  ctx.emitChunk(new Text({ stepIndex: ev.stepIndex, text: resp }));
                }
                latestText = resp;
              }
            };

            const onRunning = (isRunning: boolean) => {
              if (isRunning) sawRunning = true;
            };

            const onIdle = () => {
              if (!sawRunning && !hubConversation.isIdle) return;
              cleanup();
              resolve();
            };

            const onDisconnected = (err: Error) => {
              cleanup();
              reject(err);
            };

            const onAbort = () => {
              cleanup();
              reject(new AntigravityCancelledError("Queued prompt cancelled."));
            };

            hubConversation.on("step", onStep);
            hubConversation.on("running", onRunning);
            hubConversation.on("idle", onIdle);
            hubConversation.on("disconnected", onDisconnected);
            ctx.signal.addEventListener("abort", onAbort, { once: true });

            void hubConversation.send(prompt).catch((err) => {
              cleanup();
              reject(err instanceof Error ? err : new Error(String(err)));
            });
          });

          return { text: latestText, usage: null };
        },
        async cancelActiveTurn() {
          if (typeof hubConversation.cancel === "function") {
            await hubConversation.cancel();
          }
        },
      },
      options,
    );
  }

  /**
   * Creates a {@link PromptQueueSession} backed by a custom {@link SequentialTurnRunner}.
   */
  static fromRunner(
    runner: SequentialTurnRunner,
    options?: PromptQueueSessionOptions,
  ): PromptQueueSession {
    return new PromptQueueSession(runner, options);
  }

  /** `true` while a turn is currently executing or any prompts remain queued. */
  get isBusy(): boolean {
    return this.active !== null || this.queue.length > 0;
  }

  /** Number of prompts waiting in the queue (excluding the currently active turn). */
  get pendingCount(): number {
    return this.queue.length;
  }

  /** Snapshot of the currently executing prompt, or `null` when idle. */
  get activeItem(): QueuedPromptSnapshot | null {
    return this.active ? toSnapshot(this.active) : null;
  }

  /** Returns a point-in-time snapshot of active, queued, and completed turn counts. */
  snapshot(): PromptQueueSnapshot {
    return {
      isBusy: this.isBusy,
      activeItem: this.activeItem,
      queuedItems: this.queue.map(toSnapshot),
      pendingCount: this.queue.length,
      completedCount: this.completedCount,
      failedCount: this.failedCount,
      cancelledCount: this.cancelledCount,
    };
  }

  /**
   * Enqueues a prompt to execute sequentially inside this multi-turn session.
   * Starts draining immediately if the session is currently idle.
   */
  enqueue(prompt: Content, options: EnqueuedPromptOptions = {}): QueuedPromptHandle {
    const id = options.id?.trim() || makeItemId();
    const enqueuedAt = new Date().toISOString();
    let resolvePromise!: (result: QueuedPromptResult) => void;
    const promise = new Promise<QueuedPromptResult>((resolve) => {
      resolvePromise = resolve;
    });

    const entry: InternalQueueEntry = {
      id,
      label: options.label,
      prompt,
      sendOptions: options.sendOptions,
      metadata: options.metadata,
      onChunk: options.onChunk,
      onStep: options.onStep,
      status: "queued",
      enqueuedAt,
      startedAt: null,
      abortController: new AbortController(),
      resolve: resolvePromise,
      promise,
    };

    this.queue.push(entry);
    const snap = toSnapshot(entry);
    this.hooks.onEnqueued?.(snap);
    this.emit("enqueued", snap);

    void this.pump();

    const self = this;
    return {
      id: entry.id,
      label: entry.label,
      promise: entry.promise,
      get status(): QueuedPromptStatus {
        return entry.status;
      },
      cancel(): boolean {
        return self.cancel(entry.id);
      },
    };
  }

  /**
   * Enqueues multiple prompts in order; they will execute strictly sequentially
   * as consecutive turns until all have finished.
   */
  enqueueMany(
    items: ReadonlyArray<Content | { prompt: Content; options?: EnqueuedPromptOptions }>,
  ): QueuedPromptHandle[] {
    return items.map((item) => {
      if (typeof item === "object" && item !== null && "prompt" in item && !Array.isArray(item)) {
        return this.enqueue(item.prompt, item.options);
      }
      return this.enqueue(item as Content);
    });
  }

  /**
   * Cancels a specific prompt by ID.
   * - If still queued, removes it immediately and resolves its handle as `"cancelled"`.
   * - If currently executing, aborts its turn signal and invokes `runner.cancelActiveTurn()`.
   */
  cancel(id: string): boolean {
    const idx = this.queue.findIndex((e) => e.id === id);
    if (idx !== -1) {
      const [removed] = this.queue.splice(idx, 1);
      if (!removed) return false;
      const now = new Date().toISOString();
      removed.status = "cancelled";
      this.cancelledCount++;
      const res: QueuedPromptResult = {
        id: removed.id,
        label: removed.label,
        status: "cancelled",
        text: "",
        usage: null,
        enqueuedAt: removed.enqueuedAt,
        startedAt: now,
        finishedAt: now,
        metadata: removed.metadata,
      };
      removed.resolve(res);
      this.hooks.onTurnComplete?.(res);
      this.emit("cancelled", res);
      this.emit("turnComplete", res);
      this.resolveDrainIfIdle();
      return true;
    }

    if (this.active && this.active.id === id) {
      this.active.abortController.abort();
      void Promise.resolve(this.runner.cancelActiveTurn?.()).catch(() => {});
      return true;
    }

    return false;
  }

  /**
   * Cancels all queued prompts and optionally aborts the currently active turn.
   *
   * @param includeActive - When `true` (default), also requests cancellation of the active turn.
   * @returns Number of prompts cancelled.
   */
  cancelAll(includeActive = true): number {
    let count = 0;
    const queuedIds = this.queue.map((e) => e.id);
    for (const qid of queuedIds) {
      if (this.cancel(qid)) count++;
    }
    if (includeActive && this.active) {
      if (this.cancel(this.active.id)) count++;
    }
    return count;
  }

  /**
   * Resolves once the active turn and every currently enqueued prompt have finished.
   */
  async waitForDrain(): Promise<void> {
    if (!this.isBusy && !this.pumping) return;
    await new Promise<void>((resolve) => {
      this.drainWaiters.push(resolve);
    });
  }

  private resolveDrainIfIdle(): void {
    if (this.isBusy || this.pumping) return;
    if (this.drainWaiters.length === 0) return;
    const waiters = this.drainWaiters.splice(0);
    for (const w of waiters) w();
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length > 0) {
        const entry = this.queue.shift()!;
        this.active = entry;
        entry.status = "running";
        entry.startedAt = new Date().toISOString();

        const startSnap = toSnapshot(entry);
        this.hooks.onTurnStart?.(startSnap);
        this.emit("turnStart", startSnap);

        let result: QueuedPromptResult;
        try {
          const out = await this.runner.runTurn(entry.prompt, {
            id: entry.id,
            label: entry.label,
            sendOptions: entry.sendOptions,
            metadata: entry.metadata,
            signal: entry.abortController.signal,
            emitChunk: (chunk) => {
              entry.onChunk?.(chunk);
              this.emit("turnChunk", { id: entry.id, chunk });
            },
            emitStep: (step) => {
              entry.onStep?.(step);
              this.emit("turnStep", { id: entry.id, step });
            },
          });

          const finishedAt = new Date().toISOString();
          if (entry.abortController.signal.aborted) {
            entry.status = "cancelled";
            this.cancelledCount++;
            result = {
              id: entry.id,
              label: entry.label,
              status: "cancelled",
              text: out.text,
              structuredOutput: out.structuredOutput,
              usage: out.usage ?? null,
              enqueuedAt: entry.enqueuedAt,
              startedAt: entry.startedAt,
              finishedAt,
              metadata: entry.metadata,
            };
            this.emit("cancelled", result);
          } else {
            entry.status = "completed";
            this.completedCount++;
            result = {
              id: entry.id,
              label: entry.label,
              status: "completed",
              text: out.text,
              structuredOutput: out.structuredOutput,
              usage: out.usage ?? null,
              enqueuedAt: entry.enqueuedAt,
              startedAt: entry.startedAt,
              finishedAt,
              metadata: entry.metadata,
            };
          }
        } catch (err) {
          const finishedAt = new Date().toISOString();
          const errorObj = err instanceof Error ? err : new Error(String(err));
          const isCancelled =
            entry.abortController.signal.aborted || err instanceof AntigravityCancelledError;
          if (isCancelled) {
            entry.status = "cancelled";
            this.cancelledCount++;
            result = {
              id: entry.id,
              label: entry.label,
              status: "cancelled",
              text: "",
              usage: null,
              enqueuedAt: entry.enqueuedAt,
              startedAt: entry.startedAt,
              finishedAt,
              error: errorObj,
              metadata: entry.metadata,
            };
            this.emit("cancelled", result);
          } else {
            entry.status = "failed";
            this.failedCount++;
            result = {
              id: entry.id,
              label: entry.label,
              status: "failed",
              text: "",
              usage: null,
              enqueuedAt: entry.enqueuedAt,
              startedAt: entry.startedAt,
              finishedAt,
              error: errorObj,
              metadata: entry.metadata,
            };
            this.emit("turnError", result);
          }
        } finally {
          this.active = null;
        }

        entry.resolve(result);
        this.hooks.onTurnComplete?.(result);
        this.emit("turnComplete", result);

        if (result.status === "failed" && !this.continueOnError) {
          this.cancelAll(false);
          break;
        }

        if (this.queue.length > 0 && this.interTurnDelayMs > 0) {
          await delayMs(this.interTurnDelayMs);
        }
      }
    } finally {
      this.pumping = false;
      const stats = {
        completed: this.completedCount,
        failed: this.failedCount,
        cancelled: this.cancelledCount,
      };
      this.hooks.onQueueDrained?.(stats);
      this.emit("queueDrained", stats);
      this.resolveDrainIfIdle();
    }
  }
}
