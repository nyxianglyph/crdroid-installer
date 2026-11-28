// ADB messages as they cross the remote support relay. The page passes the
// phone's ADB traffic through unchanged; it only reads the message headers to
// find stream opens, logs their service names and refuses the services that
// would take the phone out of Android (bootloader, fastboot, recovery,
// sideload) or change its partitions (remount, verity).
//
// One message: a 24-byte little-endian header (command, arg0, arg1,
// data_length, data_crc32, magic = command ^ 0xffffffff), then data_length
// bytes. Over USB the header and the data are separate bulk transfers; over
// TCP (what the technician's adb speaks) they follow each other in one stream.

export const A_SYNC = 0x434e5953;
export const A_CNXN = 0x4e584e43;
export const A_AUTH = 0x48545541;
export const A_OPEN = 0x4e45504f;
export const A_OKAY = 0x59414b4f;
export const A_CLSE = 0x45534c43;
export const A_WRTE = 0x45545257;
export const A_STLS = 0x534c5453;

export const HEADER = 24;
/** Larger than any adb version sends (1 MiB today). */
export const MAX_DATA = 16 * 1024 * 1024;

const KNOWN = new Set([A_SYNC, A_CNXN, A_AUTH, A_OPEN, A_OKAY, A_CLSE, A_WRTE, A_STLS]);

export interface AdbMessage {
  command: number;
  arg0: number;
  arg1: number;
  /** The 24 header bytes exactly as received. */
  header: Uint8Array;
  data: Uint8Array;
}

export class AdbProtocolError extends Error {}

export function readHeader(h: Uint8Array) {
  if (h.length < HEADER) throw new AdbProtocolError("short ADB header");
  const v = new DataView(h.buffer, h.byteOffset, HEADER);
  const command = v.getUint32(0, true);
  const length = v.getUint32(12, true);
  const magic = v.getUint32(20, true);
  if (((command ^ 0xffffffff) >>> 0) !== magic || !KNOWN.has(command)) throw new AdbProtocolError("not an ADB message");
  if (length > MAX_DATA) throw new AdbProtocolError(`ADB message of ${length} bytes`);
  return { command, arg0: v.getUint32(4, true), arg1: v.getUint32(8, true), length };
}

export function encodeMessage(command: number, arg0: number, arg1: number, data = new Uint8Array(0)): Uint8Array {
  const out = new Uint8Array(HEADER + data.length);
  const v = new DataView(out.buffer);
  let sum = 0;
  for (const b of data) sum = (sum + b) >>> 0;
  v.setUint32(0, command, true);
  v.setUint32(4, arg0, true);
  v.setUint32(8, arg1, true);
  v.setUint32(12, data.length, true);
  v.setUint32(16, sum, true);
  v.setUint32(20, (command ^ 0xffffffff) >>> 0, true);
  out.set(data, HEADER);
  return out;
}

/** Cuts a byte stream (TCP, WebSocket chunks) into whole ADB messages. */
export class AdbStreamParser {
  private buf = new Uint8Array(0);

  push(chunk: Uint8Array): AdbMessage[] {
    const joined = new Uint8Array(this.buf.length + chunk.length);
    joined.set(this.buf);
    joined.set(chunk, this.buf.length);
    const out: AdbMessage[] = [];
    let at = 0;
    while (joined.length - at >= HEADER) {
      const h = readHeader(joined.subarray(at, at + HEADER));
      if (joined.length - at < HEADER + h.length) break;
      out.push({
        command: h.command,
        arg0: h.arg0,
        arg1: h.arg1,
        header: joined.slice(at, at + HEADER),
        data: joined.slice(at + HEADER, at + HEADER + h.length),
      });
      at += HEADER + h.length;
    }
    this.buf = joined.slice(at);
    return out;
  }

  reset() {
    this.buf = new Uint8Array(0);
  }
}

const utf8 = new TextDecoder("utf-8", { fatal: false });

/** Service name of an OPEN message ("shell:ls", "sync:", "reboot:bootloader"). */
export function serviceName(m: AdbMessage): string {
  let end = m.data.indexOf(0);
  if (end < 0) end = m.data.length;
  return utf8.decode(m.data.subarray(0, end));
}

const OFF_ANDROID = /\b(bootloader|fastboot|recovery|sideload|edl|download|dnx)\b/;

/**
 * Why a service is refused on the remote side, or null when it may open.
 * A plain "reboot:" stays allowed: the page finds the phone again after it.
 */
export function blockedService(service: string): string | null {
  const s = service.trim().toLowerCase();
  const name = s.split(":")[0]!;
  if (name === "reboot") return s === "reboot:" || s === "reboot" ? null : "restarting into another mode";
  if (["remount", "disable-verity", "enable-verity", "verity", "sideload", "sideload-host", "fastboot"].includes(name)) {
    return "changes partitions";
  }
  if (name === "shell" || name.startsWith("shell,") || name === "exec") {
    const cmd = s.slice(s.indexOf(":") + 1);
    if (/\breboot\b/.test(cmd) && OFF_ANDROID.test(cmd)) return "restarting into another mode";
    if (/sys\.powerctl/.test(cmd) && OFF_ANDROID.test(cmd)) return "restarting into another mode";
    if (/\/dev\/block\//.test(cmd) && /(\bof=|>|\bflash|\bwrite)/.test(cmd)) return "writes a partition";
  }
  return null;
}

export const commandName = (c: number) =>
  String.fromCharCode(c & 0xff, (c >>> 8) & 0xff, (c >>> 16) & 0xff, (c >>> 24) & 0xff);

/** Ids of the support session, as the technician program prints them: XXXX-XXXX. */
export const ID_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export function normalizeId(raw: string): string | null {
  const s = raw.toUpperCase().replace(/[\s-]/g, "");
  return /^[A-HJ-NP-Z2-9]{8}$/.test(s) ? s : null;
}
export const formatId = (id: string) => `${id.slice(0, 4)}-${id.slice(4)}`;
