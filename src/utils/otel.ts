/**
 * OpenTelemetry tracing hooks for Google Antigravity TypeScript SDK.
 *
 * Uses a minimal structural Tracer/Span interface compatible with
 * `@opentelemetry/api` (no hard runtime dependency required; callers can pass
 * `trace.getTracer("google-antigravity-sdk")` directly or provide any compatible tracer).
 *
 * Port of `google.antigravity.utils.otel` (v0.1.24).
 */

import {
  Hook,
  HookContext,
  OnSessionEndHook,
  OnSessionStartHook,
  OnToolErrorHook,
  OperationContext,
  PostToolCallHook,
  PostTurnHook,
  PreToolCallDecideHook,
  PreTurnHook,
  SessionContext,
  TurnContext,
  _PostStepHook,
  _PreStepHook,
} from "../hooks/hooks.js";
import {
  BuiltinTools,
  Content,
  HookResult,
  Step,
  StepStatus,
  ToolCall,
  ToolResult,
} from "../types.js";

/**
 * Minimal structural OpenTelemetry span interface compatible with `@opentelemetry/api` `Span`.
 */
export interface OTelSpanLike {
  /**
   * Attaches a scalar attribute to the span.
   *
   * @param key - Attribute name (for example, `gen_ai.operation.name`).
   * @param value - Scalar attribute value.
   */
  setAttribute(key: string, value: string | number | boolean): void;
  /**
   * Sets the completion status of the span.
   *
   * @param status - Status object with numeric OTel `SpanStatusCode` and optional message.
   */
  setStatus?(status: { code: number; message?: string }): void;
  /**
   * Records an exception event on the span.
   *
   * @param exception - Error instance raised during the span's execution.
   */
  recordException?(exception: Error): void;
  /**
   * Reports whether the span is still open and recording telemetry.
   *
   * @returns `true` while the span has not yet ended.
   */
  isRecording?(): boolean;
  /** Finalizes the span and exports it to the configured span processor. */
  end(): void;
}

/**
 * Minimal structural OpenTelemetry tracer interface compatible with `@opentelemetry/api` `Tracer`.
 */
export interface OTelTracerLike {
  /**
   * Creates and starts a new span, optionally parented to an existing span.
   *
   * @param name - Span display name.
   * @param options - Optional parent span reference and initial attributes.
   * @returns Started {@link OTelSpanLike} instance.
   */
  startSpan(
    name: string,
    options?: { parentSpan?: OTelSpanLike | null; attributes?: Record<string, string | number | boolean> },
  ): OTelSpanLike;
}

const STATUS_ERROR_CODE = 2; // OpenTelemetry SpanStatusCode.ERROR

/** Creates an in-memory no-op span used when no external OpenTelemetry tracer is supplied. */
function createNoopSpan(): OTelSpanLike {
  let recording = true;
  return {
    setAttribute() {},
    setStatus() {},
    recordException() {},
    isRecording() {
      return recording;
    },
    end() {
      recording = false;
    },
  };
}

/** Default no-op tracer used when callers omit a custom {@link OTelTracerLike}. */
const DEFAULT_NOOP_TRACER: OTelTracerLike = {
  startSpan() {
    return createNoopSpan();
  },
};

/** Type guard verifying that a span exists and is still recording. */
function isSpanRecording(span: OTelSpanLike | null | undefined): span is OTelSpanLike {
  if (!span) return false;
  return span.isRecording ? span.isRecording() : true;
}

/** Extracts a step's trajectory ID from `step.trajectoryId`, falling back to parsing `step.id`. */
function getTrajectoryId(step: Step): string {
  if (step.trajectoryId) return step.trajectoryId;
  const parts = step.id.split(":");
  return parts.length >= 2 ? parts.slice(0, -1).join(":") : "";
}

/** Builds the state-store key tracking the currently active step span for a trajectory. */
function activeStepSpanKey(trajId: string): string {
  return `active_step_span_${trajId.replace(/:/g, "_")}`;
}

/** Builds the state-store key tracking the parent `invoke_agent` span for a subagent trajectory. */
function subagentSpanKey(trajId: string): string {
  return `subagent_span_${trajId.replace(/:/g, "_")}`;
}

/** Builds the state-store key tracking a specific `(trajectoryId, stepIndex)` span. */
function stepSpanKey(trajId: string, stepIndex: number): string {
  return `step_span_${trajId.replace(/:/g, "_")}_${stepIndex}`;
}

/**
 * Session-start hook that opens the root `antigravity.session` span and stores it
 * in hook state under `"session_span"`.
 */
export class OTelSessionStartHook extends OnSessionStartHook {
  /**
   * Creates an `OTelSessionStartHook`.
   *
   * @param tracer - Tracer used to start the session span.
   */
  constructor(private readonly tracer: OTelTracerLike = DEFAULT_NOOP_TRACER) {
    super();
  }
  /**
   * Starts the `antigravity.session` span and records it on `context`.
   *
   * @param context - Session-scoped hook context.
   * @param _data - Unused session-start payload (`null`).
   */
  async run(context: HookContext, _data: null): Promise<void> {
    const span = this.tracer.startSpan("antigravity.session");
    context.setState("session_span", span);
  }
}

/**
 * Session-end hook that closes the recording `antigravity.session` span stored on context.
 */
export class OTelSessionEndHook extends OnSessionEndHook {
  /**
   * Ends `"session_span"` if it is still recording.
   *
   * @param context - Session-scoped hook context.
   * @param _data - Unused session-end payload (`null`).
   */
  async run(context: HookContext, _data: null): Promise<void> {
    const span = context.getState<OTelSpanLike | null>("session_span", null);
    if (isSpanRecording(span)) {
      span.end();
    }
  }
}

/**
 * Pre-turn hook that opens a `gen_ai` `invoke_agent <agentName>` span parented to the
 * session span and saves it under `"turn_span"`.
 */
export class OTelPreTurnHook extends PreTurnHook {
  /**
   * Creates an `OTelPreTurnHook`.
   *
   * @param agentName - Logical agent name recorded on `gen_ai.agent.name` and the span title.
   * @param tracer - Tracer used to start turn spans.
   */
  constructor(
    private readonly agentName = "Antigravity",
    private readonly tracer: OTelTracerLike = DEFAULT_NOOP_TRACER,
  ) {
    super();
  }

  /**
   * Starts the turn span and allows turn execution to proceed.
   *
   * @param context - Turn-scoped hook context.
   * @param _data - User turn input content (unused).
   * @returns Allowing {@link HookResult}.
   */
  async run(context: HookContext, _data: Content): Promise<HookResult> {
    const sessionSpan = context.getState<OTelSpanLike | null>("session_span", null);
    const span = this.tracer.startSpan(`invoke_agent ${this.agentName}`, {
      parentSpan: sessionSpan,
    });
    span.setAttribute("gen_ai.operation.name", "invoke_agent");
    span.setAttribute("gen_ai.agent.name", this.agentName);
    context.setState("turn_span", span);
    return new HookResult({ allow: true });
  }
}

/**
 * Post-turn hook that cleans up any still-open main step or tool spans and ends `"turn_span"`.
 */
export class OTelPostTurnHook extends PostTurnHook {
  /**
   * Closes dangling step/tool spans and ends the turn span.
   *
   * @param context - Turn-scoped hook context.
   * @param _data - Final response text (unused).
   */
  async run(context: HookContext, _data: string): Promise<void> {
    const mainTrajId = context.getState<string | null>("main_trajectory_id", null);
    if (mainTrajId) {
      const key = activeStepSpanKey(mainTrajId);
      const stepSpan = context.getState<OTelSpanLike | null>(key, null);
      if (isSpanRecording(stepSpan)) {
        stepSpan.end();
        context.setState(key, null);
      }
      if (context.getState("current_active_step_span") === stepSpan) {
        context.setState("current_active_step_span", null);
      }
    }

    const toolSpan = context.getState<OTelSpanLike | null>("active_tool_span", null);
    if (isSpanRecording(toolSpan)) {
      toolSpan.end();
      context.setState("active_tool_span", null);
    }

    const turnSpan = context.getState<OTelSpanLike | null>("turn_span", null);
    if (isSpanRecording(turnSpan)) {
      turnSpan.end();
    }
  }
}

/**
 * Internal pre-step hook that starts `antigravity.step.<stepIndex>` spans under either
 * the main `"turn_span"` or an automatically created subagent `invoke_agent` span.
 */
export class OTelPreStepHook extends _PreStepHook {
  /**
   * Creates an `OTelPreStepHook`.
   *
   * @param tracer - Tracer used to start step and subagent spans.
   */
  constructor(private readonly tracer: OTelTracerLike = DEFAULT_NOOP_TRACER) {
    super();
  }

  /**
   * Closes any previous active step span on the same trajectory, lazily creates a
   * subagent span when `data` belongs to a child trajectory, and starts the new step span.
   *
   * @param context - Turn-scoped hook context.
   * @param data - Incoming {@link Step} entering execution.
   */
  async run(context: HookContext, data: Step): Promise<void> {
    const trajectoryId = getTrajectoryId(data);
    let mainTrajId = context.getState<string | null>("main_trajectory_id", null);
    if (trajectoryId && !mainTrajId) {
      context.setState("main_trajectory_id", trajectoryId);
      mainTrajId = trajectoryId;
    }

    if (trajectoryId) {
      const activeKey = activeStepSpanKey(trajectoryId);
      const prevSpan = context.getState<OTelSpanLike | null>(activeKey, null);
      if (isSpanRecording(prevSpan)) {
        prevSpan.end();
        context.setState(activeKey, null);
        if (context.getState("current_active_step_span") === prevSpan) {
          context.setState("current_active_step_span", null);
        }
      }
    }

    const isMain = trajectoryId === mainTrajId;
    let parentSpan: OTelSpanLike | null = null;
    if (isMain) {
      parentSpan = context.getState<OTelSpanLike | null>("turn_span", null);
    } else {
      const subKey = subagentSpanKey(trajectoryId);
      let subSpan = context.getState<OTelSpanLike | null>(subKey, null);
      if (!subSpan) {
        const namesMap = context.getState<Record<string, string>>("subagent_names", {});
        let subName = namesMap[trajectoryId];
        if (!subName) {
          const queue = context.getState<string[]>("pending_subagent_names", []);
          subName = queue.shift() ?? "subagent";
          context.setState("pending_subagent_names", queue);
          namesMap[trajectoryId] = subName;
          context.setState("subagent_names", namesMap);
        }
        const turnSpan = context.getState<OTelSpanLike | null>("turn_span", null);
        subSpan = this.tracer.startSpan(`invoke_agent ${subName}`, { parentSpan: turnSpan });
        subSpan.setAttribute("gen_ai.operation.name", "invoke_agent");
        subSpan.setAttribute("gen_ai.agent.name", subName);
        subSpan.setAttribute("antigravity.subagent.trajectory_id", trajectoryId);
        context.setState(subKey, subSpan);
      }
      parentSpan = subSpan;
    }

    const span = this.tracer.startSpan(`antigravity.step.${data.stepIndex}`, { parentSpan });
    span.setAttribute("antigravity.step.index", data.stepIndex);
    span.setAttribute("antigravity.step.trajectory_id", trajectoryId);

    context.setState(stepSpanKey(trajectoryId, data.stepIndex), span);
    if (trajectoryId) {
      context.setState(activeStepSpanKey(trajectoryId), span);
    }
    if (isMain) {
      context.setState("current_active_step_span", span);
    }
  }
}

/**
 * Internal post-step hook that annotates step type/status/error metadata and closes
 * the step span (plus any dangling tool span).
 */
export class OTelPostStepHook extends _PostStepHook {
  /**
   * Finalizes the span associated with `data` and clears active-step pointers in state.
   *
   * @param context - Turn-scoped hook context.
   * @param data - Completed or errored {@link Step}.
   */
  async run(context: HookContext, data: Step): Promise<void> {
    const trajectoryId = getTrajectoryId(data);

    const toolSpan = context.getState<OTelSpanLike | null>("active_tool_span", null);
    if (isSpanRecording(toolSpan)) {
      toolSpan.end();
      context.setState("active_tool_span", null);
    }

    const sKey = stepSpanKey(trajectoryId, data.stepIndex);
    const span = context.getState<OTelSpanLike | null>(sKey, null);
    if (span) {
      if (isSpanRecording(span)) {
        span.setAttribute("antigravity.step.type", data.type);
        span.setAttribute("antigravity.step.status", data.status);
        if (data.status === StepStatus.ERROR) {
          span.setStatus?.({ code: STATUS_ERROR_CODE, message: data.error });
        }
        span.end();
      }
      context.setState(sKey, null);
      if (trajectoryId && context.getState(activeStepSpanKey(trajectoryId)) === span) {
        context.setState(activeStepSpanKey(trajectoryId), null);
      }
      if (context.getState("current_active_step_span") === span) {
        context.setState("current_active_step_span", null);
      }
    }
  }
}

/**
 * Pre-tool-call hook that starts a `gen_ai` `execute_tool <name>` span parented to
 * the active step span and queues subagent display names for `invoke_subagent` calls.
 */
export class OTelPreToolCallHook extends PreToolCallDecideHook {
  /**
   * Creates an `OTelPreToolCallHook`.
   *
   * @param tracer - Tracer used to start tool execution spans.
   */
  constructor(private readonly tracer: OTelTracerLike = DEFAULT_NOOP_TRACER) {
    super();
  }

  /**
   * Starts the tool execution span, records it under `"active_tool_span"`, and allows execution.
   *
   * @param context - Operation- or turn-scoped hook context.
   * @param data - Pending {@link ToolCall} being traced.
   * @returns Allowing {@link HookResult}.
   */
  async run(context: HookContext, data: ToolCall): Promise<HookResult> {
    if (data.name === BuiltinTools.INVOKE_SUBAGENT && context.parent) {
      const subName = String(data.args.TypeName ?? data.args.Role ?? "subagent");
      const queue = context.parent.getState<string[]>("pending_subagent_names", []);
      queue.push(subName);
      context.parent.setState("pending_subagent_names", queue);
    }

    let stepSpan: OTelSpanLike | null = null;
    if (data.id) {
      const parts = data.id.split(":");
      if (parts.length >= 2) {
        const trajId = parts.slice(0, -1).join(":");
        stepSpan = context.getState<OTelSpanLike | null>(activeStepSpanKey(trajId), null);
      }
    }
    if (!stepSpan) {
      stepSpan = context.getState<OTelSpanLike | null>("current_active_step_span", null);
    }

    const span = this.tracer.startSpan(`execute_tool ${data.name}`, { parentSpan: stepSpan });
    span.setAttribute("gen_ai.operation.name", "execute_tool");
    span.setAttribute("gen_ai.tool.name", data.name);

    if (context.parent) {
      context.parent.setState("active_tool_span", span);
    }
    context.setState("active_tool_span", span);
    return new HookResult({ allow: true });
  }
}

/**
 * Post-tool-call hook that ends `"active_tool_span"` and, for `invoke_subagent` results,
 * closes any remaining active step and subagent spans for that child trajectory.
 */
export class OTelPostToolCallHook extends PostToolCallHook {
  /**
   * Ends the active tool span (and associated subagent spans when applicable) and clears state.
   *
   * @param context - Operation-scoped hook context.
   * @param data - Completed {@link ToolResult}.
   */
  async run(context: HookContext, data: ToolResult): Promise<void> {
    if (data.name === BuiltinTools.INVOKE_SUBAGENT) {
      const subTrajId = context.getState<string | null>("trajectory_id", null);
      if (subTrajId) {
        const stepSpan = context.getState<OTelSpanLike | null>(activeStepSpanKey(subTrajId), null);
        if (isSpanRecording(stepSpan)) {
          stepSpan.end();
          context.setState(activeStepSpanKey(subTrajId), null);
        }
        const subSpan = context.getState<OTelSpanLike | null>(subagentSpanKey(subTrajId), null);
        if (isSpanRecording(subSpan)) {
          subSpan.end();
          context.setState(subagentSpanKey(subTrajId), null);
        }
      }
    }

    const span = context.getState<OTelSpanLike | null>("active_tool_span", null);
    if (isSpanRecording(span)) {
      span.end();
    }
    if (context.parent) {
      context.parent.setState("active_tool_span", null);
    }
    context.setState("active_tool_span", null);
  }
}

/**
 * Tool-error hook that records the exception on `"active_tool_span"`, marks its status
 * as `ERROR`, ends the span, and returns `null` so normal error propagation continues.
 */
export class OTelOnToolErrorHook extends OnToolErrorHook {
  /**
   * Records `data` on the active tool span and closes it without overriding the error message.
   *
   * @param context - Operation-scoped hook context.
   * @param data - Error raised during tool execution.
   * @returns Always `null` (does not supply a custom recovery message).
   */
  async run(context: HookContext, data: Error): Promise<null> {
    const span = context.getState<OTelSpanLike | null>("active_tool_span", null);
    if (isSpanRecording(span)) {
      span.recordException?.(data);
      span.setStatus?.({ code: STATUS_ERROR_CODE, message: data.message });
      span.end();
    }
    if (context.parent) {
      context.parent.setState("active_tool_span", null);
    }
    context.setState("active_tool_span", null);
    return null;
  }
}

/**
 * Creates the full suite of OpenTelemetry tracing hooks covering sessions, turns,
 * steps, subagents, tool executions, and tool errors.
 *
 * @param agentName - Agent display name recorded in `invoke_agent` spans.
 * @param tracer - Optional {@link OTelTracerLike} instance; defaults to a no-op tracer.
 * @returns Array of {@link Hook} instances ready to pass to `AgentConfig.hooks`.
 */
export function getOtelHooks(
  agentName = "Antigravity",
  tracer: OTelTracerLike = DEFAULT_NOOP_TRACER,
): Hook[] {
  return [
    new OTelSessionStartHook(tracer),
    new OTelSessionEndHook(),
    new OTelPreTurnHook(agentName, tracer),
    new OTelPostTurnHook(),
    new OTelPreStepHook(tracer),
    new OTelPostStepHook(),
    new OTelPreToolCallHook(tracer),
    new OTelPostToolCallHook(),
    new OTelOnToolErrorHook(),
  ];
}

/** Re-exported hook context types commonly paired with OpenTelemetry hooks. */
export type { OperationContext, SessionContext, TurnContext };
