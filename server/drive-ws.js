// WebSocket /ws/mpeg1?file=&quality=&seek=&speed=&loop=&fps=: ffmpeg → H.264 + PCM binary frames for
// src/components/WebCodecsPlayer.jsx (format: server/webcodecs-stream.js). The path name is
// historical (it used to carry MPEG1 for JSMpeg); kept so the Nginx proxy config needn't change.
// Client and server message formats must change together.
// Returns the WebSocketServer (null without httpServer); terminating its clients kills their ffmpeg.
import { spawn } from "node:child_process";
import { WebSocketServer } from "ws";
import {
  findFfmpegBinary,
  resolveLocalVideoFile,
  probeVideoDuration,
  probeHasAudioStream,
  probeVideoFrameRate
} from "./media-files.js";
import {
  extractYouTubeVideoId,
  formatFfmpegHeaders,
  invalidateYouTubeCache,
  isYouTubeTarget,
  resolveYouTubeStreamUrls,
  spawnYouTubeStream
} from "./youtube.js";
import {
  AnnexBSplitter,
  PcmCoalescer,
  WC_LOCAL_PAUSE_HIBERNATE_MS,
  WC_MAX_AHEAD_SEC,
  WC_RESUME_AHEAD_SEC,
  WC_WS_PING_MS,
  WC_YOUTUBE_PAUSE_HIBERNATE_MS,
  WC_YT_FORCE_REFRESH_PAUSE_MS,
  buildWebCodecsFfmpegArgs,
  clampSeekTime,
  frameTimestampUs,
  normalizeFpsRequest,
  packAudioMessage,
  packVideoMessage,
  pickSourceFps,
  resolveOutputFps,
  resolveResumeSeek,
  shouldForceRefreshYouTubeOnResume,
  webCodecsVideoParams
} from "./webcodecs-stream.js";

export function attachDriveWebSocketServer(httpServer, videosDir, options = {}) {
  if (!httpServer) return null;

  const pingIntervalMs =
    options.pingIntervalMs !== undefined ? options.pingIntervalMs : WC_WS_PING_MS;
  const localHibernateMs =
    options.localHibernateMs !== undefined ? options.localHibernateMs : WC_LOCAL_PAUSE_HIBERNATE_MS;
  const youtubeHibernateMs =
    options.youtubeHibernateMs !== undefined
      ? options.youtubeHibernateMs
      : WC_YOUTUBE_PAUSE_HIBERNATE_MS;
  const youtubeForceRefreshPauseMs =
    options.youtubeForceRefreshPauseMs !== undefined
      ? options.youtubeForceRefreshPauseMs
      : WC_YT_FORCE_REFRESH_PAUSE_MS;

  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: true
  });

  httpServer.on("upgrade", (req, socket, head) => {
    if (!req.url) return;
    const [rawPathname] = req.url.split("?");
    if (rawPathname !== "/ws/mpeg1") {
      // Leave other WebSocket upgrades (such as Vite HMR) untouched
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", async (ws, req) => {
    const [, rawQuery = ""] = (req.url || "").split("?");
    const params = new URLSearchParams(rawQuery);
    const rawTarget =
      params.get("file") ||
      params.get("channel") ||
      params.get("url") ||
      "";
    const initialQuality = parseInt(params.get("quality") || "720", 10) || 720;
    const initialSeek =
      parseFloat(params.get("seek") || params.get("start") || "0") || 0;
    const initialSpeed = parseFloat(params.get("speed") || "1") || 1;
    const initialLoop =
      params.get("loop") === "1" || params.get("loop") === "true";
    const isShort =
      params.get("short") === "1" || params.get("short") === "true";
    // "source" (default) or a number; the output rate is resolved per stream (resolveOutputFps).
    let requestedFps = normalizeFpsRequest(params.get("fps"));

    const qualMap = {
      360: "640:360",
      480: "854:480",
      720: "1280:720",
      1080: "1920:1080"
    };
    let currentQuality = qualMap[initialQuality] ? initialQuality : 720;
    let currentSpeed = Math.max(0.25, Math.min(2.0, initialSpeed));
    let currentSeek = Math.max(0, initialSeek);
    let loopEnabled = Boolean(initialLoop);
    let isPaused = false;
    let isHibernated = false;
    let pausedAt = 0;
    let lastPlayedSec = 0;
    let activeFfmpeg = null;
    let activeYtDlp = null;
    let pauseHoldTimer = null;
    let hibernateTimer = null;
    let wsPingTimer = null;
    let missedPongs = 0;
    let drainInterval = null;
    let syncPipes = null;
    let wsClosed = false;
    let streamSeq = 0;

    function clearHibernateTimer() {
      if (hibernateTimer) {
        clearTimeout(hibernateTimer);
        hibernateTimer = null;
      }
    }

    function clearWsPingTimer() {
      if (wsPingTimer) {
        clearInterval(wsPingTimer);
        wsPingTimer = null;
      }
    }

    function killActiveFfmpeg() {
      syncPipes = null;
      if (drainInterval) {
        clearInterval(drainInterval);
        drainInterval = null;
      }
      if (pauseHoldTimer) {
        clearTimeout(pauseHoldTimer);
        pauseHoldTimer = null;
      }
      if (activeYtDlp) {
        const ytdl = activeYtDlp;
        activeYtDlp = null;
        try {
          ytdl.stdout?.removeAllListeners();
          ytdl.stdout?.destroy();
        } catch {
          // Ignore
        }
        try {
          ytdl.kill("SIGKILL");
        } catch {
          // Ignore
        }
      }
      if (activeFfmpeg) {
        const proc = activeFfmpeg;
        activeFfmpeg = null;
        try {
          proc.stdout.removeAllListeners("data");
          if (proc.stdio[3]) proc.stdio[3].removeAllListeners("data");
        } catch {
          // Ignore
        }
        try {
          proc.removeAllListeners("close");
        } catch {
          // Ignore
        }
        try {
          proc.kill("SIGKILL");
        } catch {
          // Ignore
        }
      }
    }

    function cleanupConnection() {
      wsClosed = true;
      clearHibernateTimer();
      clearWsPingTimer();
      killActiveFfmpeg();
    }

    ws.on("pong", () => {
      missedPongs = 0;
    });
    ws.on("close", cleanupConnection);
    ws.on("error", cleanupConnection);

    if (pingIntervalMs > 0) {
      wsPingTimer = setInterval(() => {
        if (wsClosed || ws.readyState !== 1) return;
        if (missedPongs >= 2) {
          try {
            ws.terminate();
          } catch {
            // Ignore
          }
          return;
        }
        missedPongs += 1;
        try {
          ws.ping();
        } catch {
          // Ignore
        }
      }, pingIntervalMs);
      wsPingTimer.unref?.();
    }

    const isYouTube = isYouTubeTarget(rawTarget);
    const youtubeId = isYouTube ? extractYouTubeVideoId(rawTarget) : null;
    let localFile = null;
    let duration = 0;
    let hasAudio = true;
    let sourceFps = 30;

    if (isYouTube) {
      try {
        const resolved = await resolveYouTubeStreamUrls(youtubeId, currentQuality);
        if (wsClosed) return;
        duration = resolved.duration || 0;
        hasAudio = resolved.hasAudio;
        if (resolved.fps > 0) sourceFps = resolved.fps;
      } catch {
        if (wsClosed) return;
        // Proceed with duration = 0 if probe failed
      }
    } else {
      localFile = resolveLocalVideoFile(rawTarget, videosDir);
      if (!localFile) {
        try {
          ws.send(
            JSON.stringify({ type: "error", message: "Video file not found" })
          );
          ws.close();
        } catch {
          // Ignore
        }
        return;
      }

      duration = probeVideoDuration(localFile);
      hasAudio = probeHasAudioStream(localFile);
      const probedRate = probeVideoFrameRate(localFile);
      sourceFps = pickSourceFps(probedRate.avg, probedRate.r);
    }

    if (duration > 0 && currentSeek >= duration - 0.5) {
      currentSeek = 0;
    }
    const streamSource = isYouTube ? `yt:${youtubeId}` : localFile;
    const outputFps = () =>
      resolveOutputFps({ requested: requestedFps, sourceFps, speed: currentSpeed });
    // Stream info sent with every meta/reset. fps = output rate of this stream (frame n is at
    // n/fps s); fpsCap = what "source" resolves to at the current speed; sourceFps 0 = unknown.
    const webCodecsInfo = () => {
      const { fps, cap } = outputFps();
      return {
        transport: "webcodecs",
        videoCodec: webCodecsVideoParams(currentQuality, fps).codec,
        hasAudio,
        fps,
        fpsCap: cap,
        sourceFps,
        requestedFps
      };
    };

    function sendJson(payload) {
      if (!wsClosed && ws.readyState === 1) {
        try {
          ws.send(JSON.stringify(payload));
        } catch {
          // Ignore send errors
        }
      }
    }

    function scheduleHibernate() {
      clearHibernateTimer();
      const delayMs = isYouTube ? youtubeHibernateMs : localHibernateMs;
      if (!isPaused || wsClosed || isHibernated || !activeFfmpeg || !(delayMs > 0)) return;
      hibernateTimer = setTimeout(() => {
        hibernateTimer = null;
        if (!isPaused || wsClosed) return;
        isHibernated = true;
        killActiveFfmpeg();
        sendJson({ type: "hibernated", seekTime: currentSeek });
      }, delayMs);
      hibernateTimer.unref?.();
    }

    sendJson({
      type: "meta",
      isLive: false,
      duration,
      seekTime: currentSeek,
      speed: currentSpeed,
      quality: currentQuality,
      loop: loopEnabled,
      ...webCodecsInfo()
    });

    function doStream(streamUrl, isReset, extraOpts = {}) {
      const mySeq = ++streamSeq;
      clearHibernateTimer();
      isHibernated = false;
      lastPlayedSec = 0;
      killActiveFfmpeg();
      if (wsClosed) return;
      doStreamWebCodecs(streamUrl, isReset, { mySeq, ...extraOpts });
    }

    // WebCodecs variant of doStream: H.264 Annex-B (stdout) + PCM (fd 3) → binary frames.
    // Loop is client-driven here: the client may hold up to WC_MAX_AHEAD_SEC unplayed, so on
    // ffmpeg exit we always send "ended" and the client seeks to 0 when it really reaches the end.
    async function doStreamWebCodecs(
      streamUrl,
      isReset,
      { mySeq = streamSeq, forceRefresh = false, retriedRefresh = false } = {}
    ) {
      const spd = currentSpeed;
      let ytStreams = null;
      if (isYouTube) {
        try {
          ytStreams = await resolveYouTubeStreamUrls(youtubeId, currentQuality, {
            forceRefresh
          });
        } catch {
          ytStreams = null;
        }
        if (wsClosed || mySeq !== streamSeq) return;
        if (ytStreams) {
          if (ytStreams.duration > 0) duration = ytStreams.duration;
          hasAudio = ytStreams.hasAudio;
          if (ytStreams.fps > 0) sourceFps = ytStreams.fps;
        }
      }

      const fps = outputFps().fps;
      if (isReset || retriedRefresh) {
        sendJson({
          type: "reset",
          seekTime: currentSeek,
          duration,
          speed: spd,
          quality: currentQuality,
          paused: isPaused,
          loop: loopEnabled,
          ...webCodecsInfo()
        });
      } else {
        sendJson({ type: "status", message: "Starting WebCodecs stream..." });
      }

      try {
        const ffmpegBin = findFfmpegBinary();
        let ffmpeg;
        if (isYouTube && ytStreams && ytStreams.videoUrl) {
          const args = buildWebCodecsFfmpegArgs({
            input: ytStreams.videoUrl,
            audioInput: ytStreams.audioUrl,
            httpHeaders: formatFfmpegHeaders(ytStreams.headers),
            isNetwork: true,
            isShort,
            seek: currentSeek,
            speed: spd,
            quality: currentQuality,
            fps,
            hasAudio
          });
          ffmpeg = spawn(ffmpegBin, args, {
            windowsHide: true,
            stdio: hasAudio
              ? ["ignore", "pipe", "pipe", "pipe"]
              : ["ignore", "pipe", "pipe"]
          });
        } else if (isYouTube) {
          activeYtDlp = spawnYouTubeStream({
            videoId: youtubeId,
            seek: currentSeek,
            quality: currentQuality
          });
          const args = buildWebCodecsFfmpegArgs({
            input: "pipe:0",
            seek: 0,
            speed: spd,
            quality: currentQuality,
            fps,
            hasAudio: true
          });
          ffmpeg = spawn(ffmpegBin, args, {
            windowsHide: true,
            stdio: ["pipe", "pipe", "pipe", "pipe"]
          });
          activeYtDlp.stdout.pipe(ffmpeg.stdin);
          activeYtDlp.on("error", (err) => {
            sendJson({ type: "error", message: `YouTube stream error: ${err.message}` });
          });
        } else {
          const args = buildWebCodecsFfmpegArgs({
            input: streamUrl,
            seek: currentSeek,
            speed: spd,
            quality: currentQuality,
            fps,
            hasAudio
          });
          ffmpeg = spawn(ffmpegBin, args, {
            windowsHide: true,
            stdio: hasAudio
              ? ["ignore", "pipe", "pipe", "pipe"]
              : ["ignore", "pipe", "pipe"]
          });
        }
        activeFfmpeg = ffmpeg;

        const audioPipe = hasAudio ? ffmpeg.stdio[3] : null;
        const splitter = new AnnexBSplitter();
        const pcm = new PcmCoalescer(4096);
        const MAX_WS_BUFFER = 2 * 1024 * 1024;
        let frameIndex = 0;
        let keyframeSent = false;
        let producedMedia = false;
        let spawnErrored = false;
        let socketPaused = false; // ws.bufferedAmount backpressure
        let flowPaused = false; // too far ahead of the client's playback
        let playedSec = 0; // wall-clock playback estimate (excludes paused time)
        let lastTick = 0;

        const setPipesPaused = (paused) => {
          for (const pipe of [ffmpeg.stdout, audioPipe]) {
            if (!pipe) continue;
            try {
              if (paused) pipe.pause();
              else pipe.resume();
            } catch {
              // Ignore
            }
          }
        };
        const updatePipes = () =>
          setPipesPaused(socketPaused || flowPaused || (process.platform === "win32" && isPaused && keyframeSent));
        syncPipes = updatePipes;

        const sendBinary = (buf) => {
          if (wsClosed || activeFfmpeg !== ffmpeg || ws.readyState !== 1) return;
          ws.send(buf, { binary: true, compress: false });
          if (ws.bufferedAmount > MAX_WS_BUFFER && !socketPaused) {
            socketPaused = true;
            updatePipes();
          }
        };

        const sendAccessUnit = (au) => {
          producedMedia = true;
          sendBinary(packVideoMessage(au.data, au.keyframe, frameTimestampUs(frameIndex, fps)));
          frameIndex += 1;
          if (au.keyframe) keyframeSent = true;
          if (!lastTick) lastTick = Date.now();
          const aheadSec = frameIndex / fps - playedSec;
          if (!flowPaused && aheadSec > WC_MAX_AHEAD_SEC) {
            flowPaused = true;
            updatePipes();
          }
          // Seeking while paused: let one decodable frame through, then hold ffmpeg.
          if (isPaused && keyframeSent && !pauseHoldTimer) {
            pauseHoldTimer = setTimeout(() => {
              pauseHoldTimer = null;
              if (isPaused && activeFfmpeg === ffmpeg) {
                if (process.platform === "win32") {
                  setPipesPaused(true);
                } else {
                  try {
                    ffmpeg.kill("SIGSTOP");
                  } catch {
                    // Ignore
                  }
                  if (activeYtDlp) {
                    try {
                      activeYtDlp.kill("SIGSTOP");
                    } catch {
                      // Ignore
                    }
                  }
                }
                scheduleHibernate();
              }
            }, 30);
          }
        };

        ffmpeg.stdout.on("data", (chunk) => {
          if (wsClosed || activeFfmpeg !== ffmpeg) return;
          for (const au of splitter.push(chunk)) sendAccessUnit(au);
        });

        if (audioPipe) {
          audioPipe.on("data", (chunk) => {
            if (wsClosed || activeFfmpeg !== ffmpeg) return;
            const out = pcm.push(chunk);
            if (out) {
              producedMedia = true;
              sendBinary(packAudioMessage(out));
            }
          });
          audioPipe.on("error", () => {});
        }

        drainInterval = setInterval(() => {
          if (wsClosed || activeFfmpeg !== ffmpeg) {
            if (drainInterval) clearInterval(drainInterval);
            drainInterval = null;
            return;
          }
          const now = Date.now();
          if (lastTick) {
            if (!isPaused) {
              playedSec += (now - lastTick) / 1000;
              lastPlayedSec = playedSec;
            }
            lastTick = now;
          }
          let changed = false;
          if (socketPaused && ws.bufferedAmount < 512 * 1024) {
            socketPaused = false;
            changed = true;
          }
          if (flowPaused && frameIndex / fps - playedSec < WC_RESUME_AHEAD_SEC) {
            flowPaused = false;
            changed = true;
          }
          if (changed) updatePipes();
        }, 50);

        ffmpeg.stderr.on("data", () => {});

        ffmpeg.on("close", (code) => {
          if (drainInterval) {
            clearInterval(drainInterval);
            drainInterval = null;
          }
          if (wsClosed || activeFfmpeg !== ffmpeg) return;
          if (code === 0) {
            const lastAu = splitter.flush();
            if (lastAu) sendAccessUnit(lastAu);
            const lastPcm = pcm.flush();
            if (lastPcm) sendBinary(packAudioMessage(lastPcm));
            activeFfmpeg = null;
            clearHibernateTimer();
            isHibernated = false;
            pausedAt = 0;
            if (pauseHoldTimer) {
              clearTimeout(pauseHoldTimer);
              pauseHoldTimer = null;
            }
            currentSeek = duration > 0 ? duration : 0;
            isPaused = true;
            sendJson({ type: "ended", duration, loop: loopEnabled });
            return;
          }
          activeFfmpeg = null;
          // Cached YouTube CDN URLs can expire (HTTP 403); refresh once before giving up.
          if (
            isYouTube &&
            ytStreams &&
            ytStreams.videoUrl &&
            !producedMedia &&
            !retriedRefresh &&
            mySeq === streamSeq
          ) {
            invalidateYouTubeCache(youtubeId);
            doStreamWebCodecs(streamUrl, isReset, {
              mySeq,
              forceRefresh: true,
              retriedRefresh: true
            });
            return;
          }
          if (code !== null && !spawnErrored) {
            sendJson({ type: "status", message: `Stream ended (code ${code})` });
          }
          try {
            ws.close();
          } catch {
            // Ignore
          }
        });

        ffmpeg.on("error", (err) => {
          if (wsClosed || activeFfmpeg !== ffmpeg) return;
          spawnErrored = true;
          sendJson({
            type: "error",
            message: (err?.message || "ffmpeg error").slice(0, 100)
          });
        });
      } catch (err) {
        sendJson({
          type: "error",
          message: (err?.message || "spawn error").slice(0, 100)
        });
        try {
          ws.close();
        } catch {
          // Ignore
        }
      }
    }

    doStream(streamSource, false);

    ws.on("message", (raw) => {
      if (wsClosed) return;
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!msg || !msg.type) return;

      if (msg.type === "ping") {
        sendJson({ type: "pong", id: msg.id ?? null });
      } else if (msg.type === "pause") {
        const wasPaused = isPaused;
        isPaused = true;
        if (!pausedAt) pausedAt = Date.now();
        if (
          msg.currentTime !== undefined &&
          msg.currentTime !== null &&
          Number.isFinite(Number(msg.currentTime))
        ) {
          currentSeek = clampSeekTime(msg.currentTime, duration);
        } else if (!wasPaused && activeFfmpeg) {
          currentSeek = resolveResumeSeek({
            currentSeek,
            playedSec: lastPlayedSec,
            speed: currentSpeed,
            duration
          });
        }
        if (pauseHoldTimer) {
          clearTimeout(pauseHoldTimer);
          pauseHoldTimer = null;
        }
        if (process.platform === "win32") {
          if (syncPipes) {
            syncPipes();
          } else {
            try {
              activeFfmpeg?.stdout?.pause();
              activeFfmpeg?.stdio?.[3]?.pause();
            } catch {
              // Ignore
            }
          }
        } else {
          if (activeFfmpeg) {
            try {
              activeFfmpeg.kill("SIGSTOP");
            } catch {
              // Ignore
            }
          }
          if (activeYtDlp) {
            try {
              activeYtDlp.kill("SIGSTOP");
            } catch {
              // Ignore
            }
          }
        }
        scheduleHibernate();
      } else if (msg.type === "resume") {
        clearHibernateTimer();
        const pauseDurationMs = pausedAt ? Date.now() - pausedAt : 0;
        pausedAt = 0;
        const wasHibernated = isHibernated;
        isHibernated = false;
        isPaused = false;
        if (pauseHoldTimer) {
          clearTimeout(pauseHoldTimer);
          pauseHoldTimer = null;
        }
        if (
          msg.currentTime !== undefined &&
          msg.currentTime !== null &&
          Number.isFinite(Number(msg.currentTime))
        ) {
          currentSeek = clampSeekTime(msg.currentTime, duration);
        }
        if (!wasHibernated && activeFfmpeg) {
          if (process.platform === "win32") {
            if (syncPipes) {
              syncPipes();
            } else {
              try {
                activeFfmpeg.stdout?.resume();
                activeFfmpeg.stdio?.[3]?.resume();
              } catch {
                // Ignore
              }
            }
          } else {
            try {
              activeFfmpeg.kill("SIGCONT");
            } catch {
              // Ignore
            }
            if (activeYtDlp) {
              try {
                activeYtDlp.kill("SIGCONT");
              } catch {
                // Ignore
              }
            }
          }
        } else {
          if (duration > 0 && currentSeek >= duration - 0.5) {
            currentSeek = 0;
          }
          const forceRefresh =
            isYouTube &&
            shouldForceRefreshYouTubeOnResume(pauseDurationMs, youtubeForceRefreshPauseMs);
          if (forceRefresh) invalidateYouTubeCache(youtubeId);
          doStream(streamSource, true, { forceRefresh });
        }
      } else if (msg.type === "seek") {
        let target = parseFloat(msg.time);
        if (!Number.isFinite(target)) return;
        currentSeek = clampSeekTime(target, duration);
        doStream(streamSource, true);
      } else if (msg.type === "speed") {
        const spd = parseFloat(msg.speed);
        if (!Number.isFinite(spd)) return;
        currentSpeed = Math.max(0.25, Math.min(2.0, spd));
        if (Number.isFinite(msg.currentTime)) {
          currentSeek = clampSeekTime(msg.currentTime, duration);
        }
        doStream(streamSource, true);
      } else if (msg.type === "quality") {
        const q = parseInt(msg.quality, 10);
        if (!qualMap[q]) return;
        currentQuality = q;
        if (Number.isFinite(msg.currentTime)) {
          currentSeek = clampSeekTime(msg.currentTime, duration);
        }
        doStream(streamSource, true);
      } else if (msg.type === "fps") {
        // "source" | number; restarts encoding at currentTime like "quality".
        if (msg.fps !== "source" && !Number.isFinite(Number(msg.fps))) return;
        requestedFps = normalizeFpsRequest(msg.fps);
        if (Number.isFinite(msg.currentTime)) {
          currentSeek = clampSeekTime(msg.currentTime, duration);
        }
        doStream(streamSource, true);
      } else if (msg.type === "loop") {
        loopEnabled = Boolean(msg.loop);
      }
    });
  });

  return wss;
}
