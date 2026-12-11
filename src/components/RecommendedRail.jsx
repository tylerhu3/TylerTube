import React, { useEffect, useRef } from "react";
import { formatDuration, formatViewCount } from "../utils/format";

export default function RecommendedRail({
  title = "Recommended",
  videos = [],
  currentVideoId = "",
  onSelectVideo,
  isPlaylist = false,
  isShuffled = false,
  onToggleShuffle
}) {
  const listRef = useRef(null);
  const activeItemRef = useRef(null);

  const currentRawId = String(currentVideoId || "").replace(/^yt_/, "");

  // Scroll the active card gently within the rail itself without jumping the outer page.
  useEffect(() => {
    const listEl = listRef.current;
    const itemEl = activeItemRef.current;
    if (!listEl || !itemEl) return;

    const itemTop = itemEl.offsetTop;
    const itemBottom = itemTop + itemEl.offsetHeight;
    const viewTop = listEl.scrollTop;
    const viewBottom = viewTop + listEl.clientHeight;

    if (itemTop < viewTop) {
      listEl.scrollTo({ top: Math.max(0, itemTop - 8), behavior: "smooth" });
    } else if (itemBottom > viewBottom) {
      listEl.scrollTo({
        top: Math.max(0, itemBottom - listEl.clientHeight + 8),
        behavior: "smooth"
      });
    }
  }, [currentRawId]);

  if (!Array.isArray(videos) || videos.length === 0) return null;

  return (
    <aside className="recommended-rail" aria-label={title || "Recommended videos"}>
      <div className="recommended-rail-inner">
        <div className="recommended-rail-header">
          <div className="recommended-rail-title-group">
            <h3 className="recommended-rail-title" title={title}>
              {title || "Recommended"}
            </h3>
            <span className="recommended-rail-count">{videos.length}</span>
          </div>
          {isPlaylist && onToggleShuffle && (
            <button
              type="button"
              className={`recommended-rail-shuffle-btn ${isShuffled ? "active" : ""}`}
              onClick={onToggleShuffle}
              title={isShuffled ? "Disable shuffle" : "Shuffle queue"}
              aria-pressed={isShuffled}
            >
              🔀
            </button>
          )}
        </div>

        <div className="recommended-rail-list" ref={listRef}>
          {videos.map((item, idx) => {
            const rawId = String(item.ytId || item.id || "").replace(/^yt_/, "");
            if (!rawId) return null;
            const isPlaying = rawId === currentRawId;
            const thumb =
              item.thumbnail ||
              item.poster ||
              `https://i.ytimg.com/vi/${rawId}/hqdefault.jpg`;
            const author = item.author || item.section || "YouTube";
            const viewsLabel = formatViewCount(item.viewCount);
            const durationLabel = formatDuration(item.duration);

            return (
              <button
                key={`${rawId}_${idx}`}
                ref={isPlaying ? activeItemRef : null}
                type="button"
                className={`recommended-rail-card ${isPlaying ? "is-playing" : ""}`}
                onClick={() => onSelectVideo?.(item)}
                title={item.title}
              >
                <div className="recommended-rail-thumb">
                  <img
                    src={thumb}
                    alt={item.title || "Video thumbnail"}
                    loading="lazy"
                    decoding="async"
                  />
                  {durationLabel && (
                    <span className="recommended-rail-duration">{durationLabel}</span>
                  )}
                  {isPlaying && (
                    <span className="recommended-rail-playing-badge">▶ Playing</span>
                  )}
                </div>

                <div className="recommended-rail-info">
                  <div className="recommended-rail-card-title">{item.title}</div>
                  <div className="recommended-rail-card-author">{author}</div>
                  {viewsLabel && (
                    <div className="recommended-rail-card-views">{viewsLabel}</div>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </aside>
  );
}
