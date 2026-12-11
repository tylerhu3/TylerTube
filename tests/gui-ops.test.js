// Unit tests for scripts/gui-ops.mjs and CRLF nginx rendering.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanPartialUploads, getCatalogStatus, readRecordedSignatureInfo } from "../scripts/gui-ops.mjs";
import { renderWindowsNginxConf } from "../scripts/deploy-public.win.mjs";
import { computeVideoSignature, recordSignature } from "../server/video-signature.js";

test("renderWindowsNginxConf handles Windows CRLF cleanly without merging comment lines", () => {
  const sample = [
    "worker_processes auto;",
    "    # comment line",
    "    open_file_cache          max=1000 inactive=20s;",
    "    open_file_cache_valid    30s;",
    "    open_file_cache_min_uses 2;",
    "    open_file_cache_errors   on;",
    "    gzip on;"
  ].join("\r\n");

  const rendered = renderWindowsNginxConf(sample, "C:\\Users\\tyler\\Tyler's Projects\\TylerTube");
  assert.match(rendered, /# comment line\r\n {4}open_file_cache {10}off;/);
  assert.ok(!rendered.includes("open_file_cache_valid"));
  assert.ok(rendered.includes("gzip on;"));
});

test("getCatalogStatus reports upToDate accurately against recorded signature", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tylertube-gui-ops-"));
  try {
    const videosDir = path.join(dir, "videos");
    const sigFile = path.join(dir, "catalog-signature.json");
    const distIndex = path.join(dir, "index.html");
    fs.mkdirSync(videosDir);
    fs.writeFileSync(path.join(videosDir, "demo.mp4"), "video-bytes");

    const before = getCatalogStatus({ videosDir, signatureFile: sigFile, distIndex });
    assert.equal(before.files, 1);
    assert.equal(before.distExists, false);
    assert.equal(before.upToDate, false);

    const { signature } = computeVideoSignature(videosDir);
    recordSignature(signature, sigFile);
    fs.writeFileSync(distIndex, "<html></html>");

    const info = readRecordedSignatureInfo(sigFile);
    assert.equal(info.signature, signature);
    assert.ok(info.builtAt);

    const synced = getCatalogStatus({ videosDir, signatureFile: sigFile, distIndex });
    assert.equal(synced.distExists, true);
    assert.equal(synced.upToDate, true);

    fs.writeFileSync(path.join(videosDir, "new.mp4"), "more-video-bytes");
    const stale = getCatalogStatus({ videosDir, signatureFile: sigFile, distIndex });
    assert.equal(stale.files, 2);
    assert.equal(stale.upToDate, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cleanPartialUploads removes files inside .uploads without touching real videos", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tylertube-gui-clean-"));
  try {
    const uploads = path.join(dir, ".uploads");
    fs.mkdirSync(uploads);
    fs.writeFileSync(path.join(dir, "keep.mp4"), "keep");
    fs.writeFileSync(path.join(uploads, "part1.tmp"), "12345");
    fs.writeFileSync(path.join(uploads, "part2.json"), "{}");

    const res = cleanPartialUploads(dir);
    assert.equal(res.removed, 2);
    assert.equal(res.freedBytes, 7);
    assert.ok(fs.existsSync(path.join(dir, "keep.mp4")));
    assert.deepEqual(fs.readdirSync(uploads), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
