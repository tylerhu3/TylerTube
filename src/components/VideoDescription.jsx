import React, { useEffect, useState, useMemo } from "react";
import { formatCompactNumber, formatViewCount } from "../utils/format";
import {
  fetchYouTubeInfoApi,
  getCachedYouTubeInfo,
  formatUploadDate,
  isLongDescription,
  parseDescriptionSegments
} from "../lib/youtubeInfo";

export default function VideoDescription({
  video,
  youtubeVideoId = null,
  videoDuration = 0,
  onSeekTo,
  compact = false
}) {
  const [expanded, setExpanded] = useState(false);
  const [info, setInfo] = useState(() =>
    youtubeVideoId ? getCachedYouTubeInfo(youtubeVideoId) : null
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [refreshNonce, setRefreshNonce] = useState(0);

  useEffect(() => {
    setExpanded(false);
    setError(null);
    if (!youtubeVideoId) {
      setInfo(null);
      setLoading(false);
      return;
    }
    const cached = getCachedYouTubeInfo(youtubeVideoId);
    setInfo(cached);
  }, [video?.id, youtubeVideoId]);

  useEffect(() => {
    if (!youtubeVideoId) return undefined;

    const forceRefresh = refreshNonce > 0;
    const cached = !forceRefresh ? getCachedYouTubeInfo(youtubeVideoId) : null;
    if (cached) {
      setInfo(cached);
      setLoading(false);
      setError(null);
      return undefined;
    }

    const controller = new AbortController();
    let active = true;
    setLoading(true);
    setError(null);

    fetchYouTubeInfoApi(youtubeVideoId, {
      refresh: forceRefresh,
      signal: controller.signal
    })
      .then((data) => {
        if (!active) return;
        setInfo(data);
        setLoading(false);
      })
      .catch((err) => {
        if (!active || err.name === "AbortError") return;
        setError(err.message || "Could not load video description.");
        setLoading(false);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [youtubeVideoId, refreshNonce]);

  const descriptionText = useMemo(() => {
    if (youtubeVideoId) {
      const text =
        typeof info?.description === "string"
          ? info.description
          : typeof video?.description === "string"
            ? video.description
            : "";
      return text.trim();
    }
    const full = typeof video?.fullDescription === "string" ? video.fullDescription.trim() : "";
    if (full) return full;
    return typeof video?.description === "string" ? video.description.trim() : "";
  }, [youtubeVideoId, info?.description, video?.description, video?.fullDescription]);

  const segments = useMemo(
    () => parseDescriptionSegments(descriptionText, videoDuration),
    [descriptionText, videoDuration]
  );

  if (!video) return null;

  const author = youtubeVideoId
    ? info?.author || video.author || video.section || "YouTube"
    : video.course || "";
  const sectionLabel = !youtubeVideoId && video.section && video.section !== "Main" ? video.section : "";
  const viewCount = Number(info?.viewCount || video.viewCount || 0);
  const likeCount = Number(info?.likeCount || 0);
  const uploadDateLabel = formatUploadDate(info?.uploadDate || video.uploadDate || "");
  const viewsLabel = formatViewCount(viewCount);
  const likesLabel = likeCount > 0 ? formatCompactNumber(likeCount) : "";

  const isLong = isLongDescription(descriptionText);
  const isLocalFallbackOnly =
    !youtubeVideoId &&
    !video.fullDescription &&
    (!descriptionText ||
      descriptionText === author ||
      descriptionText === `${author} • ${sectionLabel}`);

  const metaParts = [];
  if (author) metaParts.push({ key: "author", text: author, strong: true });
  if (sectionLabel) metaParts.push({ key: "section", text: sectionLabel, strong: false });
  if (viewsLabel) metaParts.push({ key: "views", text: viewsLabel, strong: true });
  if (uploadDateLabel) metaParts.push({ key: "date", text: uploadDateLabel, strong: false });
  if (likesLabel) metaParts.push({ key: "likes", text: `👍 ${likesLabel}`, strong: false });

  const canExpandByBoxClick = isLong && !expanded;

  const handleBoxClick = (e) => {
    if (!canExpandByBoxClick) return;
    if (e.target.closest("a, button")) return;
    setExpanded(true);
  };

  return (
    <div
      className={`video-description-box ${expanded ? "is-expanded" : ""} ${
        canExpandByBoxClick ? "is-expandable" : ""
      } ${compact ? "is-compact" : ""}`}
      onClick={handleBoxClick}
    >
      {metaParts.length > 0 && (
        <div className="video-description-meta">
          {metaParts.map((part, idx) => (
            <React.Fragment key={part.key}>
              {idx > 0 && (
                <span className="video-description-dot" aria-hidden="true">
                  ·
                </span>
              )}
              <span className={part.strong ? "video-description-meta-strong" : undefined}>
                {part.text}
              </span>
            </React.Fragment>
          ))}
        </div>
      )}

      {youtubeVideoId && loading && !descriptionText && (
        <div className="video-description-skeleton" aria-busy="true">
          <div className="video-description-skeleton-line wide" />
          <div className="video-description-skeleton-line medium" />
        </div>
      )}

      {youtubeVideoId && !loading && error && !descriptionText && (
        <div className="video-description-error">
          <span>{error}</span>
          <button
            type="button"
            className="video-description-toggle-btn"
            onClick={(e) => {
              e.stopPropagation();
              setRefreshNonce((n) => n + 1);
            }}
          >
            Retry
          </button>
        </div>
      )}

      {!isLocalFallbackOnly && descriptionText && (
        <div className="video-description-body">
          <p className={`video-description-text ${isLong && !expanded ? "is-clamped" : ""}`}>
            {segments.map((seg, idx) => {
              if (seg.type === "timestamp" && onSeekTo) {
                return (
                  <button
                    key={idx}
                    type="button"
                    className="yt-comment-ts-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      onSeekTo(seg.seconds);
                    }}
                    title={`Jump to ${seg.label}`}
                  >
                    {seg.label}
                  </button>
                );
              }
              if (seg.type === "link") {
                return (
                  <a
                    key={idx}
                    href={seg.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="video-description-link"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {seg.label}
                  </a>
                );
              }
              return (
                <React.Fragment key={idx}>
                  {seg.type === "timestamp" ? seg.label : seg.value}
                </React.Fragment>
              );
            })}
          </p>

          {isLong && (
            <button
              type="button"
              className="video-description-toggle-btn"
              onClick={(e) => {
                e.stopPropagation();
                setExpanded((prev) => !prev);
              }}
              aria-expanded={expanded}
            >
              {expanded ? "Show less" : "...more"}
            </button>
          )}
        </div>
      )}

      {youtubeVideoId && !loading && !error && !descriptionText && (
        <p className="video-description-empty">No description provided for this video.</p>
      )}
    </div>
  );
}
