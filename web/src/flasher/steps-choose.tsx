// Steps 1 and 2: which phone, which build, which kind of install.
import { useMemo } from "preact/hooks";
import type { InstallMode } from "../../../core/devices";
import { Alert, Arrow, Back, Info, Phone, Shield } from "../ui/icons";
import { type DeviceSummary, type ReleaseSummary, channelName, formatBytes, formatDate, variantName } from "./api";
import { Markdown } from "../ui/markdown";
import { webUsbSupported } from "./usb";

export function DeviceStep(props: {
  devices: DeviceSummary[] | null;
  error: string | null;
  selected: string | null;
  onPick: (d: DeviceSummary) => void;
}) {
  const usb = webUsbSupported();
  return (
    <section class="panel" aria-labelledby="h-device">
      <header class="panel-head">
        <span class="label">Step 1</span>
        <h1 id="h-device">Choose your phone</h1>
        <p>Builds are installed over USB from this page. Nothing to install on the computer.</p>
      </header>

      {!usb && (
        <div class="notice danger" role="alert" style={{ marginBottom: "20px" }}>
          <Alert class="icon" />
          <div>
            <strong>This browser cannot talk to USB devices.</strong> Open this page in Chrome, Edge, Brave or Opera on a
            computer. Firefox and Safari do not support WebUSB.
          </div>
        </div>
      )}

      {props.error && (
        <div class="notice danger" role="alert">
          <Alert class="icon" />
          <div>
            <strong>Could not load the builds.</strong> {props.error}
          </div>
        </div>
      )}

      {!props.devices && !props.error && (
        <div class="options" aria-busy="true">
          {[0, 1].map((i) => (
            <div key={i} class="option" style={{ height: "82px", cursor: "default" }} />
          ))}
        </div>
      )}

      {props.devices && (
        <div class="options" role="radiogroup" aria-label="Phone">
          {props.devices.map((d) => {
            const latest = d.releases.find((r) => r.latest) ?? d.releases[0];
            const empty = d.releases.length === 0;
            const own = empty && d.ownBuilds;
            return (
              <button
                key={d.codename}
                class="option"
                role="radio"
                aria-checked={props.selected === d.codename}
                disabled={empty && !own}
                onClick={() => props.onPick(d)}
              >
                <span class="glyph">
                  <Phone size={22} />
                </span>
                <span class="main">
                  <span class="t">
                    {d.name}
                    <span class="mono" style={{ color: "var(--text-3)" }}>
                      {d.codename}
                    </span>
                    {d.testing && <span class="pill warn">Test build</span>}
                  </span>
                  <span class="d">
                    {own
                      ? "No build published yet · install a zip you built"
                      : empty
                      ? "No build published yet"
                      : `${latest!.rom} ${latest!.android}.0 · v${latest!.version} · ${channelName(latest!.channel)}`}
                  </span>
                </span>
                <span class="side">
                  {!empty && <span>{formatDate(latest!.date)}</span>}
                  {!empty && (
                    <span style={{ color: "var(--text-3)" }}>
                      {d.releases.length} build{d.releases.length > 1 ? "s" : ""}
                    </span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      )}

      <h2 class="label section-title">What you need</h2>
      <div class="card">
        <dl class="facts">
          <dt>Bootloader</dt>
          <dd>Unlocked. This installer never locks or unlocks it.</dd>
          <dt>Firmware</dt>
          <dd>The stock HyperOS firmware named on the next step.</dd>
          <dt>Computer</dt>
          <dd>Chrome, Edge, Brave or Opera on Windows, macOS, Linux or ChromeOS, about 5 GB free disk space.</dd>
          <dt>Cable</dt>
          <dd>A good USB cable straight into the computer, no hub.</dd>
        </dl>
      </div>
      <p style={{ marginTop: "16px", color: "var(--text-3)", fontSize: "13px", display: "flex", gap: "8px" }}>
        <Shield size={16} />
        Only the Android system partitions of the active slot are written. Bootloader, modem, calibration (NV) and
        factory partitions are never touched.
      </p>
    </section>
  );
}

export function BuildStep(props: {
  device: DeviceSummary;
  release: ReleaseSummary | null;
  mode: InstallMode | null;
  onRelease: (r: ReleaseSummary) => void;
  onMode: (m: InstallMode) => void;
  onBack: () => void;
  onNext: () => void;
}) {
  const { device, release } = props;
  // newest build per variant first; older builds of the same variant below it
  const byVariant = useMemo(() => {
    const m = new Map<string, ReleaseSummary[]>();
    for (const r of device.releases) m.set(r.variant, [...(m.get(r.variant) ?? []), r]);
    return [...m.entries()];
  }, [device]);
  const modes = release?.modes ?? device.modes;
  const own = device.releases.length === 0 && device.ownBuilds;

  return (
    <section class="panel" aria-labelledby="h-build">
      <header class="panel-head">
        <span class="label">Step 2</span>
        <h1 id="h-build">{own ? `Install your own build on the ${device.name}` : `Pick a build for the ${device.name}`}</h1>
        <p>
          {own
            ? "No build of this phone is published yet. On the next step you choose a crDroid fastboot zip you built yourself."
            : "GApps comes with Google apps and Play Store. Vanilla has no Google apps. Both are the same system otherwise."}
        </p>
      </header>

      {own && (
        <div class="notice warn">
          <Alert class="icon" />
          <div>
            <strong>Your own zip is not checked.</strong> Published builds are compared image by image before anything
            is written. A zip you choose for the {device.name} is written as it is.
          </div>
        </div>
      )}

      {!own && (
      <div class="options" role="radiogroup" aria-label="Build">
        {byVariant.flatMap(([variant, list]) =>
          list.map((r, i) => (
            <button
              key={r.id}
              class="option"
              role="radio"
              aria-checked={release?.id === r.id}
              onClick={() => props.onRelease(r)}
            >
              <span class="radio" />
              <span class="main">
                <span class="t">
                  {variantName(variant)}
                  <span class="pill">{`${r.android}.0 · v${r.version}`}</span>
                  {i === 0 && list.length > 1 && <span class="pill accent">Newest</span>}
                  {r.channel !== "stable" && <span class="pill warn">{channelName(r.channel)}</span>}
                  {r.prerelease && <span class="pill warn">Pre-release</span>}
                </span>
                <span class="d">
                  {formatDate(r.date)} · {formatBytes(r.size)} download
                  {r.parts.length > 1 ? ` in ${r.parts.length} parts` : ""}
                </span>
              </span>
              <span class="side">{i > 0 && <span>Older build</span>}</span>
            </button>
          )),
        )}
      </div>
      )}

      {release?.changelog && (
        <>
          <h2 class="label section-title">Changelog</h2>
          <Markdown class="card changelog" text={release.changelog} />
        </>
      )}

      <h2 class="label section-title">Install type</h2>
      <div class="split" role="radiogroup" aria-label="Install type">
        <button class="option" role="radio" aria-checked={props.mode === "clean"} onClick={() => props.onMode("clean")}>
          <span class="radio" />
          <span class="main">
            <span class="t">Clean install</span>
            <span class="d">Erases all data. Needed when coming from HyperOS or another ROM.</span>
          </span>
        </button>
        <button
          class="option"
          role="radio"
          aria-checked={props.mode === "dirty"}
          disabled={!modes.includes("dirty")}
          onClick={() => props.onMode("dirty")}
        >
          <span class="radio" />
          <span class="main">
            <span class="t">Update, keep data</span>
            <span class="d">
              {modes.includes("dirty")
                ? "Only over crDroid of this tree (16.0 or 17.0). Apps and data stay."
                : "Not available for this phone yet."}
            </span>
          </span>
        </button>
      </div>

      <div class="notice" style={{ marginTop: "16px" }}>
        <Info class="icon" />
        <div>
          Made for stock <strong>{release?.firmware || device.firmware}</strong>. Other firmware versions are not tested.
        </div>
      </div>

      <div class="actions">
        <button class="btn quiet" onClick={props.onBack}>
          <Back /> Back
        </button>
        <span class="grow" />
        <button class="btn primary" disabled={(!release && !own) || !props.mode} onClick={props.onNext}>
          Continue <Arrow />
        </button>
      </div>
    </section>
  );
}
