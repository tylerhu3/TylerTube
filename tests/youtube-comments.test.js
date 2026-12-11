import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeCommentSort,
  clampCommentLimit,
  formatRelativeTimestamp,
  buildYtDlpCommentsArgs,
  normalizeYouTubeComments,
  fetchYouTubeCommentsViaYtDlp,
  clearYouTubeCommentsCache
} from "../server/youtube-comments.js";
import { createYouTubeHandler } from "../server/youtube.js";
import {
  getYouTubeVideoIdFromVideo,
  parseTimestampToSeconds,
  parseCommentTextSegments,
  getAuthorInitial,
  fetchYouTubeCommentsApi,
  clearClientCommentsCache
} from "../src/lib/youtubeComments.js";
import { formatCompactNumber, formatViewCount } from "../src/utils/format.js";

test("normalizeCommentSort & clampCommentLimit enforce valid bounds", () => {
  assert.equal(normalizeCommentSort("top"), "top");
  assert.equal(normalizeCommentSort("new"), "new");
  assert.equal(normalizeCommentSort("newest"), "new");
  assert.equal(normalizeCommentSort("TIME"), "new");
  assert.equal(normalizeCommentSort("invalid"), "top");
  assert.equal(normalizeCommentSort(""), "top");

  assert.equal(clampCommentLimit(20), 20);
  assert.equal(clampCommentLimit(2), 5);
  assert.equal(clampCommentLimit(500), 60);
  assert.equal(clampCommentLimit("abc", 25), 25);
});

test("formatRelativeTimestamp formats unix seconds cleanly", () => {
  const now = 1_700_000_000_000;
  assert.equal(formatRelativeTimestamp(1_700_000_000 - 30, now), "just now");
  assert.equal(formatRelativeTimestamp(1_700_000_000 - 120, now), "2 minutes ago");
  assert.equal(formatRelativeTimestamp(1_700_000_000 - 3600, now), "1 hour ago");
  assert.equal(formatRelativeTimestamp(1_700_000_000 - 3 * 86400, now), "3 days ago");
  assert.equal(formatRelativeTimestamp(0, now), "");
});

test("buildYtDlpCommentsArgs constructs valid yt-dlp args for videos and Shorts", () => {
  const args = buildYtDlpCommentsArgs("dQw4w9WgXcQ", {
    sort: "new",
    maxParents: 25,
    maxReplies: 15,
    maxRepliesPerThread: 3,
    skipPlayerJs: true
  });
  assert.ok(args.includes("-J"));
  assert.ok(args.includes("--skip-download"));
  assert.ok(args.includes("--write-comments"));
  assert.ok(args.includes("--ignore-no-formats-error"));
  const eaIndex = args.indexOf("--extractor-args");
  assert.ok(eaIndex >= 0);
  assert.equal(
    args[eaIndex + 1],
    "youtube:skip=dash,hls,translated_subs;player_skip=js;comment_sort=new;max_comments=40,25,15,3"
  );
  assert.equal(args[args.length - 1], "https://www.youtube.com/watch?v=dQw4w9WgXcQ");

  const fallbackArgs = buildYtDlpCommentsArgs("dQw4w9WgXcQ", { skipPlayerJs: false });
  const fallbackEa = fallbackArgs[fallbackArgs.indexOf("--extractor-args") + 1];
  assert.ok(!fallbackEa.includes("player_skip=js"));
});

test("normalizeYouTubeComments threads replies, sorts pinned first, and dedupes", () => {
  const raw = [
    {
      id: "c1",
      parent: "root",
      author: "@viewer1",
      author_id: "UC1",
      author_thumbnail: "https://yt3.ggpht.com/1",
      text: "Great video! Check 1:23",
      like_count: 42,
      _time_text: "2 days ago",
      is_pinned: false,
      is_favorited: true
    },
    {
      id: "c2",
      parent: "root",
      author: "@creator",
      author_id: "UC2",
      text: "Thanks for watching!",
      like_count: 1500,
      _time_text: "3 days ago",
      author_is_uploader: true,
      author_is_verified: true,
      is_pinned: true
    },
    {
      id: "c1.r1",
      parent: "c1",
      author: "@replier",
      text: "Agreed!",
      like_count: 5,
      _time_text: "1 day ago"
    },
    // Duplicate reply should be ignored
    {
      id: "c1.r1",
      parent: "c1",
      author: "@replier",
      text: "Agreed!",
      like_count: 5
    },
    // Orphan reply with missing parent should not crash or appear top-level
    {
      id: "orphan.r1",
      parent: "missing_parent",
      author: "@nobody",
      text: "Orphan"
    },
    // Empty text comment should be skipped
    {
      id: "empty1",
      parent: "root",
      author: "@empty",
      text: "   "
    }
  ];

  const result = normalizeYouTubeComments(raw, { totalCommentCount: 120 });
  assert.equal(result.commentsDisabled, false);
  assert.equal(result.totalCount, 120);
  assert.equal(result.items.length, 2);

  // Pinned comment comes first
  assert.equal(result.items[0].id, "c2");
  assert.equal(result.items[0].isPinned, true);
  assert.equal(result.items[0].authorIsUploader, true);
  assert.equal(result.items[0].authorIsVerified, true);

  // Second comment has its nested reply
  assert.equal(result.items[1].id, "c1");
  assert.equal(result.items[1].isFavorited, true);
  assert.equal(result.items[1].replies.length, 1);
  assert.equal(result.items[1].replies[0].id, "c1.r1");
  assert.equal(result.items[1].replies[0].text, "Agreed!");
});

test("normalizeYouTubeComments detects disabled comments", () => {
  const viaStderr = normalizeYouTubeComments([], {
    totalCommentCount: 0,
    stderr: "WARNING: Comments are turned off for this video"
  });
  assert.equal(viaStderr.commentsDisabled, true);
  assert.deepEqual(viaStderr.items, []);

  const viaNull = normalizeYouTubeComments(null, { totalCommentCount: null });
  assert.equal(viaNull.commentsDisabled, true);
});

test("fetchYouTubeCommentsViaYtDlp caches results and retries without player_skip on error", async () => {
  clearYouTubeCommentsCache();

  let callCount = 0;
  const mockRun = async ({ args }) => {
    callCount += 1;
    const ea = args[args.indexOf("--extractor-args") + 1];
    if (ea.includes("player_skip=js")) {
      throw new Error("simulated skip failure");
    }
    return {
      stderr: "",
      parsed: {
        comment_count: 1,
        comments: [
          { id: "abc", parent: "root", author: "@alice", text: "Hello Shorts!", like_count: 7 }
        ]
      }
    };
  };

  const first = await fetchYouTubeCommentsViaYtDlp("dQw4w9WgXcQ", {
    sort: "top",
    limit: 20,
    runProcess: mockRun
  });
  assert.equal(callCount, 2); // initial + fallback
  assert.equal(first.videoId, "dQw4w9WgXcQ");
  assert.equal(first.items.length, 1);
  assert.equal(first.items[0].text, "Hello Shorts!");

  // Cached hit should not invoke mockRun again
  const second = await fetchYouTubeCommentsViaYtDlp("dQw4w9WgXcQ", {
    sort: "top",
    limit: 20,
    runProcess: mockRun
  });
  assert.equal(callCount, 2);
  assert.deepEqual(second, first);

  // forceRefresh bypasses cache
  await fetchYouTubeCommentsViaYtDlp("dQw4w9WgXcQ", {
    sort: "top",
    limit: 20,
    forceRefresh: true,
    runProcess: mockRun
  });
  assert.equal(callCount, 4);
  clearYouTubeCommentsCache();
});

test("fetchYouTubeCommentsViaYtDlp clears in-flight entry without unhandledRejection on failure", async () => {
  clearYouTubeCommentsCache();
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);

  try {
    let calls = 0;
    const failingRun = async () => {
      calls += 1;
      throw new Error("yt-dlp exited with code 1: Sign in to confirm you're not a bot");
    };

    await assert.rejects(
      fetchYouTubeCommentsViaYtDlp("OdZAptXfBNc", { sort: "top", limit: 20, runProcess: failingRun }),
      /Sign in to confirm/
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(unhandled.length, 0);
    assert.equal(calls, 2); // initial + fallback

    // Subsequent call must retry rather than returning a stale rejected in-flight promise
    await assert.rejects(
      fetchYouTubeCommentsViaYtDlp("OdZAptXfBNc", { sort: "top", limit: 20, runProcess: failingRun }),
      /Sign in to confirm/
    );
    assert.equal(calls, 4);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    clearYouTubeCommentsCache();
  }
});

test("createYouTubeHandler: /api/youtube/comments validation and delegation", async () => {
  let receivedArgs = null;
  const handler = createYouTubeHandler({
    fetchComments: async (videoId, opts) => {
      receivedArgs = { videoId, ...opts };
      return {
        videoId,
        sort: opts.sort,
        totalCount: 5,
        commentsDisabled: false,
        items: [{ id: "c1", author: "@test", text: "Nice!", likeCount: 2, replies: [] }]
      };
    }
  });

  let status = 0;
  let body = "";
  const makeRes = () => ({
    writeHead(s) {
      status = s;
    },
    end(b) {
      body = b;
    }
  });

  // Invalid video ID -> 400
  assert.equal(
    await handler({ url: "/api/youtube/comments?v=bad", method: "GET" }, makeRes()),
    true
  );
  assert.equal(status, 400);

  // Valid Shorts URL with sort, limit, refresh -> 200
  assert.equal(
    await handler(
      {
        url: "/api/youtube/comments?v=https%3A%2F%2Fwww.youtube.com%2Fshorts%2FdQw4w9WgXcQ&sort=new&limit=35&refresh=1",
        method: "GET"
      },
      makeRes()
    ),
    true
  );
  assert.equal(status, 200);
  assert.deepEqual(receivedArgs, {
    videoId: "dQw4w9WgXcQ",
    sort: "new",
    limit: 35,
    forceRefresh: true
  });
  const parsed = JSON.parse(body);
  assert.equal(parsed.totalCount, 5);
  assert.equal(parsed.items[0].text, "Nice!");
});

test("client youtubeComments helpers extract IDs, parse timestamps, and cache responses", async () => {
  assert.equal(getYouTubeVideoIdFromVideo({ ytId: "dQw4w9WgXcQ" }), "dQw4w9WgXcQ");
  assert.equal(getYouTubeVideoIdFromVideo({ src: "yt:dQw4w9WgXcQ" }), "dQw4w9WgXcQ");
  assert.equal(getYouTubeVideoIdFromVideo({ id: "yt_dQw4w9WgXcQ" }), "dQw4w9WgXcQ");
  assert.equal(getYouTubeVideoIdFromVideo({ id: "local_1", src: "/videos/a.mp4" }), null);
  assert.equal(getYouTubeVideoIdFromVideo(null), null);

  assert.equal(parseTimestampToSeconds("0:45"), 45);
  assert.equal(parseTimestampToSeconds("2:05"), 125);
  assert.equal(parseTimestampToSeconds("1:02:03"), 3723);
  assert.equal(parseTimestampToSeconds("1:75"), null);
  assert.equal(parseTimestampToSeconds("abc"), null);

  const segments = parseCommentTextSegments("Love the drop at 1:15 and 10:00!", 300);
  assert.deepEqual(segments, [
    { type: "text", value: "Love the drop at " },
    { type: "timestamp", label: "1:15", seconds: 75 },
    { type: "text", value: " and 10:00!" } // 10:00 exceeds 300s duration so left as plain text
  ]);

  assert.equal(getAuthorInitial("@Tyler"), "T");
  assert.equal(getAuthorInitial("alex"), "A");
  assert.equal(getAuthorInitial(""), "?");

  clearClientCommentsCache();
  let fetchCalls = 0;
  const fakeFetch = async () => {
    fetchCalls += 1;
    return {
      ok: true,
      json: async () => ({ videoId: "dQw4w9WgXcQ", totalCount: 3, items: [] })
    };
  };

  const r1 = await fetchYouTubeCommentsApi("dQw4w9WgXcQ", { fetchFn: fakeFetch });
  const r2 = await fetchYouTubeCommentsApi("dQw4w9WgXcQ", { fetchFn: fakeFetch });
  assert.equal(fetchCalls, 1);
  assert.equal(r1.totalCount, 3);
  assert.deepEqual(r2, r1);

  await fetchYouTubeCommentsApi("dQw4w9WgXcQ", { refresh: true, fetchFn: fakeFetch });
  assert.equal(fetchCalls, 2);
  clearClientCommentsCache();
});

test("formatCompactNumber and formatViewCount format counts consistently", () => {
  assert.equal(formatCompactNumber(0), "");
  assert.equal(formatCompactNumber(42), "42");
  assert.equal(formatCompactNumber(1250), "1.3K");
  assert.equal(formatCompactNumber(2000000), "2M");
  assert.equal(formatViewCount(1500), "1.5K views");
});
