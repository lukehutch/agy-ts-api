/**
 * Connection abstractions, structured value converters, and local harness
 * transport exports for `@lukehutch/agy-ts-api`.
 *
 * Re-exports the base {@link Connection}, {@link ConnectionStrategy}, and
 * {@link AgentConfig} primitives, protobuf `Struct`/`Value` converters, and
 * all local connection implementations both under the {@link local} namespace
 * and directly at the module root.
 */

export * from "./connection.js";
export * from "./struct-converter.js";
/** Namespace grouping all local harness, OpenAI-compatible, LiteRT, and `agy` CLI connection modules. */
export * as local from "./local/index.js";
export * from "./local/index.js";
