import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isYouTubeVideo,
  resolvePlayerState,
  canNavigateInCurrentDomain,
  getAdjacentDomainVideo,
  resolveShortEndedAction
} from "../src/lib/playbackSeparation.js";

const LIB_VIDEO_1 = {
  id: "course/01-intro.mp4",
  title: "01 Intro",
  src: "/videos/course/01-intro.mp4",
  course: "Course A"
};

const LIB_VIDEO_2 = {
  id: "course/02-setup.mp4",
  title: "02 Setup",
  src: "/videos/course/02-setup.mp4",
  course: "Course A"
};

const YT_VIDEO_1 = {
  id: "yt_aaaaaaaaaaa",
  ytId: "aaaaaaaaaaa",
  title: "YouTube Video 1",
  src: "yt:aaaaaaaaaaa",
  course: "YouTube",
  section: "Creator 1",
  isYouTube: true
};

const YT_PLAYLIST = {
  id: "yt_queue_forYou",
  title: "For You",
  isImplicitQueue: true,
  items: [
    { id: "aaaaaaaaaaa", title: "YouTube Video 1", author: "Creator 1", duration: 120 },
    { id: "bbbbbbbbbbb", title: "YouTube Video 2", author: "Creator 2", duration: 180 },
    { id: "ccccccccccc", title: "YouTube Video 3", author: "Creator 3", duration: 240 }
  ]
};

test("isYouTubeVideo distinguishes YouTube videos from My Library videos", () => {
  assert.equal(isYouTubeVideo(YT_VIDEO_1), true);
  assert.equal(isYouTubeVideo({ id: "yt_12345678901" }), true);
  assert.equal(isYouTubeVideo({ id: "custom", src: "yt:12345678901" }), true);
  assert.equal(isYouTubeVideo(LIB_VIDEO_1), false);
  assert.equal(isYouTubeVideo(null), false);
  assert.equal(isYouTubeVideo(undefined), false);
});

test("getAdjacentDomainVideo: YouTube video ending never falls back to My Library", () => {
  // No active YouTube playlist (e.g. direct URL or opened from History)
  assert.equal(
    getAdjacentDomainVideo({
      currentVideo: YT_VIDEO_1,
      direction: 1,
      activeYouTubePlaylist: null,
      libraryPlaylist: [LIB_VIDEO_1, LIB_VIDEO_2]
    }),
    null
  );

  // Prev with no active YouTube playlist
  assert.equal(
    getAdjacentDomainVideo({
      currentVideo: YT_VIDEO_1,
      direction: -1,
      activeYouTubePlaylist: null,
      libraryPlaylist: [LIB_VIDEO_1, LIB_VIDEO_2]
    }),
    null
  );

  // Single-item YouTube playlist should not jump to My Library
  assert.equal(
    getAdjacentDomainVideo({
      currentVideo: YT_VIDEO_1,
      direction: 1,
      activeYouTubePlaylist: { id: "single", title: "Single", items: [YT_PLAYLIST.items[0]] },
      libraryPlaylist: [LIB_VIDEO_1, LIB_VIDEO_2]
    }),
    null
  );
});

test("getAdjacentDomainVideo: YouTube video advances strictly within YouTube queue", () => {
  const next = getAdjacentDomainVideo({
    currentVideo: YT_VIDEO_1,
    direction: 1,
    activeYouTubePlaylist: YT_PLAYLIST,
    libraryPlaylist: [LIB_VIDEO_1, LIB_VIDEO_2]
  });
  assert.equal(next?.source, "youtube");
  assert.equal(next?.video?.id, "yt_bbbbbbbbbbb");
  assert.equal(next?.video?.src, "yt:bbbbbbbbbbb");
  assert.equal(next?.video?.isYouTube, true);

  const prev = getAdjacentDomainVideo({
    currentVideo: YT_VIDEO_1,
    direction: -1,
    activeYouTubePlaylist: YT_PLAYLIST,
    libraryPlaylist: [LIB_VIDEO_1, LIB_VIDEO_2]
  });
  assert.equal(prev?.source, "youtube");
  assert.equal(prev?.video?.id, "yt_ccccccccccc");

  // Stray local library entries inside a YouTube playlist are ignored
  const sanitized = getAdjacentDomainVideo({
    currentVideo: YT_VIDEO_1,
    direction: 1,
    activeYouTubePlaylist: {
      id: "mixed",
      items: [YT_PLAYLIST.items[0], LIB_VIDEO_1]
    },
    libraryPlaylist: [LIB_VIDEO_1, LIB_VIDEO_2]
  });
  assert.equal(sanitized, null);
});

test("getAdjacentDomainVideo: My Library video advances strictly within My Library", () => {
  const next = getAdjacentDomainVideo({
    currentVideo: LIB_VIDEO_1,
    direction: 1,
    activeYouTubePlaylist: YT_PLAYLIST,
    libraryPlaylist: [LIB_VIDEO_1, LIB_VIDEO_2]
  });
  assert.equal(next?.source, "library");
  assert.equal(next?.video?.id, LIB_VIDEO_2.id);

  const wrapped = getAdjacentDomainVideo({
    currentVideo: LIB_VIDEO_2,
    direction: 1,
    activeYouTubePlaylist: YT_PLAYLIST,
    libraryPlaylist: [LIB_VIDEO_1, LIB_VIDEO_2]
  });
  assert.equal(wrapped?.source, "library");
  assert.equal(wrapped?.video?.id, LIB_VIDEO_1.id);

  // Single library video does not jump into YouTube playlist
  const singleLib = getAdjacentDomainVideo({
    currentVideo: LIB_VIDEO_1,
    direction: 1,
    activeYouTubePlaylist: YT_PLAYLIST,
    libraryPlaylist: [LIB_VIDEO_1]
  });
  assert.equal(singleLib, null);

  // Empty library does not throw
  assert.equal(
    getAdjacentDomainVideo({
      currentVideo: LIB_VIDEO_1,
      direction: 1,
      activeYouTubePlaylist: YT_PLAYLIST,
      libraryPlaylist: []
    }),
    null
  );
});

test("canNavigateInCurrentDomain checks only the active domain", () => {
  assert.equal(
    canNavigateInCurrentDomain({
      currentVideo: YT_VIDEO_1,
      activeYouTubePlaylist: null,
      libraryPlaylist: [LIB_VIDEO_1, LIB_VIDEO_2]
    }),
    false
  );
  assert.equal(
    canNavigateInCurrentDomain({
      currentVideo: YT_VIDEO_1,
      activeYouTubePlaylist: YT_PLAYLIST,
      libraryPlaylist: []
    }),
    true
  );
  assert.equal(
    canNavigateInCurrentDomain({
      currentVideo: LIB_VIDEO_1,
      activeYouTubePlaylist: YT_PLAYLIST,
      libraryPlaylist: [LIB_VIDEO_1]
    }),
    false
  );
  assert.equal(
    canNavigateInCurrentDomain({
      currentVideo: LIB_VIDEO_1,
      activeYouTubePlaylist: null,
      libraryPlaylist: [LIB_VIDEO_1, LIB_VIDEO_2]
    }),
    true
  );
});

test("resolvePlayerState keeps YouTube and My Library pages strictly separated", () => {
  // YouTube page with no YouTube video selected hides player and never shows Library video
  assert.deepEqual(
    resolvePlayerState({
      currentPage: "youtube",
      isSidePlayer: false,
      activePlaybackSource: "youtube",
      libraryVideo: LIB_VIDEO_1,
      activeYouTubeVideo: null
    }),
    { source: "youtube", video: null, isHidden: true }
  );

  // Library page in inline mode always shows Library video, never YouTube video
  assert.deepEqual(
    resolvePlayerState({
      currentPage: "home",
      isSidePlayer: false,
      activePlaybackSource: "youtube",
      libraryVideo: LIB_VIDEO_1,
      activeYouTubeVideo: YT_VIDEO_1
    }),
    { source: "library", video: LIB_VIDEO_1, isHidden: false }
  );

  // YouTube page in inline mode shows YouTube video when active
  assert.deepEqual(
    resolvePlayerState({
      currentPage: "youtube",
      isSidePlayer: false,
      activePlaybackSource: "library",
      libraryVideo: LIB_VIDEO_1,
      activeYouTubeVideo: YT_VIDEO_1
    }),
    { source: "youtube", video: YT_VIDEO_1, isHidden: false }
  );

  // Closing YouTube in side-player mode does not fall back to My Library
  assert.deepEqual(
    resolvePlayerState({
      currentPage: "youtube",
      isSidePlayer: true,
      activePlaybackSource: "youtube",
      libraryVideo: LIB_VIDEO_1,
      activeYouTubeVideo: null
    }),
    { source: "youtube", video: null, isHidden: true }
  );

  // Floating side player stays pinned to activePlaybackSource across pages
  assert.deepEqual(
    resolvePlayerState({
      currentPage: "home",
      isSidePlayer: true,
      activePlaybackSource: "youtube",
      libraryVideo: LIB_VIDEO_1,
      activeYouTubeVideo: YT_VIDEO_1
    }),
    { source: "youtube", video: YT_VIDEO_1, isHidden: false }
  );

  assert.deepEqual(
    resolvePlayerState({
      currentPage: "youtube",
      isSidePlayer: true,
      activePlaybackSource: "library",
      libraryVideo: LIB_VIDEO_1,
      activeYouTubeVideo: YT_VIDEO_1
    }),
    { source: "library", video: LIB_VIDEO_1, isHidden: false }
  );
});

test("resolveShortEndedAction handles Shorts auto-scroll vs loop and non-Shorts", () => {
  // Non-Shorts always delegate to normal onEnded
  assert.equal(
    resolveShortEndedAction({ isShort: false, autoScroll: false, canNavigate: true }),
    "ended"
  );
  assert.equal(
    resolveShortEndedAction({ isShort: false, autoScroll: true, canNavigate: true }),
    "ended"
  );

  // Shorts with auto-scroll OFF loop the current Short
  assert.equal(
    resolveShortEndedAction({ isShort: true, autoScroll: false, canNavigate: true }),
    "loop"
  );
  assert.equal(
    resolveShortEndedAction({ isShort: true, autoScroll: false, canNavigate: false }),
    "loop"
  );

  // Shorts with auto-scroll ON advance to the next Short when a queue is navigable
  assert.equal(
    resolveShortEndedAction({ isShort: true, autoScroll: true, canNavigate: true }),
    "next"
  );

  // Shorts with auto-scroll ON and no navigable queue end cleanly instead of looping
  assert.equal(
    resolveShortEndedAction({ isShort: true, autoScroll: true, canNavigate: false }),
    "ended"
  );
});
