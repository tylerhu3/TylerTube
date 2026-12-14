// Pure helpers for recovering WebCodecs playback after long pauses, idle socket drops,
// half-open connections, or OS sleep. Imported by WebCodecsPlayer.jsx and WebCodecsEngine.js
// and unit-tested directly under node --test.

export const RESUME_PING_TIMEOUT_MS = 3500;
export const RESUME_STALL_TIMEOUT_MS = 6000;
export const YOUTUBE_RESUME_STALL_TIMEOUT_MS = 10000;
export const MAX_AUTO_RECOVERIES = 2;
export const AUTO_RECOVERY_BACKOFF_MS = [500, 1500];
export const HEALTHY_PLAYBACK_RESET_MS = 10000;
export const AUDIO_CLOCK_STALL_SEC = 1.0;

// Clamp a requested resume/seek time into valid media bounds.
export function clampResumeTime(timeSec, durationSec = 0) {
  const t = Number(timeSec);
  if (!Number.isFinite(t) || t <= 0) return 0;
  const dur = Number(durationSec);
  if (Number.isFinite(dur) && dur > 0) {
    return Math.max(0, Math.min(Math.max(0, dur - 0.1), t));
  }
  return t;
}

// Whether an existing engine can resume in place or must be rebuilt at the current timestamp.
export function shouldRebuildOnResume({
  connected = false,
  fatalError = null,
  decoderState = "configured",
  audioState = "running",
  hasAudio = true
} = {}) {
  if (!connected || fatalError) return true;
  if (decoderState === "closed" || decoderState === "none") return true;
  if (hasAudio && audioState === "closed") return true;
  return false;
}

// Classify what WebCodecsPlayer should do when the engine's WebSocket closes.
// Returns:
// - "ignore": ended, handed off to background <audio>, or server already finished sending media
// - "defer_until_play": user is paused with a visible frame — stay calmly paused and reconnect on Play/Seek
// - "defer_until_visible": page is hidden while playing — reconnect when tab becomes visible again
// - "rebuild_now": just returned from background within the auto-rebuild window
// - "auto_recover": unexpected mid-playback disconnect within bounded retry budget
// - "error": exhausted automatic recovery; show error overlay with Retry button
export function classifyDisconnect({
  isPaused = false,
  isEnded = false,
  isHandedOff = false,
  serverEnded = false,
  fatalError = null,
  isHidden = false,
  resumedAtMs = 0,
  nowMs = 0,
  autoRebuildWindowMs = 10000,
  autoRebuildUsed = false,
  autoRecoveryCount = 0,
  maxAutoRecoveries = MAX_AUTO_RECOVERIES
} = {}) {
  if (isEnded || isHandedOff || serverEnded) return "ignore";
  if (fatalError) return "error";
  if (isPaused) return "defer_until_play";
  if (isHidden) return "defer_until_visible";
  const sinceResume = nowMs - resumedAtMs;
  if (resumedAtMs > 0 && sinceResume >= 0 && sinceResume <= autoRebuildWindowMs && !autoRebuildUsed) {
    return "rebuild_now";
  }
  if (autoRecoveryCount < maxAutoRecoveries) {
    return "auto_recover";
  }
  return "error";
}

// Backoff delay (ms) for the Nth automatic recovery attempt (0-indexed).
export function autoRecoveryDelayMs(attemptIndex) {
  const idx = Math.max(0, Math.floor(Number(attemptIndex) || 0));
  if (idx < AUTO_RECOVERY_BACKOFF_MS.length) return AUTO_RECOVERY_BACKOFF_MS[idx];
  return AUTO_RECOVERY_BACKOFF_MS[AUTO_RECOVERY_BACKOFF_MS.length - 1];
}

// Detect whether an unpaused resume attempt has wedged (half-open TCP socket missed pong,
// or server/decoder failed to advance playback after resuming).
// Returns "ping_timeout" | "stall_timeout" | null.
export function checkResumeWatchdog({
  nowMs,
  resumeStartedAtMs,
  pingSentAtMs = 0,
  pongReceivedAtMs = 0,
  lastProgressAtMs = 0,
  pingTimeoutMs = RESUME_PING_TIMEOUT_MS,
  stallTimeoutMs = RESUME_STALL_TIMEOUT_MS
} = {}) {
  if (!(resumeStartedAtMs > 0) || !(nowMs >= resumeStartedAtMs)) return null;
  if (lastProgressAtMs > resumeStartedAtMs) return null;
  if (
    pingSentAtMs >= resumeStartedAtMs &&
    pongReceivedAtMs < pingSentAtMs &&
    nowMs - pingSentAtMs >= pingTimeoutMs
  ) {
    return "ping_timeout";
  }
  if (nowMs - resumeStartedAtMs >= stallTimeoutMs) {
    return "stall_timeout";
  }
  return null;
}
