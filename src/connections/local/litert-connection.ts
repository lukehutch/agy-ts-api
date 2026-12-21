/**
 * LiteRT local connection strategy.
 *
 * Validates the `.litertlm` model checkpoint and GPU availability, connects to
 * a configured LiteRT loopback OpenAI server (or spawns a `litert-lm` bridge if
 * available), and delegates to `LocalOpenAIConnectionStrategy`.
 *
 * Port of `google.antigravity.connections.local.litert_connection` (v0.1.24).
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { AntigravityValidationError } from "../../types.js";
import {
  DEFAULT_MAX_KV_CACHE_TOKENS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  LiteRTAgentConfig,
  LiteRTBackend,
  deriveLiteRTCompactionConfig,
  registerLiteRTStrategyFactory,
} from "./litert-connection-config.js";
import {
  LocalOpenAIConnectionStrategy,
  LocalOpenAIConnectionStrategyInit,
} from "./local-openai-connection.js";

/**
 * Initialization options for {@link LiteRTConnectionStrategy}.
 */
export interface LiteRTConnectionStrategyInit
  extends Omit<LocalOpenAIConnectionStrategyInit, "baseUrl" | "modelName"> {
  /** Filesystem path to the local `.litertlm` model checkpoint. */
  modelPath: string;
  /** Hardware execution backend (`cpu`, `gpu`, or `npu`). */
  backend: LiteRTBackend;
  /** Whether speculative decoding is enabled. */
  enableSpeculativeDecoding?: boolean;
  /** Optional directory for compiled LiteRT delegate caches. */
  cacheDir?: string | null;
  /** Optional hardware backend override for audio processing. */
  audioBackend?: LiteRTBackend | null;
  /** Optional hardware backend override for vision processing. */
  visionBackend?: LiteRTBackend | null;
  /** Loopback port configured for the LiteRT server (`0` for ephemeral). */
  port?: number;
  /** Whether missing checkpoints should be downloaded automatically. */
  downloadIfMissing?: boolean;
  /** Base URL of an external/loopback LiteRT OpenAI-compatible server. */
  serverBaseUrl?: string | null;
}

/**
 * Probes whether supported GPU acceleration hardware is present on the host.
 *
 * Checks for Apple Silicon (`hw.optional.arm64 === "1"`) via `sysctl` on macOS,
 * and checks for NVIDIA CUDA availability via `nvidia-smi` on other platforms.
 *
 * @returns `true` if Metal (Apple Silicon) or CUDA hardware is detected; otherwise `false`.
 */
export function checkGpuAccelerationAvailable(): boolean {
  if (process.platform === "darwin") {
    try {
      const out = execFileSync("sysctl", ["-n", "hw.optional.arm64"], {
        encoding: "utf8",
      }).trim();
      return out === "1";
    } catch {
      return false;
    }
  }
  try {
    execFileSync("nvidia-smi", [], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Connection strategy for on-device LiteRT-LM models, validating checkpoint
 * existence and host GPU acceleration before delegating to
 * {@link LocalOpenAIConnectionStrategy}.
 */
export class LiteRTConnectionStrategy extends LocalOpenAIConnectionStrategy {
  /** Filesystem path to the `.litertlm` model checkpoint. */
  readonly modelPath: string;
  /** Primary LiteRT execution backend. */
  readonly backend: LiteRTBackend;
  /** Whether speculative decoding is enabled. */
  readonly enableSpeculativeDecoding: boolean;
  /** Optional cache directory for compiled LiteRT artifacts. */
  readonly cacheDir: string | null;
  /** Optional hardware backend override for audio processing. */
  readonly audioBackend: LiteRTBackend | null;
  /** Optional hardware backend override for vision processing. */
  readonly visionBackend: LiteRTBackend | null;
  /** Loopback port configured for the LiteRT server. */
  readonly litertPort: number;
  /** Whether missing checkpoints should be downloaded automatically. */
  readonly downloadIfMissing: boolean;

  /**
   * Creates a {@link LiteRTConnectionStrategy}, defaulting compaction thresholds
   * via {@link deriveLiteRTCompactionConfig} when none is supplied.
   *
   * @param init - LiteRT model, backend, and local harness strategy options.
   */
  constructor(init: LiteRTConnectionStrategyInit) {
    const compactionConfig =
      init.compactionConfig ??
      deriveLiteRTCompactionConfig(DEFAULT_MAX_KV_CACHE_TOKENS, DEFAULT_MAX_OUTPUT_TOKENS);

    super({
      ...init,
      baseUrl: init.serverBaseUrl ?? "",
      modelName: path.basename(init.modelPath),
      compactionConfig,
    });
    this.modelPath = init.modelPath;
    this.backend = init.backend;
    this.enableSpeculativeDecoding = init.enableSpeculativeDecoding ?? false;
    this.cacheDir = init.cacheDir ?? null;
    this.audioBackend = init.audioBackend ?? null;
    this.visionBackend = init.visionBackend ?? null;
    this.litertPort = init.port ?? 0;
    this.downloadIfMissing = init.downloadIfMissing ?? false;
  }

  /**
   * Validates that {@link modelPath} exists on the local filesystem.
   *
   * @throws {AntigravityValidationError} If the configured model checkpoint does not exist.
   */
  protected override _validateConnection(): void {
    if (!fs.existsSync(this.modelPath)) {
      throw new AntigravityValidationError(
        `LiteRT model path does not exist: ${this.modelPath}`,
      );
    }
  }

  /**
   * Warns when GPU backend execution is requested on a host where neither Metal
   * nor CUDA acceleration can be verified.
   *
   * Skipped when `ANTIGRAVITY_ALLOW_CPU=1` is set or when {@link backend} is
   * {@link LiteRTBackend.CPU} or {@link LiteRTBackend.NPU}.
   */
  protected _validateHardware(): void {
    if (
      process.env.ANTIGRAVITY_ALLOW_CPU === "1" ||
      this.backend === LiteRTBackend.CPU ||
      this.backend === LiteRTBackend.NPU
    ) {
      return;
    }
    if (!checkGpuAccelerationAvailable()) {
      console.warn(
        "GPU acceleration hardware (Metal or CUDA) was not verified on this host. Set ANTIGRAVITY_ALLOW_CPU=1 or backend='cpu' to suppress this warning.",
      );
    }
  }

  /**
   * Validates host hardware, model checkpoint presence, and loopback server URL,
   * then starts the underlying `localharness` connection.
   *
   * @throws {AntigravityValidationError} If {@link modelPath} does not exist.
   * @throws {Error} If no `serverBaseUrl` was provided (in-process LiteRT bindings are Python-only).
   */
  override async start(): Promise<void> {
    this._validateHardware();
    this._validateConnection();
    if (!this._baseUrl) {
      throw new Error(
        "LiteRT in-process C++ bindings are Python-only ('litert-lm'). Start a local LiteRT-LM OpenAI loopback server (or Ollama/vLLM) and pass serverBaseUrl, or use LocalOpenAIAgentConfig.",
      );
    }
    await super.start();
  }
}

registerLiteRTStrategyFactory((cfg: LiteRTAgentConfig, deps) => {
  return new LiteRTConnectionStrategy({
    modelPath: cfg.modelPath,
    backend: cfg.backend,
    enableSpeculativeDecoding: cfg.enableSpeculativeDecoding,
    cacheDir: cfg.cacheDir,
    audioBackend: cfg.audioBackend,
    visionBackend: cfg.visionBackend,
    port: cfg.port,
    downloadIfMissing: cfg.downloadIfMissing,
    serverBaseUrl: cfg.serverBaseUrl,
    toolRunner: deps.toolRunner,
    hookRunner: deps.hookRunner,
    systemInstructions: cfg._getSystemInstructions(),
    capabilitiesConfig: cfg.capabilities,
    compactionConfig: cfg._getEffectiveCompactionConfig(),
    conversationId: cfg.conversationId,
    sessionContinuationMode: cfg.sessionContinuationMode,
    saveDir: cfg._getOrCreateSaveDir(),
    workspaces: cfg.workspaces,
    appDataDir: cfg.appDataDir,
    skillsPaths: cfg.skillsPaths,
    inlineSkills: cfg.inlineSkills,
    mcpServers: cfg.mcpServers,
    subagents: cfg.subagents,
    env: cfg.env,
    debugConfig: cfg.debugConfig,
    retryConfig: cfg.retryConfig,
    budgetConfig: cfg.budgetConfig,
    policies: [...cfg.policies],
    tools: cfg.tools,
    binaryPath: cfg.binaryPath,
  });
});
