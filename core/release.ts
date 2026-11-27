// A release zip opened for flashing: finds the images, checks them against
// the manifest, and hands out image streams.

import { createSHA256 } from "hash-wasm";
import type { DeviceProfile } from "./devices";
import { imagePartitions } from "./devices";
import { type ManifestImage, type ReleaseManifest, imageOf } from "./manifest";
import { type ByteSource, type ZipEntry, openEntry, readCentralDirectory } from "./zip";

export class ReleaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReleaseError";
  }
}

const IMAGE_PATH = /(?:^|\/)images\/([a-z0-9_]+)\.img$/;

/** Maps partition -> zip entry for every image the device needs. */
export function findImages(entries: ZipEntry[], device: DeviceProfile): Map<string, ZipEntry> {
  const wanted = new Set(imagePartitions(device));
  const found = new Map<string, ZipEntry>();
  for (const e of entries) {
    const m = IMAGE_PATH.exec(e.name);
    if (!m || !wanted.has(m[1]!)) continue;
    // only <release>/images/<p>.img or images/<p>.img, nothing nested deeper
    const depth = e.name.split("/").length;
    if (depth > 3) continue;
    if (found.has(m[1]!)) throw new ReleaseError(`the zip contains ${m[1]}.img twice`);
    found.set(m[1]!, e);
  }
  const missing = [...wanted].filter((p) => !found.has(p));
  if (missing.length) throw new ReleaseError(`the zip has no ${missing.map((p) => `${p}.img`).join(", ")}`);
  return found;
}

/** Cheap check from the zip directory only: sizes and CRCs match the manifest. */
export function directoryMatches(images: Map<string, ZipEntry>, m: ReleaseManifest): boolean {
  return m.images.every((img) => {
    const e = images.get(img.partition);
    return !!e && e.size === img.size && e.crc32.toString(16).padStart(8, "0") === img.crc32;
  });
}

/** Passes bytes through unchanged while feeding them to a SHA-256. */
export async function hashingStream(
  input: ReadableStream<Uint8Array>,
  onBytes?: (n: number) => void,
): Promise<{ stream: ReadableStream<Uint8Array>; digest: () => string }> {
  const h = await createSHA256();
  h.init();
  let finished: string | null = null;
  const t = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctl) {
      h.update(chunk);
      onBytes?.(chunk.length);
      ctl.enqueue(chunk);
    },
    flush() {
      finished = h.digest("hex");
    },
  });
  return {
    stream: input.pipeThrough(t),
    digest: () => {
      if (finished === null) throw new Error("stream not finished");
      return finished;
    },
  };
}

export async function sha256OfStream(
  input: ReadableStream<Uint8Array>,
  onBytes?: (n: number) => void,
  signal?: AbortSignal,
): Promise<string> {
  const h = await createSHA256();
  h.init();
  const reader = input.getReader();
  try {
    for (;;) {
      if (signal?.aborted) throw new DOMException("cancelled", "AbortError");
      const { value, done } = await reader.read();
      if (done) break;
      h.update(value);
      onBytes?.(value.length);
    }
  } finally {
    reader.releaseLock();
  }
  return h.digest("hex");
}

export interface ImageSource {
  size: number;
  sha256: string;
  open(): Promise<ReadableStream<Uint8Array>>;
}

export class ReleasePackage {
  private constructor(
    readonly src: ByteSource,
    readonly manifest: ReleaseManifest,
    private readonly images: Map<string, ZipEntry>,
  ) {}

  static async open(src: ByteSource, manifest: ReleaseManifest, device: DeviceProfile): Promise<ReleasePackage> {
    const entries = await readCentralDirectory(src);
    const images = findImages(entries, device);
    for (const img of manifest.images) {
      const e = images.get(img.partition)!;
      if (e.size !== img.size) {
        throw new ReleaseError(`${img.partition}.img is ${e.size} bytes, the release says ${img.size}; this is not the same build`);
      }
    }
    return new ReleasePackage(src, manifest, images);
  }

  image(partition: string): ImageSource {
    const entry = this.images.get(partition);
    const meta: ManifestImage = imageOf(this.manifest, partition);
    if (!entry) throw new ReleaseError(`no ${partition}.img`);
    return { size: meta.size, sha256: meta.sha256, open: () => openEntry(this.src, entry) };
  }

  /**
   * Hashes every image and compares with the manifest. Nothing may be written
   * to the phone before this resolves.
   */
  async verify(onProgress: (done: number, total: number, partition: string) => void, signal?: AbortSignal): Promise<void> {
    if (this.manifest.unverified) return; // the user's own build: nothing to compare with
    const total = this.manifest.images.reduce((a, i) => a + i.size, 0);
    let done = 0;
    for (const img of this.manifest.images) {
      const s = await this.image(img.partition).open();
      const got = await sha256OfStream(
        s,
        (n) => {
          done += n;
          onProgress(done, total, img.partition);
        },
        signal,
      );
      if (got !== img.sha256) {
        throw new ReleaseError(`${img.partition}.img does not match the published release (damaged or different file)`);
      }
    }
  }
}

const OWN_NAME = /^crDroid-(\d+)\.\d+-v([\d.]+)-([a-z0-9]+)-([a-z0-9]+)-(gapps|vanilla)-(\d{4})(\d{2})(\d{2})-fastboot\.zip$/i;

/**
 * Manifest for a zip the user built themselves: sizes and CRCs from the zip
 * directory, no hashes. The file name fills in what it can.
 */
export async function ownBuildManifest(
  src: ByteSource,
  fileName: string,
  device: DeviceProfile,
  id: string,
): Promise<ReleaseManifest> {
  if (!device.ownBuilds) throw new ReleaseError(`Only published builds can be installed on the ${device.name}.`);
  const images = findImages(await readCentralDirectory(src), device);
  const n = OWN_NAME.exec(fileName.replace(/ \(\d+\)(?=\.zip$)/, ""));
  return {
    schema: 1,
    id,
    device: device.codename,
    rom: "crDroid",
    android: n?.[1] ?? "",
    version: n?.[2] ?? "",
    channel: n?.[4]?.toLowerCase() ?? "",
    variant: n?.[5]?.toLowerCase() ?? "",
    date: n ? `${n[6]}-${n[7]}-${n[8]}` : "",
    firmware: device.firmware,
    modes: [...device.modes],
    changelog: "",
    zip: { name: fileName, size: src.size, sha256: "", parts: [{ name: fileName, size: src.size, sha256: "" }] },
    images: imagePartitions(device).map((p) => {
      const e = images.get(p)!;
      return { partition: p, size: e.size, sha256: "", crc32: e.crc32.toString(16).padStart(8, "0") };
    }),
    unverified: true,
  };
}
