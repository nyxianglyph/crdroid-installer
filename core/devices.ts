// Device profiles. The partition plan lives here, in code, and nowhere else:
// a release manifest only says where each image is and what its hash is.
// Nothing coming from the server or the database can add a partition.

export type InstallMode = "clean" | "dirty";

export interface DeviceProfile {
  /** Value of `fastboot getvar product`. */
  product: string;
  name: string;
  codename: string;
  /** Written from the bootloader (lk), in this order. */
  bootChain: readonly string[];
  /** Written from fastbootd, in this order. Every one must report is-logical:yes. */
  logical: readonly string[];
  /** Erased from the bootloader before anything is written, clean installs only. */
  cleanErase: readonly string[];
  modes: readonly InstallMode[];
  /** Stock firmware the build is made for, shown to the user. */
  firmware: string;
  /** Extra partitions that must never be touched on this device. */
  extraBlocked: readonly string[];
  /** Shown as a "test build" device. */
  testing: boolean;
  /**
   * Accepts a zip the user built: its images are written without a hash check
   * (only their names and sizes are read). The partition plan and the block
   * lists above still apply.
   */
  ownBuilds: boolean;
}

const BOOT_CHAIN = [
  "boot",
  "init_boot",
  "vendor_boot",
  "dtbo",
  "vbmeta",
  "vbmeta_system",
  "vbmeta_vendor",
] as const;

const LOGICAL = [
  "system",
  "system_ext",
  "product",
  "vendor",
  "odm",
  "vendor_dlkm",
  "system_dlkm",
  "odm_dlkm",
] as const;

const CLEAN_ERASE = ["metadata", "userdata", "frp"] as const;

const degas: DeviceProfile = Object.freeze({
  product: "degas",
  name: "Xiaomi 14T",
  codename: "degas",
  bootChain: BOOT_CHAIN,
  logical: LOGICAL,
  cleanErase: CLEAN_ERASE,
  modes: ["clean", "dirty"] as InstallMode[],
  firmware: "HyperOS Global OS3.0.305.0.WNEMIXM",
  extraBlocked: [],
  testing: false,
  ownBuilds: false,
});

const rothko: DeviceProfile = Object.freeze({
  product: "rothko",
  name: "Xiaomi 14T Pro",
  codename: "rothko",
  bootChain: BOOT_CHAIN,
  logical: LOGICAL,
  cleanErase: CLEAN_ERASE,
  modes: ["clean"] as InstallMode[],
  firmware: "HyperOS Global OS3.0.304.0.WNNMIXM",
  extraBlocked: ["display_dbi", "pvmfw", "ise"],
  testing: false,
  ownBuilds: true,
});

export const DEVICES: Readonly<Record<string, DeviceProfile>> = Object.freeze({ degas, rothko });

export function getDevice(codename: string): DeviceProfile | undefined {
  return Object.prototype.hasOwnProperty.call(DEVICES, codename) ? DEVICES[codename] : undefined;
}

/** All image partitions a release for this device must contain, exactly. */
export function imagePartitions(device: DeviceProfile): string[] {
  return [...device.bootChain, ...device.logical];
}
