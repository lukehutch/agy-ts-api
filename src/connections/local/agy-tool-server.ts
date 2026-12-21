/**
 * Loopback MCP server that exposes in-process tools to `agy`.
 *
 * `agy` runs in another process, so it can only call application functions
 * through an MCP server. This one implements the small part of the Streamable
 * HTTP transport that `agy` uses: single JSON responses, no server-sent events.
 *
 * @module connections/local/agy-tool-server
 */

import { randomBytes } from "node:crypto";
import * as http from "node:http";
import type { McpServerSpec } from "./agy-rpc-types.js";

/** JSON-RPC object of the MCP protocol. */
type JsonRpcObject = Record<string, any>;

/** Tool offered by an {@link AgyToolServer}. */
export interface AgyToolDefinition {
  /** Tool name. */
  name: string;
  /** Description shown to the model. */
  description: string;
  /** JSON Schema of the arguments. */
  inputSchema: Record<string, unknown>;
}

/** Runs a tool. A thrown error is reported to the model as a tool error. */
export type AgyToolCallHandler = (name: string, args: Record<string, unknown>) => Promise<unknown>;

/** MCP server on `127.0.0.1` that offers a fixed list of tools. */
export class AgyToolServer {
  /**
   * Name under which `agy` sees the server. It is unique because `agy` was
   * observed to route calls to another conversation's server of the same name.
   */
  readonly serverName = `app_${randomBytes(4).toString("hex")}`;
  /** Unguessable path, so that other local programs cannot call the tools. */
  private readonly path = `/mcp/${randomBytes(24).toString("hex")}`;
  private readonly tools: readonly AgyToolDefinition[];
  private readonly handler: AgyToolCallHandler;
  private server: http.Server | null = null;

  /**
   * Creates a server. Call {@link start} before using {@link spec}.
   *
   * @param tools - Tools to offer.
   * @param handler - Called for each tool call.
   */
  constructor(tools: readonly AgyToolDefinition[], handler: AgyToolCallHandler) {
    this.tools = tools;
    this.handler = handler;
  }

  /** Starts listening on a free loopback port. */
  async start(): Promise<void> {
    const server = http.createServer((req, res) => {
      this.handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(400);
        res.end();
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    this.server = server;
  }

  /** Entry for the `mcpServers` list of a conversation. */
  get spec(): McpServerSpec {
    const address = this.server?.address();
    if (!address || typeof address === "string") throw new Error("AgyToolServer is not started.");
    return {
      serverName: this.serverName,
      serverUrl: `http://127.0.0.1:${address.port}${this.path}`,
    };
  }

  /** Stops the server and closes its connections. */
  close(): void {
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = null;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.url !== this.path) {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const message = JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonRpcObject;
    if (message.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    const reply = { jsonrpc: "2.0", id: message.id, ...(await this.dispatch(message)) };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(reply));
  }

  private async dispatch(message: JsonRpcObject): Promise<JsonRpcObject> {
    switch (message.method) {
      case "initialize":
        return {
          result: {
            protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: this.serverName, version: "1.0.0" },
          },
        };
      case "ping":
        return { result: {} };
      case "tools/list":
        return { result: { tools: this.tools } };
      case "tools/call":
        return { result: await this.callTool(message.params ?? {}) };
      default:
        return { error: { code: -32601, message: `Method not found: ${message.method}` } };
    }
  }

  private async callTool(params: JsonRpcObject): Promise<JsonRpcObject> {
    try {
      const value = await this.handler(String(params.name), params.arguments ?? {});
      const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "null");
      return { content: [{ type: "text", text }] };
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text", text }], isError: true };
    }
  }
}
