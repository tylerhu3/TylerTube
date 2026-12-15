import React, { useEffect, useRef, useState } from "react";
import WebCodecsPlayer from "./WebCodecsPlayer";
import YouTubeComments from "./YouTubeComments";
import VideoDescription from "./VideoDescription";
import RecommendedRail from "./RecommendedRail";
import { getYouTubeVideoIdFromVideo } from "../lib/youtubeComments";
import { isYouTubeVideo, resolveShortEndedAction } from "../lib/playbackSeparation";
import {
  resolveFloatingPosition,
  computeMovedPrefs,
  computeResizedPrefs
} from "../lib/sidePlayerGeometry";
import { formatCompactNumber } from "../utils/format";

const RESIZE_HANDLES = [
  { edge: "top", className: "resize-handle-top", title: "Drag to resize" },
  { edge: "bottom", className: "resize-handle-bottom", title: "Drag to resize" },
  { edge: "left", className: "resize-handle-left", title: "Drag to resize" },
  { edge: "right", className: "resize-handle-right", title: "Drag to resize" },
  { edge: "top-left", className: "resize-handle-corner-tl", title: "Drag corner to resize" },
  { edge: "top-right", className: "resize-handle-corner-tr", title: "Drag corner to resize" },
  { edge: "bottom-left", className: "resize-handle-corner-bl", title: "Drag corner to resize" },
  { edge: "bottom-right", className: "resize-handle-corner-br", title: "Drag corner to resize" }
];

function getDownloadFilename(video) {
  if (!video?.src) return "video.mp4";
  try {
    const cleanSrc = video.src.split("?")[0];
    const lastSegment = cleanSrc.split("/").filter(Boolean).pop();
    if (lastSegment) {
      return decodeURIComponent(lastSegment);
    }
  } catch {
    // Fallback to title
  }
  return `${video.title || "video"}.mp4`;
}

function getDownloadUrl(video) {
  if (!video?.src) return "";
  return `${video.src}${video.src.includes("?") ? "&" : "?"}download=1`;
}

function formatTimestamp(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "00:00";
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export default function VideoPlayer({
  video,
  onEnded,
  onPrev,
  onNext,
  canNavigate = true,
  savedTime = 0,
  savedProgress,
  onTimeUpdate,
  onResetProgress,
  isFavorited = false,
  onToggleFavorite,
  isHidden = false,
  isSidePlayer = false,
  onToggleSidePlayer,
  sidePlayerPrefs = { width: 440, side: "right", vertical: "bottom" },
  onUpdateSidePlayerPrefs,
  viewMode = "desktop",
  onToggleTheater,
  onClose,
  shortsPosition = null,
  keepScreenAwake = true,
  onToggleKeepScreenAwake = null,
  shortsAutoScroll = false,
  onToggleShortsAutoScroll = null,
  recommendedVideos = null,
  recommendedTitle = "Recommended",
  onSelectRecommendedVideo = null,
  isRecommendedPlaylist = false,
  isPlaylistShuffled = false,
  onTogglePlaylistShuffle = null
}) {
  // Exact last position reported by the WebCodecs player ({ videoId, time }) so re-showing
  // after hiding resumes at sub-second precision.
  const positionRef = useRef({ videoId: null, time: 0 });
  const canvasPlayerRef = useRef(null);
  const sectionRef = useRef(null);
  const shortsStageRef = useRef(null);
  const savedTimeRef = useRef(savedTime);
  savedTimeRef.current = savedTime;
  const onNextRef = useRef(onNext);
  const onPrevRef = useRef(onPrev);
  onNextRef.current = onNext;
  onPrevRef.current = onPrev;
  const [resumedBannerTime, setResumedBannerTime] = useState(0);
  const [isInteracting, setIsInteracting] = useState(false);
  const [viewport, setViewport] = useState(() => ({
    width: typeof window !== "undefined" ? window.innerWidth : 1280,
    height: typeof window !== "undefined" ? window.innerHeight : 800
  }));
  const [shortSlideDir, setShortSlideDir] = useState("");
  const [shortsCommentsOpen, setShortsCommentsOpen] = useState(() => viewMode !== "mobile");
  const [shortsCommentCount, setShortsCommentCount] = useState(null);
  const dragStateRef = useRef(null);
  const cleanupMoveRef = useRef(null);
  const suppressVideoClickRef = useRef(false);
  const suppressFooterClickRef = useRef(false);
  const onUpdateSidePlayerPrefsRef = useRef(onUpdateSidePlayerPrefs);
  onUpdateSidePlayerPrefsRef.current = onUpdateSidePlayerPrefs;
  const wheelStateRef = useRef({ accum: 0, lockedUntil: 0, resetTimer: null });
  const touchSwipeRef = useRef(null);
  const slideTimerRef = useRef(null);

  const youtubeVideoId = getYouTubeVideoIdFromVideo(video);
  const isShortsMode = Boolean(video?.isShort && !isSidePlayer && !isHidden);
  const videoDuration = video?.duration || savedProgress?.duration || 0;
  const hasRecommendedRail = Boolean(
    !isSidePlayer &&
    !isHidden &&
    !isShortsMode &&
    Array.isArray(recommendedVideos) &&
    recommendedVideos.length > 0 &&
    onSelectRecommendedVideo
  );

  useEffect(() => {
    setShortsCommentCount(null);
  }, [youtubeVideoId]);

  const triggerShortNav = (direction) => {
    setShortSlideDir(direction);
    if (slideTimerRef.current) clearTimeout(slideTimerRef.current);
    slideTimerRef.current = setTimeout(() => setShortSlideDir(""), 260);
    if (direction === "next") onNextRef.current?.();
    else onPrevRef.current?.();
  };

  useEffect(() => {
    const initialSavedTime = Number(savedTimeRef.current) || 0;
    setResumedBannerTime(initialSavedTime > 0 ? initialSavedTime : 0);
  }, [video?.id]);

  // Mouse wheel / trackpad scroll-to-next-short on the Shorts stage (non-passive so page stays anchored)
  useEffect(() => {
    if (!isShortsMode) return;
    const el = shortsStageRef.current;
    if (!el) return;

    const handleWheel = (e) => {
      if (e.target?.closest?.(".yt-settings-menu, .yt-comments-panel")) return;
      e.preventDefault();
      const now = Date.now();
      const ws = wheelStateRef.current;
      if (now < ws.lockedUntil) return;

      ws.accum += e.deltaY;
      if (ws.resetTimer) clearTimeout(ws.resetTimer);
      ws.resetTimer = setTimeout(() => {
        ws.accum = 0;
      }, 180);

      if (ws.accum >= 55) {
        ws.accum = 0;
        ws.lockedUntil = now + 550;
        triggerShortNav("next");
      } else if (ws.accum <= -55) {
        ws.accum = 0;
        ws.lockedUntil = now + 550;
        triggerShortNav("prev");
      }
    };

    el.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", handleWheel);
      if (wheelStateRef.current.resetTimer) {
        clearTimeout(wheelStateRef.current.resetTimer);
        wheelStateRef.current.resetTimer = null;
      }
    };
  }, [isShortsMode]);

  // ArrowUp / ArrowDown keyboard navigation while watching Shorts
  useEffect(() => {
    if (!isShortsMode) return;
    const handleKeyDown = (e) => {
      const tag = document.activeElement?.tagName?.toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select") return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        triggerShortNav("next");
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        triggerShortNav("prev");
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isShortsMode]);

  useEffect(() => {
    return () => {
      if (slideTimerRef.current) clearTimeout(slideTimerRef.current);
    };
  }, []);

  const handleShortsTouchStart = (e) => {
    if (!isShortsMode || e.touches.length !== 1) return;
    if (e.target?.closest?.(".yt-bottom, button, input, a, .yt-settings-menu, .yt-comments-panel")) return;
    const t = e.touches[0];
    touchSwipeRef.current = { x: t.clientX, y: t.clientY, time: Date.now() };
  };

  const handleShortsTouchEnd = (e) => {
    const start = touchSwipeRef.current;
    touchSwipeRef.current = null;
    if (!start || !isShortsMode || e.changedTouches.length === 0) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    const dt = Date.now() - start.time;
    if (dt > 700) return;
    if (Math.abs(dy) >= 50 && Math.abs(dy) > Math.abs(dx) * 1.2) {
      if (dy < 0) triggerShortNav("next");
      else triggerShortNav("prev");
    }
  };

  const handlePlayerEnded = () => {
    const action = resolveShortEndedAction({
      isShort: Boolean(video?.isShort),
      autoScroll: Boolean(shortsAutoScroll),
      canNavigate: Boolean(canNavigate)
    });
    if (action === "loop") {
      canvasPlayerRef.current?.restart();
      return;
    }
    if (action === "next") {
      triggerShortNav("next");
      return;
    }
    onEnded?.();
  };

  const handleRestartFromBeginning = () => {
    canvasPlayerRef.current?.seekTo(0);
    setResumedBannerTime(0);
    if (video?.id && onResetProgress) {
      onResetProgress(video.id);
    }
  };

  const handleJumpToSavedTime = (targetTime) => {
    if (targetTime > 0) {
      canvasPlayerRef.current?.seekTo(targetTime);
    }
  };

  const handleSeekTo = (seconds) => {
    if (Number.isFinite(seconds) && seconds >= 0) {
      canvasPlayerRef.current?.seekTo(seconds);
    }
  };

  const handleRewind = () => {
    canvasPlayerRef.current?.skipBy(-10);
  };

  const handleForward = () => {
    canvasPlayerRef.current?.skipBy(10);
  };

  const isMobileView = viewMode === "mobile";
  const isMobileViewRef = useRef(isMobileView);
  isMobileViewRef.current = isMobileView;

  useEffect(() => {
    if (!isSidePlayer) {
      cleanupMoveRef.current?.();
      cleanupMoveRef.current = null;
      dragStateRef.current = null;
      setIsInteracting(false);
      return;
    }
    const handleWindowResize = () => {
      setViewport({ width: window.innerWidth, height: window.innerHeight });
    };
    handleWindowResize();
    window.addEventListener("resize", handleWindowResize);
    return () => {
      window.removeEventListener("resize", handleWindowResize);
      cleanupMoveRef.current?.();
      cleanupMoveRef.current = null;
    };
  }, [isSidePlayer]);

  const { width, side, vertical, offsetX, offsetY } = resolveFloatingPosition({
    prefs: sidePlayerPrefs,
    viewportWidth: viewport.width,
    viewportHeight: viewport.height,
    isMobileView
  });

  // Pointer-captured 8-direction drag-to-resize handler
  const handleResizePointerDown = (edge) => (e) => {
    if (!isSidePlayer) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    const rect = sectionRef.current?.getBoundingClientRect();
    if (!rect) return;
    setIsInteracting(true);
    dragStateRef.current = {
      type: "resize",
      edge,
      startX: e.clientX,
      startY: e.clientY,
      startRect: {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height
      },
      side,
      vertical,
      offsetX,
      offsetY
    };
  };

  const handleResizePointerMove = (e) => {
    const state = dragStateRef.current;
    if (!state || state.type !== "resize") return;

    const next = computeResizedPrefs({
      edge: state.edge,
      startRect: state.startRect,
      dx: e.clientX - state.startX,
      dy: e.clientY - state.startY,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      isMobileView: isMobileViewRef.current,
      currentSide: state.side,
      currentVertical: state.vertical,
      currentOffsetX: state.offsetX,
      currentOffsetY: state.offsetY
    });

    onUpdateSidePlayerPrefsRef.current?.(next);
  };

  const handlePointerEnd = (e) => {
    if (dragStateRef.current) {
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore if not captured
      }
      dragStateRef.current = null;
      setIsInteracting(false);
    }
  };

  // Drag anywhere on the miniplayer (video or footer) to reposition it freely.
  // Uses a 5px threshold so regular clicks still play/pause or expand without interference.
  const handleMovePointerDown = (e) => {
    if (!isSidePlayer) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (e.target.closest("button, a, input, .yt-progress-wrap, .resize-handle")) return;

    const rect = sectionRef.current?.getBoundingClientRect();
    if (!rect) return;

    cleanupMoveRef.current?.();

    const startX = e.clientX;
    const startY = e.clientY;
    const startRect = {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height
    };
    const activePointerId = e.pointerId;
    let hasMoved = false;

    const onWindowMove = (moveEvent) => {
      if (moveEvent.pointerId !== activePointerId) return;
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      if (!hasMoved) {
        if (Math.hypot(dx, dy) < 5) return;
        hasMoved = true;
        setIsInteracting(true);
      }
      const next = computeMovedPrefs({
        startRect,
        dx,
        dy,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        isMobileView: isMobileViewRef.current
      });
      onUpdateSidePlayerPrefsRef.current?.(next);
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onWindowMove);
      window.removeEventListener("pointerup", onWindowUp);
      window.removeEventListener("pointercancel", onWindowUp);
      if (cleanupMoveRef.current === cleanup) cleanupMoveRef.current = null;
    };

    const onWindowUp = (upEvent) => {
      if (upEvent.pointerId !== activePointerId) return;
      cleanup();
      if (hasMoved) {
        setIsInteracting(false);
        suppressVideoClickRef.current = true;
        suppressFooterClickRef.current = true;
        setTimeout(() => {
          suppressVideoClickRef.current = false;
          suppressFooterClickRef.current = false;
        }, 60);
      }
    };

    cleanupMoveRef.current = cleanup;
    window.addEventListener("pointermove", onWindowMove);
    window.addEventListener("pointerup", onWindowUp);
    window.addEventListener("pointercancel", onWindowUp);
  };

  const handleMiniFooterClick = () => {
    if (suppressFooterClickRef.current) {
      suppressFooterClickRef.current = false;
      return;
    }
    onToggleSidePlayer?.();
  };

  // Canvas player reports go through here so positionRef stays exact.
  const handleCanvasTimeUpdate = (videoId, time, duration, options) => {
    positionRef.current = { videoId, time };
    onTimeUpdate?.(videoId, time, duration, options);
  };

  // Where the canvas player should start (null → falls back to its own savedTime prop).
  const getCanvasStartTime = () => {
    if (!video) return null;
    const pos = positionRef.current;
    return pos.videoId === video.id && pos.time > 0 ? pos.time : null;
  };

  const floatingStyle = isSidePlayer
    ? {
      width: `${width}px`,
      [side]: `${offsetX}px`,
      [vertical]: `${offsetY}px`
    }
    : isHidden
      ? { display: "none" }
      : undefined;

  const miniSubtitle = video?.author || video?.section || video?.course || "";

  return (
    <section
      ref={sectionRef}
      className={`player-section ${isSidePlayer ? "floating-player" : ""} ${
        isSidePlayer ? `dock-${side} dock-${vertical}` : ""
      } ${isInteracting ? "is-interacting" : ""} ${isHidden ? "player-hidden" : ""} ${
        isShortsMode ? "shorts-player-mode" : ""
      } ${hasRecommendedRail ? "has-recommended-rail" : ""}`}
      style={floatingStyle}
    >
      {isSidePlayer &&
        RESIZE_HANDLES.map(({ edge, className, title }) => (
          <div
            key={edge}
            className={`resize-handle ${className}`}
            onPointerDown={handleResizePointerDown(edge)}
            onPointerMove={handleResizePointerMove}
            onPointerUp={handlePointerEnd}
            onPointerCancel={handlePointerEnd}
            title={title}
          />
        ))}

      <div
        className={
          hasRecommendedRail
            ? "watch-stage-layout"
            : isSidePlayer
              ? "miniplayer-surface"
              : undefined
        }
        onPointerDown={isSidePlayer ? handleMovePointerDown : undefined}
      >
        <div className={hasRecommendedRail ? "watch-stage-primary" : undefined}>
          <div
            ref={shortsStageRef}
            className={isShortsMode ? "shorts-stage-layout" : undefined}
            onTouchStart={isShortsMode ? handleShortsTouchStart : undefined}
            onTouchEnd={isShortsMode ? handleShortsTouchEnd : undefined}
          >
            <div
              className={`video-wrapper drive-mode-wrapper ${
                isShortsMode ? "shorts-video-wrapper" : ""
              } ${shortSlideDir ? `shorts-slide-${shortSlideDir}` : ""}`}
            >
              <WebCodecsPlayer
                ref={canvasPlayerRef}
                video={video}
                savedTime={savedTime}
                getStartTime={getCanvasStartTime}
                onTimeUpdate={handleCanvasTimeUpdate}
                onEnded={handlePlayerEnded}
                isHidden={isHidden}
                isMiniPlayer={isSidePlayer}
                onToggleTheater={onToggleTheater}
                onExpandMiniPlayer={onToggleSidePlayer}
                onCloseMiniPlayer={onClose}
                onPrev={onPrev}
                onNext={onNext}
                canNavigate={canNavigate}
                suppressClickRef={suppressVideoClickRef}
                keepScreenAwake={keepScreenAwake}
                onToggleKeepScreenAwake={onToggleKeepScreenAwake}
                shortsAutoScroll={shortsAutoScroll}
                onToggleShortsAutoScroll={onToggleShortsAutoScroll}
              />
            </div>

            {isShortsMode && (
              <div className="shorts-side-rail" aria-label="Shorts navigation">
                <button
                  type="button"
                  className="shorts-rail-btn"
                  onClick={() => triggerShortNav("prev")}
                  disabled={!canNavigate}
                  title={canNavigate ? "Previous Short (Scroll Up / ↑)" : "No previous Short in queue"}
                  aria-label="Previous Short"
                >
                  ⬆
                </button>
                {shortsPosition && shortsPosition.total > 0 && (
                  <span className="shorts-rail-counter" title={shortsPosition.feedTitle || "Shorts Queue"}>
                    {shortsPosition.index + 1} / {shortsPosition.total}
                  </span>
                )}
                <button
                  type="button"
                  className="shorts-rail-btn primary"
                  onClick={() => triggerShortNav("next")}
                  disabled={!canNavigate}
                  title={canNavigate ? "Next Short (Scroll Down / ↓)" : "No next Short in queue"}
                  aria-label="Next Short"
                >
                  ⬇
                </button>

                <div className="shorts-rail-divider" />

                {video?.id && onToggleFavorite && (
                  <button
                    type="button"
                    className={`shorts-rail-btn ${isFavorited ? "favorited" : ""}`}
                    onClick={() => onToggleFavorite(video.id)}
                    title={isFavorited ? "Remove from Favorites" : "Add to Favorites"}
                    aria-label="Toggle favorite"
                  >
                    {isFavorited ? "♥" : "♡"}
                  </button>
                )}

                {youtubeVideoId && (
                  <>
                    <button
                      type="button"
                      className={`shorts-rail-btn shorts-rail-comments-btn ${shortsCommentsOpen ? "active" : ""}`}
                      onClick={() => setShortsCommentsOpen((prev) => !prev)}
                      title={shortsCommentsOpen ? "Hide Comments" : "Show Comments"}
                      aria-label={shortsCommentsOpen ? "Hide Comments" : "Show Comments"}
                      aria-pressed={shortsCommentsOpen}
                    >
                      <svg
                        width="19"
                        height="19"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                      </svg>
                    </button>
                    {shortsCommentCount !== null && (
                      <span
                        className="shorts-rail-counter"
                        title={`${shortsCommentCount.toLocaleString()} comments`}
                      >
                        {shortsCommentCount >= 1000
                          ? formatCompactNumber(shortsCommentCount)
                          : shortsCommentCount}
                      </span>
                    )}
                  </>
                )}

                <button
                  type="button"
                  className={`shorts-rail-btn ${shortsAutoScroll ? "active" : ""}`}
                  onClick={() => onToggleShortsAutoScroll?.()}
                  title={
                    shortsAutoScroll
                      ? "Auto-Scroll is ON (automatically scrolls to next Short when video ends)"
                      : "Auto-Scroll is OFF (loops current Short until you scroll)"
                  }
                  aria-label={
                    shortsAutoScroll ? "Disable Shorts auto-scroll" : "Enable Shorts auto-scroll"
                  }
                  aria-pressed={shortsAutoScroll}
                >
                  {shortsAutoScroll ? "⏭" : "🔁"}
                </button>
                <span className="shorts-rail-label">
                  {shortsAutoScroll ? "Auto" : "Loop"}
                </span>

                {onClose && (
                  <button
                    type="button"
                    className="shorts-rail-btn"
                    onClick={onClose}
                    title="Close Shorts Player"
                    aria-label="Close Shorts Player"
                  >
                    ✕
                  </button>
                )}

                <span className="shorts-rail-hint">Scroll / Swipe / ↑↓</span>
              </div>
            )}

            {isShortsMode && youtubeVideoId && shortsCommentsOpen && (
              <YouTubeComments
                videoId={youtubeVideoId}
                videoDuration={videoDuration}
                variant="shorts"
                isShorts
                onSeekTo={handleSeekTo}
                onClose={() => setShortsCommentsOpen(false)}
                onCountChange={setShortsCommentCount}
              />
            )}
          </div>

          {isSidePlayer ? (
            <div
              className="miniplayer-footer"
              onClick={handleMiniFooterClick}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onToggleSidePlayer?.();
                }
              }}
              role="button"
              tabIndex={0}
              title="Click to return to normal player · Drag to move"
              aria-label={`Return to normal player: ${video?.title || "video"}`}
            >
              <div className="miniplayer-title" title={video?.title}>
                {video?.title}
              </div>
              {miniSubtitle && (
                <div className="miniplayer-subtitle" title={miniSubtitle}>
                  {miniSubtitle}
                </div>
              )}
            </div>
          ) : (
            <div className="player-bar">
              <div className="video-meta">
                <h2 title={video?.title}>{video?.title}</h2>
                {(savedTime > 0 || resumedBannerTime > 0) && (
                  <div className="video-meta-subrow">
                    <div className="watch-resume-badge">
                      <span className="watch-resume-text">
                        {savedProgress?.completed
                          ? "✓ Watched"
                          : `Last watched: ${formatTimestamp(savedTime || resumedBannerTime)}${
                            savedProgress?.duration > 0
                              ? ` / ${formatTimestamp(savedProgress.duration)}`
                              : ""
                          }`}
                      </span>
                      {savedProgress?.completed && resumedBannerTime > 0 && (
                        <button
                          type="button"
                          className="watch-resume-action"
                          onClick={() => handleJumpToSavedTime(resumedBannerTime)}
                          title="Jump to last position"
                        >
                          Jump to {formatTimestamp(resumedBannerTime)}
                        </button>
                      )}
                      <button
                        type="button"
                        className="watch-resume-action"
                        onClick={handleRestartFromBeginning}
                        title="Reset watch progress and start from 00:00"
                      >
                        ↺ Start Over
                      </button>
                    </div>
                  </div>
                )}
              </div>
              <div className="custom-controls">
                <button
                  type="button"
                  className="ctrl-btn"
                  onClick={onPrev}
                  disabled={!canNavigate}
                  title={canNavigate ? "Previous Video" : "No previous video in queue"}
                >
                  ⏮ Prev
                </button>
                <button
                  type="button"
                  className="ctrl-btn"
                  onClick={handleRewind}
                  title="Rewind 10s"
                >
                  ↺ -10s
                </button>
                <button
                  type="button"
                  className="ctrl-btn"
                  onClick={handleForward}
                  title="Forward 10s"
                >
                  +10s ↻
                </button>
                <button
                  type="button"
                  className="ctrl-btn"
                  onClick={onNext}
                  disabled={!canNavigate}
                  title={canNavigate ? "Next Video" : "No next video in queue"}
                >
                  Next ⏭
                </button>
                {video?.id && onToggleFavorite && (
                  <button
                    type="button"
                    className={`ctrl-btn fav-ctrl-btn ${isFavorited ? "active" : ""}`}
                    onClick={() => onToggleFavorite(video.id)}
                    title={isFavorited ? "Remove from Favorites" : "Add to Favorites"}
                  >
                    {isFavorited ? "♥ Favorited" : "♡ Favorite"}
                  </button>
                )}
                {video?.src && !isYouTubeVideo(video) && (
                  <a
                    href={getDownloadUrl(video)}
                    download={getDownloadFilename(video)}
                    className="ctrl-btn download-btn"
                    title={`Download ${video?.title || "video"}`}
                  >
                    ⬇ Download
                  </a>
                )}
                <button
                  type="button"
                  className="ctrl-btn side-toggle-ctrl"
                  onClick={onToggleSidePlayer}
                  title="Miniplayer (S)"
                >
                  ⧉ Miniplayer
                </button>
                {onClose && (
                  <button
                    type="button"
                    className="ctrl-btn"
                    onClick={onClose}
                    title="Close player"
                  >
                    ✕ Close
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        {!isSidePlayer && !isHidden && (
          <div className={hasRecommendedRail ? "watch-stage-details" : "player-details-block"}>
            <VideoDescription
              video={video}
              youtubeVideoId={youtubeVideoId}
              videoDuration={videoDuration}
              onSeekTo={handleSeekTo}
              compact={isShortsMode}
            />

            {youtubeVideoId && !isShortsMode && (
              <YouTubeComments
                videoId={youtubeVideoId}
                videoDuration={videoDuration}
                variant="video"
                onSeekTo={handleSeekTo}
              />
            )}
          </div>
        )}

        {hasRecommendedRail && (
          <RecommendedRail
            title={recommendedTitle}
            videos={recommendedVideos}
            currentVideoId={video?.id || ""}
            onSelectVideo={onSelectRecommendedVideo}
            isPlaylist={isRecommendedPlaylist}
            isShuffled={isPlaylistShuffled}
            onToggleShuffle={onTogglePlaylistShuffle}
          />
        )}
      </div>
    </section>
  );
}
