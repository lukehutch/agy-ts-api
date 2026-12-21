/**
 * JSON Schema normalization and Zod-to-JSON-Schema conversion utilities.
 *
 * Ensures tool parameter schemas and structured `responseSchema` objects use
 * standard camelCase JSON Schema keywords and lowercase primitive type names
 * accepted by Gemini and OpenAPI validators.
 *
 * Port of `google.antigravity.tools.schema_utils` (v0.1.24).
 *
 * @module tools/schema-utils
 */

import { z } from "zod";

/** Maps snake_case JSON Schema / Python Pydantic keywords to canonical camelCase keywords. */
const SCHEMA_KEYWORD_MAP: Record<string, string> = {
  any_of: "anyOf",
  one_of: "oneOf",
  all_of: "allOf",
  additional_properties: "additionalProperties",
  pattern_properties: "patternProperties",
  min_items: "minItems",
  max_items: "maxItems",
  min_length: "minLength",
  max_length: "maxLength",
  min_properties: "minProperties",
  max_properties: "maxProperties",
  unique_items: "uniqueItems",
  multiple_of: "multipleOf",
  exclusive_minimum: "exclusiveMinimum",
  exclusive_maximum: "exclusiveMaximum",
  prefix_items: "prefixItems",
  property_names: "propertyNames",
  dependent_required: "dependentRequired",
  dependent_schemas: "dependentSchemas",
  unevaluated_properties: "unevaluatedProperties",
  unevaluated_items: "unevaluatedItems",
  read_only: "readOnly",
  write_only: "writeOnly",
};

/** Uppercase OpenAPI / Google Protobuf JSON Schema type literals normalized to lowercase. */
const UPPERCASE_TYPES = new Set([
  "STRING",
  "NUMBER",
  "INTEGER",
  "BOOLEAN",
  "ARRAY",
  "OBJECT",
  "NULL",
]);

/**
 * JSON Schema keywords whose values are maps of arbitrary user keys -> subschemas.
 * User-defined keys inside these maps are preserved verbatim rather than keyword-remapped.
 */
const SUBSCHEMA_DICT_KEYWORDS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
]);

/**
 * JSON Schema keywords whose values represent literal data or metadata and must not be
 * recursively normalized (e.g., an `"enum"` containing `"STRING"` stays uppercase).
 */
const LITERAL_KEYWORDS = new Set([
  "enum",
  "const",
  "default",
  "example",
  "examples",
  "dependentRequired",
  "title",
  "description",
  "summary",
  "format",
  "pattern",
]);

/**
 * Recursively normalizes a JSON Schema value for universal Gemini and OpenAPI compatibility.
 *
 * Transformations performed:
 * - Converts snake_case schema keywords (e.g. `additional_properties`, `min_items`) to camelCase.
 * - Lowercases uppercase primitive type strings (e.g. `"STRING"` -> `"string"`).
 * - Recurses into subschema dictionaries (`properties`, `$defs`, etc.) while keeping property names intact.
 * - Preserves literal/metadata values (`enum`, `const`, `default`, `pattern`, `description`, etc.) verbatim.
 *
 * @param schema - Raw JSON Schema object, array, or primitive value.
 * @returns A newly allocated normalized schema structure.
 *
 * @example
 * ```ts
 * normalizeSchema({
 *   type: "OBJECT",
 *   additional_properties: false,
 *   properties: { name: { type: "STRING", min_length: 1 } },
 * });
 * // => { type: "object", additionalProperties: false, properties: { name: { type: "string", minLength: 1 } } }
 * ```
 */
export function normalizeSchema(schema: unknown): any {
  if (schema !== null && typeof schema === "object" && !Array.isArray(schema)) {
    const out: Record<string, unknown> = {};
    for (const [rawKey, v] of Object.entries(schema as Record<string, unknown>)) {
      const k = SCHEMA_KEYWORD_MAP[rawKey] ?? rawKey;
      if (k === "type") {
        if (typeof v === "string") {
          out[k] = v.toLowerCase();
        } else if (Array.isArray(v)) {
          out[k] = v.map((item) => normalizeSchema(item));
        } else {
          out[k] = normalizeSchema(v);
        }
      } else if (SUBSCHEMA_DICT_KEYWORDS.has(k)) {
        if (v !== null && typeof v === "object" && !Array.isArray(v)) {
          const sub: Record<string, unknown> = {};
          for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
            sub[pk] = normalizeSchema(pv);
          }
          out[k] = sub;
        } else {
          out[k] = normalizeSchema(v);
        }
      } else if (LITERAL_KEYWORDS.has(k)) {
        out[k] = v;
      } else {
        out[k] = normalizeSchema(v);
      }
    }
    return out;
  }

  if (Array.isArray(schema)) {
    return schema.map((item) => normalizeSchema(item));
  }

  if (typeof schema === "string" && UPPERCASE_TYPES.has(schema)) {
    return schema.toLowerCase();
  }

  return schema;
}

/**
 * Converts a Zod v3 schema into a JSON Schema object suitable for `responseSchema`
 * or {@link defineTool} parameter definitions.
 *
 * Supports primitives (`string`, `number`/`int`, `boolean`, `null`, `literal`),
 * wrappers (`optional`, `default`, `nullable`, `readonly`, `catch`, `branded`, `effects`),
 * enums (`enum`, `nativeEnum`), collections (`array`, `tuple`, `record`),
 * combinators (`union`, `discriminatedUnion`, `intersection`), and objects
 * (including `required` derivation and `.strict()` -> `additionalProperties: false`),
 * preserving `.describe(...)` annotations.
 *
 * @param schema - Any Zod schema instance.
 * @returns A plain JSON Schema dictionary representing `schema`.
 *
 * @example
 * ```ts
 * import { z } from "zod";
 * const jsonSchema = zodToJsonSchema(
 *   z.object({ query: z.string().min(1).describe("Search query") }),
 * );
 * ```
 */
export function zodToJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const def: any = schema._def;
  const typeName: string | undefined = def?.typeName;
  const description: string | undefined = schema.description ?? def?.description;

  const withDesc = (obj: Record<string, unknown>): Record<string, unknown> => {
    if (description && !obj.description) {
      obj.description = description;
    }
    return obj;
  };

  switch (typeName) {
    case "ZodOptional":
    case "ZodDefault":
    case "ZodReadonly":
    case "ZodCatch":
    case "ZodBranded":
      return withDesc(zodToJsonSchema(def.innerType));
    case "ZodNullable": {
      const inner = zodToJsonSchema(def.innerType);
      return withDesc({ anyOf: [inner, { type: "null" }] });
    }
    case "ZodEffects":
      return withDesc(zodToJsonSchema(def.schema));
    case "ZodString": {
      const out: Record<string, unknown> = { type: "string" };
      for (const check of def.checks ?? []) {
        if (check.kind === "min") out.minLength = check.value;
        if (check.kind === "max") out.maxLength = check.value;
        if (check.kind === "regex") out.pattern = check.regex.source;
        if (check.kind === "email") out.format = "email";
        if (check.kind === "url") out.format = "uri";
        if (check.kind === "uuid") out.format = "uuid";
      }
      return withDesc(out);
    }
    case "ZodNumber": {
      const isInt = (def.checks ?? []).some((c: any) => c.kind === "int");
      const out: Record<string, unknown> = { type: isInt ? "integer" : "number" };
      for (const check of def.checks ?? []) {
        if (check.kind === "min") {
          if (check.inclusive) out.minimum = check.value;
          else out.exclusiveMinimum = check.value;
        }
        if (check.kind === "max") {
          if (check.inclusive) out.maximum = check.value;
          else out.exclusiveMaximum = check.value;
        }
        if (check.kind === "multipleOf") out.multipleOf = check.value;
      }
      return withDesc(out);
    }
    case "ZodBoolean":
      return withDesc({ type: "boolean" });
    case "ZodNull":
      return withDesc({ type: "null" });
    case "ZodLiteral":
      return withDesc({ const: def.value });
    case "ZodEnum":
      return withDesc({ type: "string", enum: [...def.values] });
    case "ZodNativeEnum":
      return withDesc({ enum: Object.values(def.values) });
    case "ZodArray": {
      const out: Record<string, unknown> = {
        type: "array",
        items: zodToJsonSchema(def.type),
      };
      if (def.minLength?.value !== undefined) out.minItems = def.minLength.value;
      if (def.maxLength?.value !== undefined) out.maxItems = def.maxLength.value;
      return withDesc(out);
    }
    case "ZodTuple":
      return withDesc({
        type: "array",
        prefixItems: (def.items ?? []).map((it: z.ZodTypeAny) => zodToJsonSchema(it)),
      });
    case "ZodRecord":
      return withDesc({
        type: "object",
        additionalProperties: def.valueType ? zodToJsonSchema(def.valueType) : true,
      });
    case "ZodUnion":
    case "ZodDiscriminatedUnion": {
      const opts = Array.isArray(def.options) ? def.options : [...(def.options?.values?.() ?? [])];
      return withDesc({
        anyOf: opts.map((opt: z.ZodTypeAny) => zodToJsonSchema(opt)),
      });
    }
    case "ZodIntersection":
      return withDesc({
        allOf: [zodToJsonSchema(def.left), zodToJsonSchema(def.right)],
      });
    case "ZodObject": {
      const shape = typeof def.shape === "function" ? def.shape() : def.shape ?? {};
      const properties: Record<string, unknown> = {};
      const required: string[] = [];
      for (const [k, fieldSchema] of Object.entries<z.ZodTypeAny>(shape)) {
        properties[k] = zodToJsonSchema(fieldSchema);
        if (!fieldSchema.isOptional()) {
          required.push(k);
        }
      }
      const out: Record<string, unknown> = {
        type: "object",
        properties,
      };
      if (required.length > 0) {
        out.required = required;
      }
      if (def.unknownKeys === "strict") {
        out.additionalProperties = false;
      }
      return withDesc(out);
    }
    default:
      return withDesc({});
  }
}

/**
 * Runtime type guard checking whether `value` is a Zod schema instance.
 *
 * Uses structural duck-typing (`_def` + `safeParse`) so schemas created across
 * distinct Zod module instances are still recognized.
 *
 * @param value - Arbitrary candidate value.
 * @returns `true` if `value` conforms to `z.ZodTypeAny`.
 */
export function isZodSchema(value: unknown): value is z.ZodTypeAny {
  return (
    value !== null &&
    typeof value === "object" &&
    "_def" in value &&
    typeof (value as any).safeParse === "function"
  );
}
