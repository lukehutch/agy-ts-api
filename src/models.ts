/**
 * Model configuration types, endpoints, and numeric limits for the Google
 * Antigravity TypeScript SDK.
 *
 * Port of `google.antigravity.models` (v0.1.24).
 *
 * @module
 */

/** Default primary text/reasoning model identifier used when none is specified. */
export const DEFAULT_MODEL = "gemini-4-hydrogen";

/** Default image-generation model identifier used for the `generate_image` tool. */
export const DEFAULT_IMAGE_GENERATION_MODEL = "gemini-3.1-flash-lite-image";

/** Maximum signed 32-bit integer (`2^31 - 1`) used for protobuf/API integer bounds. */
export const MAX_INT32 = 2 ** 31 - 1;

/** Maximum unsigned 32-bit integer (`2^32 - 1`) used for retry/timeout bounds. */
export const MAX_UINT32 = 2 ** 32 - 1;

/** Maximum safe JavaScript integer (`Number.MAX_SAFE_INTEGER`) used for 64-bit token limits. */
export const MAX_INT64 = Number.MAX_SAFE_INTEGER;

/**
 * Reasoning depth preset controlling how much thinking budget a Gemini model uses.
 */
export enum ThinkingLevel {
  /** Lowest reasoning overhead; fastest latency. */
  MINIMAL = "minimal",
  /** Light reasoning suitable for straightforward tasks. */
  LOW = "low",
  /** Balanced reasoning depth and latency. */
  MEDIUM = "medium",
  /** Deep reasoning for complex multi-step tasks. */
  HIGH = "high",
  /** Maximum reasoning budget for the hardest problems. */
  EXTRA_HIGH = "xhigh",
}

/**
 * API service tier controlling latency/throughput priority and billing class.
 */
export enum ServiceTier {
  /** Standard default serving tier. */
  STANDARD = "standard",
  /** Low-latency priority serving tier. */
  PRIORITY = "priority",
  /** Discounted flexible/batch-friendly serving tier. */
  FLEX = "flex",
}

/**
 * Modality capability category supported by a {@link ModelTarget}.
 */
export enum ModelType {
  /** Text and multimodal conversational reasoning model. */
  TEXT = "text",
  /** Image generation model. */
  IMAGE = "image",
}

/**
 * Initialization options for {@link GeminiModelOptions}.
 */
export interface GeminiModelOptionsInit {
  /** Optional thinking depth preset for Gemini models. */
  thinkingLevel?: ThinkingLevel | null;
  /** Optional API service tier preference. */
  serviceTier?: ServiceTier | null;
  /** Optional maximum output tokens per response; must be an integer in `(0, MAX_INT32]`. */
  maxOutputTokens?: number | null;
}

/**
 * Gemini-specific generation options attached to a {@link GeminiAPIEndpoint}
 * or {@link VertexEndpoint}.
 *
 * @example
 * ```ts
 * const opts = new GeminiModelOptions({
 *   thinkingLevel: ThinkingLevel.HIGH,
 *   serviceTier: ServiceTier.STANDARD,
 *   maxOutputTokens: 8192,
 * });
 * ```
 */
export class GeminiModelOptions {
  /** Configured thinking depth, or `null` to use the backend default. */
  thinkingLevel: ThinkingLevel | null;
  /** Configured API service tier, or `null` to use the backend default. */
  serviceTier: ServiceTier | null;
  /** Maximum output tokens per model call, or `null` for the model default. */
  maxOutputTokens: number | null;

  /**
   * Constructs and validates a `GeminiModelOptions` instance.
   *
   * @param init - Optional model option values.
   * @throws `RangeError` if `maxOutputTokens` is provided and not an integer in `(0, MAX_INT32]`.
   */
  constructor(init: GeminiModelOptionsInit = {}) {
    this.thinkingLevel = init.thinkingLevel ?? null;
    this.serviceTier = init.serviceTier ?? null;
    this.maxOutputTokens = init.maxOutputTokens ?? null;

    if (this.maxOutputTokens !== null) {
      if (
        !Number.isInteger(this.maxOutputTokens) ||
        this.maxOutputTokens <= 0 ||
        this.maxOutputTokens > MAX_INT32
      ) {
        throw new RangeError(
          `maxOutputTokens must be an integer in (0, ${MAX_INT32}], got ${this.maxOutputTokens}`,
        );
      }
    }
  }

  /**
   * Returns `true` if at least one option (`thinkingLevel`, `serviceTier`, or
   * `maxOutputTokens`) is explicitly configured.
   *
   * @returns Whether any non-null option is set.
   */
  hasAnyOption(): boolean {
    return (
      this.thinkingLevel !== null ||
      this.serviceTier !== null ||
      this.maxOutputTokens !== null
    );
  }

  /**
   * Creates an independent deep copy of these options.
   *
   * @returns A cloned `GeminiModelOptions` instance.
   */
  clone(): GeminiModelOptions {
    return new GeminiModelOptions({
      thinkingLevel: this.thinkingLevel,
      serviceTier: this.serviceTier,
      maxOutputTokens: this.maxOutputTokens,
    });
  }
}

/**
 * Common initialization fields shared by all {@link ModelEndpoint} subclasses.
 */
export interface ModelEndpointInit {
  /** Optional custom API base URL overriding the provider's default endpoint. */
  baseUrl?: string | null;
  /** Optional extra HTTP headers sent with every model API request. */
  httpHeaders?: Record<string, string> | null;
}

/**
 * Abstract base class describing how to connect to and authenticate with a model API endpoint.
 */
export abstract class ModelEndpoint {
  /** Custom API base URL, or `null` to use the provider default. */
  baseUrl: string | null;
  /** Extra HTTP headers attached to API requests, or `null` if none. */
  httpHeaders: Record<string, string> | null;

  /**
   * Initializes common endpoint transport fields.
   *
   * @param init - Optional base URL and HTTP headers (shallow-copied).
   */
  constructor(init: ModelEndpointInit = {}) {
    this.baseUrl = init.baseUrl ?? null;
    this.httpHeaders = init.httpHeaders ? { ...init.httpHeaders } : null;
  }

  /**
   * Validates that the endpoint contains sufficient authentication/routing parameters.
   *
   * @throws `Error` if required credentials or mutually exclusive parameters are invalid.
   */
  abstract validateEndpoint(): void;

  /**
   * Returns an independent deep copy of this endpoint configuration.
   *
   * @returns A cloned `ModelEndpoint` subclass instance.
   */
  abstract clone(): ModelEndpoint;
}

/**
 * Initialization options for {@link GeminiAPIEndpoint}.
 */
export interface GeminiAPIEndpointInit extends ModelEndpointInit {
  /** Gemini Developer API key (falls back to `process.env.GEMINI_API_KEY` during validation). */
  apiKey?: string | null;
  /** Optional Gemini-specific model generation options. */
  options?: GeminiModelOptions | GeminiModelOptionsInit | null;
}

/**
 * Endpoint configuration for the Gemini Developer API (Google AI Studio).
 *
 * @example
 * ```ts
 * const endpoint = new GeminiAPIEndpoint({
 *   apiKey: process.env.GEMINI_API_KEY,
 *   options: { thinkingLevel: ThinkingLevel.MEDIUM },
 * });
 * ```
 */
export class GeminiAPIEndpoint extends ModelEndpoint {
  /** Explicit Gemini API key, or `null` to rely on `GEMINI_API_KEY` or a custom `baseUrl`. */
  apiKey: string | null;
  /** Optional Gemini generation options cloned on construction. */
  options: GeminiModelOptions | null;

  /**
   * Creates a `GeminiAPIEndpoint` configuration.
   *
   * @param init - Optional API key, generation options, base URL, and HTTP headers.
   */
  constructor(init: GeminiAPIEndpointInit = {}) {
    super(init);
    this.apiKey = init.apiKey ?? null;
    this.options = init.options
      ? init.options instanceof GeminiModelOptions
        ? init.options.clone()
        : new GeminiModelOptions(init.options)
      : null;
  }

  /**
   * Verifies that either a custom `baseUrl`, an explicit `apiKey`, or the
   * `GEMINI_API_KEY` environment variable is available.
   *
   * @throws `Error` if no `baseUrl` is configured and no Gemini API key is set.
   */
  validateEndpoint(): void {
    if (this.baseUrl) {
      return;
    }
    if (!(this.apiKey || process.env.GEMINI_API_KEY)) {
      throw new Error(
        "A Gemini API key is required. Set it via GEMINI_API_KEY environment variable or via LocalAgentConfig({ apiKey: ... }).",
      );
    }
  }

  /**
   * Creates an independent deep copy of this `GeminiAPIEndpoint`.
   *
   * @returns A cloned `GeminiAPIEndpoint` instance.
   */
  clone(): GeminiAPIEndpoint {
    return new GeminiAPIEndpoint({
      baseUrl: this.baseUrl,
      httpHeaders: this.httpHeaders ? { ...this.httpHeaders } : null,
      apiKey: this.apiKey,
      options: this.options ? this.options.clone() : null,
    });
  }
}

/**
 * Initialization options for {@link VertexEndpoint}.
 */
export interface VertexEndpointInit extends ModelEndpointInit {
  /** Google Cloud project ID for Standard Mode (falls back to `GOOGLE_CLOUD_PROJECT` when no `baseUrl` or `apiKey` is given). */
  project?: string | null;
  /** Google Cloud region/location for Standard Mode (falls back to `GOOGLE_CLOUD_LOCATION` when no `baseUrl` or `apiKey` is given). */
  location?: string | null;
  /** Vertex AI Express Mode API key (mutually exclusive with `project`/`location`). */
  apiKey?: string | null;
  /** Optional Gemini-specific model generation options. */
  options?: GeminiModelOptions | GeminiModelOptionsInit | null;
}

/**
 * Endpoint configuration for Google Cloud Vertex AI, supporting Standard Mode
 * (`project` + `location`), Express Mode (`apiKey`), or a custom proxy `baseUrl`.
 *
 * @example
 * ```ts
 * const endpoint = new VertexEndpoint({
 *   project: "my-gcp-project",
 *   location: "us-central1",
 *   options: { thinkingLevel: ThinkingLevel.HIGH },
 * });
 * ```
 */
export class VertexEndpoint extends ModelEndpoint {
  /** Google Cloud project ID for Standard Mode, or `null`. */
  project: string | null;
  /** Google Cloud location (e.g., `"us-central1"` or `"global"`), or `null`. */
  location: string | null;
  /** Vertex AI Express Mode API key, or `null`. */
  apiKey: string | null;
  /** Optional Gemini generation options cloned on construction. */
  options: GeminiModelOptions | null;

  /**
   * Creates a `VertexEndpoint` configuration.
   *
   * Matches the Python SDK and GenAI SDK behavior by reading ambient
   * `GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_LOCATION` environment variables
   * only when neither `baseUrl` nor Express Mode `apiKey` is supplied.
   *
   * @param init - Optional project, location, API key, generation options, base URL, and headers.
   */
  constructor(init: VertexEndpointInit = {}) {
    super(init);
    this.apiKey = init.apiKey ?? null;
    this.options = init.options
      ? init.options instanceof GeminiModelOptions
        ? init.options.clone()
        : new GeminiModelOptions(init.options)
      : null;

    // Match Python SDK & GenAI SDK: skip ambient project/location env vars
    // when a custom baseUrl or Express Mode apiKey is supplied.
    if (!this.baseUrl && !this.apiKey) {
      this.project =
        init.project !== undefined ? init.project : (process.env.GOOGLE_CLOUD_PROJECT ?? null);
      this.location =
        init.location !== undefined ? init.location : (process.env.GOOGLE_CLOUD_LOCATION ?? null);
    } else {
      this.project = init.project ?? null;
      this.location = init.location ?? null;
    }
  }

  /**
   * Validates Vertex AI endpoint credentials: succeeds immediately when `baseUrl`
   * is set; otherwise requires either `(project && location)` or `apiKey`, and
   * rejects mixing Express Mode `apiKey` with Standard Mode `project`/`location`.
   *
   * @throws `Error` if credentials are missing or both Standard and Express Mode fields are set.
   */
  validateEndpoint(): void {
    if (this.baseUrl) {
      return;
    }
    const hasRegionalAuth = Boolean(this.project && this.location);
    const hasAnyRegionalArg = Boolean(this.project || this.location);
    const hasExpressAuth = Boolean(this.apiKey);

    if (hasAnyRegionalArg && hasExpressAuth) {
      throw new Error(
        "Cannot specify both apiKey (Express Mode) and project/location (Standard Mode) on VertexEndpoint.",
      );
    }

    if (!(hasRegionalAuth || hasExpressAuth)) {
      throw new Error(
        "For Vertex AI, either (project and location) or apiKey must be set.",
      );
    }
  }

  /**
   * Creates an independent deep copy of this `VertexEndpoint` without re-reading
   * ambient environment variables.
   *
   * @returns A cloned `VertexEndpoint` instance.
   */
  clone(): VertexEndpoint {
    // Pass explicit project/location so cloning does not re-read ambient env.
    const cloned = new VertexEndpoint({
      baseUrl: this.baseUrl,
      httpHeaders: this.httpHeaders ? { ...this.httpHeaders } : null,
      project: this.project,
      location: this.location,
      apiKey: this.apiKey,
      options: this.options ? this.options.clone() : null,
    });
    cloned.project = this.project;
    cloned.location = this.location;
    return cloned;
  }
}

/**
 * Initialization options for {@link ModelTarget}.
 */
export interface ModelTargetInit {
  /** Model identifier string (e.g., `"gemini-4-hydrogen"`), or `null` to use the backend default. */
  name?: string | null;
  /** Modalities this target serves. Defaults to `[ModelType.TEXT]`. */
  types?: ModelType[];
  /** Optional explicit endpoint overriding the agent config's default endpoint. */
  endpoint?: ModelEndpoint | null;
}

/**
 * Binds a model name, its supported {@link ModelType} modalities, and an optional
 * {@link ModelEndpoint} for use in `AgentConfig.models` or `model`.
 *
 * @example
 * ```ts
 * const target = new ModelTarget({
 *   name: DEFAULT_MODEL,
 *   types: [ModelType.TEXT],
 *   endpoint: new GeminiAPIEndpoint({ apiKey: process.env.GEMINI_API_KEY }),
 * });
 * ```
 */
export class ModelTarget {
  /** Model identifier string, or `null` for the backend default. */
  name: string | null;
  /** Supported modality types served by this model target. */
  types: ModelType[];
  /** Endpoint configuration for this target, or `null` to inherit the agent default. */
  endpoint: ModelEndpoint | null;

  /**
   * Constructs a `ModelTarget`.
   *
   * @param init - Optional model name, supported types (defaults to `[ModelType.TEXT]`), and endpoint.
   */
  constructor(init: ModelTargetInit = {}) {
    this.name = init.name ?? null;
    this.types = init.types ? [...init.types] : [ModelType.TEXT];
    this.endpoint = init.endpoint ?? null;
  }

  /**
   * Creates an independent deep copy of this `ModelTarget` (including its endpoint).
   *
   * @returns A cloned `ModelTarget` instance.
   */
  clone(): ModelTarget {
    return new ModelTarget({
      name: this.name,
      types: [...this.types],
      endpoint: this.endpoint ? this.endpoint.clone() : null,
    });
  }
}
