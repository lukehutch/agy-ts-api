/**
 * Receives `agy` lifecycle hook calls inside this process.
 *
 * `agy` hooks are shell commands. {@link AgyHookServer} writes a temporary `agy`
 * plugin whose hook command forwards each event to a loopback HTTP server here
 * and returns the answer. Pass {@link AgyHookServer.pluginPath} as one of the
 * `hookPluginPaths` of a conversation. `agy` then refuses a tool call if the
 * forwarding fails.
 *
 * @module connections/local/agy-hook-server
 */

import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import * as http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

/** Hook events that {@link AgyHookServer} forwards. */
export type AgyHookEvent = "PreToolUse" | "PostToolUse" | "Stop";

/** Input of an `agy` hook. Fields that depend on the event are optional. */
export interface AgyHookInput {
  /** Conversation that triggered the event. A subagent has its own id. */
  conversationId: string;
  /** Conversation that the user talks to. */
  rootConversationId: string;
  /** Working directory of the agent. */
  cwd?: string;
  /** Directory in which `agy` keeps this conversation's own files. */
  artifactDirectoryPath?: string;
  /** Step index of the tool call. */
  stepIdx?: number;
  /** The tool call, for `PreToolUse` and `PostToolUse`. */
  toolCall?: { id?: string; name?: string; args?: Record<string, unknown> };
  /** Tool output, for `PostToolUse`. */
  result?: string;
  /** Tool error, for `PostToolUse`, or turn error, for `Stop`. Empty if there was none. */
  error?: string;
  /** Why the agent stops, for `Stop`, e.g. `"NO_TOOL_CALL"`. */
  terminationReason?: string;
  /** How often a hook already made the agent continue, for `Stop`. */
  executionNum?: number;
  /** Whether no subagent or background task is running, for `Stop`. */
  fullyIdle?: boolean;
}

/** Output of an `agy` hook. An empty object changes nothing. */
export interface AgyHookOutput {
  /** `PreToolUse`: `"allow"` or `"deny"`, required. `Stop`: `"continue"` makes the agent go on. */
  decision?: "allow" | "deny" | "continue";
  /** Explanation given to the model. */
  reason?: string;
  /** `PreToolUse`: arguments to replace. Other arguments are kept. */
  overwrite?: Record<string, unknown>;
  /** `PostToolUse`: text that the model sees instead of the tool output. */
  overwriteResult?: string;
}

/** Handles one hook event. If it throws, a tool call is refused. */
export type AgyHookHandler = (event: AgyHookEvent, input: AgyHookInput) => Promise<AgyHookOutput>;

/** Hook timeout in seconds. It is long because a handler may wait for a person. */
const HOOK_TIMEOUT_SECONDS = 24 * 60 * 60;

/** Quotes a string for `sh`. */
const shellQuote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

/** Source of the script that `agy` runs for each event. */
const forwarderSource = (url: string): string => `"use strict";
const req = require("node:http").request(
  ${JSON.stringify(url)} + process.argv[2],
  { method: "POST", agent: false },
  (res) => {
    res.pipe(process.stdout);
    if (res.statusCode !== 200) process.exitCode = 1;
  },
);
req.on("error", (err) => {
  console.error(String(err));
  process.exitCode = 1;
});
process.stdin.pipe(req);
`;

/** Loopback server and temporary plugin that connect `agy` hooks to a handler. */
export class AgyHookServer {
  private readonly handler: AgyHookHandler;
  private readonly extraFiles: Record<string, string>;
  /** Unguessable path, so that other local programs cannot call the handler. */
  private readonly path = `/hook/${randomBytes(24).toString("hex")}/`;
  private server: http.Server | null = null;
  private dir: string | null = null;
  private readonly createdFiles: string[] = [];
  private readonly createdDirs: string[] = [];

  /**
   * Creates a server. Call {@link start} before using {@link pluginPath}.
   *
   * @param handler - Called for each hook event.
   * @param extraFiles - More files for the plugin directory: relative path to content.
   */
  constructor(handler: AgyHookHandler, extraFiles: Record<string, string> = {}) {
    this.handler = handler;
    this.extraFiles = extraFiles;
  }

  /** Directory of the temporary plugin. It is deleted by {@link close}. */
  get pluginPath(): string {
    if (!this.dir) throw new Error("AgyHookServer is not started.");
    return this.dir;
  }

  /** Starts listening on a free loopback port and writes the plugin. */
  async start(): Promise<void> {
    const server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    this.server = server;
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Unexpected server address.");

    // mkdtemp creates the directory with mode 0700, which protects the secret path.
    this.dir = await mkdtemp(path.join(tmpdir(), "agy-ts-api-"));
    this.createdDirs.push(this.dir);
    const script = path.join(this.dir, "forward.cjs");
    // ELECTRON_RUN_AS_NODE makes this work when the library runs inside Electron.
    const command = `ELECTRON_RUN_AS_NODE=1 ${shellQuote(process.execPath)} ${shellQuote(script)}`;
    const hook = (event: AgyHookEvent): Record<string, unknown> => ({
      type: "command",
      command: `${command} ${event}`,
      timeout: HOOK_TIMEOUT_SECONDS,
    });
    const hooks = {
      "agy-ts-api": {
        PreToolUse: [{ matcher: "*", hooks: [hook("PreToolUse")] }],
        PostToolUse: [{ matcher: "*", hooks: [hook("PostToolUse")] }],
        Stop: [hook("Stop")],
      },
    };
    const files = {
      ...this.extraFiles,
      "forward.cjs": forwarderSource(`http://127.0.0.1:${address.port}${this.path}`),
      "plugin.json": JSON.stringify({ name: "agy-ts-api" }),
      "hooks.json": JSON.stringify(hooks),
    };
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(this.dir, name);
      let dir = this.dir;
      for (const part of path.dirname(name).split(path.sep)) {
        dir = path.join(dir, part);
        if (this.createdDirs.includes(dir)) continue;
        await mkdir(dir);
        this.createdDirs.push(dir);
      }
      await writeFile(file, content, { flag: "wx" });
      this.createdFiles.push(file);
    }
  }

  /** Stops the server and deletes the plugin directory. */
  async close(): Promise<void> {
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = null;
    this.dir = null;
    // Deletes only what start() created, and leaves a directory that holds anything else.
    for (const file of this.createdFiles.splice(0)) await unlink(file).catch(() => {});
    for (const dir of this.createdDirs.splice(0).reverse()) await rmdir(dir).catch(() => {});
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      if (req.method !== "POST" || !req.url?.startsWith(this.path)) {
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const input = JSON.parse(Buffer.concat(chunks).toString("utf8")) as AgyHookInput;
      const output = await this.handler(req.url.slice(this.path.length) as AgyHookEvent, input);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(output));
    } catch (err) {
      if (!res.headersSent) res.writeHead(500);
      res.end(err instanceof Error ? err.message : String(err));
    }
  }
}
