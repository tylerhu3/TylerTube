import { test } from "node:test";
import assert from "node:assert/strict";
import { createWakeLockController, isWakeLockSupported } from "../src/lib/wakeLock.js";

function createFakeEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type) {
      for (const fn of Array.from(listeners.get(type) || [])) {
        fn({ type });
      }
    },
    listenerCount(type) {
      return listeners.get(type)?.size || 0;
    }
  };
}

function createFakeSentinel() {
  const target = createFakeEventTarget();
  let released = false;
  let releaseCalls = 0;
  return {
    get released() {
      return released;
    },
    get releaseCalls() {
      return releaseCalls;
    },
    addEventListener: target.addEventListener,
    removeEventListener: target.removeEventListener,
    async release() {
      releaseCalls += 1;
      if (released) return;
      released = true;
      target.dispatch("release");
    },
    simulateOsRelease() {
      if (released) return;
      released = true;
      target.dispatch("release");
    }
  };
}

test("isWakeLockSupported checks navigator.wakeLock.request", () => {
  assert.equal(isWakeLockSupported(null), false);
  assert.equal(isWakeLockSupported({}), false);
  assert.equal(isWakeLockSupported({ wakeLock: {} }), false);
  assert.equal(
    isWakeLockSupported({ wakeLock: { request: async () => ({}) } }),
    true
  );
});

test("wake lock controller acquires on enable and releases on disable", async () => {
  const doc = { ...createFakeEventTarget(), visibilityState: "visible" };
  const win = createFakeEventTarget();
  const sentinels = [];
  const requests = [];
  const states = [];

  const nav = {
    wakeLock: {
      async request(type) {
        requests.push(type);
        const s = createFakeSentinel();
        sentinels.push(s);
        return s;
      }
    }
  };

  const ctrl = createWakeLockController({
    navigatorObj: nav,
    documentObj: doc,
    windowObj: win,
    onStateChange: (st) => states.push(st)
  });

  const ok = await ctrl.setEnabled(true);
  assert.equal(ok, true);
  assert.deepEqual(requests, ["screen"]);
  assert.equal(ctrl.isActive(), true);
  assert.equal(states.at(-1)?.active, true);

  await ctrl.setEnabled(false);
  assert.equal(ctrl.isActive(), false);
  assert.equal(sentinels[0].releaseCalls, 1);
  assert.equal(states.at(-1)?.active, false);

  ctrl.destroy();
  assert.equal(doc.listenerCount("visibilitychange"), 0);
  assert.equal(win.listenerCount("pageshow"), 0);
});

test("wake lock controller re-acquires when tab becomes visible again", async () => {
  const doc = { ...createFakeEventTarget(), visibilityState: "visible" };
  const win = createFakeEventTarget();
  const sentinels = [];

  const nav = {
    wakeLock: {
      async request() {
        const s = createFakeSentinel();
        sentinels.push(s);
        return s;
      }
    }
  };

  const ctrl = createWakeLockController({
    navigatorObj: nav,
    documentObj: doc,
    windowObj: win
  });

  await ctrl.setEnabled(true);
  assert.equal(sentinels.length, 1);
  assert.equal(ctrl.isActive(), true);

  // Browser hides tab and releases sentinel
  doc.visibilityState = "hidden";
  sentinels[0].simulateOsRelease();
  doc.dispatch("visibilitychange");
  assert.equal(ctrl.isActive(), false);

  // Tab becomes visible again -> controller re-acquires automatically
  doc.visibilityState = "visible";
  doc.dispatch("visibilitychange");
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(sentinels.length, 2);
  assert.equal(ctrl.isActive(), true);

  ctrl.destroy();
});

test("wake lock controller retries on user gesture after initial NotAllowedError", async () => {
  const doc = { ...createFakeEventTarget(), visibilityState: "visible" };
  const win = createFakeEventTarget();
  let attempts = 0;

  const nav = {
    wakeLock: {
      async request() {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("NotAllowedError");
        }
        return createFakeSentinel();
      }
    }
  };

  const ctrl = createWakeLockController({
    navigatorObj: nav,
    documentObj: doc,
    windowObj: win
  });

  const first = await ctrl.setEnabled(true);
  assert.equal(first, false);
  assert.equal(ctrl.isActive(), false);
  assert.equal(win.listenerCount("pointerdown"), 1);

  // First user pointerdown retries and acquires, then detaches gesture listener
  win.dispatch("pointerdown");
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(attempts, 2);
  assert.equal(ctrl.isActive(), true);
  assert.equal(win.listenerCount("pointerdown"), 0);

  ctrl.destroy();
});

test("wake lock controller releases sentinel if disabled while request is in flight", async () => {
  const doc = { ...createFakeEventTarget(), visibilityState: "visible" };
  const win = createFakeEventTarget();
  let resolveRequest;
  const sentinel = createFakeSentinel();

  const nav = {
    wakeLock: {
      request() {
        return new Promise((resolve) => {
          resolveRequest = () => resolve(sentinel);
        });
      }
    }
  };

  const ctrl = createWakeLockController({
    navigatorObj: nav,
    documentObj: doc,
    windowObj: win
  });

  const enablePromise = ctrl.setEnabled(true);
  await ctrl.setEnabled(false);
  resolveRequest();
  const acquired = await enablePromise;

  assert.equal(acquired, false);
  assert.equal(ctrl.isActive(), false);
  assert.equal(sentinel.releaseCalls, 1);

  ctrl.destroy();
});

test("wake lock controller degrades cleanly when API is unsupported", async () => {
  const doc = { ...createFakeEventTarget(), visibilityState: "visible" };
  const win = createFakeEventTarget();
  const states = [];

  const ctrl = createWakeLockController({
    navigatorObj: {},
    documentObj: doc,
    windowObj: win,
    onStateChange: (st) => states.push(st)
  });

  assert.equal(ctrl.isSupported(), false);
  const ok = await ctrl.setEnabled(true);
  assert.equal(ok, false);
  assert.equal(ctrl.isActive(), false);
  assert.equal(states.at(-1)?.supported, false);

  ctrl.destroy();
});
