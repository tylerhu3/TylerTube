import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  formatUploadDate,
  isLongDescription,
  parseDescriptionSegments,
  fetchYouTubeInfoApi,
  getCachedYouTubeInfo,
  clearClientInfoCache
} from "../src/lib/youtubeInfo.js";
import { findMatchingDescription, scanVideosDirectory } from "../server/catalog.js";

test("formatUploadDate formats YYYYMMDD and ISO strings cleanly", () => {
  assert.equal(formatUploadDate("20261124"), "Nov 24, 2026");
  assert.equal(formatUploadDate("20250105"), "Jan 5, 2025");
  assert.equal(formatUploadDate("2026-07-19T12:30:00Z"), "Jul 19, 2026");
  assert.equal(formatUploadDate(""), "");
  assert.equal(formatUploadDate(null), "");
  assert.equal(formatUploadDate("20261345"), "");
});

test("isLongDescription detects long character counts and multi-line descriptions", () => {
  assert.equal(isLongDescription(""), false);
  assert.equal(isLongDescription("Short summary."), false);
  assert.equal(isLongDescription("Line 1\nLine 2\nLine 3"), false);
  assert.equal(isLongDescription("Line 1\nLine 2\nLine 3\nLine 4"), true);
  assert.equal(isLongDescription("a".repeat(200)), true);
});

test("parseDescriptionSegments extracts clickable timestamps and links safely", () => {
  const text =
    "Chapters:\n0:00 Intro\n1:25 Demo (see https://en.wikipedia.org/wiki/Video_(format).)\n99:00 Beyond\nMore at https://example.com/test?a=1, thanks!";
  const segments = parseDescriptionSegments(text, 600);

  const timestamps = segments.filter((s) => s.type === "timestamp");
  assert.deepEqual(
    timestamps.map((t) => ({ label: t.label, seconds: t.seconds })),
    [
      { label: "0:00", seconds: 0 },
      { label: "1:25", seconds: 85 }
    ]
  );

  const links = segments.filter((s) => s.type === "link");
  assert.deepEqual(
    links.map((l) => l.href),
    [
      "https://en.wikipedia.org/wiki/Video_(format)",
      "https://example.com/test?a=1"
    ]
  );

  // Reconstructing the display text must preserve the exact original string.
  const rebuilt = segments
    .map((s) => (s.type === "text" ? s.value : s.label))
    .join("");
  assert.equal(rebuilt, text);
});

test("fetchYouTubeInfoApi caches responses and supports refresh", async () => {
  clearClientInfoCache();
  let calls = 0;
  const mockFetch = async (url) => {
    calls += 1;
    assert.ok(url.includes("/api/youtube/info?v=dQw4w9WgXcQ"));
    return {
      ok: true,
      json: async () => ({
        id: "dQw4w9WgXcQ",
        title: "Test Video",
        description: `Description #${calls}`,
        viewCount: 12345,
        likeCount: 500,
        uploadDate: "20261124"
      })
    };
  };

  const first = await fetchYouTubeInfoApi("dQw4w9WgXcQ", { fetchFn: mockFetch });
  assert.equal(first.description, "Description #1");
  assert.equal(calls, 1);
  assert.equal(getCachedYouTubeInfo("dQw4w9WgXcQ")?.description, "Description #1");

  const second = await fetchYouTubeInfoApi("dQw4w9WgXcQ", { fetchFn: mockFetch });
  assert.equal(second.description, "Description #1");
  assert.equal(calls, 1);

  const refreshed = await fetchYouTubeInfoApi("dQw4w9WgXcQ", {
    refresh: true,
    fetchFn: mockFetch
  });
  assert.equal(refreshed.description, "Description #2");
  assert.equal(calls, 2);
});

test("catalog findMatchingDescription reads sidecar .description or .txt files", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tylertube-desc-"));
  try {
    const courseDir = path.join(tmpDir, "Course A");
    fs.mkdirSync(courseDir, { recursive: true });
    fs.writeFileSync(path.join(courseDir, "Lesson 1.mp4"), "fake");
    fs.writeFileSync(
      path.join(courseDir, "Lesson 1.description"),
      "Detailed lesson notes\n0:30 Overview"
    );
    fs.writeFileSync(path.join(courseDir, "Lesson 2.mp4"), "fake");
    fs.writeFileSync(path.join(courseDir, "Lesson 2.txt"), "Text fallback notes");

    const entries = fs.readdirSync(courseDir, { withFileTypes: true });
    assert.equal(
      findMatchingDescription(entries, "Lesson 1", courseDir),
      "Detailed lesson notes\n0:30 Overview"
    );
    assert.equal(
      findMatchingDescription(entries, "Lesson 2", courseDir),
      "Text fallback notes"
    );

    const scanned = scanVideosDirectory(tmpDir, path.join(tmpDir, "thumbs"));
    assert.equal(scanned.length, 2);
    assert.equal(scanned[0].fullDescription, "Detailed lesson notes\n0:30 Overview");
    assert.equal(scanned[1].fullDescription, "Text fallback notes");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
