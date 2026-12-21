/**
 * Manages registration and dispatch of Antigravity SDK lifecycle hooks.
 *
 * Port of `google.antigravity.hooks.hook_runner` (v0.1.24).
 */

import {
  AskQuestionInteractionSpec,
  Content,
  HookResult,
  QuestionHookResult,
  Step,
  StopArgs,
  StopDecision,
  StopHookResult,
  ToolCall,
  ToolResult,
} from "../types.js";
import {
  Hook,
  OnCompactionHook,
  OnInteractionHook,
  OnSessionEndHook,
  OnSessionStartHook,
  OnToolErrorHook,
  OperationContext,
  PostToolCallHook,
  PostTurnHook,
  PreToolCallDecideHook,
  PreTurnHook,
  SessionContext,
  StopHook,
  TurnContext,
  _PostStepHook,
  _PreStepHook,
} from "./hooks.js";

/**
 * Initialization options for {@link HookRunner}.
 *
 * Accepts either a flat list of mixed {@link Hook} instances via {@link hooks}
 * (auto-classified by `instanceof`) and/or pre-bucketed per-event hook arrays.
 */
export interface HookRunnerInit {
  /** Mixed list of hooks to classify and register via {@link HookRunner.registerHook}. */
  hooks?: readonly Hook[];
  /** Pre-registered session start hooks. */
  onSessionStartHooks?: OnSessionStartHook[];
  /** Pre-registered session end hooks. */
  onSessionEndHooks?: OnSessionEndHook[];
  /** Pre-registered pre-turn decision hooks. */
  preTurnHooks?: PreTurnHook[];
  /** Pre-registered post-turn observation hooks. */
  postTurnHooks?: PostTurnHook[];
  /** Pre-registered pre-tool-call decision hooks. */
  preToolCallDecideHooks?: PreToolCallDecideHook[];
  /** Pre-registered post-tool-call observation hooks. */
  postToolCallHooks?: PostToolCallHook[];
  /** Pre-registered tool error recovery hooks. */
  onToolErrorHooks?: OnToolErrorHook[];
  /** Pre-registered interactive question handler hooks. */
  onInteractionHooks?: OnInteractionHook[];
  /** Pre-registered context compaction observation hooks. */
  onCompactionHooks?: OnCompactionHook[];
  /** Pre-registered stop decision hooks. */
  stopHooks?: StopHook[];
  /**
   * Pre-registered internal pre-step telemetry hooks.
   * @internal
   */
  _preStepHooks?: _PreStepHook[];
  /**
   * Pre-registered internal post-step telemetry hooks.
   * @internal
   */
  _postStepHooks?: _PostStepHook[];
}

/**
 * Central registry and sequential dispatcher for Antigravity SDK lifecycle hooks.
 *
 * Owns the session-level {@link SessionContext} and creates child {@link TurnContext} and
 * {@link OperationContext} instances as lifecycle events fire, enforcing short-circuiting
 * semantics for decision and transform hooks.
 */
export class HookRunner {
  private readonly _onSessionStartHooks: OnSessionStartHook[];
  private readonly _onSessionEndHooks: OnSessionEndHook[];
  private readonly _preTurnHooks: PreTurnHook[];
  private readonly _postTurnHooks: PostTurnHook[];
  private readonly _preToolCallDecideHooks: PreToolCallDecideHook[];
  private readonly _postToolCallHooks: PostToolCallHook[];
  private readonly _onToolErrorHooks: OnToolErrorHook[];
  private readonly _onInteractionHooks: OnInteractionHook[];
  private readonly _onCompactionHooks: OnCompactionHook[];
  private readonly _stopHooks: StopHook[];
  private readonly _preStepHooksList: _PreStepHook[];
  private readonly _postStepHooksList: _PostStepHook[];

  /** Root context shared across the entire agent session. */
  readonly sessionContext: SessionContext;

  /**
   * Constructs a new {@link HookRunner} from either an options object or an array of hooks.
   *
   * @param init - A {@link HookRunnerInit} configuration object or a flat array of {@link Hook} instances.
   * @throws {Error} If any entry in `init` or `init.hooks` is not a recognized hook subclass.
   */
  constructor(init: HookRunnerInit | readonly Hook[] = {}) {
    const opts: HookRunnerInit = Array.isArray(init)
      ? { hooks: init as readonly Hook[] }
      : (init as HookRunnerInit);
    this._onSessionStartHooks = [...(opts.onSessionStartHooks ?? [])];
    this._onSessionEndHooks = [...(opts.onSessionEndHooks ?? [])];
    this._preTurnHooks = [...(opts.preTurnHooks ?? [])];
    this._postTurnHooks = [...(opts.postTurnHooks ?? [])];
    this._preToolCallDecideHooks = [...(opts.preToolCallDecideHooks ?? [])];
    this._postToolCallHooks = [...(opts.postToolCallHooks ?? [])];
    this._onToolErrorHooks = [...(opts.onToolErrorHooks ?? [])];
    this._onInteractionHooks = [...(opts.onInteractionHooks ?? [])];
    this._onCompactionHooks = [...(opts.onCompactionHooks ?? [])];
    this._stopHooks = [...(opts.stopHooks ?? [])];
    this._preStepHooksList = [...(opts._preStepHooks ?? [])];
    this._postStepHooksList = [...(opts._postStepHooks ?? [])];

    this.sessionContext = new SessionContext();

    if (opts.hooks) {
      for (const hook of opts.hooks) {
        this.registerHook(hook);
      }
    }
  }

  /** Whether at least one hook of any kind is currently registered. */
  get hasHooks(): boolean {
    return (
      this._onSessionStartHooks.length > 0 ||
      this._onSessionEndHooks.length > 0 ||
      this._preTurnHooks.length > 0 ||
      this._postTurnHooks.length > 0 ||
      this._preToolCallDecideHooks.length > 0 ||
      this._postToolCallHooks.length > 0 ||
      this._onToolErrorHooks.length > 0 ||
      this._onInteractionHooks.length > 0 ||
      this._onCompactionHooks.length > 0 ||
      this._stopHooks.length > 0 ||
      this._preStepHooksList.length > 0 ||
      this._postStepHooksList.length > 0
    );
  }

  /** Shallow copy of all registered {@link OnSessionStartHook} instances. */
  get onSessionStartHooks(): readonly OnSessionStartHook[] {
    return [...this._onSessionStartHooks];
  }
  /** Shallow copy of all registered {@link OnSessionEndHook} instances. */
  get onSessionEndHooks(): readonly OnSessionEndHook[] {
    return [...this._onSessionEndHooks];
  }
  /** Shallow copy of all registered {@link PreTurnHook} instances. */
  get preTurnHooks(): readonly PreTurnHook[] {
    return [...this._preTurnHooks];
  }
  /** Shallow copy of all registered {@link PostTurnHook} instances. */
  get postTurnHooks(): readonly PostTurnHook[] {
    return [...this._postTurnHooks];
  }
  /** Shallow copy of all registered {@link PreToolCallDecideHook} instances. */
  get preToolCallDecideHooks(): readonly PreToolCallDecideHook[] {
    return [...this._preToolCallDecideHooks];
  }
  /** Shallow copy of all registered {@link PostToolCallHook} instances. */
  get postToolCallHooks(): readonly PostToolCallHook[] {
    return [...this._postToolCallHooks];
  }
  /** Shallow copy of all registered {@link OnToolErrorHook} instances. */
  get onToolErrorHooks(): readonly OnToolErrorHook[] {
    return [...this._onToolErrorHooks];
  }
  /** Shallow copy of all registered {@link OnInteractionHook} instances. */
  get onInteractionHooks(): readonly OnInteractionHook[] {
    return [...this._onInteractionHooks];
  }
  /** Shallow copy of all registered {@link OnCompactionHook} instances. */
  get onCompactionHooks(): readonly OnCompactionHook[] {
    return [...this._onCompactionHooks];
  }
  /** Shallow copy of all registered {@link StopHook} instances. */
  get stopHooks(): readonly StopHook[] {
    return [...this._stopHooks];
  }
  /**
   * Shallow copy of all registered internal {@link _PreStepHook} instances.
   * @internal
   */
  get _preStepHooks(): readonly _PreStepHook[] {
    return [...this._preStepHooksList];
  }
  /**
   * Shallow copy of all registered internal {@link _PostStepHook} instances.
   * @internal
   */
  get _postStepHooks(): readonly _PostStepHook[] {
    return [...this._postStepHooksList];
  }

  /**
   * Registers a hook into every bucket matching its runtime prototype chain.
   *
   * @param hook - A concrete subclass instance of one of the SDK hook base classes.
   * @throws {Error} If `hook` does not match any known hook class.
   */
  registerHook(hook: Hook): void {
    let registered = false;
    if (hook instanceof OnSessionStartHook) {
      this._onSessionStartHooks.push(hook);
      registered = true;
    }
    if (hook instanceof OnSessionEndHook) {
      this._onSessionEndHooks.push(hook);
      registered = true;
    }
    if (hook instanceof PreTurnHook) {
      this._preTurnHooks.push(hook);
      registered = true;
    }
    if (hook instanceof PostTurnHook) {
      this._postTurnHooks.push(hook);
      registered = true;
    }
    if (hook instanceof PreToolCallDecideHook) {
      this._preToolCallDecideHooks.push(hook);
      registered = true;
    }
    if (hook instanceof PostToolCallHook) {
      this._postToolCallHooks.push(hook);
      registered = true;
    }
    if (hook instanceof OnToolErrorHook) {
      this._onToolErrorHooks.push(hook);
      registered = true;
    }
    if (hook instanceof OnInteractionHook) {
      this._onInteractionHooks.push(hook);
      registered = true;
    }
    if (hook instanceof OnCompactionHook) {
      this._onCompactionHooks.push(hook);
      registered = true;
    }
    if (hook instanceof StopHook) {
      this._stopHooks.push(hook);
      registered = true;
    }
    if (hook instanceof _PreStepHook) {
      this._preStepHooksList.push(hook);
      registered = true;
    }
    if (hook instanceof _PostStepHook) {
      this._postStepHooksList.push(hook);
      registered = true;
    }
    if (!registered) {
      throw new Error(`Unknown hook type: ${String(hook)}`);
    }
  }

  /**
   * Sequentially runs all registered {@link OnSessionStartHook} hooks with {@link sessionContext}.
   *
   * @returns A promise that resolves once every session-start hook has finished.
   */
  async dispatchSessionStart(): Promise<void> {
    for (const hook of this._onSessionStartHooks) {
      await hook.run(this.sessionContext, null);
    }
  }

  /**
   * Sequentially runs all registered {@link OnSessionEndHook} hooks with {@link sessionContext}.
   *
   * @returns A promise that resolves once every session-end hook has finished.
   */
  async dispatchSessionEnd(): Promise<void> {
    for (const hook of this._onSessionEndHooks) {
      await hook.run(this.sessionContext, null);
    }
  }

  /**
   * Creates a new {@link TurnContext} and runs {@link PreTurnHook} hooks in registration order.
   *
   * Short-circuits and returns immediately on the first hook returning `allow: false`.
   * Null or undefined prompts are normalized to `""`.
   *
   * @param prompt - Incoming user turn prompt content.
   * @returns A tuple `[result, turnContext]` with the final decision and newly created turn context.
   */
  async dispatchPreTurn(
    prompt: Content | null | undefined,
  ): Promise<[HookResult, TurnContext]> {
    const content: Content = prompt ?? "";
    const turnContext = new TurnContext(this.sessionContext);
    for (const hook of this._preTurnHooks) {
      const res = await hook.run(turnContext, content);
      if (!res.allow) {
        return [res, turnContext];
      }
    }
    return [new HookResult({ allow: true }), turnContext];
  }

  /**
   * Sequentially runs all registered {@link PostTurnHook} hooks for a completed turn.
   *
   * @param turnContext - The {@link TurnContext} created by {@link dispatchPreTurn}.
   * @param response - Final assistant response text for the turn.
   * @returns A promise that resolves once all post-turn hooks complete.
   */
  async dispatchPostTurn(turnContext: TurnContext, response: string): Promise<void> {
    for (const hook of this._postTurnHooks) {
      await hook.run(turnContext, response);
    }
  }

  /**
   * Creates an {@link OperationContext} and runs all {@link PreToolCallDecideHook} hooks
   * in registration order.
   *
   * Short-circuits immediately if any hook denies the call. When an allowing hook returns
   * `modifiedArgs`, those overrides are merged into a cloned {@link ToolCall} passed to
   * subsequent hooks, and the cumulative arguments are reflected on the final {@link HookResult}.
   *
   * @param turnContext - Parent {@link TurnContext} for the active turn.
   * @param toolCall - Proposed {@link ToolCall} to evaluate.
   * @returns A tuple `[result, effectiveToolCall, opContext]`.
   */
  async dispatchPreToolCall(
    turnContext: TurnContext,
    toolCall: ToolCall,
  ): Promise<[HookResult, ToolCall, OperationContext]> {
    const opContext = new OperationContext(turnContext);
    let currentToolCall = toolCall;
    let lastAllowResult = new HookResult({ allow: true });
    let hadModifications = false;

    for (const hook of this._preToolCallDecideHooks) {
      const res = await hook.run(opContext, currentToolCall);
      if (!res.allow) {
        return [res, currentToolCall, opContext];
      }
      lastAllowResult = res;
      if (res.modifiedArgs !== null) {
        currentToolCall = currentToolCall.clone({
          args: { ...currentToolCall.args, ...res.modifiedArgs },
        });
        hadModifications = true;
      }
    }

    if (hadModifications) {
      lastAllowResult = lastAllowResult.clone({
        modifiedArgs: { ...currentToolCall.args },
      });
    }

    return [lastAllowResult, currentToolCall, opContext];
  }

  /**
   * Sequentially runs all registered {@link PostToolCallHook} hooks after tool execution.
   *
   * @param opContext - The {@link OperationContext} created by {@link dispatchPreToolCall}.
   * @param result - Resulting {@link ToolResult} from executing the tool.
   * @returns A promise that resolves once all post-tool-call hooks complete.
   */
  async dispatchPostToolCall(opContext: OperationContext, result: ToolResult): Promise<void> {
    for (const hook of this._postToolCallHooks) {
      await hook.run(opContext, result);
    }
  }

  /**
   * Runs {@link OnToolErrorHook} hooks in order until one returns a non-nullish recovery string.
   *
   * If a hook throws while attempting recovery, dispatch stops and returns a denied
   * {@link HookResult} describing the recovery failure. If no hook recovers the error,
   * returns `[HookResult({ allow: false }), null]`.
   *
   * @param opContext - The {@link OperationContext} of the failed tool call.
   * @param error - The error thrown during tool execution.
   * @returns A tuple `[result, recoveryMessage]`, where `result.allow` is `true` iff recovered.
   */
  async dispatchOnToolError(
    opContext: OperationContext,
    error: Error,
  ): Promise<[HookResult, string | null]> {
    for (const hook of this._onToolErrorHooks) {
      try {
        const res = await hook.run(opContext, error);
        if (res !== null && res !== undefined) {
          return [new HookResult({ allow: true }), res];
        }
      } catch (err) {
        return [
          new HookResult({
            allow: false,
            message: `Error recovery failed: ${err instanceof Error ? err.message : String(err)}`,
          }),
          null,
        ];
      }
    }
    return [new HookResult({ allow: false }), null];
  }

  /**
   * Creates an {@link OperationContext} and runs {@link OnInteractionHook} hooks in order
   * until one returns a non-nullish {@link QuestionHookResult}.
   *
   * If no hook handles the interaction, returns a denied {@link HookResult} with a
   * descriptive message and `null` response.
   *
   * @param turnContext - Parent {@link TurnContext} for the active turn.
   * @param interactionSpec - Specification of the interactive question(s) asked by the model.
   * @returns A tuple `[result, questionResult, opContext]`.
   */
  async dispatchInteraction(
    turnContext: TurnContext,
    interactionSpec: AskQuestionInteractionSpec,
  ): Promise<[HookResult, QuestionHookResult | null, OperationContext]> {
    const opContext = new OperationContext(turnContext);
    for (const hook of this._onInteractionHooks) {
      const res = await hook.run(opContext, interactionSpec);
      if (res !== null && res !== undefined) {
        return [new HookResult({ allow: true }), res, opContext];
      }
    }
    return [
      new HookResult({
        allow: false,
        message: "No interaction hook handled the request",
      }),
      null,
      opContext,
    ];
  }

  /**
   * Creates an {@link OperationContext} and runs all registered {@link OnCompactionHook} hooks.
   *
   * @param turnContext - Parent {@link TurnContext} for the active turn.
   * @param step - The compaction {@link Step} emitted by the runtime.
   * @returns A promise that resolves once all compaction hooks complete.
   */
  async dispatchCompaction(turnContext: TurnContext, step: Step): Promise<void> {
    const opContext = new OperationContext(turnContext);
    for (const hook of this._onCompactionHooks) {
      await hook.run(opContext, step);
    }
  }

  /**
   * Runs {@link StopHook} hooks in registration order when the agent prepares to stop.
   *
   * Short-circuits on the first hook returning {@link StopDecision.CONTINUE}; otherwise
   * permits stopping with {@link StopDecision.ALLOW_STOP}.
   *
   * @param turnContext - The {@link TurnContext} for the turn about to finish.
   * @param args - Context about the pending stop, including response text and continuation count.
   * @returns The effective {@link StopHookResult}.
   */
  async dispatchStop(turnContext: TurnContext, args: StopArgs): Promise<StopHookResult> {
    for (const hook of this._stopHooks) {
      const res = await hook.run(turnContext, args);
      if (res !== null && res !== undefined && res.decision === StopDecision.CONTINUE) {
        return res;
      }
    }
    return new StopHookResult({ decision: StopDecision.ALLOW_STOP });
  }

  /**
   * Sequentially runs internal {@link _PreStepHook} telemetry hooks before a step executes.
   *
   * @param turnContext - Active {@link TurnContext}.
   * @param step - Trajectory {@link Step} about to be processed.
   * @returns A promise that resolves once all pre-step hooks complete.
   * @internal
   */
  async dispatchPreStep(turnContext: TurnContext, step: Step): Promise<void> {
    for (const hook of this._preStepHooksList) {
      await hook.run(turnContext, step);
    }
  }

  /**
   * Sequentially runs internal {@link _PostStepHook} telemetry hooks after a step completes.
   *
   * @param turnContext - Active {@link TurnContext}.
   * @param step - Completed trajectory {@link Step}.
   * @returns A promise that resolves once all post-step hooks complete.
   * @internal
   */
  async dispatchPostStep(turnContext: TurnContext, step: Step): Promise<void> {
    for (const hook of this._postStepHooksList) {
      await hook.run(turnContext, step);
    }
  }
}
