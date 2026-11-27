// Dev-only, read-only phone check: connects over WebUSB and sends getvar
// commands only (the safety filter has no slot and no erase, so nothing that
// writes can pass). Not part of the production build (vite.config inputs).
import { render } from "preact";
import { useState } from "preact/hooks";
import "../ui/base.css";
import "../flasher/flasher.css";
import { DEVICES } from "../../../core/devices";
import { FastbootClient } from "../../../core/fastboot";
import { UsbTransport } from "../flasher/usb";

const VARS = [
  "product", "unlocked", "is-userspace", "current-slot", "max-download-size", "secure",
  "version-bootloader", "has-slot:boot", "is-logical:boot_a", "is-logical:system_a",
  "partition-size:boot_a", "partition-size:init_boot_a", "partition-size:vendor_boot_a", "partition-size:dtbo_a",
  "partition-size:vbmeta_a", "partition-size:vbmeta_system_a", "partition-size:vbmeta_vendor_a",
  "partition-size:boot_b", "snapshot-update-status",
];
const MUST_BLOCK = ["flashing lock", "oem:lock", "set_active:b", "erase:userdata", "flash:boot_a", "flash:nvdata_a"];

function Probe() {
  const [out, setOut] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const add = (l: string) => setOut((o) => [...o, l]);
  async function run() {
    setBusy(true);
    setOut([]);
    try {
      const dev = await navigator.usb.requestDevice({ filters: [{ classCode: 0xff, subclassCode: 0x42, protocolCode: 0x03 }] });
      add(`usb ${dev.vendorId.toString(16).padStart(4, "0")}:${dev.productId.toString(16).padStart(4, "0")} "${dev.manufacturerName ?? ""}" "${dev.productName ?? ""}" usb${dev.usbVersionMajor}.${dev.usbVersionMinor}`);
      const t = await UsbTransport.open(dev);
      const fb = new FastbootClient(t, () => ({ device: DEVICES.degas!, slot: null, allowErase: false }));
      const t0 = performance.now();
      for (const v of VARS) add(`${v}: ${(await fb.getVar(v)) ?? "(FAIL)"}`);
      add(`${VARS.length} getvar in ${Math.round(performance.now() - t0)} ms`);
      for (const c of MUST_BLOCK) {
        try {
          await (fb as unknown as { raw(c: string, ms: number): Promise<unknown> }).raw(c, 5000);
          add(`!! ${c} was SENT`);
        } catch (e) {
          add(`blocked before USB: ${c} (${(e as Error).name})`);
        }
      }
      await t.close();
      add("done, connection closed");
    } catch (e) {
      add(`error: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }
  // Sends zeros with download: only. No flash: command, so nothing reaches
  // storage; the bootloader just holds the bytes in its RAM buffer.
  async function transfer() {
    setBusy(true);
    setOut([]);
    try {
      const dev = await navigator.usb.requestDevice({ filters: [{ classCode: 0xff, subclassCode: 0x42, protocolCode: 0x03 }] });
      const t = await UsbTransport.open(dev);
      const fb = new FastbootClient(t, () => ({ device: DEVICES.degas!, slot: null, allowErase: false }));
      add(`mode: ${(await fb.getVar("is-userspace")) === "yes" ? "fastbootd" : "bootloader"}, max-download-size ${await fb.getVar("max-download-size")}`);
      const size = 32 * 1024 * 1024;
      // data arrives in odd-sized pieces, as it does from the zip while installing
      const unevenStream = () => {
        let left = size;
        return new ReadableStream<Uint8Array>({
          pull(ctl) {
            if (left <= 0) return ctl.close();
            const n = Math.min(left, 7777 + Math.floor(Math.random() * 60000));
            ctl.enqueue(new Uint8Array(n));
            left -= n;
          },
        });
      };
      for (const chunk of [256 * 1024, 16 * 1024]) {
        fb.writeChunk = chunk;
        const t0 = performance.now();
        try {
          await fb.download(size, unevenStream());
          const s = (performance.now() - t0) / 1000;
          add(`${chunk / 1024} KiB writes from an uneven stream: OK, ${(size / 1e6 / s).toFixed(1)} MB/s`);
        } catch (e) {
          add(`${chunk / 1024} KiB writes: FAILED ${(e as Error).message}`);
          add("unplug and replug the phone before trying again");
          break;
        }
      }
      await t.close();
      add("done, no flash command was sent");
    } catch (e) {
      add(`error: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div class="shell" style={{ paddingTop: "32px" }}>
      <h1 style={{ fontSize: "22px", marginBottom: "8px" }}>Phone check (read-only)</h1>
      <p style={{ color: "var(--text-2)", marginBottom: "20px" }}>Phone in FASTBOOT, then Connect and choose it. Only getvar is sent.</p>
      <div style={{ display: "flex", gap: "10px" }}>
        <button class="btn primary" id="connect" disabled={busy} onClick={run}>Connect</button>
        <button class="btn" id="transfer" disabled={busy} onClick={transfer}>Transfer test (no flash)</button>
      </div>
      <pre id="result" class="card log" style={{ marginTop: "20px", maxHeight: "none" }}>{out.join("\n")}</pre>
    </div>
  );
}
render(<Probe />, document.getElementById("app")!);
