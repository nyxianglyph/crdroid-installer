import { describe, expect, it } from "vitest";
import { DEVICES } from "../core/devices";
import { BlockedCommandError, HARD_BLOCKED, type SafetyContext, checkCommand, isHardBlocked } from "../core/safety";

const degas = DEVICES.degas!;
const rothko = DEVICES.rothko!;
const ctx: SafetyContext = { device: degas, slot: "a", allowErase: true };

const blocked = (cmd: string, c = ctx) => expect(() => checkCommand(cmd, c), cmd).toThrow(BlockedCommandError);
const allowed = (cmd: string, c = ctx) => expect(() => checkCommand(cmd, c), cmd).not.toThrow();

describe("command filter", () => {
  it("refuses every lock and unlock form", () => {
    for (const c of [
      "flashing lock",
      "flashing:lock",
      "flashing lock_critical",
      "flashing unlock",
      "oem lock",
      "oem:lock",
      "oem unlock",
      "oem device-info",
      "lock",
    ]) {
      blocked(c);
    }
  });

  it("refuses slot switching and other commands the scripts never send", () => {
    for (const c of [
      "set_active:b",
      "set_active:a",
      "boot",
      "continue",
      "snapshot-update:cancel",
      "update-super:super:wipe",
      "delete-logical-partition:system_a",
      "create-logical-partition:x_a:1",
      "fetch:boot_a",
      "gsi:wipe",
      "upload",
      "signature",
      "powerdown",
      "reboot-recovery",
      "reboot-edl",
      "",
      "getvar:all ; erase:modem",
    ]) {
      blocked(c);
    }
  });

  it("never writes or erases a hard-blocked partition under any name", () => {
    for (const p of HARD_BLOCKED) {
      for (const n of [p, `${p}_a`, `${p}_b`, p.toUpperCase(), `${p}_A`]) {
        blocked(`flash:${n}`);
        blocked(`erase:${n}`);
        blocked(`resize-logical-partition:${n}:4096`);
        expect(isHardBlocked(n)).toBe(true);
      }
    }
  });

  it("blocks the rothko extras on rothko too", () => {
    const rc = { device: rothko, slot: "b" as const, allowErase: true };
    for (const p of ["display_dbi", "pvmfw", "ise"]) {
      blocked(`flash:${p}_b`, rc);
      blocked(`erase:${p}`, rc);
    }
  });

  it("allows exactly the script's partitions on the active slot", () => {
    for (const p of [...degas.bootChain, ...degas.logical]) {
      allowed(`flash:${p}_a`);
      blocked(`flash:${p}_b`);
      blocked(`flash:${p}`);
    }
    blocked("flash:recovery_a");
    blocked("flash:super");
    blocked("flash:userdata");
    for (const p of degas.logical) allowed(`resize-logical-partition:${p}_a:4096`);
    blocked("resize-logical-partition:boot_a:4096");
    blocked("resize-logical-partition:system_a:-1");
  });

  it("refuses flashing before the slot is known", () => {
    blocked("flash:boot_a", { device: degas, slot: null, allowErase: true });
    allowed("getvar:current-slot", { device: degas, slot: null, allowErase: false });
  });

  it("erases only metadata, userdata, frp and only in a clean install", () => {
    allowed("erase:metadata");
    allowed("erase:userdata");
    allowed("erase:frp");
    for (const p of ["super", "boot_a", "misc", "cache", "nvdata", "md_udc"]) blocked(`erase:${p}`);
    const dirty = { ...ctx, allowErase: false };
    blocked("erase:userdata", dirty);
    blocked("erase:metadata", dirty);
  });

  it("allows getvar, download and the three reboots", () => {
    allowed("getvar:product");
    allowed("getvar:is-logical:system_a");
    allowed("getvar:partition-size:boot_a");
    allowed("download:04000000");
    blocked("download:4000000");
    blocked("download:0400000G");
    allowed("reboot");
    allowed("reboot-fastboot");
    allowed("reboot-bootloader");
    blocked("getvar:a b");
  });
});

describe("own builds", () => {
  it("only rothko takes an unchecked zip", () => {
    expect(rothko.ownBuilds).toBe(true);
    expect(degas.ownBuilds).toBe(false);
  });
});
