/**
 * Converters between localharness wire enum values and SDK enums.
 *
 * Port of `google.antigravity.connections.local.proto_converters` (v0.1.24).
 */

import { StopReason } from "../../types.js";

/** Maps both prefixed and unprefixed wire stop-reason strings to SDK {@link StopReason} values. */
const STOP_REASON_STRING_MAP: Record<string, StopReason> = {
  STOP_REASON_MAX_MODEL_CALLS_EXCEEDED: StopReason.MAX_MODEL_CALLS_EXCEEDED,
  STOP_REASON_MAX_TOOL_CALLS_EXCEEDED: StopReason.MAX_TOOL_CALLS_EXCEEDED,
  STOP_REASON_MAX_INPUT_TOKENS_EXCEEDED: StopReason.MAX_INPUT_TOKENS_EXCEEDED,
  STOP_REASON_MAX_OUTPUT_TOKENS_EXCEEDED: StopReason.MAX_OUTPUT_TOKENS_EXCEEDED,
  STOP_REASON_MAX_TOTAL_TOKENS_EXCEEDED: StopReason.MAX_TOTAL_TOKENS_EXCEEDED,
  STOP_REASON_QUOTA_EXHAUSTED: StopReason.QUOTA_EXHAUSTED,
  MAX_MODEL_CALLS_EXCEEDED: StopReason.MAX_MODEL_CALLS_EXCEEDED,
  MAX_TOOL_CALLS_EXCEEDED: StopReason.MAX_TOOL_CALLS_EXCEEDED,
  MAX_INPUT_TOKENS_EXCEEDED: StopReason.MAX_INPUT_TOKENS_EXCEEDED,
  MAX_OUTPUT_TOKENS_EXCEEDED: StopReason.MAX_OUTPUT_TOKENS_EXCEEDED,
  MAX_TOTAL_TOKENS_EXCEEDED: StopReason.MAX_TOTAL_TOKENS_EXCEEDED,
  QUOTA_EXHAUSTED: StopReason.QUOTA_EXHAUSTED,
};

/** Maps numeric protobuf enum ordinals to SDK {@link StopReason} values. */
const STOP_REASON_INT_MAP: Record<number, StopReason> = {
  1: StopReason.MAX_MODEL_CALLS_EXCEEDED,
  2: StopReason.MAX_TOOL_CALLS_EXCEEDED,
  3: StopReason.MAX_INPUT_TOKENS_EXCEEDED,
  4: StopReason.MAX_OUTPUT_TOKENS_EXCEEDED,
  5: StopReason.MAX_TOTAL_TOKENS_EXCEEDED,
  6: StopReason.QUOTA_EXHAUSTED,
};

/**
 * Parses a wire-format stop reason (protobuf enum string or integer ordinal) into an SDK {@link StopReason}.
 *
 * @param reason - Raw stop reason from a wire payload, or `null`/`undefined`.
 * @returns Corresponding {@link StopReason}, or {@link StopReason.UNSPECIFIED} when unrecognized or absent.
 */
export function parseStopReason(reason: string | number | null | undefined): StopReason {
  if (typeof reason === "number") {
    return STOP_REASON_INT_MAP[reason] ?? StopReason.UNSPECIFIED;
  }
  if (typeof reason === "string") {
    return STOP_REASON_STRING_MAP[reason] ?? StopReason.UNSPECIFIED;
  }
  return StopReason.UNSPECIFIED;
}
