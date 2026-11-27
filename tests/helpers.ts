import { deflateRawSync } from "node:zlib";
import { createHash } from "node:crypto";
import { DEVICES, imagePartitions, type DeviceProfile } from "../core/devices";
import type { ReleaseManifest } from "../core/manifest";
import { crc32Update, type ByteSource } from "../core/zip";

export function memSource(buf: Uint8Array, chunk = 1 << 16): ByteSource {
  return {
    size: buf.length,
    async read(o, l) {
      return buf.slice(o, o + l);
    },
    stream(o, l) {
      let p = o;
      const end = o + l;
      return new ReadableStream<Uint8Array>({
        pull(ctl) {
          if (p >= end) return ctl.close();
          const n = Math.min(chunk, end - p);
          ctl.enqueue(buf.slice(p, p + n));
          p += n;
        },
      });
    },
  };
}

/** Deterministic pseudo-random bytes. */
export function prng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return s >>> 0;
  };
}

const MAGIC: Record<string, string> = {
  boot: "ANDROID!",
  init_boot: "ANDROID!",
  vendor_boot: "VNDRBOOT",
  vbmeta: "AVB0",
  vbmeta_system: "AVB0",
  vbmeta_vendor: "AVB0",
  dtbo: "\xd7\xb7\xab\x1e",
};

/** An image with random blocks, zero runs and fill runs. */
export function makeImage(partition: string, size: number, seed: number): Uint8Array {
  const out = new Uint8Array(size);
  const r = prng(seed);
  const view = new DataView(out.buffer);
  for (let off = 0; off < size; off += 4096) {
    const kind = r() % 4;
    const end = Math.min(size, off + 4096);
    if (kind === 0) continue; // zeros
    if (kind === 1) {
      const v = r();
      for (let i = off; i + 4 <= end; i += 4) view.setUint32(i, v, true);
      continue;
    }
    for (let i = off; i < end; i++) out[i] = r() & 0xff;
  }
  const m = MAGIC[partition];
  if (m) for (let i = 0; i < m.length; i++) out[i] = m.charCodeAt(i);
  // boot, init_boot, vendor_boot and dtbo carry an AVB footer like the real ones
  if (m && !partition.startsWith("vbmeta")) {
    out.fill(0, size - 64);
    out.set([0x41, 0x56, 0x42, 0x66], size - 64); // "AVBf"
    out[size - 1] = seed & 0xff;
  }
  return out;
}

export function sha256(b: Uint8Array): string {
  return createHash("sha256").update(b).digest("hex");
}

interface ZipInput {
  name: string;
  data: Uint8Array;
  store?: boolean;
}

/** Builds a zip like `zip -r -1` does (deflate, data descriptor not used). */
export function buildZip(files: ZipInput[]): Uint8Array {
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const enc = new TextEncoder();
  for (const f of files) {
    const name = enc.encode(f.name);
    const comp = f.store ? f.data : new Uint8Array(deflateRawSync(f.data, { level: 1 }));
    const crc = crc32Update(0, f.data);
    const lh = new Uint8Array(30 + name.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, f.store ? 0 : 8, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, comp.length, true);
    lv.setUint32(22, f.data.length, true);
    lv.setUint16(26, name.length, true);
    lh.set(name, 30);
    const ch = new Uint8Array(46 + name.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, f.store ? 0 : 8, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, comp.length, true);
    cv.setUint32(24, f.data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    ch.set(name, 46);
    parts.push(lh, comp);
    central.push(ch);
    offset += lh.length + comp.length;
  }
  const cdSize = central.reduce((a, c) => a + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  const all = [...parts, ...central, eocd];
  const out = new Uint8Array(all.reduce((a, b) => a + b.length, 0));
  let p = 0;
  for (const b of all) {
    out.set(b, p);
    p += b.length;
  }
  return out;
}

/** Small sizes so tests run fast; boot chain sizes must match the mock partitions. */
export const TEST_SIZES: Record<string, number> = {
  boot: 0x40000,
  init_boot: 0x20000,
  vendor_boot: 0x40000,
  dtbo: 0x20000,
  vbmeta: 0x10000,
  vbmeta_system: 0x10000,
  vbmeta_vendor: 0x10000,
  system: 0x180000,
  system_ext: 0x80000,
  product: 0xc0000,
  vendor: 0x300000,
  odm: 0x60000,
  vendor_dlkm: 0x20000,
  system_dlkm: 0x10000,
  odm_dlkm: 0x5000,
};

export function testPartitions() {
  const d = DEVICES.degas!;
  const out: Record<string, { size: number; logical?: boolean }> = {};
  // vbmeta partitions are larger than their images, as on the phone
  for (const p of d.bootChain) out[p] = { size: p.startsWith("vbmeta") ? 0x40000 : TEST_SIZES[p]! };
  for (const p of d.logical) out[p] = { size: 0, logical: true };
  return out;
}

export interface TestRelease {
  zip: Uint8Array;
  images: Record<string, Uint8Array>;
  manifest: ReleaseManifest;
}

export function makeRelease(device: DeviceProfile = DEVICES.degas!, seed = 7, prefix?: string): TestRelease {
  const dir = prefix ?? `crDroid-17.0-v13.1-${device.codename}-stable-gapps-20261127-fastboot`;
  const images: Record<string, Uint8Array> = {};
  const files: ZipInput[] = [];
  let i = 0;
  for (const p of imagePartitions(device)) {
    images[p] = makeImage(p, TEST_SIZES[p]!, seed + i++);
    files.push({ name: `${dir}/images/${p}.img`, data: images[p]! });
  }
  const sums = imagePartitions(device)
    .map((p) => `${sha256(images[p]!)}  images/${p}.img`)
    .join("\n");
  files.unshift({ name: `${dir}/SHA256SUMS`, data: new TextEncoder().encode(sums + "\n") });
  files.unshift({ name: `${dir}/flash-${device.codename}.sh`, data: new TextEncoder().encode("#!/bin/sh\n") });
  const zip = buildZip(files);
  const manifest: ReleaseManifest = {
    schema: 1,
    id: `${device.codename}-test`,
    device: device.codename,
    rom: "crDroid",
    android: "17",
    version: "13.1",
    channel: "stable",
    variant: "gapps",
    date: "2026-11-27",
    firmware: device.firmware,
    modes: [...device.modes],
    changelog: "",
    zip: { name: `${dir}.zip`, size: zip.length, sha256: sha256(zip), parts: [{ name: `${dir}.zip`, size: zip.length, sha256: sha256(zip) }] },
    images: imagePartitions(device).map((p) => ({
      partition: p,
      size: images[p]!.length,
      sha256: sha256(images[p]!),
      crc32: crc32Update(0, images[p]!).toString(16).padStart(8, "0"),
    })),
  };
  return { zip, images, manifest };
}
