// WebCodecs Drive mode: server pieces (server/webcodecs-stream.js) and the client's pure helpers
// (src/components/webcodecs/{protocol,scheduler}.js). No ffmpeg, no browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AnnexBSplitter,
  PcmCoalescer,
  WC_YT_FORCE_REFRESH_PAUSE_MS,
  buildAtempoChain,
  buildWebCodecsFfmpegArgs,
  clampSeekTime,
  ffmpegFpsArg,
  frameTimestampUs,
  h264LevelFor,
  normalizeFpsRequest,
  packAudioMessage,
  packVideoMessage,
  parseFrameRate,
  pickSourceFps,
  resolveOutputFps,
  resolveResumeSeek,
  scaledBitrateKbps,
  shouldForceRefreshYouTubeOnResume,
  webCodecsVideoParams
} from "../server/webcodecs-stream.js";
import {
  MAX_AUTO_RECOVERIES,
  RESUME_PING_TIMEOUT_MS,
  RESUME_STALL_TIMEOUT_MS,
  autoRecoveryDelayMs,
  checkResumeWatchdog,
  clampResumeTime,
  classifyDisconnect,
  shouldRebuildOnResume
} from "../src/components/webcodecs/pauseRecovery.js";
import {
  AUTO_FPS_TUNING,
  autoFpsLadder,
  classifyHealthSample,
  createAutoFpsState,
  restartAutoFpsWarmup,
  stepAutoFps
} from "../src/components/webcodecs/autoFps.js";
import {
  HANDOFF_END_MARGIN_SEC,
  backgroundHandoffNeeded,
  clampVolume,
  resumePosition,
  shouldHandOff
} from "../src/components/webcodecs/backgroundHandoff.js";
import {
  DEFAULT_FPS_SETTING,
  formatFps,
  parseFpsSetting
} from "../src/components/webcodecs/playerUtils.js";
import {
  WC_CODEC_BY_QUALITY,
  codecForQuality,
  frameDurationUs,
  isWebCodecsSupported,
  parseBinaryMessage,
  pcm16leToFloat32
} from "../src/components/webcodecs/protocol.js";
import {
  bufferedAheadSec,
  findCatchUpKeyframe,
  isPresentationBehind,
  mediaTimeFromStream,
  selectDueFrame
} from "../src/components/webcodecs/scheduler.js";

const SC4 = [0, 0, 0, 1];
const SC3 = [0, 0, 1];
const nal = (type, payload = [0xaa, 0xbb], sc = SC4) => [...sc, type, ...payload];
const aud = (sc = SC4) => nal(0x09, [0xf0], sc);

function concatBytes(...parts) {
  return Buffer.from(parts.flat());
}

test("AnnexBSplitter: splits on AUD, flags IDR AUs, keeps trailing AU for flush()", () => {
  const au1 = concatBytes(aud(), nal(0x67), nal(0x68), nal(0x65, [1, 2, 3])); // SPS PPS IDR
  const au2 = concatBytes(aud(SC3), nal(0x41, [4, 5], SC3)); // non-IDR slice, 3-byte codes
  const au3 = concatBytes(aud(), nal(0x41, [6]));
  const stream = Buffer.concat([au1, au2, au3]);

  const s = new AnnexBSplitter();
  const out = s.push(stream);
  assert.equal(out.length, 2);
  assert.deepEqual(Buffer.from(out[0].data), au1);
  assert.equal(out[0].keyframe, true);
  assert.deepEqual(Buffer.from(out[1].data), au2);
  assert.equal(out[1].keyframe, false);
  const last = s.flush();
  assert.deepEqual(Buffer.from(last.data), au3);
  assert.equal(last.keyframe, false);
  assert.equal(s.flush(), null);
});

test("AnnexBSplitter: byte-at-a-time input gives the same AUs; junk before first AUD dropped", () => {
  const au1 = concatBytes(aud(), nal(0x65, [9, 9, 9]));
  const au2 = concatBytes(aud(), nal(0x41, [7]));
  const stream = Buffer.concat([Buffer.from([0x12, 0x34, 0, 0, 1, 0x41, 0x55]), au1, au2, au1]);
  const s = new AnnexBSplitter();
  const out = [];
  for (const b of stream) out.push(...s.push(Buffer.from([b])));
  const tail = s.flush();
  const aus = [...out, tail];
  assert.equal(aus.length, 3);
  // The 4-byte start code's leading zero lands at the end of the junk / previous AU split point.
  assert.deepEqual(Buffer.from(aus[0].data), au1);
  assert.deepEqual(Buffer.from(aus[1].data), au2);
  assert.deepEqual(Buffer.from(aus[2].data), au1);
  assert.deepEqual(aus.map((a) => a.keyframe), [true, false, true]);
});

test("PcmCoalescer: emits whole samples once minBytes reached, flush drops a lone odd byte", () => {
  const c = new PcmCoalescer(8);
  assert.equal(c.push(Buffer.from([1, 2, 3])), null);
  const out = c.push(Buffer.from([4, 5, 6, 7, 8, 9]));
  assert.deepEqual([...out], [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(c.length, 1);
  assert.equal(c.flush(), null);
  c.push(Buffer.from([1, 2, 3]));
  assert.deepEqual([...c.flush()], [1, 2]);
});

test("video/audio messages round-trip through the client parser", () => {
  const au = Buffer.from([0, 0, 0, 1, 9, 0xf0, 0, 0, 0, 1, 0x65, 1]);
  const ts = frameTimestampUs(123456789); // > 2^32 µs
  const v = parseBinaryMessage(new Uint8Array(packVideoMessage(au, true, ts)));
  assert.equal(v.kind, "video");
  assert.equal(v.keyframe, true);
  assert.equal(v.timestampUs, ts);
  assert.deepEqual(Buffer.from(v.data), au);

  const delta = parseBinaryMessage(packVideoMessage(au, false, 33333));
  assert.equal(delta.keyframe, false);
  assert.equal(delta.timestampUs, 33333);

  const pcm = Buffer.alloc(6);
  pcm.writeInt16LE(16384, 0);
  pcm.writeInt16LE(-32768, 2);
  pcm.writeInt16LE(0, 4);
  const packed = packAudioMessage(pcm);
  // Copy into a fresh ArrayBuffer like a browser WebSocket would deliver.
  const ab = packed.buffer.slice(packed.byteOffset, packed.byteOffset + packed.length);
  const a = parseBinaryMessage(ab);
  assert.equal(a.kind, "audio");
  assert.deepEqual([...a.samples], [0.5, -1, 0]);

  assert.equal(parseBinaryMessage(new Uint8Array([7, 1, 2])), null);
  assert.equal(parseBinaryMessage(new Uint8Array([4, 1, 0])), null);
});

test("frame timestamps step by 1e6/30 µs", () => {
  assert.equal(frameTimestampUs(0), 0);
  assert.equal(frameTimestampUs(1), 33333);
  assert.equal(frameTimestampUs(30), 1000000);
  assert.equal(frameTimestampUs(3), 100000);
});

test("pcm16leToFloat32 handles unaligned views", () => {
  const raw = new Uint8Array([2, 0x00, 0x40, 0xff, 0x7f]);
  assert.deepEqual([...pcm16leToFloat32(raw.subarray(1))], [0.5, 32767 / 32768]);
});

test("codec strings: client fallback table matches the server's per-quality params", () => {
  for (const q of [360, 480, 720, 1080]) {
    assert.equal(codecForQuality(q), webCodecsVideoParams(q).codec);
    assert.equal(WC_CODEC_BY_QUALITY[q], webCodecsVideoParams(q).codec);
  }
  assert.equal(codecForQuality(1080), "avc1.42E028");
  assert.equal(webCodecsVideoParams(1080).level, "4.0");
  assert.equal(codecForQuality(720), "avc1.42E01F");
  assert.equal(codecForQuality(999), "avc1.42E01F");
});

test("isWebCodecsSupported needs VideoDecoder and EncodedVideoChunk", () => {
  assert.equal(isWebCodecsSupported(undefined), false);
  assert.equal(isWebCodecsSupported({}), false);
  assert.equal(isWebCodecsSupported({ VideoDecoder() {} }), false);
  assert.equal(isWebCodecsSupported({ VideoDecoder() {}, EncodedVideoChunk() {} }), true);
});

test("buildAtempoChain splits speeds below 0.5", () => {
  assert.deepEqual(buildAtempoChain(1), []);
  assert.deepEqual(buildAtempoChain(1.5), ["atempo=1.5"]);
  assert.deepEqual(buildAtempoChain(0.25), ["atempo=0.5", "atempo=0.5"]);
  assert.deepEqual(buildAtempoChain(2), ["atempo=2"]);
});

test("buildWebCodecsFfmpegArgs: H.264 baseline Annex-B on pipe:1, PCM on pipe:3", () => {
  const args = buildWebCodecsFfmpegArgs({ input: "/v/a.mp4", seek: 12.5, speed: 1.5, quality: 1080 });
  const at = (flag, from = 0) => args[args.indexOf(flag, from) + 1];
  assert.equal(at("-ss"), "12.500");
  assert.equal(at("-i"), "/v/a.mp4");
  assert.equal(at("-c:v"), "libx264");
  assert.equal(at("-profile:v"), "baseline");
  assert.equal(at("-level:v"), "4.0");
  assert.equal(at("-bf"), "0");
  assert.equal(at("-aud"), "1");
  assert.match(at("-vf"), /^setpts=PTS\/1\.5,fps=30:start_time=0,scale=1920:1080:/);
  assert.ok(args.includes("pipe:1"));
  assert.equal(args[args.indexOf("pipe:1") - 1], "h264");
  assert.equal(at("-af"), "atempo=1.5,aresample=44100:async=1000:first_pts=0");
  assert.equal(at("-ac"), "1");
  assert.equal(at("-ar"), "44100");
  assert.equal(args[args.length - 1], "pipe:3");
  assert.equal(args[args.length - 2], "s16le");

  const noAudio = buildWebCodecsFfmpegArgs({ input: "x", hasAudio: false });
  assert.ok(!noAudio.includes("pipe:3"));
  assert.ok(!noAudio.includes("-ss"));
  assert.equal(noAudio[noAudio.indexOf("-level:v") + 1], "3.1");
});

test("buildWebCodecsFfmpegArgs: dual network inputs get symmetric -ss, headers, reconnect, and 1:a:0 map", () => {
  const args = buildWebCodecsFfmpegArgs({
    input: "https://cdn/video.webm",
    audioInput: "https://cdn/audio.webm",
    httpHeaders: "User-Agent: Test\r\n",
    isNetwork: true,
    seek: 60.5,
    speed: 1.25,
    quality: 720,
    fps: 30,
    hasAudio: true
  });
  const firstInputIdx = args.indexOf("-i");
  const secondInputIdx = args.indexOf("-i", firstInputIdx + 1);
  assert.ok(firstInputIdx > 0 && secondInputIdx > firstInputIdx);
  assert.equal(args[firstInputIdx + 1], "https://cdn/video.webm");
  assert.equal(args[secondInputIdx + 1], "https://cdn/audio.webm");

  const firstSs = args.indexOf("-ss");
  const secondSs = args.indexOf("-ss", firstInputIdx);
  assert.ok(firstSs >= 0 && firstSs < firstInputIdx);
  assert.ok(secondSs > firstInputIdx && secondSs < secondInputIdx);
  assert.equal(args[firstSs + 1], "60.500");
  assert.equal(args[secondSs + 1], "60.500");

  assert.equal(args[args.indexOf("-headers") + 1], "User-Agent: Test\r\n");
  assert.equal(args[args.indexOf("-headers", firstInputIdx) + 1], "User-Agent: Test\r\n");
  assert.ok(args.includes("-reconnect"));
  assert.equal(args[args.indexOf("-map") + 1], "0:v:0");
  assert.equal(args[args.indexOf("-map", args.indexOf("-map") + 1) + 1], "1:a:0");

  // Shorts fast-start mode uses superfast preset, tighter probe limits, and 1s GOP
  const shortArgs = buildWebCodecsFfmpegArgs({
    input: "https://cdn/short.webm",
    isNetwork: true,
    isShort: true,
    quality: 480,
    fps: 30,
    hasAudio: true
  });
  assert.equal(shortArgs[shortArgs.indexOf("-preset") + 1], "superfast");
  assert.equal(shortArgs[shortArgs.indexOf("-probesize") + 1], "32768");
  assert.equal(shortArgs[shortArgs.indexOf("-analyzeduration") + 1], "250000");
  assert.equal(shortArgs[shortArgs.indexOf("-g") + 1], "30");
});

test("selectDueFrame picks the newest due frame; -1 when all are in the future", () => {
  const ts = [0, 33333, 66667, 100000];
  assert.equal(selectDueFrame(ts, -10000, 0), -1);
  assert.equal(selectDueFrame(ts, 0, 0), 0);
  assert.equal(selectDueFrame(ts, 50000, 0), 1);
  assert.equal(selectDueFrame(ts, 50000, 16667), 2);
  assert.equal(selectDueFrame(ts, 5e6, 0), 3);
  assert.equal(selectDueFrame([], 5e6, 0), -1);
});

test("findCatchUpKeyframe / isPresentationBehind", () => {
  const chunks = [
    { timestampUs: 0, keyframe: true },
    { timestampUs: 1e6, keyframe: false },
    { timestampUs: 2e6, keyframe: true },
    { timestampUs: 3e6, keyframe: false },
    { timestampUs: 4e6, keyframe: true }
  ];
  assert.equal(findCatchUpKeyframe(chunks, 3.5e6), 2);
  assert.equal(findCatchUpKeyframe(chunks, 10e6), 4);
  assert.equal(findCatchUpKeyframe(chunks.slice(1, 2), 10e6), -1);
  assert.equal(isPresentationBehind(5e6, 2e6), true);
  assert.equal(isPresentationBehind(4e6, 2e6), false);
  assert.equal(isPresentationBehind(4e6, -1), false);
});

test("bufferedAheadSec and mediaTimeFromStream", () => {
  assert.equal(bufferedAheadSec({ clockSec: 1, videoEndSec: 3, audioEndSec: 1.5, hasAudio: true }), 0.5);
  assert.equal(bufferedAheadSec({ clockSec: 1, videoEndSec: 3, audioEndSec: 1.5, hasAudio: false }), 2);
  assert.equal(bufferedAheadSec({ clockSec: 5, videoEndSec: 3, audioEndSec: 9, hasAudio: true }), 0);
  assert.equal(mediaTimeFromStream(10, 2, 1.5), 13);
  assert.equal(mediaTimeFromStream(10, -1, 1), 10);
  assert.equal(mediaTimeFromStream(10, 100, 1, 50), 50);
});

test("frame timestamps follow the stream fps (NTSC rates included)", () => {
  assert.equal(frameTimestampUs(60, 60), 1000000);
  assert.equal(frameTimestampUs(1, 60), 16667);
  assert.equal(frameTimestampUs(24, 24), 1000000);
  assert.equal(frameTimestampUs(30000, 30000 / 1001), 1001000000);
  assert.equal(frameTimestampUs(5, 0), frameTimestampUs(5)); // unknown → 30
  assert.equal(frameDurationUs(60), 1e6 / 60);
  assert.equal(frameDurationUs(0), 1e6 / 30);
});

test("parseFrameRate / pickSourceFps", () => {
  assert.equal(parseFrameRate("30000/1001"), 30000 / 1001);
  assert.equal(parseFrameRate("25/1"), 25);
  assert.equal(parseFrameRate("0/0"), 0);
  assert.equal(parseFrameRate(""), 0);
  assert.equal(parseFrameRate("garbage"), 0);
  assert.equal(pickSourceFps("24000/1001", "24000/1001"), 24000 / 1001);
  assert.equal(pickSourceFps("0/0", "60/1"), 60); // avg missing → r_frame_rate
  assert.equal(pickSourceFps("", "90000/1"), 0); // timebase nonsense
});

test("resolveOutputFps never exceeds the source content rate or 60", () => {
  const r = (requested, sourceFps, speed = 1) => resolveOutputFps({ requested, sourceFps, speed });
  assert.deepEqual(r("source", 24), { fps: 24, cap: 24 });
  assert.deepEqual(r("source", 120), { fps: 60, cap: 60 });
  assert.equal(r(60, 30000 / 1001).fps, 29.97003);
  assert.equal(r(30, 60).fps, 30);
  assert.equal(r(24, 60).fps, 24);
  assert.equal(r(60, 25).fps, 25);
  // Speed scales the content rate (setpts runs before the fps filter).
  assert.deepEqual(r("source", 30, 2), { fps: 60, cap: 60 });
  assert.deepEqual(r("source", 30, 0.5), { fps: 15, cap: 15 });
  assert.equal(r(30, 30, 0.5).fps, 15);
  // Unknown source: "source" → 30 (old behaviour), numbers are capped at 60 only.
  assert.deepEqual(r("source", 0), { fps: 30, cap: 30 });
  assert.equal(r(60, 0).fps, 60);
  assert.equal(r(500, 0).fps, 60);
  assert.equal(normalizeFpsRequest("auto"), "source");
  assert.equal(normalizeFpsRequest(null), "source");
  assert.equal(normalizeFpsRequest("abc"), "source");
  assert.equal(normalizeFpsRequest("24"), 24);
  assert.equal(normalizeFpsRequest(1), 5);
});

test("ffmpegFpsArg: integers stay integers, NTSC rates become N/1001", () => {
  assert.equal(ffmpegFpsArg(30), "30");
  assert.equal(ffmpegFpsArg(30000 / 1001), "30000/1001");
  assert.equal(ffmpegFpsArg(29.97003), "30000/1001");
  assert.equal(ffmpegFpsArg(24000 / 1001), "24000/1001");
  assert.equal(ffmpegFpsArg(12000 / 1001), "12000/1001");
  assert.equal(ffmpegFpsArg(12.5), "12.5");
  assert.equal(ffmpegFpsArg(37.5), "37.5");
});

test("H.264 level follows macroblock rate; client codec fallback agrees with the server", () => {
  assert.equal(h264LevelFor(1280, 720, 30).level, "3.1");
  assert.equal(h264LevelFor(1280, 720, 60).level, "3.2");
  assert.equal(h264LevelFor(1920, 1080, 30).level, "4.0");
  assert.equal(h264LevelFor(1920, 1080, 60).level, "4.2");
  assert.equal(h264LevelFor(854, 480, 60).level, "3.1");
  for (const q of [360, 480, 720, 1080]) {
    for (const fps of [12, 24, 30000 / 1001, 30, 50, 60]) {
      assert.equal(codecForQuality(q, fps), webCodecsVideoParams(q, fps).codec, `${q}p${fps}`);
    }
  }
  assert.equal(webCodecsVideoParams(1080, 60).codec, "avc1.42E02A");
  assert.equal(webCodecsVideoParams(720, 60).codec, "avc1.42E020");
  assert.equal(scaledBitrateKbps(2200, 30), 2200);
  assert.ok(scaledBitrateKbps(2200, 60) > 3000 && scaledBitrateKbps(2200, 60) < 3500);
  assert.ok(scaledBitrateKbps(2200, 24) < 2200);
});

test("buildWebCodecsFfmpegArgs: fps drives the fps filter, GOP, level and bitrate", () => {
  const args = buildWebCodecsFfmpegArgs({ input: "x", quality: 720, fps: 60 });
  const at = (flag) => args[args.indexOf(flag) + 1];
  assert.match(at("-vf"), /^fps=60:start_time=0,scale=1280:720:/);
  assert.equal(at("-g"), "120");
  assert.equal(at("-level:v"), "3.2");
  assert.equal(at("-b:v"), `${scaledBitrateKbps(2200, 60)}k`);
  const ntsc = buildWebCodecsFfmpegArgs({ input: "x", fps: 24000 / 1001 });
  assert.match(ntsc[ntsc.indexOf("-vf") + 1], /^fps=24000\/1001:start_time=0,/);
  assert.equal(ntsc[ntsc.indexOf("-g") + 1], "48");
});

test("autoFpsLadder halves down to ~12 fps", () => {
  assert.deepEqual(autoFpsLadder(60), [60, 30, 15]);
  assert.deepEqual(autoFpsLadder(30), [30, 15]);
  assert.deepEqual(autoFpsLadder(24), [24, 12]);
  assert.deepEqual(autoFpsLadder(50), [50, 25, 12.5]);
  assert.deepEqual(autoFpsLadder(15), [15]);
  assert.deepEqual(autoFpsLadder(0), [30, 15]);
  const ntsc = autoFpsLadder(60000 / 1001);
  assert.equal(ntsc.length, 3);
  assert.equal(ffmpegFpsArg(ntsc[1]), "30000/1001");
});

const healthy = {
  active: true,
  dtSec: 1,
  presented: 30,
  late: 0,
  decodeQueue: 1,
  aheadSec: 20,
  arrivalRate: 0,
  underruns: 0,
  catchUps: 0,
  ended: false
};
const lagging = { ...healthy, presented: 20, late: 10 };

test("classifyHealthSample", () => {
  assert.equal(classifyHealthSample({ ...healthy, active: false }), "skip");
  assert.equal(classifyHealthSample(healthy), "good");
  assert.equal(classifyHealthSample(lagging), "bad");
  assert.equal(classifyHealthSample({ ...healthy, presented: 2, late: 3 }), "good"); // too few frames
  assert.equal(classifyHealthSample({ ...healthy, underruns: 1 }), "bad");
  assert.equal(classifyHealthSample({ ...healthy, catchUps: 1 }), "bad");
  assert.equal(classifyHealthSample({ ...healthy, decodeQueue: 20 }), "bad");
  // Arriving slower than real time with little buffered: the pipe can't keep up.
  assert.equal(classifyHealthSample({ ...healthy, aheadSec: 2, arrivalRate: 0.6 }), "bad");
  assert.equal(classifyHealthSample({ ...healthy, aheadSec: 2, arrivalRate: 0.6, ended: true }), "good");
  // Not starving, but no clear headroom either.
  assert.equal(classifyHealthSample({ ...healthy, aheadSec: 5, arrivalRate: 1 }), "neutral");
  assert.equal(classifyHealthSample({ ...healthy, aheadSec: 5, arrivalRate: 1.5 }), "good");
});

function run(state, samples, levels) {
  const actions = [];
  for (const sample of samples) {
    const res = stepAutoFps(state, sample, levels);
    state = res.state;
    if (res.action) actions.push(res.action);
  }
  return { state, actions };
}
const times = (n, sample) => Array.from({ length: n }, () => sample);

test("stepAutoFps: warm-up, sustained trouble steps down, isolated bad seconds don't", () => {
  const t = AUTO_FPS_TUNING;
  // Bad seconds inside the warm-up are ignored.
  let r = run(createAutoFpsState(), times(t.warmupSec, lagging), 3);
  assert.deepEqual(r.actions, []);
  // After warm-up: 3 bad seconds in a row → down.
  r = run(r.state, times(t.badWindows, lagging), 3);
  assert.deepEqual(r.actions, ["down"]);
  assert.equal(r.state.level, 1);
  // Alternating bad/good never steps down.
  const s = { ...createAutoFpsState(), activeSec: 100 };
  r = run(s, [lagging, healthy, lagging, healthy, lagging, lagging, healthy, lagging], 3);
  assert.deepEqual(r.actions, []);
  // Skipped samples (paused/hidden) don't count toward anything.
  r = run(s, times(50, { ...lagging, active: false }), 3);
  assert.deepEqual(r.actions, []);
  // Bottom of the ladder: no further down.
  r = run({ ...s, level: 2 }, times(10, lagging), 3);
  assert.deepEqual(r.actions, []);
});

test("stepAutoFps: steps up after sustained headroom, backs off when a step up fails", () => {
  const t = AUTO_FPS_TUNING;
  const startDown = { ...createAutoFpsState(), level: 1 };
  let r = run(startDown, times(t.warmupSec + t.upAfterSec, healthy), 3);
  assert.deepEqual(r.actions, ["up"]);
  assert.equal(r.state.level, 0);
  // The step up fails quickly → down again and the next up waits twice as long.
  r = run(r.state, times(t.warmupSec + t.badWindows, lagging), 3);
  assert.deepEqual(r.actions, ["down"]);
  assert.equal(r.state.upAfterSec, t.upAfterSec * 2);
  let r2 = run(r.state, times(t.warmupSec + t.upAfterSec, healthy), 3);
  assert.deepEqual(r2.actions, []);
  r2 = run(r2.state, times(t.upAfterSec, healthy), 3);
  assert.deepEqual(r2.actions, ["up"]);
  // Surviving the failure window resets the wait.
  r2 = run(r2.state, times(t.failedUpWindowSec, healthy), 3);
  assert.equal(r2.state.upAfterSec, t.upAfterSec);
  // Neutral seconds neither step up nor down.
  const neutral = { ...healthy, aheadSec: 5, arrivalRate: 1 };
  r = run(startDown, times(200, neutral), 3);
  assert.deepEqual(r.actions, []);
  // A restart re-enters warm-up.
  assert.equal(restartAutoFpsWarmup({ ...startDown, activeSec: 50, badStreak: 2 }).activeSec, 0);
});

test("fps setting parsing and labels", () => {
  assert.equal(parseFpsSetting(null), 30);
  assert.equal(parseFpsSetting(null), DEFAULT_FPS_SETTING);
  assert.equal(parseFpsSetting(""), 30);
  assert.equal(parseFpsSetting("auto"), "auto");
  assert.equal(parseFpsSetting("24"), 24);
  assert.equal(parseFpsSetting("source"), "source");
  assert.equal(parseFpsSetting("30"), 30);
  assert.equal(parseFpsSetting("45"), 30);
  assert.equal(formatFps(30), "30");
  assert.equal(formatFps(30000 / 1001), "29.97");
  assert.equal(formatFps(0), "");
});

test("background handoff: when to hand off", () => {
  const base = { hidden: true, playing: true, ended: false, unlocked: true, supported: true };
  assert.equal(shouldHandOff(base), true);
  assert.equal(shouldHandOff({ ...base, hidden: false }), false);
  assert.equal(shouldHandOff({ ...base, playing: false }), false);
  assert.equal(shouldHandOff({ ...base, ended: true }), false);
  assert.equal(shouldHandOff({ ...base, unlocked: false }), false);
  assert.equal(shouldHandOff({ ...base, supported: false }), false);
  assert.equal(shouldHandOff({ ...base, muted: true }), false);
  assert.equal(shouldHandOff({ ...base, muted: false }), true);
  // Nothing left to play near the end; unknown duration doesn't block.
  assert.equal(shouldHandOff({ ...base, timeSec: 99.8, durationSec: 100 }), false);
  assert.equal(shouldHandOff({ ...base, timeSec: 100 - HANDOFF_END_MARGIN_SEC - 1, durationSec: 100 }), true);
  assert.equal(shouldHandOff({ ...base, timeSec: 500, durationSec: 0 }), true);
});

test("background handoff: resume position and volume clamp", () => {
  assert.equal(resumePosition({ audioTimeSec: 42.5, durationSec: 100, ended: false }), 42.5);
  assert.equal(resumePosition({ audioTimeSec: 120, durationSec: 100, ended: false }), 100);
  assert.equal(resumePosition({ audioTimeSec: 10, durationSec: 100, ended: true }), 100);
  assert.equal(resumePosition({ audioTimeSec: -3, durationSec: 100, ended: false }), 0);
  assert.equal(resumePosition({ audioTimeSec: NaN, durationSec: 100, ended: false }), 0);
  assert.equal(resumePosition({ audioTimeSec: 250, durationSec: 0, ended: false }), 250);
  assert.equal(resumePosition({ audioTimeSec: 250, durationSec: 0, ended: true }), 250);
  assert.equal(clampVolume(0.4), 0.4);
  assert.equal(clampVolume(2.5), 1);
  assert.equal(clampVolume(-1), 0);
  assert.equal(clampVolume(undefined), 1);
  assert.equal(clampVolume("0.5"), 0.5);
});

test("background handoff: only needed on touch-first mobile", () => {
  const iphone =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
  const ipadDesktopUa =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
  const android =
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36";
  const winChrome =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
  const tesla =
    "Mozilla/5.0 (X11; GNU/Linux) AppleWebKit/537.36 (KHTML, like Gecko) Chromium/130.0 Chrome/130.0 Safari/537.36 Tesla/2024.44";
  assert.equal(backgroundHandoffNeeded({ coarsePointer: true, maxTouchPoints: 5, ua: iphone }), true);
  // iPadOS requesting the desktop site: Mac UA but touch points.
  assert.equal(backgroundHandoffNeeded({ coarsePointer: true, maxTouchPoints: 5, ua: ipadDesktopUa }), true);
  assert.equal(backgroundHandoffNeeded({ coarsePointer: false, maxTouchPoints: 0, ua: ipadDesktopUa }), false);
  assert.equal(backgroundHandoffNeeded({ coarsePointer: true, maxTouchPoints: 5, ua: android }), true);
  assert.equal(backgroundHandoffNeeded({ coarsePointer: false, maxTouchPoints: 0, ua: winChrome }), false);
  // Touchscreen laptop: touch points but a desktop UA.
  assert.equal(backgroundHandoffNeeded({ coarsePointer: true, maxTouchPoints: 10, ua: winChrome }), false);
  assert.equal(backgroundHandoffNeeded({ coarsePointer: true, maxTouchPoints: 10, ua: tesla }), false);
  assert.equal(backgroundHandoffNeeded({ coarsePointer: true, maxTouchPoints: 5, ua: "Foo Mobile Browser" }), true);
  assert.equal(backgroundHandoffNeeded(), false);
});

test("server pause-resume helpers: clampSeekTime, resolveResumeSeek, YouTube refresh threshold", () => {
  assert.equal(clampSeekTime(42.5, 100), 42.5);
  assert.equal(clampSeekTime(150, 100), 99.9);
  assert.equal(clampSeekTime(-5, 100), 0);
  assert.equal(clampSeekTime(NaN, 100), 0);
  assert.equal(clampSeekTime(250, 0), 250);

  // Explicit client currentTime wins (including explicit 0).
  assert.equal(
    resolveResumeSeek({ requestedTime: 84.2, currentSeek: 10, playedSec: 20, speed: 1.5, duration: 200 }),
    84.2
  );
  assert.equal(
    resolveResumeSeek({ requestedTime: 0, currentSeek: 50, playedSec: 10, speed: 1, duration: 200 }),
    0
  );
  // Missing client currentTime falls back to currentSeek + playedSec * speed.
  assert.equal(
    resolveResumeSeek({ currentSeek: 10, playedSec: 20, speed: 1.5, duration: 200 }),
    40
  );
  assert.equal(
    resolveResumeSeek({ currentSeek: 190, playedSec: 30, speed: 1, duration: 200 }),
    199.9
  );

  assert.equal(shouldForceRefreshYouTubeOnResume(10_000), false);
  assert.equal(shouldForceRefreshYouTubeOnResume(WC_YT_FORCE_REFRESH_PAUSE_MS), true);
  assert.equal(shouldForceRefreshYouTubeOnResume(WC_YT_FORCE_REFRESH_PAUSE_MS + 1), true);
});

test("client pauseRecovery: shouldRebuildOnResume and clampResumeTime", () => {
  assert.equal(clampResumeTime(12.3, 60), 12.3);
  assert.equal(clampResumeTime(99, 60), 59.9);
  assert.equal(clampResumeTime(-2, 60), 0);
  assert.equal(clampResumeTime("bad", 60), 0);

  assert.equal(shouldRebuildOnResume({ connected: true, decoderState: "configured", audioState: "running" }), false);
  assert.equal(shouldRebuildOnResume({ connected: true, decoderState: "configured", audioState: "suspended" }), false);
  assert.equal(shouldRebuildOnResume({ connected: false, decoderState: "configured", audioState: "running" }), true);
  assert.equal(shouldRebuildOnResume({ connected: true, fatalError: "boom", decoderState: "configured" }), true);
  assert.equal(shouldRebuildOnResume({ connected: true, decoderState: "closed", audioState: "running" }), true);
  assert.equal(shouldRebuildOnResume({ connected: true, decoderState: "none", audioState: "running" }), true);
  assert.equal(shouldRebuildOnResume({ connected: true, decoderState: "configured", audioState: "closed", hasAudio: true }), true);
  assert.equal(shouldRebuildOnResume({ connected: true, decoderState: "configured", audioState: "closed", hasAudio: false }), false);
});

test("client pauseRecovery: classifyDisconnect and autoRecoveryDelayMs", () => {
  assert.equal(classifyDisconnect({ isEnded: true }), "ignore");
  assert.equal(classifyDisconnect({ isHandedOff: true }), "ignore");
  assert.equal(classifyDisconnect({ serverEnded: true }), "ignore");
  assert.equal(classifyDisconnect({ isPaused: true, fatalError: "Video file not found" }), "error");
  // Long pause disconnect stays calmly paused and reconnects when user hits Play/Seek.
  assert.equal(classifyDisconnect({ isPaused: true, isHidden: false }), "defer_until_play");
  assert.equal(classifyDisconnect({ isPaused: true, isHidden: true }), "defer_until_play");
  // Hidden while playing defers until visible again.
  assert.equal(classifyDisconnect({ isPaused: false, isHidden: true }), "defer_until_visible");
  // Recently resumed within window triggers immediate rebuild once.
  assert.equal(
    classifyDisconnect({ isPaused: false, resumedAtMs: 1000, nowMs: 4000, autoRebuildWindowMs: 10000 }),
    "rebuild_now"
  );
  // Active mid-playback disconnect retries within budget, then surfaces error.
  assert.equal(classifyDisconnect({ isPaused: false, autoRecoveryCount: 0 }), "auto_recover");
  assert.equal(classifyDisconnect({ isPaused: false, autoRecoveryCount: MAX_AUTO_RECOVERIES - 1 }), "auto_recover");
  assert.equal(classifyDisconnect({ isPaused: false, autoRecoveryCount: MAX_AUTO_RECOVERIES }), "error");

  assert.equal(autoRecoveryDelayMs(0), 500);
  assert.equal(autoRecoveryDelayMs(1), 1500);
  assert.equal(autoRecoveryDelayMs(5), 1500);
});

test("client pauseRecovery: checkResumeWatchdog detects half-open sockets and decode stalls", () => {
  // No watchdog armed.
  assert.equal(checkResumeWatchdog({ nowMs: 5000, resumeStartedAtMs: 0 }), null);
  // Frame progress already arrived after resume.
  assert.equal(
    checkResumeWatchdog({ nowMs: 20000, resumeStartedAtMs: 1000, pingSentAtMs: 1000, lastProgressAtMs: 1500 }),
    null
  );
  // Unanswered ping within timeout is still waiting.
  assert.equal(
    checkResumeWatchdog({ nowMs: 1000 + RESUME_PING_TIMEOUT_MS - 1, resumeStartedAtMs: 1000, pingSentAtMs: 1000 }),
    null
  );
  // Unanswered ping past timeout detects half-open zombie socket.
  assert.equal(
    checkResumeWatchdog({ nowMs: 1000 + RESUME_PING_TIMEOUT_MS, resumeStartedAtMs: 1000, pingSentAtMs: 1000 }),
    "ping_timeout"
  );
  // Pong arrived, but still no frames past stall timeout detects wedged ffmpeg/decoder.
  assert.equal(
    checkResumeWatchdog({
      nowMs: 1000 + RESUME_STALL_TIMEOUT_MS - 1,
      resumeStartedAtMs: 1000,
      pingSentAtMs: 1000,
      pongReceivedAtMs: 1050
    }),
    null
  );
  assert.equal(
    checkResumeWatchdog({
      nowMs: 1000 + RESUME_STALL_TIMEOUT_MS,
      resumeStartedAtMs: 1000,
      pingSentAtMs: 1000,
      pongReceivedAtMs: 1050
    }),
    "stall_timeout"
  );
});
