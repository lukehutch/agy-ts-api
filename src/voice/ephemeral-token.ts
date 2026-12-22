/**
 * Official Gemini Live Ephemeral Auth Token minter.
 *
 * Calls `POST https://generativelanguage.googleapis.com/v1alpha/auth_tokens`
 * on the backend server using the master Gemini API key, locking down session
 * parameters (`bidiGenerateContentSetup`) and returning a short-lived token
 * (`auth_tokens/...`) that a browser can use to connect directly to
 * `BidiGenerateContentConstrained?access_token=...` without ever exposing the
 * master API key to the browser.
 */

import {
  DEFAULT_GEMINI_LIVE_MODEL,
  GeminiLiveFunctionDeclaration,
  GeminiLiveRealtimeInputConfig,
} from "./gemini-live-client.js";

/** Official Gemini API `v1alpha` REST endpoint for creating ephemeral auth tokens. */
export const GEMINI_AUTH_TOKENS_ENDPOINT =
  "https://generativelanguage.googleapis.com/v1alpha/auth_tokens";

/**
 * Constrained Gemini Live WebSocket base URL that accepts an ephemeral
 * `access_token` query parameter instead of a master API key.
 */
export const GEMINI_LIVE_CONSTRAINED_WS_BASE =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained";

/**
 * Options for minting a server-constrained Gemini Live ephemeral auth token via
 * {@link mintGeminiLiveEphemeralToken}.
 */
export interface EphemeralTokenRequestOptions {
  /** Server-side master Gemini API key (never transmitted to untrusted clients). */
  apiKey: string;
  /**
   * Gemini Live model name (defaults to {@link DEFAULT_GEMINI_LIVE_MODEL}).
   * Automatically prefixed with `"models/"` if omitted.
   */
  model?: string;
  /** Optional prebuilt Gemini voice name (e.g., `"Kore"`). */
  voiceName?: string;
  /** Optional system prompt locked into the token's `bidiGenerateContentSetup`. */
  systemInstruction?: string;
  /** Optional function declarations locked into the token's Live session tools. */
  functionDeclarations?: GeminiLiveFunctionDeclaration[];
  /**
   * Optional realtime input VAD & turn-coverage settings locked into `bidiGenerateContentSetup`.
   * Defaults to `{ turnCoverage: "TURN_INCLUDES_ONLY_ACTIVITY" }` when omitted; pass
   * `{ automaticActivityDetection: { disabled: true }, turnCoverage: "TURN_INCLUDES_ONLY_ACTIVITY" }`
   * for client-side VAD zero-silence billing.
   */
  realtimeInputConfig?: GeminiLiveRealtimeInputConfig;
  /** Number of allowed Live sessions for this token (default `1`). */
  uses?: number;
  /** Lifetime of the active session in minutes, clamped to `[1, 60]` (default `30`). */
  sessionLifetimeMinutes?: number;
  /** Window to initiate the WebSocket handshake in minutes, clamped to `[1, 10]` (default `2`). */
  newSessionWindowMinutes?: number;
  /** Optional custom `fetch` implementation (for unit tests or custom proxies). */
  fetchFn?: typeof fetch;
  /** Optional override for the `auth_tokens` REST endpoint URL. */
  authTokensEndpoint?: string;
}

/**
 * Result returned by {@link mintGeminiLiveEphemeralToken} containing the
 * short-lived token, ready-to-connect constrained WebSocket URL, expiration
 * timestamps, and the locked session configuration.
 */
export interface EphemeralTokenResult {
  /** Short-lived ephemeral token resource name (e.g., `"auth_tokens/..."`). */
  token: string;
  /** Ready-to-use constrained Gemini Live WebSocket URL including `?access_token=...`. */
  wsUrl: string;
  /** ISO-8601 UTC timestamp when the active Live session expires. */
  expireTime: string;
  /** ISO-8601 UTC timestamp after which new WebSocket handshakes are rejected. */
  newSessionExpireTime: string;
  /** Exact `bidiGenerateContentSetup` payload locked server-side into the token. */
  lockedSetup: Record<string, unknown>;
}

/**
 * Mints a short-lived, setup-locked Gemini Live ephemeral auth token on the
 * backend so browser clients can connect directly to Gemini Live without ever
 * seeing the server's master API key.
 *
 * @param options - Token lifetime, voice/model setup constraints, and server API key.
 * @returns An {@link EphemeralTokenResult} containing the token, constrained `wsUrl`,
 *   expiration timestamps, and locked `bidiGenerateContentSetup` object.
 * @throws {Error} If `options.apiKey` is empty, the REST call returns a non-2xx
 *   HTTP status, or the response omits the token `name`.
 *
 * @example
 * ```ts
 * import { mintGeminiLiveEphemeralToken } from "@lukehutch/agy-ts-api/voice";
 *
 * const { wsUrl, expireTime } = await mintGeminiLiveEphemeralToken({
 *   apiKey: process.env.GEMINI_API_KEY!,
 *   voiceName: "Kore",
 *   systemInstruction: "You are a concise voice assistant.",
 *   sessionLifetimeMinutes: 15,
 * });
 * // Return `wsUrl` and `expireTime` from your backend API to the browser client.
 * ```
 */
export async function mintGeminiLiveEphemeralToken(
  options: EphemeralTokenRequestOptions,
): Promise<EphemeralTokenResult> {
  if (!options.apiKey || !options.apiKey.trim()) {
    throw new Error("mintGeminiLiveEphemeralToken requires a non-empty server apiKey.");
  }

  const now = Date.now();
  const sessionMinutes = Math.max(1, Math.min(60, options.sessionLifetimeMinutes ?? 30));
  const newSessionMinutes = Math.max(1, Math.min(10, options.newSessionWindowMinutes ?? 2));
  const expireTime = new Date(now + sessionMinutes * 60_000).toISOString();
  const newSessionExpireTime = new Date(now + newSessionMinutes * 60_000).toISOString();

  const rawModel = options.model ?? DEFAULT_GEMINI_LIVE_MODEL;
  const model = rawModel.startsWith("models/") ? rawModel : `models/${rawModel}`;

  const bidiGenerateContentSetup: Record<string, unknown> = {
    model,
    generationConfig: {
      responseModalities: ["AUDIO"],
      ...(options.voiceName
        ? {
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: options.voiceName },
              },
            },
          }
        : {}),
    },
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    realtimeInputConfig: {
      turnCoverage: "TURN_INCLUDES_ONLY_ACTIVITY",
      ...options.realtimeInputConfig,
    },
  };

  if (options.systemInstruction) {
    bidiGenerateContentSetup.systemInstruction = {
      parts: [{ text: options.systemInstruction }],
    };
  }
  if (options.functionDeclarations && options.functionDeclarations.length > 0) {
    bidiGenerateContentSetup.tools = [{ functionDeclarations: options.functionDeclarations }];
  }

  const body = {
    uses: options.uses ?? 1,
    expireTime,
    newSessionExpireTime,
    bidiGenerateContentSetup,
  };

  const baseEndpoint = options.authTokensEndpoint ?? GEMINI_AUTH_TOKENS_ENDPOINT;
  const url = `${baseEndpoint}?key=${encodeURIComponent(options.apiKey)}`;
  const fetchImpl = options.fetchFn ?? fetch;

  const resp = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!resp.ok) {
    const errBody = await resp.text().catch(() => "");
    throw new Error(
      `Failed to mint Gemini Live ephemeral token (HTTP ${resp.status}): ${errBody.slice(0, 300)}`,
    );
  }

  const data = (await resp.json()) as { name?: string };
  if (!data.name) {
    throw new Error("Gemini auth_tokens endpoint returned a response without a token name.");
  }

  const wsUrl = `${GEMINI_LIVE_CONSTRAINED_WS_BASE}?access_token=${encodeURIComponent(data.name)}`;
  return {
    token: data.name,
    wsUrl,
    expireTime,
    newSessionExpireTime,
    lockedSetup: bidiGenerateContentSetup,
  };
}
