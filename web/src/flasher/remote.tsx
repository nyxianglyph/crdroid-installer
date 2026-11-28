// Remote support, tester side: the tester connects the phone over USB and
// enters the technician's ID; the technician then works with the phone over
// adb from their own computer until the tester ends it or closes the tab.
import { useEffect, useRef, useState } from "preact/hooks";
import { formatId, normalizeId } from "../../../core/adb-relay";
import { Alert, Back, Check, Info, Shield, Terminal, Usb } from "../ui/icons";
import { formatBytes } from "./api";
import { RELAY, RemoteSession, type SessionEvent, UsbBusy, requestAdbDevice } from "./remote-session";
import { webUsbSupported } from "./usb";

type Line = { t: string; text: string; kind: "info" | "open" | "blocked" | "warn" };
type Status = { phone: "connected" | "away"; technician: "waiting" | "authorizing" | "connected" };

const now = () => new Date().toTimeString().slice(0, 8);

export function RemoteSupport(props: { onLeave: () => void }) {
  const [raw, setRaw] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState(false);
  const [ended, setEnded] = useState<{ reason: string; error: boolean } | null>(null);
  const [status, setStatus] = useState<Status>({ phone: "away", technician: "waiting" });
  const [bytes, setBytes] = useState({ toPhone: 0, fromPhone: 0 });
  const [lines, setLines] = useState<Line[]>([]);
  const session = useRef<RemoteSession | null>(null);
  const logBox = useRef<HTMLDivElement>(null);
  const id = normalizeId(raw);
  const usb = webUsbSupported();

  useEffect(() => () => session.current?.stop(), []);
  useEffect(() => {
    if (!active) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [active]);
  useEffect(() => {
    const b = logBox.current;
    if (b) b.scrollTop = b.scrollHeight;
  }, [lines]);

  const onEvent = (e: SessionEvent) => {
    if (e.type === "log") setLines((l) => [...l.slice(-400), { t: now(), text: e.text, kind: e.kind ?? "info" }]);
    else if (e.type === "state") setStatus({ phone: e.phone, technician: e.technician });
    else if (e.type === "bytes") setBytes({ toPhone: e.toPhone, fromPhone: e.fromPhone });
    else if (e.type === "ended") {
      setActive(false);
      setEnded({ reason: e.reason, error: e.error });
      setLines((l) => [...l, { t: now(), text: `Session ended: ${e.reason}`, kind: e.error ? "warn" : "info" }]);
      session.current = null;
    }
  };

  async function start() {
    if (!id) return;
    setError(null);
    setEnded(null);
    setBusy(true);
    let dev: USBDevice;
    try {
      dev = await requestAdbDevice();
    } catch {
      setBusy(false);
      return; // chooser closed
    }
    const s = new RemoteSession(id, onEvent);
    try {
      setLines([]);
      setBytes({ toPhone: 0, fromPhone: 0 });
      await s.start(dev);
      session.current = s;
      setActive(true);
    } catch (e) {
      setError(
        e instanceof UsbBusy
          ? "The browser could not open the phone. Another program is using it: close adb on this computer (run `adb kill-server`) and other tabs of this page, then try again."
          : (e as Error).message,
      );
    } finally {
      setBusy(false);
    }
  }

  const techText =
    status.technician === "connected"
      ? "Connected to the phone"
      : status.technician === "authorizing"
        ? 'Waiting for "Allow USB debugging" on the phone'
        : "Waiting for the technician's adb";

  return (
    <section class="panel" aria-labelledby="h-remote">
      <header class="panel-head">
        <span class="label">Remote support</span>
        <h1 id="h-remote">Let a technician look at your phone</h1>
        <p>
          The technician works with your phone over the internet through ADB, from their own computer. You start the
          session, and closing this tab ends it.
        </p>
      </header>

      {!usb && (
        <div class="notice danger" role="alert" style={{ marginBottom: "20px" }}>
          <Alert class="icon" />
          <div>
            <strong>This browser cannot talk to USB devices.</strong> Open this page in Chrome, Edge, Brave or Opera on a
            computer.
          </div>
        </div>
      )}

      {!active && (
        <>
          <h2 class="label section-title" style={{ marginTop: 0 }}>
            Before you start
          </h2>
          <div class="card">
            <ol class="steps-list">
              <li>
                <span>
                  <strong>Turn on USB debugging.</strong> Settings, About phone, tap Build number seven times, then
                  System, Developer options, USB debugging.
                </span>
              </li>
              <li>
                <span>
                  <strong>Close adb on this computer</strong> if it is installed: run <code>adb kill-server</code>. Only
                  one program can use the phone at a time.
                </span>
              </li>
              <li>
                <span>
                  <strong>Connect the phone</strong> with a USB cable and unlock its screen.
                </span>
              </li>
            </ol>
          </div>

          <h2 class="label section-title">Technician ID</h2>
          <div class="card remote-join">
            <label class="field">
              <span class="sr-only">Technician ID</span>
              <input
                class="input mono id-input"
                value={raw}
                placeholder="ABCD-2345"
                maxLength={9}
                autoComplete="off"
                spellcheck={false}
                aria-invalid={raw.length > 0 && !id}
                onInput={(e) => setRaw((e.target as HTMLInputElement).value.toUpperCase())}
                onKeyDown={(e) => e.key === "Enter" && id && !busy && void start()}
              />
            </label>
            <button class="btn primary" disabled={!id || busy || !usb || !RELAY} onClick={start}>
              {busy ? <span class="spinner" /> : <Usb />} Connect phone
            </button>
            <p class="fine">The technician gives you this ID. The browser then asks which USB device to use.</p>
          </div>

          {(error || ended?.error) && (
            <div class="notice danger" role="alert" style={{ marginTop: "16px" }}>
              <Alert class="icon" />
              <div>{error ?? ended?.reason}</div>
            </div>
          )}
          {ended && !ended.error && (
            <div class="notice" style={{ marginTop: "16px" }}>
              <Check class="icon" />
              <div>{ended.reason} The technician has no access to the phone any more.</div>
            </div>
          )}
        </>
      )}

      {active && (
        <>
          <div class="card checks" aria-live="polite">
            <div class={`check-row ${status.phone === "connected" ? "ok" : "warn"}`}>
              <span class="ic">{status.phone === "connected" ? <Check /> : <Alert />}</span>
              <span class="k">Phone</span>
              <span class="v">{status.phone === "connected" ? "Connected over USB" : "Gone from USB, waiting for it to come back"}</span>
            </div>
            <div class={`check-row ${status.technician === "connected" ? "ok" : "warn"}`}>
              <span class="ic">{status.technician === "connected" ? <Check /> : <Alert />}</span>
              <span class="k">Technician</span>
              <span class="v">{techText}</span>
            </div>
            <div class="check-row ok">
              <span class="ic">
                <Terminal />
              </span>
              <span class="k">Session</span>
              <span class="v num">
                {formatId(id ?? "")} · {formatBytes(bytes.toPhone)} to the phone · {formatBytes(bytes.fromPhone)} from it
              </span>
            </div>
          </div>
          <div class="actions" style={{ marginTop: "16px" }}>
            <span class="grow" />
            <button class="btn danger" onClick={() => session.current?.stop()}>
              End session
            </button>
          </div>
        </>
      )}

      {lines.length > 0 && (
        <>
          <h2 class="label section-title">What happens</h2>
          <div class="card log remote-log" ref={logBox} aria-live="polite">
            {lines.map((l, i) => (
              <div key={i} class={`l-${l.kind}`}>
                <span class="t">{l.t}</span> {l.text}
              </div>
            ))}
          </div>
        </>
      )}

      <div class="notice" style={{ marginTop: "20px" }}>
        <Info class="icon" />
        <div>
          While the session is on, the technician can run commands on the phone, read its logs and copy files to and
          from it. Restarting into the bootloader, fastboot or recovery, remounting and changing verity are refused, and
          fastboot never goes through this page, so nothing can be installed over fastboot remotely. Only start a session
          with a technician you trust.
        </div>
      </div>
      <p style={{ marginTop: "16px", color: "var(--text-3)", fontSize: "13px", display: "flex", gap: "8px" }}>
        <Shield size={16} />
        The traffic passes through a relay that keeps nothing. Your phone asks once whether to trust the technician's
        computer.
      </p>

      {!active && (
        <div class="actions">
          <button class="btn quiet" onClick={props.onLeave}>
            <Back /> Back to the installer
          </button>
        </div>
      )}
    </section>
  );
}
