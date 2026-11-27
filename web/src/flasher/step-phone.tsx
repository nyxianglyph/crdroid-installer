// Step 4: put the phone in fastboot, connect, check it, confirm.
import { useEffect, useRef, useState } from "preact/hooks";
import type { InstallMode } from "../../../core/devices";
import { getDevice } from "../../../core/devices";
import type { FastbootClient } from "../../../core/fastboot";
import { type DeviceInfo, readDeviceInfo } from "../../../core/installer";
import type { ReleaseManifest } from "../../../core/manifest";
import { Alert, Back, Check, Cross, Info, Usb } from "../ui/icons";
import { formatDate, variantName } from "./api";
import type { PhoneConnector } from "./phone";
import { UsbBusyError } from "./usb";

const os = (() => {
  const p = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform || navigator.platform || "";
  if (/win/i.test(p)) return "windows";
  if (/linux/i.test(p) && !/android/i.test(navigator.userAgent)) return "linux";
  if (/mac/i.test(p)) return "mac";
  return "other";
})();

type Check = { k: string; v: string; state: "ok" | "bad" | "warn" };

function evaluate(info: DeviceInfo, manifest: ReleaseManifest): { rows: Check[]; ok: boolean; inFastbootd: boolean } {
  const d = getDevice(manifest.device)!;
  const rows: Check[] = [
    {
      k: "Model",
      v: info.product === d.product ? `${d.name} (${d.product})` : `${info.product ?? "unknown"}: this build is for the ${d.name}`,
      state: info.product === d.product ? "ok" : "bad",
    },
    {
      k: "Bootloader",
      v: info.unlocked === "yes" ? "Unlocked" : "Locked: unlock it first",
      state: info.unlocked === "yes" ? "ok" : "bad",
    },
    {
      k: "Mode",
      v: info.userspace ? "fastbootd: restart into the bootloader first" : "Bootloader (fastboot)",
      state: info.userspace ? "warn" : "ok",
    },
    {
      k: "Active slot",
      v: info.slot === "a" || info.slot === "b" ? `${info.slot.toUpperCase()}: crDroid goes here, the slot is not switched` : "Cannot be read",
      state: info.slot === "a" || info.slot === "b" ? "ok" : "bad",
    },
  ];
  return { rows, ok: rows.every((r) => r.state === "ok"), inFastbootd: info.userspace };
}

export function PhoneStep(props: {
  manifest: ReleaseManifest;
  mode: InstallMode;
  connector: PhoneConnector | null;
  canSimulate: boolean;
  onSimulate: () => Promise<PhoneConnector>;
  onBack: () => void;
  onStart: (info: DeviceInfo) => void;
}) {
  const m = props.manifest;
  const d = getDevice(m.device)!;
  const [info, setInfo] = useState<DeviceInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [restarting, setRestarting] = useState(false);

  async function readFrom(c: FastbootClient) {
    setInfo(await readDeviceInfo(c));
  }

  async function connect(sim = false) {
    setError(null);
    setBusy(true);
    try {
      const conn = sim ? await props.onSimulate() : props.connector;
      if (!conn) throw new Error("WebUSB is not available in this browser.");
      const c = await conn.connect();
      await readFrom(c);
    } catch (e) {
      const err = e as Error;
      if (err.name === "NotFoundError") setError("No phone was chosen. If the list was empty, see the notes below.");
      else if (e instanceof UsbBusyError) setError(err.message);
      else setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function toBootloader() {
    const conn = props.connector;
    const c = conn?.current();
    if (!conn || !c) return;
    setRestarting(true);
    setError(null);
    try {
      await c.reboot("bootloader");
      const back = await conn.reconnect("bootloader", "reboot");
      await readFrom(back);
    } catch (e) {
      if ((e as Error).name !== "AbortError") setError((e as Error).message);
    } finally {
      setRestarting(false);
    }
  }

  const ev = info ? evaluate(info, m) : null;

  return (
    <section class="panel" aria-labelledby="h-phone">
      <header class="panel-head">
        <span class="label">Step 4</span>
        <h1 id="h-phone">Connect the phone in fastboot</h1>
        <p>The phone stays in fastboot for the whole install. Keep it on the cable until the page says it is done.</p>
      </header>

      {!info && (
        <>
          <div class="card" style={{ padding: "4px 20px" }}>
            <ol class="steps-list">
              <li>
                <span>
                  <strong>Turn the phone off.</strong> Charge it to at least 50% first.
                </span>
              </li>
              <li>
                <span>
                  Hold <kbd>Volume down</kbd> and <kbd>Power</kbd> together until <strong>FASTBOOT</strong> shows.
                </span>
              </li>
              <li>
                <span>
                  Plug it into a USB port of the computer, then press <strong>Connect</strong> and choose it in the
                  browser's list.
                </span>
              </li>
            </ol>
          </div>

          {error && (
            <div class="notice danger" role="alert" style={{ marginTop: "16px" }}>
              <Alert class="icon" />
              <div>{error}</div>
            </div>
          )}

          <div class="actions">
            <button class="btn quiet" onClick={props.onBack}>
              <Back /> Back
            </button>
            <span class="grow" />
            {props.canSimulate && (
              <button class="btn" disabled={busy} onClick={() => connect(true)}>
                Simulated phone (dev)
              </button>
            )}
            <button class="btn primary" disabled={busy || !props.connector} onClick={() => connect(false)}>
              {busy ? <span class="spinner" /> : <Usb />} Connect
            </button>
          </div>

          <h2 class="label section-title">If the phone is not in the list</h2>
          <div class="card">
            <dl class="facts">
              {(os === "windows" || os === "other") && (
                <>
                  <dt>Windows</dt>
                  <dd>
                    The phone needs the Android bootloader driver. With the phone in fastboot, open Windows Update, check
                    for updates, then <em>Optional updates</em> and install the <em>Android Bootloader Interface</em>{" "}
                    driver, or install Google's USB driver from the Android developer site.
                  </dd>
                </>
              )}
              {(os === "linux" || os === "other") && (
                <>
                  <dt>Linux</dt>
                  <dd>
                    The browser needs udev rules for fastboot devices (<code>android-udev-rules</code>, or
                    <code> android-sdk-platform-tools-common</code> on Debian and Ubuntu); systemd 261 and newer include
                    them. Snap and Flatpak browsers often cannot reach USB. If fwupd grabs the phone, stop it while
                    flashing.
                  </dd>
                </>
              )}
              <dt>Other programs</dt>
              <dd>
                Close fastboot, adb (<code>adb kill-server</code>), Mi Flash and other tabs of this page. Only one program
                can use the phone at a time.
              </dd>
              <dt>Cable</dt>
              <dd>Use a port on the computer itself. Hubs and front-panel ports often drop large transfers.</dd>
            </dl>
          </div>
        </>
      )}

      {info && ev && (
        <>
          <div class="card checks" aria-live="polite">
            {ev.rows.map((r) => (
              <div key={r.k} class={`check-row ${r.state}`}>
                <span class="ic">{r.state === "ok" ? <Check /> : r.state === "bad" ? <Cross /> : <Alert />}</span>
                <span class="k">{r.k}</span>
                <span class="v">{r.v}</span>
              </div>
            ))}
          </div>

          {error && (
            <div class="notice danger" role="alert" style={{ marginTop: "16px" }}>
              <Alert class="icon" />
              <div>{error}</div>
            </div>
          )}

          {ev.inFastbootd && info.product === d.product && (
            <div class="notice warn" style={{ marginTop: "16px", alignItems: "center" }}>
              <Info class="icon" />
              <div style={{ flex: 1 }}>The install starts from the bootloader, like the flash script.</div>
              <button class="btn small" disabled={restarting} onClick={toBootloader}>
                {restarting && <span class="spinner" />} Restart into the bootloader
              </button>
            </div>
          )}

          {ev.ok && (
            <Confirm
              manifest={m}
              mode={props.mode}
              slot={info.slot!}
              onConfirm={() => props.onStart(info)}
            />
          )}

          {!ev.ok && (
            <div class="actions">
              <button class="btn quiet" onClick={props.onBack}>
                <Back /> Back
              </button>
              <span class="grow" />
              <button
                class="btn"
                onClick={async () => {
                  await props.connector?.disconnect();
                  setInfo(null);
                }}
              >
                Connect again
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function Confirm(props: {
  manifest: ReleaseManifest;
  mode: InstallMode;
  slot: string;
  onConfirm: () => void;
}) {
  const m = props.manifest;
  const clean = props.mode === "clean";
  return (
    <>
      <h2 class="label section-title">About to install</h2>
      <div class="card">
        <dl class="facts">
          <dt>Build</dt>
          <dd>
            {m.unverified ? (
              <>
                Your own zip, <code>{m.zip.name}</code> (not checked)
              </>
            ) : (
              <>
                {m.rom} {m.android}.0 v{m.version} {variantName(m.variant)}, {formatDate(m.date)}
              </>
            )}
          </dd>
          <dt>Install type</dt>
          <dd>{clean ? "Clean install" : "Update, apps and data are kept"}</dd>
          <dt>Written</dt>
          <dd>
            15 partitions on slot {props.slot.toUpperCase()}
            {clean ? "; metadata, userdata and frp are erased first" : ""}
          </dd>
        </dl>
      </div>
      {clean && (
        <div class="notice danger" style={{ marginTop: "16px" }}>
          <Alert class="icon" />
          <div>
            <strong>Everything on the phone will be erased</strong>: apps, photos, accounts, files. Back up what you need
            before you continue.
          </div>
        </div>
      )}
      <div class="actions">
        <span class="grow" />
        <HoldButton label={clean ? "Hold to erase and install" : "Hold to install"} onDone={props.onConfirm} />
      </div>
    </>
  );
}

/** A button that must be held for a moment: a stray click cannot start an erase. */
function HoldButton(props: { label: string; onDone: () => void }) {
  const fill = useRef<HTMLSpanElement>(null);
  const timer = useRef<number | null>(null);
  const done = useRef<ReturnType<typeof setTimeout> | null>(null);
  const start = useRef(0);
  const HOLD = 1200;
  const stop = () => {
    if (timer.current) cancelAnimationFrame(timer.current);
    if (done.current) clearTimeout(done.current);
    timer.current = null;
    done.current = null;
    if (fill.current) {
      fill.current.style.transition = `width var(--t-mid) var(--ease-out)`;
      fill.current.style.width = "0%";
    }
  };
  // the fill is only the picture; the timer decides
  const tick = () => {
    const p = Math.min(1, (performance.now() - start.current) / HOLD);
    if (fill.current) fill.current.style.width = `${p * 100}%`;
    if (p < 1) timer.current = requestAnimationFrame(tick);
  };
  const begin = (e: Event) => {
    e.preventDefault();
    if (done.current) return;
    if (fill.current) fill.current.style.transition = "none";
    start.current = performance.now();
    timer.current = requestAnimationFrame(tick);
    done.current = setTimeout(() => {
      done.current = null;
      if (timer.current) cancelAnimationFrame(timer.current);
      timer.current = null;
      navigator.vibrate?.(12);
      props.onDone();
    }, HOLD);
  };
  useEffect(() => stop, []);
  return (
    <button
      class="btn primary hold"
      onPointerDown={begin}
      onPointerUp={stop}
      onPointerLeave={stop}
      onPointerCancel={stop}
      onKeyDown={(e) => {
        if ((e.key === "Enter" || e.key === " ") && !e.repeat) begin(e);
      }}
      onKeyUp={stop}
      aria-label={`${props.label}. Press and hold.`}
    >
      <span class="fill" ref={fill} />
      <span>{props.label}</span>
    </button>
  );
}
