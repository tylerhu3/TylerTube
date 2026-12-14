// End-to-end WebSocket tests for long-pause hibernation, ping/pong keepalive,
// and exact-interval resume in server/drive-ws.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { attachDriveWebSocketServer } from "../server/drive-ws.js";
import { findFfmpegBinary } from "../server/media-files.js";

function createTinyMp4(dir, filename = "sample.mp4", durationSec = 30) {
  const filePath = path.join(dir, filename);
  const ffmpegBin = findFfmpegBinary();
  const res = spawnSync(
    ffmpegBin,
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=blue:s=160x90:r=15:d=${durationSec}`,
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=440:sample_rate=44100:duration=${durationSec}`,
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      filePath
    ],
    { stdio: "ignore", windowsHide: true }
  );
  return res.status === 0 && fs.existsSync(filePath) ? filePath : null;
}

async function withDriveWsServer(options, fn) {
  const videosDir = fs.mkdtempSync(path.join(os.tmpdir(), "tylertube-pause-"));
  const mp4 = createTinyMp4(videosDir);
  if (!mp4) {
    fs.rmSync(videosDir, { recursive: true, force: true });
    return { skipped: true };
  }
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wss = attachDriveWebSocketServer(server, videosDir, options);
  const port = await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
  try {
    await fn(port);
  } finally {
    for (const client of wss.clients) client.terminate();
    await new Promise((resolve) => server.close(resolve));
    // Windows keeps the input MP4 locked briefly while killed ffmpeg finishes exiting.
    for (let i = 0; i < 20; i++) {
      try {
        fs.rmSync(videosDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  }
  return { skipped: false };
}

function connectClient(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const jsonMsgs = [];
    const binaryChunks = [];
    const waiters = [];

    const flushWaiters = () => {
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i];
        if (w.predicate()) {
          clearTimeout(w.timer);
          waiters.splice(i, 1);
          w.resolve();
        }
      }
    };

    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        binaryChunks.push(Buffer.from(data));
      } else {
        try {
          jsonMsgs.push(JSON.parse(data.toString()));
        } catch {
          // Ignore malformed
        }
      }
      flushWaiters();
    });

    ws.once("open", () => {
      resolve({
        ws,
        jsonMsgs,
        binaryChunks,
        send(obj) {
          ws.send(JSON.stringify(obj));
        },
        waitFor(predicate, timeoutMs = 6000) {
          if (predicate()) return Promise.resolve();
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const idx = waiters.findIndex((w) => w.resolve === res);
              if (idx >= 0) waiters.splice(idx, 1);
              rej(new Error(`Timed out after ${timeoutMs}ms waiting for WS condition`));
            }, timeoutMs);
            waiters.push({ predicate, resolve: res, timer });
          });
        },
        close() {
          return new Promise((res) => {
            if (ws.readyState === WebSocket.CLOSED) return res();
            ws.once("close", res);
            ws.close();
          });
        }
      });
    });
    ws.once("error", reject);
  });
}

test("drive-ws: ping/pong, long-pause hibernation, and exact-timestamp resume", async (t) => {
  const run = await withDriveWsServer(
    { pingIntervalMs: 0, localHibernateMs: 250, youtubeHibernateMs: 250 },
    async (port) => {
      const client = await connectClient(
        `ws://127.0.0.1:${port}/ws/mpeg1?file=sample.mp4&quality=360&fps=15&seek=0`
      );
      try {
        // Wait for initial meta + at least one binary video/audio frame.
        await client.waitFor(
          () =>
            client.jsonMsgs.some((m) => m.type === "meta") &&
            client.binaryChunks.length > 0
        );

        // Application-level ping/pong works while connected.
        client.send({ type: "ping", id: 7 });
        await client.waitFor(() =>
          client.jsonMsgs.some((m) => m.type === "pong" && m.id === 7)
        );

        // Pause at a specific interval (3.25s) and wait for server hibernation.
        client.send({ type: "pause", currentTime: 3.25 });
        await client.waitFor(() =>
          client.jsonMsgs.some((m) => m.type === "hibernated" && Math.abs(m.seekTime - 3.25) < 0.01)
        );

        // Resume at the requested interval: server spawns fresh ffmpeg at 3.25s,
        // sends "reset" with seekTime=3.25, and streams fresh binary media.
        const chunksBeforeResume = client.binaryChunks.length;
        client.send({ type: "resume", currentTime: 3.25 });
        await client.waitFor(() =>
          client.jsonMsgs.some((m) => m.type === "reset" && Math.abs(m.seekTime - 3.25) < 0.01)
        );
        await client.waitFor(() => client.binaryChunks.length > chunksBeforeResume);
      } finally {
        await client.close();
      }
    }
  );
  if (run.skipped) t.skip("ffmpeg unavailable");
});

test("drive-ws: short pause resumes in place without hibernation or reset", async (t) => {
  const run = await withDriveWsServer(
    { pingIntervalMs: 0, localHibernateMs: 5000, youtubeHibernateMs: 5000 },
    async (port) => {
      const client = await connectClient(
        `ws://127.0.0.1:${port}/ws/mpeg1?file=sample.mp4&quality=360&fps=15&seek=0`
      );
      try {
        await client.waitFor(
          () =>
            client.jsonMsgs.some((m) => m.type === "meta") &&
            client.binaryChunks.length > 0
        );

        client.send({ type: "pause", currentTime: 1.0 });
        await new Promise((r) => setTimeout(r, 120));
        client.send({ type: "resume", currentTime: 1.0 });
        client.send({ type: "ping", id: 99 });
        await client.waitFor(() =>
          client.jsonMsgs.some((m) => m.type === "pong" && m.id === 99)
        );

        assert.equal(
          client.jsonMsgs.some((m) => m.type === "hibernated"),
          false
        );
        assert.equal(
          client.jsonMsgs.some((m) => m.type === "reset"),
          false
        );
      } finally {
        await client.close();
      }
    }
  );
  if (run.skipped) t.skip("ffmpeg unavailable");
});

test("drive-ws: reconnect with seek resumes at requested interval after disconnect", async (t) => {
  const run = await withDriveWsServer(
    { pingIntervalMs: 0, localHibernateMs: 250 },
    async (port) => {
      const first = await connectClient(
        `ws://127.0.0.1:${port}/ws/mpeg1?file=sample.mp4&quality=360&fps=15&seek=0`
      );
      await first.waitFor(
        () => first.jsonMsgs.some((m) => m.type === "meta") && first.binaryChunks.length > 0
      );
      // Simulate socket closing during a multi-hour pause.
      await first.close();

      // Reconnecting at the paused timestamp streams cleanly from that exact interval.
      const second = await connectClient(
        `ws://127.0.0.1:${port}/ws/mpeg1?file=sample.mp4&quality=360&fps=15&seek=4.50`
      );
      try {
        await second.waitFor(
          () =>
            second.jsonMsgs.some((m) => m.type === "meta" && Math.abs(m.seekTime - 4.5) < 0.01) &&
            second.binaryChunks.length > 0
        );
      } finally {
        await second.close();
      }
    }
  );
  if (run.skipped) t.skip("ffmpeg unavailable");
});
