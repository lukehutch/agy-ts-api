/**
 * Local harness connection implementations and wire-protocol helpers.
 *
 * Re-exports protobuf wire schemas and converters, built-in tool result types,
 * lifecycle hook routing, WebSocket event processing, and the local agent
 * configuration and strategy classes (`localharness`, external OpenAI-compatible
 * servers, LiteRT-LM, and `agy` CLI).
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
