import React, { useState, useEffect, useCallback, useRef } from "react";
import { formatCompactNumber } from "../utils/format";
import {
  fetchYouTubeCommentsApi,
  getCachedYouTubeComments,
  getAuthorInitial,
  parseCommentTextSegments
} from "../lib/youtubeComments";

const INITIAL_LIMIT = 20;
const LOAD_MORE_STEP = 25;
const MAX_LIMIT = 60;
const SHORTS_FETCH_DEBOUNCE_MS = 280;
const LONG_COMMENT_CHARS = 260;
const LONG_COMMENT_LINES = 4;

function isLongComment(text) {
  const str = String(text || "");
  if (str.length > LONG_COMMENT_CHARS) return true;
  let breaks = 0;
  for (let i = 0; i < str.length; i++) {
    if (str[i] === "\n") {
      breaks += 1;
      if (breaks >= LONG_COMMENT_LINES) return true;
    }
  }
  return false;
}

function CommentAvatar({ src, author, small = false }) {
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [src]);

  if (src && !imgFailed) {
    return (
      <img
        src={src}
        alt=""
        className={`yt-comment-avatar ${small ? "is-small" : ""}`}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => setImgFailed(true)}
      />
    );
  }

  return (
    <span
      className={`yt-comment-avatar yt-comment-avatar-fallback ${small ? "is-small" : ""}`}
      aria-hidden="true"
    >
      {getAuthorInitial(author)}
    </span>
  );
}

function CommentText({ text, videoDuration, onSeekTo }) {
  const [expanded, setExpanded] = useState(false);
  const long = isLongComment(text);
  const segments = parseCommentTextSegments(text, videoDuration);

  return (
    <div className="yt-comment-text-wrap">
      <p className={`yt-comment-text ${long && !expanded ? "is-clamped" : ""}`}>
        {segments.map((seg, idx) =>
          seg.type === "timestamp" && onSeekTo ? (
            <button
              key={idx}
              type="button"
              className="yt-comment-ts-btn"
              onClick={() => onSeekTo(seg.seconds)}
              title={`Jump to ${seg.label}`}
            >
              {seg.label}
            </button>
          ) : (
            <React.Fragment key={idx}>{seg.type === "timestamp" ? seg.label : seg.value}</React.Fragment>
          )
        )}
      </p>
      {long && (
        <button
          type="button"
          className="yt-comment-readmore-btn"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? "Show less" : "Read more"}
        </button>
      )}
    </div>
  );
}

function CommentRow({ comment, videoDuration, onSeekTo, isReply = false }) {
  const [repliesOpen, setRepliesOpen] = useState(false);
  const replies = Array.isArray(comment.replies) ? comment.replies : [];
  const likesLabel = formatCompactNumber(comment.likeCount);

  return (
    <article className={`yt-comment-item ${isReply ? "is-reply" : ""}`}>
      <CommentAvatar src={comment.authorThumbnail} author={comment.author} small={isReply} />
      <div className="yt-comment-body">
        {!isReply && comment.isPinned && (
          <div className="yt-comment-pinned-label">
            <span aria-hidden="true">📌</span> Pinned
          </div>
        )}

        <div className="yt-comment-meta">
          <span
            className={`yt-comment-author ${comment.authorIsUploader ? "is-uploader" : ""}`}
            title={comment.author}
          >
            {comment.author}
            {comment.authorIsVerified && (
              <span className="yt-comment-verified" title="Verified" aria-label="Verified">
                ✓
              </span>
            )}
          </span>
          {comment.timeText && (
            <span className="yt-comment-time">{comment.timeText}</span>
          )}
        </div>

        <CommentText
          text={comment.text}
          videoDuration={videoDuration}
          onSeekTo={onSeekTo}
        />

        <div className="yt-comment-footer">
          {likesLabel && (
            <span className="yt-comment-stat" title={`${comment.likeCount.toLocaleString()} likes`}>
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M14 9V5a3 3 0 0 0-3-3l-4 9v11h11.28a2 2 0 0 0 2-1.7l1.38-9a2 2 0 0 0-2-2.3H14z" />
                <path d="M7 22H4a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2h3" />
              </svg>
              <span>{likesLabel}</span>
            </span>
          )}

          {comment.isFavorited && (
            <span className="yt-comment-heart-badge" title="Hearted by creator">
              ♥ Creator liked
            </span>
          )}

          {!isReply && replies.length > 0 && (
            <button
              type="button"
              className="yt-comment-replies-toggle"
              onClick={() => setRepliesOpen((prev) => !prev)}
            >
              {repliesOpen
                ? `▴ Hide ${replies.length === 1 ? "reply" : `${replies.length} replies`}`
                : `▾ ${replies.length} ${replies.length === 1 ? "reply" : "replies"}`}
            </button>
          )}
        </div>

        {!isReply && repliesOpen && replies.length > 0 && (
          <div className="yt-comment-replies">
            {replies.map((reply) => (
              <CommentRow
                key={reply.id}
                comment={reply}
                videoDuration={videoDuration}
                onSeekTo={onSeekTo}
                isReply
              />
            ))}
          </div>
        )}
      </div>
    </article>
  );
}

export default function YouTubeComments({
  videoId,
  videoDuration = 0,
  variant = "video",
  isShorts = false,
  onSeekTo,
  onClose,
  onCountChange,
  defaultCollapsed = false
}) {
  const [sort, setSort] = useState("top");
  const currentKey = `${videoId || ""}:${sort}`;
  const [limitState, setLimitState] = useState({ key: currentKey, limit: INITIAL_LIMIT });
  const limit = limitState.key === currentKey ? limitState.limit : INITIAL_LIMIT;

  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [data, setData] = useState(() =>
    getCachedYouTubeComments(videoId, { sort: "top", limit: INITIAL_LIMIT })
  );
  const [isLoading, setIsLoading] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [error, setError] = useState(null);
  const [refreshReq, setRefreshReq] = useState({ key: "", limit: 0, nonce: 0 });

  const onCountChangeRef = useRef(onCountChange);
  onCountChangeRef.current = onCountChange;

  // Read immediate cache when switching videos or sort order
  useEffect(() => {
    setError(null);
    const cached = getCachedYouTubeComments(videoId, { sort, limit: INITIAL_LIMIT });
    if (cached) {
      setData(cached);
      onCountChangeRef.current?.(cached.totalCount ?? cached.items?.length ?? 0);
    } else {
      setData(null);
      onCountChangeRef.current?.(null);
    }
  }, [videoId, sort]);

  useEffect(() => {
    if (!videoId) return;
    if (variant === "video" && collapsed && !data) {
      // Defer network fetch until expanded if user intentionally collapsed the panel
      return;
    }

    const forceRefresh =
      refreshReq.nonce > 0 &&
      refreshReq.key === currentKey &&
      refreshReq.limit === limit;

    const cached = !forceRefresh
      ? getCachedYouTubeComments(videoId, { sort, limit })
      : null;

    if (cached) {
      setData(cached);
      setIsLoading(false);
      setIsLoadingMore(false);
      setError(null);
      onCountChangeRef.current?.(cached.totalCount ?? cached.items?.length ?? 0);
      return;
    }

    const controller = new AbortController();
    let active = true;

    const runFetch = async () => {
      const appending = limit > INITIAL_LIMIT;
      if (appending) {
        setIsLoadingMore(true);
      } else {
        setIsLoading(true);
      }
      setError(null);

      try {
        const result = await fetchYouTubeCommentsApi(videoId, {
          sort,
          limit,
          refresh: forceRefresh,
          signal: controller.signal
        });
        if (!active) return;
        setData(result);
        onCountChangeRef.current?.(result.totalCount ?? result.items?.length ?? 0);
      } catch (err) {
        if (!active || err.name === "AbortError") return;
        setError(err.message || "Could not load YouTube comments.");
      } finally {
        if (active) {
          setIsLoading(false);
          setIsLoadingMore(false);
        }
      }
    };

    const delayMs = isShorts && !forceRefresh && limit === INITIAL_LIMIT
      ? SHORTS_FETCH_DEBOUNCE_MS
      : 0;

    if (delayMs > 0) {
      setIsLoading(true);
      const timer = setTimeout(runFetch, delayMs);
      return () => {
        active = false;
        clearTimeout(timer);
        controller.abort();
      };
    }

    runFetch();
    return () => {
      active = false;
      controller.abort();
    };
  }, [videoId, sort, currentKey, limit, refreshReq, collapsed, variant, isShorts]);

  const handleSortChange = useCallback((nextSort) => {
    setSort(nextSort);
  }, []);

  const handleRefresh = useCallback(() => {
    setRefreshReq((prev) => ({
      key: currentKey,
      limit,
      nonce: prev.nonce + 1
    }));
  }, [currentKey, limit]);

  const handleLoadMore = useCallback(() => {
    setLimitState({
      key: currentKey,
      limit: Math.min(MAX_LIMIT, limit + LOAD_MORE_STEP)
    });
  }, [currentKey, limit]);

  if (!videoId) return null;

  const items = Array.isArray(data?.items) ? data.items : [];
  const totalCount = data?.totalCount ?? items.length;
  const countBadge =
    data != null
      ? totalCount >= 1000
        ? formatCompactNumber(totalCount)
        : String(totalCount)
      : "";
  const canLoadMore =
    !isLoading &&
    !isLoadingMore &&
    !error &&
    items.length > 0 &&
    limit < MAX_LIMIT &&
    (totalCount > items.length || items.length >= limit);

  const isShortsPanel = variant === "shorts";

  return (
    <section
      className={`yt-comments-panel ${isShortsPanel ? "is-shorts-panel" : "is-video-panel"} ${
        collapsed && !isShortsPanel ? "is-collapsed" : ""
      }`}
      aria-label="YouTube comments"
    >
      <div className="yt-comments-header">
        <div className="yt-comments-title-group">
          <svg
            className="yt-comments-icon"
            width="18"
            height="18"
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
          <h3 className="yt-comments-heading">Comments</h3>
          {countBadge && (
            <span
              className="yt-comments-count"
              title={`${Number(totalCount).toLocaleString()} comments`}
            >
              {countBadge}
            </span>
          )}
        </div>

        <div className="yt-comments-controls">
          {(!collapsed || isShortsPanel) && (
            <div className="yt-comments-sort" role="group" aria-label="Sort comments">
              <button
                type="button"
                className={`yt-comments-sort-btn ${sort === "top" ? "active" : ""}`}
                onClick={() => handleSortChange("top")}
                disabled={isLoading && sort === "top"}
              >
                Top
              </button>
              <button
                type="button"
                className={`yt-comments-sort-btn ${sort === "new" ? "active" : ""}`}
                onClick={() => handleSortChange("new")}
                disabled={isLoading && sort === "new"}
              >
                Newest
              </button>
            </div>
          )}

          {(!collapsed || isShortsPanel) && (
            <button
              type="button"
              className={`yt-comments-icon-btn ${isLoading ? "is-spinning" : ""}`}
              onClick={handleRefresh}
              disabled={isLoading}
              title="Refresh comments"
              aria-label="Refresh comments"
            >
              ↻
            </button>
          )}

          {!isShortsPanel && (
            <button
              type="button"
              className="yt-comments-toggle-btn"
              onClick={() => setCollapsed((prev) => !prev)}
              aria-expanded={!collapsed}
            >
              {collapsed ? "Show" : "Hide"}
            </button>
          )}

          {isShortsPanel && onClose && (
            <button
              type="button"
              className="yt-comments-icon-btn"
              onClick={onClose}
              title="Close comments"
              aria-label="Close comments"
            >
              ✕
            </button>
          )}
        </div>
      </div>

      {(!collapsed || isShortsPanel) && (
        <div className="yt-comments-body">
          {isLoading && items.length === 0 && (
            <div className="yt-comments-skeleton-list" aria-busy="true">
              {Array.from({ length: 4 }).map((_, idx) => (
                <div key={idx} className="yt-comment-skeleton">
                  <div className="yt-comment-skeleton-avatar" />
                  <div className="yt-comment-skeleton-lines">
                    <div className="yt-comment-skeleton-line short" />
                    <div className="yt-comment-skeleton-line wide" />
                    <div className="yt-comment-skeleton-line medium" />
                  </div>
                </div>
              ))}
            </div>
          )}

          {!isLoading && error && items.length === 0 && (
            <div className="yt-comments-state">
              <p className="yt-comments-error-text">{error}</p>
              <button
                type="button"
                className="yt-comments-action-btn"
                onClick={handleRefresh}
              >
                Retry
              </button>
            </div>
          )}

          {!isLoading && !error && data?.commentsDisabled && (
            <div className="yt-comments-state">
              <p>Comments are turned off for this video.</p>
            </div>
          )}

          {!isLoading && !error && data && !data.commentsDisabled && items.length === 0 && (
            <div className="yt-comments-state">
              <p>No comments yet.</p>
            </div>
          )}

          {items.length > 0 && (
            <div className="yt-comments-list">
              {items.map((comment) => (
                <CommentRow
                  key={comment.id}
                  comment={comment}
                  videoDuration={videoDuration}
                  onSeekTo={onSeekTo}
                />
              ))}

              {error && (
                <div className="yt-comments-inline-error">
                  <span>{error}</span>
                  <button
                    type="button"
                    className="yt-comments-action-btn"
                    onClick={handleRefresh}
                  >
                    Retry
                  </button>
                </div>
              )}

              {canLoadMore && (
                <div className="yt-comments-more-wrap">
                  <button
                    type="button"
                    className="yt-comments-action-btn"
                    onClick={handleLoadMore}
                    disabled={isLoadingMore}
                  >
                    Load more comments
                  </button>
                </div>
              )}

              {isLoadingMore && (
                <div className="yt-comments-loading-more">Loading more comments...</div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
