/**
 * Managed on-device LiteRT-LM agent configuration (`LiteRTAgentConfig`).
 *
 * Port of `google.antigravity.connections.local.litert_connection_config` (v0.1.24).
 */

import type { HookRunner } from "../../hooks/hook-runner.js";
import type { ToolRunner } from "../../tools/tool-runner.js";
import { CompactionConfig } from "../../types.js";
import { ConnectionStrategy } from "../connection.js";
import {
  BaseLocalAgentConfig,
  BaseLocalAgentConfigInit,
} from "./local-connection-config.js";

/** Default maximum KV-cache token window assumed for on-device LiteRT-LM models. */
export const DEFAULT_MAX_KV_CACHE_TOKENS = 65536;
/** Default maximum number of generated output tokens reserved per turn for LiteRT-LM. */
export const DEFAULT_MAX_OUTPUT_TOKENS = 16384;
/** Safety margin in tokens subtracted from the KV cache budget when computing compaction thresholds. */
export const COMPACTION_BUFFER_TOKENS = 8192;
/** Lower bound in tokens enforced for derived LiteRT compaction thresholds. */
export const MIN_COMPACTION_CEILING_TOKENS = 1024;

/**
 * Computes a safe {@link CompactionConfig} token threshold for a LiteRT-LM
 * context window by reserving space for output generation and a safety buffer.
 *
 * The threshold is clamped to at least {@link MIN_COMPACTION_CEILING_TOKENS}.
 *
 * @param maxKvCacheTokens - Total KV-cache token capacity (must be positive).
 * @param maxOutputTokens - Maximum tokens reserved for model output (must be positive).
 * @returns A {@link CompactionConfig} with the derived `tokenThreshold`.
 * @throws {RangeError} If `maxKvCacheTokens` or `maxOutputTokens` is not positive.
 */
export function deriveLiteRTCompactionConfig(
  maxKvCacheTokens = DEFAULT_MAX_KV_CACHE_TOKENS,
  maxOutputTokens = DEFAULT_MAX_OUTPUT_TOKENS,
): CompactionConfig {
  if (maxKvCacheTokens <= 0) {
    throw new RangeError(`maxKvCacheTokens must be positive, got ${maxKvCacheTokens}`);
  }
  if (maxOutputTokens <= 0) {
    throw new RangeError(`maxOutputTokens must be positive, got ${maxOutputTokens}`);
  }
  const ceiling = Math.max(
    MIN_COMPACTION_CEILING_TOKENS,
    maxKvCacheTokens - maxOutputTokens - COMPACTION_BUFFER_TOKENS,
  );
  return new CompactionConfig({ tokenThreshold: ceiling });
}

/**
 * Hardware execution backend supported by LiteRT-LM inference.
 */
export enum LiteRTBackend {
  /** Execute model inference on the host CPU. */
  CPU = "cpu",
  /** Execute model inference on a GPU delegate (Metal/CUDA/Vulkan). */
  GPU = "gpu",
  /** Execute model inference on a neural processing unit (NPU). */
  NPU = "npu",
}

/**
 * Normalizes a string or {@link LiteRTBackend} input into a canonical enum value.
 *
 * @param value - Backend value to coerce, or `null`/`undefined`.
 * @returns The matched {@link LiteRTBackend}, or `null` if unset.
 * @throws {Error} If `value` is not `'cpu'`, `'gpu'`, or `'npu'` (case-insensitive).
 */
function coerceBackend(
  value: LiteRTBackend | string | null | undefined,
): LiteRTBackend | null {
  if (value === null || value === undefined) return null;
  const lower = String(value).toLowerCase();
  if (lower === "cpu") return LiteRTBackend.CPU;
  if (lower === "gpu") return LiteRTBackend.GPU;
  if (lower === "npu") return LiteRTBackend.NPU;
  throw new Error(`Invalid LiteRTBackend '${value}'. Expected 'cpu', 'gpu', or 'npu'.`);
}

/**
 * Initialization options for {@link LiteRTAgentConfig}.
 */
export interface LiteRTAgentConfigInit extends BaseLocalAgentConfigInit {
  /** Filesystem path to the local `.litertlm` model checkpoint. */
  modelPath: string;
  /** Primary inference backend (`"cpu"`, `"gpu"`, or `"npu"`). Defaults to {@link LiteRTBackend.GPU}. */
  backend?: LiteRTBackend | string;
  /** Whether to enable speculative decoding when supported by the runtime. Defaults to `false`. */
  enableSpeculativeDecoding?: boolean;
  /** Optional directory for compiled LiteRT delegate caches. */
  cacheDir?: string | null;
  /** Optional override backend for audio encoder/decoder execution. */
  audioBackend?: LiteRTBackend | string | null;
  /** Optional override backend for vision encoder execution. */
  visionBackend?: LiteRTBackend | string | null;
  /** Loopback port for the managed LiteRT server (`0` selects an ephemeral port). */
  port?: number;
  /** Whether the runtime should attempt to download the model if missing. Defaults to `false`. */
  downloadIfMissing?: boolean;
  /** Optional explicit filesystem path override for the `localharness` binary. */
  binaryPath?: string | null;
  /**
   * Optional custom loopback server launcher (e.g., pointing to a local
   * `litert-lm` OpenAI server or Python helper bridge).
   */
  serverBaseUrl?: string | null;
}

/** Factory signature used to lazily bind {@link LiteRTAgentConfig.createStrategy} without circular imports. */
type LiteRTStrategyFactory = (
  cfg: LiteRTAgentConfig,
  deps: { toolRunner: ToolRunner; hookRunner: HookRunner },
) => ConnectionStrategy;

let _litertStrategyFactory: LiteRTStrategyFactory | null = null;

/**
 * Registers the concrete {@link ConnectionStrategy} factory used by
 * {@link LiteRTAgentConfig.createStrategy}.
 *
 * Called automatically when `litert-connection.ts` is imported to avoid a
 * circular dependency between configuration and strategy modules.
 *
 * @param factory - Factory constructing a strategy for a given {@link LiteRTAgentConfig}.
 */
export function registerLiteRTStrategyFactory(factory: LiteRTStrategyFactory): void {
  _litertStrategyFactory = factory;
}

/**
 * Agent configuration for running on-device LiteRT-LM models through `localharness`.
 *
 * Automatically applies lightweight capability and KV-cache-derived compaction
 * presets on construction unless explicitly overridden by the caller.
 */
export class LiteRTAgentConfig extends BaseLocalAgentConfig {
  /** Filesystem path to the `.litertlm` model checkpoint. */
  modelPath: string;
  /** Primary hardware execution backend for text generation. */
  backend: LiteRTBackend;
  /** Whether speculative decoding is enabled. */
  enableSpeculativeDecoding: boolean;
  /** Optional cache directory for compiled LiteRT artifacts. */
  cacheDir: string | null;
  /** Optional hardware backend override for audio processing. */
  audioBackend: LiteRTBackend | null;
  /** Optional hardware backend override for vision processing. */
  visionBackend: LiteRTBackend | null;
  /** Loopback port configured for the LiteRT server (`0` for ephemeral). */
  port: number;
  /** Whether missing model checkpoints should be downloaded automatically. */
  downloadIfMissing: boolean;
  /** Optional explicit path override for the `localharness` binary. */
  binaryPath: string | null;
  /** Base URL of an external/loopback LiteRT OpenAI-compatible server, if provided. */
  serverBaseUrl: string | null;

  /**
   * Creates a {@link LiteRTAgentConfig}, validating backend values and applying
   * lightweight capability and compaction defaults.
   *
   * @param init - LiteRT model, hardware, and local agent configuration options.
   * @throws {Error} If any backend option cannot be coerced to a valid {@link LiteRTBackend}.
   */
  constructor(init: LiteRTAgentConfigInit) {
    super(init);
    this.modelPath = init.modelPath;
    this.backend = coerceBackend(init.backend) ?? LiteRTBackend.GPU;
    this.enableSpeculativeDecoding = init.enableSpeculativeDecoding ?? false;
    this.cacheDir = init.cacheDir ?? null;
    this.audioBackend = coerceBackend(init.audioBackend);
    this.visionBackend = coerceBackend(init.visionBackend);
    this.port = init.port ?? 0;
    this.downloadIfMissing = init.downloadIfMissing ?? false;
    this.binaryPath = init.binaryPath ?? null;
    this.serverBaseUrl = init.serverBaseUrl ?? null;

    // Automatically apply lightweight presets matching Python SDK behavior
    const lightweightUpdates = this._computeLightweightPresets();
    this.capabilities = lightweightUpdates.capabilities;
    if (lightweightUpdates.compactionConfig) {
      this.compactionConfig = lightweightUpdates.compactionConfig;
    }
  }

  /**
   * Returns the default lightweight compaction threshold tailored to LiteRT's
   * default KV-cache and output token budgets.
   *
   * @returns A {@link CompactionConfig} derived via {@link deriveLiteRTCompactionConfig}.
   */
  protected override _defaultLightweightCompactionConfig(): CompactionConfig {
    return deriveLiteRTCompactionConfig();
  }

  /**
   * Creates a deep copy of this configuration with optional field overrides,
   * preserving {@link _explicitFields} tracking.
   *
   * @param updates - Partial property overrides applied to the cloned configuration.
   * @returns A new {@link LiteRTAgentConfig} instance with merged settings.
   */
  clone(updates: Record<string, unknown> = {}): this {
    const next = new LiteRTAgentConfig({
      modelPath: "modelPath" in updates ? (updates.modelPath as string) : this.modelPath,
      backend: "backend" in updates ? (updates.backend as LiteRTBackend) : this.backend,
      enableSpeculativeDecoding:
        "enableSpeculativeDecoding" in updates
          ? Boolean(updates.enableSpeculativeDecoding)
          : this.enableSpeculativeDecoding,
      cacheDir: "cacheDir" in updates ? (updates.cacheDir as any) : this.cacheDir,
      audioBackend: "audioBackend" in updates ? (updates.audioBackend as any) : this.audioBackend,
      visionBackend:
        "visionBackend" in updates ? (updates.visionBackend as any) : this.visionBackend,
      port: "port" in updates ? (updates.port as number) : this.port,
      downloadIfMissing:
        "downloadIfMissing" in updates
          ? Boolean(updates.downloadIfMissing)
          : this.downloadIfMissing,
      binaryPath: "binaryPath" in updates ? (updates.binaryPath as any) : this.binaryPath,
      serverBaseUrl:
        "serverBaseUrl" in updates ? (updates.serverBaseUrl as any) : this.serverBaseUrl,
      systemInstructions:
        "systemInstructions" in updates
          ? (updates.systemInstructions as any)
          : typeof this.systemInstructions === "string" || this.systemInstructions === null
            ? this.systemInstructions
            : this.systemInstructions.clone(),
      capabilities:
        "capabilities" in updates
          ? (updates.capabilities as any)
          : this.capabilities.clone(),
      tools: "tools" in updates ? (updates.tools as any) : [...this.tools],
      policies: "policies" in updates ? (updates.policies as any) : [...this.policies],
      hooks: "hooks" in updates ? (updates.hooks as any) : [...this.hooks],
      triggers: "triggers" in updates ? (updates.triggers as any) : [...this.triggers],
      mcpServers:
        "mcpServers" in updates
          ? (updates.mcpServers as any)
          : this.mcpServers.map((m) => m.clone()),
      workspaces: "workspaces" in updates ? (updates.workspaces as any) : [...this.workspaces],
      env: "env" in updates ? (updates.env as any) : this.env ? { ...this.env } : null,
      conversationId:
        "conversationId" in updates ? (updates.conversationId as any) : this.conversationId,
      sessionContinuationMode:
        "sessionContinuationMode" in updates
          ? (updates.sessionContinuationMode as any)
          : this.sessionContinuationMode,
      saveDir: "saveDir" in updates ? (updates.saveDir as any) : this.saveDir,
      appDataDir: "appDataDir" in updates ? (updates.appDataDir as any) : this.appDataDir,
      responseSchema:
        "responseSchema" in updates ? (updates.responseSchema as any) : this.responseSchema,
      skillsPaths: "skillsPaths" in updates ? (updates.skillsPaths as any) : [...this.skillsPaths],
      inlineSkills:
        "inlineSkills" in updates
          ? (updates.inlineSkills as any)
          : this.inlineSkills.map((s) => s.clone()),
      subagents:
        "subagents" in updates
          ? (updates.subagents as any)
          : this.subagents.map((s) => s.clone()),
      debugConfig:
        "debugConfig" in updates
          ? (updates.debugConfig as any)
          : this.debugConfig
            ? this.debugConfig.clone()
            : null,
      retryConfig:
        "retryConfig" in updates
          ? (updates.retryConfig as any)
          : this.retryConfig
            ? this.retryConfig.clone()
            : null,
      budgetConfig:
        "budgetConfig" in updates
          ? (updates.budgetConfig as any)
          : this.budgetConfig
            ? this.budgetConfig.clone()
            : null,
      compactionConfig:
        "compactionConfig" in updates
          ? (updates.compactionConfig as any)
          : this.compactionConfig
            ? this.compactionConfig.clone()
            : null,
    });
    next._explicitFields.clear();
    for (const f of this._explicitFields) next._explicitFields.add(f);
    for (const [k, v] of Object.entries(updates)) {
      if (v !== undefined) next._explicitFields.add(k);
    }
    return next as this;
  }

  /**
   * Instantiates the registered `LiteRTConnectionStrategy` for this configuration.
   *
   * @param deps - Runtime tool and hook runners bound to the session.
   * @returns A configured {@link ConnectionStrategy}.
   * @throws {Error} If `registerLiteRTStrategyFactory` has not been invoked yet.
   */
  createStrategy(deps: {
    toolRunner: ToolRunner;
    hookRunner: HookRunner;
  }): ConnectionStrategy {
    if (!_litertStrategyFactory) {
      throw new Error("LiteRTConnectionStrategy is not registered.");
    }
    return _litertStrategyFactory(this, deps);
  }
}
