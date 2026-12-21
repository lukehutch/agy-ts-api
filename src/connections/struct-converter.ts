/**
 * Structured data conversion utilities for `genai.Struct`, `genai.Value`,
 * `genai.ListValue`, `genai.Content`, and unified diff formatting.
 *
 * Port of `google.antigravity.connections.struct_converter` (v0.1.24).
 */

import { Audio, Document, Image, Video, isMediaPrimitive } from "../types.js";

/**
 * ProtoJSON wire representation of a media attachment (`image`, `audio`,
 * `video`, or `document`) embedded in a {@link WireContentProto}.
 */
export interface WireContentMedia {
  /** Base64-encoded binary payload in ProtoJSON format. */
  data?: string; // base64 bytes in ProtoJSON
  /** External or file URI pointing to the media resource. */
  uri?: string;
  /** MIME type in camelCase ProtoJSON form (e.g., `"image/png"`). */
  mimeTypeString?: string;
  /** MIME type in snake_case wire form (e.g., `"image/png"`). */
  mime_type_string?: string;
  /** Human-readable display name in camelCase ProtoJSON form. */
  displayName?: string;
  /** Human-readable display name in snake_case wire form. */
  display_name?: string;
  /** Optional resource name identifier. */
  name?: string;
}

/**
 * ProtoJSON wire representation of a plain-text content part.
 */
export interface WireTextContent {
  /** Text payload. */
  text: string;
}

/**
 * ProtoJSON wire representation of a `genai.Content` object carrying text or
 * media payloads across the harness boundary.
 */
export interface WireContentProto {
  /** Internal sentinel marker identifying SDK-constructed content protos prior to serialization. */
  __genaiContentProto?: true;
  /** Plain-text content payload, if present. */
  text?: WireTextContent;
  /** Image media payload, if present. */
  image?: WireContentMedia;
  /** Audio media payload, if present. */
  audio?: WireContentMedia;
  /** Video media payload, if present. */
  video?: WireContentMedia;
  /** Document media payload, if present. */
  document?: WireContentMedia;
  /** Top-level URI reference for the content item. */
  uri?: string;
  /** Top-level display name in camelCase ProtoJSON form. */
  displayName?: string;
  /** Top-level display name in snake_case wire form. */
  display_name?: string;
}

/**
 * ProtoJSON wire representation of a `genai.ListValue`.
 */
export interface WireListValue {
  /** Ordered elements of the list encoded as {@link WireValue} entries. */
  values: WireValue[];
}

/**
 * Named field entry within a {@link WireStruct}.
 */
export interface WireField {
  /** Field key name. */
  name: string;
  /** Encoded field value. */
  value: WireValue;
}

/**
 * ProtoJSON wire representation of a `genai.Struct` encoded as a sequence of
 * named {@link WireField} entries.
 */
export interface WireStruct {
  /** Ordered list of named fields in the struct. */
  fields: WireField[];
}

/**
 * ProtoJSON wire representation of a discriminated `genai.Value` oneof.
 */
export interface WireValue {
  /** Represents a JSON `null` value. */
  nullValue?: "NULL_VALUE" | 0;
  /** Represents a JSON number value. */
  numberValue?: number;
  /** Represents a JSON string value. */
  stringValue?: string;
  /** Represents a JSON boolean value. */
  boolValue?: boolean;
  /** Represents a nested structured object ({@link WireStruct}). */
  structValue?: WireStruct;
  /** Represents an ordered list ({@link WireListValue}). */
  listValue?: WireListValue;
  /** Represents a rich multimodal content payload ({@link WireContentProto}). */
  contentValue?: WireContentProto;
}

/**
 * Type guard checking whether an unknown value is an SDK-marked
 * {@link WireContentProto} (`__genaiContentProto === true`).
 *
 * @param obj - Value to inspect.
 * @returns `true` if `obj` is a marked {@link WireContentProto}.
 */
export function isContentProto(obj: unknown): obj is WireContentProto {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
    return false;
  }
  const rec = obj as Record<string, unknown>;
  return rec.__genaiContentProto === true;
}

/**
 * Type guard checking whether an unknown value is a plain JavaScript object
 * (excluding arrays, binary buffers, `Date`, `RegExp`, media primitives, and
 * {@link WireContentProto} objects).
 *
 * @param obj - Value to inspect.
 * @returns `true` if `obj` has `Object.prototype` or `null` prototype and is not a special built-in/media type.
 */
export function isPlainObject(obj: unknown): obj is Record<string, unknown> {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
    return false;
  }
  if (obj instanceof Uint8Array || obj instanceof Date || obj instanceof RegExp) {
    return false;
  }
  if (isMediaPrimitive(obj) || isContentProto(obj)) {
    return false;
  }
  const proto = Object.getPrototypeOf(obj);
  return proto === Object.prototype || proto === null;
}

/**
 * Determines whether a value can be represented as a key-value mapping
 * (`WireStruct`), including plain objects, `Map` instances, and objects whose
 * `toJSON()` method returns a plain object.
 *
 * @param obj - Value to inspect.
 * @returns `true` if `obj` converts to a key-value mapping.
 */
export function isStructured(obj: unknown): boolean {
  if (isMediaPrimitive(obj) || isContentProto(obj) || typeof obj === "function") {
    return false;
  }
  if (isPlainObject(obj)) {
    return true;
  }
  if (obj instanceof Map) {
    return true;
  }
  if (
    obj !== null &&
    typeof obj === "object" &&
    !Array.isArray(obj) &&
    !(obj instanceof Uint8Array) &&
    typeof (obj as { toJSON?: unknown }).toJSON === "function"
  ) {
    const json = (obj as { toJSON(): unknown }).toJSON();
    return isPlainObject(json);
  }
  return false;
}

/**
 * Coerces a plain object, `Map`, or `toJSON()`-capable object into a plain
 * `Record<string, unknown>`, returning `null` for non-mapping values.
 */
function asMapping(obj: unknown): Record<string, unknown> | null {
  if (isMediaPrimitive(obj) || isContentProto(obj) || typeof obj === "function") {
    return null;
  }
  if (isPlainObject(obj)) {
    return obj;
  }
  if (obj instanceof Map) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of obj.entries()) {
      out[String(k)] = v;
    }
    return out;
  }
  if (
    obj !== null &&
    typeof obj === "object" &&
    !Array.isArray(obj) &&
    !(obj instanceof Uint8Array) &&
    typeof (obj as { toJSON?: unknown }).toJSON === "function"
  ) {
    try {
      const json = (obj as { toJSON(): unknown }).toJSON();
      if (isPlainObject(json)) return json;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Converts SDK media primitives (`Image`, `Audio`, `Video`, `Document`) into a
 * base64-encoded {@link WireContentProto}, returning `null` for other values.
 */
function sdkMediaToContentProto(obj: unknown): WireContentProto | null {
  if (obj instanceof Image) {
    return {
      __genaiContentProto: true,
      image: {
        data: Buffer.from(obj.data).toString("base64"),
        mimeTypeString: obj.mimeType,
      },
    };
  }
  if (obj instanceof Audio) {
    return {
      __genaiContentProto: true,
      audio: {
        data: Buffer.from(obj.data).toString("base64"),
        mimeTypeString: obj.mimeType,
      },
    };
  }
  if (obj instanceof Video) {
    return {
      __genaiContentProto: true,
      video: {
        data: Buffer.from(obj.data).toString("base64"),
        mimeTypeString: obj.mimeType,
      },
    };
  }
  if (obj instanceof Document) {
    return {
      __genaiContentProto: true,
      document: {
        data: Buffer.from(obj.data).toString("base64"),
        mimeTypeString: obj.mimeType,
      },
    };
  }
  return null;
}

/** Removes the internal `__genaiContentProto` marker before wire emission. */
function stripContentMarker(content: WireContentProto): WireContentProto {
  const { __genaiContentProto: _marker, ...rest } = content;
  return rest;
}

/**
 * Type guard checking whether a value already conforms to the {@link WireStruct}
 * shape (`{ fields: Array<{ name: string, value: WireValue }> }`).
 *
 * @param val - Value to inspect.
 * @returns `true` if `val` is a valid {@link WireStruct}.
 */
export function isWireStruct(val: unknown): val is WireStruct {
  return (
    val !== null &&
    typeof val === "object" &&
    Array.isArray((val as WireStruct).fields) &&
    (val as WireStruct).fields.every(
      (f) => f !== null && typeof f === "object" && typeof f.name === "string" && "value" in f,
    )
  );
}

/**
 * Recursively converts an arbitrary JavaScript/SDK value into a ProtoJSON
 * {@link WireValue} (`genai.Value`).
 *
 * Primitives, arrays, SDK media primitives, {@link WireContentProto},
 * {@link WireStruct}, and mapping-like objects are encoded into their
 * corresponding oneof variants; unrecognized values fall back to `stringValue`.
 *
 * @param val - Value to encode.
 * @returns Encoded {@link WireValue}.
 */
export function valueToProto(val: unknown): WireValue {
  if (val === null || val === undefined) {
    return { nullValue: "NULL_VALUE" };
  }
  if (typeof val === "boolean") {
    return { boolValue: val };
  }
  if (typeof val === "number") {
    return { numberValue: val };
  }
  if (typeof val === "string") {
    return { stringValue: val };
  }
  if (Array.isArray(val)) {
    return { listValue: { values: val.map((x) => valueToProto(x)) } };
  }

  const sdkContent = sdkMediaToContentProto(val);
  if (sdkContent !== null) {
    return { contentValue: stripContentMarker(sdkContent) };
  }

  if (isContentProto(val)) {
    return { contentValue: stripContentMarker(val) };
  }

  if (isWireStruct(val)) {
    return { structValue: val };
  }

  const m = asMapping(val);
  if (m !== null) {
    return { structValue: toStruct(m) };
  }

  return { stringValue: String(val) };
}

/**
 * Converts a value into a {@link WireStruct} (`genai.Struct`).
 *
 * Existing {@link WireStruct} values are returned as-is, mapping-like values
 * have each key-value entry encoded as a field, and scalar/non-mapping values
 * are wrapped under a single `"result"` field.
 *
 * @param obj - Value or object to convert.
 * @returns Encoded {@link WireStruct}.
 */
export function toStruct(obj: unknown): WireStruct {
  if (isWireStruct(obj)) {
    return obj;
  }
  const m = asMapping(obj);
  if (m !== null) {
    return {
      fields: Object.entries(m).map(([k, v]) => ({
        name: String(k),
        value: valueToProto(v),
      })),
    };
  }
  return {
    fields: [{ name: "result", value: valueToProto(obj) }],
  };
}

/**
 * Converts a plain record dictionary into a {@link WireStruct}.
 *
 * Alias for {@link toStruct} preserving Python SDK API parity.
 *
 * @param d - Plain key-value record to encode.
 * @returns Encoded {@link WireStruct}.
 */
export function dictToStruct(d: Record<string, unknown>): WireStruct {
  return toStruct(d);
}

/** Extracts the display name from a {@link WireContentProto} or its nested media part. */
function getContentDisplayName(obj: WireContentProto): string {
  const direct = obj.displayName ?? obj.display_name;
  if (direct) return direct;
  for (const key of ["image", "audio", "video", "document"] as const) {
    const inner = obj[key];
    if (inner?.displayName) return inner.displayName;
    if (inner?.display_name) return inner.display_name;
  }
  return "";
}

/** Extracts the URI from a {@link WireContentProto} or its nested media part. */
function getContentUri(obj: WireContentProto): string {
  if (obj.uri) return obj.uri;
  for (const key of ["image", "audio", "video", "document"] as const) {
    const inner = obj[key];
    if (inner?.uri) return inner.uri;
  }
  return "";
}

/**
 * Converts arbitrary SDK values, media primitives, {@link WireContentProto},
 * and {@link WireStruct} objects into JSON-serializable fallback summaries
 * suitable for logging or text-only tool payloads.
 *
 * Binary media payloads are replaced with lightweight `{ mime_type }` or
 * `{ $ref }` descriptors rather than embedding raw bytes.
 *
 * @param obj - Value to convert into a JSON-safe fallback representation.
 * @returns A JSON-serializable representation of `obj`.
 */
export function toJsonFallback(obj: unknown): unknown {
  if (isMediaPrimitive(obj)) {
    return { mime_type: obj.mimeType };
  }
  if (isContentProto(obj)) {
    const dn = getContentDisplayName(obj);
    if (dn) return { $ref: dn };
    const uri = getContentUri(obj);
    if (uri) return { $ref: uri };
    if (obj.text) return obj.text.text;
    for (const key of ["image", "audio", "video", "document"] as const) {
      const inner = obj[key];
      if (inner) {
        return { mime_type: inner.mimeTypeString ?? inner.mime_type_string ?? "" };
      }
    }
    return String(obj);
  }
  if (isWireStruct(obj)) {
    const out: Record<string, unknown> = {};
    for (const f of obj.fields) {
      out[f.name] = toJsonFallback(unwrapWireValue(f.value));
    }
    return out;
  }
  const m = asMapping(obj);
  if (m !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(m)) {
      out[k] = toJsonFallback(v);
    }
    return out;
  }
  if (Array.isArray(obj)) {
    return obj.map((v) => toJsonFallback(v));
  }
  if (
    typeof obj === "string" ||
    typeof obj === "number" ||
    typeof obj === "boolean" ||
    obj === null
  ) {
    return obj;
  }
  if (obj === undefined) {
    return null;
  }
  return String(obj);
}

/**
 * Unwraps a ProtoJSON {@link WireValue} (in either camelCase or snake_case
 * field naming) back into its native JavaScript primitive, array, plain object,
 * or content payload.
 *
 * Non-`WireValue` inputs are returned unchanged.
 *
 * @param val - Wire value or plain JavaScript value to unwrap.
 * @returns Unwrapped JavaScript value.
 */
export function unwrapWireValue(val: unknown): unknown {
  if (val === null || typeof val !== "object" || Array.isArray(val)) {
    return val;
  }
  const rec = val as Record<string, unknown>;
  if ("string_value" in rec) return rec.string_value;
  if ("stringValue" in rec) return rec.stringValue;
  if ("number_value" in rec) return rec.number_value;
  if ("numberValue" in rec) return rec.numberValue;
  if ("bool_value" in rec) return rec.bool_value;
  if ("boolValue" in rec) return rec.boolValue;
  if ("null_value" in rec || "nullValue" in rec) return null;
  if ("struct_value" in rec && rec.struct_value && typeof rec.struct_value === "object") {
    return unwrapWireStruct(rec.struct_value);
  }
  if ("structValue" in rec && rec.structValue && typeof rec.structValue === "object") {
    return unwrapWireStruct(rec.structValue);
  }
  if ("list_value" in rec && rec.list_value && typeof rec.list_value === "object") {
    const values = (rec.list_value as Record<string, unknown>).values;
    if (Array.isArray(values)) return values.map((v) => unwrapWireValue(v));
  }
  if ("listValue" in rec && rec.listValue && typeof rec.listValue === "object") {
    const values = (rec.listValue as Record<string, unknown>).values;
    if (Array.isArray(values)) return values.map((v) => unwrapWireValue(v));
  }
  if ("content_value" in rec) return rec.content_value;
  if ("contentValue" in rec) return rec.contentValue;
  return val;
}

/**
 * Unwraps a ProtoJSON {@link WireStruct} (`{ fields: [...] }`) into a plain
 * JavaScript key-value object by recursively calling {@link unwrapWireValue}.
 *
 * Returns `{}` for non-object or array inputs, and returns plain objects
 * without a `fields` array as-is.
 *
 * @param val - Wire struct or plain object to unwrap.
 * @returns Unwrapped plain record mapping field names to native values.
 */
export function unwrapWireStruct(val: unknown): Record<string, unknown> {
  if (val === null || typeof val !== "object" || Array.isArray(val)) {
    return {};
  }
  const rec = val as Record<string, unknown>;
  if ("fields" in rec && Array.isArray(rec.fields)) {
    const unpacked: Record<string, unknown> = {};
    for (const item of rec.fields) {
      if (item && typeof item === "object" && "name" in item) {
        const field = item as { name: string; value?: unknown };
        unpacked[field.name] = unwrapWireValue(field.value);
      }
    }
    return unpacked;
  }
  return rec;
}

/**
 * Wire-compatible representation of a single line within a diff hunk.
 */
export interface DiffLineLike {
  /** Diff line action enum name (e.g., `"LINE_ACTION_INSERT"`, `"LINE_ACTION_DELETE"`). */
  action?: string;
  /** Line text without the leading `+`/`-`/` ` diff marker. */
  text?: string;
}

/**
 * Wire-compatible representation of a contiguous diff block/hunk returned by
 * file-editing tools.
 */
export interface DiffBlockLike {
  /** Starting line number in snake_case wire form. */
  start_line?: number;
  /** Starting line number in camelCase ProtoJSON form. */
  startLine?: number;
  /** Ending line number in snake_case wire form. */
  end_line?: number;
  /** Ending line number in camelCase ProtoJSON form. */
  endLine?: number;
  /** Ordered diff lines belonging to this hunk. */
  lines?: DiffLineLike[];
}

/** Maps harness diff action enum strings to unified-diff line prefixes. */
const DIFF_ACTION_PREFIX: Record<string, string> = {
  LINE_ACTION_INSERT: "+",
  LINE_ACTION_DELETE: "-",
};

/**
 * Formats an array of harness diff blocks into a unified-diff-style string
 * (`@@ -<start> +<end> @@` headers followed by `+`/`-`/` ` prefixed lines).
 *
 * @param diffBlocks - Diff blocks received from a file-editing tool result.
 * @returns Newline-joined formatted diff text.
 */
export function formatDiffBlocks(diffBlocks: readonly DiffBlockLike[]): string {
  const chunks: string[] = [];
  for (const block of diffBlocks) {
    if (!block || typeof block !== "object") continue;
    const start = block.start_line ?? block.startLine ?? 0;
    const end = block.end_line ?? block.endLine ?? 0;
    const lines = [`@@ -${start} +${end} @@`];
    for (const line of block.lines ?? []) {
      if (!line || typeof line !== "object") continue;
      const prefix = DIFF_ACTION_PREFIX[String(line.action ?? "")] ?? " ";
      lines.push(`${prefix}${line.text ?? ""}`);
    }
    chunks.push(lines.join("\n"));
  }
  return chunks.join("\n");
}
