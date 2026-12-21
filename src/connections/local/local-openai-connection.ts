/**
 * Connection strategy targeting an external local OpenAI-compatible server
 * (Ollama, LM Studio, vLLM) via `localharness` `gemmaEndpoint`.
 *
 * Port of `google.antigravity.connections.local.local_openai_connection` (v0.1.24).
 */

import { ModelTarget } from "../../models.js";
import { AntigravityValidationError } from "../../types.js";
import {
  LocalConnectionStrategy,
  LocalConnectionStrategyInit,
} from "./local-connection.js";
import {
  LocalOpenAIAgentConfig,
  registerLocalOpenAIStrategyFactory,
} from "./local-openai-connection-config.js";
import type { WireHarnessConfig } from "./proto-wire.js";

/**
 * Initialization options for {@link LocalOpenAIConnectionStrategy}.
 */
export interface LocalOpenAIConnectionStrategyInit extends LocalConnectionStrategyInit {
  /** Base HTTP URL of the OpenAI-compatible server forwarded to `gemmaEndpoint`. */
  baseUrl: string;
  /** Model name advertised by the OpenAI-compatible server. */
  modelName: string;
}

/**
 * Local connection strategy that routes text generation through an external
 * OpenAI-compatible HTTP endpoint via the `localharness` `gemmaEndpoint` field.
 */
export class LocalOpenAIConnectionStrategy extends LocalConnectionStrategy {
  /** Base URL of the target OpenAI-compatible inference server. */
  protected _baseUrl: string;
  /** Name of the text model served at {@link _baseUrl}. */
  protected _modelName: string;

  /**
   * Creates a {@link LocalOpenAIConnectionStrategy}.
   *
   * @param init - Harness initialization options plus `baseUrl` and `modelName`.
   */
  constructor(init: LocalOpenAIConnectionStrategyInit) {
    super(init);
    this._baseUrl = init.baseUrl;
    this._modelName = init.modelName;
  }

  /**
   * Validates that a non-empty {@link _baseUrl} has been configured before
   * spawning `localharness`.
   *
   * @throws {AntigravityValidationError} If `_baseUrl` is empty.
   */
  protected override _validateConnection(): void {
    if (!this._baseUrl) {
      throw new AntigravityValidationError(
        "LocalOpenAIConnectionStrategy requires a non-empty 'baseUrl'.",
      );
    }
  }

  /**
   * Builds the `localharness` wire configuration and appends the configured
   * OpenAI-compatible text model entry using `gemmaEndpoint`.
   *
   * @returns The ProtoJSON-compatible {@link WireHarnessConfig} payload.
   */
  override _buildHarnessConfig(): WireHarnessConfig {
    const cfg = super._buildHarnessConfig();
    const models = cfg.models ? [...cfg.models] : [];
    models.push({
      name: this._modelName,
      types: ["MODEL_TYPE_TEXT"],
      gemmaEndpoint: {
        baseUrl: this._baseUrl,
      },
    });
    cfg.models = models;
    return cfg;
  }
}

registerLocalOpenAIStrategyFactory((cfg: LocalOpenAIAgentConfig, deps) => {
  let modelName = "";
  let resolvedBaseUrl = cfg.baseUrl;
  if (cfg.model instanceof ModelTarget) {
    modelName = cfg.model.name ?? "";
    if (!resolvedBaseUrl && cfg.model.endpoint) {
      resolvedBaseUrl = cfg.model.endpoint.baseUrl;
    }
  } else if (typeof cfg.model === "string") {
    modelName = cfg.model;
  }

  return new LocalOpenAIConnectionStrategy({
    baseUrl: resolvedBaseUrl ?? "",
    modelName,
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
