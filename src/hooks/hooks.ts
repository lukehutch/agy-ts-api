/**
 * Lifecycle hook base classes, scoped contexts, concrete hook types, and factory helpers.
 *
 * Hooks fall into three behavioral categories:
 * - **Inspect** ({@link InspectHook}): Observe lifecycle events without altering control flow.
 * - **Decide** ({@link DecideHook}): Gate turns or tool calls via a {@link HookResult}
 *   (and optionally rewrite tool arguments).
 * - **Transform** ({@link TransformHook}): Intercept errors, interactive prompts, or stop
 *   signals and return a transformed replacement decision/value.
 *
 * Port of `google.antigravity.hooks.hooks` (v0.1.24).
 *
 * @module hooks/hooks
 */

import {
  AskQuestionInteractionSpec,
  Content,
  HookResult,
  QuestionHookResult,
  Step,
  StopArgs,
  StopHookResult,
  ToolCall,
  ToolResult,
} from "../types.js";
import { StateStore } from "../utils/state.js";

// =============================================================================
// Context Hierarchy
// =============================================================================

/**
 * Base hierarchical key-value context passed to all lifecycle hooks.
 *
 * Extends {@link StateStore}, allowing child contexts to read state inherited from
 * ancestor scopes (Session -> Turn -> Operation) while isolating local writes.
 */
export class HookContext extends StateStore {
  /**
   * Creates a new hook context optionally inheriting state from a parent context.
   *
   * @param parent - Optional parent {@link HookContext} for lexical state lookup.
   */
  constructor(parent: HookContext | null = null) {
    super(parent);
  }
}

/**
 * Root context scoped to the lifetime of a single agent session.
 *
 * Passed to {@link OnSessionStartHook} and {@link OnSessionEndHook} hooks and used as the
 * parent of every {@link TurnContext} created during the session.
 */
export class SessionContext extends HookContext {
  /** Creates a root session context with no parent scope. */
  constructor() {
    super(null);
  }
}

/**
 * Context scoped to a single conversational turn (`Agent.chat()` invocation).
 *
 * Inherits session-level state from its parent {@link SessionContext} and acts as the
 * parent of every {@link OperationContext} created within the turn.
 */
export class TurnContext extends HookContext {
  /**
   * Creates a turn-scoped context linked to the owning session context.
   *
   * @param sessionContext - The parent {@link SessionContext} for the active session.
   */
  constructor(sessionContext: SessionContext) {
    super(sessionContext);
  }
}

/**
 * Context scoped to an individual tool call, interaction, or compaction operation.
 *
 * Inherits turn- and session-level state from its parent {@link TurnContext}.
 */
export class OperationContext extends HookContext {
  /**
   * Creates an operation-scoped context linked to the owning turn context.
   *
   * @param turnContext - The parent {@link TurnContext} for the active turn.
   */
  constructor(turnContext: TurnContext) {
    super(turnContext);
  }
}

// =============================================================================
// Base Hook Types
// =============================================================================

/**
 * Abstract base class for read-only observational hooks that inspect lifecycle events
 * without modifying control flow or payloads.
 *
 * @typeParam T - Event payload type passed to {@link run}.
 */
export abstract class InspectHook<T> {
  /**
   * Executes the observational hook for a lifecycle event.
   *
   * @param context - Scoped {@link HookContext} for state sharing across hooks.
   * @param data - Event payload for this lifecycle point.
   * @returns Nothing, or a `Promise` that resolves when observation completes.
   */
  abstract run(context: HookContext, data: T): Promise<void> | void;
}

/**
 * Abstract base class for gatekeeping hooks that allow, deny, or modify execution
 * by returning a {@link HookResult}.
 *
 * @typeParam T - Event payload type evaluated by {@link run}.
 */
export abstract class DecideHook<T> {
  /**
   * Evaluates whether an operation should proceed.
   *
   * @param context - Scoped {@link HookContext} for state sharing across hooks.
   * @param data - Event payload to inspect and decide on.
   * @returns A {@link HookResult} allowing or denying the action (optionally with `modifiedArgs`).
   */
  abstract run(context: HookContext, data: T): Promise<HookResult> | HookResult;
}

/**
 * Abstract base class for intercepting hooks that transform an input event into
 * a replacement value or structured decision.
 *
 * @typeParam T - Input event payload type.
 * @typeParam R - Transformed output type returned to the runtime.
 */
export abstract class TransformHook<T, R> {
  /**
   * Transforms an incoming lifecycle event into a runtime decision or recovery value.
   *
   * @param context - Scoped {@link HookContext} for state sharing across hooks.
   * @param data - Event payload to transform.
   * @returns The transformed result, or a `Promise` resolving to it.
   */
  abstract run(context: HookContext, data: T): Promise<R> | R;
}

/**
 * Union of all hook base classes accepted by {@link HookRunner} and `AgentConfig.hooks`.
 */
export type Hook = InspectHook<any> | DecideHook<any> | TransformHook<any, any>;

// =============================================================================
// Concrete Hook Classes
// =============================================================================

/**
 * Hook invoked once when an agent session starts, with a {@link SessionContext}.
 *
 * Subclass this directly or create an instance via {@link onSessionStart}.
 */
export abstract class OnSessionStartHook extends InspectHook<null> {}

/**
 * Hook invoked once when an agent session ends, with a {@link SessionContext}.
 *
 * Subclass this directly or create an instance via {@link onSessionEnd}.
 */
export abstract class OnSessionEndHook extends InspectHook<null> {}

/**
 * Gatekeeping hook invoked before each user turn executes, receiving the prompt {@link Content}
 * and a {@link TurnContext}. Returning `HookResult({ allow: false })` aborts the turn.
 *
 * Subclass this directly or create an instance via {@link preTurn}.
 */
export abstract class PreTurnHook extends DecideHook<Content> {}

/**
 * Observational hook invoked after a turn finishes, receiving the final response text
 * and the turn's {@link TurnContext}.
 *
 * Subclass this directly or create an instance via {@link postTurn}.
 */
export abstract class PostTurnHook extends InspectHook<string> {}

/**
 * Gatekeeping hook invoked before every tool execution, receiving the {@link ToolCall}
 * and an {@link OperationContext}. May deny the call or return `modifiedArgs` to rewrite inputs.
 *
 * Subclass this directly or create an instance via {@link preToolCallDecide} or {@link policy.enforce}.
 */
export abstract class PreToolCallDecideHook extends DecideHook<ToolCall> {}

/**
 * Observational hook invoked after a tool call completes, receiving the {@link ToolResult}
 * and the call's {@link OperationContext}.
 *
 * Subclass this directly or create an instance via {@link postToolCall}.
 */
export abstract class PostToolCallHook extends InspectHook<ToolResult> {}

/**
 * Recovery hook invoked when a tool raises an error, receiving the {@link Error} and the
 * call's {@link OperationContext}. Return a non-null recovery string to supply a fallback
 * tool output to the model, or `null`/`undefined` to defer to subsequent hooks / propagate failure.
 *
 * Subclass this directly or create an instance via {@link onToolError}.
 */
export abstract class OnToolErrorHook extends TransformHook<Error, string | null | undefined> {}

/**
 * Transform hook invoked when the agent asks an interactive question (`ask_question`),
 * receiving an {@link AskQuestionInteractionSpec} and an {@link OperationContext} and returning
 * a {@link QuestionHookResult}.
 *
 * Subclass this directly or create an instance via {@link onInteraction}.
 */
export abstract class OnInteractionHook extends TransformHook<
  AskQuestionInteractionSpec,
  QuestionHookResult
> {}

/**
 * Observational hook invoked when conversation history compaction occurs, receiving the
 * compaction {@link Step} and an {@link OperationContext}.
 *
 * Subclass this directly or create an instance via {@link onCompaction}.
 */
export abstract class OnCompactionHook extends InspectHook<Step> {}

/**
 * Hook invoked when the agent proposes to stop a turn, receiving {@link StopArgs} and a
 * {@link TurnContext}. Return `StopHookResult({ decision: StopDecision.CONTINUE, reason })`
 * to force another turn iteration, or `StopDecision.ALLOW_STOP` to permit stopping.
 *
 * Subclass this directly or create an instance via {@link stop}.
 */
export abstract class StopHook extends TransformHook<StopArgs, StopHookResult> {}

/**
 * Internal step telemetry hook invoked before a trajectory {@link Step} is processed.
 * Used by OpenTelemetry instrumentation.
 *
 * @internal
 */
export abstract class _PreStepHook extends InspectHook<Step> {}

/**
 * Internal step telemetry hook invoked after a trajectory {@link Step} is processed.
 * Used by OpenTelemetry instrumentation.
 *
 * @internal
 */
export abstract class _PostStepHook extends InspectHook<Step> {}

// =============================================================================
// Function-Wrapper Factories (TypeScript equivalent of Python @hook decorators)
// =============================================================================

/**
 * Callback signature for function-based hooks that receive an event payload.
 *
 * Note that callback arguments are ordered `(data, context)` for ergonomic destructuring,
 * whereas class-based {@link InspectHook.run} / {@link DecideHook.run} / {@link TransformHook.run}
 * methods accept `(context, data)`.
 *
 * @typeParam T - Event payload type.
 * @typeParam R - Return value type expected by the hook.
 * @param data - Event payload for the lifecycle point.
 * @param context - Scoped {@link HookContext} for this invocation.
 * @returns The hook result or a `Promise` resolving to it.
 */
export type HookDataCallback<T, R> = (data: T, context: HookContext) => Promise<R> | R;

/**
 * Callback signature for function-based hooks that do not carry a data payload
 * (e.g., session start and session end).
 *
 * @typeParam R - Return value type expected by the hook.
 * @param context - Scoped {@link HookContext} for this invocation.
 * @returns The hook result or a `Promise` resolving to it.
 */
export type HookNoDataCallback<R> = (context: HookContext) => Promise<R> | R;

// Internal adapters bridging plain callbacks to concrete Hook subclasses so
// HookRunner can classify and dispatch them uniformly via `instanceof`.

class FunctionOnSessionStartHook extends OnSessionStartHook {
  constructor(private readonly fn: HookNoDataCallback<void>) {
    super();
  }
  async run(context: HookContext, _data: null): Promise<void> {
    await this.fn(context);
  }
}

class FunctionOnSessionEndHook extends OnSessionEndHook {
  constructor(private readonly fn: HookNoDataCallback<void>) {
    super();
  }
  async run(context: HookContext, _data: null): Promise<void> {
    await this.fn(context);
  }
}

class FunctionPreTurnHook extends PreTurnHook {
  constructor(private readonly fn: HookDataCallback<Content, HookResult>) {
    super();
  }
  async run(context: HookContext, data: Content): Promise<HookResult> {
    return await this.fn(data, context);
  }
}

class FunctionPostTurnHook extends PostTurnHook {
  constructor(private readonly fn: HookDataCallback<string, void>) {
    super();
  }
  async run(context: HookContext, data: string): Promise<void> {
    await this.fn(data, context);
  }
}

class FunctionPreToolCallDecideHook extends PreToolCallDecideHook {
  constructor(private readonly fn: HookDataCallback<ToolCall, HookResult>) {
    super();
  }
  async run(context: HookContext, data: ToolCall): Promise<HookResult> {
    return await this.fn(data, context);
  }
}

class FunctionPostToolCallHook extends PostToolCallHook {
  constructor(private readonly fn: HookDataCallback<ToolResult, void>) {
    super();
  }
  async run(context: HookContext, data: ToolResult): Promise<void> {
    await this.fn(data, context);
  }
}

class FunctionOnToolErrorHook extends OnToolErrorHook {
  constructor(private readonly fn: HookDataCallback<Error, string | null | undefined>) {
    super();
  }
  async run(context: HookContext, data: Error): Promise<string | null | undefined> {
    return await this.fn(data, context);
  }
}

class FunctionOnInteractionHook extends OnInteractionHook {
  constructor(
    private readonly fn: HookDataCallback<AskQuestionInteractionSpec, QuestionHookResult>,
  ) {
    super();
  }
  async run(
    context: HookContext,
    data: AskQuestionInteractionSpec,
  ): Promise<QuestionHookResult> {
    return await this.fn(data, context);
  }
}

class FunctionOnCompactionHook extends OnCompactionHook {
  constructor(private readonly fn: HookDataCallback<Step, void>) {
    super();
  }
  async run(context: HookContext, data: Step): Promise<void> {
    await this.fn(data, context);
  }
}

class FunctionStopHook extends StopHook {
  constructor(private readonly fn: HookDataCallback<StopArgs, StopHookResult>) {
    super();
  }
  async run(context: HookContext, data: StopArgs): Promise<StopHookResult> {
    return await this.fn(data, context);
  }
}

class FunctionPreStepHook extends _PreStepHook {
  constructor(private readonly fn: HookDataCallback<Step, void>) {
    super();
  }
  async run(context: HookContext, data: Step): Promise<void> {
    await this.fn(data, context);
  }
}

class FunctionPostStepHook extends _PostStepHook {
  constructor(private readonly fn: HookDataCallback<Step, void>) {
    super();
  }
  async run(context: HookContext, data: Step): Promise<void> {
    await this.fn(data, context);
  }
}

/**
 * Creates an {@link OnSessionStartHook} from a callback function.
 *
 * @param fn - Callback invoked with the {@link SessionContext} when the session starts.
 * @returns An {@link OnSessionStartHook} instance suitable for `AgentConfig.hooks`.
 *
 * @example
 * ```ts
 * const initHook = hooks.onSessionStart((ctx) => {
 *   ctx.setState("startedAt", Date.now());
 * });
 * ```
 */
export function onSessionStart(fn: HookNoDataCallback<void>): OnSessionStartHook {
  return new FunctionOnSessionStartHook(fn);
}

/**
 * Creates an {@link OnSessionEndHook} from a callback function.
 *
 * @param fn - Callback invoked with the {@link SessionContext} when the session ends.
 * @returns An {@link OnSessionEndHook} instance suitable for `AgentConfig.hooks`.
 *
 * @example
 * ```ts
 * const cleanupHook = hooks.onSessionEnd((ctx) => {
 *   const startedAt = ctx.getState<number>("startedAt");
 *   console.log("Session duration (ms):", startedAt ? Date.now() - startedAt : 0);
 * });
 * ```
 */
export function onSessionEnd(fn: HookNoDataCallback<void>): OnSessionEndHook {
  return new FunctionOnSessionEndHook(fn);
}

/**
 * Creates a {@link PreTurnHook} from a callback function.
 *
 * @param fn - Callback receiving `(prompt, turnContext)` and returning a {@link HookResult}.
 * @returns A {@link PreTurnHook} instance suitable for `AgentConfig.hooks`.
 *
 * @example
 * ```ts
 * const guardHook = hooks.preTurn((prompt) => {
 *   if (typeof prompt === "string" && prompt.includes("forbidden")) {
 *     return new HookResult({ allow: false, message: "Prompt rejected by policy." });
 *   }
 *   return new HookResult({ allow: true });
 * });
 * ```
 */
export function preTurn(fn: HookDataCallback<Content, HookResult>): PreTurnHook {
  return new FunctionPreTurnHook(fn);
}

/**
 * Creates a {@link PostTurnHook} from a callback function.
 *
 * @param fn - Callback receiving `(responseText, turnContext)` after each turn completes.
 * @returns A {@link PostTurnHook} instance suitable for `AgentConfig.hooks`.
 *
 * @example
 * ```ts
 * const auditHook = hooks.postTurn((response) => {
 *   console.log(`Assistant replied with ${response.length} chars`);
 * });
 * ```
 */
export function postTurn(fn: HookDataCallback<string, void>): PostTurnHook {
  return new FunctionPostTurnHook(fn);
}

/**
 * Creates a {@link PreToolCallDecideHook} from a callback function.
 *
 * @param fn - Callback receiving `(toolCall, opContext)` and returning a {@link HookResult}
 *   that allows, denies, or modifies arguments via `modifiedArgs`.
 * @returns A {@link PreToolCallDecideHook} instance suitable for `AgentConfig.hooks`.
 *
 * @example
 * ```ts
 * const toolGuard = hooks.preToolCallDecide((toolCall) => {
 *   if (toolCall.name === "run_command" && String(toolCall.args.CommandLine).includes("rm -rf")) {
 *     return new HookResult({ allow: false, message: "Destructive command blocked." });
 *   }
 *   return new HookResult({ allow: true });
 * });
 * ```
 */
export function preToolCallDecide(
  fn: HookDataCallback<ToolCall, HookResult>,
): PreToolCallDecideHook {
  return new FunctionPreToolCallDecideHook(fn);
}

/**
 * Creates a {@link PostToolCallHook} from a callback function.
 *
 * @param fn - Callback receiving `(toolResult, opContext)` after a tool call finishes.
 * @returns A {@link PostToolCallHook} instance suitable for `AgentConfig.hooks`.
 *
 * @example
 * ```ts
 * const logTools = hooks.postToolCall((result) => {
 *   console.log(`Tool ${result.name} finished (error=${Boolean(result.error)})`);
 * });
 * ```
 */
export function postToolCall(fn: HookDataCallback<ToolResult, void>): PostToolCallHook {
  return new FunctionPostToolCallHook(fn);
}

/**
 * Creates an {@link OnToolErrorHook} from a callback function.
 *
 * Returning a non-null string supplies that recovery message as the tool's output;
 * returning `null` or `undefined` lets subsequent error hooks run or propagates the error.
 *
 * @param fn - Callback receiving `(error, opContext)` and returning a recovery string or `null`/`undefined`.
 * @returns An {@link OnToolErrorHook} instance suitable for `AgentConfig.hooks`.
 *
 * @example
 * ```ts
 * const recoverHook = hooks.onToolError((err) => {
 *   if (err.message.includes("ENOENT")) {
 *     return "File not found; try listing the directory first.";
 *   }
 *   return null;
 * });
 * ```
 */
export function onToolError(
  fn: HookDataCallback<Error, string | null | undefined>,
): OnToolErrorHook {
  return new FunctionOnToolErrorHook(fn);
}

/**
 * Creates an {@link OnInteractionHook} from a callback function.
 *
 * @param fn - Callback receiving `(spec, opContext)` and returning a {@link QuestionHookResult}
 *   answering or cancelling the agent's interactive prompt.
 * @returns An {@link OnInteractionHook} instance suitable for `AgentConfig.hooks`.
 *
 * @example
 * ```ts
 * const autoAnswer = hooks.onInteraction((spec) => {
 *   return new QuestionHookResult({
 *     responses: spec.questions.map((q) => new QuestionResponse({ selectedOptionIds: [q.options[0]!.id] })),
 *   });
 * });
 * ```
 */
export function onInteraction(
  fn: HookDataCallback<AskQuestionInteractionSpec, QuestionHookResult>,
): OnInteractionHook {
  return new FunctionOnInteractionHook(fn);
}

/**
 * Creates an {@link OnCompactionHook} from a callback function.
 *
 * @param fn - Callback receiving `(step, opContext)` whenever context compaction occurs.
 * @returns An {@link OnCompactionHook} instance suitable for `AgentConfig.hooks`.
 */
export function onCompaction(fn: HookDataCallback<Step, void>): OnCompactionHook {
  return new FunctionOnCompactionHook(fn);
}

/**
 * Creates a {@link StopHook} from a callback function.
 *
 * @param fn - Callback receiving `(stopArgs, turnContext)` and returning a {@link StopHookResult}
 *   deciding whether to allow stopping (`ALLOW_STOP`) or force continuation (`CONTINUE`).
 * @returns A {@link StopHook} instance suitable for `AgentConfig.hooks`.
 *
 * @example
 * ```ts
 * const verifyBeforeStop = hooks.stop((args) => {
 *   if (args.continuationCount === 0 && !args.responseText.includes("DONE")) {
 *     return new StopHookResult({
 *       decision: StopDecision.CONTINUE,
 *       reason: "Please summarize the final result and include DONE.",
 *     });
 *   }
 *   return new StopHookResult({ decision: StopDecision.ALLOW_STOP });
 * });
 * ```
 */
export function stop(fn: HookDataCallback<StopArgs, StopHookResult>): StopHook {
  return new FunctionStopHook(fn);
}

/**
 * Creates an internal {@link _PreStepHook} from a callback function.
 *
 * @param fn - Callback receiving `(step, turnContext)` before a step is processed.
 * @returns A {@link _PreStepHook} instance.
 * @internal
 */
export function _preStep(fn: HookDataCallback<Step, void>): _PreStepHook {
  return new FunctionPreStepHook(fn);
}

/**
 * Creates an internal {@link _PostStepHook} from a callback function.
 *
 * @param fn - Callback receiving `(step, turnContext)` after a step is processed.
 * @returns A {@link _PostStepHook} instance.
 * @internal
 */
export function _postStep(fn: HookDataCallback<Step, void>): _PostStepHook {
  return new FunctionPostStepHook(fn);
}
