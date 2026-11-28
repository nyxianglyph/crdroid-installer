import { describe, expect, it } from "vitest";
import {
  A_CLSE,
  A_CNXN,
  A_OPEN,
  A_WRTE,
  AdbProtocolError,
  AdbStreamParser,
  blockedService,
  encodeMessage,
  normalizeId,
  readHeader,
  serviceName,
} from "../core/adb-relay";

const enc = new TextEncoder();
const open = (s: string) => encodeMessage(A_OPEN, 7, 0, enc.encode(`${s}\0`));

describe("ADB stream parser", () => {
  it("cuts messages out of arbitrary chunks", () => {
    const stream = new Uint8Array([
      ...encodeMessage(A_CNXN, 0x01000001, 1 << 20, enc.encode("host::\0")),
      ...open("shell:ls"),
      ...encodeMessage(A_WRTE, 7, 3, new Uint8Array(70000).fill(1)),
    ]);
    const p = new AdbStreamParser();
    const got = [];
    for (let i = 0; i < stream.length; i += 333) got.push(...p.push(stream.subarray(i, i + 333)));
    expect(got.map((m) => m.command)).toEqual([A_CNXN, A_OPEN, A_WRTE]);
    expect(serviceName(got[1]!)).toBe("shell:ls");
    expect(got[2]!.data.length).toBe(70000);
    expect([...got[1]!.header]).toEqual([...open("shell:ls").subarray(0, 24)]);
  });

  it("refuses bytes that are not ADB", () => {
    expect(() => new AdbStreamParser().push(new Uint8Array(24).fill(0x41))).toThrow(AdbProtocolError);
    const h = encodeMessage(A_CLSE, 0, 1);
    h[20] = h[20]! ^ 1;
    expect(() => readHeader(h)).toThrow(AdbProtocolError);
  });
});

describe("remote services", () => {
  it("refuses leaving Android and partition changes", () => {
    for (const s of [
      "reboot:bootloader",
      "reboot:fastboot",
      "reboot:recovery",
      "reboot:sideload",
      "reboot:edl",
      "remount:",
      "disable-verity:",
      "enable-verity:",
      "sideload-host:123:456",
      "shell:reboot bootloader",
      "shell,v2,raw:reboot fastboot",
      "exec:reboot -p recovery",
      "shell:setprop sys.powerctl reboot,bootloader",
      "shell:su -c dd if=/sdcard/x.img of=/dev/block/by-name/boot",
    ]) {
      expect(blockedService(s), s).not.toBeNull();
    }
  });

  it("lets the normal work through", () => {
    for (const s of ["shell:", "shell,v2,TERM=xterm,pty:", "shell:getprop ro.product.device", "sync:", "reboot:", "logcat:", "exec:cat /proc/cpuinfo", "shell:ls /dev/block/by-name", "tcp:8080", "jdwp:123"]) {
      expect(blockedService(s), s).toBeNull();
    }
  });

  it("reads technician ids loosely", () => {
    expect(normalizeId("abcd-2345")).toBe("ABCD2345");
    expect(normalizeId(" ABCD 2345 ")).toBe("ABCD2345");
    expect(normalizeId("ABCD-0123")).toBeNull(); // 0 and 1 are not in the alphabet
    expect(normalizeId("ABC")).toBeNull();
  });
});
