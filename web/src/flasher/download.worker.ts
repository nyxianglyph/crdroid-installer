/// <reference lib="webworker" />
// Downloads a release zip into the origin private file system (OPFS) with
// Range requests and writes each piece in place, so a broken download
// continues where it stopped, also after the tab was closed.
//
// The zip is published in parts (GitHub takes at most 2 GiB per file); the
// parts are fetched one after the other and stored as one zip. It is stored
// as 1 GiB files, because some Chromium builds refuse to grow one OPFS file
// past 2000 MiB (write() then returns a bogus count instead of throwing). The
// page joins them into one disk-backed Blob.

import { PART, partName } from "./parts";

/** Bytes per request. PART is a multiple of it. */
const CHUNK = 32 * 1024 * 1024;
/**
 * Requests in flight. One request at a time leaves the line idle between
 * requests (about 7 MB/s through the proxy); pieces are fetched ahead in
 * parallel but always written in order, so a resume stays a simple prefix.
 */
const PARALLEL = 4;

export interface DownloadSource {
  url: string;
  size: number;
}

interface Start {
  cmd: "start";
  sources: DownloadSource[];
  size: number;
  name: string;
  /** SHA-256 of the whole zip: a different file never continues an old download. */
  id: string;
}

let stopRequested = false;
let inFlight: AbortController | null = null;

const post = (m: unknown) => (self as unknown as DedicatedWorkerGlobalScope).postMessage(m);

type SyncHandle = FileSystemSyncAccessHandle;
type Root = FileSystemDirectoryHandle;

async function sizeOf(root: Root, name: string): Promise<number> {
  try {
    return (await (await root.getFileHandle(name)).getFile()).size;
  } catch {
    return 0;
  }
}

async function openPart(root: Root, name: string): Promise<SyncHandle> {
  const fh = await root.getFileHandle(name, { create: true });
  return (fh as FileSystemFileHandle & { createSyncAccessHandle(): Promise<SyncHandle> }).createSyncAccessHandle();
}

/** The source and the offset in it for a position in the zip. */
function locate(sources: DownloadSource[], pos: number) {
  let start = 0;
  for (const s of sources) {
    if (pos < start + s.size) return { source: s, offset: pos - start, end: start + s.size };
    start += s.size;
  }
  throw new Error("position past the end");
}

class Fatal extends Error {}

async function run(m: Start) {
  stopRequested = false;
  if (m.sources.reduce((a, s) => a + s.size, 0) !== m.size) throw new Fatal("the parts do not add up to the zip");
  const root = await navigator.storage.getDirectory();
  const metaName = `${m.name}.json`;
  const parts = Math.ceil(m.size / PART);
  let meta: { id: string; size: number; part?: number } | null = null;
  try {
    meta = JSON.parse(await (await (await root.getFileHandle(metaName)).getFile()).text());
  } catch {
    meta = null;
  }
  if (!meta || meta.id !== m.id || meta.size !== m.size || meta.part !== PART) {
    for (let i = 0; i <= parts; i++) await root.removeEntry(partName(m.name, i)).catch(() => {});
    const w = await (await root.getFileHandle(metaName, { create: true })).createWritable();
    await w.write(JSON.stringify({ id: m.id, size: m.size, part: PART }));
    await w.close();
  }

  // resume point: all full stored files, then whole chunks of the first one
  // that is not full (a chunk cut short by a crash is fetched again)
  let pos = 0;
  for (let i = 0; i < parts; i++) {
    const want = Math.min(PART, m.size - i * PART);
    const have = await sizeOf(root, partName(m.name, i));
    const keep = have >= want ? want : have - (have % CHUNK);
    pos += keep;
    if (keep < want) break;
  }

  post({ type: "progress", received: pos, size: m.size, resumed: pos > 0 });

  // one piece: starts at a multiple of CHUNK in the zip, never spans two parts
  const plan = (start: number) => {
    const at = locate(m.sources, start);
    const stop = Math.min(m.size, at.end, (Math.floor(start / CHUNK) + 1) * CHUNK);
    return { start, stop, url: at.source.url, from: at.offset, to: at.offset + (stop - start) - 1 };
  };
  const controller = new AbortController();
  inFlight = controller;
  const fetchPiece = async (r: ReturnType<typeof plan>): Promise<ArrayBuffer> => {
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await fetch(r.url, {
          headers: { Range: `bytes=${r.from}-${r.to}` },
          cache: "no-store",
          signal: controller.signal,
        });
        if (res.status === 403 || res.status === 404) throw new Fatal(`the download server answered ${res.status}`);
        let buf: ArrayBuffer;
        if (res.status === 206 || (res.status === 200 && r.from === 0)) buf = await res.arrayBuffer();
        else throw new Error(`the download server answered ${res.status}`);
        // a 200 for a part smaller than one piece carries the whole part
        if (buf.byteLength !== r.to - r.from + 1) throw new Error("the connection ended early");
        return buf;
      } catch (e) {
        if (e instanceof Fatal || controller.signal.aborted || attempt >= 8) throw e;
        post({ type: "retry", attempt, received: pos });
        await new Promise((ok) => setTimeout(ok, Math.min(20000, 1000 * 2 ** attempt)));
      }
    }
  };

  const queue: Array<ReturnType<typeof plan> & { data: Promise<ArrayBuffer> }> = [];
  let next = pos;
  const fill = () => {
    while (queue.length < PARALLEL && next < m.size) {
      const r = plan(next);
      const data = fetchPiece(r);
      data.catch(() => {}); // awaited in order below; avoid an unhandled rejection meanwhile
      queue.push({ ...r, data });
      next = r.stop;
    }
  };

  let handle: SyncHandle | null = null;
  let handleIndex = -1;
  let finished = false;
  try {
    fill();
    while (queue.length) {
      const job = queue[0]!;
      let buf: ArrayBuffer;
      try {
        buf = await job.data;
      } catch (e) {
        controller.abort();
        if (stopRequested) post({ type: "stopped", received: pos });
        else post({ type: "error", message: e instanceof Error ? e.message : String(e), received: pos });
        return;
      }
      if (stopRequested) {
        controller.abort();
        post({ type: "stopped", received: pos });
        return;
      }
      queue.shift();
      const index = Math.floor(job.start / PART);
      if (index !== handleIndex) {
        handle?.flush();
        handle?.close();
        handle = await openPart(root, partName(m.name, index));
        handleIndex = index;
        handle.truncate(job.start - index * PART); // drop a half-written tail
      }
      const wrote = handle!.write(new Uint8Array(buf), { at: job.start - index * PART });
      if (wrote !== buf.byteLength) {
        controller.abort();
        post({ type: "error", message: "the browser refused to store more data (disk full or storage limit)", received: pos });
        return;
      }
      pos = job.stop;
      if (pos % (4 * CHUNK) === 0) handle!.flush();
      post({ type: "progress", received: pos, size: m.size });
      fill();
    }
    finished = true;
  } finally {
    // the page can only read a stored file once its handle is closed
    handle?.flush();
    handle?.close();
    inFlight = null;
  }
  if (finished) post({ type: "done", received: m.size });
}

self.onmessage = (e: MessageEvent) => {
  const m = e.data as Start | { cmd: "stop" };
  if (m.cmd === "stop") {
    stopRequested = true;
    inFlight?.abort(); // pausing should not wait for the pieces in flight
    return;
  }
  run(m).catch((err) => post({ type: "error", message: err instanceof Error ? err.message : String(err) }));
};
