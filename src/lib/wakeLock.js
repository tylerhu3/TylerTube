// Screen Wake Lock controller (navigator.wakeLock) with automatic visibility re-acquisition
// and user-gesture retry when initial acquisition is blocked by browser autoplay/gesture policies.

export function isWakeLockSupported(
  navigatorObj = typeof navigator !== "undefined" ? navigator : null
) {
  return Boolean(
    navigatorObj &&
      navigatorObj.wakeLock &&
      typeof navigatorObj.wakeLock.request === "function"
  );
}

export function createWakeLockController({
  navigatorObj = typeof navigator !== "undefined" ? navigator : null,
  documentObj = typeof document !== "undefined" ? document : null,
  windowObj = typeof window !== "undefined" ? window : null,
  onStateChange = null
} = {}) {
  let enabled = false;
  let sentinel = null;
  let pending = false;
  let destroyed = false;
  let gestureListenersAttached = false;
  let lastNotified = null;

  const isSupported = () => isWakeLockSupported(navigatorObj);
  const isActive = () => Boolean(sentinel && !sentinel.released);
  const isVisible = () =>
    !documentObj || !documentObj.visibilityState || documentObj.visibilityState === "visible";

  const emitState = () => {
    if (typeof onStateChange !== "function") return;
    const next = {
      enabled,
      active: isActive(),
      supported: isSupported()
    };
    if (
      lastNotified &&
      lastNotified.enabled === next.enabled &&
      lastNotified.active === next.active &&
      lastNotified.supported === next.supported
    ) {
      return;
    }
    lastNotified = next;
    onStateChange(next);
  };

  const onUserGesture = () => {
    if (destroyed || !enabled || isActive() || pending || !isVisible()) return;
    acquire();
  };

  const attachGestureRetry = () => {
    if (gestureListenersAttached || destroyed || !windowObj?.addEventListener) return;
    gestureListenersAttached = true;
    windowObj.addEventListener("pointerdown", onUserGesture, { capture: true, passive: true });
    windowObj.addEventListener("keydown", onUserGesture, { capture: true, passive: true });
  };

  const detachGestureRetry = () => {
    if (!gestureListenersAttached || !windowObj?.removeEventListener) return;
    gestureListenersAttached = false;
    windowObj.removeEventListener("pointerdown", onUserGesture, { capture: true });
    windowObj.removeEventListener("keydown", onUserGesture, { capture: true });
  };

  const onSentinelRelease = () => {
    sentinel = null;
    emitState();
    if (!destroyed && enabled && isVisible() && isSupported()) {
      attachGestureRetry();
    }
  };

  async function acquire() {
    if (destroyed || !enabled || !isSupported() || pending || isActive() || !isVisible()) {
      return isActive();
    }
    pending = true;
    try {
      const lock = await navigatorObj.wakeLock.request("screen");
      pending = false;
      if (destroyed || !enabled || !isVisible()) {
        try {
          await lock?.release?.();
        } catch {
          // Ignore release errors during race teardown
        }
        emitState();
        return false;
      }
      sentinel = lock;
      detachGestureRetry();
      if (lock && typeof lock.addEventListener === "function") {
        lock.addEventListener("release", onSentinelRelease, { once: true });
      }
      emitState();
      return true;
    } catch {
      pending = false;
      if (!destroyed && enabled && isSupported()) {
        attachGestureRetry();
      }
      emitState();
      return false;
    }
  }

  async function release() {
    detachGestureRetry();
    const current = sentinel;
    sentinel = null;
    if (current) {
      if (typeof current.removeEventListener === "function") {
        current.removeEventListener("release", onSentinelRelease);
      }
      try {
        await current.release();
      } catch {
        // Ignore already-released errors
      }
    }
    emitState();
  }

  const onVisibilityChange = () => {
    if (destroyed) return;
    if (isVisible()) {
      if (enabled && !isActive()) {
        acquire();
      }
    }
  };

  const onPageShow = () => {
    if (destroyed) return;
    if (enabled && isVisible() && !isActive()) {
      acquire();
    }
  };

  if (documentObj?.addEventListener) {
    documentObj.addEventListener("visibilitychange", onVisibilityChange);
  }
  if (windowObj?.addEventListener) {
    windowObj.addEventListener("pageshow", onPageShow);
  }

  return {
    setEnabled(nextEnabled) {
      if (destroyed) return Promise.resolve(false);
      const next = Boolean(nextEnabled);
      if (next === enabled) {
        if (next && !isActive()) return acquire();
        emitState();
        return Promise.resolve(isActive());
      }
      enabled = next;
      if (enabled) {
        emitState();
        return acquire();
      }
      return release().then(() => false);
    },
    acquire,
    release,
    isActive,
    isSupported,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      enabled = false;
      detachGestureRetry();
      if (documentObj?.removeEventListener) {
        documentObj.removeEventListener("visibilitychange", onVisibilityChange);
      }
      if (windowObj?.removeEventListener) {
        windowObj.removeEventListener("pageshow", onPageShow);
      }
      release();
    }
  };
}
