#!/usr/bin/env python3
"""
TylerTube Control Center — Native Windows Desktop GUI.

Monitors and manages:
  - Front-End Production Server (Nginx on http://localhost:8080)
  - Back-End Stream & API Server (server/standalone.js on http://127.0.0.1:5180)
  - Cloudflare Quick Tunnel (cloudflared -> :8080, metrics 127.0.0.1:20250)
  - Automatic Netlify Redirect Sync (redirect-site/ git commit & push)
  - Automatic Catalog Rebuild when public/videos/ changes
  - Optional Vite Dev Server (http://localhost:5173)
  - One-click "Fix Broken Page" auto-repair & maintenance diagnostics

Replaces standalone scripts/tunnel-watch.mjs so everything is managed in one GUI.
Strictly scopes process termination to TylerTube processes only.
"""

from __future__ import annotations

import ctypes
import datetime
import json
import os
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import webbrowser
from pathlib import Path
import tkinter as tk
from tkinter import messagebox, ttk


# ---------------------------------------------------------------------------
# Paths & Configuration
# ---------------------------------------------------------------------------

REPO_ROOT = Path(__file__).resolve().parent.parent
GUI_OPS_SCRIPT = REPO_ROOT / "scripts" / "gui-ops.mjs"
STANDALONE_SCRIPT = REPO_ROOT / "server" / "standalone.js"
NGINX_CONF_REPO = REPO_ROOT / "nginx.conf"
FAVICON_ICO = REPO_ROOT / "public" / "favicon.ico"
DIST_INDEX = REPO_ROOT / "dist" / "index.html"
REDIRECT_FILE = REPO_ROOT / "redirect-site" / "_redirects"

DRIVE_PORT = int(os.environ.get("DRIVE_PORT", "5180"))
FRONTEND_PORT = int(os.environ.get("FRONTEND_PORT", "8080"))
VITE_PORT = int(os.environ.get("VITE_PORT", "5173"))
METRICS_PORT = int(os.environ.get("TUNNEL_METRICS_PORT", "20250"))

FRONTEND_URL = f"http://localhost:{FRONTEND_PORT}"
FRONTEND_PROBE_URL = f"http://127.0.0.1:{FRONTEND_PORT}"
BACKEND_URL = f"http://127.0.0.1:{DRIVE_PORT}"
BACKEND_DISPLAY_URL = f"http://localhost:{DRIVE_PORT}"
VITE_URL = f"http://localhost:{VITE_PORT}"
VITE_PROBE_URL = f"http://127.0.0.1:{VITE_PORT}"
METRICS_ADDR = f"127.0.0.1:{METRICS_PORT}"

TEMP_DIR = Path(tempfile.gettempdir())
DRIVE_LOG = TEMP_DIR / "tylertube-drive.log"
CLOUDFLARED_LOG = Path(os.environ.get("TUNNEL_LOG", str(TEMP_DIR / "tylertube-cloudflared.log")))
VITE_LOG = TEMP_DIR / "tylertube-vite.log"

POLL_INTERVAL_SEC = 3.0
WATCHER_INTERVAL_SEC = 30.0
AUTO_REBUILD_STABLE_SEC = 60.0
MAX_NOT_READY_TICKS = 4
WINDOW_TITLE = "TylerTube Control Center"
SINGLE_INSTANCE_MUTEX_NAME = "Local\\TylerTubeControlCenterGUI_SingleInstance"
_SINGLE_INSTANCE_MUTEX_HANDLE = None

IS_WIN = sys.platform == "win32"
CREATE_NO_WINDOW = 0x08000000 if IS_WIN else 0
DETACHED_FLAGS = (
    (0x00000008 | 0x00000200 | 0x08000000) if IS_WIN else 0
)  # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW


# ---------------------------------------------------------------------------
# Theme Palette (Modern Dark)
# ---------------------------------------------------------------------------

C_BG = "#0d1117"
C_CARD = "#161b22"
C_CARD_ALT = "#1c222d"
C_BORDER = "#2a3342"
C_TEXT = "#f0f6fc"
C_SUB = "#9aa7b8"
C_MUTED = "#6d7b8f"

C_BLUE = "#2563eb"
C_BLUE_HOVER = "#3b82f6"
C_GREEN = "#16a34a"
C_GREEN_HOVER = "#22c55e"
C_AMBER = "#d97706"
C_AMBER_HOVER = "#f59e0b"
C_RED = "#dc2626"
C_RED_HOVER = "#ef4444"
C_NEUTRAL = "#242d3b"
C_NEUTRAL_HOVER = "#323e52"
C_PURPLE = "#7c3aed"
C_PURPLE_HOVER = "#8b5cf6"

PILL_STYLES = {
    "ok": ("#102e1f", "#4ade80"),
    "warn": ("#33240d", "#fbbf24"),
    "err": ("#3a151a", "#f87171"),
    "info": ("#12273b", "#38bdf8"),
    "muted": ("#202733", "#94a3b8"),
}


# ---------------------------------------------------------------------------
# Pure Helpers & OS Utilities
# ---------------------------------------------------------------------------

def now_stamp() -> str:
    return datetime.datetime.now().strftime("%H:%M:%S")


def find_nginx_dir() -> Path | None:
    candidates: list[Path] = []
    env_dir = os.environ.get("NGINX_DIR")
    if env_dir:
        candidates.append(Path(env_dir))
    which_nginx = shutil.which("nginx")
    if which_nginx:
        candidates.append(Path(which_nginx).resolve().parent)
    candidates.extend([Path(r"C:\nginx"), Path(r"C:\tools\nginx")])
    prog_data = os.environ.get("ProgramData")
    if prog_data:
        candidates.append(Path(prog_data) / "chocolatey" / "lib" / "nginx" / "tools")
    for cand in candidates:
        if (cand / "nginx.exe").is_file():
            return cand
    return None


def find_executable(name: str) -> str:
    found = shutil.which(name)
    if found:
        return found
    if IS_WIN and name == "cloudflared":
        for p in (
            r"C:\Program Files (x86)\cloudflared\cloudflared.exe",
            r"C:\Program Files\cloudflared\cloudflared.exe",
        ):
            if os.path.isfile(p):
                return p
    return name


def http_probe(url: str, timeout: float = 2.0) -> dict:
    start = time.perf_counter()
    req = urllib.request.Request(url, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read(2048).decode("utf-8", errors="replace")
            ms = int((time.perf_counter() - start) * 1000)
            return {"ok": 200 <= resp.status < 300, "status": resp.status, "ms": ms, "body": body, "error": None}
    except urllib.error.HTTPError as exc:
        ms = int((time.perf_counter() - start) * 1000)
        return {"ok": False, "status": exc.code, "ms": ms, "body": "", "error": f"HTTP {exc.code}"}
    except Exception as exc:
        ms = int((time.perf_counter() - start) * 1000)
        return {"ok": False, "status": 0, "ms": ms, "body": "", "error": str(exc)}


def http_json(url: str, timeout: float = 1.5) -> dict | None:
    res = http_probe(url, timeout=timeout)
    if not res["ok"]:
        return None
    try:
        return json.loads(res["body"])
    except Exception:
        return None


def run_hidden(
    cmd: list[str],
    *,
    cwd: Path | str = REPO_ROOT,
    timeout: float | None = 30.0,
    shell: bool = False,
) -> subprocess.CompletedProcess:
    return subprocess.run(
        cmd,
        cwd=str(cwd),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        shell=shell,
        creationflags=CREATE_NO_WINDOW,
    )


def run_gui_ops(*args: str, timeout: float = 45.0) -> dict:
    node_exe = find_executable("node")
    res = run_hidden([node_exe, str(GUI_OPS_SCRIPT), *args], timeout=timeout)
    raw = (res.stdout or "").strip()
    if raw:
        # Take the last JSON line in case anything logged before it
        for line in reversed(raw.splitlines()):
            line = line.strip()
            if line.startswith("{") and line.endswith("}"):
                try:
                    return json.loads(line)
                except Exception:
                    pass
    err = (res.stderr or res.stdout or f"Exit code {res.returncode}").strip()
    return {"ok": False, "error": err}


def query_relevant_processes() -> list[dict]:
    """Single fast CIM query for node, nginx, and cloudflared processes on Windows."""
    if not IS_WIN:
        return []
    ps_cmd = (
        "Get-CimInstance Win32_Process | "
        "Where-Object { $_.Name -in 'node.exe','nginx.exe','cloudflared.exe' } | "
        "Select-Object ProcessId, Name, CommandLine | ConvertTo-Json -Compress"
    )
    try:
        res = run_hidden(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", ps_cmd],
            timeout=8.0,
        )
        out = (res.stdout or "").strip()
        if not out:
            return []
        parsed = json.loads(out)
        rows = parsed if isinstance(parsed, list) else [parsed]
        return [r for r in rows if isinstance(r, dict) and r.get("ProcessId")]
    except Exception:
        return []


def classify_tylertube_processes(rows: list[dict], nginx_dir: Path | None) -> dict[str, list[dict]]:
    """Strictly classify only TylerTube-owned processes (never touches unrelated projects)."""
    repo_lower = str(REPO_ROOT).lower().replace("/", "\\")
    nginx_lower = str(nginx_dir).lower().replace("/", "\\") if nginx_dir else "c:\\nginx"

    found: dict[str, list[dict]] = {
        "backend": [],
        "restart_wrapper": [],
        "tunnel_watch": [],
        "vite": [],
        "nginx": [],
        "cloudflared": [],
    }

    for row in rows:
        pid = int(row.get("ProcessId", 0))
        if pid <= 0 or pid == os.getpid():
            continue
        name = str(row.get("Name") or "").lower()
        cmd = str(row.get("CommandLine") or "")
        cmd_lower = cmd.lower().replace("/", "\\")

        if name == "nginx.exe":
            if not cmd_lower or nginx_lower in cmd_lower or "nginx.exe" in cmd_lower:
                found["nginx"].append({"pid": pid, "cmd": cmd})
            continue

        if name == "cloudflared.exe":
            # Only match tunnels pointing at our frontend port (:8080) or our metrics port (:20250)
            targets_frontend = (
                f"localhost:{FRONTEND_PORT}" in cmd_lower
                or f"127.0.0.1:{FRONTEND_PORT}" in cmd_lower
                or f"0.0.0.0:{FRONTEND_PORT}" in cmd_lower
                or f"[::1]:{FRONTEND_PORT}" in cmd_lower
                or f":{METRICS_PORT}" in cmd_lower
            )
            if "tunnel" in cmd_lower and targets_frontend:
                found["cloudflared"].append({"pid": pid, "cmd": cmd})
            continue

        if name == "node.exe":
            if "server\\standalone.js" in cmd_lower and (
                repo_lower in cmd_lower or "tylertube" in cmd_lower or "standalone.js" in cmd_lower
            ):
                found["backend"].append({"pid": pid, "cmd": cmd})
            elif "restart-server.mjs" in cmd_lower or "server:restart" in cmd_lower:
                found["restart_wrapper"].append({"pid": pid, "cmd": cmd})
            elif "tunnel-watch.mjs" in cmd_lower:
                found["tunnel_watch"].append({"pid": pid, "cmd": cmd})
            elif "vite" in cmd_lower and (repo_lower in cmd_lower or "tylertube" in cmd_lower):
                found["vite"].append({"pid": pid, "cmd": cmd})

    return found


def find_listening_pid_on_port(port: int) -> int | None:
    if not IS_WIN:
        return None
    try:
        res = run_hidden(["netstat", "-ano", "-p", "TCP"], timeout=5.0)
        for line in (res.stdout or "").splitlines():
            parts = line.split()
            if len(parts) < 5:
                continue
            if parts[0].upper() != "TCP" or parts[3].upper() != "LISTENING":
                continue
            if parts[1].endswith(f":{port}"):
                return int(parts[4])
    except Exception:
        pass
    return None


def kill_pid(pid: int) -> None:
    if pid <= 0 or pid == os.getpid():
        return
    if IS_WIN:
        run_hidden(["taskkill", "/PID", str(pid), "/T", "/F"], timeout=8.0)
    else:
        try:
            os.kill(pid, 15)
        except Exception:
            pass


def spawn_detached(cmd: list[str], *, cwd: Path | str = REPO_ROOT, log_file: Path | None = None) -> int:
    fh = None
    try:
        if log_file:
            log_file.parent.mkdir(parents=True, exist_ok=True)
            fh = open(log_file, "a", encoding="utf-8", errors="replace")
            stdout_dest = fh
            stderr_dest = fh
        else:
            stdout_dest = subprocess.DEVNULL
            stderr_dest = subprocess.DEVNULL

        proc = subprocess.Popen(
            cmd,
            cwd=str(cwd),
            stdin=subprocess.DEVNULL,
            stdout=stdout_dest,
            stderr=stderr_dest,
            close_fds=True,
            creationflags=DETACHED_FLAGS,
        )
        return proc.pid
    finally:
        if fh is not None:
            fh.close()


def read_published_redirect_fast() -> str | None:
    try:
        text = REDIRECT_FILE.read_text(encoding="utf-8")
        m = re.search(r"^/\*\s+(https://\S+?)/:splat\b", text, re.MULTILINE)
        return m.group(1) if m else None
    except Exception:
        return None


def tail_file(path: Path, max_bytes: int = 32768) -> str:
    if not path.is_file():
        return f"(Log file not found yet: {path})"
    try:
        size = path.stat().st_size
        with open(path, "rb") as f:
            if size > max_bytes:
                f.seek(size - max_bytes)
            data = f.read()
        text = data.decode("utf-8", errors="replace")
        if size > max_bytes:
            nl = text.find("\n")
            if nl != -1:
                text = text[nl + 1 :]
        return text or "(Log file is empty)"
    except Exception as exc:
        return f"(Could not read {path}: {exc})"


def apply_windows_styling(root: tk.Tk) -> None:
    if not IS_WIN:
        return
    try:
        root.update_idletasks()
        hwnd = ctypes.windll.user32.GetParent(root.winfo_id())
        if not hwnd:
            hwnd = root.winfo_id()
        value = ctypes.c_int(1)
        for attr in (20, 19):  # DWMWA_USE_IMMERSIVE_DARK_MODE (Win11 / Win10)
            ctypes.windll.dwmapi.DwmSetWindowAttribute(
                hwnd, attr, ctypes.byref(value), ctypes.sizeof(value)
            )
    except Exception:
        pass


def acquire_single_instance_mutex() -> bool:
    """Atomically claim a Windows Named Mutex so two GUI instances can never race or overlap."""
    global _SINGLE_INSTANCE_MUTEX_HANDLE
    if not IS_WIN:
        return True
    try:
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateMutexW.argtypes = [ctypes.c_void_p, ctypes.c_bool, ctypes.c_wchar_p]
        kernel32.CreateMutexW.restype = ctypes.c_void_p
        handle = kernel32.CreateMutexW(None, True, SINGLE_INSTANCE_MUTEX_NAME)
        last_err = ctypes.get_last_error()
        if not handle:
            return True
        if last_err == 183:  # ERROR_ALREADY_EXISTS
            kernel32.CloseHandle(handle)
            return False
        _SINGLE_INSTANCE_MUTEX_HANDLE = handle
        return True
    except Exception:
        return True


def focus_existing_window() -> bool:
    if not IS_WIN:
        return False
    try:
        user32 = ctypes.windll.user32
        hwnd = user32.FindWindowW(None, WINDOW_TITLE)
        if hwnd:
            user32.ShowWindow(hwnd, 9)  # SW_RESTORE
            user32.ShowWindow(hwnd, 5)  # SW_SHOW
            user32.BringWindowToTop(hwnd)
            user32.SetForegroundWindow(hwnd)
            return True
    except Exception:
        pass
    return False


# ---------------------------------------------------------------------------
# Reusable Styled UI Widgets
# ---------------------------------------------------------------------------

class FlatButton(tk.Button):
    def __init__(
        self,
        parent: tk.Widget,
        text: str,
        command,
        bg: str = C_NEUTRAL,
        hover_bg: str = C_NEUTRAL_HOVER,
        fg: str = C_TEXT,
        padx: int = 10,
        pady: int = 4,
        font=("Segoe UI", 9, "bold"),
        **kwargs,
    ):
        self._bg = bg
        self._hover_bg = hover_bg
        super().__init__(
            parent,
            text=text,
            command=command,
            bg=bg,
            fg=fg,
            activebackground=hover_bg,
            activeforeground=fg,
            disabledforeground="#5c6678",
            relief="flat",
            bd=0,
            highlightthickness=0,
            cursor="hand2",
            padx=padx,
            pady=pady,
            font=font,
            **kwargs,
        )
        self.bind("<Enter>", self._on_enter)
        self.bind("<Leave>", self._on_leave)

    def _on_enter(self, _evt=None):
        if str(self["state"]) != "disabled":
            self.configure(bg=self._hover_bg)

    def _on_leave(self, _evt=None):
        self.configure(bg=self._bg)


class StatusPill(tk.Label):
    def __init__(self, parent: tk.Widget, text: str = "CHECKING", kind: str = "muted"):
        bg, fg = PILL_STYLES.get(kind, PILL_STYLES["muted"])
        super().__init__(
            parent,
            text=f" {text} ",
            bg=bg,
            fg=fg,
            font=("Segoe UI", 8, "bold"),
            padx=6,
            pady=2,
        )

    def set_state(self, text: str, kind: str):
        bg, fg = PILL_STYLES.get(kind, PILL_STYLES["muted"])
        self.configure(text=f" {text} ", bg=bg, fg=fg)


# ---------------------------------------------------------------------------
# Main GUI Application
# ---------------------------------------------------------------------------

class TylerTubeControlCenter:
    def __init__(self, root: tk.Tk, *, auto_start: bool = False):
        self.root = root
        self.auto_start = auto_start
        self.nginx_dir = find_nginx_dir()

        self.closing = False
        self.op_lock = threading.Lock()
        self.current_op: str | None = None
        self.ui_queue: queue.Queue = queue.Queue()

        # Watcher state (replaces scripts/tunnel-watch.mjs)
        self.auto_tunnel_var = tk.BooleanVar(value=True)
        self.auto_rebuild_var = tk.BooleanVar(value=True)
        self.autoscroll_var = tk.BooleanVar(value=True)
        self.tunnel_user_stopped = False
        self.not_ready_ticks = 0
        self.last_watcher_run = 0.0
        self.last_catalog_poll = 0.0
        self.last_public_probe = 0.0
        self.cached_catalog: dict = {}
        self.cached_redirect_meta: dict = {}
        self.cached_public_probe: dict = {}
        self.catalog_seen_sig: str | None = None
        self.catalog_seen_since: float = 0.0
        self.catalog_failed_sig: str | None = None

        self.latest_snapshot: dict = {}
        self.action_buttons: list[FlatButton] = []

        self._configure_window()
        self._build_ui()
        apply_windows_styling(self.root)

        self.log("TylerTube Control Center started.", "ok")
        if self.nginx_dir:
            self.log(f"Detected Nginx at {self.nginx_dir}", "info")
        else:
            self.log("Warning: nginx.exe not found! Run scripts/setup-windows.ps1 or set NGINX_DIR.", "warn")

        # Start background threads
        threading.Thread(target=self._poll_loop, name="status-poller", daemon=True).start()
        threading.Thread(target=self._watcher_loop, name="automation-watcher", daemon=True).start()

        # Drain UI queue regularly
        self.root.after(120, self._drain_ui_queue)
        self.root.after(1500, self._refresh_file_logs_timer)

        if self.auto_start:
            self.root.after(400, lambda: self.run_action("Starting all TylerTube services", self._op_start_all))

    # ------------------------------------------------------------------
    # Window & Layout Setup
    # ------------------------------------------------------------------

    def _configure_window(self):
        self.root.title(WINDOW_TITLE)
        self.root.configure(bg=C_BG)
        self.root.geometry("1220x860")
        self.root.minsize(1020, 700)
        if FAVICON_ICO.is_file():
            try:
                self.root.iconbitmap(str(FAVICON_ICO))
            except Exception:
                pass
        self.root.protocol("WM_DELETE_WINDOW", self._on_close)

        style = ttk.Style()
        try:
            style.theme_use("clam")
        except Exception:
            pass
        style.configure("TNotebook", background=C_CARD, borderwidth=0)
        style.configure(
            "TNotebook.Tab",
            background=C_CARD_ALT,
            foreground=C_SUB,
            padding=(12, 5),
            borderwidth=0,
            font=("Segoe UI", 9, "bold"),
        )
        style.map(
            "TNotebook.Tab",
            background=[("selected", C_BLUE)],
            foreground=[("selected", C_TEXT)],
        )

    def _make_card(self, parent: tk.Widget, title: str | None = None) -> tuple[tk.Frame, tk.Frame | None]:
        outer = tk.Frame(parent, bg=C_CARD, highlightbackground=C_BORDER, highlightthickness=1)
        header = None
        if title:
            header = tk.Frame(outer, bg=C_CARD)
            header.pack(fill="x", padx=12, pady=(10, 4))
            tk.Label(
                header,
                text=title,
                bg=C_CARD,
                fg=C_TEXT,
                font=("Segoe UI", 10, "bold"),
            ).pack(side="left")
        return outer, header

    def _reg_btn(self, btn: FlatButton) -> FlatButton:
        self.action_buttons.append(btn)
        return btn

    def _build_ui(self):
        # === Header Bar ===
        hdr = tk.Frame(self.root, bg=C_CARD, highlightbackground=C_BORDER, highlightthickness=1)
        hdr.pack(fill="x", padx=14, pady=(12, 8))

        left_hdr = tk.Frame(hdr, bg=C_CARD)
        left_hdr.pack(side="left", padx=14, pady=10)
        tk.Label(
            left_hdr,
            text="TylerTube Control Center",
            bg=C_CARD,
            fg=C_TEXT,
            font=("Segoe UI", 14, "bold"),
        ).pack(side="left")

        self.overall_pill = StatusPill(left_hdr, "CHECKING...", "muted")
        self.overall_pill.pack(side="left", padx=(12, 0))

        self.busy_lbl = tk.Label(left_hdr, text="", bg=C_CARD, fg="#38bdf8", font=("Segoe UI", 9, "italic"))
        self.busy_lbl.pack(side="left", padx=(10, 0))

        right_hdr = tk.Frame(hdr, bg=C_CARD)
        right_hdr.pack(side="right", padx=12, pady=8)

        self._reg_btn(
            FlatButton(
                right_hdr,
                "▶ Start All",
                lambda: self.run_action("Starting all services", self._op_start_all),
                bg=C_GREEN,
                hover_bg=C_GREEN_HOVER,
            )
        ).pack(side="left", padx=3)
        self._reg_btn(
            FlatButton(
                right_hdr,
                "↻ Restart All",
                lambda: self.run_action("Restarting all services", self._op_restart_all),
                bg=C_BLUE,
                hover_bg=C_BLUE_HOVER,
            )
        ).pack(side="left", padx=3)
        self._reg_btn(
            FlatButton(
                right_hdr,
                "■ Stop All",
                lambda: self.run_action("Stopping all TylerTube services", self._op_stop_all),
                bg=C_RED,
                hover_bg=C_RED_HOVER,
            )
        ).pack(side="left", padx=3)
        self._reg_btn(
            FlatButton(
                right_hdr,
                "🛠 Fix Broken Page",
                lambda: self.run_action("Auto-Repairing TylerTube", self._op_full_repair),
                bg=C_AMBER,
                hover_bg=C_AMBER_HOVER,
            )
        ).pack(side="left", padx=(8, 3))
        FlatButton(
            right_hdr,
            "⟳ Refresh",
            self.trigger_refresh_now,
            bg=C_NEUTRAL,
            hover_bg=C_NEUTRAL_HOVER,
        ).pack(side="left", padx=3)

        # === URLs & Endpoints Panel ===
        urls_card, urls_hdr = self._make_card(self.root, "Live URLs & Local Endpoints")
        urls_card.pack(fill="x", padx=14, pady=(0, 8))

        self.last_checked_lbl = tk.Label(urls_hdr, text="Polling...", bg=C_CARD, fg=C_MUTED, font=("Segoe UI", 8))
        self.last_checked_lbl.pack(side="right")

        urls_grid = tk.Frame(urls_card, bg=C_CARD)
        urls_grid.pack(fill="x", padx=12, pady=(2, 10))
        urls_grid.columnconfigure(1, weight=1)

        self.url_vars: dict[str, tk.StringVar] = {}
        self.url_badges: dict[str, StatusPill] = {}

        url_rows = [
            ("cloudflare", "Cloudflare Public URL", "Not running", "Open", True),
            ("redirect", "Published Redirect (Netlify)", read_published_redirect_fast() or "(none)", "Open", True),
            ("frontend", f"Front-End Local (Nginx :{FRONTEND_PORT})", FRONTEND_URL, "Open", False),
            ("backend", f"Back-End Local (Server :{DRIVE_PORT})", f"{BACKEND_DISPLAY_URL}  (/healthz)", "Healthz", False),
            ("vite", f"Front-End Dev (Vite :{VITE_PORT})", VITE_URL, "Open", False),
        ]

        for idx, (key, label_text, initial, open_label, is_public) in enumerate(url_rows):
            tk.Label(
                urls_grid,
                text=label_text,
                bg=C_CARD,
                fg=C_SUB,
                font=("Segoe UI", 9, "bold"),
                anchor="w",
                width=28,
            ).grid(row=idx, column=0, sticky="w", pady=2)

            var = tk.StringVar(value=initial)
            self.url_vars[key] = var
            entry = tk.Entry(
                urls_grid,
                textvariable=var,
                readonlybackground=C_CARD_ALT,
                fg="#7dd3fc" if is_public else C_TEXT,
                font=("Consolas", 9, "bold" if key == "cloudflare" else "normal"),
                relief="flat",
                state="readonly",
                bd=0,
                highlightthickness=1,
                highlightbackground=C_BORDER,
                highlightcolor=C_BLUE,
            )
            entry.grid(row=idx, column=1, sticky="ew", padx=(6, 8), pady=2, ipady=3)

            badge = StatusPill(urls_grid, "CHECKING", "muted")
            badge.grid(row=idx, column=2, padx=(0, 8), pady=2)
            self.url_badges[key] = badge

            btn_box = tk.Frame(urls_grid, bg=C_CARD)
            btn_box.grid(row=idx, column=3, sticky="e", pady=2)
            FlatButton(
                btn_box,
                open_label,
                lambda k=key: self._open_url_key(k),
                bg=C_NEUTRAL,
                hover_bg=C_NEUTRAL_HOVER,
                padx=8,
                pady=2,
                font=("Segoe UI", 8, "bold"),
            ).pack(side="left", padx=2)
            FlatButton(
                btn_box,
                "Copy",
                lambda k=key: self._copy_url_key(k),
                bg=C_NEUTRAL,
                hover_bg=C_NEUTRAL_HOVER,
                padx=8,
                pady=2,
                font=("Segoe UI", 8, "bold"),
            ).pack(side="left", padx=2)

        # === Services 2x2 Grid ===
        grid_frame = tk.Frame(self.root, bg=C_BG)
        grid_frame.pack(fill="x", padx=14, pady=(0, 8))
        grid_frame.columnconfigure(0, weight=1, uniform="svc")
        grid_frame.columnconfigure(1, weight=1, uniform="svc")

        # --- Card 1: Front-End (Nginx) ---
        fe_card, fe_hdr = self._make_card(grid_frame, f"Front-End Page (Nginx · localhost:{FRONTEND_PORT})")
        fe_card.grid(row=0, column=0, sticky="nsew", padx=(0, 5), pady=(0, 8))
        self.fe_pill = StatusPill(fe_hdr, "CHECKING", "muted")
        self.fe_pill.pack(side="right")

        self.fe_info = tk.Label(fe_card, text="Checking...", bg=C_CARD, fg=C_SUB, justify="left", anchor="w", font=("Consolas", 8))
        self.fe_info.pack(fill="x", padx=12, pady=(2, 6))

        fe_btns = tk.Frame(fe_card, bg=C_CARD)
        fe_btns.pack(fill="x", padx=12, pady=(0, 10))
        self._reg_btn(FlatButton(fe_btns, "Start", lambda: self.run_action("Starting Nginx", self._op_start_nginx), bg=C_GREEN, hover_bg=C_GREEN_HOVER, pady=3)).pack(side="left", padx=(0, 4))
        self._reg_btn(FlatButton(fe_btns, "Restart", lambda: self.run_action("Restarting Nginx", self._op_restart_nginx), bg=C_BLUE, hover_bg=C_BLUE_HOVER, pady=3)).pack(side="left", padx=4)
        self._reg_btn(FlatButton(fe_btns, "Reload", lambda: self.run_action("Reloading Nginx", self._op_reload_nginx), pady=3)).pack(side="left", padx=4)
        self._reg_btn(FlatButton(fe_btns, "Stop", lambda: self.run_action("Stopping Nginx", self._op_stop_nginx), bg=C_RED, hover_bg=C_RED_HOVER, pady=3)).pack(side="left", padx=4)
        self._reg_btn(FlatButton(fe_btns, "Rebuild UI", lambda: self.run_action("Building Front-End + Reloading Nginx", self._op_rebuild_frontend), bg=C_PURPLE, hover_bg=C_PURPLE_HOVER, pady=3)).pack(side="right")

        # --- Card 2: Back-End (server/standalone.js) ---
        be_card, be_hdr = self._make_card(grid_frame, f"Back-End Server (standalone.js · localhost:{DRIVE_PORT})")
        be_card.grid(row=0, column=1, sticky="nsew", padx=(5, 0), pady=(0, 8))
        self.be_pill = StatusPill(be_hdr, "CHECKING", "muted")
        self.be_pill.pack(side="right")

        self.be_info = tk.Label(be_card, text="Checking...", bg=C_CARD, fg=C_SUB, justify="left", anchor="w", font=("Consolas", 8))
        self.be_info.pack(fill="x", padx=12, pady=(2, 6))

        be_btns = tk.Frame(be_card, bg=C_CARD)
        be_btns.pack(fill="x", padx=12, pady=(0, 10))
        self._reg_btn(FlatButton(be_btns, "Start", lambda: self.run_action("Starting Back-End Server", self._op_start_backend), bg=C_GREEN, hover_bg=C_GREEN_HOVER, pady=3)).pack(side="left", padx=(0, 4))
        self._reg_btn(FlatButton(be_btns, "Restart", lambda: self.run_action("Restarting Back-End Server", self._op_restart_backend), bg=C_BLUE, hover_bg=C_BLUE_HOVER, pady=3)).pack(side="left", padx=4)
        self._reg_btn(FlatButton(be_btns, "Stop", lambda: self.run_action("Stopping Back-End Server", self._op_stop_backend), bg=C_RED, hover_bg=C_RED_HOVER, pady=3)).pack(side="left", padx=4)

        # --- Card 3: Cloudflare Tunnel & Auto-Updater ---
        cf_card, cf_hdr = self._make_card(grid_frame, f"Cloudflare Tunnel & Auto-Updater (:{METRICS_PORT})")
        cf_card.grid(row=1, column=0, sticky="nsew", padx=(0, 5))
        self.cf_pill = StatusPill(cf_hdr, "CHECKING", "muted")
        self.cf_pill.pack(side="right")

        self.cf_info = tk.Label(cf_card, text="Checking...", bg=C_CARD, fg=C_SUB, justify="left", anchor="w", font=("Consolas", 8))
        self.cf_info.pack(fill="x", padx=12, pady=(2, 4))

        cf_opts = tk.Frame(cf_card, bg=C_CARD)
        cf_opts.pack(fill="x", padx=12, pady=(0, 6))
        tk.Checkbutton(
            cf_opts,
            text="Auto-keep tunnel & Netlify redirect synced (30s)",
            variable=self.auto_tunnel_var,
            bg=C_CARD,
            fg=C_TEXT,
            selectcolor=C_CARD_ALT,
            activebackground=C_CARD,
            activeforeground=C_TEXT,
            font=("Segoe UI", 8),
        ).pack(anchor="w")
        tk.Checkbutton(
            cf_opts,
            text="Auto-rebuild front-end when public/videos/ changes",
            variable=self.auto_rebuild_var,
            bg=C_CARD,
            fg=C_TEXT,
            selectcolor=C_CARD_ALT,
            activebackground=C_CARD,
            activeforeground=C_TEXT,
            font=("Segoe UI", 8),
        ).pack(anchor="w")

        cf_btns = tk.Frame(cf_card, bg=C_CARD)
        cf_btns.pack(fill="x", padx=12, pady=(0, 10))
        self._reg_btn(FlatButton(cf_btns, "Start", lambda: self.run_action("Starting Cloudflare Tunnel", self._op_start_tunnel), bg=C_GREEN, hover_bg=C_GREEN_HOVER, pady=3)).pack(side="left", padx=(0, 4))
        self._reg_btn(FlatButton(cf_btns, "New URL (Restart)", lambda: self.run_action("Restarting Cloudflare Tunnel", self._op_restart_tunnel), bg=C_BLUE, hover_bg=C_BLUE_HOVER, pady=3)).pack(side="left", padx=4)
        self._reg_btn(FlatButton(cf_btns, "Stop", lambda: self.run_action("Stopping Cloudflare Tunnel", self._op_stop_tunnel), bg=C_RED, hover_bg=C_RED_HOVER, pady=3)).pack(side="left", padx=4)
        self._reg_btn(FlatButton(cf_btns, "Push Redirect", lambda: self.run_action("Publishing Redirect URL", self._op_push_redirect), bg=C_PURPLE, hover_bg=C_PURPLE_HOVER, pady=3)).pack(side="right")

        # --- Card 4: Vite Dev Server + Recovery Tools ---
        dev_card, dev_hdr = self._make_card(grid_frame, f"Vite Dev Server (Optional · localhost:{VITE_PORT}) & Quick Fixes")
        dev_card.grid(row=1, column=1, sticky="nsew", padx=(5, 0))
        self.vite_pill = StatusPill(dev_hdr, "STOPPED", "muted")
        self.vite_pill.pack(side="right")

        self.vite_info = tk.Label(
            dev_card,
            text="Optional dev mode with hot-reload (not needed when Nginx :8080 is running).",
            bg=C_CARD,
            fg=C_SUB,
            justify="left",
            anchor="w",
            font=("Consolas", 8),
        )
        self.vite_info.pack(fill="x", padx=12, pady=(2, 6))

        vite_btns = tk.Frame(dev_card, bg=C_CARD)
        vite_btns.pack(fill="x", padx=12, pady=(0, 8))
        self._reg_btn(FlatButton(vite_btns, "Start Dev", lambda: self.run_action("Starting Vite Dev Server", self._op_start_vite), bg=C_GREEN, hover_bg=C_GREEN_HOVER, pady=3)).pack(side="left", padx=(0, 4))
        self._reg_btn(FlatButton(vite_btns, "Restart Dev", lambda: self.run_action("Restarting Vite Dev Server", self._op_restart_vite), bg=C_BLUE, hover_bg=C_BLUE_HOVER, pady=3)).pack(side="left", padx=4)
        self._reg_btn(FlatButton(vite_btns, "Stop Dev", lambda: self.run_action("Stopping Vite Dev Server", self._op_stop_vite), bg=C_RED, hover_bg=C_RED_HOVER, pady=3)).pack(side="left", padx=4)

        tk.Frame(dev_card, bg=C_BORDER, height=1).pack(fill="x", padx=12, pady=(2, 6))

        fix_row1 = tk.Frame(dev_card, bg=C_CARD)
        fix_row1.pack(fill="x", padx=12, pady=(0, 4))
        self._reg_btn(FlatButton(fix_row1, "Sync nginx.conf", lambda: self.run_action("Syncing & Testing nginx.conf", self._op_sync_nginx), pady=3, font=("Segoe UI", 8, "bold"))).pack(side="left", padx=(0, 4))
        self._reg_btn(FlatButton(fix_row1, "Gen Thumbnails", lambda: self.run_action("Generating Missing Thumbnails", self._op_thumbnails), pady=3, font=("Segoe UI", 8, "bold"))).pack(side="left", padx=4)
        self._reg_btn(FlatButton(fix_row1, "Check & Test", lambda: self.run_action("Running Static Check & Unit Tests", self._op_check_and_test), pady=3, font=("Segoe UI", 8, "bold"))).pack(side="left", padx=4)

        fix_row2 = tk.Frame(dev_card, bg=C_CARD)
        fix_row2.pack(fill="x", padx=12, pady=(0, 10))
        self._reg_btn(FlatButton(fix_row2, "Check Tools", lambda: self.run_action("Checking System Tools", self._op_check_tools), pady=3, font=("Segoe UI", 8, "bold"))).pack(side="left", padx=(0, 4))
        self._reg_btn(FlatButton(fix_row2, "Clean .uploads", lambda: self.run_action("Cleaning Partial Uploads", self._op_clean_uploads), pady=3, font=("Segoe UI", 8, "bold"))).pack(side="left", padx=4)
        self._reg_btn(FlatButton(fix_row2, "Kill Legacy Watchers", lambda: self.run_action("Killing Legacy Watchers/Wrappers", self._op_kill_legacy), bg="#4b2226", hover_bg=C_RED, pady=3, font=("Segoe UI", 8, "bold"))).pack(side="left", padx=4)

        # === Live Tabbed Logs Panel ===
        logs_card, logs_hdr = self._make_card(self.root, "Live Activity & Service Logs")
        logs_card.pack(fill="both", expand=True, padx=14, pady=(0, 12))

        tk.Checkbutton(
            logs_hdr,
            text="Auto-scroll",
            variable=self.autoscroll_var,
            bg=C_CARD,
            fg=C_SUB,
            selectcolor=C_CARD_ALT,
            activebackground=C_CARD,
            activeforeground=C_TEXT,
            font=("Segoe UI", 8),
        ).pack(side="right", padx=(8, 0))
        FlatButton(logs_hdr, "Open Logs Folder", self._open_logs_folder, pady=2, padx=8, font=("Segoe UI", 8, "bold")).pack(side="right", padx=3)
        FlatButton(logs_hdr, "Refresh Tabs", self._refresh_file_logs, pady=2, padx=8, font=("Segoe UI", 8, "bold")).pack(side="right", padx=3)
        FlatButton(logs_hdr, "Clear Activity", self._clear_activity_log, pady=2, padx=8, font=("Segoe UI", 8, "bold")).pack(side="right", padx=3)

        self.notebook = ttk.Notebook(logs_card)
        self.notebook.pack(fill="both", expand=True, padx=10, pady=(2, 10))

        self.log_widgets: dict[str, tk.Text] = {}
        tabs = [
            ("activity", "Control Center"),
            ("backend", "Back-End Log"),
            ("cloudflared", "Cloudflare Log"),
            ("nginx", "Nginx Error Log"),
        ]
        for key, label in tabs:
            frame = tk.Frame(self.notebook, bg="#0a0e14")
            txt = tk.Text(
                frame,
                bg="#0a0e14",
                fg="#d2dce8",
                insertbackground=C_TEXT,
                font=("Consolas", 9),
                relief="flat",
                wrap="word",
                state="disabled",
                padx=8,
                pady=6,
            )
            sb = tk.Scrollbar(frame, command=txt.yview)
            txt.configure(yscrollcommand=sb.set)
            sb.pack(side="right", fill="y")
            txt.pack(side="left", fill="both", expand=True)

            txt.tag_configure("ok", foreground="#4ade80")
            txt.tag_configure("warn", foreground="#fbbf24")
            txt.tag_configure("err", foreground="#f87171")
            txt.tag_configure("info", foreground="#7dd3fc")
            txt.tag_configure("cmd", foreground="#c084fc")
            txt.tag_configure("ts", foreground="#64748b")

            self.log_widgets[key] = txt
            self.notebook.add(frame, text=label)

    # ------------------------------------------------------------------
    # Thread-Safe Logging & UI Updates
    # ------------------------------------------------------------------

    def log(self, message: str, level: str = "plain"):
        self.ui_queue.put(("log", now_stamp(), message, level))

    def _append_log_ui(self, ts: str, message: str, level: str):
        w = self.log_widgets["activity"]
        w.configure(state="normal")
        w.insert("end", f"[{ts}] ", "ts")
        tag = level if level in ("ok", "warn", "err", "info", "cmd") else None
        w.insert("end", f"{message}\n", tag)
        if self.autoscroll_var.get():
            w.see("end")
        w.configure(state="disabled")

    def _clear_activity_log(self):
        w = self.log_widgets["activity"]
        w.configure(state="normal")
        w.delete("1.0", "end")
        w.configure(state="disabled")

    def _open_logs_folder(self):
        try:
            os.startfile(str(TEMP_DIR))
        except Exception as exc:
            self.log(f"Could not open temp logs folder: {exc}", "err")

    def _refresh_file_logs_timer(self):
        if self.closing:
            return
        self._refresh_file_logs()
        self.root.after(4000, self._refresh_file_logs_timer)

    def _refresh_file_logs(self):
        nginx_err = (self.nginx_dir / "logs" / "error.log") if self.nginx_dir else Path(r"C:\nginx\logs\error.log")
        mapping = {
            "backend": DRIVE_LOG,
            "cloudflared": CLOUDFLARED_LOG,
            "nginx": nginx_err,
        }
        for key, path in mapping.items():
            content = tail_file(path)
            w = self.log_widgets[key]
            at_bottom = self.autoscroll_var.get()
            w.configure(state="normal")
            current = w.get("1.0", "end-1c")
            if current != content:
                w.delete("1.0", "end")
                w.insert("end", content)
                if at_bottom:
                    w.see("end")
            w.configure(state="disabled")

    def _set_busy(self, label: str | None):
        self.current_op = label
        self.ui_queue.put(("busy", label))

    def _apply_busy_ui(self, label: str | None):
        state = "disabled" if label else "normal"
        for btn in self.action_buttons:
            btn.configure(state=state)
        self.busy_lbl.configure(text=f"Working: {label}..." if label else "")

    def _drain_ui_queue(self):
        if self.closing:
            return
        try:
            while True:
                item = self.ui_queue.get_nowait()
                kind = item[0]
                if kind == "log":
                    self._append_log_ui(item[1], item[2], item[3])
                elif kind == "busy":
                    self._apply_busy_ui(item[1])
                elif kind == "snapshot":
                    self._render_snapshot(item[1])
        except queue.Empty:
            pass
        self.root.after(120, self._drain_ui_queue)

    # ------------------------------------------------------------------
    # URL Open / Copy Helpers
    # ------------------------------------------------------------------

    def _resolve_url_value(self, key: str) -> str:
        if key == "cloudflare":
            return self.latest_snapshot.get("tunnel_url") or ""
        if key == "redirect":
            return self.latest_snapshot.get("published_url") or ""
        if key == "frontend":
            return FRONTEND_URL
        if key == "backend":
            return f"{BACKEND_DISPLAY_URL}/healthz"
        if key == "vite":
            return VITE_URL
        return ""

    def _open_url_key(self, key: str):
        url = self._resolve_url_value(key)
        if not url or not url.startswith("http"):
            self.log(f"No live URL available for '{key}' yet.", "warn")
            return
        webbrowser.open(url)
        self.log(f"Opened {url} in browser.", "info")

    def _copy_url_key(self, key: str):
        url = self._resolve_url_value(key)
        if key == "backend":
            url = BACKEND_DISPLAY_URL
        if not url:
            self.log(f"Nothing to copy for '{key}'.", "warn")
            return
        self.root.clipboard_clear()
        self.root.clipboard_append(url)
        self.log(f"Copied to clipboard: {url}", "ok")

    # ------------------------------------------------------------------
    # Background Status Poller
    # ------------------------------------------------------------------

    def trigger_refresh_now(self):
        self.last_catalog_poll = 0.0
        self.last_public_probe = 0.0
        threading.Thread(target=self._poll_once, daemon=True).start()

    def _poll_loop(self):
        while not self.closing:
            try:
                self._poll_once()
            except Exception as exc:
                self.log(f"Status poll error: {exc}", "warn")
            for _ in range(int(POLL_INTERVAL_SEC * 5)):
                if self.closing:
                    return
                time.sleep(0.2)

    def _poll_once(self):
        self.nginx_dir = self.nginx_dir or find_nginx_dir()
        rows = query_relevant_processes()
        procs = classify_tylertube_processes(rows, self.nginx_dir)

        fe_root = http_probe(f"{FRONTEND_PROBE_URL}/", timeout=2.0)
        fe_api = http_probe(f"{FRONTEND_PROBE_URL}/api/state", timeout=2.0)
        be_health = http_probe(f"{BACKEND_URL}/healthz", timeout=2.0)
        be_api = http_probe(f"{BACKEND_URL}/api/state", timeout=2.0)
        vite_probe = http_probe(f"{VITE_PROBE_URL}/", timeout=1.5) if procs["vite"] else {"ok": False, "status": 0, "ms": 0}

        # Cloudflare metrics
        cf_quick = http_json(f"http://{METRICS_ADDR}/quicktunnel", timeout=1.2)
        cf_ready = http_probe(f"http://{METRICS_ADDR}/ready", timeout=1.2)
        tunnel_url = f"https://{cf_quick['hostname']}" if cf_quick and cf_quick.get("hostname") else None

        now = time.time()
        # Poll catalog & git redirect status every 15s (fast enough, low overhead)
        if now - self.last_catalog_poll >= 15.0:
            self.last_catalog_poll = now
            cat = run_gui_ops("catalog-status", timeout=12.0)
            if cat.get("ok"):
                self.cached_catalog = cat
            red = run_gui_ops("redirect-status", timeout=12.0)
            if red.get("ok"):
                self.cached_redirect_meta = red

        published_url = read_published_redirect_fast() or self.cached_redirect_meta.get("publishedUrl")
        unpushed = bool(self.cached_redirect_meta.get("unpushedCommits", False))

        # Probe public Cloudflare URL every 20s when tunnel is up
        if tunnel_url and (now - self.last_public_probe >= 20.0 or self.cached_public_probe.get("url") != tunnel_url):
            self.last_public_probe = now
            pub = http_probe(f"{tunnel_url}/", timeout=5.0)
            self.cached_public_probe = {"url": tunnel_url, **pub}
        elif not tunnel_url:
            self.cached_public_probe = {}

        # Port occupant check if backend process isn't ours but port 5180 is bound
        port_5180_pid = None
        if not procs["backend"] and not be_health["ok"]:
            port_5180_pid = find_listening_pid_on_port(DRIVE_PORT)

        snap = {
            "ts": now_stamp(),
            "procs": procs,
            "fe_root": fe_root,
            "fe_api": fe_api,
            "be_health": be_health,
            "be_api": be_api,
            "vite_probe": vite_probe,
            "tunnel_url": tunnel_url,
            "cf_ready": cf_ready["ok"],
            "published_url": published_url,
            "unpushed": unpushed,
            "public_probe": self.cached_public_probe,
            "catalog": self.cached_catalog,
            "port_5180_pid": port_5180_pid,
        }
        self.latest_snapshot = snap
        self.ui_queue.put(("snapshot", snap))

    def _render_snapshot(self, snap: dict):
        procs = snap["procs"]
        fe_root = snap["fe_root"]
        fe_api = snap["fe_api"]
        be_health = snap["be_health"]
        be_api = snap["be_api"]
        vite_probe = snap["vite_probe"]
        tunnel_url = snap["tunnel_url"]
        cf_ready = snap["cf_ready"]
        published_url = snap["published_url"]
        unpushed = snap["unpushed"]
        pub_probe = snap["public_probe"]
        catalog = snap["catalog"]

        self.last_checked_lbl.configure(text=f"Updated {snap['ts']}")

        # --- Front-End Card ---
        nginx_pids = [str(p["pid"]) for p in procs["nginx"]]
        fe_up = fe_root["ok"]
        fe_proxy_ok = fe_api["ok"]
        if fe_up and fe_proxy_ok:
            self.fe_pill.set_state("ONLINE", "ok")
            self.url_badges["frontend"].set_state(f"200 OK ({fe_root['ms']}ms)", "ok")
        elif fe_up and not fe_proxy_ok:
            self.fe_pill.set_state("PROXY 502", "warn")
            self.url_badges["frontend"].set_state(f"API HTTP {fe_api['status'] or 'ERR'}", "warn")
        elif nginx_pids:
            self.fe_pill.set_state("DEGRADED", "warn")
            self.url_badges["frontend"].set_state(f"HTTP {fe_root['status'] or 'ERR'}", "warn")
        else:
            self.fe_pill.set_state("STOPPED", "err")
            self.url_badges["frontend"].set_state("OFFLINE", "err")

        cat_line = "Catalog: checking..."
        if catalog:
            if not catalog.get("distExists"):
                cat_line = "dist/: MISSING (click Rebuild UI!)"
            elif catalog.get("upToDate"):
                built_at = (catalog.get("builtAt") or "")[:19].replace("T", " ")
                cat_line = f"Catalog: Up to date ({catalog.get('files', 0)} files, built {built_at}Z)"
            else:
                cat_line = f"Catalog: OUTDATED ({catalog.get('files', 0)} files changed — rebuild needed)"

        self.fe_info.configure(
            text=(
                f"PID(s): {', '.join(nginx_pids) if nginx_pids else 'none'}   |   "
                f"GET /: {fe_root['status'] or 'down'} ({fe_root['ms']}ms)   |   "
                f"/api/state: {fe_api['status'] or 'down'}\n"
                f"{cat_line}"
            )
        )

        # --- Back-End Card ---
        be_pids = [str(p["pid"]) for p in procs["backend"]]
        be_ok = be_health["ok"]
        if be_ok and be_api["ok"]:
            self.be_pill.set_state("ONLINE", "ok")
            self.url_badges["backend"].set_state(f"HEALTHY ({be_health['ms']}ms)", "ok")
        elif be_ok:
            self.be_pill.set_state("PARTIAL", "warn")
            self.url_badges["backend"].set_state("API WARN", "warn")
        elif be_pids:
            self.be_pill.set_state("UNHEALTHY", "warn")
            self.url_badges["backend"].set_state("UNHEALTHY", "warn")
        else:
            self.be_pill.set_state("STOPPED", "err")
            self.url_badges["backend"].set_state("OFFLINE", "err")

        extra_be = ""
        if procs["restart_wrapper"]:
            extra_be = f"  [!] Legacy wrapper PID: {', '.join(str(p['pid']) for p in procs['restart_wrapper'])}"
        elif snap["port_5180_pid"]:
            extra_be = f"  [!] Port {DRIVE_PORT} held by PID {snap['port_5180_pid']}"

        self.be_info.configure(
            text=(
                f"PID(s): {', '.join(be_pids) if be_pids else 'none'}{extra_be}\n"
                f"/healthz: {be_health['status'] or 'down'} ({be_health['ms']}ms)   |   "
                f"/api/state: {be_api['status'] or 'down'} ({be_api['ms']}ms)"
            )
        )

        # --- Cloudflare Tunnel & Redirect Card ---
        cf_pids = [str(p["pid"]) for p in procs["cloudflared"]]
        self.url_vars["cloudflare"].set(tunnel_url or "Not running — click Start or Start All")
        self.url_vars["redirect"].set(published_url or "(none published yet)")

        if tunnel_url and cf_ready:
            self.cf_pill.set_state("CONNECTED", "ok")
            if pub_probe.get("ok"):
                self.url_badges["cloudflare"].set_state(f"PUBLIC 200 ({pub_probe['ms']}ms)", "ok")
            elif pub_probe.get("status"):
                self.url_badges["cloudflare"].set_state(f"PUBLIC HTTP {pub_probe['status']}", "warn")
            else:
                self.url_badges["cloudflare"].set_state("CONNECTED", "info")
        elif cf_pids and tunnel_url:
            self.cf_pill.set_state("CONNECTING", "warn")
            self.url_badges["cloudflare"].set_state("NOT READY", "warn")
        elif cf_pids:
            self.cf_pill.set_state("STARTING", "info")
            self.url_badges["cloudflare"].set_state("STARTING...", "info")
        else:
            self.cf_pill.set_state("STOPPED", "err")
            self.url_badges["cloudflare"].set_state("OFFLINE", "err")

        # Redirect sync badge
        if tunnel_url and published_url == tunnel_url and not unpushed:
            self.url_badges["redirect"].set_state("SYNCED ✓", "ok")
        elif unpushed:
            self.url_badges["redirect"].set_state("UNPUSHED COMMIT", "warn")
        elif tunnel_url and published_url != tunnel_url:
            self.url_badges["redirect"].set_state("OUT OF SYNC", "warn")
        elif published_url:
            self.url_badges["redirect"].set_state("SET", "muted")
        else:
            self.url_badges["redirect"].set_state("NOT SET", "muted")

        legacy_note = ""
        if procs["tunnel_watch"]:
            legacy_note = f"  [!] Legacy tunnel-watch.mjs PID: {', '.join(str(p['pid']) for p in procs['tunnel_watch'])}"

        self.cf_info.configure(
            text=(
                f"PID(s): {', '.join(cf_pids) if cf_pids else 'none'}   |   "
                f"Ready: {'YES' if cf_ready else 'NO'}   |   Target: {FRONTEND_URL}{legacy_note}"
            )
        )

        # --- Vite Dev Card ---
        vite_pids = [str(p["pid"]) for p in procs["vite"]]
        if vite_pids and vite_probe["ok"]:
            self.vite_pill.set_state("RUNNING", "ok")
            self.url_badges["vite"].set_state(f"200 OK ({vite_probe['ms']}ms)", "ok")
            self.vite_info.configure(text=f"PID(s): {', '.join(vite_pids)}   |   Live hot-reload dev server active.")
        elif vite_pids:
            self.vite_pill.set_state("STARTING", "info")
            self.url_badges["vite"].set_state("STARTING", "info")
            self.vite_info.configure(text=f"PID(s): {', '.join(vite_pids)}   |   Waiting for port {VITE_PORT}...")
        else:
            self.vite_pill.set_state("STOPPED", "muted")
            self.url_badges["vite"].set_state("OFF", "muted")
            self.vite_info.configure(text="Optional dev mode with hot-reload (not needed when Nginx :8080 is running).")

        # --- Overall Header Pill ---
        if fe_up and fe_proxy_ok and be_ok and tunnel_url and cf_ready:
            if published_url == tunnel_url and not unpushed:
                self.overall_pill.set_state("ALL SYSTEMS HEALTHY", "ok")
            else:
                self.overall_pill.set_state("ONLINE · REDIRECT SYNCING", "info")
        elif fe_up or be_ok or tunnel_url:
            self.overall_pill.set_state("PARTIALLY RUNNING / DEGRADED", "warn")
        else:
            self.overall_pill.set_state("OFFLINE", "err")

    # ------------------------------------------------------------------
    # Built-in Automation Watcher (Replaces scripts/tunnel-watch.mjs)
    # ------------------------------------------------------------------

    def _watcher_loop(self):
        # Give initial startup a brief moment before first automatic tick
        for _ in range(40):
            if self.closing:
                return
            time.sleep(0.25)

        while not self.closing:
            try:
                if not self.current_op:
                    self._watcher_tick()
            except Exception as exc:
                self.log(f"[watcher] error: {exc}", "warn")

            for _ in range(int(WATCHER_INTERVAL_SEC * 4)):
                if self.closing:
                    return
                time.sleep(0.25)

    def _watcher_tick(self):
        # 1) Tunnel keeper + Netlify redirect auto-sync
        if self.auto_tunnel_var.get() and not self.tunnel_user_stopped:
            if self.op_lock.acquire(blocking=False):
                try:
                    self._auto_tunnel_tick_locked()
                finally:
                    self.op_lock.release()

        # 2) Auto-rebuild when public/videos/ changes and stays stable for 60s
        if self.auto_rebuild_var.get():
            cat = run_gui_ops("catalog-status", timeout=15.0)
            if cat.get("ok"):
                self.cached_catalog = cat
                current = cat.get("current")
                built = cat.get("built")
                now = time.time()
                if current != self.catalog_seen_sig:
                    self.catalog_seen_sig = current
                    self.catalog_seen_since = now

                if (
                    built
                    and current
                    and current != built
                    and current != self.catalog_failed_sig
                    and (now - self.catalog_seen_since) >= AUTO_REBUILD_STABLE_SEC
                ):
                    if self.op_lock.acquire(blocking=False):
                        try:
                            self._set_busy("Auto-rebuilding catalog")
                            self.log(
                                f"[auto-rebuild] public/videos/ changed ({cat.get('files', 0)} files); rebuilding front-end...",
                                "info",
                            )
                            ok = self._op_rebuild_frontend()
                            if ok:
                                self.catalog_failed_sig = None
                                self.log("[auto-rebuild] New catalog is live!", "ok")
                            else:
                                self.catalog_failed_sig = current
                                self.log("[auto-rebuild] Build failed; will retry on next folder change.", "err")
                        finally:
                            self._set_busy(None)
                            self.op_lock.release()

    def _auto_tunnel_tick_locked(self):
        rows = query_relevant_processes()
        procs = classify_tylertube_processes(rows, self.nginx_dir)

        # Only auto-start tunnel if Nginx frontend is actually up
        fe_up = http_probe(f"{FRONTEND_PROBE_URL}/", timeout=2.0)["ok"]
        cf_quick = http_json(f"http://{METRICS_ADDR}/quicktunnel", timeout=1.5)
        cf_ready = http_probe(f"http://{METRICS_ADDR}/ready", timeout=1.5)["ok"]
        tunnel_url = f"https://{cf_quick['hostname']}" if cf_quick and cf_quick.get("hostname") else None

        if not procs["cloudflared"] or not tunnel_url:
            if not fe_up:
                return
            self._set_busy("Auto-starting Cloudflare tunnel")
            try:
                self.log("[watcher] Cloudflare tunnel not running — starting automatically...", "info")
                self._op_start_tunnel()
            finally:
                self._set_busy(None)
            return

        # Health check: restart if disconnected for MAX_NOT_READY_TICKS consecutive ticks (~2 min)
        if not cf_ready:
            self.not_ready_ticks += 1
            self.log(
                f"[watcher] Tunnel disconnected ({self.not_ready_ticks}/{MAX_NOT_READY_TICKS})",
                "warn",
            )
            if self.not_ready_ticks >= MAX_NOT_READY_TICKS:
                self.not_ready_ticks = 0
                self._set_busy("Auto-restarting disconnected tunnel")
                try:
                    self.log("[watcher] Tunnel stayed disconnected — restarting for fresh URL...", "warn")
                    self._op_restart_tunnel()
                finally:
                    self._set_busy(None)
            return
        else:
            self.not_ready_ticks = 0

        # Check if redirect-site matches current tunnel_url
        red = run_gui_ops("redirect-status", timeout=12.0)
        if red.get("ok"):
            self.cached_redirect_meta = red
            published = red.get("publishedUrl")
            unpushed = bool(red.get("unpushedCommits"))
            if published != tunnel_url or unpushed:
                self._set_busy("Syncing Netlify redirect")
                try:
                    self.log(f"[watcher] Publishing updated Cloudflare URL to redirect-site: {tunnel_url}", "info")
                    self._publish_redirect_url(tunnel_url)
                finally:
                    self._set_busy(None)

    # ------------------------------------------------------------------
    # Action Runner Wrapper
    # ------------------------------------------------------------------

    def run_action(self, title: str, fn):
        def worker():
            if not self.op_lock.acquire(blocking=False):
                self.log(f"Another action is already running ({self.current_op}). Please wait.", "warn")
                return
            self._set_busy(title)
            try:
                self.log(f"▸ {title}", "cmd")
                fn()
            except Exception as exc:
                self.log(f"✗ {title} failed: {exc}", "err")
            finally:
                self._set_busy(None)
                self.op_lock.release()
                self.last_catalog_poll = 0.0
                self.last_public_probe = 0.0
                self._poll_once()

        threading.Thread(target=worker, daemon=True).start()

    # ------------------------------------------------------------------
    # Core Operations (Backend, Nginx, Tunnel, Vite, Repair)
    # ------------------------------------------------------------------

    def _run_streamed_command(self, cmd: list[str], *, shell: bool = False, cwd: Path = REPO_ROOT) -> bool:
        proc = subprocess.Popen(
            cmd,
            cwd=str(cwd),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            shell=shell,
            creationflags=CREATE_NO_WINDOW,
        )
        assert proc.stdout is not None
        for raw_line in proc.stdout:
            line = raw_line.rstrip()
            if line:
                self.log(f"  {line}")
        rc = proc.wait()
        return rc == 0

    def _op_kill_legacy(self):
        rows = query_relevant_processes()
        procs = classify_tylertube_processes(rows, self.nginx_dir)
        targets = procs["tunnel_watch"] + procs["restart_wrapper"]
        if not targets:
            self.log("No legacy tunnel-watch.mjs or restart-server.mjs wrappers found.", "ok")
            return
        for p in targets:
            self.log(f"Stopping legacy process PID {p['pid']}: {p['cmd']}", "warn")
            kill_pid(p["pid"])
        time.sleep(0.4)
        self.log(f"Stopped {len(targets)} legacy process(es).", "ok")

    # --- Back-End ---

    def _op_stop_backend(self):
        rows = query_relevant_processes()
        procs = classify_tylertube_processes(rows, self.nginx_dir)
        targets = procs["restart_wrapper"] + procs["backend"]
        if not targets:
            self.log("Back-End server is already stopped.", "info")
            return
        for p in targets:
            self.log(f"Stopping Back-End PID {p['pid']}...", "info")
            kill_pid(p["pid"])
        time.sleep(0.5)
        self.log("Back-End server stopped.", "ok")

    def _op_start_backend(self) -> bool:
        rows = query_relevant_processes()
        procs = classify_tylertube_processes(rows, self.nginx_dir)
        if procs["backend"] and http_probe(f"{BACKEND_URL}/healthz", timeout=1.5)["ok"]:
            self.log(f"Back-End server already healthy on :{DRIVE_PORT}.", "ok")
            return True

        # Clean any dead/unhealthy standalone or wrapper processes first
        for p in procs["restart_wrapper"] + procs["backend"]:
            kill_pid(p["pid"])
        time.sleep(0.3)

        node_exe = find_executable("node")
        pid = spawn_detached([node_exe, str(STANDALONE_SCRIPT)], cwd=REPO_ROOT, log_file=DRIVE_LOG)
        self.log(f"Started Back-End server PID {pid} (log: {DRIVE_LOG})", "info")

        for _ in range(25):
            time.sleep(0.3)
            probe = http_probe(f"{BACKEND_URL}/healthz", timeout=1.2)
            if probe["ok"]:
                self.log(f"Back-End healthy at {BACKEND_URL}/healthz ({probe['ms']}ms).", "ok")
                return True

        self.log(f"Back-End did not answer on :{DRIVE_PORT}/healthz. Check Back-End Log tab!", "err")
        return False

    def _op_restart_backend(self) -> bool:
        self._op_stop_backend()
        return self._op_start_backend()

    # --- Front-End (Nginx) ---

    def _op_sync_nginx(self) -> bool:
        res = run_gui_ops("sync-nginx", timeout=20.0)
        if res.get("nginxDir"):
            self.nginx_dir = Path(res["nginxDir"])
        if res.get("changed"):
            self.log(f"Updated {res.get('nginxConf')} from repo nginx.conf.", "info")
        if res.get("output"):
            for line in str(res["output"]).splitlines():
                self.log(f"  {line}")
        if res.get("ok"):
            self.log("nginx.conf syntax test passed (nginx -t).", "ok")
            return True
        self.log(f"nginx.conf sync/test failed: {res.get('error') or res.get('output')}", "err")
        return False

    def _op_stop_nginx(self):
        self.nginx_dir = self.nginx_dir or find_nginx_dir()
        rows = query_relevant_processes()
        procs = classify_tylertube_processes(rows, self.nginx_dir)
        if not procs["nginx"]:
            self.log("Nginx is already stopped.", "info")
            return
        if self.nginx_dir:
            nginx_exe = str(self.nginx_dir / "nginx.exe")
            run_hidden([nginx_exe, "-s", "quit", "-p", str(self.nginx_dir)], cwd=self.nginx_dir, timeout=5.0)
            time.sleep(0.6)
        # Verify stopped; force kill any stragglers
        rows2 = query_relevant_processes()
        procs2 = classify_tylertube_processes(rows2, self.nginx_dir)
        for p in procs2["nginx"]:
            kill_pid(p["pid"])
        time.sleep(0.3)
        self.log("Nginx stopped.", "ok")

    def _op_start_nginx(self) -> bool:
        self.nginx_dir = self.nginx_dir or find_nginx_dir()
        if not self.nginx_dir:
            self.log("Could not find nginx.exe (expected C:\\nginx or NGINX_DIR).", "err")
            return False

        if not self._op_sync_nginx():
            return False

        rows = query_relevant_processes()
        procs = classify_tylertube_processes(rows, self.nginx_dir)
        nginx_exe = str(self.nginx_dir / "nginx.exe")
        if procs["nginx"]:
            res = run_hidden([nginx_exe, "-s", "reload", "-p", str(self.nginx_dir)], cwd=self.nginx_dir, timeout=10.0)
            if res.returncode == 0:
                self.log("Reloaded running Nginx.", "ok")
            else:
                self.log(f"Reload failed ({res.stderr.strip()}); doing clean restart...", "warn")
                self._op_stop_nginx()
                spawn_detached([nginx_exe, "-p", str(self.nginx_dir)], cwd=self.nginx_dir)
        else:
            pid = spawn_detached([nginx_exe, "-p", str(self.nginx_dir)], cwd=self.nginx_dir)
            self.log(f"Started Nginx PID {pid} ({nginx_exe})", "info")

        for _ in range(15):
            time.sleep(0.3)
            probe = http_probe(f"{FRONTEND_PROBE_URL}/", timeout=2.0)
            if probe["ok"]:
                self.log(f"Front-End responding at {FRONTEND_URL}/ (HTTP 200, {probe['ms']}ms).", "ok")
                return True
        self.log(f"Front-End did not respond at {FRONTEND_URL}/. Check Nginx Error Log tab!", "err")
        return False

    def _op_reload_nginx(self) -> bool:
        return self._op_start_nginx()

    def _op_restart_nginx(self) -> bool:
        self._op_stop_nginx()
        return self._op_start_nginx()

    # --- Cloudflare Tunnel & Redirect ---

    def _op_stop_tunnel(self):
        self.tunnel_user_stopped = True
        rows = query_relevant_processes()
        procs = classify_tylertube_processes(rows, self.nginx_dir)
        # Also stop any legacy tunnel-watch.mjs so it doesn't respawn cloudflared behind our back
        for p in procs["tunnel_watch"]:
            self.log(f"Stopping legacy tunnel-watch.mjs PID {p['pid']}...", "warn")
            kill_pid(p["pid"])
        if not procs["cloudflared"]:
            self.log("TylerTube Cloudflare tunnel is already stopped.", "info")
            return
        for p in procs["cloudflared"]:
            self.log(f"Stopping TylerTube cloudflared PID {p['pid']}...", "info")
            kill_pid(p["pid"])
        time.sleep(0.5)
        self.log("Cloudflare tunnel stopped (auto-start paused until you click Start).", "ok")

    def _publish_redirect_url(self, tunnel_url: str) -> bool:
        self.log(f"Checking public reachability of {tunnel_url} before publishing...", "info")
        reachable = False
        for attempt in range(1, 7):
            p = http_probe(f"{tunnel_url}/", timeout=5.0)
            if p["ok"]:
                reachable = True
                self.log(f"Public URL answered HTTP 200 ({p['ms']}ms) on attempt {attempt}.", "ok")
                break
            time.sleep(2.0)
        if not reachable:
            self.log("Public DNS still propagating — publishing redirect URL anyway.", "warn")

        res = run_gui_ops("publish-redirect", tunnel_url, timeout=60.0)
        if res.get("ok"):
            result = res.get("result")
            if result == "pushed":
                self.log(f"Redirect pushed to GitHub/Netlify -> {tunnel_url}", "ok")
            else:
                self.log(f"Redirect already current ({result}): {tunnel_url}", "ok")
            return True
        self.log(f"Failed to push redirect: {res.get('error')}", "err")
        return False

    def _op_start_tunnel(self) -> str | None:
        self.tunnel_user_stopped = False
        # Kill any stray legacy tunnel-watch.mjs first
        rows = query_relevant_processes()
        procs = classify_tylertube_processes(rows, self.nginx_dir)
        for p in procs["tunnel_watch"]:
            self.log(f"Stopping legacy tunnel-watch.mjs PID {p['pid']} (GUI manages updates now).", "warn")
            kill_pid(p["pid"])

        # Reuse running TylerTube tunnel if already healthy
        cf_quick = http_json(f"http://{METRICS_ADDR}/quicktunnel", timeout=1.5)
        if procs["cloudflared"] and cf_quick and cf_quick.get("hostname"):
            url = f"https://{cf_quick['hostname']}"
            self.log(f"Reusing existing Cloudflare tunnel: {url}", "ok")
            if self.auto_tunnel_var.get():
                self._publish_redirect_url(url)
            return url

        # Clean any stale/broken TylerTube cloudflared
        for p in procs["cloudflared"]:
            kill_pid(p["pid"])
        time.sleep(0.4)

        cf_exe = find_executable("cloudflared")
        pid = spawn_detached(
            [
                cf_exe,
                "tunnel",
                "--no-autoupdate",
                "--url",
                FRONTEND_URL,
                "--metrics",
                METRICS_ADDR,
            ],
            cwd=REPO_ROOT,
            log_file=CLOUDFLARED_LOG,
        )
        self.log(f"Started cloudflared PID {pid} -> {FRONTEND_URL} (metrics {METRICS_ADDR})", "info")

        tunnel_url = None
        for _ in range(60):
            time.sleep(0.5)
            q = http_json(f"http://{METRICS_ADDR}/quicktunnel", timeout=1.5)
            if q and q.get("hostname"):
                tunnel_url = f"https://{q['hostname']}"
                break

        if not tunnel_url:
            self.log(f"cloudflared did not report a hostname in 30s. Check Cloudflare Log tab!", "err")
            return None

        self.log(f"Cloudflare Quick Tunnel live: {tunnel_url}", "ok")
        self.not_ready_ticks = 0
        if self.auto_tunnel_var.get():
            self._publish_redirect_url(tunnel_url)
        return tunnel_url

    def _op_restart_tunnel(self) -> str | None:
        self._op_stop_tunnel()
        time.sleep(0.4)
        return self._op_start_tunnel()

    def _op_push_redirect(self):
        cf_quick = http_json(f"http://{METRICS_ADDR}/quicktunnel", timeout=1.5)
        if not cf_quick or not cf_quick.get("hostname"):
            self.log("No active Cloudflare tunnel URL found. Start the tunnel first.", "err")
            return
        url = f"https://{cf_quick['hostname']}"
        self._publish_redirect_url(url)

    # --- Vite Dev Server (Optional) ---

    def _op_stop_vite(self):
        rows = query_relevant_processes()
        procs = classify_tylertube_processes(rows, self.nginx_dir)
        if not procs["vite"]:
            self.log("Vite dev server is already stopped.", "info")
            return
        for p in procs["vite"]:
            self.log(f"Stopping Vite dev PID {p['pid']}...", "info")
            kill_pid(p["pid"])
        time.sleep(0.4)
        self.log("Vite dev server stopped.", "ok")

    def _op_start_vite(self):
        rows = query_relevant_processes()
        procs = classify_tylertube_processes(rows, self.nginx_dir)
        if procs["vite"]:
            self.log(f"Vite dev server already running on {VITE_URL}.", "ok")
            return
        vite_bin = REPO_ROOT / "node_modules" / "vite" / "bin" / "vite.js"
        if vite_bin.is_file():
            node_exe = find_executable("node")
            pid = spawn_detached([node_exe, str(vite_bin)], cwd=REPO_ROOT, log_file=VITE_LOG)
        else:
            npm_exe = find_executable("npm.cmd" if IS_WIN else "npm")
            pid = spawn_detached([npm_exe, "run", "dev"], cwd=REPO_ROOT, log_file=VITE_LOG)
        self.log(f"Started Vite dev server PID {pid} ({VITE_URL})", "info")
        for _ in range(20):
            time.sleep(0.4)
            if http_probe(f"{VITE_PROBE_URL}/", timeout=1.5)["ok"]:
                self.log(f"Vite dev server ready at {VITE_URL}", "ok")
                return
        self.log("Vite dev server started (still warming up).", "info")

    def _op_restart_vite(self):
        self._op_stop_vite()
        self._op_start_vite()

    # --- Combined & Fix Broken Page Operations ---

    def _op_start_all(self):
        self._op_kill_legacy()
        if not DIST_INDEX.is_file():
            self.log("dist/index.html missing — building front-end first...", "warn")
            if not self._op_rebuild_frontend():
                return
        be_ok = self._op_start_backend()
        fe_ok = self._op_start_nginx()
        if fe_ok:
            self._op_start_tunnel()
        if be_ok and fe_ok:
            api = http_probe(f"{FRONTEND_PROBE_URL}/api/state", timeout=2.5)
            if api["ok"]:
                self.log(f"Smoke test passed: {FRONTEND_URL}/api/state -> HTTP 200", "ok")
            else:
                self.log(f"Warning: {FRONTEND_URL}/api/state returned {api['status'] or api['error']}", "warn")

    def _op_restart_all(self):
        self._op_kill_legacy()
        self._op_restart_backend()
        self._op_restart_nginx()
        self._op_restart_tunnel()

    def _op_stop_all(self):
        self._op_stop_tunnel()
        self._op_stop_backend()
        self._op_stop_nginx()
        self._op_stop_vite()
        self._op_kill_legacy()
        self.log("All TylerTube services stopped.", "ok")

    def _op_rebuild_frontend(self) -> bool:
        npm_exe = find_executable("npm.cmd" if IS_WIN else "npm")
        ok = self._run_streamed_command([npm_exe, "run", "build"])
        if not ok:
            self.log("Front-End build failed! Review errors above.", "err")
            return False
        self.log("Front-End build succeeded (dist/ updated).", "ok")
        self._op_reload_nginx()
        return True

    def _op_thumbnails(self):
        npm_exe = find_executable("npm.cmd" if IS_WIN else "npm")
        ok = self._run_streamed_command([npm_exe, "run", "thumbnails"])
        self.log("Thumbnail generation finished." if ok else "Thumbnail generation reported errors.", "ok" if ok else "err")

    def _op_check_and_test(self):
        npm_exe = find_executable("npm.cmd" if IS_WIN else "npm")
        self.log("Running npm run check...", "info")
        c_ok = self._run_streamed_command([npm_exe, "run", "check"])
        self.log("Running npm test...", "info")
        t_ok = self._run_streamed_command([npm_exe, "test"])
        if c_ok and t_ok:
            self.log("All static checks and unit tests passed!", "ok")
        else:
            self.log(f"Diagnostics finished with issues (check={'OK' if c_ok else 'FAIL'}, test={'OK' if t_ok else 'FAIL'}).", "err")

    def _op_check_tools(self):
        tools = [
            ("node", ["node", "--version"]),
            ("npm", ["npm.cmd" if IS_WIN else "npm", "--version"]),
            ("cloudflared", [find_executable("cloudflared"), "--version"]),
            ("ffmpeg", ["ffmpeg", "-version"]),
            ("ffprobe", ["ffprobe", "-version"]),
            ("yt-dlp", ["yt-dlp", "--version"]),
            ("git", ["git", "--version"]),
        ]
        if self.nginx_dir:
            tools.append(("nginx", [str(self.nginx_dir / "nginx.exe"), "-v"]))
        for name, cmd in tools:
            try:
                res = run_hidden(cmd, timeout=8.0)
                out = (res.stdout or res.stderr or "").strip().splitlines()
                first = out[0] if out else "(no output)"
                if res.returncode == 0:
                    self.log(f"  [OK]   {name:<12} -> {first}", "ok")
                else:
                    self.log(f"  [WARN] {name:<12} -> exit {res.returncode}: {first}", "warn")
            except Exception as exc:
                self.log(f"  [MISS] {name:<12} -> {exc}", "err")

    def _op_clean_uploads(self):
        res = run_gui_ops("clean-uploads", timeout=15.0)
        if res.get("ok"):
            mb = res.get("freedBytes", 0) / (1024 * 1024)
            self.log(f"Cleaned {res.get('removed', 0)} partial upload item(s) ({mb:.2f} MB freed).", "ok")
        else:
            self.log(f"Clean partial uploads failed: {res.get('error')}", "err")

    def _op_full_repair(self):
        self.log("=== Starting Full Auto-Repair ===", "cmd")
        # 1. Stop legacy wrappers & stale processes
        self._op_kill_legacy()
        # 2. Ensure dist/ exists (build if missing)
        if not DIST_INDEX.is_file():
            self.log("dist/index.html is missing — running npm run build...", "warn")
            if not self._op_rebuild_frontend():
                self.log("Aborting repair: front-end build failed.", "err")
                return
        # 3. Clean restart Back-End
        be_ok = self._op_restart_backend()
        # 4. Sync nginx.conf and clean restart Nginx
        fe_ok = self._op_restart_nginx()
        # 5. Verify full local proxy pipeline
        root_p = http_probe(f"{FRONTEND_PROBE_URL}/", timeout=2.5)
        api_p = http_probe(f"{FRONTEND_PROBE_URL}/api/state", timeout=2.5)
        if root_p["ok"] and api_p["ok"]:
            self.log(f"Local stack verified: {FRONTEND_URL}/ (200) + /api/state (200).", "ok")
        else:
            self.log(
                f"Local verification issue: / -> {root_p['status'] or root_p['error']}, "
                f"/api/state -> {api_p['status'] or api_p['error']}",
                "err",
            )
        # 6. Ensure Cloudflare tunnel is healthy & Netlify redirect synced
        if fe_ok:
            cf_ready = http_probe(f"http://{METRICS_ADDR}/ready", timeout=1.5)["ok"]
            if cf_ready:
                self._op_start_tunnel()  # Reuses live tunnel & syncs redirect if needed
            else:
                self._op_restart_tunnel()
        self.log(
            "=== Auto-Repair Complete ===" if (be_ok and fe_ok) else "=== Auto-Repair Finished With Warnings ===",
            "ok" if (be_ok and fe_ok) else "warn",
        )

    # ------------------------------------------------------------------
    # Clean Shutdown Dialog
    # ------------------------------------------------------------------

    def _on_close(self):
        choice = messagebox.askyesnocancel(
            "Exit TylerTube Control Center",
            "Keep TylerTube services (Front-End, Back-End, Cloudflare Tunnel) running in the background?\n\n"
            "• Yes: Close GUI only (services stay online)\n"
            "• No: Stop all TylerTube services and exit\n"
            "• Cancel: Stay open",
        )
        if choice is None:
            return
        self.closing = True
        if choice is False:
            try:
                self._op_stop_all()
            except Exception:
                pass
        self.root.destroy()


def main():
    auto_start = "--auto-start" in sys.argv or "--ensure-all" in sys.argv
    if "--allow-multiple" not in sys.argv:
        if not acquire_single_instance_mutex():
            # First instance is already running (or still starting up); bring it to the front.
            focused = False
            for _ in range(10):
                if focus_existing_window():
                    focused = True
                    break
                time.sleep(0.15)
            print(
                "TylerTube Control Center is already running (focused existing window)."
                if focused
                else "TylerTube Control Center is already running."
            )
            return
        if focus_existing_window():
            print("TylerTube Control Center is already running (focused existing window).")
            return

    if IS_WIN:
        try:
            ctypes.windll.shcore.SetProcessDpiAwareness(1)
        except Exception:
            try:
                ctypes.windll.user32.SetProcessDPIAware()
            except Exception:
                pass

    root = tk.Tk()
    TylerTubeControlCenter(root, auto_start=auto_start)
    # Ensure window is always shown visibly in the foreground on startup
    root.update_idletasks()
    root.deiconify()
    root.lift()
    try:
        root.attributes("-topmost", True)
        root.after(250, lambda: root.attributes("-topmost", False))
    except Exception:
        pass
    root.mainloop()


if __name__ == "__main__":
    main()
