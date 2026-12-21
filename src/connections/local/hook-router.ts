/**
 * Routes `CallHookRequest` messages from `localharness` to `HookRunner` and
 * sends `CallHookResponse` events back over the WebSocket.
 *
 * Port of `google.antigravity.connections.local.hook_router` (v0.1.24).
 */

import { HookRunner } from "../../hooks/hook-runner.js";
import { OperationContext, TurnContext } from "../../hooks/hooks.js";
import {
  BuiltinSlashCommandName,
  Content,
  ContentPrimitive,
  SlashCommand,
  Step,
  StepSource,
  StepStatus,
  StepTarget,
  StepType,
  StopArgs,
  StopDecision,
  ToolCall,
  ToolExecutionError,
  ToolResult,
  fromBytes,
} from "../../types.js";
import { toStruct } from "../struct-converter.js";
import {
  PROTO_FIELD_TO_SDK_NAME,
  makeStepId,
  normalizePathArguments,
} from "./local-connection-config.js";
import { parseStopReason } from "./proto-converters.js";
import type {
  WireCallHookRequest,
  WireCallHookResponse,
  WireInputEvent,
  WireLifecycleHook,
  WireUserInput,
} from "./proto-wire.js";

/** Maps numeric protobuf `LifecycleHook` enum ordinals to their canonical ProtoJSON names. */
const HOOK_INT_TO_NAME: Record<number, WireLifecycleHook> = {
  1: "LIFECYCLE_HOOK_ON_SESSION_START",
  2: "LIFECYCLE_HOOK_ON_SESSION_END",
  3: "LIFECYCLE_HOOK_PRE_TURN",
  4: "LIFECYCLE_HOOK_POST_TURN",
  5: "LIFECYCLE_HOOK_PRE_TOOL",
  6: "LIFECYCLE_HOOK_POST_TOOL",
  7: "LIFECYCLE_HOOK_ON_TOOL_ERROR",
  8: "LIFECYCLE_HOOK_ON_COMPACTION",
  9: "LIFECYCLE_HOOK_STOP",
};

/** Normalizes a wire lifecycle hook identifier (string or numeric ordinal) to a {@link WireLifecycleHook}. */
function normalizeHookType(t: WireLifecycleHook | number | undefined): WireLifecycleHook {
  if (typeof t === "number") {
    return HOOK_INT_TO_NAME[t] ?? "LIFECYCLE_HOOK_UNSPECIFIED";
  }
  return t ?? "LIFECYCLE_HOOK_UNSPECIFIED";
}

/**
 * Unmarshals a ProtoJSON {@link WireUserInput} payload into SDK {@link Content}.
 *
 * Text parts, `/plan` slash commands, and recognized base64-encoded media attachments
 * are preserved; unrecognized media MIME types are skipped without throwing.
 *
 * @param ui - Wire user-input message from a `PRE_TURN` hook request, or `undefined`.
 * @returns Empty string if no parts are decoded, a single {@link ContentPrimitive} for one part, or an array of primitives.
 */
export function fromProtoUserInput(ui: WireUserInput | undefined): Content {
  const parts = ui?.parts ?? [];
  const contentList: ContentPrimitive[] = [];
  for (const part of parts) {
    if (part.text !== undefined) {
      contentList.push(part.text);
    } else if (part.slashCommand || part.slash_command) {
      const name = (part.slashCommand ?? part.slash_command)!.name;
      if (name === BuiltinSlashCommandName.PLAN) {
        contentList.push(new SlashCommand({ name: BuiltinSlashCommandName.PLAN }));
      }
    } else if (part.media) {
      const mime = part.media.mimeType ?? part.media.mime_type ?? "";
      const data = part.media.data ? Buffer.from(part.media.data, "base64") : Buffer.alloc(0);
      try {
        contentList.push(fromBytes(data, mime, part.media.description ?? null));
      } catch {
        // Ignore unrecognized media MIME types during hook unmarshaling
      }
    }
  }
  if (contentList.length === 0) return "";
  if (contentList.length === 1) return contentList[0]!;
  return contentList;
}

/**
 * Routes harness-initiated `CallHookRequest` lifecycle events to an SDK {@link HookRunner}
 * and sends the corresponding `CallHookResponse` back over the localharness transport.
 */
export class HookRouter {
  private readonly hookRunner: HookRunner;
  private readonly sendEvent: (event: WireInputEvent) => Promise<void>;
  private readonly extractResult?: (toolName: string, resultStr: string) => unknown;
  private _currentTurnContext: TurnContext | null = null;

  /**
   * Creates a new `HookRouter`.
   *
   * @param hookRunner - Runner responsible for invoking registered SDK lifecycle hooks.
   * @param eventSender - Transport callback used to send `callHookResponse` input events to `localharness`.
   * @param resultExtractor - Optional parser that converts raw tool output strings into typed SDK tool results for `POST_TOOL` hooks.
   */
  constructor(
    hookRunner: HookRunner,
    eventSender: (event: WireInputEvent) => Promise<void>,
    resultExtractor?: (toolName: string, resultStr: string) => unknown,
  ) {
    this.hookRunner = hookRunner;
    this.sendEvent = eventSender;
    this.extractResult = resultExtractor;
  }

  /**
   * The active {@link TurnContext} created during the most recent `PRE_TURN` hook,
   * or `null` when no turn is in flight.
   */
  get currentTurnContext(): TurnContext | null {
    return this._currentTurnContext;
  }

  /** Returns the active turn context, or synthesizes a fresh one bound to the session context. */
  private getOrCreateTurnContext(): TurnContext {
    return this._currentTurnContext ?? new TurnContext(this.hookRunner.sessionContext);
  }

  /**
   * Dispatches a single {@link WireCallHookRequest} to the matching {@link HookRunner} method
   * and transmits a {@link WireCallHookResponse} back to the harness.
   *
   * Any exception thrown by user hook code is caught and returned in `errorMessage`
   * so the harness never hangs waiting for a response.
   *
   * @param req - Incoming lifecycle hook request from `localharness`.
   */
  async handle(req: WireCallHookRequest): Promise<void> {
    const requestId = req.requestId ?? req.request_id ?? "";
    const hookType = normalizeHookType(req.type);
    const resp: WireCallHookResponse = { requestId };

    try {
      switch (hookType) {
        case "LIFECYCLE_HOOK_ON_SESSION_START":
          await this.hookRunner.dispatchSessionStart();
          resp.emptyResult = {};
          break;

        case "LIFECYCLE_HOOK_ON_SESSION_END":
          await this.hookRunner.dispatchSessionEnd();
          resp.emptyResult = {};
          break;

        case "LIFECYCLE_HOOK_PRE_TURN": {
          const pta = req.preTurnArgs ?? req.pre_turn_args;
          const userInput = fromProtoUserInput(pta?.userInput ?? pta?.user_input);
          const [res, turnContext] = await this.hookRunner.dispatchPreTurn(userInput);
          this._currentTurnContext = turnContext;
          if (!res || res.allow) {
            resp.preTurnResult = { decision: "ALLOW" };
          } else {
            resp.preTurnResult = {
              decision: "DENY",
              reason: res.message || "",
            };
          }
          break;
        }

        case "LIFECYCLE_HOOK_POST_TURN": {
          const pta = req.postTurnArgs ?? req.post_turn_args;
          const responseText = pta?.responseText ?? pta?.response_text ?? "";
          const turnCtx = this.getOrCreateTurnContext();
          await this.hookRunner.dispatchPostTurn(turnCtx, responseText);
          this._currentTurnContext = null;
          resp.emptyResult = {};
          break;
        }

        case "LIFECYCLE_HOOK_PRE_TOOL": {
          const pta = req.preToolArgs ?? req.pre_tool_args;
          let toolName = "";
          let args: Record<string, unknown> = {};
          let serverName: string | null = null;
          let callId: string | null = null;
          let stepId: string | null = null;
          let canonicalPath: string | null = null;

          if (pta) {
            const rawTool = pta.toolName ?? pta.tool_name ?? "";
            toolName = PROTO_FIELD_TO_SDK_NAME[rawTool] ?? rawTool;
            const argsJson = pta.argumentsJson ?? pta.arguments_json;
            if (argsJson) {
              args = JSON.parse(argsJson) as Record<string, unknown>;
            }
            serverName = pta.serverName ?? pta.server_name ?? null;
            callId = pta.callId ?? pta.call_id ?? null;
            const trajId = pta.trajectoryId ?? pta.trajectory_id ?? "";
            const stepIdx = pta.stepIndex ?? pta.step_index;
            if (trajId || stepIdx !== undefined) {
              stepId = makeStepId(trajId, stepIdx ?? 0);
            }
            canonicalPath = normalizePathArguments(args);
          }

          const tc = new ToolCall({
            name: toolName,
            args,
            id: callId,
            stepId,
            serverName,
            canonicalPath,
          });
          const turnCtx = this.getOrCreateTurnContext();
          const [result] = await this.hookRunner.dispatchPreToolCall(turnCtx, tc);
          if (result.allow) {
            resp.preToolResult = {
              decision: "ALLOW",
              ...(result.modifiedArgs !== null
                ? { modifiedArgs: toStruct(result.modifiedArgs) }
                : {}),
            };
          } else {
            resp.preToolResult = {
              decision: "DENY",
              reason: result.message || "",
            };
          }
          break;
        }

        case "LIFECYCLE_HOOK_POST_TOOL": {
          const pta = req.postToolArgs ?? req.post_tool_args;
          let toolName = "";
          let serverName: string | null = null;
          let callId: string | null = null;
          let stepId: string | null = null;
          let resultVal: unknown = null;
          let errorStr = "";

          if (pta) {
            const rawTool = pta.toolName ?? pta.tool_name ?? "";
            toolName = PROTO_FIELD_TO_SDK_NAME[rawTool] ?? rawTool;
            serverName = pta.serverName ?? pta.server_name ?? null;
            callId = pta.callId ?? pta.call_id ?? null;
            const trajId = pta.trajectoryId ?? pta.trajectory_id ?? "";
            const stepIdx = pta.stepIndex ?? pta.step_index;
            if (trajId || stepIdx !== undefined) {
              stepId = makeStepId(trajId, stepIdx ?? 0);
            }
            errorStr = pta.error ?? "";
            resultVal = !errorStr ? (pta.result ?? null) : null;
            if (this.extractResult && !errorStr && pta.result) {
              const extracted = this.extractResult(toolName, pta.result);
              if (extracted !== null && extracted !== undefined) {
                resultVal = extracted;
              }
            }
          }

          const toolResult = new ToolResult({
            name: toolName,
            id: callId,
            stepId,
            serverName,
            result: resultVal,
            error: errorStr || null,
          });
          const opCtx = new OperationContext(this.getOrCreateTurnContext());
          await this.hookRunner.dispatchPostToolCall(opCtx, toolResult);
          resp.emptyResult = {};
          break;
        }

        case "LIFECYCLE_HOOK_ON_TOOL_ERROR": {
          const ote = req.onToolErrorArgs ?? req.on_tool_error_args;
          const errorMessage = ote?.errorMessage ?? ote?.error_message ?? "Tool failed";
          const rawTool = ote?.toolName ?? ote?.tool_name ?? "";
          const toolName = PROTO_FIELD_TO_SDK_NAME[rawTool] ?? rawTool;
          const serverName = ote?.serverName ?? ote?.server_name ?? null;
          const callId = ote?.callId ?? ote?.call_id ?? null;
          const trajId = ote?.trajectoryId ?? ote?.trajectory_id ?? "";
          const stepIdx = ote?.stepIndex ?? ote?.step_index;
          const stepId =
            trajId || stepIdx !== undefined ? makeStepId(trajId, stepIdx ?? 0) : null;

          const err = new ToolExecutionError(errorMessage, toolName, {
            serverName,
            callId,
            stepId,
          });
          const opCtx = new OperationContext(this.getOrCreateTurnContext());
          const [hookRes, recoveryVal] = await this.hookRunner.dispatchOnToolError(opCtx, err);
          if (hookRes.allow && typeof recoveryVal === "string" && recoveryVal.trim()) {
            resp.onToolErrorResult = { customErrorMessage: recoveryVal.trim() };
          } else {
            resp.emptyResult = {};
          }
          break;
        }

        case "LIFECYCLE_HOOK_ON_COMPACTION": {
          const args = req.onCompactionArgs ?? req.on_compaction_args;
          const trajId = args?.trajectoryId ?? args?.trajectory_id ?? "";
          const stepIdx = args?.stepIndex ?? args?.step_index ?? 0;
          const stepObj = new Step({
            id: makeStepId(trajId, stepIdx),
            type: StepType.COMPACTION,
            status: StepStatus.DONE,
            source: StepSource.SYSTEM,
            target: StepTarget.USER,
            content: args?.summary || "Context compaction",
            trajectoryId: trajId,
            stepIndex: stepIdx,
          });
          await this.hookRunner.dispatchCompaction(this.getOrCreateTurnContext(), stepObj);
          resp.emptyResult = {};
          break;
        }

        case "LIFECYCLE_HOOK_STOP": {
          const sa = req.stopArgs ?? req.stop_args;
          const stopArgs = new StopArgs({
            responseText: sa?.responseText ?? sa?.response_text ?? "",
            trajectoryId: sa?.trajectoryId ?? sa?.trajectory_id ?? "",
            continuationCount: sa?.continuationCount ?? sa?.continuation_count ?? 0,
            stopReason: parseStopReason(sa?.stopReason ?? sa?.stop_reason),
            errorMessage: sa?.errorMessage ?? sa?.error_message ?? "",
          });
          const turnCtx = this.getOrCreateTurnContext();
          const result = await this.hookRunner.dispatchStop(turnCtx, stopArgs);
          if (result.decision === StopDecision.CONTINUE) {
            this._currentTurnContext = turnCtx;
            resp.stopResult = {
              decision: "CONTINUE",
              reason: result.reason.trim(),
            };
          } else {
            this._currentTurnContext = null;
            resp.stopResult = { decision: "ALLOW_STOP" };
          }
          break;
        }

        default:
          resp.emptyResult = {};
          break;
      }
    } catch (err) {
      resp.errorMessage = `Hook failed: ${err instanceof Error ? err.message : String(err)}`;
    }

    await this.sendEvent({ callHookResponse: resp });
  }
}
