// Pure helpers and client API wrapper for YouTube video info & descriptions.
import { parseTimestampToSeconds } from "./youtubeComments.js";

const CLIENT_INFO_CACHE_MAX = 60;
const CLIENT_INFO_CACHE_TTL_MS = 30 * 60 * 1000;

const clientInfoCache = new Map();

export function clearClientInfoCache() {
  clientInfoCache.clear();
}

export function getCachedYouTubeInfo(videoId) {
  if (!videoId) return null;
  const entry = clientInfoCache.get(videoId);
  if (!entry) return null;
  if (Date.now() - entry.timestamp >= CLIENT_INFO_CACHE_TTL_MS) {
    clientInfoCache.delete(videoId);
    return null;
  }
  return entry.data;
}

function setCachedYouTubeInfo(videoId, data) {
  if (!videoId || !data) return;
  if (clientInfoCache.size >= CLIENT_INFO_CACHE_MAX) {
    const oldest = clientInfoCache.keys().next().value;
    if (oldest !== undefined) clientInfoCache.delete(oldest);
  }
  clientInfoCache.set(videoId, { timestamp: Date.now(), data });
}

export async function fetchYouTubeInfoApi(
  videoId,
  { refresh = false, signal, fetchFn = fetch } = {}
) {
  if (!videoId) {
    throw new Error("Missing YouTube video ID");
  }

  if (!refresh) {
    const cached = getCachedYouTubeInfo(videoId);
    if (cached) return cached;
  }

  const params = new URLSearchParams({ v: videoId });
  const res = await fetchFn(`/api/youtube/info?${params.toString()}`, { signal });
  if (!res.ok) {
    const errJson = await res.json().catch(() => ({}));
    throw new Error(errJson.error || `Failed to load video info (${res.status})`);
  }

  const data = await res.json();
  setCachedYouTubeInfo(videoId, data);
  return data;
}

const MONTH_NAMES = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"
];

// Formats yt-dlp upload_date ("YYYYMMDD") or ISO date ("YYYY-MM-DD...") -> "Nov 24, 2026".
export function formatUploadDate(raw) {
  if (!raw || typeof raw !== "string") return "";
  const clean = raw.trim();
  const compact = clean.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (compact) {
    const year = Number(compact[1]);
    const monthIdx = Number(compact[2]) - 1;
    const day = Number(compact[3]);
    if (monthIdx >= 0 && monthIdx < 12 && day >= 1 && day <= 31) {
      return `${MONTH_NAMES[monthIdx]} ${day}, ${year}`;
    }
  }
  const iso = clean.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) {
    const year = Number(iso[1]);
    const monthIdx = Number(iso[2]) - 1;
    const day = Number(iso[3]);
    if (monthIdx >= 0 && monthIdx < 12 && day >= 1 && day <= 31) {
      return `${MONTH_NAMES[monthIdx]} ${day}, ${year}`;
    }
  }
  return "";
}

const LONG_DESCRIPTION_CHARS = 190;
const LONG_DESCRIPTION_LINES = 3;

export function isLongDescription(text) {
  const str = String(text || "").trim();
  if (!str) return false;
  if (str.length > LONG_DESCRIPTION_CHARS) return true;
  let breaks = 0;
  for (let i = 0; i < str.length; i++) {
    if (str[i] === "\n") {
      breaks += 1;
      if (breaks >= LONG_DESCRIPTION_LINES) return true;
    }
  }
  return false;
}

// Matches either an http(s) URL or a video timestamp (e.g. 1:23 or 1:02:05).
const DESCRIPTION_TOKEN_PATTERN = /(https?:\/\/[^\s<>"']+)|\b(\d{1,2}:\d{2}(?::\d{2})?)\b/g;
const TRAILING_PUNCT_PATTERN = /[.,!?;:)\]]+$/;

function trimTrailingUrlPunctuation(rawUrl) {
  let url = rawUrl;
  let trailing = "";
  while (url.length > 0) {
    const match = url.match(TRAILING_PUNCT_PATTERN);
    if (!match) break;
    const ch = url[url.length - 1];
    // Preserve balanced closing parenthesis in Wikipedia-style URLs.
    if (ch === ")") {
      const opens = (url.match(/\(/g) || []).length;
      const closes = (url.match(/\)/g) || []).length;
      if (closes <= opens) break;
    }
    url = url.slice(0, -1);
    trailing = ch + trailing;
  }
  return { url, trailing };
}

// Splits a video description into plain text, clickable URLs, and clickable timestamps.
export function parseDescriptionSegments(text, maxDuration = 0) {
  const str = String(text ?? "");
  if (!str) return [];

  const segments = [];
  let lastIndex = 0;
  DESCRIPTION_TOKEN_PATTERN.lastIndex = 0;

  let match;
  while ((match = DESCRIPTION_TOKEN_PATTERN.exec(str)) !== null) {
    const urlToken = match[1];
    const tsToken = match[2];

    if (urlToken) {
      const { url, trailing } = trimTrailingUrlPunctuation(urlToken);
      let validHref = "";
      try {
        const parsed = new URL(url);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          validHref = parsed.href;
        }
      } catch {
        // Ignore malformed URLs
      }
      if (!validHref) continue;

      if (match.index > lastIndex) {
        segments.push({ type: "text", value: str.slice(lastIndex, match.index) });
      }
      segments.push({ type: "link", href: validHref, label: url });
      if (trailing) {
        segments.push({ type: "text", value: trailing });
      }
      lastIndex = match.index + urlToken.length;
      continue;
    }

    if (tsToken) {
      const seconds = parseTimestampToSeconds(tsToken);
      const withinDuration =
        seconds !== null && (maxDuration <= 0 || seconds <= maxDuration);
      if (!withinDuration) continue;

      if (match.index > lastIndex) {
        segments.push({ type: "text", value: str.slice(lastIndex, match.index) });
      }
      segments.push({ type: "timestamp", label: tsToken, seconds });
      lastIndex = match.index + tsToken.length;
    }
  }

  if (lastIndex < str.length) {
    segments.push({ type: "text", value: str.slice(lastIndex) });
  }
  return segments;
}
