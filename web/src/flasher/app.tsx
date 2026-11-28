import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { getDevice, type InstallMode } from "../../../core/devices";
import type { InstallState } from "../../../core/installer";
import { safetyFor } from "../../../core/installer";
import type { ReleaseManifest } from "../../../core/manifest";
import { validateManifest } from "../../../core/manifest";
import type { ReleasePackage } from "../../../core/release";
import { Check, Refresh, Terminal } from "../ui/icons";
import { RELEASE_REPOS, api, type DeviceSummary, type ReleaseSummary, formatDate, variantName } from "./api";
import { type PhoneConnector, simConnector, usbConnector } from "./phone";
import { BuildStep, DeviceStep } from "./steps-choose";
import { type FilesSource, FilesStep } from "./step-files";
import { InstallStep } from "./step-install";
import { OwnFilesStep } from "./step-own";
import { RemoteSupport } from "./remote";
import { PhoneStep } from "./step-phone";
import { loadInstallState, saveInstallState } from "./storage";
import { webUsbSupported } from "./usb";

type StepKey = "device" | "build" | "files" | "phone" | "install";
const ORDER: StepKey[] = ["device", "build", "files", "phone", "install"];

export function App() {
  const [devices, setDevices] = useState<DeviceSummary[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [step, setStep] = useState<StepKey>("device");
  const [device, setDevice] = useState<DeviceSummary | null>(null);
  const [release, setRelease] = useState<ReleaseSummary | null>(null);
  const [manifest, setManifest] = useState<ReleaseManifest | null>(null);
  const [mode, setMode] = useState<InstallMode | null>(null);
  const [pkg, setPkg] = useState<{ pkg: ReleasePackage; source: FilesSource } | null>(null);
  const [carry, setCarry] = useState<File[] | null>(null);
  const [connector, setConnector] = useState<PhoneConnector | null>(null);
  const [resume, setResume] = useState<InstallState | null>(null);
  const [pending, setPending] = useState<InstallState | null>(() => loadInstallState());
  const [installed, setInstalled] = useState(false);
  const [, bump] = useState(0);
  const [support, setSupport] = useState(() => location.hash === "#support");
  const log = useRef<string[]>([]);
  const slotRef = useRef<"a" | "b" | null>(null);
  const ctx = useRef<{ device: string | null; mode: InstallMode }>({ device: null, mode: "clean" });

  const pushLog = useMemo(() => {
    let queued = false;
    return (l: string) => {
      log.current.push(`${new Date().toISOString().slice(11, 19)}  ${l}`);
      if (log.current.length > 5000) log.current.splice(0, 1000);
      if (!queued) {
        queued = true;
        setTimeout(() => {
          queued = false;
          bump((n) => n + 1);
        }, 250);
      }
    };
  }, []);

  // Commands are checked against the device, the install type and the slot
  // that the installer read from the phone. Before that only getvar/reboot pass.
  const safety = () => {
    const d = getDevice(ctx.current.device ?? "");
    if (!d || step !== "install") return { device: d ?? getDevice("degas")!, slot: null, allowErase: false };
    return safetyFor(d, ctx.current.mode, slotRef.current);
  };
  const safetyRef = useRef(safety);
  safetyRef.current = safety;

  useEffect(() => {
    if (webUsbSupported()) setConnector(usbConnector(() => safetyRef.current(), pushLog));
    api
      .devices()
      .then(setDevices)
      .catch((e) => setLoadError((e as Error).message));
  }, []);

  useEffect(() => {
    const on = () => setSupport(location.hash === "#support");
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);

  useEffect(() => {
    ctx.current = { device: manifest?.device ?? null, mode: mode ?? "clean" };
  }, [manifest, mode]);

  async function chooseRelease(r: ReleaseSummary) {
    setRelease(r);
    setPkg(null);
    if (mode && !r.modes.includes(mode)) setMode(null);
    try {
      const m = await api.manifest(r.id);
      validateManifest(m);
      setManifest(m);
    } catch (e) {
      setManifest(null);
      setLoadError((e as Error).message);
    }
  }

  function pickDevice(d: DeviceSummary) {
    if (device?.codename !== d.codename) {
      setRelease(null);
      setManifest(null);
      setMode(null);
      setPkg(null);
    }
    setDevice(d);
    const first = d.releases.find((r) => r.latest) ?? d.releases[0];
    if (first && device?.codename !== d.codename) void chooseRelease(first);
    if (d.modes.length === 1) setMode(d.modes[0]!);
    setStep("build");
  }

  function continueInterrupted(s: InstallState) {
    const d = devices?.find((x) => x.codename === s.device);
    const r = d?.releases.find((x) => x.id === s.releaseId);
    if (!d || !r) {
      saveInstallState(null);
      setPending(null);
      return;
    }
    setDevice(d);
    setMode(s.mode);
    setResume(s);
    setPending(null);
    void chooseRelease(r).then(() => setStep("files"));
  }

  /** No published build, the phone takes the user's own zip. */
  const own = !!device && device.releases.length === 0 && device.ownBuilds;

  const reachable = (k: StepKey) => {
    if (step === "install" && !installed) return false;
    const i = ORDER.indexOf(k);
    if (i <= 0) return true;
    if (i === 1) return !!device;
    if (i === 2) return (!!manifest || own) && !!mode;
    if (i === 3) return !!pkg;
    return false;
  };
  const done = (k: StepKey) => ORDER.indexOf(k) < ORDER.indexOf(step) || (k === "install" && installed);

  const railText: Record<StepKey, [string, string | null]> = {
    device: ["Phone", device ? device.name : null],
    build: [
      "Build",
      mode && (release || own)
        ? `${release ? variantName(release.variant) : "Own build"}, ${mode === "clean" ? "clean" : "update"}`
        : null,
    ],
    files: [
      "Files",
      pkg ? (pkg.pkg.manifest.unverified ? "Not checked" : pkg.source === "download" ? "Downloaded, checked" : "Checked") : null,
    ],
    phone: ["Connect", null],
    install: ["Install", installed ? "Done" : null],
  };

  const pendingRelease = pending && devices?.flatMap((d) => d.releases).find((r) => r.id === pending.releaseId);

  return (
    <div class="shell">
      <header class="topbar">
        <img src={`${import.meta.env.BASE_URL}mark-192.png`} alt="" />
        <div>
          <div class="title">crDroid Installer</div>
          <div class="sub">Unofficial builds for the Xiaomi 14T and 14T Pro</div>
        </div>
        <span class="grow" />
        {!support && step !== "install" && (
          <a class="btn small quiet" href="#support">
            <Terminal size={16} /> Remote support
          </a>
        )}
      </header>

      {support && (
        <div class="single">
          <RemoteSupport onLeave={() => (location.hash = "")} />
        </div>
      )}

      {!support && pending && pendingRelease && step === "device" && (
        <div class="card banner">
          <Refresh />
          <span class="grow">
            <strong>An install was interrupted</strong>: {variantName(pendingRelease.variant)} {pendingRelease.android}.0 v
            {pendingRelease.version} of {formatDate(pendingRelease.date)}, {pending.done.length} steps done.
          </span>
          <button
            class="btn small quiet"
            onClick={() => {
              saveInstallState(null);
              setPending(null);
            }}
          >
            Dismiss
          </button>
          <button class="btn small primary" onClick={() => continueInterrupted(pending)}>
            Continue it
          </button>
        </div>
      )}

      <div class="layout" hidden={support}>
        <nav aria-label="Steps">
          <ol class="rail">
            {ORDER.map((k, i) => {
              const cls = k === step ? "current" : done(k) ? "complete" : "";
              const [name, detail] = railText[k];
              return (
                <li key={k} class={k === step ? "is-current" : ""}>
                  <button
                    class={`${cls} ${reachable(k) && k !== step ? "reachable" : ""}`}
                    disabled={!reachable(k) && k !== step}
                    aria-current={k === step ? "step" : undefined}
                    onClick={() => reachable(k) && setStep(k)}
                  >
                    <span class="dot">{done(k) && k !== step ? <Check size={14} /> : i + 1}</span>
                    <span class="name">
                      {name}
                      {detail && <small>{detail}</small>}
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
        </nav>

        <main>
          {step === "device" && (
            <DeviceStep devices={devices} error={loadError} selected={device?.codename ?? null} onPick={pickDevice} />
          )}
          {step === "build" && device && (
            <BuildStep
              device={device}
              release={release}
              mode={mode}
              onRelease={chooseRelease}
              onMode={setMode}
              onBack={() => setStep("device")}
              onNext={() => setStep("files")}
            />
          )}
          {step === "files" && own && device && (
            <OwnFilesStep
              key={device.codename}
              device={getDevice(device.codename)!}
              current={pkg?.pkg ?? null}
              onReady={(p) => {
                setManifest(p.manifest);
                setPkg({ pkg: p, source: "local" });
              }}
              onCleared={() => {
                setPkg(null);
                setManifest(null);
              }}
              onBack={() => setStep("build")}
              onNext={() => setStep("phone")}
            />
          )}
          {step === "files" && !own && manifest && (
            <FilesStep
              key={manifest.id}
              manifest={manifest}
              current={pkg}
              onReady={(p, source) => setPkg({ pkg: p, source })}
              onCleared={() => setPkg(null)}
              carry={carry}
              onSwitchRelease={(id, files) => {
                const r = device?.releases.find((x) => x.id === id);
                if (!r) return;
                setCarry(files);
                void chooseRelease(r);
              }}
              onBack={() => setStep("build")}
              onNext={() => setStep("phone")}
            />
          )}
          {step === "phone" && manifest && mode && (
            <PhoneStep
              manifest={manifest}
              mode={mode}
              connector={connector}
              canSimulate={import.meta.env.DEV}
              onSimulate={async () => {
                const c = await simConnector(manifest, () => safetyRef.current(), pushLog);
                setConnector(c);
                return c;
              }}
              onBack={() => setStep("files")}
              onStart={() => {
                slotRef.current = resume?.slot ?? null;
                setStep("install");
              }}
            />
          )}
          {step === "install" && manifest && mode && pkg && connector && (
            <InstallStep
              manifest={manifest}
              mode={mode}
              pkg={pkg.pkg}
              downloaded={pkg.source === "download"}
              connector={connector}
              resume={resume}
              log={log.current}
              pushLog={pushLog}
              slotRef={slotRef}
              onFinished={() => {
                setInstalled(true);
                setResume(null);
              }}
            />
          )}
        </main>
      </div>

      <footer class="foot">
        <span>
          Unofficial builds. Use at your own risk.
          {RELEASE_REPOS[0] && (
            <>
              {" "}
              <a href={`https://github.com/${RELEASE_REPOS[0]}/releases`} target="_blank" rel="noopener">
                All releases on GitHub
              </a>
            </>
          )}
        </span>
        <span>Never locks the bootloader. Never writes the bootloader, modem or NV partitions.</span>
      </footer>
    </div>
  );
}
