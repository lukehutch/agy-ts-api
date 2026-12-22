/**
 * Antigravity Voice Mode and Voice Dictation barrel module.
 *
 * Re-exports all voice types and settings, destructive-action safety
 * classification, zero-native-dependency PCM/Opus/G.711 audio codecs, the
 * `agy mic-serve` loopback PCM client, Gemini Live ephemeral auth token
 * minting, the `GeminiLiveClient` WebSocket client, high-level `VoiceSession`
 * and `VoiceDictationSession` orchestrators, and the `werift`-based
 * `WebRtcVoicePeer` / `WebRtcVoiceGateway` browser voice bridge.
 *
 * @module voice
 */

export * from "./types.js";
export * from "./voice-safety.js";
export * from "./audio-codec.js";
export * from "./vad.js";
export * from "./mic-serve-client.js";
export * from "./ephemeral-token.js";
export * from "./gemini-live-client.js";
export * from "./live-voice-client.js";
export * from "./agy-voice-client.js";
export * from "./agy-dictation-client.js";
export * from "./voice-session.js";
export * from "./webrtc-voice-gateway.js";
