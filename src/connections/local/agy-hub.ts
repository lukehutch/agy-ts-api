/**
 * Client for the local `agy --hub` server.
 *
 * `agy --hub` serves Antigravity's web UI on a loopback port, together with the
 * complete `LanguageServerService` RPC API and the voice WebSocket that the UI
 * uses. The `agy` process talks to Google with the login already established by
 * the CLI or desktop app, so no Gemini API key is needed and this library never
 * reads the stored login.
 *
 * {@link AgyHub} starts (or attaches to) the server and can call any RPC.
 * {@link AgyHubConversation} follows one conversation: it sends messages,
 * streams steps, and answers permission prompts and questions.
 *
 * The wire format was determined from `agy` 1.6.1. It is not a documented
 * Google API and can change between `agy` releases.
 *
 * @module connections/local/agy-hub
 */

import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import * as http from "node:http";
import { createServer } from "node:net";
import { pathToFileURL } from "node:url";
import {
  AntigravityConnectionError,
  type Content,
  type ContentPrimitive,
  type QuestionHookResult,
} from "../../types.js";
import type {
  AgyClientStreamRpcs,
  AgyServerStreamRpcs,
  AgyUnaryRpcs,
  AgentStateUpdate,
  CascadePlannerConfig,
  CascadeToolConfig,
  CascadeUserInteraction,
  CortexStepStatus,
  CustomAgentSpec,
  CustomizationDiscoveryConfig,
  McpServerSpec,
  Media,
  Model,
  PermissionConfig,
  PermissionScope,
  PromptSectionCustomizationConfig,
  StartCascadeRequest,
  Step,
  TextOrScopeItem,
  TrajectoryUpdate,
} from "./agy-rpc-types.js";

/** Name of an RPC with one request and one response. */
export type AgyUnaryMethod = keyof AgyUnaryRpcs;
/** Name of an RPC that streams its responses. */
export type AgyServerStreamMethod = keyof AgyServerStreamRpcs;
/** Name of an RPC that takes a stream of requests. */
export type AgyClientStreamMethod = keyof AgyClientStreamRpcs;

const RPC_PATH = "/exa.language_server_pb.LanguageServerService/";
/** Flag bit marking the final frame of a Connect stream. */
const END_STREAM_FLAG = 0x02;
const COMPRESSED_FLAG = 0x01;

/** Error returned by an `agy` RPC. */
export class AgyRpcError extends AntigravityConnectionError {
  /** RPC method name, e.g. `"StartCascade"`. */
  readonly method: string;
  /** Connect error code, e.g. `"unauthenticated"` or `"unimplemented"`. */
  readonly code: string;

  /**
   * Creates an RPC error.
   *
   * @param method - RPC method name.
   * @param code - Connect error code.
   * @param message - Server-provided message.
   */
  constructor(method: string, code: string, message: string) {
    super(`agy RPC ${method} failed (${code}): ${message}`);
    this.name = "AgyRpcError";
    this.method = method;
    this.code = code;
  }
}

/** Options for {@link AgyHub.start}. */
export interface AgyHubOptions {
  /** Path or command name of the `agy` binary. Default `"agy"`. */
  binaryPath?: string;
  /** Loopback port for the server. Default: a free port chosen by the OS. */
  port?: number;
  /** Working directory of the `agy` process. Default `process.cwd()`. */
  cwd?: string;
  /** Extra environment variables merged over `process.env`. */
  env?: Record<string, string>;
  /** Extra command-line arguments, e.g. `["--log-file", "/tmp/hub.log"]`. */
  extraArgs?: string[];
  /** How long to wait for the server to become ready. Default `60000`. */
  startupTimeoutMs?: number;
}

/** Options for {@link AgyHub.attach}. */
export interface AgyHubAttachOptions {
  /** Base URL of the running server, e.g. `"http://localhost:4400"`. */
  url: string;
  /** Value of `#t=` in the URL that `agy --hub` prints. */
  bootstrapToken: string;
}

/** A model offered by `agy` for the signed-in account. */
export interface AgyModel {
  /** Model id, e.g. `"gemini-4-neon-high"`. */
  id: string;
  /** Display name. */
  label: string;
  /** Name in `agy`'s `Model` enum, e.g. `"MODEL_PLACEHOLDER_M532"`. */
  enumName: Model;
  /** Whether `agy` uses this model when none is requested. */
  isDefault: boolean;
}

/** Tool permission rules for one conversation. */
export interface AgyPermissionOptions {
  /**
   * Ask before every shell command, whatever the user's global `agy` preset is.
   * Default `true`. When `false`, the user's global preset decides, and the
   * "Turbo" preset runs commands without asking.
   */
  reviewCommands?: boolean;
  /**
   * Rules that ask first, such as `"command(*)"`.
   *
   * Do not rely on this for anything except commands. With `agy` 1.6.1 and
   * rules for every action, reading and writing files inside the workspace and
   * searching the web still ran without a prompt. To check every tool call, use
   * {@link AgyConversationOptions.hookPluginPaths} or `AgyHubAgentConfig`.
   *
   * Setting `ask`, `allow` or `deny` sends a complete rule set for the
   * conversation. Whether `agy` still applies the user's own saved rules in
   * that case has not been determined.
   */
  ask?: string[];
  /** Rules that are allowed without asking, in the same format as {@link ask}. */
  allow?: string[];
  /** Rules that are always refused, in the same format as {@link ask}. */
  deny?: string[];
}

/** Options for {@link AgyHub.startConversation}. */
export interface AgyConversationOptions {
  /** Model id, label or enum name. Default: `agy`'s own default model. */
  model?: string | null;
  /** Instructions appended to `agy`'s own system prompt. */
  instructions?: string | Array<{ title: string; content: string }> | null;
  /** Other changes to the sections of `agy`'s own system prompt. */
  promptSections?: Omit<PromptSectionCustomizationConfig, "appendPromptSections">;
  /** Tool permission rules. Shell commands need approval unless changed here. */
  permissions?: AgyPermissionOptions;
  /** MCP servers available in this conversation. Give each conversation's own servers a unique `serverName`. */
  mcpServers?: McpServerSpec[];
  /** Absolute paths of workspace directories. */
  workspaces?: string[];
  /**
   * Restricts the agent to these built-in tools, using `agy`'s tool names
   * (`read_file`, `write_file`, `edit_file`, `run_command`, `search_web`, …).
   * MCP tools stay available. `agy` 1.6.1 always adds `send_message`,
   * `schedule` and `manage_task`, and every turn fails if a name is unknown.
   */
  toolNames?: string[];
  /**
   * Absolute paths of `agy` plugin directories whose hooks run in this
   * conversation, in addition to the user's own hooks. A tool call is refused
   * if one of these hooks fails.
   */
  hookPluginPaths?: string[];
  /** Absolute paths of directories containing skills, in addition to the user's own. */
  skillsPaths?: string[];
  /** JSON Schema (as a string) of the structured result that the agent returns with its `finish` tool. */
  responseSchema?: string | null;
  /** Id for the new conversation, which must be an unused UUID. Default: chosen by `agy`. */
  conversationId?: string;
  /**
   * Id of an existing conversation whose history the new conversation starts with.
   * This is how to continue a conversation with changed settings, because `agy`
   * does not allow changing them later. The existing conversation is not modified.
   */
  baseConversationId?: string;
  /** Extra `StartCascadeRequest` fields, merged last. */
  extra?: StartCascadeRequest;
}

/** How long an approval applies. Everything except `"once"` and `"conversation"` is saved by `agy`. */
export type AgyPermissionScope = "once" | "conversation" | "project" | "workspace" | "global";

const SCOPE_TO_WIRE: Record<AgyPermissionScope, PermissionScope> = {
  once: "PERMISSION_SCOPE_ONCE",
  conversation: "PERMISSION_SCOPE_CONVERSATION",
  workspace: "PERMISSION_SCOPE_WORKSPACE",
  global: "PERMISSION_SCOPE_GLOBAL",
  project: "PERMISSION_SCOPE_PROJECT",
};

/** Position of a prompt in the conversation. */
interface InteractionBase {
  /** Unique key: `<trajectoryId>:<stepIndex>`. */
  key: string;
  /** Trajectory containing the waiting step. */
  trajectoryId: string;
  /** Index of the waiting step. */
  stepIndex: number;
  /** The waiting step as sent by `agy`. */
  step: Step;
}

/** A tool call waiting for permission. */
export interface AgyPermissionRequest extends InteractionBase {
  /** Kind of action: `command`, `write_file`, `read_file`, `read_url`, `mcp`, … */
  action: string;
  /** What the action applies to: command line, path, URL or `server/tool`. */
  target: string;
  /** Short description written by the model. */
  description: string;
  /** Scopes that `agy` accepts for this prompt. */
  allowedScopes: AgyPermissionScope[];
}

/** One question inside an {@link AgyQuestionRequest}. */
export interface AgyQuestion {
  /** Question text. */
  question: string;
  /** Selectable answers. */
  options: Array<{ id: string; text: string }>;
  /** Whether several options may be selected. */
  isMultiSelect: boolean;
}

/** An `ask_question` step waiting for an answer. */
export interface AgyQuestionRequest extends InteractionBase {
  /** Questions to answer, in order. */
  questions: AgyQuestion[];
}

/** Payload of the `"step"` event of {@link AgyHubConversation}. */
export interface AgyStepEvent {
  /** Trajectory containing the step. */
  trajectoryId: string;
  /** Whether the step belongs to a subagent rather than the main agent. */
  isSubagent: boolean;
  /** Step index within the trajectory. */
  stepIndex: number;
  /** Step as sent by `agy` (`type`, `status`, `metadata`, …). */
  step: Step;
  /** `true` if the step existed before this client started following the conversation. */
  replay: boolean;
}

/** Payload of the `"interactionResolved"` event of {@link AgyHubConversation}. */
export interface AgyInteractionResolvedEvent {
  /** Key of the {@link AgyPermissionRequest} or {@link AgyQuestionRequest}. */
  key: string;
  /** Whether this client answered the prompt. `false` when it was answered by voice or another client. */
  answeredHere: boolean;
  /** The step after it stopped waiting. */
  step: Step;
}

/** Finds a free loopback TCP port. */
async function findFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
  });
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Reads a whole HTTP response as text. */
async function readBody(res: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of res) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** Builds an {@link AgyRpcError} from a Connect error object or a plain body. */
function rpcError(
  method: string,
  fallbackCode: string,
  body: string | { code?: string; message?: string },
): AgyRpcError {
  let err: { code?: string; message?: string };
  if (typeof body === "string") {
    try {
      err = JSON.parse(body) as typeof err;
    } catch {
      err = { message: body.slice(0, 500) };
    }
  } else {
    err = body;
  }
  return new AgyRpcError(method, String(err?.code ?? fallbackCode), String(err?.message ?? ""));
}

/**
 * A running `agy --hub` server.
 *
 * Any `LanguageServerService` RPC can be called with {@link call} (single
 * response) or {@link stream} (server streaming), using the protobuf JSON field
 * names. The other methods wrap the RPCs that most applications need.
 *
 * @example
 * ```ts
 * await using hub = await AgyHub.start();
 * const conv = await hub.startConversation({ model: "gemini-4-neon-low" });
 * conv.on("step", ({ step }) => console.log(step.type, step.status));
 * await conv.send("What is in this directory?");
 * const quota = await hub.call("RetrieveUserQuotaSummary");
 * ```
 */
export class AgyHub {
  /** Base URL of the server, e.g. `"http://localhost:4400"`. */
  readonly url: string;
  private readonly sessionToken: string;
  private readonly proc: ChildProcess | null;
  private readonly killOnExit: (() => void) | null;
  private models: AgyModel[] | null = null;

  private constructor(url: string, sessionToken: string, proc: ChildProcess | null) {
    this.url = url;
    this.sessionToken = sessionToken;
    this.proc = proc;
    this.killOnExit = proc ? () => proc.kill("SIGTERM") : null;
    if (this.killOnExit) process.once("exit", this.killOnExit);
  }

  /**
   * Starts `agy --hub` and signs in to it.
   *
   * @param options - Binary, port, environment and timeout.
   * @returns The ready server.
   * @throws {AntigravityConnectionError} If `agy` cannot be started or does not become ready in time.
   */
  static async start(options: AgyHubOptions = {}): Promise<AgyHub> {
    const port = options.port ?? (await findFreePort());
    const deadline = Date.now() + (options.startupTimeoutMs ?? 60_000);
    const proc = spawn(
      options.binaryPath ?? "agy",
      ["--hub", "--hub-port", String(port), ...(options.extraArgs ?? [])],
      {
        cwd: options.cwd ?? process.cwd(),
        // agy opens the UI in a browser unless BROWSER names a command that does nothing.
        env: { ...process.env, BROWSER: "true", ...options.env },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let output = "";
    let failure: string | null = null;
    const collect = (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-20_000);
    };
    proc.stdout!.on("data", collect);
    proc.stderr!.on("data", collect);
    proc.once("error", (err) => (failure = `could not be started: ${err.message}`));
    proc.once("exit", (code, signal) => (failure ??= `exited early (${signal ?? code})`));

    const url = `http://localhost:${port}`;
    try {
      let token = "";
      while (!token) {
        const match = /#t=([^\s\x1b]+)/.exec(output);
        if (match) token = decodeURIComponent(match[1]!);
        else await AgyHub.pause(deadline, () => failure);
      }
      const sessionToken = await AgyHub.authenticate(url, token);
      return new AgyHub(url, sessionToken, proc);
    } catch (err) {
      proc.kill("SIGTERM");
      const detail = err instanceof Error ? err.message : String(err);
      // The bootstrap token is a credential, so it must not reach an error message.
      const tail = output.replace(/#t=\S+/g, "#t=<hidden>").slice(-2000);
      throw new AntigravityConnectionError(`agy --hub ${detail}\nOutput:\n${tail}`);
    }
  }

  /**
   * Connects to an `agy --hub` server that is already running.
   *
   * {@link close} does not stop a server that was attached to.
   *
   * @param options - Server URL and bootstrap token.
   * @returns The connected server.
   * @throws {AntigravityConnectionError} If the server refuses the token.
   */
  static async attach(options: AgyHubAttachOptions): Promise<AgyHub> {
    const url = options.url.replace(/\/+$/, "");
    return new AgyHub(url, await AgyHub.authenticate(url, options.bootstrapToken), null);
  }

  /** Waits briefly, failing if the process stopped or the deadline passed. */
  private static async pause(deadline: number, failure: () => string | null): Promise<void> {
    const reason = failure();
    if (reason) throw new Error(reason);
    if (Date.now() > deadline) throw new Error("did not become ready in time");
    await delay(100);
  }

  /** Exchanges the bootstrap token for a session token. */
  private static async authenticate(url: string, bootstrapToken: string): Promise<string> {
    const res = await AgyHub.request(`${url}/auth`, {
      headers: { "Content-Type": "application/json", Origin: url },
      body: JSON.stringify({ bootstrapToken }),
    });
    const text = await readBody(res);
    if (res.statusCode !== 200) {
      throw new AntigravityConnectionError(`sign-in failed (HTTP ${res.statusCode}): ${text.slice(0, 200)}`);
    }
    return String((JSON.parse(text) as { sessionToken: string }).sessionToken);
  }

  /** Sends an HTTP POST. `node:http` is used because `fetch` ends streams that are quiet for 5 minutes. */
  private static request(
    url: string,
    init: { headers: Record<string, string>; body: string | Buffer; signal?: AbortSignal },
  ): Promise<http.IncomingMessage> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        url,
        { method: "POST", headers: { ...init.headers, "Content-Length": Buffer.byteLength(init.body) }, signal: init.signal },
        resolve,
      );
      req.once("error", reject);
      req.end(init.body);
    });
  }

  private rpcHeaders(contentType: string): Record<string, string> {
    return {
      "Content-Type": contentType,
      "Connect-Protocol-Version": "1",
      "x-codeium-csrf-token": this.sessionToken,
      Origin: this.url,
    };
  }

  /**
   * Calls a unary `LanguageServerService` RPC.
   *
   * @param method - RPC name, e.g. `"GetUserStatus"`.
   * @param body - Request in protobuf JSON form.
   * @param options - Optional abort signal.
   * @returns Response in protobuf JSON form. Fields with default values are absent.
   * @throws {AgyRpcError} If the server reports an error.
   */
  async call<M extends AgyUnaryMethod>(
    method: M,
    body: AgyUnaryRpcs[M]["request"] = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<AgyUnaryRpcs[M]["response"]> {
    const res = await AgyHub.request(`${this.url}${RPC_PATH}${method}`, {
      headers: this.rpcHeaders("application/json"),
      body: JSON.stringify(body),
      signal: options.signal,
    });
    const text = await readBody(res);
    if (res.statusCode !== 200) throw rpcError(method, `http_${res.statusCode}`, text);
    return JSON.parse(text) as AgyUnaryRpcs[M]["response"];
  }

  /**
   * Calls a server-streaming `LanguageServerService` RPC.
   *
   * Ending the iteration early closes the stream.
   *
   * @param method - RPC name, e.g. `"StreamAgentStateUpdates"`.
   * @param body - Request in protobuf JSON form.
   * @param options - Optional abort signal.
   * @returns Iterator over the response messages in protobuf JSON form.
   * @throws {AgyRpcError} If the server reports an error, or closes the stream without finishing it.
   */
  async *stream<M extends AgyServerStreamMethod>(
    method: M,
    body: AgyServerStreamRpcs[M]["request"] = {},
    options: { signal?: AbortSignal } = {},
  ): AsyncGenerator<AgyServerStreamRpcs[M]["response"], void, undefined> {
    yield* this.exchange(method, [body], options.signal) as AsyncGenerator<
      AgyServerStreamRpcs[M]["response"],
      void,
      undefined
    >;
  }

  /**
   * Calls a client-streaming `LanguageServerService` RPC with all of its messages at once.
   *
   * @param method - RPC name, e.g. `"StreamTerminalShellCommand"`.
   * @param messages - Requests in protobuf JSON form, in order.
   * @param options - Optional abort signal.
   * @returns The single response in protobuf JSON form.
   * @throws {AgyRpcError} If the server reports an error or sends no response.
   */
  async clientStream<M extends AgyClientStreamMethod>(
    method: M,
    messages: Array<AgyClientStreamRpcs[M]["request"]>,
    options: { signal?: AbortSignal } = {},
  ): Promise<AgyClientStreamRpcs[M]["response"]> {
    let response: AgyClientStreamRpcs[M]["response"] | undefined;
    for await (const message of this.exchange(method, messages, options.signal)) {
      response = message as AgyClientStreamRpcs[M]["response"];
    }
    if (!response) throw new AgyRpcError(method, "internal", "the server sent no response");
    return response;
  }

  /** Sends Connect stream frames and yields the response messages. */
  private async *exchange(
    method: string,
    messages: object[],
    signal: AbortSignal | undefined,
  ): AsyncGenerator<object, void, undefined> {
    const frames = messages.flatMap((message) => {
      const json = Buffer.from(JSON.stringify(message));
      const header = Buffer.alloc(5);
      header.writeUInt32BE(json.length, 1);
      return [header, json];
    });
    const res = await AgyHub.request(`${this.url}${RPC_PATH}${method}`, {
      headers: this.rpcHeaders("application/connect+json"),
      body: Buffer.concat(frames),
      signal,
    });
    if (res.statusCode !== 200) {
      throw rpcError(method, `http_${res.statusCode}`, await readBody(res));
    }
    let chunks: Buffer[] = [];
    let size = 0;
    let needed = 5;
    for await (const chunk of res) {
      chunks.push(chunk as Buffer);
      size += (chunk as Buffer).length;
      if (size < needed) continue;
      let buf = Buffer.concat(chunks);
      while (buf.length >= 5) {
        needed = 5 + buf.readUInt32BE(1);
        if (buf.length < needed) break;
        const flags = buf[0]!;
        const text = buf.toString("utf8", 5, needed);
        buf = buf.subarray(needed);
        needed = 5;
        if (flags & COMPRESSED_FLAG) {
          throw new AgyRpcError(method, "internal", "compressed frames are not supported");
        }
        const message = JSON.parse(text) as { error?: { code?: string; message?: string } };
        if (flags & END_STREAM_FLAG) {
          if (message.error) throw rpcError(method, "unknown", message.error);
          return;
        }
        yield message;
      }
      chunks = [buf];
      size = buf.length;
    }
    throw new AgyRpcError(method, "unavailable", "the stream ended without a final frame");
  }

  /**
   * Lists the models offered to the signed-in account.
   *
   * @returns Models in the order given by `agy`. The list is read once per server.
   */
  async listModels(): Promise<AgyModel[]> {
    if (!this.models) {
      const res = await this.call("GetCascadeModelConfigData");
      const defaultEnum = res.defaultOverrideModelConfig?.modelOrAlias?.model;
      this.models = (res.clientModelConfigs ?? []).map((m) => ({
        id: String(m.modelId ?? ""),
        label: String(m.label ?? ""),
        enumName: m.modelOrAlias?.model ?? "MODEL_UNSPECIFIED",
        isDefault: m.modelOrAlias?.model === defaultEnum,
      }));
    }
    return this.models;
  }

  /**
   * Finds a model by id, label or enum name.
   *
   * @param name - Model to find. Default: `agy`'s default model.
   * @returns The matching model.
   * @throws {AntigravityConnectionError} If no offered model matches.
   */
  async resolveModel(name?: string | null): Promise<AgyModel> {
    const models = await this.listModels();
    const found = name
      ? models.find((m) => m.id === name || m.label === name || m.enumName === name)
      : (models.find((m) => m.isDefault) ?? models[0]);
    if (!found) {
      throw new AntigravityConnectionError(
        `Model '${name ?? ""}' is not offered by agy. Available: ${models.map((m) => m.id).join(", ")}`,
      );
    }
    return found;
  }

  /**
   * Starts a new conversation.
   *
   * @param options - Model, instructions, permissions, MCP servers and workspaces.
   * @returns The conversation, already following state updates.
   */
  async startConversation(options: AgyConversationOptions = {}): Promise<AgyHubConversation> {
    const model = await this.resolveModel(options.model);
    const res = await this.call("StartCascade", buildStartCascadeRequest(options));
    const conv = new AgyHubConversation(this, String(res.cascadeId), model);
    await conv.follow();
    return conv;
  }

  /**
   * Opens an existing conversation with the instructions, permissions and tools
   * that it was started with. Tool servers and hooks of the program that started
   * it are not restored. To change the settings, use {@link startConversation}
   * with `baseConversationId`.
   *
   * @param conversationId - Conversation (cascade) id.
   * @param options - Model for new messages. Default: `agy`'s default model.
   * @returns The conversation, already following state updates.
   */
  async openConversation(
    conversationId: string,
    options: Pick<AgyConversationOptions, "model"> = {},
  ): Promise<AgyHubConversation> {
    const model = await this.resolveModel(options.model);
    await this.call("LoadTrajectory", { cascadeId: conversationId });
    const conv = new AgyHubConversation(this, conversationId, model);
    await conv.follow();
    return conv;
  }

  /**
   * Permanently deletes a conversation from the user's `agy` history.
   *
   * @param conversationId - Conversation (cascade) id.
   */
  async deleteConversation(conversationId: string): Promise<void> {
    await this.call("DeleteCascadeTrajectory", { cascadeId: conversationId });
  }

  /**
   * Stops the server if {@link start} created it. Does nothing for an attached server.
   */
  async close(): Promise<void> {
    const proc = this.proc;
    if (this.killOnExit) process.removeListener("exit", this.killOnExit);
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => proc.kill("SIGKILL"), 5000);
      proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      proc.kill("SIGTERM");
    });
  }

  /** Supports `await using` by calling {@link close}. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

/** Titles of the sections of `agy` 1.6.1's own system prompt. */
export const AGY_PROMPT_SECTIONS: string[] = [
  "identity",
  "artifacts",
  "conversation_transcript",
  "guidelines",
  "work_efficiently",
  "communication_style",
  "slash_commands",
  "messaging",
  "subagents",
  "skills",
  "featured_plugins",
  "user_rules",
  "user_information",
];

/** Builds the per-conversation agent settings from conversation options. */
function buildCustomAgentSpec(options: AgyConversationOptions): CustomAgentSpec {
  const { ask, allow, deny, reviewCommands = true } = options.permissions ?? {};
  const permissionConfig: PermissionConfig = {};
  if (reviewCommands) permissionConfig.enterpriseConfig = { enforceAllCommandReview: true };
  if (ask || allow || deny) {
    permissionConfig.effectiveGrants = { ask: ask ?? [], allow: allow ?? [], deny: deny ?? [] };
  }

  const toolConfig: CascadeToolConfig = { permissionConfig };
  // By default agy connects to MCP servers in the background and lists only the
  // ones that are ready, so the first turn would not see this conversation's tools.
  if (options.mcpServers?.length) toolConfig.mcp = { nonBlockingTurnLoad: false };
  if (options.responseSchema) toolConfig.finish = { resultJsonSchemaString: options.responseSchema };

  const plannerConfig: CascadePlannerConfig = { toolConfig };
  const discovery: CustomizationDiscoveryConfig = {};
  if (options.toolNames || options.hookPluginPaths?.length) {
    discovery.hooks = {
      inheritUser: true,
      failClosedPluginPaths: (options.hookPluginPaths ?? []).map((p) => ({ absolute: p })),
    };
    // A tool filter turns hooks and skills off, including the user's own, unless they are enabled here.
    discovery.kindEnablement = { hooks: true, ...(options.skillsPaths?.length ? { skills: true } : {}) };
  }
  if (options.toolNames?.includes("invoke_subagent")) {
    // A tool filter also removes every subagent type. Only "self" is restored, because
    // it has the same tools as the main agent, while the others bring tools of their own.
    discovery.agents = { builtinAgentNames: ["self"] };
  }
  if (options.skillsPaths?.length) {
    discovery.skills = {
      inheritUser: true,
      skillsPaths: options.skillsPaths.map((p) => ({ absolute: p })),
    };
  }
  if (Object.keys(discovery).length > 0) plannerConfig.customizationDiscoveryConfig = discovery;

  const spec: CustomAgentSpec = {
    // Typed and spoken turns both keep this setting. A permissionConfig sent with
    // a message would be dropped by the next spoken turn.
    cascadeConfig: { plannerConfig },
  };
  const sections =
    typeof options.instructions === "string"
      ? [{ title: "Application instructions", content: options.instructions }]
      : options.instructions;
  if (sections?.length || options.promptSections) {
    spec.promptSectionCustomization = {
      ...options.promptSections,
      ...(sections?.length ? { appendPromptSections: sections } : {}),
    };
  }
  if (options.mcpServers?.length) spec.launchedMcpServers = options.mcpServers;
  if (options.toolNames) {
    spec.customAgent = {
      toolNames: options.toolNames,
      // Without this, a tool filter also removes agy's whole system prompt.
      systemPromptConfig: { includeSections: AGY_PROMPT_SECTIONS },
    };
  }
  return spec;
}

/**
 * Builds the `StartCascadeRequest` for {@link AgyHub.startConversation}.
 *
 * @param options - Conversation options.
 * @returns Request in protobuf JSON form.
 */
export function buildStartCascadeRequest(options: AgyConversationOptions): StartCascadeRequest {
  const request: StartCascadeRequest = {
    source: "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT",
    customAgentSpec: buildCustomAgentSpec(options),
  };
  if (options.workspaces?.length) {
    request.workspaceUris = options.workspaces.map((p) => pathToFileURL(p).href);
  }
  if (options.conversationId) request.cascadeId = options.conversationId;
  if (options.baseConversationId) {
    request.baseTrajectoryIdentifier = { cascadeId: options.baseConversationId };
  }
  return { ...request, ...options.extra };
}

/** Splits SDK content into `agy` text items and media. */
function contentToMessage(content: Content): { items: TextOrScopeItem[]; media: Media[] } {
  const parts: readonly ContentPrimitive[] = Array.isArray(content)
    ? content
    : [content as ContentPrimitive];
  const items: TextOrScopeItem[] = [];
  const media: Media[] = [];
  for (const part of parts) {
    if (typeof part === "string") items.push({ text: part });
    else if ("name" in part) items.push({ text: `/${part.name}` });
    else {
      media.push({
        mimeType: part.mimeType,
        inlineData: Buffer.from(part.data).toString("base64"),
        ...(part.description ? { description: part.description } : {}),
      });
    }
  }
  return { items, media };
}

const FINISHED_STATUSES: ReadonlySet<CortexStepStatus | undefined> = new Set([
  "CORTEX_STEP_STATUS_DONE",
  "CORTEX_STEP_STATUS_INVALID",
  "CORTEX_STEP_STATUS_CLEARED",
  "CORTEX_STEP_STATUS_CANCELED",
  "CORTEX_STEP_STATUS_ERROR",
  "CORTEX_STEP_STATUS_INTERRUPTED",
] as const);

/**
 * One conversation on an {@link AgyHub}, followed through its state stream.
 *
 * Events:
 * - `"step"` ({@link AgyStepEvent}): a step was added or changed.
 * - `"running"` (`boolean`): the main agent started or stopped working. It also stops while it waits for subagents.
 * - `"idle"`: all work ended, including subagents and background tasks.
 * - `"permission"` ({@link AgyPermissionRequest}): a tool call needs approval.
 * - `"question"` ({@link AgyQuestionRequest}): the agent asked the user something.
 * - `"interaction"` (`InteractionBase`): a prompt of another kind is waiting. Answer it with {@link respond}.
 * - `"interactionResolved"` ({@link AgyInteractionResolvedEvent}): a prompt no longer waits.
 * - `"disconnected"` (`Error`): the state stream could not be re-established.
 */
export class AgyHubConversation extends EventEmitter {
  /** Conversation (cascade) id. */
  readonly id: string;
  /** Server that owns the conversation. */
  readonly hub: AgyHub;
  /** Model used for new messages. Can be changed at any time. */
  model: AgyModel;

  private readonly abort = new AbortController();
  private readonly waiting = new Map<string, AgyPermissionRequest | AgyQuestionRequest | InteractionBase>();
  private readonly answered = new Set<string>();
  private readonly finishedSteps = new Set<string>();
  /** Steps that existed when the conversation was opened, which are emitted before a caller can listen. */
  readonly replayedSteps: AgyStepEvent[] = [];
  private _isRunning = false;
  private _isIdle = true;
  private following = false;

  /**
   * Creates a conversation handle. Use {@link AgyHub.startConversation} or
   * {@link AgyHub.openConversation} instead of calling this directly.
   *
   * @param hub - Owning server.
   * @param id - Conversation id.
   * @param model - Model for new messages.
   */
  constructor(hub: AgyHub, id: string, model: AgyModel) {
    super();
    this.hub = hub;
    this.id = id;
    this.model = model;
  }

  /** Whether the agent is currently working, which includes waiting for an answer. */
  get isRunning(): boolean {
    return this._isRunning;
  }

  /** Whether no work is left, including subagents and background tasks. */
  get isIdle(): boolean {
    return this._isIdle;
  }

  /** Permission prompts that are waiting for an answer. */
  get pendingPermissions(): AgyPermissionRequest[] {
    return [...this.waiting.values()].filter((w): w is AgyPermissionRequest => "action" in w);
  }

  /** Questions that are waiting for an answer. */
  get pendingQuestions(): AgyQuestionRequest[] {
    return [...this.waiting.values()].filter((w): w is AgyQuestionRequest => "questions" in w);
  }

  /**
   * Starts following the state stream. Called by {@link AgyHub}.
   *
   * @returns Resolves when the first update has arrived.
   * @internal
   */
  async follow(): Promise<void> {
    if (this.following) return;
    this.following = true;
    await new Promise<void>((resolve, reject) => {
      void this.runStream(resolve, reject);
    });
  }

  private async runStream(ready: () => void, failed: (err: Error) => void): Promise<void> {
    let connectedBefore = false;
    let failures = 0;
    while (!this.abort.signal.aborted) {
      let lastError: Error;
      try {
        let first = true;
        const stream = this.hub.stream(
          "StreamAgentStateUpdates",
          { conversationId: this.id },
          { signal: this.abort.signal },
        );
        for await (const { update } of stream) {
          if (this.abort.signal.aborted) return;
          if (update) this.handleUpdate(update, first, connectedBefore);
          first = false;
          connectedBefore = true;
          failures = 0;
          ready();
        }
        lastError = new AntigravityConnectionError("agy ended the conversation state stream");
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
      }
      if (this.abort.signal.aborted) return;
      if (!connectedBefore) return failed(lastError);
      if (++failures > 5) {
        this.emit("disconnected", lastError);
        return;
      }
      await delay(250 * 2 ** failures);
    }
  }

  /** Applies one state update. The first update of every stream repeats all existing steps. */
  private handleUpdate(update: AgentStateUpdate, isSnapshot: boolean, isReconnect: boolean): void {
    const mainId = String(update.trajectoryId ?? this.id);
    const status = String(update.status ?? "");
    const running = status ? !status.endsWith("_IDLE") : this._isRunning;
    // "running" is announced before the steps of a turn, "not running" after them.
    if (running) {
      this._isIdle = false;
      this.setRunning(true);
    }
    this.handleSteps(update.mainTrajectoryUpdate, mainId, false, isSnapshot, isReconnect);
    for (const [id, sub] of Object.entries(update.subtrajectoryUpdates ?? {})) {
      this.handleSteps(sub, id, true, isSnapshot, isReconnect);
    }
    if (!running) this.setRunning(false);
    if (!running && update.fullyIdle && !this._isIdle) {
      this._isIdle = true;
      this.emit("idle");
    }
  }

  private setRunning(running: boolean): void {
    if (this._isRunning === running) return;
    this._isRunning = running;
    this.emit("running", running);
  }

  private handleSteps(
    trajectory: TrajectoryUpdate | undefined,
    trajectoryId: string,
    isSubagent: boolean,
    isSnapshot: boolean,
    isReconnect: boolean,
  ): void {
    const steps = trajectory?.stepsUpdate?.steps ?? [];
    const indices = trajectory?.stepsUpdate?.indices ?? [];
    steps.forEach((step, i) => {
      const stepIndex = indices[i] ?? i;
      const key = `${trajectoryId}:${stepIndex}`;
      const seenFinished = this.finishedSteps.has(key);
      if (FINISHED_STATUSES.has(step.status)) this.finishedSteps.add(key);
      if (!(isSnapshot && isReconnect && seenFinished)) {
        const event: AgyStepEvent = {
          trajectoryId,
          isSubagent,
          stepIndex,
          step,
          replay: isSnapshot && !isReconnect,
        };
        if (event.replay) this.replayedSteps.push(event);
        this.emit("step", event);
      }
      this.trackInteraction({ key, trajectoryId, stepIndex, step });
    });
  }

  /** Emits prompt events when a step starts or stops waiting for the user. */
  private trackInteraction(base: InteractionBase): void {
    const { key, step } = base;
    const interaction = step.requestedInteraction;
    if (step.status !== "CORTEX_STEP_STATUS_WAITING" || !interaction) {
      if (this.waiting.delete(key)) {
        const event: AgyInteractionResolvedEvent = {
          key,
          answeredHere: this.answered.delete(key),
          step,
        };
        this.emit("interactionResolved", event);
      }
      return;
    }
    if (this.waiting.has(key)) return;

    const { permission, askQuestion } = interaction;
    if (permission) {
      const filter = permission.approvalScopeFilter;
      const scopes = Object.keys(SCOPE_TO_WIRE) as AgyPermissionScope[];
      const request: AgyPermissionRequest = {
        ...base,
        action: String(permission.resource?.action ?? ""),
        target: String(permission.resource?.target ?? ""),
        description: String(permission.actionDescription ?? permission.reason ?? ""),
        allowedScopes: filter?.length
          ? scopes.filter((s) => filter.includes(SCOPE_TO_WIRE[s]))
          : scopes,
      };
      this.waiting.set(key, request);
      this.emit("permission", request);
    } else if (askQuestion) {
      const request: AgyQuestionRequest = {
        ...base,
        questions: (askQuestion.questions ?? []).map((q) => ({
          question: String(q.question ?? ""),
          options: (q.options ?? []).map((o) => ({
            id: String(o.id ?? ""),
            text: String(o.text ?? ""),
          })),
          isMultiSelect: Boolean(q.isMultiSelect),
        })),
      };
      this.waiting.set(key, request);
      this.emit("question", request);
    } else {
      this.waiting.set(key, base);
      this.emit("interaction", base);
    }
  }

  /**
   * Sends a typed message, optionally with images, audio or documents.
   *
   * During a voice call the reply is also spoken.
   *
   * @param content - Message content.
   */
  async send(content: Content): Promise<void> {
    await this.hub.call("SendUserCascadeMessage", {
      cascadeId: this.id,
      ...contentToMessage(content),
      cascadeConfig: { plannerConfig: { planModel: this.model.enumName } },
    });
  }

  /**
   * Answers a permission prompt.
   *
   * @param request - The prompt.
   * @param answer - Decision, scope (default `"once"`), and an optional message for the agent when refusing.
   * @throws {AntigravityConnectionError} If `agy` does not accept the scope for this prompt.
   */
  async respondPermission(
    request: AgyPermissionRequest,
    answer: { allow: boolean; scope?: AgyPermissionScope; denyInstruction?: string },
  ): Promise<void> {
    const scope = answer.scope ?? "once";
    if (answer.allow && !request.allowedScopes.includes(scope)) {
      throw new AntigravityConnectionError(
        `Scope '${scope}' is not available for this prompt. Allowed: ${request.allowedScopes.join(", ")}`,
      );
    }
    await this.respond(request, {
      permission: {
        allow: answer.allow,
        scope: SCOPE_TO_WIRE[answer.allow ? scope : "once"],
        ...(answer.denyInstruction ? { userDenyInstruction: answer.denyInstruction } : {}),
      },
    });
  }

  /**
   * Answers a question prompt.
   *
   * @param request - The prompt.
   * @param result - One response per question, or `cancelled`.
   */
  async respondQuestion(request: AgyQuestionRequest, result: QuestionHookResult): Promise<void> {
    const original = request.step.requestedInteraction?.askQuestion?.questions ?? [];
    await this.respond(request, {
      askQuestion: {
        cancelled: result.cancelled,
        responses: original.map((q, i) => {
          const r = result.responses[i];
          if (!r || r.skipped) return { ...q, skipped: true };
          return {
            ...q,
            ...(r.selectedOptionIds ? { selectedOptionIds: r.selectedOptionIds } : {}),
            ...(r.freeformResponse ? { writeInResponse: r.freeformResponse } : {}),
          };
        }),
      },
    });
  }

  /**
   * Answers any kind of prompt with a raw `CascadeUserInteraction` payload.
   *
   * @param request - The waiting prompt.
   * @param payload - Interaction fields, e.g. `{ permission: { allow: true } }`.
   */
  async respond(
    request: { key: string; trajectoryId: string; stepIndex: number },
    payload: CascadeUserInteraction,
  ): Promise<void> {
    this.answered.add(request.key);
    try {
      await this.hub.call("HandleCascadeUserInteraction", {
        cascadeId: this.id,
        interaction: {
          trajectoryId: request.trajectoryId,
          stepIndex: request.stepIndex,
          ...payload,
        },
      });
    } catch (err) {
      this.answered.delete(request.key);
      throw err;
    }
  }

  /** Stops the agent's current work. */
  async cancel(): Promise<void> {
    await this.hub.call("CancelCascadeInvocation", { cascadeId: this.id });
  }

  /** Stops following the conversation. The conversation itself is kept. */
  close(): void {
    this.abort.abort();
  }
}
