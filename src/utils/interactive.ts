/**
 * Terminal interactive REPL and human-in-the-loop approval hooks.
 *
 * Port of `google.antigravity.utils.interactive` (v0.1.24).
 */

import readline from "node:readline";
import { Agent } from "../agent.js";
import { AgentConfig } from "../connections/connection.js";
import {
  HookContext,
  OnInteractionHook,
  PreToolCallDecideHook,
} from "../hooks/hooks.js";
import {
  AutoPolicy,
  Decision,
  Policy,
  PolicyOrList,
  askUser,
  auto,
  flattenPolicies,
} from "../hooks/policy.js";
import {
  AgentBehavior,
  AskQuestionInteractionSpec,
  BuiltinTools,
  HookResult,
  QuestionHookResult,
  QuestionResponse,
  Step,
  StepSource,
  StepType,
  ToolCall,
} from "../types.js";

// eslint-disable-next-line no-control-regex
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/**
 * Strips ANSI escape sequences and non-printable control characters from a value
 * before printing untrusted tool names, arguments, or reasons to a terminal.
 *
 * @param text - Arbitrary value to stringify and sanitize.
 * @returns Sanitized terminal-safe string.
 */
export function sanitizeTerminalText(text: unknown): string {
  return String(text).replace(ANSI_CSI_RE, "").replace(CONTROL_CHARS_RE, "");
}

/** Module-level reference to the currently active {@link Spinner} for prompt coordination. */
let activeSpinner: Spinner | null = null;

/**
 * Animated Braille terminal spinner that renders on TTY `stdout` streams and supports
 * global pause/resume coordination while interactive prompts read from `stdin`.
 */
export class Spinner {
  private message: string;
  private running = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  private idx = 0;
  private readonly enabled: boolean;

  /**
   * Creates a new terminal spinner.
   *
   * @param message - Initial status text displayed next to the spinner frame.
   */
  constructor(message = "Thinking...") {
    this.message = message;
    this.enabled = Boolean(process.stdout.isTTY);
  }

  /** Whether the spinner animation interval is currently active. */
  get isRunning(): boolean {
    return this.running;
  }

  /**
   * Updates the status text rendered on subsequent animation frames.
   *
   * @param message - New status message to display.
   */
  update(message: string): void {
    this.message = message;
  }

  /**
   * Registers this instance as the active spinner and starts the TTY animation loop.
   * No-ops if `stdout` is not a TTY or the spinner is already running.
   */
  start(): void {
    activeSpinner = this;
    if (!this.enabled || this.running) return;
    this.running = true;
    this.timer = setInterval(() => {
      if (!this.running) return;
      process.stdout.write(`\r\x1b[K${this.frames[this.idx]} ${this.message}`);
      this.idx = (this.idx + 1) % this.frames.length;
    }, 80);
  }

  /**
   * Temporarily halts the animation timer and clears the current terminal line without
   * relinquishing active-spinner ownership.
   */
  pause(): void {
    if (!this.enabled || !this.running) return;
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    process.stdout.write("\r\x1b[K");
  }

  /**
   * Restarts a paused spinner on TTY streams.
   */
  resume(): void {
    if (!this.enabled || this.running) return;
    this.start();
  }

  /**
   * Stops the spinner, clears the terminal line, and clears the global active reference
   * if this spinner is currently active.
   */
  stop(): void {
    if (activeSpinner === this) activeSpinner = null;
    this.pause();
  }

  /**
   * Returns the globally active spinner instance, if any.
   *
   * @returns The active {@link Spinner}, or `null` when none is registered.
   */
  static getActive(): Spinner | null {
    return activeSpinner;
  }

  /** Pauses the globally active spinner, if one exists. */
  static pauseActive(): void {
    activeSpinner?.pause();
  }

  /** Resumes the globally active spinner, if one exists. */
  static resumeActive(): void {
    activeSpinner?.resume();
  }
}

/**
 * Prompts the user for a single line of input on `stdin`/`stdout`, pausing and
 * resuming any running {@link Spinner} around the read to avoid garbled output.
 *
 * @param prompt - Prompt string written before waiting for input.
 * @returns Promise resolving to the raw line entered by the user.
 */
export async function asyncInput(prompt = ""): Promise<string> {
  const spinner = Spinner.getActive();
  const wasRunning = Boolean(spinner?.isRunning);
  if (wasRunning) spinner!.pause();

  try {
    return await new Promise<string>((resolve) => {
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      rl.question(prompt, (answer) => {
        rl.close();
        resolve(answer);
      });
    });
  } finally {
    if (wasRunning) spinner!.resume();
  }
}

/**
 * Pre-tool-call hook that prompts the user on the terminal to approve or deny
 * every requested tool execution.
 */
export class ToolConfirmationHook extends PreToolCallDecideHook {
  /**
   * Displays the sanitized tool name and arguments and asks the user for `y`/`yes` confirmation.
   *
   * @param _context - Hook execution context (unused).
   * @param data - Pending {@link ToolCall} awaiting approval.
   * @returns {@link HookResult} allowing execution only when the user answers `y` or `yes`.
   */
  async run(_context: HookContext, data: ToolCall): Promise<HookResult> {
    Spinner.pauseActive();
    try {
      console.log(`\nTool execution requested: ${sanitizeTerminalText(data.name)}`);
      if (Object.keys(data.args).length > 0) {
        console.log(`Arguments: ${sanitizeTerminalText(JSON.stringify(data.args))}`);
      }
      const ans = (await asyncInput("Allow execution? (y/n) [n]: ")).trim().toLowerCase();
      if (ans === "y" || ans === "yes") {
        return new HookResult({ allow: true });
      }
      return new HookResult({ allow: false, message: "User denied tool call." });
    } finally {
      Spinner.resumeActive();
    }
  }
}

/**
 * Interactive policy `askUser` callback that displays a sanitized summary of a tool call
 * and policy reason on the terminal and asks for `y`/`yes` approval.
 *
 * @param tc - Pending {@link ToolCall} triggered by a policy rule.
 * @param reason - Optional human-readable explanation of why approval is requested.
 * @returns `true` if the user explicitly approves (`y` or `yes`); otherwise `false`.
 */
export async function askUserHandler(tc: ToolCall, reason = ""): Promise<boolean> {
  Spinner.pauseActive();
  try {
    console.log(`\nPolicy check: Tool execution requested: ${sanitizeTerminalText(tc.name)}`);
    if (reason) {
      console.log(`Reason: ${sanitizeTerminalText(reason)}`);
    }
    if (Object.keys(tc.args).length > 0) {
      console.log(`Arguments: ${sanitizeTerminalText(JSON.stringify(tc.args))}`);
    }
    const ans = (await asyncInput("Allow execution? (y/n) [n]: ")).trim().toLowerCase();
    return ans === "y" || ans === "yes";
  } finally {
    Spinner.resumeActive();
  }
}

/**
 * Interaction hook that renders agent-initiated questions on the terminal and collects
 * multiple-choice selections (by 1-based index, option text, or option ID), freeform
 * text answers, or skipped responses.
 */
export class AskQuestionHook extends OnInteractionHook {
  /**
   * Prompts the user sequentially for each question in `data.questions`.
   *
   * @param _context - Hook execution context (unused).
   * @param data - Specification containing the list of questions and optional choices.
   * @returns {@link QuestionHookResult} containing one {@link QuestionResponse} per question.
   */
  async run(
    _context: HookContext,
    data: AskQuestionInteractionSpec,
  ): Promise<QuestionHookResult> {
    Spinner.pauseActive();
    try {
      const responses: QuestionResponse[] = [];
      for (const q of data.questions) {
        console.log(`\nQuestion: ${q.question}`);
        q.options.forEach((opt, idx) => {
          console.log(`  ${idx + 1}. ${opt.text}`);
        });
        const ans = (await asyncInput("Response: ")).trim();
        if (!ans) {
          responses.push(new QuestionResponse({ skipped: true }));
          continue;
        }
        let matchedId: string | null = null;
        if (q.options.length > 0) {
          const parsedIdx = Number.parseInt(ans, 10) - 1;
          if (!Number.isNaN(parsedIdx) && parsedIdx >= 0 && parsedIdx < q.options.length) {
            matchedId = q.options[parsedIdx]!.id;
          }
          if (!matchedId) {
            const match = q.options.find(
              (o) =>
                o.text.toLowerCase() === ans.toLowerCase() ||
                o.id.toLowerCase() === ans.toLowerCase(),
            );
            if (match) matchedId = match.id;
          }
        }
        if (matchedId) {
          responses.push(new QuestionResponse({ selectedOptionIds: [matchedId] }));
        } else {
          responses.push(new QuestionResponse({ freeformResponse: ans }));
        }
      }
      return new QuestionHookResult({ responses });
    } finally {
      Spinner.resumeActive();
    }
  }
}

/**
 * Flattens and upgrades policies for interactive terminal sessions:
 * - Unconditional `DENY` policies on {@link BuiltinTools.RUN_COMMAND} become `ASK_USER`
 *   policies backed by {@link askUserHandler}.
 * - {@link AutoPolicy} entries without an explicit `askUser` handler are wired to
 *   {@link askUserHandler}.
 *
 * @param policies - Policy list (possibly nested) from an {@link AgentConfig}.
 * @returns Flat array of policies ready for interactive execution.
 */
export function upgradeInteractivePolicies(policies: readonly PolicyOrList[]): Policy[] {
  return flattenPolicies(policies).map((p) => {
    if (
      p.tool === BuiltinTools.RUN_COMMAND &&
      p.decision === Decision.DENY &&
      p.when === null
    ) {
      return askUser(BuiltinTools.RUN_COMMAND, {
        handler: askUserHandler,
        name: p.name || "interactive_confirm",
      });
    }
    if (p instanceof AutoPolicy && p.askUser === null) {
      return auto({
        name: p.name || "auto",
        handler: askUserHandler,
        model: p.model,
      });
    }
    return p;
  });
}

/** Derives a human-readable spinner status label for a streaming {@link Step}, or `null` if unchanged. */
function formatStepSpinnerMessage(step: Step): string | null {
  if (step.type === StepType.TOOL_CALL) {
    if (step.toolCalls.length === 1) {
      return `Running tool '${step.toolCalls[0]!.name}'...`;
    }
    if (step.toolCalls.length > 1) {
      return `Running tools ${step.toolCalls.map((tc) => `'${tc.name}'`).join(", ")}...`;
    }
    return "Running tool...";
  }
  if (step.type === StepType.COMPACTION) {
    return "Compacting context...";
  }
  if (step.source === StepSource.MODEL && step.thinkingDelta) {
    return "Reasoning...";
  }
  return null;
}

/**
 * Starts an interactive multi-turn terminal REPL for an agent configuration.
 *
 * Clones `config` to ensure {@link AskQuestionHook} is registered, policies are upgraded
 * via {@link upgradeInteractivePolicies}, and `capabilities.agentBehavior` is set to
 * {@link AgentBehavior.INTERACTIVE}. Loops reading user prompts until `exit` or `quit`.
 *
 * @param config - Base {@link AgentConfig} used to construct the interactive agent session.
 * @returns Promise that resolves once the user exits the REPL and the agent closes.
 */
export async function runInteractiveLoop(config: AgentConfig): Promise<void> {
  const hooksList = [...config.hooks];
  if (!hooksList.some((h) => h instanceof AskQuestionHook)) {
    hooksList.push(new AskQuestionHook());
  }
  const policiesList = upgradeInteractivePolicies(config.policies);
  const capabilities =
    config.capabilities.agentBehavior !== AgentBehavior.INTERACTIVE
      ? config.capabilities.clone({ agentBehavior: AgentBehavior.INTERACTIVE })
      : config.capabilities;

  const upgraded = config.clone({
    hooks: hooksList,
    policies: policiesList,
    capabilities,
  });

  await Agent.run(upgraded, async (agent) => {
    console.log("Starting interactive loop. Type 'exit' or 'quit' to end.");
    while (true) {
      const userInput = (await asyncInput("User: ")).trim();
      if (!userInput) continue;
      if (userInput.toLowerCase() === "exit" || userInput.toLowerCase() === "quit") {
        console.log("Goodbye!");
        break;
      }

      await agent.conversation.send(userInput);
      const spinner = new Spinner();
      spinner.start();
      let finalContent = "";
      try {
        for await (const step of agent.conversation.receiveSteps()) {
          const msg = formatStepSpinnerMessage(step);
          if (msg) spinner.update(msg);
          if (step.isCompleteResponse) {
            finalContent = step.content;
            break;
          }
        }
      } finally {
        spinner.stop();
      }
      if (finalContent) {
        console.log(`Agent: ${finalContent}`);
      }
    }
  });
}
