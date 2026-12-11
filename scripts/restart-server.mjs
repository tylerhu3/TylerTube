// Cross-platform restart for the TylerTube stream/API server (server/standalone.js, port 5180).
// Leaves Nginx and any Cloudflare quick tunnel untouched.
// Usage:
//   npm run server:restart                 # Interactive terminal: spawns detached & checks /healthz
//   npm run server:restart -- --foreground # AI agent daemon mode (IsDaemon: true): stops old server
//                                          # and keeps server/standalone.js running in the foreground
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DRIVE_PORT = Number(process.env.DRIVE_PORT) || 5180;
const DRIVE_LOG = path.join(os.tmpdir(), "tylertube-drive.log");
const ARGV = process.argv.slice(2);
const FOREGROUND = ARGV.includes("--foreground") || ARGV.includes("-f");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findStandalonePidsWin() {
  try {
    const psCmd =
      "Get-CimInstance Win32_Process -Filter \"Name = 'node.exe'\" | " +
      "Select-Object ProcessId, CommandLine | ConvertTo-Json -Compress";
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psCmd],
      { encoding: "utf8", windowsHide: true }
    ).trim();
    if (!out) return [];
    const parsed = JSON.parse(out);
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    return rows
      .filter((r) => {
        if (!r || !r.ProcessId || Number(r.ProcessId) === process.pid) return false;
        const cmd = String(r.CommandLine || "").toLowerCase();
        return cmd.includes("server/standalone.js") || cmd.includes("server\\standalone.js");
      })
      .map((r) => Number(r.ProcessId));
  } catch {
    return [];
  }
}

function findStandalonePidsPosix() {
  try {
    const out = execFileSync("pgrep", ["-f", "server/standalone.js"], { encoding: "utf8" }).trim();
    if (!out) return [];
    return out
      .split(/\r?\n/)
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isFinite(pid) && pid > 0 && pid !== process.pid);
  } catch {
    return [];
  }
}

function killPid(pid) {
  try {
    process.kill(pid);
    return;
  } catch {
    // Fall back to force kill on Windows
  }
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } catch {
      // Already exited
    }
  }
}

function spawnDetachedStandalone() {
  fs.mkdirSync(path.dirname(DRIVE_LOG), { recursive: true });
  const fd = fs.openSync(DRIVE_LOG, "a");
  const child = spawn(process.execPath, [path.join(ROOT, "server", "standalone.js")], {
    cwd: ROOT,
    detached: true,
    windowsHide: true,
    stdio: ["ignore", fd, fd]
  });
  fs.closeSync(fd);
  child.unref();
  return child.pid;
}

async function waitForHealthz(tries = 25) {
  const url = `http://127.0.0.1:${DRIVE_PORT}/healthz`;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url);
      const body = (await res.text()).trim();
      if (res.ok) return { ok: true, status: res.status, body };
    } catch {
      // Server still starting
    }
    await sleep(300);
  }
  return { ok: false, status: 0, body: "" };
}

async function stopExistingStandalone() {
  const pids = process.platform === "win32" ? findStandalonePidsWin() : findStandalonePidsPosix();
  if (pids.length) {
    console.log(`Stopping server/standalone.js pid(s): ${pids.join(", ")}`);
    for (const pid of pids) killPid(pid);
    await sleep(500);
  }
}

async function main() {
  if (FOREGROUND) {
    await stopExistingStandalone();
    console.log("Starting server/standalone.js in foreground mode...");
    const child = spawn(process.execPath, [path.join(ROOT, "server", "standalone.js")], {
      cwd: ROOT,
      windowsHide: true,
      stdio: "inherit"
    });
    for (const sig of ["SIGINT", "SIGTERM"]) {
      process.on(sig, () => {
        try {
          child.kill(sig);
        } catch {
          // Ignore
        }
      });
    }
    child.on("exit", (code, signal) => {
      if (signal) process.kill(process.pid, signal);
      process.exit(code ?? 0);
    });
    return;
  }

  if (process.platform === "darwin" && typeof process.getuid === "function") {
    const target = `gui/${process.getuid()}/com.tylertube.drive`;
    const check = spawnSync("launchctl", ["print", target], { stdio: "ignore" });
    if (check.status === 0) {
      const kick = spawnSync("launchctl", ["kickstart", "-k", target], { stdio: "inherit" });
      if (kick.status !== 0) {
        throw new Error(`launchctl kickstart failed for ${target}`);
      }
      console.log(`Restarted LaunchAgent ${target}`);
    } else {
      await stopExistingStandalone();
      const pid = spawnDetachedStandalone();
      console.log(`Started server/standalone.js pid ${pid} (log: ${DRIVE_LOG})`);
    }
  } else {
    await stopExistingStandalone();
    const pid = spawnDetachedStandalone();
    console.log(`Started server/standalone.js pid ${pid} (log: ${DRIVE_LOG})`);
  }

  const health = await waitForHealthz();
  if (!health.ok) {
    throw new Error(`Stream server did not become healthy on :${DRIVE_PORT} (see ${DRIVE_LOG})`);
  }
  console.log(`Stream server :${DRIVE_PORT}/healthz -> ${health.status} ${health.body}`);

  try {
    const webRes = await fetch("http://localhost:8080/", { redirect: "manual" });
    await webRes.text();
    const apiRes = await fetch("http://localhost:8080/api/state");
    await apiRes.text();
    console.log(`Nginx :8080/ -> ${webRes.status}, /api/state -> ${apiRes.status}`);
  } catch {
    console.log("Nginx :8080 not reachable (only :5180 stream server was restarted)");
  }
}

main().catch((err) => {
  console.error(`Failed to restart stream server: ${err.message}`);
  process.exit(1);
});
