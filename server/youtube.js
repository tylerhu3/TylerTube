// YouTube metadata resolution, search, and streaming using yt-dlp.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { readBody, sendJSON } from "./http-utils.js";
import { getValidAccessToken } from "./auth.js";
import {
  fetchUserSubscriptionsFeed,
  fetchUserLikedVideos,
  fetchUserHomeFeed,
  fetchUserShortsFeed,
  fetchUserPlaylists,
  fetchUserPlaylistItems
} from "./youtube-feed.js";
import {
  fetchYouTubeWatchHistoryViaYtDlp,
  parseTakeoutWatchHistory,
  validateCookiesBrowser
} from "./youtube-history.js";
import {
  fetchYouTubeCommentsViaYtDlp,
  clearYouTubeCommentsCache,
  normalizeCommentSort,
  clampCommentLimit
} from "./youtube-comments.js";
import {
  filterEnglishVideos,
  hasNonLatinScript,
  isLikelyEnglishText,
  parseEnglishOnlyParam
} from "./youtube-language.js";

let cachedYtDlpPath = null;

export function findYtDlpBinary() {
  if (cachedYtDlpPath) return cachedYtDlpPath;

  if (process.env.YT_DLP_PATH && fs.existsSync(process.env.YT_DLP_PATH)) {
    cachedYtDlpPath = process.env.YT_DLP_PATH;
    return cachedYtDlpPath;
  }

  const candidates =
    process.platform === "win32"
      ? [
        path.join(process.env.LOCALAPPDATA || "", "Microsoft", "WinGet", "Links", "yt-dlp.exe"),
        path.join(process.env.USERPROFILE || "", "scoop", "shims", "yt-dlp.exe"),
        "C:\\ProgramData\\chocolatey\\bin\\yt-dlp.exe"
      ]
      : [
        "/opt/homebrew/bin/yt-dlp",
        "/usr/local/bin/yt-dlp",
        path.join(process.env.HOME || "", ".local/bin/yt-dlp"),
        "/usr/bin/yt-dlp"
      ];

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      cachedYtDlpPath = candidate;
      return cachedYtDlpPath;
    }
  }

  cachedYtDlpPath = "yt-dlp";
  return cachedYtDlpPath;
}

// Resets cached binary (useful for tests)
export function resetCachedYtDlpPath() {
  cachedYtDlpPath = null;
}

const YOUTUBE_ID_REGEX = /^[a-zA-Z0-9_-]{11}$/;
const YOUTUBE_PLAYLIST_ID_REGEX = /^[a-zA-Z0-9_-]{2,64}$/;
const BARE_PLAYLIST_PREFIX_REGEX = /^(PL|UU|FL|RD|OLAK5uy_)[a-zA-Z0-9_-]{8,60}$|^(LL|WL)$/;

export function extractYouTubePlaylistId(input) {
  if (!input || typeof input !== "string") return null;
  const str = input.trim();
  if (!str) return null;

  if (str.startsWith("ytpl:")) {
    const rawId = str.slice(5).trim();
    return YOUTUBE_PLAYLIST_ID_REGEX.test(rawId) ? rawId : null;
  }

  if (BARE_PLAYLIST_PREFIX_REGEX.test(str)) {
    return str;
  }

  try {
    const url = new URL(str.includes("://") ? str : `https://${str}`);
    const host = url.hostname.replace(/^www\./, "").toLowerCase();
    if (
      host === "youtube.com" ||
      host === "m.youtube.com" ||
      host === "music.youtube.com" ||
      host === "youtu.be"
    ) {
      const list = url.searchParams.get("list");
      if (list && YOUTUBE_PLAYLIST_ID_REGEX.test(list)) {
        return list;
      }
    }
  } catch {
    // Ignore invalid URL parse errors
  }

  return null;
}

export function extractYouTubeVideoId(input) {
  if (!input || typeof input !== "string") return null;
  const str = input.trim();

  if (str.startsWith("yt:")) {
    const rawId = str.slice(3).trim();
    return YOUTUBE_ID_REGEX.test(rawId) ? rawId : null;
  }

  if (YOUTUBE_ID_REGEX.test(str)) {
    return str;
  }

  try {
    const url = new URL(str.includes("://") ? str : `https://${str}`);
    const host = url.hostname.replace(/^www\./, "").toLowerCase();

    if (host === "youtube.com" || host === "m.youtube.com") {
      if (url.pathname === "/watch") {
        const v = url.searchParams.get("v");
        if (v && YOUTUBE_ID_REGEX.test(v)) return v;
      }
      const parts = url.pathname.split("/").filter(Boolean);
      if ((parts[0] === "embed" || parts[0] === "v" || parts[0] === "shorts" || parts[0] === "live") && parts[1]) {
        if (YOUTUBE_ID_REGEX.test(parts[1])) return parts[1];
      }
    } else if (host === "youtu.be") {
      const id = url.pathname.replace(/^\//, "");
      if (YOUTUBE_ID_REGEX.test(id)) return id;
    }
  } catch {
    // Ignore invalid URL parse errors
  }

  return null;
}

export function isYouTubeTarget(target) {
  return Boolean(extractYouTubeVideoId(target));
}

// In-memory caches for info, resolved stream formats, and search results to reduce yt-dlp latency
const infoCache = new Map();
const formatsCache = new Map();
const inFlightInfo = new Map();
const searchCache = new Map();
const playlistCache = new Map();
const INFO_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
const FORMATS_CACHE_MAX_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const URL_EXPIRE_MARGIN_MS = 5 * 60 * 1000; // Refresh 5 min before CDN expiry
const SEARCH_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const PLAYLIST_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes

export function clearYouTubeCaches() {
  infoCache.clear();
  formatsCache.clear();
  inFlightInfo.clear();
  searchCache.clear();
  playlistCache.clear();
  clearYouTubeCommentsCache();
}

export function invalidateYouTubeCache(videoId) {
  const id = extractYouTubeVideoId(videoId);
  if (!id) return;
  infoCache.delete(id);
  formatsCache.delete(id);
}

// Parse Google CDN `expire=<unix_sec>` query param from a direct stream URL.
export function extractUrlExpireMs(url) {
  if (!url || typeof url !== "string") return null;
  try {
    const parsed = new URL(url);
    const exp = Number(parsed.searchParams.get("expire"));
    if (Number.isFinite(exp) && exp > 0) return exp * 1000;
  } catch {
    // Ignore invalid URLs
  }
  return null;
}

// Prefer codecs that seek quickly and decode lightly in ffmpeg: vp9 > avc1 > other > av01.
function videoCodecRank(vcodec) {
  const c = String(vcodec || "").toLowerCase();
  if (c.startsWith("vp9") || c.startsWith("vp09")) return 3;
  if (c.startsWith("avc1") || c.startsWith("h264")) return 2;
  if (c.startsWith("av01") || c.startsWith("av1")) return 0;
  return 1;
}

function isDirectHttpProtocol(protocol) {
  return protocol === "https" || protocol === "http";
}

function isHlsProtocol(protocol) {
  return protocol === "m3u8" || protocol === "m3u8_native";
}

// Format http_headers map into an ffmpeg `-headers` string (`Key: Value\r\n`).
export function formatFfmpegHeaders(headers) {
  if (!headers || typeof headers !== "object") return "";
  const lines = [];
  for (const [k, v] of Object.entries(headers)) {
    if (!k || v == null) continue;
    const key = String(k).replace(/[\r\n]/g, "").trim();
    const val = String(v).replace(/[\r\n]/g, "").trim();
    if (key && val) lines.push(`${key}: ${val}`);
  }
  return lines.length ? `${lines.join("\r\n")}\r\n` : "";
}

// Effective resolution (short edge for vertical 9:16 Shorts so 720x1280 is treated as 720p,
// while landscape 1280x720 or height-only metadata stays 720).
function formatResolution(f) {
  const h = Number(f?.height) || 0;
  const w = Number(f?.width) || 0;
  if (w > 0 && h > 0) return Math.min(w, h);
  return h;
}

const IGNORED_AUDIO_LANG_CODES = new Set(["", "und", "zxx", "mul"]);

function parseUrlXtags(url) {
  if (!url || typeof url !== "string") return { acont: "", lang: "" };
  try {
    const xtags = new URL(url).searchParams.get("xtags") || "";
    if (!xtags) return { acont: "", lang: "" };
    let acont = "";
    let lang = "";
    for (const part of xtags.split(":")) {
      const eq = part.indexOf("=");
      if (eq <= 0) continue;
      const key = part.slice(0, eq).trim().toLowerCase();
      const val = part.slice(eq + 1).trim();
      if (key === "acont") acont = val.toLowerCase();
      else if (key === "lang") lang = val;
    }
    return { acont, lang };
  } catch {
    return { acont: "", lang: "" };
  }
}

function normalizeAudioLangCode(code) {
  const clean = String(code || "").trim().toLowerCase().replace(/_/g, "-");
  if (!clean || IGNORED_AUDIO_LANG_CODES.has(clean)) return "";
  return clean;
}

function baseAudioLang(code) {
  const norm = normalizeAudioLangCode(code);
  return norm ? norm.split("-")[0] : "";
}

function matchesAudioLang(code, targetLang) {
  const targetBase = baseAudioLang(targetLang);
  const actualBase = baseAudioLang(code);
  if (!targetBase || !actualBase) return null;
  return actualBase === targetBase;
}

function getFormatAudioMeta(f) {
  const xtags = parseUrlXtags(f?.url);
  const note = String(f?.format_note || "");
  const noteLower = note.toLowerCase();
  const formatIdLower = String(f?.format_id || "").toLowerCase();
  const rawLangPref = f?.language_preference;
  const hasLangPref =
    rawLangPref !== null &&
    rawLangPref !== undefined &&
    rawLangPref !== "" &&
    Number.isFinite(Number(rawLangPref));
  const langPref = hasLangPref ? Number(rawLangPref) : null;

  let lang = normalizeAudioLangCode(f?.language) || normalizeAudioLangCode(xtags.lang);
  if (!lang && /\benglish\b/i.test(note)) {
    lang = "en";
  }

  const isDescriptive =
    xtags.acont === "descriptive" ||
    /\bdescriptive\b/i.test(noteLower) ||
    (langPref !== null && langPref <= -5);

  const isDubbed =
    xtags.acont === "dubbed" ||
    xtags.acont === "dubbed-auto" ||
    /\b(auto-)?dubbed\b/i.test(noteLower);

  const isOriginalOrDefault =
    !isDescriptive &&
    !isDubbed &&
    (xtags.acont === "original" ||
      (langPref !== null && langPref > 0) ||
      /\boriginal\b/i.test(noteLower) ||
      /\(default\)/i.test(noteLower) ||
      /\bdefault\b/i.test(noteLower));

  const isDrc = formatIdLower.includes("drc") || /\bdrc\b/i.test(noteLower);

  return {
    lang,
    baseLang: baseAudioLang(lang),
    langPref,
    isDescriptive,
    isDubbed,
    isOriginalOrDefault,
    isDrc
  };
}

function hasLanguageDifferentiation(annotatedList, preferredLanguage) {
  const baseLangs = new Set();
  let sawOriginalOrDefault = false;
  let sawDubbed = false;
  let sawNonPreferred = false;
  const langPrefs = new Set();

  for (const item of annotatedList) {
    const m = item.meta;
    if (m.baseLang) baseLangs.add(m.baseLang);
    if (m.isOriginalOrDefault) sawOriginalOrDefault = true;
    if (m.isDubbed) sawDubbed = true;
    if (m.langPref !== null) langPrefs.add(m.langPref);
    if (preferredLanguage && matchesAudioLang(m.lang, preferredLanguage) === false) {
      sawNonPreferred = true;
    }
  }

  return (
    baseLangs.size > 1 ||
    sawNonPreferred ||
    sawDubbed ||
    (sawOriginalOrDefault && (baseLangs.size >= 1 || langPrefs.size > 1)) ||
    langPrefs.size > 1
  );
}

// Ranks an audio track for multi-language YouTube videos:
//   5: Preferred language (default: English) AND original/default
//   4: Preferred language (non-descriptive), or single-language pool
//   3: Original/default track in the video's native language
//   2: Unlabeled non-dubbed track
//   1: Other non-preferred language dub
//   0: Descriptive audio (audio description)
function computeAudioTier(meta, { preferredLanguage, videoLanguage, isMultiLang }) {
  if (meta.isDescriptive) return 0;
  if (!isMultiLang) return 4;

  const prefMatch = preferredLanguage ? matchesAudioLang(meta.lang, preferredLanguage) : null;
  if (prefMatch === true) {
    return meta.isOriginalOrDefault ? 5 : 4;
  }

  const videoMatch = videoLanguage ? matchesAudioLang(meta.lang, videoLanguage) : null;
  if (meta.isOriginalOrDefault || (videoMatch === true && !meta.isDubbed)) {
    return 3;
  }

  if (prefMatch === null && !meta.isDubbed) {
    return 2;
  }

  return 1;
}

// Pure selector: picks the best video + audio stream URLs for a target max height.
// Prefers direct HTTPS (fast HTTP Range seeking), avoids AV1 when VP9/H.264 is available,
// and selects English (default) / original audio tracks over dubbed or descriptive tracks.
export function selectYouTubeStreams(
  formats,
  quality = 720,
  { preferredLanguage = "en", videoLanguage = null } = {}
) {
  if (!Array.isArray(formats) || formats.length === 0) return null;
  const maxHeight = Math.max(144, Number(quality) || 720);

  const pickFromPool = (pool) => {
    const videoOnly = pool.filter(
      (f) => f && f.url && f.vcodec && f.vcodec !== "none" && (!f.acodec || f.acodec === "none")
    );
    const audioOnly = pool.filter(
      (f) => f && f.url && f.acodec && f.acodec !== "none" && (!f.vcodec || f.vcodec === "none")
    );
    const muxed = pool.filter(
      (f) => f && f.url && f.vcodec && f.vcodec !== "none" && f.acodec && f.acodec !== "none"
    );

    const pickVideo = (list) => {
      if (!list.length) return null;
      const underCap = list.filter((f) => formatResolution(f) <= maxHeight);
      const candidates = underCap.length ? underCap : list;
      return [...candidates].sort((a, b) => {
        const ha = formatResolution(a);
        const hb = formatResolution(b);
        if (underCap.length) {
          if (hb !== ha) return hb - ha;
        } else if (ha !== hb) {
          return ha - hb;
        }
        const ca = videoCodecRank(a.vcodec);
        const cb = videoCodecRank(b.vcodec);
        if (cb !== ca) return cb - ca;
        return (Number(b.tbr) || Number(b.vbr) || 0) - (Number(a.tbr) || Number(a.vbr) || 0);
      })[0];
    };

    const pickAudio = (list) => {
      if (!list.length) return null;
      const annotated = list.map((f) => ({ f, meta: getFormatAudioMeta(f) }));
      const isMultiLang = hasLanguageDifferentiation(annotated, preferredLanguage);
      for (const item of annotated) {
        item.tier = computeAudioTier(item.meta, { preferredLanguage, videoLanguage, isMultiLang });
      }
      annotated.sort((a, b) => {
        if (b.tier !== a.tier) return b.tier - a.tier;
        const lpA = a.meta.langPref === null ? -1 : a.meta.langPref;
        const lpB = b.meta.langPref === null ? -1 : b.meta.langPref;
        if (lpB !== lpA) return lpB - lpA;
        const nonDrcA = a.meta.isDrc ? 0 : 1;
        const nonDrcB = b.meta.isDrc ? 0 : 1;
        if (nonDrcB !== nonDrcA) return nonDrcB - nonDrcA;
        const opusA = String(a.f.acodec || "").toLowerCase().includes("opus") ? 1 : 0;
        const opusB = String(b.f.acodec || "").toLowerCase().includes("opus") ? 1 : 0;
        if (opusB !== opusA) return opusB - opusA;
        return (Number(b.f.abr) || Number(b.f.tbr) || 0) - (Number(a.f.abr) || Number(a.f.tbr) || 0);
      });
      return annotated[0];
    };

    const pickMuxed = (list) => {
      if (!list.length) return null;
      const annotated = list.map((f) => ({ f, meta: getFormatAudioMeta(f) }));
      const isMultiLang = hasLanguageDifferentiation(annotated, preferredLanguage);
      let bestTier = -Infinity;
      for (const item of annotated) {
        item.tier = computeAudioTier(item.meta, { preferredLanguage, videoLanguage, isMultiLang });
        if (item.tier > bestTier) bestTier = item.tier;
      }
      const bestLangPool = annotated.filter((item) => item.tier === bestTier).map((item) => item.f);
      const picked = pickVideo(bestLangPool);
      return picked ? { f: picked, meta: getFormatAudioMeta(picked) } : null;
    };

    const v = pickVideo(videoOnly);
    const aPick = pickAudio(audioOnly);
    if (v && aPick) {
      const a = aPick.f;
      return {
        videoUrl: v.url,
        audioUrl: a.url,
        audioLanguage: aPick.meta.lang || normalizeAudioLangCode(videoLanguage) || "",
        hasAudio: true,
        fps: Number(v.fps) > 0 ? Number(v.fps) : 0,
        headers: v.http_headers || a.http_headers || null,
        isDirect: isDirectHttpProtocol(v.protocol) && isDirectHttpProtocol(a.protocol)
      };
    }

    const mPick = pickMuxed(muxed);
    if (mPick) {
      const m = mPick.f;
      return {
        videoUrl: m.url,
        audioUrl: null,
        audioLanguage: mPick.meta.lang || normalizeAudioLangCode(videoLanguage) || "",
        hasAudio: true,
        fps: Number(m.fps) > 0 ? Number(m.fps) : 0,
        headers: m.http_headers || null,
        isDirect: isDirectHttpProtocol(m.protocol)
      };
    }

    if (v) {
      return {
        videoUrl: v.url,
        audioUrl: null,
        audioLanguage: "",
        hasAudio: false,
        fps: Number(v.fps) > 0 ? Number(v.fps) : 0,
        headers: v.http_headers || null,
        isDirect: isDirectHttpProtocol(v.protocol)
      };
    }

    return null;
  };

  const directPool = formats.filter((f) => f && isDirectHttpProtocol(f.protocol));
  const directPick = pickFromPool(directPool);
  if (directPick) return directPick;

  const hlsPool = formats.filter((f) => f && isHlsProtocol(f.protocol));
  return pickFromPool(hlsPool);
}

function computeFormatsExpiryMs(formats, now) {
  let earliest = now + FORMATS_CACHE_MAX_TTL_MS;
  for (const f of formats) {
    if (!f || !isDirectHttpProtocol(f.protocol) || !f.url) continue;
    const exp = extractUrlExpireMs(f.url);
    if (exp && exp - URL_EXPIRE_MARGIN_MS < earliest) {
      earliest = exp - URL_EXPIRE_MARGIN_MS;
    }
  }
  return Math.max(now + 60 * 1000, earliest);
}

function fetchYouTubeRawInfo(id, { forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh) {
    const cachedInfo = infoCache.get(id);
    const cachedFormats = formatsCache.get(id);
    if (
      cachedInfo &&
      cachedFormats &&
      now - cachedInfo.timestamp < INFO_CACHE_TTL_MS &&
      now < cachedFormats.expiresAt
    ) {
      return Promise.resolve({ info: cachedInfo.data, formats: cachedFormats.formats });
    }
    const pending = inFlightInfo.get(id);
    if (pending) return pending;
  }

  const promise = new Promise((resolve, reject) => {
    const binary = findYtDlpBinary();
    const args = [
      "-J",
      "--no-playlist",
      "--no-warnings",
      "--extractor-args",
      "youtube:lang=en",
      "--add-headers",
      "Accept-Language:en-US,en;q=0.9",
      `https://www.youtube.com/watch?v=${id}`
    ];

    const child = spawn(binary, args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    const stdoutChunks = [];
    let stderr = "";

    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));

    child.on("error", (err) => {
      reject(new Error(`Failed to execute yt-dlp: ${err.message}`));
    });

    child.on("close", (code) => {
      if (code !== 0) {
        return reject(new Error(`yt-dlp exited with code ${code}: ${stderr.trim() || "unknown error"}`));
      }

      try {
        const rawJson = Buffer.concat(stdoutChunks).toString("utf8");
        const parsed = JSON.parse(rawJson);
        const bestThumb =
          Array.isArray(parsed.thumbnails) && parsed.thumbnails.length > 0
            ? parsed.thumbnails[parsed.thumbnails.length - 1]?.url || parsed.thumbnail
            : parsed.thumbnail || `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;

        const info = {
          id,
          title: parsed.title || "YouTube Video",
          duration: Number(parsed.duration) || 0,
          thumbnail: bestThumb,
          author: parsed.uploader || parsed.channel || "YouTube",
          channelId: parsed.channel_id || "",
          description: parsed.description || "",
          viewCount: Number(parsed.view_count) || 0,
          likeCount: Number(parsed.like_count) || 0,
          uploadDate: parsed.upload_date || "",
          language: parsed.language || ""
        };

        const formats = Array.isArray(parsed.formats) ? parsed.formats : [];
        const ts = Date.now();
        infoCache.set(id, { timestamp: ts, data: info });
        if (formats.length > 0) {
          formatsCache.set(id, {
            timestamp: ts,
            expiresAt: computeFormatsExpiryMs(formats, ts),
            formats
          });
        }
        resolve({ info, formats });
      } catch (err) {
        reject(new Error(`Failed to parse yt-dlp metadata JSON: ${err.message}`));
      }
    });
  });

  inFlightInfo.set(id, promise);
  const cleanup = () => {
    if (inFlightInfo.get(id) === promise) inFlightInfo.delete(id);
  };
  promise.then(cleanup, cleanup);
  return promise;
}

export function fetchYouTubeInfo(videoId) {
  const id = extractYouTubeVideoId(videoId);
  if (!id) {
    return Promise.reject(new Error("Invalid YouTube video ID"));
  }
  const cached = infoCache.get(id);
  if (cached && Date.now() - cached.timestamp < INFO_CACHE_TTL_MS) {
    return Promise.resolve(cached.data);
  }
  return fetchYouTubeRawInfo(id).then(({ info }) => info);
}

// Resolves direct video + audio stream URLs for a YouTube video at the requested quality.
// Reuses cached yt-dlp format data so seeks and quality/speed changes do not re-run yt-dlp.
export async function resolveYouTubeStreamUrls(
  videoId,
  quality = 720,
  { forceRefresh = false, preferredLanguage = "en" } = {}
) {
  const id = extractYouTubeVideoId(videoId);
  if (!id) {
    throw new Error("Invalid YouTube video ID for streaming");
  }
  const { info, formats } = await fetchYouTubeRawInfo(id, { forceRefresh });
  const selected = selectYouTubeStreams(formats, quality, {
    preferredLanguage,
    videoLanguage: info.language || null
  });
  return {
    info,
    duration: info.duration || 0,
    ...(selected || { videoUrl: null, audioUrl: null, hasAudio: true, fps: 0, headers: null, isDirect: false })
  };
}

export function searchYouTube(
  query,
  limit = 20,
  { forceRefresh = false, shuffle = false, excludeIds = [], englishOnly = false, rng = Math.random } = {}
) {
  return new Promise((resolve, reject) => {
    const cleanQuery = String(query || "").trim();
    if (!cleanQuery) {
      return resolve({ query: "", items: [] });
    }

    const maxItems = Math.max(1, Math.min(50, Number(limit) || 20));
    const applyEnglishFilter = Boolean(englishOnly && !hasNonLatinScript(cleanQuery));
    const langTag = applyEnglishFilter ? "en" : "all";
    const useFreshPool = Boolean(
      shuffle || forceRefresh || applyEnglishFilter || (Array.isArray(excludeIds) && excludeIds.length > 0)
    );
    const cacheKey = useFreshPool ? `pool:${langTag}:${cleanQuery}` : `${langTag}:${cleanQuery}:${maxItems}`;
    const cached = !forceRefresh ? searchCache.get(cacheKey) : null;
    if (cached && Date.now() - cached.timestamp < SEARCH_CACHE_TTL_MS) {
      if (useFreshPool) {
        const freshItems = reorderVideosForFreshness(cached.data.items, {
          excludeIds,
          shuffle: shuffle || excludeIds.length > 0,
          limit: maxItems,
          rng
        });
        return resolve({ query: cleanQuery, items: freshItems });
      }
      return resolve(cached.data);
    }

    const binary = findYtDlpBinary();
    const fetchLimit = applyEnglishFilter
      ? Math.min(60, Math.max(maxItems * 2, 40))
      : useFreshPool
        ? Math.min(50, Math.max(maxItems * 2, 32))
        : maxItems;
    const args = [
      `ytsearch${fetchLimit}:${cleanQuery}`,
      "--flat-playlist",
      "-J",
      "--no-warnings"
    ];
    if (applyEnglishFilter) {
      args.push(
        "--extractor-args",
        "youtube:lang=en",
        "--add-headers",
        "Accept-Language:en-US,en;q=0.9"
      );
    }

    const child = spawn(binary, args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    const stdoutChunks = [];
    let stderr = "";

    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));

    child.on("error", (err) => {
      reject(new Error(`Failed to execute yt-dlp: ${err.message}`));
    });

    child.on("close", (code) => {
      if (code !== 0) {
        return reject(new Error(`yt-dlp search exited with code ${code}: ${stderr.trim() || "unknown error"}`));
      }

      try {
        const rawJson = Buffer.concat(stdoutChunks).toString("utf8");
        const parsed = JSON.parse(rawJson);
        const entries = Array.isArray(parsed.entries) ? parsed.entries : [];

        const rawItems = entries
          .filter((entry) => entry && entry.id)
          .map((entry) => {
            const bestThumb =
              Array.isArray(entry.thumbnails) && entry.thumbnails.length > 0
                ? entry.thumbnails[entry.thumbnails.length - 1]?.url || entry.thumbnail
                : entry.thumbnail || `https://i.ytimg.com/vi/${entry.id}/hqdefault.jpg`;

            return {
              id: entry.id,
              title: entry.title || "Untitled",
              duration: Number(entry.duration) || 0,
              thumbnail: bestThumb,
              author: entry.uploader || entry.channel || "YouTube",
              viewCount: Number(entry.view_count) || 0,
              ...(entry.language ? { language: entry.language } : {})
            };
          });

        const items = applyEnglishFilter ? filterEnglishVideos(rawItems) : rawItems;

        const result = { query: cleanQuery, items };
        searchCache.set(cacheKey, { timestamp: Date.now(), data: result });
        if (useFreshPool) {
          const finalItems = reorderVideosForFreshness(items, {
            excludeIds,
            shuffle: shuffle || forceRefresh || excludeIds.length > 0,
            limit: maxItems,
            rng
          });
          return resolve({ query: cleanQuery, items: finalItems });
        }
        resolve(result);
      } catch (err) {
        reject(new Error(`Failed to parse yt-dlp search JSON: ${err.message}`));
      }
    });
  });
}

const TAILORED_SHORTS_MODIFIERS = [
  "shorts",
  "best shorts",
  "funny shorts",
  "viral shorts",
  "new shorts",
  "clips shorts"
];

const TAILORED_VIDEO_CREATOR_MODIFIERS = [
  "",
  "",
  "latest",
  "new video",
  "best",
  "explained",
  "deep dive"
];

const TAILORED_VIDEO_TOPIC_MODIFIERS = [
  "",
  "",
  "explained",
  "documentary",
  "review",
  "breakdown",
  "deep dive"
];

const INTEREST_STOP_WORDS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "what", "when", "where",
  "which", "while", "into", "about", "your", "have", "just", "more", "most",
  "very", "much", "than", "then", "them", "they", "their", "there", "here",
  "been", "being", "were", "will", "would", "could", "should", "cant", "dont",
  "doesnt", "didnt", "isnt", "arent", "wasnt", "werent", "wont", "youre",
  "hes", "shes", "its", "thats", "heres", "how", "why", "who", "are", "was",
  "can", "you", "not", "all", "but", "out", "our", "his", "her", "she", "him",
  "one", "two", "new", "best", "full", "official", "video", "videos", "watch",
  "episode", "part", "live", "stream", "shorts", "short", "clip", "clips",
  "first", "last", "ever", "real", "true", "made", "make", "making", "made",
  "thing", "things", "stuff", "good", "great", "amazing", "sweet", "really",
  "always", "never", "still", "only", "over", "under", "after", "before",
  "between", "through", "without", "within", "every", "someone", "something",
  "because", "people", "world", "time", "year", "years", "today", "2023",
  "2024", "2025", "2026", "youtube", "channel", "subscribe", "bunch", "just",
  "announced", "complete", "movie", "game", "biggest", "obsessed", "creating",
  "learns", "message", "origins", "flight", "view", "sunrise", "modern"
]);

export function shuffleShortsList(items, rng = Math.random) {
  if (!Array.isArray(items) || items.length <= 1) return Array.isArray(items) ? [...items] : [];
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const r = Number(rng());
    const clamped = Number.isFinite(r) ? Math.max(0, Math.min(0.999999, r)) : 0;
    const j = Math.floor(clamped * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export function reorderVideosForFreshness(
  items,
  { excludeIds = [], shuffle = true, limit = 24, rng = Math.random } = {}
) {
  const list = Array.isArray(items) ? items : [];
  const excludeSet = new Set(
    (Array.isArray(excludeIds) ? excludeIds : [])
      .map((id) => String(id || "").trim())
      .filter(Boolean)
  );

  const unseen = [];
  const seen = [];
  for (const item of list) {
    if (excludeSet.has(item.id)) seen.push(item);
    else unseen.push(item);
  }

  const orderedUnseen = shuffle ? shuffleShortsList(unseen, rng) : unseen;
  const orderedSeen = shuffle ? shuffleShortsList(seen, rng) : seen;
  return [...orderedUnseen, ...orderedSeen].slice(0, Math.max(1, Number(limit) || 24));
}

export function reorderShortsForFreshness(
  items,
  { excludeIds = [], shuffle = false, limit = 24, rng = Math.random } = {}
) {
  return reorderVideosForFreshness(items, { excludeIds, shuffle, limit, rng });
}

function cleanTitleForTopicExtraction(title) {
  return String(title || "")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/#[a-zA-Z0-9_]+/g, " ")
    .replace(/[()[\]{}"""'’`!?,.;~*]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function looksLikeUrlOrId(text) {
  const s = String(text || "").trim().toLowerCase();
  if (!s) return true;
  return (
    s.includes("youtube.com") ||
    s.includes("youtu.be") ||
    s.startsWith("http://") ||
    s.startsWith("https://") ||
    s.startsWith("yt:") ||
    YOUTUBE_ID_REGEX.test(s)
  );
}

// Extract ranked creators and topics from watch history, liked videos, and recent searches.
export function extractInterestSignals(
  historyItems = [],
  {
    recentSearches = [],
    likedTitles = [],
    likedCreators = [],
    maxCreators = 10,
    maxTopics = 8
  } = {}
) {
  const skipAuthors = new Set(["youtube", "youtube channel", "unknown", "untitled", ""]);
  const creatorScores = new Map();
  const topicScores = new Map();

  const addCreator = (rawName, weight) => {
    const clean = String(rawName || "").trim();
    const key = clean.toLowerCase();
    if (!clean || clean.length < 2 || skipAuthors.has(key)) return;
    const prev = creatorScores.get(key) || { name: clean, score: 0 };
    prev.score += weight;
    creatorScores.set(key, prev);
  };

  const addTopic = (rawTopic, weight) => {
    const clean = String(rawTopic || "").replace(/\s+/g, " ").trim();
    const key = clean.toLowerCase();
    if (!clean || clean.length < 3 || clean.length > 48 || looksLikeUrlOrId(clean)) return;
    if (INTEREST_STOP_WORDS.has(key)) return;
    const prev = topicScores.get(key) || { name: clean, score: 0 };
    // Keep nicer casing when longer/mixed-case version arrives
    if (clean !== clean.toLowerCase() && prev.name === prev.name.toLowerCase()) {
      prev.name = clean;
    }
    prev.score += weight;
    topicScores.set(key, prev);
  };

  const extractTitleTopics = (rawTitle, baseWeight) => {
    const raw = String(rawTitle || "").trim();
    if (!raw) return;

    // 1. Named segments after separators like "| Ghost in the Shell" or "— DeepSeek"
    const parts = raw.split(/\s*[|—–]\s*/).map((p) => cleanTitleForTopicExtraction(p)).filter(Boolean);
    if (parts.length > 1) {
      for (const segment of parts.slice(1)) {
        const words = segment.split(" ").filter(Boolean);
        if (words.length >= 1 && words.length <= 5) {
          const meaningful = words.filter((w) => !INTEREST_STOP_WORDS.has(w.toLowerCase()) && w.length >= 2);
          if (meaningful.length >= 1) {
            addTopic(segment, baseWeight * 1.8);
          }
        }
      }
    }

    // 2. Proper-noun / product phrases (consecutive capitalized or alphanumeric tokens like "DJI Mini 5 Pro", "Resident Evil")
    const cleaned = cleanTitleForTopicExtraction(raw);
    const tokens = cleaned.split(" ").filter(Boolean);
    let phrase = [];
    const flushPhrase = () => {
      if (phrase.length >= 2 && phrase.length <= 4) {
        const joined = phrase.join(" ");
        const meaningful = phrase.filter((w) => !INTEREST_STOP_WORDS.has(w.toLowerCase()));
        if (meaningful.length >= 2 || (meaningful.length === 1 && phrase.some((w) => /\d/.test(w)))) {
          addTopic(joined, baseWeight * 1.4);
        }
      }
      phrase = [];
    };

    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      const lower = tok.toLowerCase();
      const isProperOrModel =
        (i > 0 && /^[A-Z][a-zA-Z0-9+.-]*$/.test(tok)) ||
        /^[A-Z0-9]{2,}$/.test(tok) ||
        (/^\d+$/.test(tok) && phrase.length > 0);
      if (isProperOrModel && !INTEREST_STOP_WORDS.has(lower)) {
        phrase.push(tok);
      } else {
        flushPhrase();
      }
    }
    flushPhrase();

    // 3. Individual meaningful keywords (helps detect repeated subjects across titles like "Hitman", "DeepSeek", "drone")
    const seenInTitle = new Set();
    for (const tok of tokens) {
      const lower = tok.toLowerCase();
      if (lower.length < 3 || INTEREST_STOP_WORDS.has(lower) || seenInTitle.has(lower)) continue;
      if (/^\d+$/.test(lower)) continue;
      seenInTitle.add(lower);
      addTopic(tok, baseWeight * 0.7);
    }
  };

  // Explicit user recent searches carry strong interest intent
  (Array.isArray(recentSearches) ? recentSearches : []).slice(0, 12).forEach((term, idx) => {
    const clean = String(term || "").trim();
    if (!clean || looksLikeUrlOrId(clean)) return;
    addTopic(clean, Math.max(8, 22 - idx * 1.5));
  });

  // Watch history: recency-weighted creators + title topics
  (Array.isArray(historyItems) ? historyItems : []).slice(0, 80).forEach((item, idx) => {
    const recencyWeight = Math.max(2, 26 - idx * 0.35);
    addCreator(item?.author, recencyWeight);
    extractTitleTopics(item?.title, Math.max(1.5, 10 - idx * 0.15));
  });

  // Liked videos: creators + title topics
  (Array.isArray(likedCreators) ? likedCreators : []).slice(0, 20).forEach((creator, idx) => {
    addCreator(creator, Math.max(4, 16 - idx * 0.5));
  });
  (Array.isArray(likedTitles) ? likedTitles : []).slice(0, 30).forEach((title, idx) => {
    extractTitleTopics(title, Math.max(1.5, 8 - idx * 0.2));
  });

  const creators = Array.from(creatorScores.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, maxCreators)
    .map((entry) => entry.name);

  // Filter out single-word topics that are already substrings of a stronger multi-word topic or creator name
  const creatorLowerSet = new Set(creators.map((c) => c.toLowerCase()));
  const rankedTopics = Array.from(topicScores.values()).sort((a, b) => b.score - a.score);
  const topics = [];
  for (const entry of rankedTopics) {
    if (topics.length >= maxTopics) break;
    const lower = entry.name.toLowerCase();
    if (creatorLowerSet.has(lower)) continue;
    const alreadyCovered = topics.some((existing) => {
      const exLower = existing.toLowerCase();
      return exLower === lower || exLower.includes(lower) || lower.includes(exLower);
    });
    if (alreadyCovered) continue;
    topics.push(entry.name);
  }

  return { creators, topics };
}

export function buildTailoredVideoQueries({
  seedCreators = [],
  seedTopics = [],
  recentSearches = [],
  maxQueries = 4,
  vary = true,
  rng = Math.random
} = {}) {
  const dedupeList = (list) => {
    const out = [];
    const seen = new Set();
    for (const raw of Array.isArray(list) ? list : []) {
      const clean = String(raw || "").trim();
      const key = clean.toLowerCase();
      if (!clean || seen.has(key) || looksLikeUrlOrId(clean)) continue;
      seen.add(key);
      out.push(clean);
    }
    return out;
  };

  const creators = vary ? shuffleShortsList(dedupeList(seedCreators), rng) : dedupeList(seedCreators);
  const searches = vary ? shuffleShortsList(dedupeList(recentSearches), rng) : dedupeList(recentSearches);
  const topics = vary ? shuffleShortsList(dedupeList(seedTopics), rng) : dedupeList(seedTopics);

  const pickModifier = (modifiers) => {
    if (!vary) return "";
    const r = Number(rng());
    const idx = Math.floor(
      (Number.isFinite(r) ? Math.max(0, Math.min(0.999999, r)) : 0) * modifiers.length
    );
    return modifiers[idx] || "";
  };

  const results = [];
  const usedQueries = new Set();
  const pushQuery = (query, kind, seed) => {
    const clean = String(query || "").replace(/\s+/g, " ").trim();
    const key = clean.toLowerCase();
    if (!clean || usedQueries.has(key) || results.length >= maxQueries) return;
    usedQueries.add(key);
    results.push({ query: clean, kind, seed });
  };

  const target = Math.max(1, Number(maxQueries) || 4);
  let ci = 0;
  let ti = 0;
  let si = 0;

  while (results.length < target && (ci < creators.length || ti < topics.length || si < searches.length)) {
    if (ci < creators.length && results.length < target) {
      const creator = creators[ci++];
      const mod = pickModifier(TAILORED_VIDEO_CREATOR_MODIFIERS);
      pushQuery(mod ? `${creator} ${mod}` : creator, "creator", creator);
    }
    if (ti < topics.length && results.length < target) {
      const topic = topics[ti++];
      const mod = topic.split(" ").length >= 3 ? "" : pickModifier(TAILORED_VIDEO_TOPIC_MODIFIERS);
      pushQuery(mod ? `${topic} ${mod}` : topic, "topic", topic);
    }
    if (si < searches.length && results.length < target) {
      const term = searches[si++];
      pushQuery(term, "search", term);
    }
  }

  return results;
}

export function buildTailoredCreatorQueries(
  seedCreators,
  { maxQueries = 2, vary = false, rng = Math.random } = {}
) {
  const unique = [];
  const seen = new Set();
  for (const creator of Array.isArray(seedCreators) ? seedCreators : []) {
    const clean = String(creator || "").trim();
    const key = clean.toLowerCase();
    if (!clean || seen.has(key)) continue;
    seen.add(key);
    unique.push(clean);
  }
  if (unique.length === 0) return [];

  const pool = vary ? shuffleShortsList(unique, rng) : unique;
  const picked = pool.slice(0, Math.max(1, Number(maxQueries) || 2));

  return picked.map((creator) => {
    if (!vary) return `${creator} shorts`;
    const r = Number(rng());
    const idx = Math.floor(
      (Number.isFinite(r) ? Math.max(0, Math.min(0.999999, r)) : 0) *
      TAILORED_SHORTS_MODIFIERS.length
    );
    return `${creator} ${TAILORED_SHORTS_MODIFIERS[idx]}`;
  });
}

function parseExcludeIdsParam(raw) {
  return String(raw || "")
    .split(",")
    .map((s) => extractYouTubeVideoId(s.trim()))
    .filter(Boolean)
    .slice(0, 80);
}

function parseClientTopicsParam(raw) {
  return String(raw || "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && s.length <= 64 && !looksLikeUrlOrId(s))
    .slice(0, 12);
}

export function searchYouTubeShorts(
  query,
  limit = 20,
  { forceRefresh = false, shuffle = false, excludeIds = [], englishOnly = false, rng = Math.random } = {}
) {
  return new Promise((resolve, reject) => {
    const rawQuery = String(query || "").trim();
    if (!rawQuery) {
      return resolve({ query: "", items: [] });
    }

    const cleanQuery = rawQuery.toLowerCase().includes("shorts")
      ? rawQuery
      : `shorts ${rawQuery}`;

    const maxItems = Math.max(1, Math.min(50, Number(limit) || 20));
    const applyEnglishFilter = Boolean(englishOnly && !hasNonLatinScript(rawQuery));
    const langTag = applyEnglishFilter ? "en" : "all";
    const cacheKey = `shorts:${langTag}:${cleanQuery}`;
    const cached = !forceRefresh ? searchCache.get(cacheKey) : null;
    if (cached && Date.now() - cached.timestamp < SEARCH_CACHE_TTL_MS) {
      const freshItems = reorderShortsForFreshness(cached.data.items, {
        excludeIds,
        shuffle: shuffle || excludeIds.length > 0,
        limit: maxItems,
        rng
      });
      return resolve({ query: rawQuery, items: freshItems });
    }

    const binary = findYtDlpBinary();
    const fetchLimit = applyEnglishFilter
      ? Math.min(60, Math.max(maxItems * 2, 50))
      : Math.min(60, Math.max(maxItems * 2, 48));
    const args = [
      `ytsearch${fetchLimit}:${cleanQuery}`,
      "--flat-playlist",
      "-J",
      "--no-warnings"
    ];
    if (applyEnglishFilter) {
      args.push(
        "--extractor-args",
        "youtube:lang=en",
        "--add-headers",
        "Accept-Language:en-US,en;q=0.9"
      );
    }

    const child = spawn(binary, args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    const stdoutChunks = [];
    let stderr = "";

    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));

    child.on("error", (err) => {
      reject(new Error(`Failed to execute yt-dlp: ${err.message}`));
    });

    child.on("close", (code) => {
      if (code !== 0) {
        return reject(new Error(`yt-dlp shorts search exited with code ${code}: ${stderr.trim() || "unknown error"}`));
      }

      try {
        const rawJson = Buffer.concat(stdoutChunks).toString("utf8");
        const parsed = JSON.parse(rawJson);
        const entries = Array.isArray(parsed.entries) ? parsed.entries : [];

        const rawShortItems = entries
          .filter((entry) => {
            if (!entry || !entry.id) return false;
            const dur = Number(entry.duration);
            return !Number.isFinite(dur) || dur <= 90;
          })
          .map((entry) => {
            // Prefer a medium-sized thumbnail (~320-480px) so Shorts grid cards decode smoothly
            let bestThumb = entry.thumbnail || `https://i.ytimg.com/vi/${entry.id}/hqdefault.jpg`;
            if (Array.isArray(entry.thumbnails) && entry.thumbnails.length > 0) {
              const medium = entry.thumbnails.find(
                (t) => t?.url && Number(t.height) >= 240 && Number(t.height) <= 540
              );
              bestThumb =
                medium?.url ||
                entry.thumbnails[Math.min(1, entry.thumbnails.length - 1)]?.url ||
                bestThumb;
            }

            return {
              id: entry.id,
              title: entry.title || "Untitled Short",
              duration: Number(entry.duration) || 0,
              thumbnail: bestThumb,
              author: entry.uploader || entry.channel || "YouTube",
              viewCount: Number(entry.view_count) || 0,
              ...(entry.language ? { language: entry.language } : {}),
              isShort: true
            };
          });

        const allItems = applyEnglishFilter ? filterEnglishVideos(rawShortItems) : rawShortItems;

        // Cache the full candidate pool so subsequent refreshes/shuffles can draw unseen items
        searchCache.set(cacheKey, { timestamp: Date.now(), data: { query: rawQuery, items: allItems } });
        const finalItems = reorderShortsForFreshness(allItems, {
          excludeIds,
          shuffle: shuffle || forceRefresh || excludeIds.length > 0,
          limit: maxItems,
          rng
        });
        resolve({ query: rawQuery, items: finalItems });
      } catch (err) {
        reject(new Error(`Failed to parse yt-dlp shorts search JSON: ${err.message}`));
      }
    });
  });
}

// Resolves a public/unlisted YouTube playlist's metadata and video entries via yt-dlp.
export function fetchYouTubePlaylist(playlistInput, limit = 50) {
  return new Promise((resolve, reject) => {
    const playlistId = extractYouTubePlaylistId(playlistInput);
    if (!playlistId) {
      return reject(new Error("Invalid YouTube playlist ID or URL"));
    }

    const maxItems = Math.max(1, Math.min(100, Number(limit) || 50));
    const cacheKey = `${playlistId}:${maxItems}`;
    const cached = playlistCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < PLAYLIST_CACHE_TTL_MS) {
      return resolve(cached.data);
    }

    const binary = findYtDlpBinary();
    const args = [
      "--flat-playlist",
      "--playlist-end",
      String(maxItems),
      "-J",
      "--no-warnings",
      `https://www.youtube.com/playlist?list=${playlistId}`
    ];

    const child = spawn(binary, args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    const stdoutChunks = [];
    let stderr = "";

    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));

    child.on("error", (err) => {
      reject(new Error(`Failed to execute yt-dlp: ${err.message}`));
    });

    child.on("close", (code) => {
      if (code !== 0) {
        return reject(
          new Error(`yt-dlp playlist exited with code ${code}: ${stderr.trim() || "unknown error"}`)
        );
      }

      try {
        const rawJson = Buffer.concat(stdoutChunks).toString("utf8");
        const parsed = JSON.parse(rawJson);
        const entries = Array.isArray(parsed.entries) ? parsed.entries : [];

        const items = entries
          .filter((entry) => {
            if (!entry || !entry.id || !YOUTUBE_ID_REGEX.test(entry.id)) return false;
            const title = String(entry.title || "").trim();
            if (title === "[Deleted video]" || title === "[Private video]") return false;
            return true;
          })
          .map((entry) => {
            const bestThumb =
              Array.isArray(entry.thumbnails) && entry.thumbnails.length > 0
                ? entry.thumbnails[entry.thumbnails.length - 1]?.url || entry.thumbnail
                : entry.thumbnail || `https://i.ytimg.com/vi/${entry.id}/hqdefault.jpg`;

            return {
              id: entry.id,
              title: entry.title || "Untitled",
              duration: Number(entry.duration) || 0,
              thumbnail: bestThumb,
              author: entry.uploader || entry.channel || parsed.uploader || parsed.channel || "YouTube",
              viewCount: Number(entry.view_count) || 0
            };
          });

        const playlistThumb =
          (Array.isArray(parsed.thumbnails) && parsed.thumbnails.length > 0
            ? parsed.thumbnails[parsed.thumbnails.length - 1]?.url
            : "") ||
          items[0]?.thumbnail ||
          "";

        const result = {
          id: parsed.id || playlistId,
          title: parsed.title || "YouTube Playlist",
          description: parsed.description || "",
          author: parsed.uploader || parsed.channel || items[0]?.author || "YouTube",
          thumbnail: playlistThumb,
          itemCount: Number(parsed.playlist_count) || items.length,
          source: "yt-dlp",
          items
        };

        playlistCache.set(cacheKey, { timestamp: Date.now(), data: result });
        resolve(result);
      } catch (err) {
        reject(new Error(`Failed to parse yt-dlp playlist JSON: ${err.message}`));
      }
    });
  });
}

export function buildYouTubeFormatSelector(quality = 720, preferredLanguage = "en") {
  const qual = Math.max(144, Number(quality) || 720);
  const langBase = baseAudioLang(preferredLanguage);
  if (langBase) {
    return (
      `bv*[height<=${qual}]+ba[language^=${langBase}][format_note!*=?descriptive]/` +
      `bv*[height<=${qual}]+ba/` +
      `b[height<=${qual}][language^=${langBase}][format_note!*=?descriptive]/` +
      `b[height<=${qual}]/best`
    );
  }
  return `bv*[height<=${qual}]+ba/b[height<=${qual}]/best`;
}

// Spawns a yt-dlp process that emits a muxed MKV stream on stdout
export function spawnYouTubeStream({ videoId, seek = 0, quality = 720, preferredLanguage = "en" }) {
  const id = extractYouTubeVideoId(videoId);
  if (!id) {
    throw new Error("Invalid YouTube video ID for streaming");
  }

  const binary = findYtDlpBinary();

  const args = [
    "-f",
    buildYouTubeFormatSelector(quality, preferredLanguage),
    "--extractor-args",
    "youtube:lang=en",
    "--add-headers",
    "Accept-Language:en-US,en;q=0.9",
    "--remux-video",
    "mkv",
    "-o",
    "-"
  ];

  const seekSec = Number(seek) || 0;
  if (seekSec > 0.5) {
    args.push("--download-sections", `*${seekSec.toFixed(2)}-inf`);
  }

  args.push(`https://www.youtube.com/watch?v=${id}`);

  return spawn(binary, args, {
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"]
  });
}

// Extract top creators from a user's watch history for tailoring Shorts searches.
export function extractHistorySeedCreators(historyItems, maxCreators = 4) {
  if (!Array.isArray(historyItems) || historyItems.length === 0) return [];
  const scores = new Map();
  const skip = new Set(["youtube", "youtube channel", "unknown", "untitled", ""]);

  historyItems.slice(0, 60).forEach((item, idx) => {
    const author = String(item?.author || "").trim();
    const key = author.toLowerCase();
    if (!author || skip.has(key) || author.length < 2) return;
    const recencyWeight = Math.max(1, 30 - idx * 0.5);
    const shortBonus = Number(item.duration) > 0 && Number(item.duration) <= 120 ? 12 : 0;
    const prev = scores.get(key) || { name: author, score: 0 };
    prev.score += recencyWeight + shortBonus;
    scores.set(key, prev);
  });

  return Array.from(scores.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, maxCreators)
    .map((entry) => entry.name);
}

// Fire-and-forget warm-up of yt-dlp format resolution for upcoming Shorts.
export function prefetchYouTubeStreams(videoIds, quality = 480) {
  const validIds = Array.from(
    new Set(
      (Array.isArray(videoIds) ? videoIds : [])
        .map((raw) => extractYouTubeVideoId(String(raw || "")))
        .filter(Boolean)
    )
  ).slice(0, 3);

  for (const id of validIds) {
    resolveYouTubeStreamUrls(id, quality).catch(() => {
      // Best-effort background warm-up; errors are handled on actual playback
    });
  }
  return validIds;
}

export function fetchYouTubeComments(videoId, { sort = "top", limit = 20, forceRefresh = false } = {}) {
  const id = extractYouTubeVideoId(videoId);
  if (!id) {
    return Promise.reject(new Error("Invalid YouTube video ID"));
  }
  return fetchYouTubeCommentsViaYtDlp(id, {
    binary: findYtDlpBinary(),
    sort,
    limit,
    forceRefresh
  });
}

const MAX_HISTORY_BODY_BYTES = 16 * 1024 * 1024; // 16 MB for Takeout JSON/HTML imports

export function createYouTubeHandler({
  authStore,
  historyStore,
  fetchHistoryViaYtDlp = fetchYouTubeWatchHistoryViaYtDlp,
  fetchComments = fetchYouTubeComments,
  searchVideos = searchYouTube,
  searchShorts = searchYouTubeShorts,
  fetchHomeFeed = fetchUserHomeFeed,
  fetchShortsFeed = fetchUserShortsFeed,
  fetchSubscriptionsFeed = fetchUserSubscriptionsFeed,
  fetchLikedVideos = fetchUserLikedVideos
} = {}) {
  return async function handleYouTubeRequest(req, res, next) {
    const url = req.url || "";
    if (!url.startsWith("/api/youtube")) {
      if (next) next();
      return false;
    }

    const [pathname, rawQuery = ""] = url.split("?");
    const params = new URLSearchParams(rawQuery);

    // YouTube Watch History routes (GET / POST / DELETE)
    if (pathname === "/api/youtube/history" || pathname.startsWith("/api/youtube/history/")) {
      if (!historyStore) {
        sendJSON(res, 503, { error: "YouTube history store is not enabled on this server" });
        return true;
      }

      const profileId = authStore?.getUserIdFromRequest(req) || "default";

      if (pathname === "/api/youtube/history" && req.method === "GET") {
        sendJSON(res, 200, historyStore.get(profileId));
        return true;
      }

      if (pathname === "/api/youtube/history" && req.method === "DELETE") {
        const videoId = params.get("id");
        if (videoId) {
          sendJSON(res, 200, historyStore.removeItem(profileId, videoId));
        } else {
          const scope = params.get("scope") || "all";
          sendJSON(res, 200, historyStore.clear(profileId, { scope }));
        }
        return true;
      }

      if (pathname === "/api/youtube/history/record" && req.method === "POST") {
        try {
          const rawBody = await readBody(req, 256 * 1024);
          const payload = JSON.parse(rawBody || "{}");
          const result = historyStore.recordWatch(profileId, payload);
          if (!result) {
            sendJSON(res, 400, { error: "Missing or invalid YouTube video ID" });
            return true;
          }
          sendJSON(res, 200, result);
        } catch (err) {
          sendJSON(res, err.status || 400, { error: err.message || "Invalid request body" });
        }
        return true;
      }

      if (pathname === "/api/youtube/history/import" && req.method === "POST") {
        try {
          const rawBody = await readBody(req, MAX_HISTORY_BODY_BYTES);
          const payload = JSON.parse(rawBody || "{}");
          let items = [];
          if (Array.isArray(payload.items)) {
            items = payload.items;
          } else if (typeof payload.content === "string") {
            items = parseTakeoutWatchHistory(payload.content, payload.filename || "");
          } else {
            sendJSON(res, 400, {
              error: "Expected { items: [...] } or { content: '...' } from Google Takeout"
            });
            return true;
          }

          if (items.length === 0) {
            sendJSON(res, 400, {
              error: "No YouTube watch history entries were found in the uploaded file."
            });
            return true;
          }

          const result = historyStore.importItems(profileId, items, {
            source: "takeout",
            respectRemoved: false
          });
          sendJSON(res, 200, result);
        } catch (err) {
          sendJSON(res, err.status || 400, {
            error: err.message || "Failed to import YouTube watch history"
          });
        }
        return true;
      }

      if (pathname === "/api/youtube/history/cookies" && req.method === "POST") {
        try {
          const rawBody = await readBody(req, 1024 * 1024);
          const payload = JSON.parse(rawBody || "{}");
          const result = historyStore.saveCookies(profileId, payload.cookies || "");
          sendJSON(res, 200, result);
        } catch (err) {
          sendJSON(res, err.status || 400, { error: err.message || "Invalid cookies file" });
        }
        return true;
      }

      if (pathname === "/api/youtube/history/cookies" && req.method === "DELETE") {
        sendJSON(res, 200, historyStore.clearCookies(profileId));
        return true;
      }

      if (pathname === "/api/youtube/history/sync" && req.method === "POST") {
        try {
          const rawBody = await readBody(req, 64 * 1024);
          const payload = rawBody ? JSON.parse(rawBody) : {};
          const browserOverride = payload.browser ? validateCookiesBrowser(payload.browser) : null;
          if (payload.browser && !browserOverride) {
            sendJSON(res, 400, { error: "Unsupported browser name for cookie extraction" });
            return true;
          }

          const cfg = historyStore.resolveSyncConfig(profileId, browserOverride);
          if (!cfg.liveConfigured) {
            sendJSON(res, 400, {
              code: "COOKIES_REQUIRED",
              error:
                "Live YouTube history sync requires YouTube cookies. Upload a cookies.txt file or set YOUTUBE_COOKIES_BROWSER in .env."
            });
            return true;
          }

          const { items } = await fetchHistoryViaYtDlp({
            binary: findYtDlpBinary(),
            cookiesFile: cfg.cookiesFile,
            cookiesBrowser: cfg.cookiesBrowser,
            limit: payload.limit || 60
          });

          const result = historyStore.importItems(profileId, items, {
            source: "yt-dlp",
            respectRemoved: true
          });
          sendJSON(res, 200, { syncedCount: result.importedCount, ...result });
        } catch (err) {
          sendJSON(res, err.status || 502, {
            error: err.message || "Failed to sync YouTube watch history"
          });
        }
        return true;
      }

      sendJSON(res, 405, { error: "Method not allowed" });
      return true;
    }

    if (req.method !== "GET") {
      sendJSON(res, 405, { error: "Method not allowed" });
      return true;
    }

    if (pathname === "/api/youtube/info") {
      const target = params.get("v") || params.get("id") || params.get("url") || "";
      const videoId = extractYouTubeVideoId(target);
      if (!videoId) {
        sendJSON(res, 400, { error: "Missing or invalid YouTube video ID or URL" });
        return true;
      }

      try {
        const info = await fetchYouTubeInfo(videoId);
        sendJSON(res, 200, info);
      } catch (err) {
        sendJSON(res, 502, { error: err.message || "Failed to fetch YouTube info" });
      }
      return true;
    }

    if (pathname === "/api/youtube/comments") {
      const target = params.get("v") || params.get("id") || params.get("url") || "";
      const videoId = extractYouTubeVideoId(target);
      if (!videoId) {
        sendJSON(res, 400, { error: "Missing or invalid YouTube video ID or URL" });
        return true;
      }

      const sort = normalizeCommentSort(params.get("sort"));
      const limit = clampCommentLimit(params.get("limit"), 20);
      const forceRefresh = params.get("refresh") === "1" || params.get("refresh") === "true";

      try {
        const result = await fetchComments(videoId, { sort, limit, forceRefresh });
        sendJSON(res, 200, result);
      } catch (err) {
        sendJSON(res, 502, { error: err.message || "Failed to fetch YouTube comments" });
      }
      return true;
    }

    if (pathname === "/api/youtube/search") {
      const q = params.get("q") || "";
      const limit = params.get("limit") || "20";
      const forceRefresh = params.get("refresh") === "1" || params.get("refresh") === "true";
      const shuffle = params.get("shuffle") === "1" || params.get("shuffle") === "true";
      const excludeIds = parseExcludeIdsParam(params.get("exclude"));
      const englishOnly = parseEnglishOnlyParam(params);
      if (!q.trim()) {
        sendJSON(res, 200, { query: "", items: [] });
        return true;
      }

      try {
        const result = await searchVideos(q, limit, {
          forceRefresh,
          shuffle,
          excludeIds,
          englishOnly
        });
        sendJSON(res, 200, result);
      } catch (err) {
        sendJSON(res, 502, { error: err.message || "Failed to search YouTube" });
      }
      return true;
    }

    if (pathname === "/api/youtube/tailored") {
      const limit = Math.max(8, Math.min(48, Number(params.get("limit")) || 24));
      const forceRefresh = params.get("refresh") === "1" || params.get("refresh") === "true";
      const shuffleParam = params.get("shuffle");
      const shuffle = shuffleParam === "0" || shuffleParam === "false" ? false : true;
      const excludeIds = parseExcludeIdsParam(params.get("exclude"));
      const rawClientTopics = parseClientTopicsParam(params.get("topics"));
      const englishOnly = parseEnglishOnlyParam(params);
      const clientTopics = englishOnly
        ? rawClientTopics.filter((t) => isLikelyEnglishText(t))
        : rawClientTopics;
      const excludeSet = new Set(excludeIds);

      const userId = authStore?.getUserIdFromRequest(req) || null;
      const profileId = userId || "default";
      const sources = [];
      const seen = new Set();
      const subscriptionItems = [];
      const discoveryBuckets = [];
      let seedCreators = [];
      let likedCreators = [];
      let likedTitles = [];
      let authenticated = false;

      // 1. Authenticated Google user: fetch randomized subscription uploads + liked signals
      if (authStore && userId) {
        const accessToken = await getValidAccessToken(authStore, userId);
        if (accessToken) {
          authenticated = true;
          try {
            const oauthFeed = await fetchHomeFeed(accessToken, {
              userId,
              limit: Math.max(limit, 36),
              forceRefresh,
              shuffle,
              excludeIds,
              englishOnly
            });
            if (Array.isArray(oauthFeed?.items) && oauthFeed.items.length > 0) {
              sources.push("subscriptions");
              for (const item of oauthFeed.items) {
                if (item?.id && !seen.has(item.id)) {
                  seen.add(item.id);
                  subscriptionItems.push({
                    ...item,
                    feedSource: item.feedSource || "subscription"
                  });
                }
              }
            }
            if (oauthFeed?.likedCount > 0 || (Array.isArray(oauthFeed?.likedCreators) && oauthFeed.likedCreators.length > 0)) {
              sources.push("liked");
            }
            if (Array.isArray(oauthFeed?.seedCreators)) {
              seedCreators.push(...oauthFeed.seedCreators);
            }
            if (Array.isArray(oauthFeed?.likedCreators)) {
              likedCreators = oauthFeed.likedCreators;
            }
            if (Array.isArray(oauthFeed?.likedTitles)) {
              likedTitles = oauthFeed.likedTitles;
            }
          } catch {
            // Fall through to history & search-based tailoring if YouTube API quota/token fails
          }
        }
      }

      // 2. Watch history + client topics (recent searches / saved video creators)
      const historyData = historyStore ? historyStore.get(profileId) : null;
      const historyItems = Array.isArray(historyData?.items) ? historyData.items : [];
      const historyIds = new Set(historyItems.slice(0, 40).map((it) => it.id));
      const historyForSignals = englishOnly
        ? historyItems.filter((it) => isLikelyEnglishText(it?.title) && isLikelyEnglishText(it?.author))
        : historyItems;

      const signals = extractInterestSignals(historyForSignals, {
        recentSearches: clientTopics,
        likedTitles,
        likedCreators,
        maxCreators: 12,
        maxTopics: 10
      });

      if (historyForSignals.length > 0 && (signals.creators.length > 0 || signals.topics.length > 0)) {
        sources.push("history");
      }
      if (clientTopics.length > 0) {
        sources.push("searches");
      }

      // Merge creators while keeping deduplication case-insensitive
      for (const creator of signals.creators) {
        if (!seedCreators.some((c) => c.toLowerCase() === creator.toLowerCase())) {
          seedCreators.push(creator);
        }
      }
      if (englishOnly) {
        seedCreators = seedCreators.filter((c) => isLikelyEnglishText(c));
      }
      const seedTopics = englishOnly
        ? signals.topics.filter((t) => isLikelyEnglishText(t))
        : signals.topics;

      // 3. Run tailored discovery searches blending user creators, history topics, and recent searches
      const tailoredQueries = buildTailoredVideoQueries({
        seedCreators,
        seedTopics,
        recentSearches: clientTopics,
        maxQueries: subscriptionItems.length >= 12 ? 2 : 3,
        vary: true
      });

      if (tailoredQueries.length > 0) {
        const searchResults = await Promise.allSettled(
          tailoredQueries.map((entry) =>
            searchVideos(entry.query, 14, {
              forceRefresh,
              shuffle: true,
              excludeIds,
              englishOnly
            }).then((resData) => ({ entry, items: Array.isArray(resData?.items) ? resData.items : [] }))
          )
        );

        for (const r of searchResults) {
          if (r.status !== "fulfilled" || !Array.isArray(r.value?.items)) continue;
          const { entry, items } = r.value;
          const feedSource =
            entry.kind === "creator"
              ? "tailored-creator"
              : entry.kind === "search"
                ? "tailored-search"
                : "tailored-topic";

          // Prefer regular non-Short videos when available for the main YouTube home page
          const regular = items.filter((it) => {
            const dur = Number(it.duration) || 0;
            const t = String(it.title || "").toLowerCase();
            return !(dur > 0 && dur <= 60) && !t.includes("#short");
          });
          const picked = regular.length >= 4 ? regular : items;
          discoveryBuckets.push(
            picked.map((it) => ({
              ...it,
              feedSource
            }))
          );
        }
      }

      // 4. Interleave randomized subscription uploads & tailored discovery results for balanced variety
      const combined = [];
      const combinedSeen = new Set();
      const pushCombined = (item) => {
        if (!item?.id || combinedSeen.has(item.id)) return;
        combinedSeen.add(item.id);
        combined.push(item);
      };

      const orderedSubs = shuffle ? shuffleShortsList(subscriptionItems) : subscriptionItems;
      const allBuckets = [];
      if (orderedSubs.length > 0) allBuckets.push(orderedSubs);
      for (const bucket of discoveryBuckets) {
        if (bucket.length > 0) allBuckets.push(bucket);
      }

      const maxLen = allBuckets.reduce((m, b) => Math.max(m, b.length), 0);
      const targetPool = Math.max(limit * 2, limit + excludeIds.length);
      for (let i = 0; i < maxLen && combined.length < targetPool; i++) {
        for (const bucket of allBuckets) {
          if (bucket[i] && combined.length < targetPool) {
            pushCombined(bucket[i]);
          }
        }
      }

      // Deprioritize both session-seen videos AND very recently watched videos so the home page stays fresh
      const combinedExclude = Array.from(new Set([...excludeSet, ...historyIds]));
      const languageFiltered = englishOnly ? filterEnglishVideos(combined) : combined;
      const finalItems = reorderVideosForFreshness(languageFiltered, {
        excludeIds: combinedExclude,
        shuffle,
        limit
      });

      const rotatedCreators = shuffle ? shuffleShortsList(seedCreators) : seedCreators;
      const rotatedTopics = shuffle ? shuffleShortsList(seedTopics) : seedTopics;

      sendJSON(res, 200, {
        items: finalItems,
        tailored: finalItems.length > 0,
        authenticated,
        englishOnly,
        sources: Array.from(new Set(sources)),
        seedCreators: rotatedCreators.slice(0, 8),
        seedTopics: rotatedTopics.slice(0, 8)
      });
      return true;
    }

    if (pathname === "/api/youtube/shorts") {
      const q = params.get("q") || "";
      const limit = params.get("limit") || "20";
      const forceRefresh = params.get("refresh") === "1" || params.get("refresh") === "true";
      const shuffle = params.get("shuffle") === "1" || params.get("shuffle") === "true";
      const excludeIds = parseExcludeIdsParam(params.get("exclude"));
      const englishOnly = parseEnglishOnlyParam(params);
      if (!q.trim()) {
        sendJSON(res, 200, { query: "", items: [] });
        return true;
      }

      try {
        const result = await searchShorts(q, limit, {
          forceRefresh,
          shuffle,
          excludeIds,
          englishOnly
        });
        sendJSON(res, 200, result);
      } catch (err) {
        sendJSON(res, 502, { error: err.message || "Failed to search YouTube Shorts" });
      }
      return true;
    }

    // Authenticated personalized feeds
    if (pathname === "/api/youtube/feed") {
      if (!authStore) {
        sendJSON(res, 401, { error: "Auth is not enabled on this server", code: "AUTH_DISABLED" });
        return true;
      }

      const userId = authStore.getUserIdFromRequest(req);
      if (!userId) {
        sendJSON(res, 401, {
          error: "Sign in with Google to view your subscriptions feed",
          code: "AUTH_REQUIRED"
        });
        return true;
      }

      const accessToken = await getValidAccessToken(authStore, userId);
      if (!accessToken) {
        sendJSON(res, 401, {
          error: "Session expired or missing access token. Please sign in again.",
          code: "TOKEN_EXPIRED"
        });
        return true;
      }

      const forceRefresh = params.get("refresh") === "1" || params.get("refresh") === "true";
      const shuffle = params.get("shuffle") === "1" || params.get("shuffle") === "true";
      const excludeIds = parseExcludeIdsParam(params.get("exclude"));
      const englishOnly = parseEnglishOnlyParam(params);

      try {
        const feed = await fetchSubscriptionsFeed(accessToken, {
          userId,
          forceRefresh,
          shuffle,
          excludeIds,
          englishOnly
        });
        sendJSON(res, 200, feed);
      } catch (err) {
        sendJSON(res, 502, { error: err.message || "Failed to fetch YouTube feed" });
      }
      return true;
    }

    if (pathname === "/api/youtube/liked") {
      if (!authStore) {
        sendJSON(res, 401, { error: "Auth is not enabled on this server", code: "AUTH_DISABLED" });
        return true;
      }

      const userId = authStore.getUserIdFromRequest(req);
      if (!userId) {
        sendJSON(res, 401, {
          error: "Sign in with Google to view your liked videos",
          code: "AUTH_REQUIRED"
        });
        return true;
      }

      const accessToken = await getValidAccessToken(authStore, userId);
      if (!accessToken) {
        sendJSON(res, 401, {
          error: "Session expired. Please sign in again.",
          code: "TOKEN_EXPIRED"
        });
        return true;
      }

      const forceRefresh = params.get("refresh") === "1" || params.get("refresh") === "true";
      const shuffle = params.get("shuffle") === "1" || params.get("shuffle") === "true";
      const excludeIds = parseExcludeIdsParam(params.get("exclude"));
      const englishOnly = parseEnglishOnlyParam(params);

      try {
        const liked = await fetchLikedVideos(accessToken, {
          userId,
          forceRefresh,
          shuffle,
          excludeIds,
          englishOnly
        });
        sendJSON(res, 200, liked);
      } catch (err) {
        sendJSON(res, 502, { error: err.message || "Failed to fetch liked videos" });
      }
      return true;
    }

    if (pathname === "/api/youtube/playlist") {
      const target = params.get("list") || params.get("id") || params.get("url") || "";
      const limit = Math.max(1, Math.min(100, Number(params.get("limit")) || 50));
      const source = params.get("source") || "auto";
      const playlistId = extractYouTubePlaylistId(target);
      if (!playlistId) {
        sendJSON(res, 400, { error: "Missing or invalid YouTube playlist ID or URL" });
        return true;
      }

      const tryApiFetch = async () => {
        if (!authStore) return null;
        const userId = authStore.getUserIdFromRequest(req);
        if (!userId) return null;
        const accessToken = await getValidAccessToken(authStore, userId);
        if (!accessToken) return null;
        return fetchUserPlaylistItems(accessToken, playlistId, { limit });
      };

      try {
        if (source === "api") {
          const apiPlaylist = await tryApiFetch();
          if (apiPlaylist) {
            sendJSON(res, 200, apiPlaylist);
            return true;
          }
        }

        try {
          const playlist = await fetchYouTubePlaylist(playlistId, limit);
          sendJSON(res, 200, playlist);
          return true;
        } catch (ytDlpErr) {
          // Fallback to YouTube Data API for private/unlisted user playlists when signed in
          const apiPlaylist = await tryApiFetch().catch(() => null);
          if (apiPlaylist) {
            sendJSON(res, 200, apiPlaylist);
            return true;
          }
          throw ytDlpErr;
        }
      } catch (err) {
        sendJSON(res, 502, { error: err.message || "Failed to fetch YouTube playlist" });
      }
      return true;
    }

    if (pathname === "/api/youtube/playlists") {
      if (!authStore) {
        sendJSON(res, 401, { error: "Auth is not enabled on this server", code: "AUTH_DISABLED" });
        return true;
      }

      const userId = authStore.getUserIdFromRequest(req);
      if (!userId) {
        sendJSON(res, 401, {
          error: "Sign in with Google to view your YouTube playlists",
          code: "AUTH_REQUIRED"
        });
        return true;
      }

      const accessToken = await getValidAccessToken(authStore, userId);
      if (!accessToken) {
        sendJSON(res, 401, {
          error: "Session expired. Please sign in again.",
          code: "TOKEN_EXPIRED"
        });
        return true;
      }

      try {
        const playlists = await fetchUserPlaylists(accessToken, { userId });
        sendJSON(res, 200, playlists);
      } catch (err) {
        sendJSON(res, 502, { error: err.message || "Failed to fetch YouTube playlists" });
      }
      return true;
    }

    if (pathname === "/api/youtube/prefetch") {
      const rawIds = params.get("ids") || params.get("v") || "";
      const quality = Math.max(360, Math.min(1080, Number(params.get("quality")) || 480));
      const ids = rawIds
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const queued = prefetchYouTubeStreams(ids, quality);
      sendJSON(res, 202, { queued });
      return true;
    }

    if (pathname === "/api/youtube/shorts/tailored") {
      const limit = Math.max(6, Math.min(40, Number(params.get("limit")) || 24));
      const forceRefresh = params.get("refresh") === "1" || params.get("refresh") === "true";
      const excludeIds = parseExcludeIdsParam(params.get("exclude"));
      const englishOnly = parseEnglishOnlyParam(params);
      const excludeSet = new Set(excludeIds);
      const userId = authStore?.getUserIdFromRequest(req) || null;
      const profileId = userId || "default";
      const sources = [];
      const seen = new Set();
      const combined = [];
      let seedCreators = [];
      let authenticated = false;

      const pushUnique = (item, feedSource) => {
        if (!item?.id || seen.has(item.id)) return;
        seen.add(item.id);
        combined.push({
          ...item,
          isShort: true,
          feedSource: item.feedSource || feedSource
        });
      };

      // 1. Authenticated Google user: fetch UUSH Shorts playlists + short uploads + liked Shorts
      if (authStore && userId) {
        const accessToken = await getValidAccessToken(authStore, userId);
        if (accessToken) {
          authenticated = true;
          try {
            const oauthFeed = await fetchShortsFeed(accessToken, {
              userId,
              limit: Math.max(limit, 36),
              forceRefresh,
              shuffle: forceRefresh || excludeIds.length > 0,
              excludeIds,
              englishOnly
            });
            if (Array.isArray(oauthFeed?.items) && oauthFeed.items.length > 0) {
              sources.push("subscriptions");
              for (const item of oauthFeed.items) {
                pushUnique(item, "subscription-short");
              }
            }
            if (Array.isArray(oauthFeed?.seedCreators)) {
              seedCreators.push(...oauthFeed.seedCreators);
            }
          } catch {
            // Fall through to history-based tailoring if YouTube API quota/token fails
          }
        }
      }

      // 2. YouTube watch history (live-synced / Takeout / TylerTube watches)
      const historyData = historyStore ? historyStore.get(profileId) : null;
      const historyItems = Array.isArray(historyData?.items) ? historyData.items : [];
      const historyForSignals = englishOnly
        ? historyItems.filter((it) => isLikelyEnglishText(it?.title) && isLikelyEnglishText(it?.author))
        : historyItems;
      const historyCreators = extractHistorySeedCreators(historyForSignals, 8);
      if (historyCreators.length > 0) {
        sources.push("history");
        for (const creator of historyCreators) {
          if (!seedCreators.some((c) => c.toLowerCase() === creator.toLowerCase())) {
            seedCreators.push(creator);
          }
        }
      }
      if (englishOnly) {
        seedCreators = seedCreators.filter((c) => isLikelyEnglishText(c));
      }

      // 3. Supplement with creator-tailored Shorts searches (rotating creators & modifiers on refresh)
      const unseenSoFar = combined.filter((item) => !excludeSet.has(item.id)).length;
      const needsMoreVariety =
        forceRefresh || unseenSoFar < Math.min(16, limit) || combined.length < Math.min(14, limit);

      if (needsMoreVariety && seedCreators.length > 0) {
        const creatorQueries = buildTailoredCreatorQueries(seedCreators, {
          maxQueries: forceRefresh ? 3 : 2,
          vary: forceRefresh || excludeIds.length > 0
        });
        const searchResults = await Promise.allSettled(
          creatorQueries.map((q) =>
            searchShorts(q, 14, {
              forceRefresh,
              shuffle: true,
              excludeIds,
              englishOnly
            })
          )
        );
        const buckets = searchResults
          .filter((r) => r.status === "fulfilled" && Array.isArray(r.value?.items))
          .map((r) => r.value.items);

        // Interleave results across seed creators for variety
        const maxLen = buckets.reduce((m, b) => Math.max(m, b.length), 0);
        const targetPool = limit + excludeIds.length;
        for (let i = 0; i < maxLen && combined.length < targetPool; i++) {
          for (const bucket of buckets) {
            if (bucket[i] && combined.length < targetPool) {
              pushUnique(bucket[i], "tailored-creator");
            }
          }
        }
      }

      // Also include any short videos from history if we still have room
      if (combined.length < limit && historyForSignals.length > 0) {
        for (const item of historyForSignals) {
          if (combined.length >= limit) break;
          const dur = Number(item.duration) || 0;
          const titleLower = String(item.title || "").toLowerCase();
          if ((dur > 0 && dur <= 90) || titleLower.includes("#short")) {
            pushUnique(item, "history-short");
          }
        }
      }

      const languageFiltered = englishOnly ? filterEnglishVideos(combined) : combined;
      const finalItems = reorderShortsForFreshness(languageFiltered, {
        excludeIds,
        shuffle: forceRefresh || excludeIds.length > 0,
        limit
      });

      sendJSON(res, 200, {
        items: finalItems,
        tailored: finalItems.length > 0,
        authenticated,
        englishOnly,
        sources: Array.from(new Set(sources)),
        seedCreators: seedCreators.slice(0, 6)
      });
      return true;
    }

    if (pathname === "/api/youtube/feed/shorts") {
      if (!authStore) {
        sendJSON(res, 401, { error: "Auth is not enabled on this server", code: "AUTH_DISABLED" });
        return true;
      }

      const userId = authStore.getUserIdFromRequest(req);
      if (!userId) {
        sendJSON(res, 401, {
          error: "Sign in with Google to view your personalized Shorts feed",
          code: "AUTH_REQUIRED"
        });
        return true;
      }

      const accessToken = await getValidAccessToken(authStore, userId);
      if (!accessToken) {
        sendJSON(res, 401, {
          error: "Session expired. Please sign in again.",
          code: "TOKEN_EXPIRED"
        });
        return true;
      }

      const forceRefresh = params.get("refresh") === "1" || params.get("refresh") === "true";
      const excludeIds = parseExcludeIdsParam(params.get("exclude"));
      const englishOnly = parseEnglishOnlyParam(params);
      const limit = Math.max(6, Math.min(40, Number(params.get("limit")) || 30));

      try {
        const shortsFeed = await fetchShortsFeed(accessToken, {
          userId,
          limit,
          forceRefresh,
          shuffle: forceRefresh || excludeIds.length > 0,
          excludeIds,
          englishOnly
        });
        sendJSON(res, 200, shortsFeed);
      } catch (err) {
        sendJSON(res, 502, { error: err.message || "Failed to fetch Shorts feed" });
      }
      return true;
    }

    sendJSON(res, 404, { error: "Not found" });
    return true;
  };
}
