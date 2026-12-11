// JSON CLI bridge for the TylerTube desktop Control Center GUI (scripts/tylertube_gui.py).
// Reuses TylerTube's tested modules so the GUI never drifts from deploy/tunnel/catalog logic.
//
// Subcommands:
//   catalog-status           Compare public/videos signature vs data/catalog-signature.json
//   redirect-status          Read redirect-site/_redirects URL & check for unpushed git commits
//   publish-redirect <url>   Update redirect-site/_redirects + index.html, commit & push
//   sync-nginx               Render Windows nginx.conf, write to <NGINX_DIR>/conf/nginx.conf, run nginx -t
//   clean-uploads            Remove stale partial upload files inside public/videos/.uploads/
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeVideoSignature, DEFAULT_SIGNATURE_FILE } from "../server/video-signature.js";
import { renderWindowsNginxConf } from "./deploy-public.win.mjs";
import { config, hasUnpushedCommits, isMainModule, publishRedirect, readPublishedUrl } from "./tunnel-common.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const VIDEOS_DIR = path.join(ROOT, "public", "videos");
const DIST_INDEX = path.join(ROOT, "dist", "index.html");

export function readRecordedSignatureInfo(file = DEFAULT_SIGNATURE_FILE) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      signature: parsed.signature || null,
      builtAt: parsed.builtAt || null
    };
  } catch {
    return { signature: null, builtAt: null };
  }
}

export function getCatalogStatus({
  videosDir = VIDEOS_DIR,
  signatureFile = DEFAULT_SIGNATURE_FILE,
  distIndex = DIST_INDEX
} = {}) {
  const { signature: current, files } = computeVideoSignature(videosDir);
  const { signature: built, builtAt } = readRecordedSignatureInfo(signatureFile);
  const distExists = fs.existsSync(distIndex);
  let distMtime = null;
  if (distExists) {
    try {
      distMtime = fs.statSync(distIndex).mtime.toISOString();
    } catch {
      distMtime = null;
    }
  }
  return {
    current,
    built,
    builtAt,
    files,
    distExists,
    distMtime,
    upToDate: Boolean(distExists && built && current === built)
  };
}

export function findNginxDir({ env = process.env } = {}) {
  const candidates = [];
  if (env.NGINX_DIR) candidates.push(env.NGINX_DIR);

  if (process.platform === "win32") {
    try {
      const whereOut = execFileSync("where", ["nginx"], { encoding: "utf8", windowsHide: true }).trim();
      for (const line of whereOut.split(/\r?\n/)) {
        const exe = line.trim();
        if (exe && fs.existsSync(exe)) candidates.push(path.dirname(exe));
      }
    } catch {
      // not on PATH
    }
    candidates.push("C:\\nginx", "C:\\tools\\nginx");
    if (env.ProgramData) {
      candidates.push(path.join(env.ProgramData, "chocolatey", "lib", "nginx", "tools"));
    }
    for (const dir of candidates) {
      if (dir && fs.existsSync(path.join(dir, "nginx.exe"))) return dir;
    }
  }
  return null;
}

export function syncWindowsNginxConfig({ repoRoot = ROOT, nginxDir = findNginxDir() } = {}) {
  if (!nginxDir) {
    throw new Error("Could not locate nginx.exe (checked NGINX_DIR, PATH, C:\\nginx, C:\\tools\\nginx).");
  }
  const nginxExe = path.join(nginxDir, "nginx.exe");
  const nginxConf = path.join(nginxDir, "conf", "nginx.conf");
  const srcConf = path.join(repoRoot, "nginx.conf");
  const rendered = renderWindowsNginxConf(fs.readFileSync(srcConf, "utf8"), repoRoot);
  const current = fs.existsSync(nginxConf) ? fs.readFileSync(nginxConf, "utf8") : "";
  let changed = false;
  if (rendered !== current) {
    if (current) fs.copyFileSync(nginxConf, `${nginxConf}.bak`);
    fs.writeFileSync(nginxConf, rendered);
    changed = true;
  }
  const testRes = spawnSync(nginxExe, ["-t", "-p", nginxDir], {
    cwd: nginxDir,
    encoding: "utf8",
    windowsHide: true
  });
  const output = `${testRes.stdout || ""}${testRes.stderr || ""}`.trim();
  return {
    ok: testRes.status === 0,
    nginxDir,
    nginxConf,
    changed,
    output
  };
}

export function cleanPartialUploads(videosDir = VIDEOS_DIR) {
  const uploadsDir = path.join(videosDir, ".uploads");
  if (!fs.existsSync(uploadsDir)) {
    return { removed: 0, freedBytes: 0, uploadsDir };
  }
  let removed = 0;
  let freedBytes = 0;
  for (const entry of fs.readdirSync(uploadsDir, { withFileTypes: true })) {
    const target = path.join(uploadsDir, entry.name);
    try {
      if (entry.isDirectory()) {
        fs.rmSync(target, { recursive: true, force: true });
      } else {
        const st = fs.statSync(target);
        freedBytes += st.size;
        fs.rmSync(target, { force: true });
      }
      removed += 1;
    } catch {
      // skip locked files
    }
  }
  return { removed, freedBytes, uploadsDir };
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  let payload;
  if (cmd === "catalog-status") {
    payload = { ok: true, ...getCatalogStatus() };
  } else if (cmd === "redirect-status") {
    const publishedUrl = readPublishedUrl();
    const unpushedCommits = await hasUnpushedCommits();
    payload = {
      ok: true,
      publishedUrl,
      unpushedCommits,
      redirectDir: config.redirectDir,
      redirectRepo: config.redirectRepo
    };
  } else if (cmd === "publish-redirect") {
    const url = (args[0] || "").trim();
    if (!url || !/^https:\/\/[a-z0-9.-]+$/i.test(url)) {
      throw new Error(`Invalid tunnel URL: "${url}"`);
    }
    const result = await publishRedirect(url);
    payload = { ok: true, url, result };
  } else if (cmd === "sync-nginx") {
    payload = syncWindowsNginxConfig();
  } else if (cmd === "clean-uploads") {
    payload = { ok: true, ...cleanPartialUploads() };
  } else {
    throw new Error(`Unknown command "${cmd || ""}". Expected: catalog-status | redirect-status | publish-redirect <url> | sync-nginx | clean-uploads`);
  }
  console.log(JSON.stringify(payload));
  if (payload.ok === false) process.exit(1);
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.log(JSON.stringify({ ok: false, error: err.stderr?.trim() || err.message }));
    process.exit(1);
  });
}
