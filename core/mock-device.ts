// A simulated phone that speaks fastboot like the degas lk and AOSP
// fastbootd do. Used by the tests and by the dev-only "simulated phone" in
// the UI. It records every command so a run can be compared with what
// flash-<device>.sh sends.

import type { Transport } from "./fastboot";
import { isSparse, unsparse } from "./sparse";

export type MockMode = "bootloader" | "fastbootd" | "system" | "off";

export interface MockPartition {
  size: number;
  logical: boolean;
  /** Content; only kept when the phone stores data. */
  data: Uint8Array | null;
  writes: number;
}

export interface MockOptions {
  product?: string;
  unlocked?: boolean;
  slot?: "a" | "b";
  maxDownload?: { bootloader: number; fastbootd: number };
  /** Keep written data (tests). Off for the UI simulator. */
  storeData?: boolean;
  rebootDelayMs?: number;
  partitions?: Record<string, { size: number; logical?: boolean }>;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

export class MockPhone {
  mode: MockMode = "bootloader";
  product: string;
  unlocked: boolean;
  slot: "a" | "b";
  maxDownload: { bootloader: number; fastbootd: number };
  storeData: boolean;
  rebootDelayMs: number;
  partitions = new Map<string, MockPartition>();
  /** Every command received, in order. */
  commands: string[] = [];
  /** Short packets seen in the middle of a data phase (the real lk stalls on them). */
  shortPackets = 0;
  /** Fault injection: drop the cable after this many more data bytes. */
  dropAfterBytes: number | null = null;
  /** Fault injection: answer FAIL to the first command starting with this. */
  failNext: string | null = null;
  /** Fault injection: when the next reboot-fastboot lands, come back in this mode instead. */
  rebootFastbootLandsIn: MockMode | null = null;
  private transport: MockTransport | null = null;
  private listeners = new Set<() => void>();

  constructor(o: MockOptions = {}) {
    this.product = o.product ?? "degas";
    this.unlocked = o.unlocked ?? true;
    this.slot = o.slot ?? "a";
    this.maxDownload = o.maxDownload ?? { bootloader: 0x8000000, fastbootd: 0x10000000 };
    this.storeData = o.storeData ?? false;
    this.rebootDelayMs = o.rebootDelayMs ?? 50;
    const parts = o.partitions ?? defaultPartitions();
    for (const [name, p] of Object.entries(parts)) {
      for (const s of ["a", "b"]) {
        this.partitions.set(`${name}_${s}`, { size: p.size, logical: !!p.logical, data: null, writes: 0 });
      }
    }
    for (const p of ["metadata", "userdata", "frp"]) {
      this.partitions.set(p, { size: 1 << 20, logical: false, data: null, writes: 0 });
    }
  }

  /** Called whenever the phone appears on the bus. */
  onAttach(f: () => void): () => void {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  }

  /** Open a connection, like WebUSB open + claimInterface. */
  connect(): MockTransport | null {
    if (this.mode !== "bootloader" && this.mode !== "fastbootd") return null;
    if (this.transport && !this.transport.dead) return this.transport;
    this.transport = new MockTransport(this);
    return this.transport;
  }

  /** Pull the cable. */
  unplug() {
    this.transport?.kill();
    this.transport = null;
  }

  replug() {
    this.listeners.forEach((f) => f());
  }

  /** Set by a reboot command; applied right after its OKAY went out. */
  pendingReboot: MockMode | null = null;

  applyPendingReboot() {
    const to = this.pendingReboot;
    if (to === null) return;
    this.pendingReboot = null;
    this.rebootTo(to);
  }

  private rebootTo(mode: MockMode) {
    this.unplug();
    this.mode = "off";
    setTimeout(() => {
      this.mode = mode;
      if (mode === "bootloader" || mode === "fastbootd") this.listeners.forEach((f) => f());
    }, this.rebootDelayMs);
  }

  // --- protocol ---------------------------------------------------------

  getvar(name: string): string | null {
    const fb = this.mode === "fastbootd";
    const part = (n: string) => this.partitions.get(n);
    if (name === "product") return this.product;
    if (name === "unlocked") return this.unlocked ? "yes" : "no";
    if (name === "is-userspace") return fb ? "yes" : "no";
    if (name === "current-slot") return this.slot;
    if (name === "serialno") return "MOCK0001";
    if (name === "secure") return "yes";
    if (name === "max-download-size") return `0x${(fb ? this.maxDownload.fastbootd : this.maxDownload.bootloader).toString(16)}`;
    if (name.startsWith("partition-size:")) {
      const p = part(name.slice(15));
      return p ? `0x${p.size.toString(16)}` : null;
    }
    if (name.startsWith("is-logical:")) {
      const p = part(name.slice(11));
      if (!p) return null;
      // lk does not know about logical partitions at all
      if (!fb) return p.logical ? null : "no";
      return p.logical ? "yes" : "no";
    }
    if (name.startsWith("has-slot:")) return this.partitions.has(`${name.slice(9)}_a`) ? "yes" : "no";
    return null;
  }

  /** Returns responses for one command. `download` sets the data phase. */
  handle(cmd: string, t: MockTransport): string[] {
    this.commands.push(cmd);
    if (this.failNext && cmd.startsWith(this.failNext)) {
      this.failNext = null;
      return ["FAILinjected failure"];
    }
    const fb = this.mode === "fastbootd";
    if (cmd.startsWith("getvar:")) {
      const v = this.getvar(cmd.slice(7));
      return v === null ? ["FAILGetVar Variable Not found"] : [`OKAY${v}`];
    }
    if (cmd.startsWith("download:")) {
      const size = parseInt(cmd.slice(9), 16);
      const max = fb ? this.maxDownload.fastbootd : this.maxDownload.bootloader;
      if (!(size > 0) || size > max) return ["FAILdata too large"];
      t.expectData(size);
      return [`DATA${size.toString(16).padStart(8, "0")}`];
    }
    if (cmd.startsWith("flash:")) {
      const name = cmd.slice(6);
      const p = this.partitions.get(name);
      if (!p) return ["FAILpartition does not exist"];
      if (p.logical && !fb) return ["FAILlogical partitions can only be flashed from fastbootd"];
      const buf = t.takeDownload();
      if (!buf) return ["FAILno image downloaded"];
      if (isSparse(buf)) {
        const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        const total = view.getUint32(16, true) * view.getUint32(12, true);
        if (total > p.size) return ["FAILsparse image is larger than the partition"];
        if (this.storeData) {
          if (!p.data || p.data.length !== p.size) p.data = new Uint8Array(p.size);
          const full = new Uint8Array(total);
          if (p.data) full.set(p.data.subarray(0, total));
          unsparse(buf, full);
          p.data.set(full);
        }
      } else {
        if (buf.length > p.size) return ["FAILimage is larger than the partition"];
        if (this.storeData) {
          p.data = new Uint8Array(p.size);
          p.data.set(buf);
        }
      }
      p.writes++;
      return ["INFOwriting", "OKAY"];
    }
    if (cmd.startsWith("erase:")) {
      const p = this.partitions.get(cmd.slice(6));
      if (!p) return ["FAILpartition does not exist"];
      p.data = null;
      p.writes++;
      return ["OKAY"];
    }
    if (cmd.startsWith("resize-logical-partition:")) {
      if (!fb) return ["FAILunknown command"];
      const rest = cmd.slice(25);
      const i = rest.lastIndexOf(":");
      const p = this.partitions.get(rest.slice(0, i));
      if (!p || !p.logical) return ["FAILnot a logical partition"];
      p.size = parseInt(rest.slice(i + 1), 10);
      p.data = null;
      return ["OKAY"];
    }
    if (cmd === "reboot") {
      this.pendingReboot = "system";
      return ["OKAY"];
    }
    if (cmd === "reboot-fastboot") {
      this.pendingReboot = this.rebootFastbootLandsIn ?? "fastbootd";
      this.rebootFastbootLandsIn = null;
      return ["OKAY"];
    }
    if (cmd === "reboot-bootloader") {
      this.pendingReboot = "bootloader";
      return ["OKAY"];
    }
    return ["FAILunknown command"];
  }
}

export class MockTransport implements Transport {
  readonly label = "Simulated phone";
  dead = false;
  private queue: Uint8Array[] = [];
  private waiters: Array<{ resolve: (b: Uint8Array) => void; reject: (e: Error) => void }> = [];
  private dataLeft = 0;
  private data: Uint8Array | null = null;
  private dataPos = 0;
  private download: Uint8Array | null = null;

  constructor(private readonly phone: MockPhone) {}

  kill() {
    this.dead = true;
    for (const w of this.waiters.splice(0)) w.reject(new Error("device disconnected"));
  }

  expectData(size: number) {
    this.dataLeft = size;
    this.data = new Uint8Array(size);
    this.dataPos = 0;
  }

  takeDownload(): Uint8Array | null {
    const d = this.download;
    this.download = null;
    return d;
  }

  private push(s: string) {
    const b = enc.encode(s);
    const w = this.waiters.shift();
    if (w) w.resolve(b);
    else this.queue.push(b);
  }

  async send(data: Uint8Array): Promise<void> {
    if (this.dead) throw new Error("device disconnected");
    await Promise.resolve();
    if (this.dataLeft > 0) {
      if (this.phone.dropAfterBytes !== null) {
        this.phone.dropAfterBytes -= data.length;
        if (this.phone.dropAfterBytes <= 0) {
          this.phone.dropAfterBytes = null;
          this.phone.unplug();
          throw new Error("device disconnected");
        }
      }
      if (data.length > this.dataLeft) throw new Error("too much data");
      // like the MediaTek bootloader: a short packet before the end stalls the transfer
      if (data.length % 512 !== 0 && data.length !== this.dataLeft) {
        this.phone.shortPackets++;
        return new Promise<void>(() => {});
      }
      this.data!.set(data, this.dataPos);
      this.dataPos += data.length;
      this.dataLeft -= data.length;
      if (this.dataLeft === 0) {
        this.download = this.data;
        this.data = null;
        this.push("OKAY");
      }
      return;
    }
    for (const r of this.phone.handle(dec.decode(data), this)) this.push(r);
    this.phone.applyPendingReboot();
  }

  receive(): Promise<Uint8Array> {
    // answers already on the wire are still delivered after the phone left
    const b = this.queue.shift();
    if (b) return Promise.resolve(b);
    if (this.dead) return Promise.reject(new Error("device disconnected"));
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  async close(): Promise<void> {
    this.kill();
  }
}

/** Partition sizes as the degas bootloader reports them (getvar partition-size, 2026-11-27). */
export function defaultPartitions(): Record<string, { size: number; logical?: boolean }> {
  return {
    boot: { size: 0x4000000 },
    init_boot: { size: 0x800000 },
    vendor_boot: { size: 0x4000000 },
    dtbo: { size: 0x800000 },
    vbmeta: { size: 0x800000 },
    vbmeta_system: { size: 0x800000 },
    vbmeta_vendor: { size: 0x800000 },
    system: { size: 0, logical: true },
    system_ext: { size: 0, logical: true },
    product: { size: 0, logical: true },
    vendor: { size: 0, logical: true },
    odm: { size: 0, logical: true },
    vendor_dlkm: { size: 0, logical: true },
    system_dlkm: { size: 0, logical: true },
    odm_dlkm: { size: 0, logical: true },
  };
}
