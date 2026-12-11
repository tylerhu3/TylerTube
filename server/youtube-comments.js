// YouTube video & Shorts comments extraction via yt-dlp with threading and caching.
import { spawn } from "node:child_process";

const COMMENTS_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const COMMENTS_CACHE_MAX_ENTRIES = 200;
const YT_DLP_COMMENTS_TIMEOUT_MS = 35 * 1000; // 35 seconds

const commentsCache = new Map();
const inFlightComments = new Map();

export function clearYouTubeCommentsCache() {
  commentsCache.clear();
  inFlightComments.clear();
}

export function normalizeCommentSort(sort) {
  const s = String(sort || "").trim().toLowerCase();
  if (s === "new" || s === "newest" || s === "time") return "new";
  return "top";
}

export function clampCommentLimit(limit, defaultLimit = 20) {
  const num = Number(limit);
  if (!Number.isFinite(num) || num <= 0) return defaultLimit;
  return Math.max(5, Math.min(60, Math.floor(num)));
}

export function formatRelativeTimestamp(unixSeconds, nowMs = Date.now()) {
  const ts = Number(unixSeconds);
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ts * 1000) / 1000));
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} minute${mins === 1 ? "" : "s"} ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} hour${hrs === 1 ? "" : "s"} ago`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return `${days} day${days === 1 ? "" : "s"} ago`;
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return `${weeks} week${weeks === 1 ? "" : "s"} ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months} month${months === 1 ? "" : "s"} ago`;
  const years = Math.floor(days / 365);
  return `${years} year${years === 1 ? "" : "s"} ago`;
}

export function buildYtDlpCommentsArgs(
  videoId,
  {
    sort = "top",
    maxParents = 20,
    maxReplies = 15,
    maxRepliesPerThread = 3,
    skipPlayerJs = true
  } = {}
) {
  const cleanSort = normalizeCommentSort(sort);
  const parents = clampCommentLimit(maxParents, 20);
  const replies = Math.max(0, Math.min(120, Math.floor(Number(maxReplies) || 0)));
  const perThread = Math.max(0, Math.min(10, Math.floor(Number(maxRepliesPerThread) || 0)));
  const maxTotal = parents + replies;

  const extractorParts = [
    "skip=dash,hls,translated_subs",
    ...(skipPlayerJs ? ["player_skip=js"] : []),
    `comment_sort=${cleanSort}`,
    `max_comments=${maxTotal},${parents},${replies},${perThread}`
  ];

  return [
    "-J",
    "--skip-download",
    "--no-playlist",
    "--no-warnings",
    "--ignore-no-formats-error",
    "--write-comments",
    "--extractor-args",
    `youtube:${extractorParts.join(";")}`,
    `https://www.youtube.com/watch?v=${videoId}`
  ];
}

function normalizeSingleComment(raw, nowMs) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id || "").trim();
  const text = String(raw.text ?? "").trim();
  if (!id || !text) return null;

  const timestamp = Number(raw.timestamp) || 0;
  const timeText =
    String(raw._time_text || raw.time_text || "").trim() ||
    (timestamp > 0 ? formatRelativeTimestamp(timestamp, nowMs) : "");

  return {
    id,
    author: String(raw.author || "YouTube User").trim() || "YouTube User",
    authorId: String(raw.author_id || "").trim(),
    authorThumbnail: String(raw.author_thumbnail || "").trim(),
    authorIsUploader: Boolean(raw.author_is_uploader),
    authorIsVerified: Boolean(raw.author_is_verified),
    text,
    likeCount: Math.max(0, Number(raw.like_count) || 0),
    timeText,
    timestamp,
    isPinned: Boolean(raw.is_pinned),
    isFavorited: Boolean(raw.is_favorited)
  };
}

// Structures yt-dlp's flat comment array into threaded top-level comments with nested replies.
export function normalizeYouTubeComments(
  rawComments,
  { totalCommentCount = null, stderr = "", nowMs = Date.now(), maxParents = 60 } = {}
) {
  const stderrLower = String(stderr || "").toLowerCase();
  const stderrDisabled =
    stderrLower.includes("comments are turned off") ||
    stderrLower.includes("comments are disabled");

  const list = Array.isArray(rawComments) ? rawComments : [];
  const topLevel = [];
  const byId = new Map();
  const pendingReplies = [];

  for (const raw of list) {
    const normalized = normalizeSingleComment(raw, nowMs);
    if (!normalized) continue;
    const parent = String(raw.parent || "root").trim();

    if (!parent || parent === "root") {
      if (byId.has(normalized.id)) continue;
      const thread = { ...normalized, replies: [] };
      byId.set(normalized.id, thread);
      topLevel.push(thread);
    } else {
      pendingReplies.push({ parentId: parent, reply: normalized });
    }
  }

  for (const { parentId, reply } of pendingReplies) {
    const parentThread = byId.get(parentId);
    if (!parentThread) continue;
    if (parentThread.replies.some((r) => r.id === reply.id)) continue;
    parentThread.replies.push(reply);
  }

  // Keep pinned comment(s) first while preserving YouTube's original ordering for everything else.
  topLevel.sort((a, b) => Number(b.isPinned) - Number(a.isPinned));

  const items = topLevel.slice(0, clampCommentLimit(maxParents, 60));
  const parsedTotal = Number(totalCommentCount);
  const totalCount =
    Number.isFinite(parsedTotal) && parsedTotal >= 0
      ? Math.max(parsedTotal, items.length)
      : items.length;

  const commentsDisabled =
    stderrDisabled || (rawComments === null && totalCommentCount === null && items.length === 0);

  return {
    totalCount,
    commentsDisabled,
    items
  };
}

function setBoundedCache(key, data) {
  if (commentsCache.size >= COMMENTS_CACHE_MAX_ENTRIES) {
    const oldestKey = commentsCache.keys().next().value;
    if (oldestKey !== undefined) commentsCache.delete(oldestKey);
  }
  commentsCache.set(key, { timestamp: Date.now(), data });
}

function runYtDlpCommentsProcess({ binary, args, timeoutMs = YT_DLP_COMMENTS_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    const stdoutChunks = [];
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore kill errors
      }
      reject(new Error("Timed out while loading YouTube comments"));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Failed to execute yt-dlp: ${err.message}`));
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      const rawJson = Buffer.concat(stdoutChunks).toString("utf8").trim();
      if (code !== 0 && !rawJson) {
        return reject(
          new Error(`yt-dlp comments exited with code ${code}: ${stderr.trim() || "unknown error"}`)
        );
      }

      try {
        const parsed = JSON.parse(rawJson);
        resolve({ parsed, stderr });
      } catch (err) {
        reject(new Error(`Failed to parse yt-dlp comments JSON: ${err.message}`));
      }
    });
  });
}

export function fetchYouTubeCommentsViaYtDlp(
  videoId,
  {
    binary = "yt-dlp",
    sort = "top",
    limit = 20,
    forceRefresh = false,
    runProcess = runYtDlpCommentsProcess
  } = {}
) {
  const cleanSort = normalizeCommentSort(sort);
  const maxParents = clampCommentLimit(limit, 20);
  // Keep reply fetches modest on initial load so yt-dlp stays responsive
  const maxReplies = Math.min(40, Math.max(12, Math.floor(maxParents * 0.75)));
  const maxRepliesPerThread = maxParents > 25 ? 4 : 3;
  const cacheKey = `${videoId}:${cleanSort}:${maxParents}`;

  if (!forceRefresh) {
    const cached = commentsCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < COMMENTS_CACHE_TTL_MS) {
      return Promise.resolve(cached.data);
    }
    const pending = inFlightComments.get(cacheKey);
    if (pending) return pending;
  }

  const promise = (async () => {
    const args = buildYtDlpCommentsArgs(videoId, {
      sort: cleanSort,
      maxParents,
      maxReplies,
      maxRepliesPerThread,
      skipPlayerJs: true
    });

    let outcome;
    try {
      outcome = await runProcess({ binary, args });
    } catch (firstErr) {
      // Fallback once without player_skip in case YouTube/yt-dlp requires full extraction
      const fallbackArgs = buildYtDlpCommentsArgs(videoId, {
        sort: cleanSort,
        maxParents,
        maxReplies,
        maxRepliesPerThread,
        skipPlayerJs: false
      });
      try {
        outcome = await runProcess({ binary, args: fallbackArgs });
      } catch {
        throw firstErr;
      }
    }

    const { parsed, stderr } = outcome;
    const normalized = normalizeYouTubeComments(parsed?.comments, {
      totalCommentCount: parsed?.comment_count ?? null,
      stderr,
      maxParents
    });

    const result = {
      videoId,
      sort: cleanSort,
      limit: maxParents,
      ...normalized
    };

    setBoundedCache(cacheKey, result);
    return result;
  })();

  inFlightComments.set(cacheKey, promise);
  const cleanup = () => {
    if (inFlightComments.get(cacheKey) === promise) {
      inFlightComments.delete(cacheKey);
    }
  };
  promise.then(cleanup, cleanup);

  return promise;
}
