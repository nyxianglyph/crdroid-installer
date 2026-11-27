import { describe, expect, it } from "vitest";
import { DEVICES, type DeviceProfile, type InstallMode } from "../core/devices";
import { FastbootClient } from "../core/fastboot";
import { type Connector, InstallError, Installer, type InstallState, safetyFor } from "../core/installer";
import { MockPhone } from "../core/mock-device";
import { ReleasePackage, ownBuildManifest } from "../core/release";
import { makeRelease, memSource, sha256, testPartitions, type TestRelease } from "./helpers";

const degas = DEVICES.degas!;
const rothko = DEVICES.rothko!;

/** What flash-degas.sh sends, getvars and data aside (slot a). */
function scriptSequence(d: DeviceProfile, mode: InstallMode, slot = "a"): string[] {
  const s: string[] = [];
  if (mode === "clean") s.push("erase:metadata", "erase:userdata", "erase:frp");
  for (const p of d.bootChain) s.push(`flash:${p}_${slot}`);
  s.push("reboot-fastboot");
  for (const p of d.logical) s.push(`resize-logical-partition:${p}_${slot}`, `flash:${p}_${slot}`);
  s.push("reboot");
  return s;
}

/** Commands without getvar/download, repeated flash of one partition (sparse splits) collapsed. */
function essential(cmds: string[]): string[] {
  const out: string[] = [];
  for (const c of cmds) {
    if (c.startsWith("getvar:") || c.startsWith("download:")) continue;
    const norm = c.startsWith("resize-logical-partition:") ? c.slice(0, c.lastIndexOf(":")) : c;
    if (out[out.length - 1] === norm && norm.startsWith("flash:")) continue;
    out.push(norm);
  }
  return out;
}

interface Rig {
  phone: MockPhone;
  installer: Installer;
  rel: TestRelease;
  states: InstallState[];
  log: string[];
  run: () => Promise<void>;
}

async function rig(opts: {
  device?: DeviceProfile;
  mode?: InstallMode;
  slot?: "a" | "b";
  resume?: InstallState | null;
  phone?: MockPhone;
  rel?: TestRelease;
  maxDownload?: { bootloader: number; fastbootd: number };
}): Promise<Rig> {
  const device = opts.device ?? degas;
  const mode = opts.mode ?? "clean";
  const rel = opts.rel ?? makeRelease(device);
  const phone =
    opts.phone ??
    new MockPhone({
      product: device.product,
      slot: opts.slot ?? "a",
      storeData: true,
      rebootDelayMs: 5,
      partitions: testPartitions(),
      // small limits so system/vendor go out as several sparse splits
      maxDownload: opts.maxDownload ?? { bootloader: 0x80000, fastbootd: 0x100000 },
    });
  const pkg = await ReleasePackage.open(memSource(rel.zip), rel.manifest, device);
  const log: string[] = [];
  const states: InstallState[] = [];
  let installer: Installer | undefined;
  let client: FastbootClient | null = null;
  const make = () => {
    const t = phone.connect();
    if (!t) return null;
    client = new FastbootClient(t, () => safetyFor(device, mode, installer?.state.slot ?? null), (l) => log.push(l));
    client.writeChunk = 64 * 1024;
    return client;
  };
  const connector: Connector = {
    current: () => client,
    reconnect: async () => {
      client = null;
      for (let i = 0; i < 400; i++) {
        const c = make();
        if (c) return c;
        await new Promise((r) => setTimeout(r, 5));
      }
      throw new Error("phone never came back");
    },
  };
  make();
  installer = new Installer({
    device,
    mode,
    manifest: rel.manifest,
    image: (p) => pkg.image(p),
    connector,
    log: (l) => log.push(l),
    onEvent: (e) => {
      if (e.type === "state") states.push(e.state);
    },
    resume: opts.resume,
    fastbootdTimeoutMs: 2000,
  });
  const inst = installer;
  return { phone, installer: inst, rel, states, log, run: () => inst.run() };
}

function expectWritten(phone: MockPhone, rel: TestRelease, d: DeviceProfile, slot: string) {
  expect(phone.shortPackets, "short packets in the middle of a download").toBe(0);
  for (const p of [...d.bootChain, ...d.logical]) {
    const part = phone.partitions.get(`${p}_${slot}`)!;
    expect(part.data, p).not.toBeNull();
    expect(sha256(part.data!.subarray(0, rel.images[p]!.length)), p).toBe(sha256(rel.images[p]!));
    expect(part.size, p).toBe(d.logical.includes(p) ? rel.images[p]!.length : part.size);
  }
  // the other slot is never touched
  for (const p of [...d.bootChain, ...d.logical]) {
    expect(phone.partitions.get(`${p}_${slot === "a" ? "b" : "a"}`)!.writes, `${p} other slot`).toBe(0);
  }
}

describe("installer", () => {
  it("degas clean install sends what flash-degas.sh sends", async () => {
    const r = await rig({});
    await r.run();
    expect(essential(r.phone.commands)).toEqual(scriptSequence(degas, "clean"));
    expectWritten(r.phone, r.rel, degas, "a");
    // vendor needed several sparse splits
    expect(r.phone.commands.filter((c) => c === "flash:vendor_a").length).toBeGreaterThanOrEqual(2);
  });

  it("degas dirty install skips the erase", async () => {
    const r = await rig({ mode: "dirty", slot: "b" });
    await r.run();
    expect(essential(r.phone.commands)).toEqual(scriptSequence(degas, "dirty", "b"));
    expect(r.phone.commands.some((c) => c.startsWith("erase:"))).toBe(false);
    expectWritten(r.phone, r.rel, degas, "b");
  });

  it("rothko clean install matches flash-rothko.sh", async () => {
    const r = await rig({ device: rothko });
    await r.run();
    expect(essential(r.phone.commands)).toEqual(scriptSequence(rothko, "clean"));
  });

  it("rothko has no dirty install", async () => {
    await expect(rig({ device: rothko, mode: "dirty" })).rejects.toThrow(/not offered/);
  });

  it("refuses another device", async () => {
    const phone = new MockPhone({ product: "rothko", partitions: testPartitions(), storeData: true });
    const r = await rig({ phone });
    await expect(r.run()).rejects.toThrow(/not a Xiaomi 14T/);
    expect(essential(phone.commands)).toEqual([]);
  });

  it("refuses a locked bootloader before writing anything", async () => {
    const phone = new MockPhone({ unlocked: false, partitions: testPartitions(), storeData: true });
    const r = await rig({ phone });
    await expect(r.run()).rejects.toThrow(/locked/);
    expect(essential(phone.commands)).toEqual([]);
  });

  it("refuses to start from fastbootd only after going back to the bootloader", async () => {
    const phone = new MockPhone({ partitions: testPartitions(), storeData: true, rebootDelayMs: 5, maxDownload: { bootloader: 0x80000, fastbootd: 0x100000 } });
    phone.mode = "fastbootd";
    const r = await rig({ phone });
    await r.run();
    expect(essential(phone.commands)).toEqual(["reboot-bootloader", ...scriptSequence(degas, "clean")]);
  });

  it("resumes after the cable drops in the middle of vendor", async () => {
    const r = await rig({});
    let dropped = false;
    const origHandle = r.phone.handle.bind(r.phone);
    r.phone.handle = (cmd, t) => {
      if (!dropped && cmd === "resize-logical-partition:vendor_a:" + r.rel.images.vendor!.length) {
        dropped = true;
        r.phone.dropAfterBytes = 300_000;
        // the user plugs it back in a moment later
        setTimeout(() => r.phone.replug(), 20);
      }
      return origHandle(cmd, t);
    };
    await r.run();
    expectWritten(r.phone, r.rel, degas, "a");
    const seq = essential(r.phone.commands);
    // vendor is resized and written again from the start, nothing before it is repeated
    expect(seq.filter((c) => c === "resize-logical-partition:vendor_a").length).toBe(2);
    expect(seq.filter((c) => c === "flash:boot_a").length).toBe(1);
    expect(seq.filter((c) => c === "erase:userdata").length).toBe(1);
  });

  it("resumes after the cable drops during the boot chain", async () => {
    const r = await rig({});
    let armed = true;
    const orig = r.phone.handle.bind(r.phone);
    r.phone.handle = (cmd, t) => {
      if (armed && cmd === "getvar:partition-size:vendor_boot_a") {
        armed = false;
        r.phone.dropAfterBytes = 100_000;
      }
      return orig(cmd, t);
    };
    await r.run();
    expectWritten(r.phone, r.rel, degas, "a");
    expect(essential(r.phone.commands).filter((c) => c === "flash:vendor_boot_a").length).toBe(1);
    expect(essential(r.phone.commands).filter((c) => c === "flash:boot_a").length).toBe(1);
  });

  it("goes to fastbootd again if the phone fell back to the bootloader mid-system", async () => {
    const first = await rig({});
    // stop after system_ext by failing product's resize once
    first.phone.failNext = "resize-logical-partition:product_a";
    await expect(first.run()).rejects.toThrow(InstallError);
    const saved = first.states[first.states.length - 1]!;
    expect(saved.done).toContain("flash:system_ext");
    // the phone gets restarted into the bootloader by hand
    first.phone.mode = "bootloader";
    first.phone.unplug();
    first.phone.commands = [];
    const second = await rig({ phone: first.phone, rel: first.rel, resume: saved });
    await second.run();
    const seq = essential(first.phone.commands);
    expect(seq[0]).toBe("reboot-fastboot");
    expect(seq).not.toContain("flash:boot_a");
    expect(seq).not.toContain("flash:system_a");
    expect(seq).toContain("flash:product_a");
    expectWritten(first.phone, first.rel, degas, "a");
  });

  it("stops if the active slot changed between runs", async () => {
    const first = await rig({});
    first.phone.failNext = "flash:dtbo_a";
    await expect(first.run()).rejects.toThrow(InstallError);
    const saved = first.states[first.states.length - 1]!;
    first.phone.slot = "b";
    first.phone.unplug();
    const second = await rig({ phone: first.phone, rel: first.rel, resume: saved });
    await expect(second.run()).rejects.toThrow(/slot changed/);
  });

  it("stops when a boot chain partition is smaller than the image", async () => {
    const parts = testPartitions();
    parts.boot = { size: 0x20000 };
    const phone = new MockPhone({ partitions: parts, storeData: true, maxDownload: { bootloader: 0x80000, fastbootd: 0x100000 } });
    const r = await rig({ phone });
    await expect(r.run()).rejects.toThrow(/Stopping instead of guessing/);
    expect(phone.partitions.get("boot_a")!.writes).toBe(0);
  });

  it("writes vbmeta without a footer as it is into its larger partition", async () => {
    const r = await rig({});
    await r.run();
    const part = r.phone.partitions.get("vbmeta_a")!;
    expect(part.size).toBeGreaterThan(r.rel.images.vbmeta!.length);
    expect(r.log.some((l) => l.includes("vbmeta: partition is") && l.includes("written as it is"))).toBe(true);
    expect(sha256(part.data!.subarray(r.rel.images.vbmeta!.length))).toBe(sha256(new Uint8Array(part.size - r.rel.images.vbmeta!.length)));
  });

  it("moves the AVB footer to the end of a larger partition, like fastboot", async () => {
    const parts = testPartitions();
    parts.boot = { size: 0x60000 };
    const phone = new MockPhone({ partitions: parts, storeData: true, rebootDelayMs: 5, maxDownload: { bootloader: 0x80000, fastbootd: 0x100000 } });
    const r = await rig({ phone });
    await r.run();
    const img = r.rel.images.boot!;
    const data = phone.partitions.get("boot_a")!.data!;
    expect(sha256(data.subarray(0, img.length))).toBe(sha256(img));
    expect(sha256(data.subarray(0x60000 - 64))).toBe(sha256(img.subarray(img.length - 64)));
    expect(String.fromCharCode(...data.subarray(0x60000 - 64, 0x60000 - 60))).toBe("AVBf");
  });

  it("stops when an image differs from the manifest", async () => {
    const rel = makeRelease(degas);
    rel.manifest.images.find((i) => i.partition === "dtbo")!.sha256 = "0".repeat(64);
    const r = await rig({ rel });
    await expect(r.run()).rejects.toThrow(/changed while it was being written/);
    expect(r.phone.commands).not.toContain("reboot-fastboot");
  });

  it("verify() rejects a zip that is not the published build", async () => {
    const rel = makeRelease(degas);
    const other = makeRelease(degas, 99);
    const pkg = await ReleasePackage.open(memSource(other.zip), rel.manifest, degas);
    await expect(pkg.verify(() => {})).rejects.toThrow(/does not match/);
    const ok = await ReleasePackage.open(memSource(rel.zip), rel.manifest, degas);
    await ok.verify(() => {});
  });

  it("installs an own rothko zip without hashes, still only the plan", async () => {
    const rel = makeRelease(rothko);
    const own = await ownBuildManifest(memSource(rel.zip), "mine.zip", rothko, "own-test");
    const r = await rig({ device: rothko, rel: { ...rel, manifest: own } });
    await r.run();
    expect(essential(r.phone.commands)).toEqual(scriptSequence(rothko, "clean"));
    expectWritten(r.phone, rel, rothko, "a");
  });

  it("never skips the write check for degas", async () => {
    const rel = makeRelease(degas);
    const unchecked = { ...rel.manifest, unverified: true, images: rel.manifest.images.map((i) => ({ ...i, sha256: "" })) };
    const r = await rig({ rel: { ...rel, manifest: unchecked } });
    await expect(r.run()).rejects.toThrow(/changed while it was being written/);
  });
});
