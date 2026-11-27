// Local storage: the downloaded zip (origin private file system) and the
// progress of an interrupted install.

import type { InstallState } from "../../../core/installer";
import type { DownloadSource } from "./download.worker";
import { PART, partName } from "./parts";

export interface DownloadProgress {
  received: number;
  size: number;
  /** bytes per second over the last few seconds */
  rate: number;
  retry?: number;
}

export async function opfsAvailable(): Promise<boolean> {
  try {
    // createSyncAccessHandle only exists inside workers, so only the
    // directory itself can be checked from here; the worker reports the rest.
    await navigator.storage.getDirectory();
    return typeof Worker !== "undefined";
  } catch {
    return false;
  }
}

export const zipName = (releaseId: string) => `${releaseId}.zip`;

async function parts(releaseId: string, size: number): Promise<File[]> {
  const root = await navigator.storage.getDirectory();
  const out: File[] = [];
  for (let i = 0; i * PART < size; i++) {
    try {
      out.push(await (await root.getFileHandle(partName(zipName(releaseId), i))).getFile());
    } catch {
      break;
    }
  }
  return out;
}

/**
 * The finished download as one Blob, if it is complete. The Blob is made of
 * the stored part files and stays on disk; slicing it reads only that range.
 */
export async function storedZip(releaseId: string, size: number): Promise<Blob | null> {
  try {
    const p = await parts(releaseId, size);
    const total = p.reduce((a, f) => a + f.size, 0);
    if (total !== size) return null;
    for (let i = 0; i < p.length - 1; i++) if (p[i]!.size !== PART) return null;
    return new Blob(p, { type: "application/zip" });
  } catch {
    return null;
  }
}

export async function partialBytes(releaseId: string, size = Number.MAX_SAFE_INTEGER): Promise<number> {
  try {
    return (await parts(releaseId, size)).reduce((a, f) => a + f.size, 0);
  } catch {
    return 0;
  }
}

export async function removeStored(releaseId: string) {
  const root = await navigator.storage.getDirectory();
  const names: string[] = [];
  for await (const [name] of (root as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
    if (name.startsWith(`${zipName(releaseId)}.`)) names.push(name);
  }
  for (const n of names) await root.removeEntry(n).catch(() => {});
}

/** Everything this site keeps on disk. */
export async function storedFiles(): Promise<Array<{ name: string; size: number }>> {
  const out: Array<{ name: string; size: number }> = [];
  try {
    const root = await navigator.storage.getDirectory();
    for await (const [name, h] of (root as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
      if (h.kind === "file" && /\.zip\.\d+$/.test(name)) out.push({ name, size: (await (h as FileSystemFileHandle).getFile()).size });
    }
  } catch {
    /* no OPFS */
  }
  return out;
}

export async function freeSpace(): Promise<number | null> {
  try {
    const e = await navigator.storage.estimate();
    if (e.quota === undefined || e.usage === undefined) return null;
    return e.quota - e.usage;
  } catch {
    return null;
  }
}

export function startDownload(
  opts: { sources: DownloadSource[]; size: number; releaseId: string; id: string },
  on: { progress: (p: DownloadProgress) => void; done: () => void; error: (m: string) => void },
): { stop: () => Promise<void> } {
  const w = new Worker(new URL("./download.worker.ts", import.meta.url), { type: "module" });
  const samples: Array<[number, number]> = [];
  let retry: number | undefined;
  let stopping = false;
  let stopped: () => void = () => {};
  const stoppedP = new Promise<void>((r) => (stopped = r));
  w.onmessage = (e) => {
    const m = e.data;
    if (stopping) {
      // progress still in the queue must not bring the download screen back
      if (m.type === "stopped" || m.type === "done" || m.type === "error") {
        w.terminate();
        stopped();
      }
      return;
    }
    if (m.type === "progress" || m.type === "retry") {
      if (m.type === "retry") retry = m.attempt;
      else retry = undefined;
      const now = performance.now();
      samples.push([now, m.received]);
      while (samples.length > 2 && now - samples[0]![0] > 5000) samples.shift();
      const [t0, b0] = samples[0]!;
      const rate = now > t0 ? ((m.received - b0) / (now - t0)) * 1000 : 0;
      on.progress({ received: m.received, size: opts.size, rate, retry });
    } else if (m.type === "done") {
      w.terminate();
      on.done();
    } else if (m.type === "error") {
      w.terminate();
      on.error(m.message);
    } else if (m.type === "stopped") {
      w.terminate();
    }
  };
  w.onerror = (e) => {
    if (stopping) return stopped();
    on.error(e.message || "download worker failed");
  };
  w.postMessage({ cmd: "start", sources: opts.sources, size: opts.size, name: zipName(opts.releaseId), id: opts.id });
  return {
    stop: () => {
      if (!stopping) {
        stopping = true;
        w.postMessage({ cmd: "stop" });
        setTimeout(() => {
          w.terminate();
          stopped();
        }, 5000);
      }
      return stoppedP;
    },
  };
}

const STATE_KEY = "wf-install-state";

export function saveInstallState(s: InstallState | null) {
  try {
    if (s) localStorage.setItem(STATE_KEY, JSON.stringify(s));
    else localStorage.removeItem(STATE_KEY);
  } catch {
    /* private mode */
  }
}

export function loadInstallState(): InstallState | null {
  try {
    const v = localStorage.getItem(STATE_KEY);
    return v ? (JSON.parse(v) as InstallState) : null;
  } catch {
    return null;
  }
}
