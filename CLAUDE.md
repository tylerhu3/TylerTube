# TylerTube

Self-hosted video streaming SPA: React 18 + Vite 5 (plain JS/JSX, no TS), powered exclusively by a
WebCodecs canvas player, with Nginx in production on macOS.
User-facing docs: [README.md](README.md).

## Architecture

```
Browser ──► Nginx :8080 ──► dist/                (built SPA)
                     ├────► public/videos/       (/videos/*, byte-range MP4)
                     ├────► public/thumbnails/   (/thumbnails/*)
                     └─proxy─► stream server :5180    (/ws/mpeg1, /api/state; npm run server)
Internet ─► Netlify (redirect-site/, 302) ─► *.trycloudflare.com quick tunnel ─► Nginx :8080
```

- **Backend lives in `server/`**, mounted into Vite by `server/plugin.js` (`vite.config.js` is ~20 lines),
  plus `standalone.js` (production stream server, plain `http` + `drive-ws.js`, no Vite):
  - `catalog.js` → `virtual:video-library`: scans `public/videos/` → `src/data/videos.js` → `VIDEO_LIBRARY`.
  - Dev/preview middlewares: `thumbnails-middleware.js`, `stream-middleware.js`.
  - `drive-ws.js`: `/ws/mpeg1?file=…` spawns ffmpeg → H.264 Baseline + PCM binary frames over
    WebSocket (pure pieces and wire format in `webcodecs-stream.js`). The path name is historical
    (it used to carry MPEG1); kept so Nginx needn't change. Attached to Vite :5173 in dev and to
    `standalone.js` :5180 (`DRIVE_PORT`) in production.
  - `user-state.js`: `/api/state` (GET, POST = merge + return). Server copy of progress,
    favorites, last video, theme in `data/user-state.json` (dev: `user-state.dev.json`), one
    `"default"` profile until login (`getProfileId` hook, meant for a Firebase uid). Merge rules in
    `src/lib/syncMerge.js` (shared with the client).
  - `visitors.js`: visitor log. `POST /api/visit` (on each page load, `src/lib/visitors.js`),
    `GET /api/visitors` (listed in the hamburger menu, IPs masked). Full records in
    `data/visitors.json` (dev: `visitors.dev.json`); client IP from `CF-Connecting-IP`/`X-Forwarded-For`.
    Location: country from `CF-IPCountry`, city/region from a background ipwho.is lookup once
    per new public IP (`TYLERTUBE_GEOIP=0` disables).
  - Uploads: `upload.js` (`/api/upload*` routes, `X-Upload-Key` check against
    `TYLERTUBE_UPLOAD_KEY` or `data/upload-key`; no key = off), `upload-store.js` (sessions in
    `public/videos/.uploads/`, free-space reserve, ffprobe check, `link()` so nothing is
    overwritten), `upload-rules.js` (pure, tested). Client: `src/lib/uploader.js` (8 MB chunks,
    retries, resume), `UploadPage.jsx` + `components/upload/`. `http-utils.js` holds
    `readBody`/`sendJSON`/`clientIp` for all JSON routes.
  - YouTube streaming: `youtube.js` (`/api/youtube/search`, `/api/youtube/info`), powered by
    `yt-dlp` (prioritizing `/opt/homebrew/bin/yt-dlp`). For playback, `drive-ws.js` accepts `file=yt:<id>`
    or any YouTube URL, spawns `yt-dlp` (`spawnYouTubeStream`) outputting merged MKV to stdout, and pipes
    into ffmpeg's stdin (`pipe:0`). ffmpeg transcodes in real-time to H.264 Baseline Annex-B + PCM mono
    over `/ws/mpeg1`. Seeking passes `--download-sections "*${seek}-inf"` to `yt-dlp`. Both `yt-dlp` and
    ffmpeg receive `SIGSTOP`/`SIGCONT` on pause/resume and `SIGKILL` on teardown.
  - `media-files.js` (`resolveLocalVideoFile`, path-traversal guard, ffprobe helpers), `shared.js`,
    `build-info.js` (version `define`s).
- **Player** (WebCodecs-only):
  - `VideoPlayer.jsx` wraps `WebCodecsPlayer.jsx` (plus floating side player, metadata, resume
    badge, and external skip/nav controls); `webcodecs/WebCodecsEngine.js` decodes H.264 with
    `VideoDecoder` onto a canvas and plays PCM on an `AudioContext`, which is the master clock
    (video is presented against it). Canvas, not `<video>`, because Tesla's browser pauses
    `<video>` while driving.
  - Watch progress is saved to `tylertube_watch_progress`, and `VideoPlayer.jsx` keeps
    `positionRef` (exact last position) for sub-second resume when re-showing a hidden player.
  - YouTube playback streams via the same WebCodecs canvas player (`targetFile.startsWith("yt:")`),
    with background `<audio>` handoff skipped.
- **State:** all app state is in `src/App.jsx` (no router, no store). Pages are switched by
  `currentPage` = `"home" | "history" | "favorites" | "upload" | "youtube" | "shorts"` (Upload stays mounted, hidden,
  once opened so a queue keeps running while you browse; YouTube/Shorts active video is tracked in `activeCustomVideo`).
  Persistence is `localStorage`, mirrored to `/api/state` by `src/lib/sync.js` (`syncStore` in `App.jsx`;
  `main.jsx` awaits `initialSync()` before render). Last-write-wins on `modifiedAt` per video / per field.

## Directory guide

| Path | What |
|---|---|
| `server/` | Backend (see Architecture). Unit-tested in `tests/server.test.js`, `tests/standalone.test.js`, `tests/webcodecs.test.js`, `tests/youtube.test.js` |
| `server/youtube.js` | YouTube metadata resolution, search, shorts search, and streaming pipeline via `yt-dlp` |
| `src/App.jsx` | All state, localStorage keys, keyboard shortcuts, page switch, mobile bottom nav |
| `src/lib/storage.js` | Never-throwing localStorage helpers (`readJSON`, `writeJSON`, `writeString`, …) |
| `src/lib/sync.js`, `syncMerge.js` | Server sync of localStorage (see State) and the shared merge rules |
| `src/utils/format.js` | Shared formatting (`formatDuration`) |
| `src/components/VideoPlayer.jsx` | Player wrapper (WebCodecs player, floating side player, metadata, external controls) |
| `src/components/WebCodecsPlayer.jsx` | WebCodecs player component: state/refs, engine lifecycle, controls |
| `src/components/YouTubePage.jsx` | YouTube portal: search, URL direct streaming, quick topic chips |
| `src/components/ShortsPage.jsx` | YouTube Shorts portal: vertical 9:16 short-form cards, search, direct short streaming |
| `src/components/webcodecs/` | `WebCodecsEngine.js` (socket, decoder, audio, clock), `protocol.js`, `scheduler.js` (pure, tested), `PlayerChrome.jsx`, `SettingsMenu.jsx`, `playerUtils.js` |
| `src/components/{Navbar,SideMenu,VideoGrid}.jsx` | Top bar, hamburger drawer (nav, color themes, Desktop/Mobile layout), library grid |
| `src/components/{History,Favorites}Page.jsx` | Subpages (similar layout, different logic) |
| `src/data/themeColors.js` | `COLOR_THEMES` list (picker UI); CSS vars live in `src/styles/theme.css` |
| `src/data/videos.js` | Exposes `VIDEO_LIBRARY` from the virtual module (with fallback) |
| `src/version.js` | Reads `__APP_VERSION__` etc. injected via `define` (`server/build-info.js`) |
| `src/styles/` | Global CSS split by area; `index.css` `@import`s them **in cascade order** |
| `tests/` | `node:test` unit tests (server + pure helpers), ~100 ms |
| `scripts/check.mjs` | Static check: parse, undefined/unused identifiers, broken imports |
| `scripts/generate-thumbnails.js` | ffmpeg thumbnail generator (also imported by `server/`) |
| `scripts/generate-icons.py` | Regenerates favicons in `public/` |
| `scripts/launchd/` | LaunchAgents: `com.tylertube.drive` (`npm run server`), `com.tylertube.tunnel` (`tunnel-watch.mjs`) |
| `scripts/restart-server.mjs` | Cross-platform restart for `server/standalone.js` (`npm run server:restart`), verifies `:5180/healthz` and `:8080/api/state` |
| `scripts/tunnel.mjs`, `tunnel.{mac,win}.mjs`, `tunnel-common.mjs`, `tunnel-watch.mjs`, `deploy-public.mjs`, `deploy-public.{mac,win}.mjs`, `setup-windows.ps1` | OS-dispatched quick-tunnel discovery/start, Netlify redirect push (`redirect-site/`, git submodule with `ignore = all`), auto-rebuild on new videos, `npm run deploy:public`, and resumable Windows PowerShell setup script |
| `nginx.conf` | Production config (copied to `/opt/homebrew/etc/nginx/`) |
| `public/videos/`, `public/thumbnails/` | Media, ~51 GB, gitignored. **Never read or list recursively.** |

CSS map: `theme` (vars, accent themes) · `navbar` · `layout` · `player` (player bar + floating) ·
`library` · `side-menu` · `subpages` · `mobile` · `webcodecs-player` (`.yt-*`) · `theme-picker` · `youtube`.
Use `grep -n "^/\* " src/styles/<file>.css` to find sections.

## Commands

```zsh
npm run dev          # Vite dev server :5173 (also hosts the stream WS)
npm run build        # Build to dist/ (also generates missing thumbnails)
npm run preview      # Serve dist/ with the same middlewares (:4173)
npm run server         # Production stream server :5180 (Nginx proxies /ws/mpeg1 and /api/ here)
npm run server:restart # Restart stream server :5180 (Win/macOS/Linux) without touching Nginx/tunnel
npm run deploy:public  # Build + Nginx + stream server + tunnel + push redirect (-- --dry-run)
npm run tunnel status  # Quick tunnel(s) for :8080 and the published redirect URL
npm run thumbnails     # Generate missing thumbnails only
npm run check          # Static check of all JS/JSX (~0.5 s). Run after every edit.
npm test               # Unit tests (node:test, ~100 ms)
node --test tests/server.test.js          # Single test file
nginx -t && brew services restart nginx   # Reload production Nginx on macOS after build
C:\nginx\nginx.exe -s reload -p C:\nginx  # Reload production Nginx on Windows after build
launchctl kickstart -k gui/$(id -u)/com.tylertube.drive   # Restart stream server on macOS LaunchAgent
```

### Rerunning the production server (for AI agents)

- **After `server/` changes only (from an AI agent tool runner):** run `npm run server:restart -- --foreground` in **daemon/background mode** (`IsDaemon: true`, and `BypassSandbox: true` on Windows). It stops any old `server/standalone.js` and keeps the new server alive in the foreground so the agent's command runner does not kill detached child processes on exit (otherwise Nginx returns `502 Bad Gateway` on `/api/*` and `/ws/mpeg1`). Then verify `http://127.0.0.1:5180/healthz` and `http://localhost:8080/api/state` in a follow-up check.
- **After `server/` changes only (from a normal interactive terminal):** run `npm run server:restart` (spawns detached logging to `<tmpdir>/tylertube-drive.log`, waits for `:5180/healthz`, and smoke-tests `:8080/api/state` without touching Nginx or the Cloudflare tunnel).
- **After `src/` (frontend) changes:** run `npm run build` and reload Nginx (`C:\nginx\nginx.exe -s reload -p C:\nginx` on Windows; `nginx -t && brew services restart nginx` on macOS). If `server/` also changed, restart the stream server too.
- **Full redeploy (build + Nginx + stream server + tunnel + redirect):** run `npm run deploy:public` (or `npm run deploy:public -- --skip-build` to skip tests/build). Note: on Windows, run from an interactive terminal or start the stream server via daemon mode afterward if your runner cleans up detached children.

No TypeScript or ESLint. Verify with `npm run check && npm test`, then `npm run build`;
for UI changes also check the page in a browser (desktop and mobile view mode).
Requires `ffmpeg` (with libx264)/`ffprobe` on PATH.

## Conventions

- Function components + hooks. The WebCodecs engine is driven imperatively through refs;
  long-lived values that callbacks read go in `useRef` (see the `*Ref` pattern in `WebCodecsPlayer.jsx`).
- localStorage: key constants at the top of `App.jsx` (`tylertube_*`); read in a lazy
  `useState` initializer and write via `src/lib/storage.js` helpers (never raw `localStorage`).
- Pure logic goes in plain `.js` files (`server/`, `src/lib/`, `src/utils/`, `webcodecs/*.js`)
  so `node --test` can import it; add a test when you add one.
- Styling: global class names (`yt-*` for player chrome, `side-menu-*`, `mobile-*`), CSS
  custom properties for theme (`--accent`, …) set by `[data-theme]` and `[data-color-theme]`.
- Double quotes, semicolons, 2-space indent in JS; 4-space indent in CSS.

## Gotchas

- **Production WebCodecs playback needs `npm run server`** (LaunchAgent `com.tylertube.drive`, port 5180):
  Nginx proxies `/ws/mpeg1` there. It doesn't hot-reload; restart it after editing `server/`.
  launchd runs it with a fixed `PATH` (set in the plist) so ffmpeg/ffprobe resolve.
- **Catalog is baked at build time.** In production the tunnel keeper (`com.tylertube.tunnel`)
  rebuilds automatically once `public/videos/` differs from the last build's recorded signature
  (`data/catalog-signature.json`, written by every `vite build`; `server/video-signature.js`) and
  has been still for 60 s. `AUTO_REBUILD=0` disables it. In dev, Vite's watcher reloads it.
- `build.copyPublicDir: false`. Nginx serves media from `public/`. Root-level assets that `dist/`
  needs (favicons, manifest) are copied by a hard-coded list in `closeBundle()`
  in `server/plugin.js`. **New public asset → add it to that list.**
- `drive-ws.js` (server) and `WebCodecsEngine.js` (client) share a JSON control protocol
  (`pause|resume|seek|speed|quality|loop` ↔ `meta|status|reset|ended|error`) plus the binary
  frame format in `server/webcodecs-stream.js` ↔ `webcodecs/protocol.js`. Change them together.
- **Hidden (dot) paths under `public/videos/` are invisible** to the catalog, thumbnails, the
  rebuild signature and the dev reload. Upload partials rely on that (`.uploads/`).
- Dev catalog changes send the HMR event `tylertube:catalog-changed` (not a forced reload);
  `src/lib/uploadActivity.js` skips the reload while the Upload page has a queue.
- File paths from clients go through `resolveLocalVideoFile()` (path-traversal guard). Keep any
  new file-serving code behind it or an equivalent `startsWith(videosDir + path.sep)` check.
- Mobile layout = `viewMode === "mobile"` (user toggle in the hamburger menu, not just viewport).
  Mobile overrides live in `src/styles/mobile.css`; check both modes after UI edits.
- **Synced state:** a write to progress must set `modifiedAt` and call `syncStore.touchProgress()`;
  a synced field (favorites, last video, theme, color theme) needs `syncStore.touch(name)` on a
  *user* change only (stamping on mount would override other devices). Removals are written, not
  deleted (the server never deletes by omission).
- **Subpage inline player scrolling:** On subpages (`.container.subpage-mode`), `.player-section:not(.floating-player)`
  must stay `position: static` (set in `subpages.css`, `layout.css`, and `mobile.css`). If set to `position: sticky`,
  the inline player stays stuck to `top: 76px` / `53px` and hovers over scrolling subpage content (e.g. YouTube cards).
  The floating PiP mini-player (`isSidePlayer` / `.floating-player`) uses `position: fixed`.
- **yt-dlp priority:** `server/youtube.js` checks Homebrew's `/opt/homebrew/bin/yt-dlp` before user home (`~/.local/bin/yt-dlp`)
  to ensure the latest binary with current YouTube SABR cipher support is invoked.
- Theme migration flag `tylertube_theme_migrated_v3` in `App.jsx`: don't remove casually.
- Nginx serves from the symlink `/Users/Shared/MyStreamingApp` → this repo.
- `scripts/check.mjs` relies on `@babel/parser`/`@babel/traverse`, installed transitively by
  `@vitejs/plugin-react`.

## Working here

- For WebCodecs player / stream work (`WebCodecsPlayer.jsx`, `webcodecs/`, `server/drive-ws.js`,
  `server/webcodecs-stream.js`, `styles/webcodecs-player.css`), delegate to the `drive-specialist` subagent.
- Before committing non-trivial changes, run the `reviewer` subagent on the diff.
- Workflows: `/add-persisted-setting`, `/add-page`, `/deploy-local` (in `.claude/skills/`).
