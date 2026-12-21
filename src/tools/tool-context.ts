/**
 * Conversation-aware state context injected into custom in-process tools.
 *
 * Port of `google.antigravity.tools.tool_context` (v0.1.24).
 *
 * @module tools/tool-context
 */

import { StateStore } from "../utils/state.js";

/**
 * Minimal conversation view required by {@link ToolContext} to expose the active conversation ID.
 */
export interface ToolContextConversationLike {
  /** Unique identifier of the active agent conversation. */
  readonly conversationId: string;
}

/**
 * Context object optionally injected as the second argument (`ctx`) of custom tool handlers.
 *
 * Extends {@link StateStore} so custom tools can persist and coordinate arbitrary state
 * across multiple invocations within the same agent session, while also accessing the
 * active {@link conversationId}.
 *
 * @example
 * ```ts
 * const countCalls = defineTool({
 *   name: "count_calls",
 *   description: "Tracks how many times this tool was invoked in the session.",
 *   execute: (_args, ctx) => {
 *     const count = ctx?.updateState("calls", (n: number) => n + 1, 0) ?? 0;
 *     return { conversationId: ctx?.conversationId, count };
 *   },
 * });
 * ```
 */
export class ToolContext extends StateStore {
  private readonly conversation: ToolContextConversationLike;

  /**
   * Creates a {@link ToolContext} bound to a conversation.
   *
   * @param conversation - Conversation handle exposing {@link ToolContextConversationLike.conversationId}.
   */
  constructor(conversation: ToolContextConversationLike) {
    super(null);
    this.conversation = conversation;
  }

  /** Unique identifier of the conversation in which the tool is executing. */
  get conversationId(): string {
    return this.conversation.conversationId;
  }
}
