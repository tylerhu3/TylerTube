// Pure helpers and client API wrapper for YouTube video & Shorts comments.

const YOUTUBE_ID_REGEX = /^[a-zA-Z0-9_-]{11}$/;
const CLIENT_CACHE_MAX = 40;
const CLIENT_CACHE_TTL_MS = 10 * 60 * 1000;

const clientCommentsCache = new Map();

export function clearClientCommentsCache() {
  clientCommentsCache.clear();
}

// Extracts an 11-char YouTube video ID from a TylerTube video object (or null for local videos).
export function getYouTubeVideoIdFromVideo(video) {
  if (!video || typeof video !== "object") return null;

  const candidates = [];
  if (typeof video.ytId === "string") candidates.push(video.ytId.trim());
  if (typeof video.src === "string" && video.src.startsWith("yt:")) {
    candidates.push(video.src.slice(3).trim());
  }
  if (typeof video.id === "string" && video.id.startsWith("yt_")) {
    candidates.push(video.id.slice(3).trim());
  }

  for (const candidate of candidates) {
    if (YOUTUBE_ID_REGEX.test(candidate)) return candidate;
  }
  return null;
}

// Parses a timestamp label ("1:23", "1:02:05") into total seconds, or null if invalid.
export function parseTimestampToSeconds(label) {
  if (typeof label !== "string") return null;
  const parts = label.trim().split(":");
  if (parts.length !== 2 && parts.length !== 3) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0)) return null;

  if (parts.length === 2) {
    const [mins, secs] = nums;
    if (secs >= 60) return null;
    return mins * 60 + secs;
  }
  const [hrs, mins, secs] = nums;
  if (mins >= 60 || secs >= 60) return null;
  return hrs * 3600 + mins * 60 + secs;
}

const TIMESTAMP_PATTERN = /\b(\d{1,2}:\d{2}(?::\d{2})?)\b/g;

// Splits comment text into plain text and clickable timestamp segments.
export function parseCommentTextSegments(text, maxDuration = 0) {
  const str = String(text ?? "");
  if (!str) return [];

  const segments = [];
  let lastIndex = 0;
  TIMESTAMP_PATTERN.lastIndex = 0;

  let match;
  while ((match = TIMESTAMP_PATTERN.exec(str)) !== null) {
    const label = match[1];
    const seconds = parseTimestampToSeconds(label);
    const withinDuration =
      seconds !== null &&
      (maxDuration <= 0 || seconds <= maxDuration);

    if (!withinDuration) continue;

    if (match.index > lastIndex) {
      segments.push({ type: "text", value: str.slice(lastIndex, match.index) });
    }
    segments.push({ type: "timestamp", label, seconds });
    lastIndex = match.index + label.length;
  }

  if (lastIndex < str.length) {
    segments.push({ type: "text", value: str.slice(lastIndex) });
  }
  return segments;
}

export function getAuthorInitial(author) {
  const clean = String(author || "").replace(/^@+/, "").trim();
  if (!clean) return "?";
  return clean[0].toUpperCase();
}

export function getCachedYouTubeComments(videoId, { sort = "top", limit = 20 } = {}) {
  if (!videoId) return null;
  const key = `${videoId}:${sort}:${limit}`;
  const entry = clientCommentsCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.timestamp >= CLIENT_CACHE_TTL_MS) {
    clientCommentsCache.delete(key);
    return null;
  }
  return entry.data;
}

function setCachedYouTubeComments(videoId, sort, limit, data) {
  const key = `${videoId}:${sort}:${limit}`;
  if (clientCommentsCache.size >= CLIENT_CACHE_MAX) {
    const oldest = clientCommentsCache.keys().next().value;
    if (oldest !== undefined) clientCommentsCache.delete(oldest);
  }
  clientCommentsCache.set(key, { timestamp: Date.now(), data });
}

export async function fetchYouTubeCommentsApi(
  videoId,
  { sort = "top", limit = 20, refresh = false, signal, fetchFn = fetch } = {}
) {
  if (!videoId) {
    throw new Error("Missing YouTube video ID");
  }

  if (!refresh) {
    const cached = getCachedYouTubeComments(videoId, { sort, limit });
    if (cached) return cached;
  }

  const params = new URLSearchParams({
    v: videoId,
    sort,
    limit: String(limit)
  });
  if (refresh) params.set("refresh", "1");

  const res = await fetchFn(`/api/youtube/comments?${params.toString()}`, { signal });
  if (!res.ok) {
    const errJson = await res.json().catch(() => ({}));
    throw new Error(errJson.error || `Failed to load comments (${res.status})`);
  }

  const data = await res.json();
  setCachedYouTubeComments(videoId, sort, limit, data);
  return data;
}
