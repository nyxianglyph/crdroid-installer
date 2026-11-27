// Checks a release zip made by make-release.sh and writes its manifest.
// Every check here must pass before the zip can be published.

import { createHash } from "node:crypto";
import { closeSync, createReadStream, openSync, readSync, statSync } from "node:fs";
import { basename } from "node:path";
import { Readable } from "node:stream";
import { getDevice, imagePartitions } from "../core/devices";
import { type ReleaseManifest, type ZipPart, expectedMagic, validateManifest } from "../core/manifest";
import { findImages } from "../core/release";
import { BLOCK, isSparse } from "../core/sparse";
import { type ByteSource, crc32Update, openEntry, readCentralDirectory } from "../core/zip";

/** 2000 MiB: below the 2 GiB GitHub limit per release asset. */
export const PART_SIZE = 2000 * 1024 * 1024;

export function fileSource(path: string): ByteSource {
  const size = statSync(path).size;
  return {
    size,
    async read(offset, length) {
      const fd = openSync(path, "r");
      try {
        const buf = Buffer.alloc(length);
        let got = 0;
        while (got < length) {
          const n = readSync(fd, buf, got, length - got, offset + got);
          if (n === 0) break;
          got += n;
        }
        return new Uint8Array(buf.buffer, buf.byteOffset, got);
      } finally {
        closeSync(fd);
      }
    },
    stream(offset, length) {
      if (length === 0) return new ReadableStream({ start: (c) => c.close() });
      const s = createReadStream(path, { start: offset, end: offset + length - 1, highWaterMark: 1 << 20 });
      return Readable.toWeb(s) as unknown as ReadableStream<Uint8Array>;
    },
  };
}

const NAME = /^crDroid-(\d+)\.\d+-v([\d.]+)-([a-z0-9]+)-([a-z0-9]+)-(gapps|vanilla)-(\d{4})(\d{2})(\d{2})-fastboot\.zip$/i;

/** Release facts from the make-release.sh file name. */
export function parseFileName(name: string) {
  const m = NAME.exec(name);
  if (!m) return null;
  return {
    android: m[1]!,
    version: m[2]!,
    device: m[3]!.toLowerCase(),
    channel: m[4]!.toLowerCase(),
    variant: m[5]!.toLowerCase(),
    date: `${m[6]}-${m[7]}-${m[8]}`,
  };
}

/** Names of the release assets for a zip of this size. */
export function partLayout(zipName: string, size: number, partSize = PART_SIZE): Array<{ name: string; offset: number; size: number }> {
  if (size <= partSize) return [{ name: zipName, offset: 0, size }];
  const out = [];
  for (let o = 0, i = 1; o < size; o += partSize, i++) {
    out.push({ name: `${zipName}.${String(i).padStart(3, "0")}`, offset: o, size: Math.min(partSize, size - o) });
  }
  return out;
}

function parseSums(text: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const x = /^([0-9a-f]{64})\s+\*?(?:\.\/)?(.+)$/.exec(line.trim());
    if (x) m.set(x[2]!, x[1]!);
  }
  return m;
}

async function hashEntry(stream: ReadableStream<Uint8Array>) {
  const h = createHash("sha256");
  let crc = 0;
  let size = 0;
  let head = new Uint8Array(0);
  const r = stream.getReader();
  for (;;) {
    const { value, done } = await r.read();
    if (done) break;
    h.update(value);
    crc = crc32Update(crc, value);
    if (head.length < 32) {
      const n = new Uint8Array(Math.min(32, head.length + value.length));
      n.set(head);
      n.set(value.subarray(0, n.length - head.length), head.length);
      head = n;
    }
    size += value.length;
  }
  return { sha256: h.digest("hex"), crc, size, head };
}

/** SHA-256 of the whole file and of every part, in one read. */
async function hashParts(path: string, layout: ReturnType<typeof partLayout>) {
  const whole = createHash("sha256");
  const parts: ZipPart[] = [];
  for (const p of layout) {
    const h = createHash("sha256");
    for await (const chunk of createReadStream(path, { start: p.offset, end: p.offset + p.size - 1, highWaterMark: 4 << 20 })) {
      h.update(chunk as Buffer);
      whole.update(chunk as Buffer);
    }
    parts.push({ name: p.name, size: p.size, sha256: h.digest("hex") });
  }
  return { sha256: whole.digest("hex"), parts };
}

export class CheckError extends Error {}

export interface CheckOptions {
  firmware?: string;
  partSize?: number;
  log?: (line: string) => void;
}

/** Runs every check on the zip and returns its manifest. Throws CheckError. */
export async function checkZip(path: string, opts: CheckOptions = {}): Promise<ReleaseManifest> {
  const log = opts.log ?? (() => {});
  const name = basename(path);
  const meta = parseFileName(name);
  if (!meta) throw new CheckError(`${name}: not a make-release.sh file name (crDroid-<android>.0-v<version>-<device>-<channel>-<gapps|vanilla>-<yyyymmdd>-fastboot.zip)`);
  const device = getDevice(meta.device);
  if (!device) throw new CheckError(`${name}: unknown device "${meta.device}"`);

  const src = fileSource(path);
  log(`${name}: ${(src.size / 1e9).toFixed(2)} GB, ${device.name}`);
  const entries = await readCentralDirectory(src);
  const images = findImages(entries, device);

  const sumsEntry = entries.find((e) => /(^|\/)SHA256SUMS$/.test(e.name) && e.name.split("/").length <= 2);
  if (!sumsEntry) throw new CheckError("the zip has no SHA256SUMS (make-release.sh writes one)");
  const sums = parseSums(new TextDecoder().decode(await new Response(await openEntry(src, sumsEntry)).arrayBuffer()));

  const out: ReleaseManifest["images"] = [];
  for (const p of imagePartitions(device)) {
    const e = images.get(p)!;
    const res = await hashEntry(await openEntry(src, e));
    if (res.size !== e.size) throw new CheckError(`${p}.img: ${res.size} bytes read, the zip says ${e.size}`);
    if (res.crc !== e.crc32) throw new CheckError(`${p}.img is damaged (CRC mismatch)`);
    const want = sums.get(`images/${p}.img`);
    if (!want) throw new CheckError(`SHA256SUMS has no line for images/${p}.img`);
    if (want !== res.sha256) throw new CheckError(`${p}.img does not match SHA256SUMS`);
    const magic = expectedMagic(p);
    if (magic && String.fromCharCode(...res.head.subarray(0, magic.length)) !== magic) {
      throw new CheckError(`${p}.img does not look like a ${p} image`);
    }
    if (isSparse(res.head)) throw new CheckError(`${p}.img is a sparse image; releases must contain raw images`);
    if (device.logical.includes(p) && res.size % BLOCK !== 0) throw new CheckError(`${p}.img is not a multiple of 4096 bytes`);
    out.push({ partition: p, size: res.size, sha256: res.sha256, crc32: res.crc.toString(16).padStart(8, "0") });
    log(`  ${p.padEnd(14)} ${(res.size / 1e6).toFixed(1).padStart(8)} MB  ${res.sha256.slice(0, 16)}`);
  }

  const layout = partLayout(name, src.size, opts.partSize);
  log(`  hashing the zip${layout.length > 1 ? ` and its ${layout.length} parts` : ""}`);
  const { sha256, parts } = await hashParts(path, layout);

  const manifest: ReleaseManifest = {
    schema: 1,
    id: `${device.codename}-${meta.android}.0-v${meta.version}-${meta.channel}-${meta.variant}-${meta.date.replace(/-/g, "")}`,
    device: device.codename,
    rom: "crDroid",
    android: meta.android,
    version: meta.version,
    channel: meta.channel,
    variant: meta.variant,
    date: meta.date,
    firmware: opts.firmware || device.firmware,
    modes: [...device.modes],
    changelog: "",
    zip: { name, size: src.size, sha256, parts },
    images: out,
  };
  validateManifest(manifest);
  log("  all checks passed");
  return manifest;
}
