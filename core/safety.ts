// Command filter for the fastboot client. Every command goes through
// checkCommand() right before it is written to USB; anything that is not on
// the allow list throws and never reaches the phone.

import { type DeviceProfile, imagePartitions } from "./devices";

/** Never written or erased, on any device, under any name. */
export const HARD_BLOCKED: readonly string[] = Object.freeze([
  "nvram",
  "nvdata",
  "nvcfg",
  "persist",
  "protect1",
  "protect2",
  "proinfo",
  "seccfg",
  "opcust",
  "opconfig",
  "countrycode",
  "preloader",
  "lk",
  "tee",
  "modem",
  // rothko only, but blocking them everywhere costs nothing
  "display_dbi",
  "pvmfw",
  "ise",
]);

export class BlockedCommandError extends Error {
  constructor(
    readonly command: string,
    reason: string,
  ) {
    super(`Blocked fastboot command "${command}": ${reason}`);
    this.name = "BlockedCommandError";
  }
}

/** Strips a slot suffix and normalises case: "Modem_A" -> "modem". */
export function basePartition(name: string): string {
  return name.toLowerCase().replace(/_(a|b)$/, "");
}

export function isHardBlocked(name: string, device?: DeviceProfile): boolean {
  const base = basePartition(name);
  const lower = name.toLowerCase();
  const list = device ? [...HARD_BLOCKED, ...device.extraBlocked] : HARD_BLOCKED;
  // Match the bare name, the slotted name, and anything that merely
  // contains a blocked name with a separator (e.g. "nvdata_bak", "lk_a").
  return list.some(
    (b) => base === b || lower === b || lower.startsWith(`${b}_`) || lower.startsWith(`${b}-`),
  );
}

export interface SafetyContext {
  device: DeviceProfile;
  /** Active slot read from the phone, "a" or "b". Null until it is known. */
  slot: "a" | "b" | null;
  /** Whether erase of user data is allowed (clean install). */
  allowErase: boolean;
}

const VAR_NAME = /^[A-Za-z0-9_.:-]{1,64}$/;
const HEX8 = /^[0-9a-f]{8}$/;
const DECIMAL = /^[1-9][0-9]{0,12}$/;

/**
 * Returns normally if the command may be sent, throws BlockedCommandError
 * otherwise. The allow list mirrors exactly what flash-<device>.sh sends.
 */
export function checkCommand(command: string, ctx: SafetyContext): void {
  if (command.length === 0 || command.length > 256) {
    throw new BlockedCommandError(command, "empty or too long");
  }
  if (!/^[\x21-\x7e]+$/.test(command)) {
    throw new BlockedCommandError(command, "non-printable characters or spaces");
  }

  if (command.startsWith("getvar:")) {
    const name = command.slice("getvar:".length);
    if (!VAR_NAME.test(name)) throw new BlockedCommandError(command, "bad variable name");
    return;
  }

  if (command.startsWith("download:")) {
    if (!HEX8.test(command.slice("download:".length))) {
      throw new BlockedCommandError(command, "download size must be 8 lowercase hex digits");
    }
    return;
  }

  if (command === "reboot" || command === "reboot-fastboot" || command === "reboot-bootloader") {
    return;
  }

  const slotted = (p: string) => (ctx.slot ? `${p}_${ctx.slot}` : null);

  if (command.startsWith("flash:")) {
    const target = command.slice("flash:".length);
    if (isHardBlocked(target, ctx.device)) {
      throw new BlockedCommandError(command, "partition is on the hard block list");
    }
    if (!ctx.slot) throw new BlockedCommandError(command, "active slot is not known yet");
    const allowed = imagePartitions(ctx.device).map(slotted);
    if (!allowed.includes(target)) {
      throw new BlockedCommandError(command, `only ${allowed.join(", ")} may be flashed`);
    }
    return;
  }

  if (command.startsWith("erase:")) {
    const target = command.slice("erase:".length);
    if (isHardBlocked(target, ctx.device)) {
      throw new BlockedCommandError(command, "partition is on the hard block list");
    }
    if (!ctx.allowErase) throw new BlockedCommandError(command, "erase is only part of a clean install");
    if (!ctx.device.cleanErase.includes(target)) {
      throw new BlockedCommandError(command, `only ${ctx.device.cleanErase.join(", ")} may be erased`);
    }
    return;
  }

  if (command.startsWith("resize-logical-partition:")) {
    const rest = command.slice("resize-logical-partition:".length);
    const sep = rest.lastIndexOf(":");
    const target = sep > 0 ? rest.slice(0, sep) : "";
    const size = sep > 0 ? rest.slice(sep + 1) : "";
    if (isHardBlocked(target, ctx.device)) {
      throw new BlockedCommandError(command, "partition is on the hard block list");
    }
    if (!ctx.slot) throw new BlockedCommandError(command, "active slot is not known yet");
    const allowed = ctx.device.logical.map(slotted);
    if (!allowed.includes(target)) {
      throw new BlockedCommandError(command, "only the system partitions may be resized");
    }
    if (!DECIMAL.test(size)) throw new BlockedCommandError(command, "bad size");
    return;
  }

  // Everything else: flashing lock/unlock, oem *, set_active, boot, continue,
  // snapshot-update, update-super, create/delete-logical-partition, fetch,
  // gsi, upload, signature, stage, powerdown ... is refused.
  throw new BlockedCommandError(command, "not on the allow list");
}
