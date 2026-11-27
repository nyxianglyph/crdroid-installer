// Step 3 for a phone without a published build: the user picks a fastboot zip
// they built. Its images are not checked against anything; only the image
// names and sizes are read. What gets written, and where, is still decided by
// the device profile and the command filter.
import { useRef, useState } from "preact/hooks";
import type { DeviceProfile } from "../../../core/devices";
import { imagePartitions } from "../../../core/devices";
import { ReleasePackage, ownBuildManifest } from "../../../core/release";
import { blobSource } from "../../../core/zip";
import { Alert, Arrow, Back, Check, FileZip } from "../ui/icons";
import { formatBytes } from "./api";

type Phase = { k: "choose" } | { k: "reading" } | { k: "ready"; pkg: ReleasePackage } | { k: "error"; message: string };

export function OwnFilesStep(props: {
  device: DeviceProfile;
  current: ReleasePackage | null;
  onReady: (pkg: ReleasePackage) => void;
  onCleared: () => void;
  onBack: () => void;
  onNext: () => void;
}) {
  const d = props.device;
  const [phase, setPhase] = useState<Phase>(() =>
    props.current ? { k: "ready", pkg: props.current } : { k: "choose" },
  );
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const count = imagePartitions(d).length;

  async function add(list: FileList | File[] | null | undefined) {
    const files = [...(list ?? [])];
    if (!files.length) return;
    if (files.length > 1) return setPhase({ k: "error", message: "Choose one zip, the whole fastboot zip of your build." });
    const f = files[0]!;
    setPhase({ k: "reading" });
    try {
      const src = blobSource(f);
      const m = await ownBuildManifest(src, f.name, d, `own-${d.codename}-${f.size}-${f.lastModified}`);
      const pkg = await ReleasePackage.open(src, m, d);
      setPhase({ k: "ready", pkg });
      props.onReady(pkg);
    } catch (e) {
      setPhase({ k: "error", message: (e as Error).message });
    }
  }

  const m = phase.k === "ready" ? phase.pkg.manifest : null;

  return (
    <section class="panel" aria-labelledby="h-own">
      <header class="panel-head">
        <span class="label">Step 3</span>
        <h1 id="h-own">Choose your build</h1>
        <p>
          No build of the {d.name} is published here yet. You can install a crDroid fastboot zip you built for the{" "}
          {d.name} ({d.codename}).
        </p>
      </header>

      {(phase.k === "choose" || phase.k === "error" || phase.k === "reading") && (
        <div class="stack">
          {phase.k === "error" && (
            <div class="notice danger" role="alert">
              <Alert class="icon" />
              <div>{phase.message}</div>
            </div>
          )}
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
                  {phase.k === "reading" ? <span class="spinner" /> : <FileZip />} Your fastboot zip
                </h3>
                <p>
                  Drop the zip here, or choose it. It must hold <code>images/</code> with the {count} images of the{" "}
                  {d.codename} plan. The file is read from your disk, nothing is uploaded.
                </p>
              </div>
              <button class="btn primary" disabled={phase.k === "reading"} onClick={() => input.current?.click()}>
                Choose file
              </button>
              <input
                ref={input}
                type="file"
                accept=".zip,application/zip"
                class="sr-only"
                tabIndex={-1}
                onChange={(e) => {
                  void add((e.target as HTMLInputElement).files);
                  (e.target as HTMLInputElement).value = "";
                }}
              />
            </div>
          </div>
          <div class="notice warn">
            <Alert class="icon" />
            <div>
              <strong>The images in this zip are not checked.</strong> They are written as they are. Use only a build you
              made for the {d.name}; a wrong or damaged zip leaves the phone unable to boot until a working build is
              installed from fastboot.
            </div>
          </div>
        </div>
      )}

      {phase.k === "ready" && m && (
        <div class="card source" style={{ minHeight: 0 }}>
          <h3>
            <Check /> {m.images.length} images found
          </h3>
          <p>
            <code>{m.zip.name}</code>, {formatBytes(m.zip.size)}. Not checked against a published
            build. Do not move or delete the file until the install is done.
          </p>
          <div>
            <button
              class="btn small quiet"
              onClick={() => {
                setPhase({ k: "choose" });
                props.onCleared();
              }}
            >
              Choose another file
            </button>
          </div>
        </div>
      )}

      <div class="actions">
        <button class="btn quiet" disabled={phase.k === "reading"} onClick={props.onBack}>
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
