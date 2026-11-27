// Step 5: the install, live. Also the finished and failed states.
import { useEffect, useRef, useState } from "preact/hooks";
import { getDevice, type InstallMode } from "../../../core/devices";
import { type InstallEvent, InstallError, Installer, type InstallState, type Step } from "../../../core/installer";
import type { ReleaseManifest } from "../../../core/manifest";
import type { ReleasePackage } from "../../../core/release";
import { Alert, Check, Refresh, Terminal, Trash, Usb } from "../ui/icons";
import { formatBytes, formatDuration } from "./api";
import type { PhoneConnector } from "./phone";
import { removeStored, saveInstallState } from "./storage";
import type { ConnectorState } from "./usb";
import { keepAwake } from "./wake";

type StepStatus = "waiting" | "running" | "done";
type Status = { k: "running" } | { k: "done" } | { k: "failed"; message: string; hint?: string; stepId?: string };

export function InstallStep(props: {
  manifest: ReleaseManifest;
  mode: InstallMode;
  pkg: ReleasePackage;
  /** The zip sits in the browser's storage and can be removed afterwards. */
  downloaded: boolean;
  connector: PhoneConnector;
  resume: InstallState | null;
  log: string[];
  pushLog: (l: string) => void;
  slotRef: { current: "a" | "b" | null };
  onFinished: () => void;
}) {
  const m = props.manifest;
  const device = getDevice(m.device)!;
  const [steps, setSteps] = useState<Step[]>([]);
  const [st, setSt] = useState<Record<string, StepStatus>>({});
  const [cur, setCur] = useState<{ id: string; sent: number; total: number } | null>(null);
  const [overall, setOverall] = useState({ sent: 0, total: 1 });
  const [phase, setPhase] = useState("Starting");
  const [status, setStatus] = useState<Status>({ k: "running" });
  const [wait, setWait] = useState<ConnectorState | null>(null);
  const [showLog, setShowLog] = useState(false);
  const [removed, setRemoved] = useState(false);
  const rate = useRef<Array<[number, number]>>([]);
  const [speed, setSpeed] = useState(0);
  const runId = useRef(0);
  const installer = useRef<Installer | null>(null);
  const lastState = useRef<InstallState | null>(props.resume);

  useEffect(() => props.connector.subscribe(setWait), [props.connector]);

  useEffect(() => {
    const block = (e: BeforeUnloadEvent) => {
      if (status.k === "running") {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", block);
    return () => window.removeEventListener("beforeunload", block);
  }, [status.k]);

  function start(resume: InstallState | null) {
    const id = ++runId.current;
    setStatus({ k: "running" });
    const inst = new Installer({
      device,
      mode: props.mode,
      manifest: m,
      image: (p) => props.pkg.image(p),
      connector: props.connector,
      log: props.pushLog,
      resume,
      onEvent: (e: InstallEvent) => {
        if (id !== runId.current) return;
        if (e.type === "step") setSt((s) => ({ ...s, [e.id]: e.status === "running" ? "running" : "done" }));
        else if (e.type === "phase") setPhase(e.text);
        else if (e.type === "progress") {
          setCur({ id: e.id, sent: e.sent, total: e.total });
          setOverall({ sent: e.overallSent, total: e.overallTotal });
          const now = performance.now();
          rate.current.push([now, e.overallSent]);
          while (rate.current.length > 2 && now - rate.current[0]![0] > 6000) rate.current.shift();
          const [t0, b0] = rate.current[0]!;
          if (now - t0 > 1000) setSpeed(((e.overallSent - b0) / (now - t0)) * 1000);
        } else if (e.type === "state") {
          lastState.current = e.state;
          props.slotRef.current = e.state.slot;
          saveInstallState(e.state);
        } else if (e.type === "reconnecting") rate.current = [];
      },
    });
    installer.current = inst;
    props.slotRef.current = inst.state.slot;
    setSteps(inst.steps);
    setSt(Object.fromEntries(inst.steps.map((s) => [s.id, inst.state.done.includes(s.id) ? "done" : "waiting"])));
    const release = keepAwake();
    inst
      .run()
      .then(() => {
        if (id !== runId.current) return;
        saveInstallState(null);
        setStatus({ k: "done" });
        setPhase("Done");
        props.onFinished();
      })
      .catch((e: unknown) => {
        if (id !== runId.current) return;
        const err = e as Error;
        const ie = e instanceof InstallError ? e : null;
        props.pushLog(`ERROR: ${err.message}`);
        setStatus({ k: "failed", message: err.message, hint: ie?.hint, stepId: ie?.stepId });
      })
      .finally(release);
  }

  useEffect(() => {
    start(props.resume);
    return () => {
      runId.current++;
      installer.current?.abort();
    };
  }, []);

  const pct = Math.min(100, Math.floor((overall.sent / Math.max(1, overall.total)) * 100));
  const left = speed > 0 ? (overall.total - overall.sent) / speed : NaN;

  const row = (s: Step) => {
    const state = st[s.id] ?? "waiting";
    const label = s.kind === "erase" ? `erase ${s.partition}` : s.partition ?? s.id;
    const showBar = state === "running" && cur?.id === s.id && s.bytes > 0;
    return (
      <div key={s.id} class={`part ${state}`}>
        <span class="ic">{state === "done" ? <Check size={16} /> : state === "running" ? <span class="spinner" /> : <span class="ic-wait" />}</span>
        <span class="n">{label}</span>
        <span class="s">{s.bytes ? formatBytes(s.bytes) : ""}</span>
        {showBar && (
          <span class="bar thin">
            <span style={{ width: `${(cur!.sent / cur!.total) * 100}%` }} />
          </span>
        )}
      </div>
    );
  };

  const boot = steps.filter((s) => s.where === "bootloader" && s.kind !== "reboot-fastboot");
  const sys = steps.filter((s) => s.where === "fastbootd" && s.kind === "flash");

  function saveLog() {
    const blob = new Blob([props.log.join("\n") + "\n"], { type: "text/plain" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `crdroid-install-${m.device}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  return (
    <section class="panel" aria-labelledby="h-install">
      <header class="panel-head">
        <span class="label">Step 5</span>
        <h1 id="h-install">
          {status.k === "done" ? "crDroid is installed" : status.k === "failed" ? "The install stopped" : "Installing crDroid"}
        </h1>
        <p>
          {status.k === "done"
            ? "The phone is restarting. The first start takes a few minutes; this page can be closed."
            : status.k === "failed"
              ? "Nothing outside the Android partitions was touched. The phone can always be put back into fastboot with Volume down + Power."
              : "Leave the cable in and this tab open. The phone restarts once into fastbootd on the way."}
        </p>
      </header>

      {status.k === "done" && (
        <div class="card" style={{ padding: "24px", display: "flex", flexDirection: "column", gap: "12px", marginBottom: "16px" }}>
          <div class="done-mark">
            <Check size={28} />
          </div>
          <p style={{ color: "var(--text-2)" }}>
            If the phone is not at the setup screen after ten minutes, hold <kbd>Volume down</kbd> + <kbd>Power</kbd> until
            FASTBOOT shows, save the log below and get in touch.
          </p>
          <div style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}>
            {props.downloaded && !removed && (
              <button
                class="btn small"
                onClick={async () => {
                  await removeStored(m.id);
                  setRemoved(true);
                }}
              >
                <Trash size={16} /> Free {formatBytes(m.zip.size)} (remove the downloaded zip)
              </button>
            )}
            <button class="btn small quiet" onClick={saveLog}>
              <Terminal size={16} /> Save log
            </button>
          </div>
        </div>
      )}

      {status.k === "failed" && (
        <div class="notice danger" role="alert" style={{ marginBottom: "16px" }}>
          <Alert class="icon" />
          <div style={{ display: "flex", flexDirection: "column", gap: "12px", flex: 1 }}>
            <div>
              <strong>{status.message}</strong>
              {status.hint && <div style={{ marginTop: "4px" }}>{status.hint}</div>}
            </div>
            <div style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}>
              <button
                class="btn small"
                onClick={async () => {
                  if (!props.connector.current()) {
                    try {
                      await props.connector.connect();
                    } catch {
                      return;
                    }
                  }
                  start(lastState.current);
                }}
              >
                <Refresh size={16} /> Try again from where it stopped
              </button>
              <button class="btn small quiet" onClick={saveLog}>
                <Terminal size={16} /> Save log
              </button>
            </div>
          </div>
        </div>
      )}

      {status.k !== "done" && (
        <div class="card hero" aria-live="polite">
          <div>
            <div class="pct">{pct}%</div>
            <div class="phase">{phase}</div>
          </div>
          <div class="rate">
            {status.k === "running" && speed > 0 && (
              <>
                {formatBytes(speed)}/s
                <br />
                {Number.isFinite(left) ? `about ${formatDuration(left)} left` : ""}
              </>
            )}
          </div>
          <div class="bar">
            <span style={{ width: `${pct}%` }} />
          </div>
        </div>
      )}

      <div class="parts" style={{ marginTop: "12px" }}>
        <div class="card">
          <div class="group label">In the bootloader</div>
          {boot.map(row)}
        </div>
        <div class="card">
          <div class="group label">In fastbootd</div>
          {sys.map(row)}
        </div>
      </div>

      <div class="actions">
        <button class="btn small quiet" onClick={() => setShowLog(!showLog)} aria-expanded={showLog}>
          <Terminal size={16} /> {showLog ? "Hide" : "Show"} log
        </button>
      </div>
      {showLog && <LogView lines={props.log} />}

      {wait?.waiting && (
        <div class="overlay" role="dialog" aria-modal="true" aria-labelledby="h-wait">
          <div class="card">
            <h2 id="h-wait">
              <span class="spinner" />
              {wait.reason === "reboot"
                ? wait.expect === "fastbootd"
                  ? "Restarting into fastbootd"
                  : "Restarting into the bootloader"
                : "The phone disconnected"}
            </h2>
            <p>
              {wait.reason === "reboot"
                ? wait.expect === "fastbootd"
                  ? "The phone shows a recovery-style screen with fastbootd at the top. This takes about half a minute."
                  : "The phone shows FASTBOOT again in a few seconds."
                : "Plug the cable back in. If the phone left fastboot, hold Volume down + Power until FASTBOOT shows. The install continues where it stopped."}
            </p>
            {wait.needsPick && (
              <>
                <p>The phone comes back as a new USB device, so the browser asks once more. Press Reconnect and choose it.</p>
                <div>
                  <button class="btn primary" onClick={() => props.connector.pick().catch(() => {})}>
                    <Usb /> Reconnect
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

function LogView(props: { lines: string[] }) {
  const ref = useRef<HTMLPreElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [props.lines.length]);
  return (
    <pre class="card log" ref={ref}>
      {props.lines.slice(-600).join("\n")}
    </pre>
  );
}
