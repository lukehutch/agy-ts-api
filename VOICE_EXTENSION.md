# Antigravity Voice Control Architecture & CLI vs. Python SDK Gap Analysis

This document explains:
1. Why voice control (`/voice live`, `/voice dictate`) is absent from `google-antigravity` Python SDK `v0.1.24`.
2. How Antigravity's voice mode works across the documented CLI, App, `agy mic-serve`, and Gemini Live API.
3. Every documented `agy` CLI `v1.6.1` feature missing from the Python SDK and how `@lukehutch/agy-ts-api` exposes it in TypeScript.
4. How to extend `google-antigravity` in Python with identical voice control support.

---

## 1. Why `google-antigravity` (Python v0.1.24) Does Not Have Voice Mode Yet

Inspecting the official open-source `localharness.proto` shipped in `google-antigravity` `v0.1.24` reveals that the Go `localharness` wire protocol currently supports only turn-based conversation events:

- **`InputEvent`**: `user_input` (text, `SlashCommand`, and static `Media` attachments including `audio/wav`, `audio/l16`, `audio/opus`, etc.), `tool_confirmation`, `tool_response`, `question_response`, `halt_request`, `automated_trigger`, `call_hook_response`, `session_end_request`, `policy_decision_response`.
- **`OutputEvent`**: `step_update`, `trajectory_state_update`, `tool_call`, `initialize_conversation_response`, `call_hook_request`, `session_end_response`, `policy_decision_request`, `usage_update`.

There are **zero** bidirectional streaming audio or Gemini Live RPCs in `localharness.proto`. The `agy` CLI has a separate local server that does carry voice. See section 2.1.

---

## 2. How Antigravity Voice Mode Works (Documented Architecture)

Per the official [Voice Mode](https://antigravity.google/docs/voice-mode) and [CLI `/voice`](https://antigravity.google/docs/cli/commands/voice) documentation, Antigravity separates the **spoken conversational partner** from the **tool-executing agent conversation**:

1. **Spoken Layer — Gemini Live API (`BidiGenerateContent` WebSocket):**
   - Streams microphone audio (`16 kHz, 16-bit signed little-endian mono PCM`, `audio/pcm;rate=16000`, `32,000 bytes/sec`) to Gemini Live and plays back synthesized speech (`audio/pcm;rate=24000`) with barge-in interruption and input/output transcription.
   - Answers small talk and questions about prior replies directly at low latency.
2. **Work Layer — Antigravity `Conversation` / `Agent`:**
   - Gemini Live calls structured bridge functions to control the active conversation:
     - `submit_task(request, include_audio_clip)` → starts `conversation.chat(...)` (optionally attaching the recent spoken audio clip as an `Audio` WAV part, matching the documented *"the request includes the audio of what you said"* behavior).
     - `steer_task(instruction)` → injects mid-flight steering/corrections.
     - `get_task_status()` → reports active steps, tool calls, and elapsed time.
     - `cancel_task()` → calls `conversation.cancel()` (or denies a pending permission prompt if one is waiting).
     - `set_progress_updates(enabled, interval_seconds)` → toggles spoken progress updates (quiet by default; 30s default when requested; resets to quiet when voice mode ends).
     - `resolve_permission_prompt(...)` → resolves a `PreToolCallDecideHook` / `AskUserHandler` prompt by voice, **strictly blocking voice approval of destructive commands** (`rm`, `sudo`, `git push --force`, etc., which require on-screen confirmation but can still be denied by voice).
     - `resolve_question_prompt(...)` → resolves `OnInteractionHook` (`AskQuestionInteractionSpec`) prompts by voice.
3. **Audio Transport Over SSH — `agy mic-serve` & `ANTIGRAVITY_MIC`:**
   - `agy mic-serve --addr 127.0.0.1:4713` serves uncompressed `16 kHz, 16-bit mono PCM` (`~32 kB/s`) over TCP loopback (`ANTIGRAVITY_MIC=127.0.0.1:<port>`), and in live mode plays back agent voice audio on the local workstation.
   - By default, CLI voice mode runs **half-duplex** (muting the mic while the agent speaks) unless `fullDuplex: true` (`/voice duplex on`, headphones mode).
4. **Persistent Settings (`~/.gemini/antigravity-cli/settings.json`):**
   ```json
   {
     "voice": {
       "voiceMode": "auto",
       "voice": "Fola",
       "fullDuplex": false,
       "volume": 80,
       "playbackSpeed": 1
     }
   }
   ```

### 2.1 Voice Through `agy --hub` (the `agy` Login)

Connecting to Gemini Live directly needs a Gemini API key and uses its credits. `agy` 1.6.1 also serves voice locally and connects to Google with its own login. `VoiceSession({ agy })` uses this route, found by reading the `agy` binary and confirmed with live calls:

1. `agy --hub --hub-port <port>` prints a URL containing a one-time token. `POST /auth` with that token and a matching `Origin` returns a session token, sent as `x-codeium-csrf-token`.
2. `StartCascade` (Connect JSON, `/exa.language_server_pb.LanguageServerService/StartCascade`) creates the conversation.
3. `ws://localhost:<port>/voice/ws?conversation_id=…&plan_model=…&sample_rate=16000`, subprotocol `jetski-voice-proto`, carries binary protobuf messages: 16 kHz PCM16 to `agy`; 24 kHz PCM16, transcripts, speech length and status back. The model, the speech speed and the answers entered on screen for a waiting question can be sent during the call; `agy` reports answers given by voice.
4. The spoken request becomes a turn of that conversation, with a WAV clip of the speech. `agy`'s own agent does the work.

Dictation uses the `StreamAudioTranscription`, `SendAudioChunk` and `EndAudioSession` methods of the same service.

This interface is not documented by Google and can change in any release.

### 2.2 Implementation

All of this is implemented directly in `@lukehutch/agy-ts-api/voice`:
- `GeminiLiveClient` (`src/voice/gemini-live-client.ts`) — supports `realtimeInputConfig`, `sendActivityStart()`, `sendActivityEnd()`, and `sendAudioStreamEnd()`.
- `PcmVoiceActivityDetector` (`src/voice/vad.ts`) — zero-dependency client-side VAD (adaptive noise floor, 240 ms pre-roll ring buffer, onset debouncing, 700 ms silence hangover) that eliminates Gemini Live audio-token billing for silence by default (`mode: "client_vad"` with `automaticActivityDetection.disabled = true` and `turnCoverage: "TURN_INCLUDES_ONLY_ACTIVITY"`, or `mode: "pause_stream"` with `audioStreamEnd: true`).
- `AgyVoiceClient` & `AgyDictationClient` (`src/voice/agy-voice-client.ts`, `src/voice/agy-dictation-client.ts`)
- `AgyMicServeClient` + `pcm16ToWav` (`src/voice/mic-serve-client.ts`)
- `classifyVoiceApprovalSafety` (`src/voice/voice-safety.ts`)
- `VoiceSession` & `VoiceDictationSession` (`src/voice/voice-session.ts`)

---

## 3. Feature Gap Matrix: `agy` CLI v1.6.1 vs. Python SDK v0.1.24

All 9 documented CLI feature areas missing from `google-antigravity` Python `v0.1.24` have been added to `@lukehutch/agy-ts-api`:

| Feature Area | `agy` CLI v1.6.1 (Documented) | Python SDK v0.1.24 | `@lukehutch/agy-ts-api` (TypeScript) |
| --- | --- | --- | --- |
| Live Voice Mode & Dictation | `/voice live`, `/voice dictate`, `agy mic-serve` | Missing | `VoiceSession`, `VoiceDictationSession`, `AgyMicServeClient`, `GeminiLiveClient`, `AgyVoiceClient`, `AgyDictationClient` |
| Google Account OAuth Multi-turn Sessions | `agy --input-format stream-json --output-format stream-json` | API key / Vertex ADC only | `AgyCliAgentConfig`, `AgyCliConnectionStrategy`, `AgyCliConnection` |
| Agent Client Protocol (ACP) | `agy acp --stdio` (incl. `session/fork`) | Missing | `AgyAcpClient` |
| Effort Levels & Execution Modes | `--effort none..max`, `--mode accept-edits\|auto\|plan` | Only `ThinkingLevel` on `GeminiModelOptions` | `AgyCliAgentConfig({ effort, mode })` + `ThinkingLevel` |
| Account Quota & Model Catalog | `agy usage --json`, `agy models`, `agy agents` | Missing | `AgyCliManager.getUsage()`, `listModels()`, `listAgents()` |
| Saved Conversations Management | `agy conversations list\|clean\|compact` | `save_dir` / `conversation_id` only | `AgyCliManager.listConversations()`, `cleanConversations()`, `compactConversations()` |
| Shared Local CLI Server | `agy server start\|status\|stop\|restart` | Ephemeral `localharness` per agent | `AgyCliManager.serverStart/Status/Stop/Restart()` |
| MCP / Plugin / Remote Control CLI | `agy mcp`, `agy plugin`, `agy remote-control` | Config-only MCP | `AgyCliManager.listMcpServers()`, `listPlugins()`, `remoteControl*()` |
| CLI Settings (`settings.json`) | `voice`, `orchestrator`, `queuedMessages`, `usageIndicators`, `showThinking` | Missing | `AgyCliManager.readSettings()`, `updateSettings()` + `--settings` |

---

## 4. Extending `google-antigravity` (Python) With Voice Control

Because `google-antigravity` already depends on `google-genai>=1.0`, extending the Python SDK with voice mode requires **zero changes to `localharness.proto`**:

```python
# Blueprint for google/antigravity/voice/session.py
import asyncio
from google import genai
from google.genai import types as genai_types
from google.antigravity import Agent, Audio, types
from google.antigravity.hooks import PreToolCallDecideHook, OnInteractionHook

class VoiceSession:
    """Bridges google-genai Gemini Live (client.aio.live.connect) to an Agent."""

    def __init__(self, agent: Agent, *, api_key: str, voice: str = "Kore", full_duplex: bool = False):
        self._agent = agent
        self._client = genai.Client(api_key=api_key)
        self._voice = voice
        self._full_duplex = full_duplex
        self._pending_approvals: dict[str, asyncio.Future[bool]] = {}
        self._pending_questions: dict[str, asyncio.Future[types.QuestionHookResult]] = {}

    def create_approval_hook(self) -> PreToolCallDecideHook:
        """Intercepts tool calls, checks destructive-command safety, and asks via Gemini Live."""
        ...

    def create_interaction_hook(self) -> OnInteractionHook:
        """Reads AskQuestionInteractionSpec aloud via Gemini Live and resolves QuestionHookResult."""
        ...

    async def connect_mic_serve(self, host: str = "127.0.0.1", port: int = 4713):
        """Connects to `agy mic-serve` via asyncio.open_connection, streaming 16kHz PCM."""
        reader, writer = await asyncio.open_connection(host, port)
        # Read 3200-byte (100ms) chunks -> session.send_realtime_input(audio=...)
        # Write returned 24kHz PCM bytes -> writer.write(...)
```

Key implementation details to preserve in Python (matching `src/voice/` here):
1. Register the 7 bridge function declarations (`submit_task`, `steer_task`, `get_task_status`, `cancel_task`, `set_progress_updates`, `resolve_permission_prompt`, `resolve_question_prompt`) in `LiveConnectConfig(tools=[...])`.
2. Maintain a rolling ~12s PCM ring buffer of user speech so `submit_task(include_audio_clip=True)` can wrap it in WAV and attach `Audio(data=wav_bytes, mime_type="audio/wav")` alongside the task prompt.
3. Enforce destructive-command safety (`rm`, `sudo`, `git push --force`, etc.) inside `resolve_permission_prompt` so destructive actions can only be denied by voice and require on-screen confirmation to allow.
4. Mute outgoing mic audio (sending silence frames) while Gemini Live is actively emitting audio unless `full_duplex=True`.

---

## 5. Dual-Mode Browser Bidirectional Voice (`WebRtcVoiceGateway` + Ephemeral Tokens)

`@lukehutch/agy-ts-api` supports two browser-to-Gemini-Live topologies so applications can choose between strict server-side key privacy and zero-hop direct browser audio:

1. **Server-Proxied Bidirectional WebRTC (`WebRtcVoicePeer` / `WebRtcVoiceGateway`, `werift` + `opusscript`) — Master Key Strictly Server-Side:**
   - Browser establishes an `RTCPeerConnection` (SRTP Opus 48 kHz + G.711 PCMU fallback) and `"voice-control"` `RTCDataChannel` with the TypeScript server.
   - Browser plays remote WebRTC audio via `<audio autoPlay>` so native hardware AEC3 automatically cancels speaker echo.
   - Server transcodes Opus 48 kHz ↔ 16 kHz / 24 kHz PCM (`OpusAudioTranscoder`), paces 20 ms RTP frames, flushes immediately on barge-in `interrupted`, and connects server-side to Gemini Live `BidiGenerateContent` without ever exposing the master API key to the browser.
2. **Direct Browser-to-Gemini-Live (`mintGeminiLiveEphemeralToken` + `BidiGenerateContentConstrained`) — Zero Audio Proxy Hop:**
   - Server mints a short-lived single-use ephemeral token via `POST https://generativelanguage.googleapis.com/v1alpha/auth_tokens` with locked `bidiGenerateContentSetup` (model, voice, system instruction, tools), returning a `BidiGenerateContentConstrained?access_token=auth_tokens/...` URL — keeping the master API key off the browser while letting audio stream directly between the browser and Google's Live API.
   - Alternatively supports a browser-local user-provided Gemini API key when no server key is configured, while still dispatching tool calls (`submit_task`, `lookup_person`, `focus_person`, etc.) to the authenticated backend server.
