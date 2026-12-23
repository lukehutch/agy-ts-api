/**
 * Stateful Layer 2 `Conversation` session managing turns, step history,
 * stream chunk projection, token usage deltas, and connection lifecycle.
 *
 * Port of `google.antigravity.conversation.conversation` (v0.1.24).
 *
 * @module
 */

import { Connection, ConnectionStrategy } from "../connections/connection.js";
import { PromptQueueSession, type PromptQueueSessionOptions } from "./prompt-queue.js";
import {
  AntigravityCancelledError,
  AntigravityExecutionError,
  ChatResponse,
  Content,
  SandboxStatus,
  Step,
  StepSource,
  StepStatus,
  StepTarget,
  StepType,
  StopReason,
  StreamChunk,
  Text,
  Thought,
  ToolCall,
  UsageMetadata,
} from "../types.js";

/** Default maximum number of `Step` records retained in memory per conversation. */
const DEFAULT_MAX_HISTORY_SIZE = 10_000;

/** Returns `true` when `step` is a completed root-trajectory compaction event. */
function isRootCompaction(step: Step): boolean {
  return (
    step.type === StepType.COMPACTION &&
    step.status === StepStatus.DONE &&
    step.depth === 0 &&
    !step.parentTrajectoryId
  );
}

/** Returns `true` when `step` is a root-trajectory `FINISH` step carrying structured output. */
function isRootFinish(step: Step): boolean {
  return step.type === StepType.FINISH && step.depth === 0 && !step.parentTrajectoryId;
}

/**
 * Configuration options accepted when constructing a {@link Conversation}.
 */
export interface ConversationOptions {
  /**
   * Maximum number of steps retained in `history`. When exceeded, the oldest
   * steps are evicted and tracked turn/compaction indices are shifted
   * accordingly. Set to `<= 0` for unbounded history. Defaults to `10_000`.
   */
  maxHistorySize?: number;
  /**
   * Initial step history used to seed the conversation (for example, when
   * resuming a persisted session).
   */
  history?: readonly Step[] | null;
}

/**
 * Stateful Layer 2 session wrapper around an underlying {@link Connection}.
 *
 * Tracks turn boundaries, bounded step history, root compaction indices,
 * structured output from the latest turn, and per-turn/cumulative token usage,
 * while exposing both high-level {@link chat} streaming and low-level
 * {@link send}/{@link receiveSteps}/{@link receiveChunks} primitives.
 *
 * @example
 * ```ts
 * await Conversation.withStrategy(strategy, async (conv) => {
 *   const response = await conv.chat("List the files in this workspace.");
 *   for await (const text of response) {
 *     process.stdout.write(text);
 *   }
 *   console.log("\nUsage:", conv.lastTurnUsage);
 * });
 * ```
 */
export class Conversation {
  private readonly _connection: Connection;
  private _steps: Step[] = [];
  private _turnStartIndices: number[] = [];
  private _compactionIndices: number[] = [];
  private readonly _maxHistorySize: number;
  private _turnStartUsage: UsageMetadata | null = null;
  private _lastTurnStructuredOutput: unknown = null;
  private _activeResponse: ChatResponse | null = null;
  private _ownedStrategy: ConnectionStrategy | null = null;

  /**
   * Creates a new `Conversation` bound to an already-connected {@link Connection}.
   *
   * @param conn - Active underlying connection to send prompts and receive steps over.
   * @param options - Optional history retention limit and initial restored steps.
   */
  constructor(conn: Connection, options: ConversationOptions = {}) {
    this._connection = conn;
    this._maxHistorySize = options.maxHistorySize ?? DEFAULT_MAX_HISTORY_SIZE;

    for (const step of options.history ?? []) {
      this._steps.push(step);
      if (isRootFinish(step)) {
        this._lastTurnStructuredOutput = step.structuredOutput;
      }
      if (isRootCompaction(step)) {
        this._compactionIndices.push(this._steps.length - 1);
      }
    }
    this._enforceMaxHistory();
  }

  /**
   * Starts a {@link ConnectionStrategy} and creates a `Conversation` seeded with any
   * restored history from the connection.
   *
   * The created conversation takes ownership of `strategy`; call `await conv.close()`
   * or bind it with `await using` to shut down the strategy cleanly. If connection
   * setup fails after startup, `strategy.close()` is invoked before rethrowing.
   *
   * @param strategy - Unstarted connection strategy to launch and connect to.
   * @param options - Optional conversation settings (excluding `history`, which comes from the connection).
   * @returns A started `Conversation` owning `strategy`.
   * @throws Rethrows any error raised while starting or connecting `strategy`.
   */
  static async create(
    strategy: ConnectionStrategy,
    options?: Omit<ConversationOptions, "history">,
  ): Promise<Conversation> {
    await strategy.start();
    try {
      const conn = strategy.connect();
      const conv = new Conversation(conn, {
        ...options,
        history: conn._initialHistory,
      });
      conv._ownedStrategy = strategy;
      return conv;
    } catch (err) {
      await strategy.close();
      throw err;
    }
  }

  /**
   * Scoped helper equivalent to Python's `async with Conversation.create(strategy) as conv:`.
   *
   * Starts `strategy`, passes the resulting {@link Conversation} to `fn`, and
   * guarantees `conv.close()` runs in a `finally` block.
   *
   * @typeParam T - Return type of the callback `fn`.
   * @param strategy - Connection strategy to start for the duration of `fn`.
   * @param fn - Async callback that uses the opened conversation.
   * @param options - Optional conversation settings.
   * @returns The resolved return value of `fn`.
   * @throws Rethrows any error raised during startup or inside `fn`.
   */
  static async withStrategy<T>(
    strategy: ConnectionStrategy,
    fn: (conv: Conversation) => Promise<T>,
    options?: Omit<ConversationOptions, "history">,
  ): Promise<T> {
    const conv = await Conversation.create(strategy, options);
    try {
      return await fn(conv);
    } finally {
      await conv.close();
    }
  }

  /**
   * Sends a user prompt to start a new conversation turn.
   *
   * If a prior turn's {@link ChatResponse} or underlying connection stream is still
   * in flight, it is drained (or awaited until idle on error) before snapshotting
   * turn start metadata and dispatching `prompt`.
   *
   * @param prompt - Text, multimodal content, or `null` (e.g., to continue/resume without new user input).
   * @param options - Optional backend-specific send options forwarded to `Connection.send`.
   * @returns Resolves once the prompt has been dispatched to the connection.
   * @throws Rethrows non-`Error` rejections during prior turn drainage or errors from `Connection.send`.
   */
  async send(prompt: Content | null, options?: Record<string, unknown>): Promise<void> {
    if (this._activeResponse !== null && !this._activeResponse.isDone) {
      try {
        await this._activeResponse.resolve();
      } catch (err) {
        if (
          err instanceof AntigravityCancelledError ||
          err instanceof AntigravityExecutionError ||
          err instanceof Error
        ) {
          await this._connection.waitForIdle();
        } else {
          throw err;
        }
      }
    } else if (!this._connection.isIdle) {
      try {
        for await (const _ of this.receiveSteps()) {
          // drain prior unconsumed turn
        }
      } catch {
        await this._connection.waitForIdle();
      }
    }

    this._turnStartIndices.push(this._steps.length);
    this._turnStartUsage = this._connection.cumulativeUsage.clone();
    this._lastTurnStructuredOutput = null;
    await this._connection.send(prompt, options);
  }

  /**
   * Streams raw {@link Step} objects for the current turn from the underlying connection.
   *
   * Each yielded step is appended to `history`, inspected for root `FINISH`
   * structured output and root `COMPACTION` boundaries, and bounded by `maxHistorySize`.
   *
   * @returns An async iterator yielding each {@link Step} emitted during the turn.
   */
  async *receiveSteps(): AsyncIterableIterator<Step> {
    for await (const step of this._connection.receiveSteps()) {
      this._steps.push(step);
      if (isRootFinish(step)) {
        this._lastTurnStructuredOutput = step.structuredOutput;
      }
      if (isRootCompaction(step)) {
        this._compactionIndices.push(this._steps.length - 1);
      }
      this._enforceMaxHistory();
      yield step;
    }
  }

  /**
   * Streams high-level {@link StreamChunk} (`Thought` / `Text`) and {@link ToolCall}
   * events projected from {@link receiveSteps}.
   *
   * Only non-error steps with `source === StepSource.MODEL` and
   * `target === StepTarget.USER` emit `Thought` and `Text` chunks; tool calls
   * carrying an `id` are deduplicated across incremental step updates.
   *
   * @returns An async iterator yielding {@link Thought}, {@link Text}, and {@link ToolCall} items.
   */
  async *receiveChunks(): AsyncIterableIterator<StreamChunk | ToolCall> {
    const seenToolIds = new Set<string>();
    for await (const step of this.receiveSteps()) {
      const isModel = step.source === StepSource.MODEL;
      const isTargetUser = step.target === StepTarget.USER;

      if (isModel && isTargetUser && step.status !== StepStatus.ERROR) {
        if (step.thinkingDelta) {
          yield new Thought({ stepIndex: step.stepIndex, text: step.thinkingDelta });
        }
        if (step.contentDelta) {
          yield new Text({ stepIndex: step.stepIndex, text: step.contentDelta });
        }
      }

      if (step.toolCalls.length > 0) {
        for (const call of step.toolCalls) {
          if (!call.id || !seenToolIds.has(call.id)) {
            if (call.id) seenToolIds.add(call.id);
            yield call;
          }
        }
      }
    }
  }

  /**
   * Returns the structured output captured from the most recent root `FINISH` step,
   * or `null` if none was produced in the current turn.
   *
   * @returns The parsed structured output payload, or `null`.
   */
  getLastStructuredOutput(): unknown {
    return this._lastTurnStructuredOutput;
  }

  /**
   * Sends a prompt and returns a lazily-buffered multi-cursor {@link ChatResponse}
   * over the resulting turn's chunk stream.
   *
   * @param prompt - Prompt content to send, or `null` to continue without new user input.
   * @param options - Optional backend-specific send options.
   * @returns A {@link ChatResponse} that can be streamed as text, chunks, thoughts, or tool calls.
   *
   * @example
   * ```ts
   * const response = await conv.chat("Explain this stack trace.");
   * console.log(await response.text());
   * ```
   */
  async chat(
    prompt: Content | null = null,
    options?: Record<string, unknown>,
  ): Promise<ChatResponse> {
    await this.send(prompt, options);
    this._activeResponse = new ChatResponse(this.receiveChunks(), this);
    return this._activeResponse;
  }

  /**
   * Returns a shallow copy of all {@link Step} objects currently retained in memory.
   *
   * @returns Array of retained conversation steps in chronological order.
   */
  get history(): Step[] {
    return [...this._steps];
  }

  /**
   * Returns the text content of the most recent step marked `isCompleteResponse`,
   * or an empty string if no complete response exists in retained history.
   *
   * @returns The latest complete assistant response text, or `""`.
   */
  get lastResponse(): string {
    for (let i = this._steps.length - 1; i >= 0; i--) {
      if (this._steps[i]!.isCompleteResponse) {
        return this._steps[i]!.content;
      }
    }
    return "";
  }

  /**
   * Number of turns started within the currently retained history window.
   */
  get turnCount(): number {
    return this._turnStartIndices.length;
  }

  /**
   * Returns a shallow copy of indices in `history` where root context compaction completed.
   */
  get compactionIndices(): number[] {
    return [...this._compactionIndices];
  }

  /**
   * Clears all locally buffered steps, turn indices, compaction indices,
   * per-turn usage snapshot, and cached structured output.
   *
   * Does not reset state on the remote server or underlying connection.
   */
  clearHistory(): void {
    this._steps = [];
    this._turnStartIndices = [];
    this._compactionIndices = [];
    this._turnStartUsage = null;
    this._lastTurnStructuredOutput = null;
  }

  /**
   * Evicts oldest steps when `this._steps.length` exceeds `_maxHistorySize`
   * and rebases tracked turn and compaction indices to match the sliced array.
   */
  private _enforceMaxHistory(): void {
    if (this._maxHistorySize > 0 && this._steps.length > this._maxHistorySize) {
      const overflow = this._steps.length - this._maxHistorySize;
      this._steps = this._steps.slice(overflow);
      this._turnStartIndices = this._turnStartIndices
        .filter((i) => i >= overflow)
        .map((i) => i - overflow);
      this._compactionIndices = this._compactionIndices
        .filter((i) => i >= overflow)
        .map((i) => i - overflow);
    }
  }

  /**
   * The underlying Layer 3 {@link Connection} backing this conversation.
   */
  get connection(): Connection {
    return this._connection;
  }

  /**
   * `true` when the underlying connection has no turn currently executing.
   */
  get isIdle(): boolean {
    return this._connection.isIdle;
  }

  /**
   * Server- or backend-assigned conversation identifier (empty string if unassigned).
   */
  get conversationId(): string {
    return this._connection.conversationId;
  }

  /**
   * Sandbox availability status reported by the underlying connection, or `null` if unknown.
   */
  get sandboxStatus(): SandboxStatus | null {
    return this._connection.sandboxStatus;
  }

  /**
   * Cloned cumulative token usage across the entire connection lifetime.
   */
  get totalUsage(): UsageMetadata {
    return this._connection.cumulativeUsage.clone();
  }

  /**
   * Cloned per-trajectory token usage keyed by trajectory ID (including subagents).
   */
  get trajectoryUsages(): Record<string, UsageMetadata> {
    const out: Record<string, UsageMetadata> = {};
    for (const [k, v] of Object.entries(this._connection.trajectoryUsages)) {
      out[k] = v.clone();
    }
    return out;
  }

  /**
   * Token usage consumed since the most recent `send()` call, or `null` if no
   * turn has started or zero tokens have been recorded for the turn.
   */
  get lastTurnUsage(): UsageMetadata | null {
    if (this._turnStartUsage === null) return null;
    const diff = this._connection.cumulativeUsage.sub(this._turnStartUsage);
    if (diff.totalTokenCount === 0) return null;
    return diff;
  }

  /**
   * Stop reason reported by the connection for the most recent turn.
   *
   * @internal Used by {@link ChatResponse} to expose `response.stopReason`.
   */
  get _lastTurnStopReason(): StopReason {
    return this._connection._lastTurnStopReason;
  }

  /**
   * Requests cancellation of any currently running turn on the underlying connection.
   */
  async cancel(): Promise<void> {
    await this._connection.cancel();
  }

  /**
   * Resolves once the underlying connection becomes idle.
   */
  async waitForIdle(): Promise<void> {
    await this._connection.waitForIdle();
  }

  /**
   * Waits for an asynchronous wakeup event (e.g., a scheduled trigger or background
   * subagent completion) on the underlying connection.
   *
   * @param timeoutSeconds - Maximum seconds to wait before timing out. Defaults to `300`.
   * @returns `true` if a wakeup occurred before the timeout, `false` otherwise.
   */
  async waitForWakeup(timeoutSeconds = 300): Promise<boolean> {
    return await this._connection.waitForWakeup(timeoutSeconds);
  }

  /**
   * Creates a {@link PromptQueueSession} bound to this conversation so callers can
   * enqueue multiple prompts and drain them strictly in sequence as consecutive turns
   * inside this single multi-turn session.
   */
  createPromptQueue(options?: PromptQueueSessionOptions): PromptQueueSession {
    return PromptQueueSession.fromConversation(this, options);
  }

  /**
   * Disconnects the underlying {@link Connection} without closing an owned strategy.
   */
  async disconnect(): Promise<void> {
    await this._connection.disconnect();
  }

  /**
   * Closes the owned {@link ConnectionStrategy} if created via {@link Conversation.create},
   * otherwise disconnects the underlying {@link Connection}.
   */
  async close(): Promise<void> {
    if (this._ownedStrategy) {
      const strat = this._ownedStrategy;
      this._ownedStrategy = null;
      await strat.close();
    } else {
      await this._connection.disconnect();
    }
  }

  /**
   * Async disposal hook enabling `await using conv = await Conversation.create(...)`.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}
