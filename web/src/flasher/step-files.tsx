// Step 3: the user downloads the release files from GitHub, picks them here,
// and every image is checked before anything is written to the phone.
import { useEffect, useRef, useState } from "preact/hooks";
import { getDevice } from "../../../core/devices";
import { matchParts } from "../../../core/github";
import type { ReleaseManifest } from "../../../core/manifest";
import { ReleasePackage, directoryMatches, findImages } from "../../../core/release";
import { blobSource, readCentralDirectory } from "../../../core/zip";
import { Alert, Arrow, Back, Check, Download, FileZip } from "../ui/icons";
import { api, formatBytes, formatDate, variantName } from "./api";
import { keepAwake } from "./wake";

type Phase =
  | { k: "choose" }
  | { k: "verifying"; done: number; total: number; partition: string; rate: number }
  | { k: "ready"; pkg: ReleasePackage }
  | { k: "error"; message: string };

export function FilesStep(props: {
  manifest: ReleaseManifest;
  /** The package checked earlier, when the user comes back to this step. */
  current: ReleasePackage | null;
  onReady: (pkg: ReleasePackage) => void;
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
  const [phase, setPhase] = useState<Phase>(() => (props.current ? { k: "ready", pkg: props.current } : { k: "choose" }));
  const [picked, setPicked] = useState<File[]>([]);
  const [over, setOver] = useState(false);
  const [other, setOther] = useState<ReleaseManifest | null>(null);
  const abort = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (props.carry?.length && !props.current) void add(props.carry);
    return () => abort.current?.abort();
  }, [m.id]);

  const match = matchParts(m, picked);

  async function verify(zip: Blob) {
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
      setPhase({ k: "ready", pkg });
      props.onReady(pkg);
    } catch (e) {
      if ((e as Error).name === "AbortError") return;
      setPhase({ k: "error", message: (e as Error).message });
    } finally {
      release();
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
      void verify(zip);
    } catch (e) {
      setPhase({ k: "error", message: (e as Error).message });
    }
  }

  const busy = phase.k === "verifying";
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
        </>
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
          <p>Read from your disk. Do not move or delete the downloaded {multi ? "files" : "file"} until the install is done.</p>
          <div>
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
