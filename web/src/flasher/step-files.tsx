// Step 3: the page downloads the build into the browser's storage (through
// the CORS proxy in front of GitHub), or the user picks files they already
// have. Every image is checked before anything is written to the phone.
import { useEffect, useRef, useState } from "preact/hooks";
import { getDevice } from "../../../core/devices";
import { matchParts } from "../../../core/github";
import type { ReleaseManifest } from "../../../core/manifest";
import { ReleasePackage, directoryMatches, findImages } from "../../../core/release";
import { blobSource, readCentralDirectory } from "../../../core/zip";
import { Alert, Arrow, Back, Check, Download, FileZip, Trash } from "../ui/icons";
import { api, downloadUrl, formatBytes, formatDate, formatDuration, variantName } from "./api";
import {
  type DownloadProgress,
  freeSpace,
  opfsAvailable,
  partialBytes,
  removeStored,
  startDownload,
  storedZip,
} from "./storage";
import { keepAwake } from "./wake";

export type FilesSource = "download" | "local";

type Phase =
  | { k: "choose" }
  | { k: "downloading"; p: DownloadProgress }
  | { k: "verifying"; done: number; total: number; partition: string; rate: number }
  | { k: "ready"; pkg: ReleasePackage; source: FilesSource }
  | { k: "error"; message: string };

export function FilesStep(props: {
  manifest: ReleaseManifest;
  /** The package checked earlier, when the user comes back to this step. */
  current: { pkg: ReleasePackage; source: FilesSource } | null;
  onReady: (pkg: ReleasePackage, source: FilesSource) => void;
  onCleared: () => void;
  /** Files picked for another build that turned out to be this one. */
  carry: File[] | null;
  onSwitchRelease: (id: string, files: File[]) => void;
  onBack: () => void;
  onNext: () => void;
}) {
  const m = props.manifest;
  const device = getDevice(m.device)!;
  const release = api.release(m.id);
  const parts = release?.parts ?? [];
  const [phase, setPhase] = useState<Phase>(() =>
    props.current ? { k: "ready", pkg: props.current.pkg, source: props.current.source } : { k: "choose" },
  );
  const [picked, setPicked] = useState<File[]>([]);
  const [over, setOver] = useState(false);
  const [other, setOther] = useState<ReleaseManifest | null>(null);
  const [partial, setPartial] = useState(0);
  const [space, setSpace] = useState<number | null>(null);
  const [opfs, setOpfs] = useState(true);
  const dl = useRef<{ stop: () => Promise<void> } | null>(null);
  const abort = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);
  // the page can fetch the parts itself when they go through the proxy (or
  // come from this site, as in development)
  const sources = parts.map((p) => ({ url: downloadUrl(p.url), size: p.size }));
  const canDownload = parts.length > 0 && sources.every((x) => x.url !== null);

  useEffect(() => {
    let live = true;
    if (props.carry?.length && !props.current) void add(props.carry);
    else if (canDownload) {
      (async () => {
        setOpfs(await opfsAvailable());
        setSpace(await freeSpace());
        setPartial(await partialBytes(m.id));
        const f = await storedZip(m.id, m.zip.size);
        if (f && live && !props.current) void verify(f, "download");
      })();
    }
    return () => {
      live = false;
      void dl.current?.stop();
      abort.current?.abort();
    };
  }, [m.id]);

  const match = matchParts(m, picked);

  async function verify(zip: Blob, source: FilesSource) {
    abort.current = new AbortController();
    const release = keepAwake();
    const t0 = performance.now();
    try {
      setPhase({ k: "verifying", done: 0, total: 1, partition: "", rate: 0 });
      const pkg = await ReleasePackage.open(blobSource(zip), m, device);
      await pkg.verify((done, total, partition) => {
        const s = (performance.now() - t0) / 1000;
        setPhase({ k: "verifying", done, total, partition, rate: s > 0.5 ? done / s : 0 });
      }, abort.current.signal);
      setPhase({ k: "ready", pkg, source });
      props.onReady(pkg, source);
    } catch (e) {
      if ((e as Error).name === "AbortError") return;
      setPhase({ k: "error", message: (e as Error).message });
    } finally {
      release();
    }
  }

  async function download() {
    setOther(null);
    try {
      const need = m.zip.size - (await partialBytes(m.id));
      const free = await freeSpace();
      if (free !== null && free < need + 256e6) {
        throw new Error(
          `The browser lets this site use ${formatBytes(free)} more, the download needs ${formatBytes(need)}. Free some disk space, and do not use a private window.`,
        );
      }
      await navigator.storage.persist?.().catch(() => false);
      const release = keepAwake();
      setPhase({ k: "downloading", p: { received: 0, size: m.zip.size, rate: 0 } });
      dl.current = startDownload(
        { sources: sources as Array<{ url: string; size: number }>, size: m.zip.size, releaseId: m.id, id: m.zip.sha256 },
        {
          progress: (p) => setPhase({ k: "downloading", p }),
          done: async () => {
            release();
            dl.current = null;
            const f = await storedZip(m.id, m.zip.size);
            if (!f) return setPhase({ k: "error", message: "The download finished but the file is incomplete. Try again." });
            void verify(f, "download");
          },
          error: async (msg) => {
            release();
            dl.current = null;
            setPartial(await partialBytes(m.id));
            setPhase({ k: "error", message: `The download stopped: ${msg}. Press Continue to go on from where it stopped.` });
          },
        },
      );
    } catch (e) {
      setPhase({ k: "error", message: (e as Error).message });
    }
  }

  /** Is this set of files another published build of this phone? */
  async function otherBuild(files: File[]): Promise<ReleaseManifest | null> {
    for (const x of await api.manifests(m.device)) {
      if (x.id === m.id) continue;
      const mm = matchParts(x, files);
      if (!mm.ordered) continue;
      try {
        const images = findImages(await readCentralDirectory(blobSource(new Blob(mm.ordered))), device);
        if (directoryMatches(images, x)) return x;
      } catch {
        /* not that one */
      }
    }
    return null;
  }

  async function add(list: FileList | File[] | null | undefined) {
    const files = [...(list ?? [])];
    if (!files.length) return;
    setOther(null);
    // a second pick adds to the first: the parts may come one at a time
    const byKey = new Map(picked.map((f) => [`${f.name}|${f.size}`, f]));
    for (const f of files) byKey.set(`${f.name}|${f.size}`, f);
    const all = [...byKey.values()];
    const r = matchParts(m, all);
    setPicked(all);
    if (!r.ordered) {
      if (r.unknown.length && r.missing.length === m.zip.parts.length) {
        const hit = await otherBuild(all);
        if (hit) {
          setOther(hit);
          setPhase({ k: "choose" });
          return;
        }
        setPhase({
          k: "error",
          message: `${r.unknown.map((f) => f.name).join(", ")} ${r.unknown.length > 1 ? "are" : "is"} not part of this build. Only builds published on this page can be installed.`,
        });
        return;
      }
      setPhase({ k: "choose" });
      return;
    }
    try {
      const zip = new Blob(r.ordered, { type: "application/zip" });
      const images = findImages(await readCentralDirectory(blobSource(zip)), device);
      if (!directoryMatches(images, m)) throw new Error("These files are not the published build. Download them again from the links above.");
      void verify(zip, "local");
    } catch (e) {
      setPhase({ k: "error", message: (e as Error).message });
    }
  }

  const busy = phase.k === "verifying" || phase.k === "downloading";
  const multi = parts.length > 1;

  return (
    <section class="panel" aria-labelledby="h-files">
      <header class="panel-head">
        <span class="label">Step 3</span>
        <h1 id="h-files">Get the build</h1>
        <p>
          {variantName(m.variant)} {m.android}.0 v{m.version}, {formatDate(m.date)}. Every image is checked against the
          published build before anything is written to the phone.
        </p>
      </header>

      {other && (
        <div class="notice warn" style={{ marginBottom: "16px" }}>
          <Alert class="icon" />
          <div style={{ flex: 1 }}>
            Those files are the <strong>{variantName(other.variant)} {other.android}.0 v{other.version}</strong> build of{" "}
            {formatDate(other.date)}, not the one you picked.
          </div>
          <button class="btn small" onClick={() => props.onSwitchRelease(other.id, picked)}>
            Use that build
          </button>
        </div>
      )}

      {(phase.k === "choose" || phase.k === "error") && (
        <>
          {phase.k === "error" && (
            <div class="notice danger" role="alert" style={{ marginBottom: "16px" }}>
              <Alert class="icon" />
              <div>{phase.message}</div>
            </div>
          )}
          {canDownload ? (
            <div class="stack">
              <div class="card source compact">
                <h3>
                  <Download /> Download here
                </h3>
                <p>
                  {formatBytes(m.zip.size)} from GitHub. The browser keeps the file for this site, so a download that
                  breaks off continues where it stopped, also after closing the tab.
                </p>
                {space !== null && space < m.zip.size - partial && (
                  <p class="still">Only {formatBytes(space)} of browser storage is free on this computer.</p>
                )}
                {!opfs && <p class="still">This browser cannot store the file. Download the files yourself, below.</p>}
                <div>
                  <button class="btn primary" disabled={!opfs} onClick={download}>
                    <Download />{" "}
                    {partial > 0 && partial < m.zip.size ? `Continue (${formatBytes(partial)} done)` : "Download"}
                  </button>
                </div>
              </div>
            <div
                class={`card source compact drop${over ? " over" : ""}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  setOver(true);
                }}
                onDragLeave={() => setOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setOver(false);
                  void add(e.dataTransfer?.files);
                }}
              >
                <div class="drop-row">
                  <div class="grow">
                    <h3>
                      <FileZip /> Already have the build?
                    </h3>
                    <p>
                      Drop <code>{m.zip.name}</code> here, or choose it.{" "}
                      {multi && "The parts from the release page work too. "}
                      Files are read from your disk, nothing is uploaded.
                    </p>
                    {multi && picked.length > 0 && match.missing.length > 0 && (
                      <p class="still">
                        Still needed: {match.missing.map((n) => `part ${m.zip.parts.findIndex((p) => p.name === n) + 1}`).join(", ")}
                      </p>
                    )}
                  </div>
                  <button class="btn" onClick={() => input.current?.click()}>
                    {multi ? "Choose files" : "Choose file"}
                  </button>
                  <input
                    ref={input}
                    type="file"
                    multiple
                    class="sr-only"
                    tabIndex={-1}
                    onChange={(e) => {
                      void add((e.target as HTMLInputElement).files);
                      (e.target as HTMLInputElement).value = "";
                    }}
                  />
                </div>
              </div>
              {release && (
                <details class="other-way">
                  <summary>Download the files yourself instead</summary>
              <ul class="part-list">
                    {parts.map((p, i) => (
                      <li key={p.name} class={match.byPart[i] ? "is-picked" : ""}>
                        <span class="what">
                          <span class="t">{multi ? `Part ${i + 1} of ${parts.length}` : "Release zip"}</span>
                          <span class="mono name" title={p.name}>
                            {p.name}
                          </span>
                        </span>
                        <span class="num size">{formatBytes(p.size)}</span>
                        {match.byPart[i] ? (
                          <span class="got">
                            <Check size={16} /> Chosen
                          </span>
                        ) : (
                          <a class="btn small" href={p.url} rel="noopener" download>
                            <Download size={16} /> Download
                          </a>
                        )}
                      </li>
                    ))}
                  </ul>
                  {release && (
                    <p class="fine">
                      The same files are on the{" "}
                      <a href={release.releaseUrl} target="_blank" rel="noopener">
                        release page on GitHub
                      </a>
                      .
                    </p>
                  )}
                </details>
              )}
            </div>
          ) : (
          <div class="stack">
              <div class="card source compact">
                <h3>
                  <Download /> 1. Download {multi ? `the ${parts.length} parts` : "the build"}
                </h3>
                <p>
                  {formatBytes(m.zip.size)} from GitHub.
                  {multi && " GitHub limits the size of one file, so the build comes in parts. Do not unpack or join them."}
                </p>
                <ul class="part-list">
                  {parts.map((p, i) => (
                    <li key={p.name} class={match.byPart[i] ? "is-picked" : ""}>
                      <span class="what">
                        <span class="t">{multi ? `Part ${i + 1} of ${parts.length}` : "Release zip"}</span>
                        <span class="mono name" title={p.name}>
                          {p.name}
                        </span>
                      </span>
                      <span class="num size">{formatBytes(p.size)}</span>
                      {match.byPart[i] ? (
                        <span class="got">
                          <Check size={16} /> Chosen
                        </span>
                      ) : (
                        <a class="btn small" href={p.url} rel="noopener" download>
                          <Download size={16} /> Download
                        </a>
                      )}
                    </li>
                  ))}
                </ul>
                {release && (
                  <p class="fine">
                    The same files are on the{" "}
                    <a href={release.releaseUrl} target="_blank" rel="noopener">
                      release page on GitHub
                    </a>
                    .
                  </p>
                )}
              </div>
              <div
                class={`card source compact drop${over ? " over" : ""}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  setOver(true);
                }}
                onDragLeave={() => setOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setOver(false);
                  void add(e.dataTransfer?.files);
                }}
              >
                <div class="drop-row">
                  <div class="grow">
                    <h3>
                      <FileZip /> 2. Choose {multi ? "the parts or the full zip" : "the zip"} here
                    </h3>
                    <p>
                      {multi ? (
                        <>
                          Drop the downloaded parts here, or choose them together. Already have the full{" "}
                          <code>{m.zip.name}</code> from somewhere else? Choose that instead. Files are read from your
                          disk, nothing is uploaded.
                        </>
                      ) : (
                        "Drop the downloaded zip here, or choose it. It is read from your disk, nothing is uploaded."
                      )}
                    </p>
                    {multi && picked.length > 0 && match.missing.length > 0 && (
                      <p class="still">
                        Still needed: {match.missing.map((n) => `part ${m.zip.parts.findIndex((p) => p.name === n) + 1}`).join(", ")}
                      </p>
                    )}
                  </div>
                  <button class="btn primary" onClick={() => input.current?.click()}>
                    {multi ? "Choose files" : "Choose file"}
                  </button>
                  <input
                    ref={input}
                    type="file"
                    multiple
                    class="sr-only"
                    tabIndex={-1}
                    onChange={(e) => {
                      void add((e.target as HTMLInputElement).files);
                      (e.target as HTMLInputElement).value = "";
                    }}
                  />
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {phase.k === "downloading" && (
        <div class="card source" style={{ minHeight: 0 }}>
          <h3>
            <span class="spinner" /> Downloading
          </h3>
          <div class="meter">
            <div class="bar">
              <span style={{ width: `${(phase.p.received / phase.p.size) * 100}%` }} />
            </div>
            <div class="row num">
              <span>
                {formatBytes(phase.p.received)} of {formatBytes(phase.p.size)}
              </span>
              <span>
                {phase.p.retry
                  ? `Connection problem, trying again (${phase.p.retry})`
                  : phase.p.rate > 0
                    ? `${formatBytes(phase.p.rate)}/s · ${formatDuration((phase.p.size - phase.p.received) / phase.p.rate)} left`
                    : ""}
              </span>
            </div>
          </div>
          <div>
            <button
              class="btn small"
              onClick={async () => {
                await dl.current?.stop();
                dl.current = null;
                setPartial(await partialBytes(m.id));
                setPhase({ k: "choose" });
              }}
            >
              Pause
            </button>
          </div>
        </div>
      )}

      {phase.k === "verifying" && (
        <div class="card source" style={{ minHeight: 0 }}>
          <h3>
            <span class="spinner" /> Checking the images
          </h3>
          <div class="meter">
            <div class="bar">
              <span style={{ width: `${(phase.done / phase.total) * 100}%` }} />
            </div>
            <div class="row num">
              <span>
                {phase.partition ? <code>{phase.partition}.img</code> : "Opening the zip"} · {formatBytes(phase.done)} of{" "}
                {formatBytes(phase.total)}
              </span>
              <span>{phase.rate > 0 ? `${formatBytes(phase.rate)}/s` : ""}</span>
            </div>
          </div>
          <div>
            <button
              class="btn small quiet"
              onClick={() => {
                abort.current?.abort();
                setPicked([]);
                setPhase({ k: "choose" });
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {phase.k === "ready" && (
        <div class="card source" style={{ minHeight: 0 }}>
          <h3 style={{ color: "var(--accent)" }}>
            <Check /> All {m.images.length} images match the published build
          </h3>
          {phase.source === "download" ? (
            <p>Downloaded and kept by the browser for this site.</p>
          ) : (
            <p>Read from your disk. Do not move or delete the {multi ? "files" : "file"} until the install is done.</p>
          )}
          <div>
            {phase.source === "download" ? (
              <button
                class="btn small quiet"
                onClick={async () => {
                  await removeStored(m.id);
                  setPartial(0);
                  setPhase({ k: "choose" });
                  props.onCleared();
                }}
              >
                <Trash size={16} /> Remove the downloaded file
              </button>
            ) : (
              <button
                class="btn small quiet"
                onClick={() => {
                  setPicked([]);
                  setPhase({ k: "choose" });
                  props.onCleared();
                }}
              >
                Choose other files
              </button>
            )}
          </div>
        </div>
      )}

      <div class="actions">
        <button class="btn quiet" disabled={busy} onClick={props.onBack}>
          <Back /> Back
        </button>
        <span class="grow" />
        <button class="btn primary" disabled={phase.k !== "ready"} onClick={props.onNext}>
          Continue <Arrow />
        </button>
      </div>
    </section>
  );
}
