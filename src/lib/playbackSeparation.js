// Pure helpers that keep YouTube / Shorts playback strictly separated from My Library playback.
import { getAdjacentPlaylistVideo, normalizePlaylistVideo } from "./youtubePlaylists.js";

export function isYouTubeVideo(video) {
  if (!video) return false;
  if (video.isYouTube) return true;
  const id = String(video.id || "");
  const src = String(video.src || "");
  return id.startsWith("yt_") || src.startsWith("yt:");
}

export function isYouTubePage(page) {
  return page === "youtube" || page === "shorts";
}

/**
 * Resolve which video (if any), which source ("library" | "youtube"), and whether
 * the player should be hidden for the current page and floating-player state.
 *
 * Guarantees:
 * - In inline mode (!isSidePlayer), the Library page ("home") only ever plays Library videos,
 *   and YouTube/Shorts pages only ever play YouTube videos.
 * - In floating side-player mode (isSidePlayer), the player stays pinned to activePlaybackSource
 *   and never falls back to a Library video when activePlaybackSource === "youtube".
 */
export function resolvePlayerState({
  currentPage,
  isSidePlayer,
  activePlaybackSource,
  libraryVideo,
  activeYouTubeVideo
}) {
  const safeLibraryVideo = libraryVideo && !isYouTubeVideo(libraryVideo) ? libraryVideo : null;
  const safeYouTubeVideo = activeYouTubeVideo && isYouTubeVideo(activeYouTubeVideo)
    ? activeYouTubeVideo
    : null;

  if (isSidePlayer) {
    if (activePlaybackSource === "youtube") {
      return {
        source: "youtube",
        video: safeYouTubeVideo,
        isHidden: !safeYouTubeVideo
      };
    }
    return {
      source: "library",
      video: safeLibraryVideo,
      isHidden: !safeLibraryVideo
    };
  }

  if (currentPage === "home") {
    return {
      source: "library",
      video: safeLibraryVideo,
      isHidden: !safeLibraryVideo
    };
  }

  if (isYouTubePage(currentPage)) {
    return {
      source: "youtube",
      video: safeYouTubeVideo,
      isHidden: !safeYouTubeVideo
    };
  }

  const fallbackSource = activePlaybackSource === "youtube" ? "youtube" : "library";
  return {
    source: fallbackSource,
    video: fallbackSource === "youtube" ? safeYouTubeVideo : safeLibraryVideo,
    isHidden: true
  };
}

function getCleanYouTubeItems(playlist) {
  const raw = Array.isArray(playlist?.items) ? playlist.items : [];
  const items = [];
  const seen = new Set();
  for (const item of raw) {
    if (item?.src && !String(item.src).startsWith("yt:")) continue;
    const norm = normalizePlaylistVideo(item);
    if (!norm || seen.has(norm.id)) continue;
    seen.add(norm.id);
    items.push(norm);
  }
  return items;
}

function getCleanLibraryItems(libraryPlaylist) {
  if (!Array.isArray(libraryPlaylist)) return [];
  return libraryPlaylist.filter((v) => v && v.id && !isYouTubeVideo(v));
}

/**
 * Whether Prev / Next navigation is available for the currently playing video
 * strictly within its own domain (YouTube vs My Library).
 */
export function canNavigateInCurrentDomain({
  currentVideo,
  activeYouTubePlaylist,
  libraryPlaylist
}) {
  if (!currentVideo) return false;

  if (isYouTubeVideo(currentVideo)) {
    const ytItems = getCleanYouTubeItems(activeYouTubePlaylist);
    return ytItems.length > 1;
  }

  const libItems = getCleanLibraryItems(libraryPlaylist);
  if (libItems.length > 1) return true;
  if (libItems.length === 1 && libItems[0].id !== currentVideo.id) return true;
  return false;
}

/**
 * Resolve the next or previous video strictly within the current video's own domain.
 * - YouTube videos ONLY advance within activeYouTubePlaylist (never into My Library).
 * - My Library videos ONLY advance within libraryPlaylist (never into YouTube).
 * Returns { source: "youtube" | "library", video } or null if no target exists.
 */
export function getAdjacentDomainVideo({
  currentVideo,
  direction = 1,
  activeYouTubePlaylist = null,
  isYouTubePlaylistShuffled = false,
  libraryPlaylist = [],
  randomFn = Math.random
}) {
  if (!currentVideo) return null;
  const delta = direction < 0 ? -1 : 1;

  if (isYouTubeVideo(currentVideo)) {
    const ytItems = getCleanYouTubeItems(activeYouTubePlaylist);
    if (ytItems.length <= 1) return null;
    const nextVideo = getAdjacentPlaylistVideo(
      { ...activeYouTubePlaylist, items: ytItems },
      currentVideo.id,
      delta,
      { shuffle: isYouTubePlaylistShuffled, randomFn }
    );
    if (!nextVideo || nextVideo.id === currentVideo.id) return null;
    return { source: "youtube", video: nextVideo };
  }

  const libItems = getCleanLibraryItems(libraryPlaylist);
  if (libItems.length === 0) return null;
  const idx = libItems.findIndex((v) => v.id === currentVideo.id);
  if (libItems.length === 1 && idx !== -1) return null;
  const targetIdx =
    idx === -1
      ? 0
      : (idx + delta + libItems.length) % libItems.length;
  const nextLibVideo = libItems[targetIdx];
  if (!nextLibVideo) return null;
  return { source: "library", video: nextLibVideo };
}

/**
 * Decide what should happen when playback finishes for a video.
 * - Non-Shorts: delegate to standard onEnded ("ended").
 * - Shorts with autoScroll ON and a navigable queue: advance with slide animation ("next").
 * - Shorts with autoScroll ON and no navigable queue: let playback end ("ended").
 * - Shorts with autoScroll OFF: loop the current Short from 0 ("loop").
 */
export function resolveShortEndedAction({
  isShort = false,
  autoScroll = false,
  canNavigate = false
} = {}) {
  if (!isShort) return "ended";
  if (autoScroll) return canNavigate ? "next" : "ended";
  return "loop";
}
