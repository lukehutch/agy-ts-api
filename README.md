# `agy-ts-api`: The missing TypeScript API for Antigravity

(Not an official Google package)

A complete TypeScript port of the [Google Antigravity Python SDK](https://antigravity.google/docs/sdk/overview/) (`google-antigravity` v0.1.24) — extended with full programmatic control of the installed `agy` CLI beyond what the Python API offers (tested with **`agy 1.6.1`**), also covering the Agent Client Protocol (`agy acp`), the whole backend API of `agy`, voice and dictation with the `agy` login (no Gemini API key), and bidirectional Gemini Live Voice Mode over both **Server-Proxied WebRTC** (SRTP Opus + DataChannel, master key strictly server-side) and **Direct Browser-to-Gemini-Live** (short-lived constrained ephemeral tokens).

---

## Table of Contents

1. [Sources, Versions & Compatibility](#1-sources-versions--compatibility)
2. [Features Not in the Official Python SDK](#2-features-not-in-the-official-python-sdk)
3. [How the API Starts the `agy` Server & `localharness`](#3-how-the-api-starts-the-agy-server--localharness)
4. [Architecture](#4-architecture)
5. [Installation & Module Namespaces](#5-installation--module-namespaces)
6. [Quick Start Guides](#6-quick-start-guides)
7. [Layer 1: `Agent` API](#7-layer-1-agent-api)
8. [Layer 2: `Conversation` & `ChatResponse` API](#8-layer-2-conversation--chatresponse-api)
9. [Configuration & Backends (Layer 3)](#9-configuration--backends-layer-3)
10. [Model Targets & Endpoints (`models`)](#10-model-targets--endpoints-models)
11. [Custom Tools & Built-in Tools (`tools`)](#11-custom-tools--built-in-tools-tools)
12. [Declarative Safety Policies (`policy`)](#12-declarative-safety-policies-policy)
13. [Lifecycle Hooks (`hooks`)](#13-lifecycle-hooks-hooks)
14. [Proactive Triggers (`triggers`)](#14-proactive-triggers-triggers)
15. [Multimodal Content, Steps & Types (`types`)](#15-multimodal-content-steps--types-types)
16. [`agy` CLI Extensions (`AgyCliAgentConfig`, `AgyAcpClient`, `AgyCliManager`, `AgyHubAgentConfig`, `AgyHub`)](#16-agy-cli-extensions)
17. [Bidirectional Voice Mode & WebRTC Gateway (`voice`)](#17-bidirectional-voice-mode--webrtc-gateway-voice)
18. [Beta Workflows (`beta`)](#18-beta-workflows-beta)
19. [Utilities: Interactive REPL, OpenTelemetry & State (`utils`)](#19-utilities-interactive-repl-opentelemetry--state-utils)
20. [Error Hierarchy](#20-error-hierarchy)
21. [Source Tree Layout](#21-source-tree-layout)
22. [License](#22-license)

---

## 1. Sources, Versions & Compatibility

This SDK was built strictly from documented, publicly available specifications, official SDK sources, and installed CLI behavior:

| Source | Version / Reference | Role in This TypeScript SDK |
| --- | --- | --- |
| **Google Antigravity SDK Documentation** | `https://antigravity.google/docs/sdk/overview/` (Dec 2026) | Canonical architecture for Layer 1 (`Agent`), Layer 2 (`Conversation`/`ChatResponse`), Layer 3 (`Connection`/`ConnectionStrategy`), safety policies, hooks, triggers, workflows, and CLI behavior. |
| **Official Python SDK (`google-antigravity`)** | **`v0.1.24`** (PyPI, Apache-2.0) | Complete API parity blueprint (`__all__` top-level exports, types, model targets, policy precedence, hook contexts, schema conversion, LiteRT/LocalOpenAI configs, and the `localharness` length-prefixed protobuf stdio + ProtoJSON WebSocket wire protocol). Also supplies the `localharness` Go binary when using `LocalAgentConfig`. |
| **Google Antigravity CLI (`agy`)** | **`v1.6.1`** (verified locally via `agy --version`) | Known-working CLI target for `AgyCliAgentConfig` (`--input-format stream-json --output-format stream-json`), `AgyAcpClient` (`agy acp`), `AgyCliManager` (`models`, `usage --json`, `conversations`, `server`, `mcp`, `plugin`, `agents`, `remote-control`, `settings.json`), `AgyMicServeClient` (`agy mic-serve`), and `AgyHub`, `AgyHubAgentConfig`, `AgyVoiceClient` and `AgyDictationClient` (`agy --hub`). |
| **Google Gemini Live API** | `v1beta` `BidiGenerateContent` & `v1alpha` `auth_tokens` → `BidiGenerateContentConstrained` (`models/gemini-2.5-flash-native-audio-preview-12-2025`) | Official real-time bidirectional audio WebSocket protocol, input/output audio transcription, barge-in interruption, tool calling, and server-minted short-lived ephemeral tokens. |
| **Runtime Dependencies** | `werift@^0.29.4`, `opusscript@^0.1.1`, `ws@^8.18.0`, `zod@^3.24.2`, Node.js `>= 20`, TypeScript `5.8+` | Pure-TypeScript WebRTC (ICE/DTLS/SRTP/SCTP), Emscripten libopus 1.4 48 kHz codec, WebSocket transport, and typed Zod tool schemas (zero `node-gyp` native compilation required). |

**Known-working `agy` CLI version:** **`1.6.1`** (`agy --version` → `1.6.1`).

---

## 2. Features Not in the Official Python SDK

In addition to 100% parity with `google-antigravity` Python `v0.1.24`, this TypeScript SDK adds **15 capabilities** not yet present in the official Python SDK:

| # | Capability | Python SDK `v0.1.24` | `@lukehutch/agy-ts-api` (TypeScript) |
| --- | --- | --- | --- |
| 1 | **Google Account OAuth Streaming via `agy` CLI** | API key / Vertex ADC only | `AgyCliAgentConfig`, `AgyCliConnectionStrategy`, `AgyCliConnection` — multi-turn NDJSON streaming (`--input-format stream-json --output-format stream-json`) reusing `agy login` OAuth credentials. |
| 2 | **CLI Effort Levels, Modes & Remote/Sandbox Flags** | Only `ThinkingLevel` on `GeminiModelOptions` | Full support for `--effort none\|low\|medium\|high\|xhigh\|max`, `--mode default\|accept-edits\|auto\|plan`, `--agent`, `--sandbox`, `--add-dir`, `--continue`, `--remote-agent`, `--remote-control`, `--project`, `--print-timeout`, and per-session `--settings`. |
| 3 | **Agent Client Protocol (`agy acp`) Client** | Missing | `AgyAcpClient` — bidirectional JSON-RPC 2.0 client over stdio supporting `initialize`, `newSession`, `prompt`, `forkSession`, `cancelSession`, server notifications, and server-initiated requests. |
| 4 | **CLI Administration & `settings.json` Manager** | Missing | `AgyCliManager` — typed wrappers for `agy models`, `agy usage --json`, `agy agents`, `agy conversations list\|clean\|compact`, `agy server start\|status\|stop\|restart`, `agy mcp`, `agy plugin`, `agy remote-control`, `agy login --status`, `agy logout`, and reading/updating `~/.gemini/antigravity-cli/settings.json`. |
| 5 | **Gemini Live Voice Mode (`VoiceSession`)** | Missing | Real-time bidirectional voice partner bridging Gemini Live to any `Agent` or `Conversation` with all 7 voice bridge tools (`submit_task`, `steer_task`, `get_task_status`, `cancel_task`, `set_progress_updates`, `resolve_permission_prompt`, `resolve_question_prompt`), rolling 12 s spoken WAV clip buffer, half-duplex / full-duplex barge-in, and voice transcript capture. |
| 6 | **Custom Instant Voice Tools (`customTools`)** | Missing | `VoiceSessionOptions.customTools` lets host apps register low-latency domain tools alongside the 7 agent bridge tools. |
| 7 | **Voice Destructive-Action Safety Guard** | Missing | `classifyVoiceApprovalSafety` blocks voice approval of destructive operations (`rm`, `sudo`, `git push --force`, `mkfs`, etc.) while still permitting voice denial and explicit on-screen confirmation. |
| 8 | **Real-Time Voice Dictation (`VoiceDictationSession`)** | Missing | Streams 16 kHz PCM into Gemini Live transcription and emits interim/final draft text without auto-submitting (matching `/voice dictate`). |
| 9 | **`agy mic-serve` PCM Transport Client** | Missing | `AgyMicServeClient` + `pcm16ToWav()` for native 16 kHz / 24 kHz PCM streaming over `agy mic-serve` TCP sockets. |
| 10 | **Server-Proxied Bidirectional WebRTC Gateway** | Missing | `WebRtcVoicePeer`, `WebRtcVoiceGateway`, and `OpusAudioTranscoder` (`werift` + `opusscript`) — bridges browser SRTP Opus 48 kHz (with G.711 PCMU fallback) + `"voice-control"` `RTCDataChannel` to Gemini Live while keeping the master API key strictly on the server and enabling native browser hardware AEC3. |
| 11 | **Direct Browser-to-Gemini-Live Ephemeral Tokens** | Missing | `mintGeminiLiveEphemeralToken()` calls `POST /v1alpha/auth_tokens` with locked `bidiGenerateContentSetup` and returns short-lived single-use `BidiGenerateContentConstrained?access_token=...` URLs for zero-hop browser audio without exposing the master API key. |
| 12 | **TypeScript-Native Zod Tool Inference & `await using`** | Python decorators / `async with` | Compile-time argument inference via `defineTool({ parameters: z.object(...) })` and TC39 Explicit Resource Management (`Symbol.asyncDispose`) on `Agent`, `Conversation`, `ConnectionStrategy`, and `VoiceSession`. |
| 13 | **Voice With the `agy` Login (No API Key)** | Missing | `VoiceSession({ agy: {...} })`, `VoiceDictationSession({ agy: {...} })`, `AgyVoiceClient`, `AgyDictationClient` — live voice and dictation through a local `agy --hub` server, which connects to Google with the account `agy` is logged in to. |
| 14 | **The Whole `agy` Backend API** | Missing | `AgyHub` — typed calls to all 430 methods of `agy` 1.6.1's `LanguageServerService`, and `AgyHubAgentConfig`, which runs an `Agent` on that server with custom tools, MCP servers, skills, hooks and policies. |
| 15 | **Multi-Turn Sequential Prompt Queue (`PromptQueueSession`)** | Missing | `PromptQueueSession` (`conversation.createPromptQueue()` / `agent.createPromptQueue()` / `PromptQueueSession.fromHubConversation()`) — enqueues multiple prompts and drains them strictly sequentially as consecutive turns within a single multi-turn session until empty, with handles, streaming callbacks, cancellation, error isolation, and `waitForDrain()`. |

---

## 3. How the API Starts the `agy` Server & `localharness`

This SDK supports **three local execution backends**, and they start their server processes differently depending on which `AgentConfig` you choose:

### 3.1 Using the Installed `agy` CLI (`AgyCliAgentConfig`, `AgyAcpClient`, `AgyCliManager`)

- **Prerequisite:** Install the official `agy` CLI (tested with **`agy 1.6.1`**) and authenticate once via `agy login`. Installing `agy` installs the CLI binary and its built-in shared local server (`agy server`).
- **How the server starts:**
  1. **Automatic on-demand startup (default):** When you call `Agent.start(new AgyCliAgentConfig(...))`, `AgyCliConnectionStrategy.start()` spawns `agy --input-format stream-json --output-format stream-json ...` as a child process with piped stdio. By default, `agy` automatically attaches to an existing shared local CLI server or starts one in the background on demand so conversations and Agent View state persist across invocations.
  2. **Explicit shared-server lifecycle control (`AgyCliManager`):** You can explicitly start, inspect, stop, or safely restart the background `agy` server at any time:
     ```ts
     import { AgyCliManager } from "@lukehutch/agy-ts-api";

     const cli = new AgyCliManager();
     await cli.serverStart();                       // runs: agy server start
     const status = await cli.serverStatus();       // runs: agy server status
     await cli.serverRestart({ wait: true });       // runs: agy server restart --wait
     await cli.serverStop();                        // runs: agy server stop
     ```
  3. **Attach-only vs. embedded (no-daemon) modes:**
     - Set `attachServer: true` on `AgyCliAgentConfig` to pass `--server` (requires a running shared `agy` server and fails fast if none is active).
     - Set `noServer: true` to pass `--no-server` (runs an isolated embedded language server inside that single `agy` process without touching or spawning a shared daemon).
  4. **Agent Client Protocol (`AgyAcpClient`):** Calling `await acp.start()` spawns `agy acp` (with optional `--process-per-session`) and communicates over bidirectional newline-delimited JSON-RPC 2.0 on stdin/stdout.
- **Linux headless tip:** If `gnome-keyring` blocks non-interactive `agy` spawns on a Linux desktop, pass `env: { DISPLAY: "", SSH_CLIENT: "127.0.0.1 12345 22", SSH_TTY: "/dev/pts/0" }` (or wrap `agy` on `PATH`) so `agy` uses its own file-based OAuth token store without opening a desktop unlock dialog.

### 3.2 Using the `agy --hub` Server (`AgyHubAgentConfig`, `VoiceSession({ agy })`, `AgyHub`)

- **Prerequisite:** the `agy` CLI, logged in once. No API key is needed. The library never reads the login token: `agy` makes the requests to Google itself.
- **How the server starts:** the library runs `agy --hub --hub-port <free port>`, reads the one-time token from its output, exchanges it for a session token, and stops the server on `close()`. No browser window is opened.
- **Server options:** `binaryPath`, `port`, `cwd`, `env`, `extraArgs` and `startupTimeoutMs`, given to `AgyHub.start()` or as `hubOptions`.
- **Using a server that is already running:** `AgyHub.attach({ url, bootstrapToken })`, where `bootstrapToken` is the value after `#t=` in the URL that `agy --hub` prints. `close()` does not stop such a server.
- **Sharing a server:** pass one `AgyHub` as `hub` to several agents or voice sessions. A shared server is not stopped when they close.
- **Security:** the server listens on this computer only. Its voice WebSocket checks the `Origin` header but no token, so any local program that sends no `Origin` can open it.

### 3.3 Using `localharness` (`LocalAgentConfig`, `LocalOpenAIAgentConfig`, `LiteRTAgentConfig`)

- **Prerequisite:** `localharness` is the standalone Go binary bundled inside the official `google-antigravity` Python wheel (`pip install google-antigravity`), **not** inside the `agy` CLI binary. You do **not** need to pre-start a daemon — the SDK spawns and manages `localharness` automatically per agent session.
- **Binary discovery order (`discoverLocalHarnessBinary`):**
  1. Explicit `binaryPath` option on `LocalAgentConfig` / `LocalOpenAIAgentConfig` / `LiteRTAgentConfig`.
  2. `env.ANTIGRAVITY_HARNESS_PATH` or `process.env.ANTIGRAVITY_HARNESS_PATH`.
  3. `localharness` (or `localharness.exe` on Windows) found on `PATH`.
  4. Auto-discovered inside installed Python `site-packages/google/antigravity/...` platform wheels.
- **Step-by-step startup handshake (`LocalConnectionStrategy.start()`):**
  1. Spawns `localharness` with piped `stdin` / `stdout` / `stderr`.
  2. Encodes a binary protobuf `InputConfig` (`storageDirectory`, `clientInfo`, `env`) with a 4-byte little-endian uint32 length prefix and writes it to `stdin`.
  3. Reads a 4-byte length-prefixed binary protobuf `OutputConfig` back from `stdout`, receiving the ephemeral loopback `port` and per-process `apiKey`.
  4. Connects over WebSocket to `ws://localhost:<port>/` (with automatic loopback fallback to `127.0.0.1` and exponential retry) passing header `x-goog-api-key: <apiKey>`.
  5. Sends a ProtoJSON `InitializeConversationEvent` carrying the full `WireHarnessConfig` (models, tools, policies, hooks, MCP servers, subagents, skills, workspaces, compaction, budgets, retries) and awaits `initializeConversationResponse`.
  6. On `agent.close()` / `disconnect()`, sends `sessionEndRequest` (if `OnSessionEndHook`s are registered), closes the WebSocket and `stdin`, and waits cleanly for the child process to exit (escalating `SIGTERM` → `SIGKILL` if unresponsive).

---

## 4. Architecture

`@lukehutch/agy-ts-api` preserves the three-layer architecture of `google-antigravity` while adding a fourth real-time voice & WebRTC layer on top:

```text
┌────────────────────────────────────────────────────────────────────────────┐
│  Layer 4 (Extension): Bidirectional Voice & WebRTC (`src/voice/`)          │
│  WebRtcVoiceGateway (werift SRTP Opus + DataChannel)                       │
│  mintGeminiLiveEphemeralToken (v1alpha/auth_tokens -> Direct Live)         │
│  VoiceSession / VoiceDictationSession / GeminiLiveClient / AgyMicServe     │
│  AgyVoiceClient / AgyDictationClient (`agy --hub`, `agy` login)            │
├────────────────────────────────────────────────────────────────────────────┤
│  Layer 1: `Agent` (`src/agent.ts`)                                         │
│  Async lifecycle (`Agent.start`, `Agent.run`, `await using`), policy       │
│  validation, ToolRunner, HookRunner, TriggerRunner, `agent.beta`           │
├────────────────────────────────────────────────────────────────────────────┤
│  Layer 2: `Conversation` & `ChatResponse` (`src/conversation/`, `types.ts`)│
│  Stateful Step history, compaction indices, UsageMetadata diffs,           │
│  structured JSON output, cancellation, multi-cursor async iterators        │
├────────────────────────────────────────────────────────────────────────────┤
│  Layer 3: `Connection` & `ConnectionStrategy` (`src/connections/`)         │
│  • LocalAgentConfig        -> Go `localharness` (protobuf stdio + WS)      │
│  • LocalOpenAIAgentConfig  -> Ollama / LM Studio / vLLM via `localharness` │
│  • LiteRTAgentConfig       -> On-device `.litertlm` checkpoints            │
│  • AgyCliAgentConfig       -> Installed `agy` CLI (`stream-json` NDJSON)   │
│  • AgyHubAgentConfig       -> `agy --hub` server with the `agy` login      │
│  • AgyAcpClient            -> `agy acp` bidirectional JSON-RPC 2.0         │
│  • AgyCliManager           -> `agy` CLI management + `settings.json`       │
│  • AgyHub                  -> All 430 RPC methods of `agy --hub`           │
└────────────────────────────────────────────────────────────────────────────┘
```

---

## 5. Installation & Module Namespaces

Install with npm, pnpm, or yarn (Node.js `>= 20`, ESM):

```bash
npm install @lukehutch/agy-ts-api
```

All 39+ top-level symbols from `google.antigravity.__all__` plus the CLI and Voice extensions are exported from the root entrypoint, alongside 11 structured namespace exports (and subpath exports like `@lukehutch/agy-ts-api/voice`, `@lukehutch/agy-ts-api/policy`, `@lukehutch/agy-ts-api/hooks`, etc.):

```ts
import {
  // Core layers
  Agent,
  Conversation,
  ChatResponse,

  // Configs & strategies
  AgentConfig,
  LocalAgentConfig,
  LocalOpenAIAgentConfig,
  LiteRTAgentConfig,
  LiteRTBackend,
  AgyCliAgentConfig,
  AgyAcpClient,
  AgyCliManager,
  AgyHubAgentConfig,

  // `agy --hub` server
  AgyHub,
  AgyHubConversation,
  AgyRpcError,

  // Tools
  defineTool,
  ToolWithSchema,
  ToolContext,
  ToolRunner,

  // Voice & WebRTC
  VoiceSession,
  VoiceDictationSession,
  GeminiLiveClient,
  AgyVoiceClient,
  AgyDictationClient,
  AgyMicServeClient,
  WebRtcVoicePeer,
  WebRtcVoiceGateway,
  mintGeminiLiveEphemeralToken,
  OpusAudioTranscoder,
  linearResamplePcm16,

  // Submodule namespaces
  types,
  models,
  policy,
  hooks,
  triggers,
  tools,
  conversation,
  connections,
  beta,
  utils,
  voice,
} from "@lukehutch/agy-ts-api";
```

---

## 6. Quick Start Guides

### 6.1 Standard `localharness` Agent (Exact Python SDK Parity)

```ts
import {
  Agent,
  LocalAgentConfig,
  defineTool,
  policy,
  hooks,
} from "@lukehutch/agy-ts-api";
import { z } from "zod";

const lookupIssue = defineTool({
  name: "lookup_issue",
  description: "Look up an issue in the project tracker by key.",
  parameters: z.object({ issueKey: z.string() }),
  execute: async ({ issueKey }, ctx) => {
    ctx?.setState("lastIssueKey", issueKey);
    return { issueKey, title: "Fix WebSocket reconnect backoff", status: "open" };
  },
});

const config = new LocalAgentConfig({
  apiKey: process.env.GEMINI_API_KEY,
  workspaces: [process.cwd()],
  tools: [lookupIssue],
  policies: [policy.confirmRunCommand()],
  hooks: [
    hooks.postToolCall((result) => {
      console.error(`[tool] ${result.name} error=${result.error}`);
    }),
  ],
});

await Agent.run(config, async (agent) => {
  const response = await agent.chat("Summarize issue ENG-42 and suggest a fix.");
  for await (const delta of response) {
    process.stdout.write(delta);
  }
  console.log("\nUsage:", agent.conversation.lastTurnUsage);
});
```

### 6.2 Installed `agy` CLI (Google Account OAuth, Effort Levels & Modes)

```ts
import { Agent, AgyCliAgentConfig, AgyCliManager } from "@lukehutch/agy-ts-api";

const cli = new AgyCliManager();
if (!(await cli.isLoggedIn())) {
  throw new Error("Run `agy login` first.");
}
const usage = await cli.getUsage();
console.log("Account quota:", usage);

const config = new AgyCliAgentConfig({
  model: "gemini-4-neon-xhigh",
  effort: "xhigh",
  mode: "auto",
  sandbox: true,
  cwd: process.cwd(),
});

await Agent.run(config, async (agent) => {
  const reply = await agent.chat("Inspect git status and summarize recent changes.");
  console.log(await reply.text());
});
```

### 6.3 Voice With the `agy` Login (No Gemini API Key)

```ts
import { VoiceSession } from "@lukehutch/agy-ts-api";

const session = new VoiceSession({
  agy: { workspaces: [process.cwd()], voice: "Puck" },
  customTools: [
    {
      declaration: {
        name: "lookup_person",
        description: "Finds a person by name.",
        parameters: { type: "OBJECT", properties: { name: { type: "STRING" } }, required: ["name"] },
      },
      handler: ({ name }) => ({ name, city: "Lisbon" }),
    },
  ],
});
session.on("error", ({ error }) => console.error(error));
session.on("transcript", ({ entry }) => console.log(entry.role, entry.text));
session.on("audioOut", ({ data }) => speaker.write(data)); // 24 kHz mono PCM16
session.on("approvalRequested", ({ approval }) => showPrompt(approval)); // resolveApprovalOnScreen(...)

await session.start();
microphone.on("data", (pcm) => session.pushAudioPcm(pcm)); // 16 kHz mono PCM16
```

Keep sending audio during silence. In this mode `agy` connects the voice model to its own agent, so `agy` replaces `target` and `liveOptions`. The same session can be passed to `WebRtcVoicePeer` ([6.4](#64-server-proxied-bidirectional-webrtc-voice-master-api-key-strictly-server-side)). See [section 17](#17-bidirectional-voice-mode--webrtc-gateway-voice) for the differences from the API-key mode.

Dictation, which only turns speech into text, works the same way:

```ts
import { VoiceDictationSession } from "@lukehutch/agy-ts-api";

const dictation = new VoiceDictationSession({ agy: { languageCodes: ["en-US"] } });
dictation.on("transcript", ({ text }) => console.log(text)); // everything recognized so far
dictation.on("error", (err) => console.error(err));

await dictation.start();
microphone.on("data", (pcm) => dictation.pushAudioPcm(pcm)); // 16 kHz mono PCM16
// When the user has finished speaking:
const text = await dictation.stop(); // waits for the last words
```

### 6.4 Server-Proxied Bidirectional WebRTC Voice (Master API Key Strictly Server-Side)

```ts
import {
  Agent,
  VoiceSession,
  WebRtcVoiceGateway,
  WebRtcVoicePeer,
} from "@lukehutch/agy-ts-api";

const gateway = new WebRtcVoiceGateway();

// Inside your HTTP handler for POST /api/voice/webrtc/offer:
async function handleOffer(offerSdp: string, agent: Agent) {
  const voiceSession = new VoiceSession({
    target: agent,
    liveOptions: {
      apiKey: process.env.GEMINI_API_KEY!, // Stays strictly on the server
      voiceName: "Aoede",
    },
    settings: { fullDuplex: true },
  });

  const peer = gateway.registerPeer(new WebRtcVoicePeer({ voiceSession }));
  return await peer.acceptOffer(offerSdp); // { sessionId, sdp, type: "answer", iceCandidates, codec }
}
```

### 6.5 Direct Browser-to-Gemini-Live Voice (Short-Lived Ephemeral Token)

```ts
import { mintGeminiLiveEphemeralToken, voice } from "@lukehutch/agy-ts-api";

// Server-side route mints a single-use token without exposing the master API key:
const token = await mintGeminiLiveEphemeralToken({
  apiKey: process.env.GEMINI_API_KEY!,
  voiceName: "Kore",
  systemInstruction: "You are a warm, concise voice partner.",
  functionDeclarations: voice.VOICE_BRIDGE_FUNCTION_DECLARATIONS,
  sessionLifetimeMinutes: 30,
  newSessionWindowMinutes: 2,
});

// Send `token.wsUrl` (`BidiGenerateContentConstrained?access_token=auth_tokens/...`)
// and `token.lockedSetup` to the browser — master API key never leaves the server.
```

---

## 7. Layer 1: `Agent` API

Source: [`src/agent.ts`](./src/agent.ts)

`Agent` is the high-level lifecycle coordinator managing connection startup/teardown, policy compilation, tool registration, hook attachment, background triggers, and beta workflows.

| Method / Property | Signature | Description |
| --- | --- | --- |
| `new Agent(config)` | `(config: AgentConfig) => Agent` | Creates an unstarted agent bound to `config`. Validates policy compatibility and prepares tools/hooks/triggers. |
| `Agent.start(config)` | `(config: AgentConfig) => Promise<Agent>` | Constructs and starts an agent in one step. Supports `await using agent = await Agent.start(config)`. |
| `Agent.run(config, fn)` | `<T>(config: AgentConfig, fn: (agent: Agent) => Promise<T>) => Promise<T>` | Starts an agent, invokes `fn(agent)`, and guarantees `close()` in `finally`. |
| `agent.start()` | `() => Promise<this>` | Starts the underlying `ConnectionStrategy`, opens a `Conversation`, fires `OnSessionStartHook`, and launches registered `Trigger`s. |
| `agent.close()` | `() => Promise<void>` | Cancels triggers, fires `OnSessionEndHook`, disconnects the `Conversation`, and closes the `ConnectionStrategy`. |
| `agent[Symbol.asyncDispose]()` | `() => Promise<void>` | Alias for `close()` enabling TypeScript 5.2+ `await using`. |
| `agent.chat(prompt)` | `(prompt: Content) => Promise<ChatResponse>` | Sends a user turn (text, multimodal parts, or `SlashCommand`) and returns a streaming `ChatResponse`. |
| `agent.beta.runWorkflow(opts)` | `(opts: RunWorkflowOptions) => Promise<WorkflowResult>` | Validates and runs a Python `run_workflow` script via the harness. |
| `agent.isStarted` | `boolean` | Whether `start()` has completed and `close()` has not yet been called. |
| `agent.conversation` | `Conversation` | Active Layer 2 `Conversation` (throws if not started). |
| `agent.conversationId` | `string \| null` | Active trajectory / conversation ID once started. |
| `agent.sandboxStatus` | `SandboxStatus \| null` | OS sandbox enforcement status reported by the backend. |

---

## 8. Layer 2: `Conversation` & `ChatResponse` API

Sources: [`src/conversation/conversation.ts`](./src/conversation/conversation.ts), [`src/types.ts`](./src/types.ts)

### `Conversation`

Stateful multi-turn wrapper over a Layer 3 `Connection`. Tracks full `Step` history, turn boundaries, compaction indices, cumulative and per-turn token `UsageMetadata`, and structured outputs.

| Method / Property | Signature | Description |
| --- | --- | --- |
| `Conversation.create(strategy, opts?)` | `(strategy: ConnectionStrategy, opts?: Omit<ConversationOptions, "history">) => Promise<Conversation>` | Starts a `ConnectionStrategy`, connects, seeds any restored history, and owns strategy teardown on `close()`. |
| `Conversation.withStrategy(strategy, fn, opts?)` | `<T>(strategy, fn, opts?) => Promise<T>` | Scoped helper guaranteeing `close()` after `fn(conv)` resolves or rejects. |
| `conv.chat(prompt?, options?)` | `(prompt?: Content \| null, options?: Record<string, unknown>) => Promise<ChatResponse>` | Sends a prompt (or resumes on `null`) and returns a lazily buffered `ChatResponse`. |
| `conv.send(prompt, options?)` | `(prompt: Content \| null, options?: Record<string, unknown>) => Promise<void>` | Low-level send without creating a `ChatResponse`. |
| `conv.receiveSteps()` | `() => AsyncIterableIterator<Step>` | Raw async iterator yielding `Step` updates from the connection. |
| `conv.receiveChunks()` | `() => AsyncIterableIterator<StreamChunk \| ToolCall>` | Yields normalized text/thought deltas and tool call events. |
| `conv.cancel()` | `() => Promise<void>` | Cancels the active in-flight turn. |
| `conv.waitForIdle()` | `() => Promise<void>` | Resolves once the connection finishes all pending work. |
| `conv.waitForWakeup(timeoutSeconds?)` | `(timeoutSeconds?: number) => Promise<boolean>` | Blocks until a background trigger wakes the conversation (or timeout elapses). |
| `conv.history` | `Step[]` | Ordered list of recorded steps (bounded by `maxHistorySize` if set). |
| `conv.lastResponse` | `string` | Concatenated assistant text from the most recent completed turn. |
| `conv.turnCount` | `number` | Number of user turns sent in this conversation. |
| `conv.compactionIndices` | `number[]` | Step indices where automatic context compaction occurred. |
| `conv.totalUsage` | `UsageMetadata` | Cumulative token counts across the entire session. |
| `conv.lastTurnUsage` | `UsageMetadata \| null` | Token usage delta for the most recent turn. |
| `conv.trajectoryUsages` | `Record<string, UsageMetadata>` | Per-trajectory token usage map (including subagents). |
| `conv.getLastStructuredOutput()` | `() => unknown` | Parsed JSON object when `responseSchema` was configured. |
| `conv.clearHistory()` | `() => void` | Clears in-memory step history. |
| `conv.close()` / `conv.disconnect()` | `() => Promise<void>` | Closes the connection (and owned strategy, if created via `Conversation.create`). |

### `ChatResponse`

`ChatResponse` supports **multiple independent cursors** over a single buffered stream — you can iterate text deltas, thoughts, and tool calls concurrently or call `.text()` after partial iteration without losing chunks.

| Method / Property | Signature | Description |
| --- | --- | --- |
| `for await (const delta of resp)` | `AsyncIterable<string>` | Streams assistant text deltas as they arrive. |
| `resp.thoughts` | `AsyncIterable<string>` | Streams model reasoning / thought deltas. |
| `resp.toolCalls` | `AsyncIterable<ToolCall>` | Streams tool call invocations emitted during the turn. |
| `resp.chunks` | `AsyncIterable<StreamChunk \| ToolCall>` | Streams raw interleaved `StreamChunk` and `ToolCall` items. |
| `resp.text()` | `() => Promise<string>` | Drains the turn and returns the complete assistant text. |
| `resp.thought()` | `() => Promise<string>` | Drains the turn and returns all accumulated reasoning text. |
| `resp.parsed<T>()` | `<T = unknown>() => Promise<T>` | Drains the turn and returns parsed structured JSON output (throws if no valid JSON output). |
| `resp.cancel()` | `() => Promise<void>` | Cancels the in-flight turn (`AntigravityCancelledError` on cancellation). |
| `resp.isDone` | `boolean` | `true` once the turn stream has reached completion. |
| `resp.usage` | `UsageMetadata \| null` | Turn token usage delta once complete. |
| `resp.stopReason` | `StopReason` | Terminal stop reason (`END_TURN`, `MAX_TOKENS`, `CANCELLED`, `BUDGET_EXCEEDED`, etc.). |

---

## 9. Configuration & Backends (Layer 3)

Sources: [`src/connections/`](./src/connections/)

### Common `AgentConfigInit` Options

All configuration subclasses (`LocalAgentConfig`, `LocalOpenAIAgentConfig`, `LiteRTAgentConfig`, `AgyCliAgentConfig`) inherit `AgentConfig`:

| Option | Type | Description |
| --- | --- | --- |
| `systemInstructions` | `string \| CustomSystemInstructions \| TemplatedSystemInstructions \| null` | Override or extend the default system prompt sections (`SystemInstructionSection`). |
| `capabilities` | `CapabilitiesConfig` | Enable/disable built-in tool sets (`enableTools`, `disableTools`, `enableSandbox`, `enableBrowser`, `runCommandConfig`, `toolOutputTruncationConfig`, etc.). |
| `tools` | `Array<RegisteredTool \| string>` | Custom in-process tools (`defineTool`, `ToolWithSchema`, or functions) and/or built-in tool names. |
| `policies` | `PolicyOrList[]` | Declarative allow/deny/ask-user/auto permission rules. |
| `hooks` | `Hook[]` | Lifecycle inspect/decide/transform hooks. |
| `triggers` | `Trigger[]` | Proactive background triggers (`every`, `onFileChange`, custom `trigger`). |
| `mcpServers` | `Array<McpStdioServer \| McpStreamableHttpServer>` | External Model Context Protocol servers. |
| `workspaces` | `string[] \| string` | Allowed workspace root directories (defaults to `[process.cwd()]`). |
| `conversationId` | `string \| null` | Existing conversation ID to resume or fork. |
| `sessionContinuationMode` | `SessionContinuationMode \| null` | `RESUME` or `FORK` when reusing `conversationId`. |
| `saveDir` / `appDataDir` | `string \| null` | State persistence and application data directories. |
| `responseSchema` | `Record<string, unknown> \| z.ZodTypeAny \| string \| null` | Enforce structured JSON output (accepts Zod schemas, raw JSON Schema objects, or JSON Schema strings). |
| `skillsPaths` / `inlineSkills` | `string[]` / `InlineSkill[]` | External skill directories or inline skill definitions. |
| `subagents` | `SubagentConfig[]` | Named subagent definitions with scoped capabilities, skills (`SubagentInheritSkillsConfig` / `SubagentNoneSkillsConfig` / `SubagentOverrideSkillsConfig`), and model targets. |
| `budgetConfig` | `BudgetConfig` | Token/cost/turn caps (`maxTotalTokens`, `maxCostUsd`, `maxTurns`, `scope: BudgetScope`). |
| `compactionConfig` | `CompactionConfig` | Automatic context window compaction (`tokenThreshold`). |
| `retryConfig` | `RetryConfig` | API retry (`ModelAPIRetryConfig`) and invalid-output retry (`ModelOutputRetryConfig`) policies. |
| `debugConfig` | `DebugConfig \| boolean \| null` | Logging verbosity (`"debug" \| "info" \| "warn" \| "error"`) and server-side tracing toggle. |

#### Preset Helpers on `AgentConfig`

- `config.clone(updates?)` — Immutable copy with field overrides.
- `config.lightweight()` — Returns a cloned config tuned for low-overhead / small-context runs (minimal capabilities + tighter compaction).
- `config.eval(thinkingLevel?)` — Returns a cloned config optimized for deterministic evaluation runs (with optional `ThinkingLevel`).

### Backend Configuration Classes

| Class | Source | Target Runtime | Key Specific Options |
| --- | --- | --- | --- |
| `LocalAgentConfig` | [`local-connection-config.ts`](./src/connections/local/local-connection-config.ts) | Go `localharness` binary (length-prefixed protobuf stdio handshake + WebSocket ProtoJSON frames) | `model`, `models`, `apiKey`, `vertex`, `project`, `location`, `binaryPath`, `env` |
| `LocalOpenAIAgentConfig` | [`local-openai-connection-config.ts`](./src/connections/local/local-openai-connection-config.ts) | Ollama, LM Studio, vLLM, or any OpenAI-compatible HTTP endpoint via `localharness` `gemmaEndpoint` | `model`, `baseUrl`, `binaryPath`, `env` |
| `LiteRTAgentConfig` | [`litert-connection-config.ts`](./src/connections/local/litert-connection-config.ts) | On-device `.litertlm` checkpoints with KV-cache-derived compaction (`deriveLiteRTCompactionConfig`) | `modelPath`, `backend` (`LiteRTBackend.CPU \| GPU \| NPU`), `enableSpeculativeDecoding`, `cacheDir`, `audioBackend`, `visionBackend`, `port`, `downloadIfMissing`, `serverBaseUrl` |
| `AgyCliAgentConfig` | [`agy-cli-connection.ts`](./src/connections/local/agy-cli-connection.ts) | Installed `agy` CLI (`--input-format stream-json --output-format stream-json`) reusing Google Account OAuth | `binaryPath`, `cwd`, `model`, `effort`, `mode`, `agent`, `addDirs`, `continueMostRecent`, `sandbox`, `noServer`, `attachServer`, `sessionSettings`, `remoteAgent`, `remoteControl`, `project`, `printTimeout` |
| `AgyHubAgentConfig` | [`agy-hub-connection.ts`](./src/connections/local/agy-hub-connection.ts) | Local `agy --hub` server with the `agy` login; supports custom tools, hooks and policies | `model`, `hub`, `hubOptions` |

---

## 10. Model Targets & Endpoints (`models`)

Source: [`src/models.ts`](./src/models.ts)

- **Defaults:** `DEFAULT_MODEL = "gemini-4-hydrogen"`, `DEFAULT_IMAGE_GENERATION_MODEL = "gemini-3.1-flash-lite-image"`.
- **Enums:**
  - `ThinkingLevel`: `MINIMAL`, `LOW`, `MEDIUM`, `HIGH`, `EXTRA_HIGH` (`"xhigh"`).
  - `ServiceTier`: `STANDARD`, `PRIORITY`, `FLEX`.
  - `ModelType`: `TEXT`, `IMAGE`.
- **Classes:**
  - `GeminiModelOptions({ thinkingLevel, serviceTier, maxOutputTokens })`
  - `GeminiAPIEndpoint({ apiKey, baseUrl, httpHeaders, options })`
  - `VertexEndpoint({ project, location, apiKey, baseUrl, httpHeaders, options })`
  - `ModelTarget({ name, types, endpoint })`

```ts
import { LocalAgentConfig, models } from "@lukehutch/agy-ts-api";

const config = new LocalAgentConfig({
  model: new models.ModelTarget({
    name: "gemini-4-neon",
    endpoint: new models.GeminiAPIEndpoint({
      apiKey: process.env.GEMINI_API_KEY,
      options: new models.GeminiModelOptions({
        thinkingLevel: models.ThinkingLevel.EXTRA_HIGH,
        serviceTier: models.ServiceTier.PRIORITY,
      }),
    }),
  }),
});
```

---

## 11. Custom Tools & Built-in Tools (`tools`)

Sources: [`src/tools/tool-runner.ts`](./src/tools/tool-runner.ts), [`src/tools/tool-context.ts`](./src/tools/tool-context.ts), [`src/tools/schema-utils.ts`](./src/tools/schema-utils.ts)

Use `defineTool()` with either a **Zod schema** (recommended — full compile-time argument inference + runtime validation) or a raw **JSON Schema** object:

```ts
import { defineTool } from "@lukehutch/agy-ts-api";
import { z } from "zod";

const calculateDuration = defineTool({
  name: "calculate_duration",
  description: "Compute elapsed seconds between two Unix timestamps.",
  parameters: z.object({
    startSec: z.number().int(),
    endSec: z.number().int(),
  }),
  execute: ({ startSec, endSec }, ctx) => {
    const durationSec = endSec - startSec;
    ctx?.setState("lastDurationSec", durationSec);
    return { durationSec };
  },
});
```

- **`ToolWithSchema`**: Underlying class wrapping `{ name, description, inputSchema, zodSchema, fn, injectContext }`.
- **`ToolContext`**: Optional 2nd argument providing scoped session state (`getState(key, defaultValue?)`, `setState(key, value)`).
- **`ToolRunner`**: Manages tool registration (`register`, `unregister`, `hasTool`, `toolNames`) and executes tool calls (`execute`, `processToolCalls`).
- **`BuiltinTools` & `BuiltinToolSets`** (in `types`): Enumerates built-in harness tools (`VIEW_FILE`, `EDIT_FILE`, `WRITE_TO_FILE`, `RUN_COMMAND`, `GREP_SEARCH`, `FIND_BY_NAME`, `SEARCH_WEB`, `ASK_QUESTION`, etc.) and grouped presets.

---

## 12. Declarative Safety Policies (`policy`)

Sources: [`src/hooks/policy.ts`](./src/hooks/policy.ts), [`src/policy/index.ts`](./src/policy/index.ts)

### Precedence Order (Highest → Lowest)

1. Specific tool `DENY`
2. Specific tool `ASK_USER`
3. Specific tool `ALLOW`
4. MCP server wildcard `DENY` (`server/*`)
5. MCP server wildcard `ASK_USER`
6. MCP server wildcard `ALLOW`
7. Global wildcard `DENY` (`*`)
8. Global wildcard `ASK_USER` (`*`)
9. Global wildcard `ALLOW` (`*`)

### Policy Constructors

| Helper | Description |
| --- | --- |
| `policy.allow(toolOrMcp, ...)` | Approves matching tool calls (supports optional async `when(args, toolCall)` predicate). |
| `policy.deny(toolOrMcp, ...)` | Rejects matching tool calls with an optional `reason` surfaced back to the model. |
| `policy.askUser(toolOrMcp, { handler, when, reason })` | Invokes an async `AskUserHandler: (toolCall, reason?) => boolean \| Promise<boolean>`. |
| `policy.allowAll()` / `policy.denyAll()` | Global wildcard allow or deny (`"*"`). |
| `policy.confirmRunCommand(handler?)` | Requires confirmation before `run_command` executions while allowing non-shell tools. |
| `policy.safeDefaults(handler)` | Safe baseline: allows read-only tools and asks user before edits or shell commands. |
| `policy.workspaceOnly(workspaces?)` | Enforces `WORKSPACE_CONTAINMENT_ENABLED` so file operations stay inside declared workspaces. |
| `policy.auto({ handler?, model? })` | Enables model-assisted automatic risk classification (`AutoPolicy`), escalating risky calls to `handler`. |
| `policy.enforce(policies, opts?)` | Compiles a policy list into a standalone `PreToolCallDecideHook`. |
| `policy.toPolicyConfigProto(policies)` | Serializes static/dynamic rules into the `localharness` wire `WirePolicyConfig` + dynamic lookup map. |

---

## 13. Lifecycle Hooks (`hooks`)

Sources: [`src/hooks/hooks.ts`](./src/hooks/hooks.ts), [`src/hooks/hook-runner.ts`](./src/hooks/hook-runner.ts)

Three hierarchical context scopes inherit from `StateStore` (`get`, `set`, `delete`, `has` with parent fallback):

```text
SessionContext  ──▶  TurnContext  ──▶  OperationContext
(whole session)       (single turn)     (single tool/step)
```

| Hook Class | Factory Helper | Category | Input (`data`) | Return Type |
| --- | --- | --- | --- | --- |
| `OnSessionStartHook` | `hooks.onSessionStart(fn)` | Inspect | `null` | `void` |
| `OnSessionEndHook` | `hooks.onSessionEnd(fn)` | Inspect | `null` | `void` |
| `PreTurnHook` | `hooks.preTurn(fn)` | Decide | `Content` | `HookResult` |
| `PostTurnHook` | `hooks.postTurn(fn)` | Inspect | `string` | `void` |
| `PreToolCallDecideHook` | `hooks.preToolCallDecide(fn)` | Decide | `ToolCall` | `HookResult` |
| `PostToolCallHook` | `hooks.postToolCall(fn)` | Inspect | `ToolResult` | `void` |
| `OnToolErrorHook` | `hooks.onToolError(fn)` | Transform | `Error` | `string \| null \| undefined` |
| `OnInteractionHook` | `hooks.onInteraction(fn)` | Transform | `AskQuestionInteractionSpec` | `QuestionHookResult` |
| `OnCompactionHook` | `hooks.onCompaction(fn)` | Inspect | `Step` | `void` |
| `StopHook` | `hooks.stop(fn)` | Transform | `StopArgs` | `StopHookResult` |

---

## 14. Proactive Triggers (`triggers`)

Sources: [`src/triggers/triggers.ts`](./src/triggers/triggers.ts), [`src/triggers/helpers.ts`](./src/triggers/helpers.ts), [`src/triggers/trigger-runner.ts`](./src/triggers/trigger-runner.ts)

```ts
import { LocalAgentConfig, triggers } from "@lukehutch/agy-ts-api";

const watchNotes = triggers.onFileChange(
  "./notes",
  async (ctx, changes) => {
    const summary = changes.map((c) => `${c.kind}: ${c.path}`).join(", ");
    await ctx.send(`Files changed in notes/: ${summary}`);
  },
  { debounceMs: 500, recursive: true },
);

const heartbeat = triggers.every(60, async (ctx) => {
  await ctx.send("Check pending background research tasks.");
});

const config = new LocalAgentConfig({
  apiKey: process.env.GEMINI_API_KEY,
  triggers: [watchNotes, heartbeat],
});
```

- **`triggers.trigger(fn)`**: Marks any `(ctx: TriggerContext) => Promise<void>` as a managed trigger (respects `ctx.signal: AbortSignal` on shutdown).
- **`triggers.every(intervalSeconds, callback)`**: Periodic interval trigger.
- **`triggers.onFileChange(watchPath, callback, { debounceMs?, recursive? })`**: Debounced filesystem watcher emitting `FileChange` (`ADDED`, `MODIFIED`, `DELETED`).

---

## 15. Multimodal Content, Steps & Types (`types`)

Source: [`src/types.ts`](./src/types.ts)

- **Prompt Content (`Content`)**: Accepts a plain `string`, a `SlashCommand`, or an array of `ContentPrimitive` objects: `Text`, `Thought`, `Image`, `Audio`, `Video`, `Document`.
- **Media Helpers**: `fromFile(filePath, opts?)` and `fromBytes(data, mimeType, opts?)` auto-select the right `MediaPrimitive` subclass from MIME type / extension.
- **Step Inspection**: `Step` (`id`, `stepIndex`, `trajectoryId`, `type: StepType`, `source: StepSource`, `target: StepTarget`, `status: StepStatus`, `content`, `contentDelta`, `thought`, `toolCall`, `toolResult`, `usage`, `isCompleteResponse`).
- **Slash Commands**: `new SlashCommand(BuiltinSlashCommandName.COMPACT)` or custom command names.

---

## 16. `agy` CLI Extensions

Source: [`src/connections/local/agy-cli-connection.ts`](./src/connections/local/agy-cli-connection.ts)

### `AgyCliAgentConfig` / `AgyCliConnectionStrategy` / `AgyCliConnection`

Spawns `agy --input-format stream-json --output-format stream-json` for multi-turn streaming conversations using cached Google Account OAuth credentials (`agy login`), supporting `model`, `effort`, `mode`, `agent`, `addDirs`, `continueMostRecent`, `sandbox`, `dangerouslySkipPermissions`, `noServer`, `attachServer`, `remoteAgent`, `remoteControl`, `project`, `newProject`, `printTimeout`, and `sessionSettings` (`AgyCliSettings`).

### `AgyAcpClient`

Bidirectional JSON-RPC 2.0 client over stdio for `agy acp` (Agent Client Protocol):

```ts
import { AgyAcpClient } from "@lukehutch/agy-ts-api";

const acp = new AgyAcpClient({
  cwd: process.cwd(),
  onNotification: (method, params) => console.log("[acp]", method, params),
});
await acp.start();
await acp.initialize({ name: "my-ide", version: "1.0.0" });
const session = await acp.newSession(process.cwd());
// Also supports: acp.prompt(id, text), acp.forkSession(id), acp.cancelSession(id), acp.request(method, params)
await acp.close();
```

### `AgyCliManager`

Typed administrative wrapper around `agy` subcommands and `~/.gemini/antigravity-cli/settings.json`:
- **Auth & Info:** `version()`, `isLoggedIn()`, `logout()`, `listModels()`, `getUsage()`, `listAgents()`
- **Conversations:** `listConversations()`, `cleanConversations()`, `compactConversations()`
- **Shared Local Server:** `serverStatus()`, `serverStart()`, `serverStop()`, `serverRestart({ wait?, force? })`
- **Extensions & Remote:** `listMcpServers()`, `listPlugins()`, `remoteControlStatus()`, `remoteControlStart()`, `remoteControlStop()`
- **Settings:** `readSettings()`, `updateSettings(patch)`

### `AgyHubAgentConfig`

Runs an `Agent` on `agy --hub` with the `agy` login. Custom tools, MCP servers, skills, response schemas, hooks and policies work:

```ts
import { Agent, AgyHubAgentConfig } from "@lukehutch/agy-ts-api";

await Agent.run(new AgyHubAgentConfig({ tools: [lookupPerson] }), async (agent) => {
  console.log(await (await agent.chat("Where is Ada?")).text());
});
```

To talk to such an agent, open a voice call on its conversation. Its policies, hooks and tools then also apply to spoken requests:

```ts
import { Agent, AgyHubAgentConfig, type AgyHubConnection } from "@lukehutch/agy-ts-api";
import { VoiceSession } from "@lukehutch/agy-ts-api/voice";

const agent = await new Agent(new AgyHubAgentConfig()).start();
const { hubConversation } = agent.conversation.connection as AgyHubConnection;
const voice = new VoiceSession({ agy: { hub: hubConversation!.hub, conversation: hubConversation! } });
await voice.start();
```

Differences from the other backends:

- Settings that `agy` cannot apply throw an error instead of being ignored: `saveDir`, `appDataDir`, static `subagents`, retry, budget and compaction settings, `maxSubagentDepth`, `allowedSubagents`, `runCommandConfig`, `toolOutputTruncationConfig`, `mcpMaxOutputBytes` and `auto()` policies.
- `conversationId` continues a conversation in a new one with its own id, because `agy` cannot change the settings of an existing conversation. Save `agent.conversationId` after each start.
- `agy` 1.6.1 does not offer `list_directory`, `search_directory`, `find_file` and `read_url_content`. The only subagent type is a copy of the agent itself.
- Pre-step and post-step hooks and workflow progress are not reported.

### `AgyHub`

Typed access to every method of the server. The types in [`agy-rpc-types.ts`](./src/connections/local/agy-rpc-types.ts) are generated from the descriptors inside the `agy` 1.6.1 binary by [`scripts/generate-agy-rpc-types.py`](./scripts/generate-agy-rpc-types.py).

```ts
import { AgyHub } from "@lukehutch/agy-ts-api";

await using hub = await AgyHub.start();
console.log((await hub.listModels()).map((m) => m.label));

const status = await hub.call("GetUserStatus");
for await (const update of hub.stream("StreamAgentStateUpdates", { conversationId })) {
  console.log(update);
}
```

| Method | Purpose |
| --- | --- |
| `AgyHub.start(options?)`, `AgyHub.attach({ url, bootstrapToken })` | Start a server, or connect to a running one |
| `call(method, request?, { signal }?)` | Call a method that has one request and one response (402 methods) |
| `stream(method, request?, { signal }?)` | Call a method that streams its responses (27 methods) |
| `clientStream(method, requests, { signal }?)` | Call a method that takes a stream of requests (`StreamTerminalShellCommand`) |
| `listModels()`, `resolveModel(name?)` | List the models offered to the account, or find one by id, label or enum name |
| `startConversation(options?)` | Start a conversation |
| `openConversation(id, { model }?)` | Open an existing conversation with its original settings |
| `deleteConversation(id)` | Permanently delete a conversation from the `agy` history |
| `close()` | Stop the server if `start()` created it |

The request and response types are in the `connections.agyRpc` namespace, e.g. `connections.agyRpc.StartCascadeRequest`. Fields that have their default value are absent from responses.

A method that the local server does not implement throws `AgyRpcError` with code `unimplemented`. This API is internal to `agy` and can change in any release. Some methods change global `agy` settings, delete data, push commits or return login tokens, so check a method before calling it.

### `AgyHubConversation`

Returned by `startConversation()` and `openConversation()`. Use it for direct control of `agy`'s agent. For custom tools, hooks and policies, `AgyHubAgentConfig` is easier.

```ts
import { AgyHub } from "@lukehutch/agy-ts-api";

await using hub = await AgyHub.start();
const conversation = await hub.startConversation({
  model: "gemini-4-neon-low",
  workspaces: [process.cwd()],
});
conversation.on("step", ({ step }) => {
  // A step is reported again each time it changes, so print only finished replies.
  if (step.status === "CORTEX_STEP_STATUS_DONE" && step.plannerResponse?.response) {
    console.log(step.plannerResponse.response);
  }
});
conversation.on("permission", (request) => {
  console.log(`Refused: ${request.action} ${request.target}`);
  void conversation.respondPermission(request, { allow: false, denyInstruction: "Only read files." });
});

const idle = new Promise((resolve) => conversation.once("idle", resolve));
await conversation.send("What does package.json in the workspace do? Answer in one sentence.");
await idle;
```

- **Options of `startConversation()`:** `model`, `instructions`, `promptSections`, `permissions`, `mcpServers`, `workspaces`, `toolNames`, `hookPluginPaths`, `skillsPaths`, `responseSchema`, `conversationId`, `baseConversationId` (start with the history of another conversation) and `extra` (any other `StartCascadeRequest` fields).
- **Permissions:** `permissions.reviewCommands` is `true` by default, so every shell command asks first, even if the user's global `agy` preset runs commands without asking. `permissions.ask` is only reliable for commands: with `agy` 1.6.1, file access inside the workspace and web searches still ran without a prompt. To check every tool call, use `AgyHubAgentConfig` with policies.
- **Methods:** `send(content)` (text, images, audio or documents), `respondPermission()`, `respondQuestion()`, `respond()` (other prompts), `cancel()`, and `close()`, which stops following the conversation but keeps it.
- **State:** `id`, `model`, `isRunning`, `isIdle`, `pendingPermissions` and `pendingQuestions`.

| Event | Meaning |
| --- | --- |
| `step` | A step was added or changed. `isSubagent` tells whether it belongs to a subagent, and `replay` whether it is older than this client. |
| `running` | The main agent started (`true`) or stopped (`false`) working |
| `idle` | All work ended, including subagents and background tasks |
| `permission` | A tool call waits for approval |
| `question` | The agent asked the user something |
| `interaction` | A prompt of another kind is waiting |
| `interactionResolved` | A prompt was answered, here (`answeredHere`), by voice or in another client |
| `disconnected` | The connection for updates was lost and could not be restored |

---

## 17. Bidirectional Voice Mode & WebRTC Gateway (`voice`)

Sources: [`src/voice/`](./src/voice/) · Deep dive & Python SDK blueprint: [`VOICE_EXTENSION.md`](./VOICE_EXTENSION.md)

### Core Voice Components

| Export | Source | Purpose |
| --- | --- | --- |
| `VoiceSession` | [`voice-session.ts`](./src/voice/voice-session.ts) | Bridges Gemini Live bidirectional audio to an `Agent` or `Conversation`. Registers 7 built-in voice bridge tools (`submit_task`, `steer_task`, `get_task_status`, `cancel_task`, `set_progress_updates`, `resolve_permission_prompt`, `resolve_question_prompt`) plus optional app-specific `customTools`. Includes rolling spoken WAV clip buffer, half-duplex/full-duplex mic gating, transcript capture, and permission/question hooks (`createApprovalHook`, `createAskUserHandler`, `createInteractionHook`). |
| `VoiceDictationSession` | [`voice-session.ts`](./src/voice/voice-session.ts) | Streams 16 kHz PCM into Gemini Live input transcription, or into `agy` with the `agy` option, without auto-submitting to an agent (matching `/voice dictate`). |
| `GeminiLiveClient` | [`gemini-live-client.ts`](./src/voice/gemini-live-client.ts) | Low-level WebSocket client for official Gemini Live `BidiGenerateContent` (`connect`, `sendAudioPcm`, `sendAudioStreamEnd`, `sendClientText`, `sendToolResponses`, `close`). |
| `AgyVoiceClient` | [`agy-voice-client.ts`](./src/voice/agy-voice-client.ts) | Low-level client for the voice WebSocket of `agy --hub`, which uses the `agy` login. Used by `VoiceSession({ agy })`, where it is `session.agyClient`. Options include `voice`, `playbackSpeed`, `speakProgress` and `language`. During a call: `setModel()`, `setPlaybackSpeed()`, `sendQuestionProgress()` (answers entered on screen so far), and the events `status`, `audioTiming` and `questionProgress` (answers given by voice so far). A conversation can have one call at a time: a new call ends the previous one. |
| `AgyDictationClient` | [`agy-dictation-client.ts`](./src/voice/agy-dictation-client.ts) | Client for dictation through `agy --hub`. Used by `VoiceDictationSession({ agy })`. The option `languageCodes` gives the expected languages. An account can have one dictation stream open at a time. |
| `AgyMicServeClient` | [`mic-serve-client.ts`](./src/voice/mic-serve-client.ts) | TCP client for `agy mic-serve` streaming 16 kHz PCM16 audio frames + `pcm16ToWav()`. |
| `classifyVoiceApprovalSafety` | [`voice-safety.ts`](./src/voice/voice-safety.ts) | Safety guard flagging destructive commands (`rm`, `sudo`, `git push --force`, `mkfs`, etc.) so they can be denied by voice but MUST be approved on screen. |

### API-Key Mode and `agy` Mode

| | `new VoiceSession({ target, liveOptions })` | `new VoiceSession({ agy })` |
| --- | --- | --- |
| Billing | Gemini API key (AI Studio credits) | The account `agy` is logged in to |
| Agent | Your `Agent` or `Conversation` | `agy`'s own agent; `session.agyConversation` gives its conversation |
| Model | Gemini Live model in `liveOptions` | `agy.model` sets the agent's model; `agy` chooses the voice model |
| `customTools` | Called by the voice model | Called by the agent, so an answer takes longer |
| Permission prompts | Destructive commands can only be approved on screen | `agy`'s voice model handles prompts. **The destructive-command check does not apply.** |

### Browser-to-Server WebRTC & Zero-Hop Ephemeral Tokens

| Export | Source | Purpose |
| --- | --- | --- |
| `WebRtcVoicePeer` | [`webrtc-voice-gateway.ts`](./src/voice/webrtc-voice-gateway.ts) | Pure-TS Node.js `werift` `RTCPeerConnection` bridging browser SRTP Opus 48 kHz (with G.711 PCMU fallback) + `"voice-control"` `RTCDataChannel` directly to a `VoiceSession`. Master Gemini API key stays strictly server-side; aligns outbound RTP SSRC to `sender.ssrc`, paces 20 ms RTP frames, and flushes immediately on barge-in `interrupted`. |
| `WebRtcVoiceGateway` | [`webrtc-voice-gateway.ts`](./src/voice/webrtc-voice-gateway.ts) | Multi-session registry (`registerPeer`, `getPeer`, `closePeer`, `closeAll`, `activeSessionIds`). |
| `OpusAudioTranscoder` | [`audio-codec.ts`](./src/voice/audio-codec.ts) | Emscripten libopus (`opusscript`) 48 kHz Opus ↔ 16 kHz / 24 kHz PCM16 transcoder (`decodeOpusTo16kPcm`, `encodePcmToOpusFrames`, `flushEncodeTail`, `resetEncodeBuffer`, `dispose`). Also exports `linearResamplePcm16`, `stereoToMonoPcm16`, `mulawDecodeToPcm16`, `pcm16EncodeToMulaw`, and `parsePcmSampleRate`. |
| `mintGeminiLiveEphemeralToken` | [`ephemeral-token.ts`](./src/voice/ephemeral-token.ts) | Calls `POST https://generativelanguage.googleapis.com/v1alpha/auth_tokens` server-side with locked `bidiGenerateContentSetup` and returns `{ token, wsUrl, expireTime, newSessionExpireTime, lockedSetup }` targeting `BidiGenerateContentConstrained?access_token=...` — zero audio proxy hop while keeping the master API key private on the server. |

---

## 18. Beta Workflows (`beta`)

Sources: [`src/beta/workflows.ts`](./src/beta/workflows.ts), [`src/beta/index.ts`](./src/beta/index.ts)

```ts
import { beta } from "@lukehutch/agy-ts-api";

const wf = beta.workflows.define({
  name: "audit_modules",
  description: "Fan out over repository modules in parallel.",
  source: `
items = args.get("modules", [])
results = await parallel(items, lambda m: agent(prompt=f"Audit module {m}"))
log(f"Audited {len(results)} modules")
`,
});

const result = await agent.beta.runWorkflow({
  workflow: wf,
  args: { modules: ["auth", "billing"] },
});
```

- `validateWorkflowSource(source)` enforces `run_workflow` rules (non-empty, no `print()`, no `yield`, no top-level `return`).
- `extractWorkflowSource(sourceOrDef)` strips `(beta.)workflows.` qualifiers and validates.

---

## 19. Utilities: Interactive REPL, OpenTelemetry & State (`utils`)

Sources: [`src/utils/`](./src/utils/)

- **Interactive Terminal REPL (`utils/interactive.ts`)**: `runInteractiveLoop(config)`, `Spinner`, `asyncInput`, `sanitizeTerminalText`, `ToolConfirmationHook`, `AskQuestionHook`, `askUserHandler`, `upgradeInteractivePolicies`.
- **OpenTelemetry Tracing (`utils/otel.ts`)**: `getOtelHooks(agentName?, tracer?)` returns a complete set of lifecycle hooks (`OTelSessionStartHook`, `OTelSessionEndHook`, `OTelPreTurnHook`, `OTelPostTurnHook`, `OTelPreStepHook`, `OTelPostStepHook`, `OTelPreToolCallHook`, `OTelPostToolCallHook`, `OTelOnToolErrorHook`) compatible with `@opentelemetry/api` via zero-dependency `OTelTracerLike` / `OTelSpanLike` interfaces.
- **Scoped State (`utils/state.ts`)**: `StateStore` parent-chaining key-value store backing `HookContext` and `ToolContext`.

---

## 20. Error Hierarchy

All SDK errors inherit from standard `Error` with distinct `.name` properties:

| Error Class | Exported From | When Thrown |
| --- | --- | --- |
| `AntigravityValidationError` | Top-level & `types` | Invalid config, endpoint, schema, budget, or policy combination. |
| `AntigravityConnectionError` | Top-level & `types` | Binary spawn failure, WebSocket handshake error, or dropped transport. |
| `AgyRpcError` | Top-level & `connections` | An `agy --hub` method failed. Has `method` and `code` (e.g. `"unimplemented"`). Subclass of `AntigravityConnectionError`. |
| `AntigravityExecutionError` | Top-level & `types` | Agent/turn execution failure or non-zero harness exit. |
| `AntigravityCancelledError` | Top-level & `types` | In-flight turn cancelled via `ChatResponse.cancel()` or `Conversation.cancel()`. |
| `ToolExecutionError` | Top-level & `types` | Custom tool invocation failure (can be intercepted by `OnToolErrorHook`). |
| `WorkflowError` / `ToolError` | `beta.workflows` | Invalid workflow script syntax or workflow tool execution failure. |

---

## 21. Source Tree Layout

```text
agy-ts-api/
├── README.md                              # This API reference
├── LICENSE                                # MIT License
├── VOICE_EXTENSION.md                     # Voice mode architecture & Python SDK extension guide
├── scripts/generate-agy-rpc-types.py      # Generates agy-rpc-types.ts from the agy binary
└── src/
    ├── index.ts                           # Top-level & namespace exports
    ├── agent.ts                           # Layer 1: Agent lifecycle & beta namespace
    ├── models.ts                          # ModelTarget, GeminiAPIEndpoint, VertexEndpoint, ThinkingLevel
    ├── types.ts                           # ChatResponse, Step, multimodal Content, errors, configs
    ├── conversation/
    │   └── conversation.ts                # Layer 2: stateful Conversation session
    ├── connections/
    │   ├── connection.ts                  # Layer 3: AgentConfig, Connection, ConnectionStrategy
    │   ├── struct-converter.ts            # Protobuf Struct / Value bidirectional conversion
    │   └── local/
    │       ├── local-connection-config.ts # LocalAgentConfig & path normalization
    │       ├── local-connection.ts        # localharness process + WebSocket strategy/connection
    │       ├── local-openai-connection*.ts# Ollama / LM Studio / vLLM adapter
    │       ├── litert-connection*.ts      # On-device LiteRT-LM adapter & compaction sizing
    │       ├── agy-cli-connection.ts      # AgyCliAgentConfig, AgyAcpClient, AgyCliManager
    │       ├── agy-hub.ts                 # AgyHub & AgyHubConversation (agy --hub client)
    │       ├── agy-hub-connection.ts      # AgyHubAgentConfig: Agent on agy --hub
    │       ├── agy-hook-server.ts         # Connects agy's hooks to SDK hooks & policies
    │       ├── agy-tool-server.ts         # Offers custom tools to agy over MCP
    │       ├── agy-rpc-types.ts           # Generated types of agy's 430 RPC methods
    │       ├── event-processor.ts         # ProtoJSON OutputEvent -> Step state machine
    │       ├── hook-router.ts             # Wire hook & policy request routing
    │       ├── interactions-config-converter.ts
    │       ├── proto-converters.ts        # Media & Content <-> ProtoJSON helpers
    │       ├── proto-wire.ts              # Zero-dep binary protobuf encoder/decoder
    │       └── types.ts                   # Internal localharness wire/event types
    ├── hooks/
    │   ├── hooks.ts                       # HookContext hierarchy, base hooks, factories
    │   ├── hook-runner.ts                 # Ordered hook pipeline execution
    │   └── policy.ts                      # Declarative policy DSL & precedence evaluator
    ├── policy/index.ts                    # Public `policy` namespace barrel
    ├── tools/
    │   ├── tool-runner.ts                 # defineTool, ToolWithSchema, ToolRunner
    │   ├── tool-context.ts                # Per-invocation state context
    │   └── schema-utils.ts                # Zod & JSON Schema normalization
    ├── triggers/
    │   ├── triggers.ts                    # trigger(), TriggerContext, FileChange
    │   ├── helpers.ts                     # every(), onFileChange()
    │   └── trigger-runner.ts              # Concurrent trigger lifecycle supervisor
    ├── beta/
    │   ├── workflows.ts                   # Workflow validation, AST checks, define()
    │   └── index.ts                       # Public `beta` namespace
    ├── utils/
    │   ├── interactive.ts                 # CLI REPL, Spinner, terminal confirmation hooks
    │   ├── otel.ts                        # OpenTelemetry lifecycle hooks
    │   └── state.ts                       # Hierarchical StateStore
    ├── voice/
    │   ├── types.ts                       # Voice call states, events, settings, approvals
    │   ├── voice-safety.ts                # Destructive command classifier
    │   ├── audio-codec.ts                 # OpusAudioTranscoder, resampler, G.711 mu-law
    │   ├── ephemeral-token.ts             # Official Gemini Live ephemeral auth token minter
    │   ├── mic-serve-client.ts            # agy mic-serve TCP PCM client + WAV helper
    │   ├── gemini-live-client.ts          # Gemini Live BidiGenerateContent WebSocket client
    │   ├── agy-voice-client.ts            # Voice through agy --hub (agy login)
    │   ├── agy-dictation-client.ts        # Dictation through agy --hub (agy login)
    │   ├── agy-voice-wire.ts              # Binary messages of agy's voice WebSocket
    │   ├── live-voice-client.ts           # Interface shared by the voice clients
    │   ├── voice-session.ts               # VoiceSession & VoiceDictationSession
    │   └── webrtc-voice-gateway.ts        # WebRtcVoicePeer & WebRtcVoiceGateway (werift)
    └── __tests__/                         # Vitest unit & integration suites
```

## Running Tests & Typechecking

```bash
npm run build
npm run typecheck
npm test
```

After an `agy` update, regenerate the types of its RPC methods (needs Python 3 and the `protobuf` package):

```bash
python3 scripts/generate-agy-rpc-types.py [path/to/agy]   # default: ~/.local/bin/agy
```

The path must be the `agy` binary itself, not a wrapper script.

---

## 22. License

MIT License

Copyright (c) 2026 Luke Hutchison

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

*Portions of the API surface and protocol mappings are adapted from the official `google-antigravity` Python SDK v0.1.24 (Apache-2.0 License, Google LLC). This package is an independent community TypeScript implementation and is not an official Google product.*
