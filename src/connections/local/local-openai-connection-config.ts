/**
 * Configuration for external OpenAI-compatible local servers (Ollama, LM Studio, vLLM).
 *
 * Port of `google.antigravity.connections.local.local_openai_connection_config` (v0.1.24).
 */

import type { HookRunner } from "../../hooks/hook-runner.js";
import { ModelTarget } from "../../models.js";
import type { ToolRunner } from "../../tools/tool-runner.js";
import { ConnectionStrategy } from "../connection.js";
import {
  BaseLocalAgentConfig,
  BaseLocalAgentConfigInit,
} from "./local-connection-config.js";

/**
 * Initialization options for {@link LocalOpenAIAgentConfig}.
 */
export interface LocalOpenAIAgentConfigInit extends BaseLocalAgentConfigInit {
  /** Model identifier string or {@link ModelTarget} served by the local OpenAI-compatible endpoint. */
  model?: string | ModelTarget | null;
  /** Base HTTP URL of the external OpenAI-compatible server (e.g., `"http://localhost:11434/v1"`). */
  baseUrl?: string | null;
  /** Optional explicit filesystem path override for the `localharness` binary. */
  binaryPath?: string | null;
}

/** Factory signature used to lazily bind {@link LocalOpenAIAgentConfig.createStrategy} without circular imports. */
type LocalOpenAIStrategyFactory = (
  cfg: LocalOpenAIAgentConfig,
  deps: { toolRunner: ToolRunner; hookRunner: HookRunner },
) => ConnectionStrategy;

let _openAiStrategyFactory: LocalOpenAIStrategyFactory | null = null;

/**
 * Registers the concrete {@link ConnectionStrategy} factory used by
 * {@link LocalOpenAIAgentConfig.createStrategy}.
 *
 * Called automatically when `local-openai-connection.ts` is imported to avoid
 * a circular module dependency between config and strategy classes.
 *
 * @param factory - Factory constructing a strategy for a given {@link LocalOpenAIAgentConfig}.
 */
export function registerLocalOpenAIStrategyFactory(factory: LocalOpenAIStrategyFactory): void {
  _openAiStrategyFactory = factory;
}

/**
 * Agent configuration targeting an external local OpenAI-compatible inference server
 * (such as Ollama, LM Studio, or vLLM) bridged through `localharness`.
 */
export class LocalOpenAIAgentConfig extends BaseLocalAgentConfig {
  /** Model name or cloned {@link ModelTarget} requested from the local OpenAI server. */
  model: string | ModelTarget | null;
  /** Base URL of the external OpenAI-compatible server, or `null` to resolve from `model.endpoint`. */
  baseUrl: string | null;
  /** Optional explicit path to the `localharness` executable. */
  binaryPath: string | null;

  /**
   * Creates a {@link LocalOpenAIAgentConfig} instance.
   *
   * @param init - Configuration options inherited from {@link BaseLocalAgentConfigInit} plus OpenAI server fields.
   */
  constructor(init: LocalOpenAIAgentConfigInit = {}) {
    super(init);
    this.model =
      init.model instanceof ModelTarget ? init.model.clone() : (init.model ?? null);
    this.baseUrl = init.baseUrl ?? null;
    this.binaryPath = init.binaryPath ?? null;
  }

  /**
   * Creates a deep copy of this configuration with optional field overrides,
   * preserving {@link _explicitFields} tracking for preset methods.
   *
   * @param updates - Partial property overrides applied to the cloned configuration.
   * @returns A new {@link LocalOpenAIAgentConfig} instance with the merged fields.
   */
  clone(updates: Record<string, unknown> = {}): this {
    const next = new LocalOpenAIAgentConfig({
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
      model:
        "model" in updates
          ? (updates.model as any)
          : this.model instanceof ModelTarget
            ? this.model.clone()
            : this.model,
      baseUrl: "baseUrl" in updates ? (updates.baseUrl as any) : this.baseUrl,
      binaryPath: "binaryPath" in updates ? (updates.binaryPath as any) : this.binaryPath,
    });
    next._explicitFields.clear();
    for (const f of this._explicitFields) next._explicitFields.add(f);
    for (const [k, v] of Object.entries(updates)) {
      if (v !== undefined) next._explicitFields.add(k);
    }
    return next as this;
  }

  /**
   * Instantiates the registered `LocalOpenAIConnectionStrategy` for this configuration.
   *
   * @param deps - Runtime tool and hook runners bound to the session.
   * @returns A configured {@link ConnectionStrategy}.
   * @throws {Error} If `registerLocalOpenAIStrategyFactory` has not been invoked yet.
   */
  createStrategy(deps: {
    toolRunner: ToolRunner;
    hookRunner: HookRunner;
  }): ConnectionStrategy {
    if (!_openAiStrategyFactory) {
      throw new Error("LocalOpenAIConnectionStrategy is not registered.");
    }
    return _openAiStrategyFactory(this, deps);
  }
}
