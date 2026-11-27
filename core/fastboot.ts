// fastboot protocol client over an abstract transport (WebUSB in the
// browser, a simulated phone in tests). Every command passes the safety
// filter before a single byte goes out.

import { checkCommand, type SafetyContext } from "./safety";

export interface Transport {
  /** Bulk OUT. */
  send(data: Uint8Array): Promise<void>;
  /** Bulk IN, one packet (fastboot responses are at most 256 bytes). */
  receive(): Promise<Uint8Array>;
  close(): Promise<void>;
  readonly label: string;
}

export class FastbootError extends Error {
  constructor(
    readonly command: string,
    readonly response: string,
  ) {
    super(`${command}: ${response || "FAIL"}`);
    this.name = "FastbootError";
  }
}

/** USB went away or stopped answering. */
export class TransportError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = "TransportError";
  }
}

export type LogFn = (line: string) => void;

const enc = new TextEncoder();
const dec = new TextDecoder();

/**
 * Bytes per bulk OUT write while downloading: the size AOSP fastboot uses on
 * Linux (MAX_USBFS_BULK_WRITE_SIZE in usb_linux.cpp). 1 MiB writes stalled
 * the degas bootloader on the first download.
 */
export const DEFAULT_WRITE_CHUNK = 256 * 1024;
/** A single bulk write that takes longer than this means the link is stuck. */
const WRITE_TIMEOUT_MS = 20_000;

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  if (!Number.isFinite(ms)) return p;
  let t: ReturnType<typeof setTimeout>;
  return Promise.race([
    p.finally(() => clearTimeout(t)),
    new Promise<T>((_, reject) => {
      t = setTimeout(() => reject(new TransportError(`no answer from the phone after ${Math.round(ms / 1000)} s (${what})`)), ms);
    }),
  ]);
}

export interface CommandResult {
  value: string;
  info: string[];
  /** Size the device asked for after download:. */
  dataSize?: number;
}

export class FastbootClient {
  writeChunk = DEFAULT_WRITE_CHUNK;

  constructor(
    readonly transport: Transport,
    private readonly safety: () => SafetyContext,
    private readonly log: LogFn = () => {},
  ) {}

  private async raw(command: string, timeoutMs: number): Promise<CommandResult> {
    checkCommand(command, this.safety());
    const started = Date.now();
    try {
      await this.transport.send(enc.encode(command));
    } catch (e) {
      throw new TransportError(`sending "${command}" failed`, e);
    }
    const info: string[] = [];
    for (;;) {
      let pkt: Uint8Array;
      try {
        pkt = await withTimeout(this.transport.receive(), timeoutMs, command);
      } catch (e) {
        if (e instanceof TransportError) throw e;
        throw new TransportError(`reading the answer to "${command}" failed`, e);
      }
      const text = dec.decode(pkt);
      const kind = text.slice(0, 4);
      const rest = text.slice(4);
      if (kind === "INFO" || kind === "TEXT") {
        info.push(rest);
        this.log(`  (bootloader) ${rest}`);
        continue;
      }
      const ms = Date.now() - started;
      if (kind === "OKAY") {
        this.log(`> ${command} -> OKAY${rest ? ` ${rest}` : ""} [${ms} ms]`);
        return { value: rest, info };
      }
      if (kind === "DATA") {
        const size = parseInt(rest, 16);
        this.log(`> ${command} -> DATA ${rest}`);
        return { value: rest, info, dataSize: size };
      }
      if (kind === "FAIL") {
        this.log(`> ${command} -> FAIL ${rest} [${ms} ms]`);
        throw new FastbootError(command, rest || info.join(" "));
      }
      throw new TransportError(`unexpected answer to "${command}": ${JSON.stringify(text.slice(0, 64))}`);
    }
  }

  /** Value of a variable, or null if the phone answers FAIL. */
  async getVar(name: string): Promise<string | null> {
    try {
      const r = await this.raw(`getvar:${name}`, 15_000);
      return r.value.trim();
    } catch (e) {
      if (e instanceof FastbootError) return null;
      throw e;
    }
  }

  async maxDownloadSize(): Promise<number> {
    const v = await this.getVar("max-download-size");
    if (!v) throw new FastbootError("getvar:max-download-size", "not reported");
    // AOSP fastboot always reads this variable as hex, with or without 0x.
    const hex = v.toLowerCase().replace(/^0x/, "");
    const n = /^[0-9a-f]{1,12}$/.test(hex) ? parseInt(hex, 16) : NaN;
    if (!Number.isFinite(n) || n < 64 * 1024) throw new FastbootError("getvar:max-download-size", `bad value ${v}`);
    return n;
  }

  /** download: + data, from a buffer or a stream of known length. */
  async download(
    size: number,
    data: Uint8Array | ReadableStream<Uint8Array>,
    onProgress?: (sent: number) => void,
  ): Promise<void> {
    const hex = size.toString(16).padStart(8, "0");
    const r = await this.raw(`download:${hex}`, 15_000);
    if (r.dataSize !== size) throw new TransportError(`phone accepted ${r.dataSize} bytes instead of ${size}`);
    let sent = 0;
    const send = async (part: Uint8Array) => {
      try {
        await withTimeout(this.transport.send(part), WRITE_TIMEOUT_MS, `sending data, ${sent} of ${size} bytes done`);
      } catch (e) {
        if (e instanceof TransportError) throw e;
        throw new TransportError("USB transfer failed while sending data", e);
      }
      sent += part.length;
      onProgress?.(sent);
    };
    // Every write but the last must be a whole number of USB packets. A
    // shorter write ends in a short packet, which tells the device the
    // transfer is over; the MediaTek bootloader stalls on that. So data is
    // only ever sent in full writeChunk blocks (a multiple of 512 and 1024),
    // like AOSP fastboot does.
    if (this.writeChunk % 1024 !== 0) throw new Error("write size must be a multiple of 1024");
    if (data instanceof Uint8Array) {
      if (data.length !== size) throw new Error("download size mismatch");
      for (let o = 0; o < data.length; o += this.writeChunk) await send(data.subarray(o, Math.min(data.length, o + this.writeChunk)));
    } else {
      const stage = new Uint8Array(this.writeChunk);
      let fill = 0;
      let seen = 0;
      const reader = data.getReader();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          seen += value.length;
          if (seen > size) throw new Error("stream is longer than the download size");
          let off = 0;
          while (off < value.length) {
            if (fill === 0 && value.length - off >= this.writeChunk) {
              await send(value.subarray(off, off + this.writeChunk));
              off += this.writeChunk;
              continue;
            }
            const n = Math.min(this.writeChunk - fill, value.length - off);
            stage.set(value.subarray(off, off + n), fill);
            fill += n;
            off += n;
            if (fill === this.writeChunk) {
              await send(stage);
              fill = 0;
            }
          }
        }
      } finally {
        reader.releaseLock();
      }
      if (fill > 0) await send(stage.subarray(0, fill));
      if (sent !== size) throw new Error(`stream ended after ${sent} of ${size} bytes`);
    }
    // the final OKAY after the data phase
    await this.finishData(size);
  }

  private async finishData(size: number): Promise<void> {
    for (;;) {
      let pkt: Uint8Array;
      try {
        pkt = await withTimeout(this.transport.receive(), 60_000, "download");
      } catch (e) {
        if (e instanceof TransportError) throw e;
        throw new TransportError("no answer after sending data", e);
      }
      const text = dec.decode(pkt);
      const kind = text.slice(0, 4);
      if (kind === "INFO" || kind === "TEXT") {
        this.log(`  (bootloader) ${text.slice(4)}`);
        continue;
      }
      if (kind === "OKAY") {
        this.log(`  sent ${size} bytes`);
        return;
      }
      if (kind === "FAIL") throw new FastbootError("download", text.slice(4));
      throw new TransportError(`unexpected answer after data: ${JSON.stringify(text.slice(0, 64))}`);
    }
  }

  /** Writing a large split can take a while on UFS; no fixed limit. */
  async flash(partition: string): Promise<void> {
    await this.raw(`flash:${partition}`, 10 * 60_000);
  }

  async erase(partition: string): Promise<void> {
    await this.raw(`erase:${partition}`, 10 * 60_000);
  }

  async resizeLogical(partition: string, size: number): Promise<void> {
    await this.raw(`resize-logical-partition:${partition}:${size}`, 120_000);
  }

  /** The phone drops off the bus right after OKAY; a missing answer is normal. */
  async reboot(target: "system" | "fastboot" | "bootloader"): Promise<void> {
    const cmd = target === "system" ? "reboot" : `reboot-${target}`;
    try {
      await this.raw(cmd, 10_000);
    } catch (e) {
      if (e instanceof TransportError) {
        this.log(`  phone left the bus during ${cmd} (expected)`);
        return;
      }
      throw e;
    }
  }
}
