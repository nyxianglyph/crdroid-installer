// Release manifest: what a published release says about one build. It is
// written by tools/publish.ts into the GitHub release notes and carries sizes
// and hashes only. The partition plan is in devices.ts.

import { getDevice, imagePartitions, type DeviceProfile, type InstallMode } from "./devices";
import { BLOCK } from "./sparse";

export interface ManifestImage {
  partition: string;
  size: number;
  sha256: string;
  crc32: string;
}

/** One release asset. A zip above the GitHub limit is uploaded in parts. */
export interface ZipPart {
  name: string;
  size: number;
  sha256: string;
}

/** GitHub refuses release assets of 2 GiB and more. */
export const MAX_PART_SIZE = 2 ** 31 - 1;

export interface ReleaseManifest {
  schema: 1;
  id: string;
  device: string;
  rom: string;
  android: string;
  version: string;
  channel: string;
  variant: string;
  date: string;
  firmware: string;
  modes: InstallMode[];
  changelog: string;
  zip: { name: string; size: number; sha256: string; parts: ZipPart[] };
  images: ManifestImage[];
  /**
   * A zip the user picked, not a published release: no hashes (sha256 is ""),
   * nothing is checked. Only for devices with ownBuilds.
   */
  unverified?: boolean;
}

export class ManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ManifestError";
  }
}

const HEX64 = /^[0-9a-f]{64}$/;
const HEX8 = /^[0-9a-f]{8}$/;

/** Checks a manifest against the device profile; returns the profile. */
export function validateManifest(m: ReleaseManifest): DeviceProfile {
  if (!m || m.schema !== 1) throw new ManifestError("unknown manifest version");
  const device = getDevice(m.device);
  if (!device) throw new ManifestError(`unknown device "${m.device}"`);
  const own = m.unverified === true;
  if (own && !device.ownBuilds) throw new ManifestError(`${device.name} builds must be published releases`);
  const hash = (h: string) => HEX64.test(h) || (own && h === "");
  const want = imagePartitions(device);
  const got = m.images.map((i) => i.partition);
  if (got.length !== want.length || want.some((p) => !got.includes(p)) || new Set(got).size !== got.length) {
    throw new ManifestError(`release must contain exactly: ${want.join(", ")}`);
  }
  for (const img of m.images) {
    if (!Number.isSafeInteger(img.size) || img.size <= 0) throw new ManifestError(`bad size for ${img.partition}`);
    if (!hash(img.sha256)) throw new ManifestError(`bad sha256 for ${img.partition}`);
    if (!HEX8.test(img.crc32)) throw new ManifestError(`bad crc32 for ${img.partition}`);
    if (device.logical.includes(img.partition) && img.size % BLOCK !== 0) {
      throw new ManifestError(`${img.partition} is not a multiple of 4096 bytes`);
    }
  }
  if (!Array.isArray(m.modes) || m.modes.length === 0) throw new ManifestError("no install modes");
  if (!m.zip || !hash(m.zip.sha256) || !Number.isSafeInteger(m.zip.size)) throw new ManifestError("bad zip entry");
  const parts = m.zip.parts;
  if (!Array.isArray(parts) || parts.length === 0) throw new ManifestError("no zip parts");
  let sum = 0;
  for (const p of parts) {
    if (!p.name || !hash(p.sha256) || !Number.isSafeInteger(p.size) || p.size <= 0 || p.size > MAX_PART_SIZE) {
      throw new ManifestError(`bad zip part ${p.name}`);
    }
    sum += p.size;
  }
  if (sum !== m.zip.size) throw new ManifestError("zip parts do not add up to the zip size");
  if (new Set(parts.map((p) => p.name)).size !== parts.length) throw new ManifestError("two zip parts with one name");
  return device;
}

/** Modes the user may pick: what the release offers AND what the device allows. */
export function allowedModes(m: ReleaseManifest): InstallMode[] {
  const device = getDevice(m.device);
  if (!device) return [];
  return device.modes.filter((x) => m.modes.includes(x));
}

export function imageOf(m: ReleaseManifest, partition: string): ManifestImage {
  const img = m.images.find((i) => i.partition === partition);
  if (!img) throw new ManifestError(`no ${partition} image in the release`);
  return img;
}

export function totalImageBytes(m: ReleaseManifest): number {
  return m.images.reduce((a, i) => a + i.size, 0);
}

/** Expected magic at the start of each kind of image. */
export function expectedMagic(partition: string): string | null {
  switch (partition) {
    case "boot":
    case "init_boot":
      return "ANDROID!";
    case "vendor_boot":
      return "VNDRBOOT";
    case "vbmeta":
    case "vbmeta_system":
    case "vbmeta_vendor":
      return "AVB0";
    case "dtbo":
      return "\xd7\xb7\xab\x1e";
    default:
      return null;
  }
}
