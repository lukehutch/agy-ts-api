/**
 * Local harness connection implementations and wire-protocol helpers.
 *
 * Re-exports protobuf wire schemas and converters, built-in tool result types,
 * lifecycle hook routing, WebSocket event processing, and the local agent
 * configuration and strategy classes (`localharness`, external OpenAI-compatible
 * servers, LiteRT-LM, and `agy` CLI), and the client for the local `agy --hub`
 * server. The generated `agy` RPC types are in the `agyRpc` namespace because
 * some of their names, such as `Step`, are also used by this library.
 */

export * from "./proto-wire.js";
export * from "./proto-converters.js";
export * from "./types.js";
export * from "./interactions-config-converter.js";
export * from "./local-connection-config.js";
export * from "./hook-router.js";
export * from "./event-processor.js";
export * from "./local-connection.js";
export * from "./local-openai-connection-config.js";
export * from "./local-openai-connection.js";
export * from "./litert-connection-config.js";
export * from "./litert-connection.js";
export * from "./agy-cli-connection.js";
export * from "./agy-hub.js";
export * from "./agy-hub-connection.js";
export * from "./agy-hook-server.js";
export * from "./agy-tool-server.js";
export * as agyRpc from "./agy-rpc-types.js";
