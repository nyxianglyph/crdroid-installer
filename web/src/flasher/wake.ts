// Keeps the screen (and the USB transfer) from going to sleep while work runs.
let holders = 0;
let lock: WakeLockSentinel | null = null;

async function acquire() {
  try {
    lock = (await navigator.wakeLock?.request("screen")) ?? null;
  } catch {
    lock = null;
  }
}

document.addEventListener("visibilitychange", () => {
  if (holders > 0 && document.visibilityState === "visible") void acquire();
});

export function keepAwake(): () => void {
  holders++;
  if (holders === 1) void acquire();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holders--;
    if (holders === 0) {
      void lock?.release().catch(() => {});
      lock = null;
    }
  };
}
