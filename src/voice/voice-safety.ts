/**
 * Safety classifier for voice-based permission approvals.
 *
 * Implements the documented Antigravity Voice Mode safety rule:
 * destructive actions (e.g. deleting files via `rm`, elevated privileges via
 * `sudo`, force-pushing git remotes, formatting disks, destructive SQL) CANNOT
 * be approved by voice and must be approved on-screen (they may still be
 * denied by voice).
 */

import { BuiltinTools, ToolCall } from "../types.js";

/**
 * Result returned by {@link classifyVoiceApprovalSafety} indicating whether a
 * tool invocation is considered destructive for voice-approval gating.
 */
export interface VoiceApprovalSafetyClassification {
  /** `true` if the action must be approved on-screen rather than by voice. */
  destructive: boolean;
  /** Human-readable explanation populated when `destructive` is `true`. */
  reason?: string;
}

/**
 * Heuristic shell command patterns treated as destructive when executed through
 * `run_command` (file deletion, privilege escalation, force pushes, destructive
 * git resets/cleans, block-device utilities, recursive permission changes,
 * process/host termination, and unbounded destructive SQL).
 */
const DESTRUCTIVE_SHELL_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /(?:^|[\s;&|`(])rm(?:\s|$)/i, reason: "Deletes files using 'rm'" },
  { re: /(?:^|[\s;&|`(])(?:rmdir|unlink|shred|srm)(?:\s|$)/i, reason: "Deletes files or directories" },
  { re: /(?:^|[\s;&|`(])(?:sudo|su|doas|pkexec|runas)(?:\s|$)/i, reason: "Runs with elevated privileges" },
  {
    re: /\bgit\s+push\b[^\n]*(?:--force\b|--force-with-lease\b|\s-f(?:\s|$))/i,
    reason: "Force-pushes to a Git remote",
  },
  {
    re: /\bgit\s+(?:reset\s+--hard|clean\s+[^\n]*-[a-z]*f)/i,
    reason: "Discards uncommitted Git work destructively",
  },
  {
    re: /(?:^|[\s;&|`(])(?:mkfs(?:\.[a-z0-9]+)?|fdisk|parted|dd\s+if=|wipefs)(?:\s|$)/i,
    reason: "Modifies block devices or filesystems",
  },
  {
    re: /(?:^|[\s;&|`(])(?:chmod|chown)\s+[^\n]*-R\b/i,
    reason: "Recursively changes file permissions or ownership",
  },
  {
    re: /(?:^|[\s;&|`(])(?:kill\s+-9|killall|pkill|shutdown|reboot|poweroff)(?:\s|$)/i,
    reason: "Terminates processes or shuts down the host",
  },
  {
    re: /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE|DELETE\s+FROM\b(?![^\n]*\bWHERE\b))/i,
    reason: "Performs destructive database modification",
  },
];

/**
 * Extracts the first non-empty command string from common shell-tool argument
 * keys (`CommandLine`, `command_line`, `command`, `cmd`, `script`).
 */
function extractCommandString(args: Record<string, unknown>): string {
  for (const key of ["CommandLine", "command_line", "command", "cmd", "script"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) {
      return val;
    }
  }
  return "";
}

/**
 * Classifies whether a {@link ToolCall} is destructive and therefore ineligible
 * for spoken voice approval.
 *
 * Inspects shell commands passed to `BuiltinTools.RUN_COMMAND` against
 * destructive command heuristics, and also flags any tool whose name contains
 * `"delete"`, `"destroy"`, `"drop_"`, or `"purge"`.
 *
 * @param toolCall - Tool invocation awaiting permission approval.
 * @returns A {@link VoiceApprovalSafetyClassification} specifying whether
 *   on-screen approval is required and the matching reason when destructive.
 */
export function classifyVoiceApprovalSafety(
  toolCall: ToolCall,
): VoiceApprovalSafetyClassification {
  if (toolCall.name === BuiltinTools.RUN_COMMAND) {
    const cmd = extractCommandString(toolCall.args);
    for (const { re, reason } of DESTRUCTIVE_SHELL_PATTERNS) {
      if (re.test(cmd)) {
        return { destructive: true, reason };
      }
    }
  }

  const lowerName = toolCall.name.toLowerCase();
  if (
    lowerName.includes("delete") ||
    lowerName.includes("destroy") ||
    lowerName.includes("drop_") ||
    lowerName.includes("purge")
  ) {
    return {
      destructive: true,
      reason: `Tool '${toolCall.name}' performs a destructive operation`,
    };
  }

  return { destructive: false };
}
