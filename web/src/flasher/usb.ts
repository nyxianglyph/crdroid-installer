// WebUSB transport for fastboot, and the connector the installer uses to
// find the phone again after it restarts or the cable drops.

import { FastbootClient, type Transport } from "../../../core/fastboot";
import type { Connector, Where } from "../../../core/installer";
import type { SafetyContext } from "../../../core/safety";

const FASTBOOT = { classCode: 0xff, subclassCode: 0x42, protocolCode: 0x03 };

export const webUsbSupported = () => typeof navigator !== "undefined" && "usb" in navigator;

function fastbootInterface(dev: USBDevice) {
  for (const cfg of dev.configurations) {
    for (const itf of cfg.interfaces) {
      for (const alt of itf.alternates) {
        if (
          alt.interfaceClass === FASTBOOT.classCode &&
          alt.interfaceSubclass === FASTBOOT.subclassCode &&
          alt.interfaceProtocol === FASTBOOT.protocolCode
        ) {
          return { cfg, itf, alt };
        }
      }
    }
  }
  return null;
}

export class UsbTransport implements Transport {
  dead = false;
  readonly label: string;
  private constructor(
    readonly device: USBDevice,
    private readonly itf: number,
    private readonly epIn: number,
    private readonly epOut: number,
    private readonly packet: number,
  ) {
    this.label = device.productName || "Android device";
  }

  static async open(dev: USBDevice): Promise<UsbTransport> {
    const f = fastbootInterface(dev);
    if (!f) throw new Error("This USB device has no fastboot interface.");
    if (!dev.opened) {
      try {
        await dev.open();
      } catch (e) {
        throw new UsbBusyError(e);
      }
    }
    if (dev.configuration?.configurationValue !== f.cfg.configurationValue) {
      await dev.selectConfiguration(f.cfg.configurationValue);
    }
    try {
      await dev.claimInterface(f.itf.interfaceNumber);
    } catch (e) {
      throw new UsbBusyError(e);
    }
    if (f.alt.alternateSetting !== 0) await dev.selectAlternateInterface(f.itf.interfaceNumber, f.alt.alternateSetting);
    const ein = f.alt.endpoints.find((e) => e.direction === "in" && e.type === "bulk");
    const eout = f.alt.endpoints.find((e) => e.direction === "out" && e.type === "bulk");
    if (!ein || !eout) throw new Error("The fastboot interface has no bulk endpoints.");
    return new UsbTransport(dev, f.itf.interfaceNumber, ein.endpointNumber, eout.endpointNumber, ein.packetSize);
  }

  async send(data: Uint8Array): Promise<void> {
    if (this.dead) throw new Error("device disconnected");
    const r = await this.device.transferOut(this.epOut, data as BufferSource);
    if (r.status !== "ok" || r.bytesWritten !== data.length) throw new Error(`USB write ${r.status}`);
  }

  async receive(): Promise<Uint8Array> {
    if (this.dead) throw new Error("device disconnected");
    const r = await this.device.transferIn(this.epIn, Math.max(512, this.packet));
    if (r.status === "stall") {
      await this.device.clearHalt("in", this.epIn).catch(() => {});
      throw new Error("USB endpoint stalled");
    }
    if (r.status !== "ok" || !r.data) throw new Error(`USB read ${r.status}`);
    return new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
  }

  async close(): Promise<void> {
    this.dead = true;
    try {
      await this.device.releaseInterface(this.itf);
    } catch {
      /* gone already */
    }
    try {
      await this.device.close();
    } catch {
      /* gone already */
    }
  }
}

/** Another program holds the phone (adb, fastboot, a second tab). */
export class UsbBusyError extends Error {
  constructor(readonly cause: unknown) {
    super(
      "The browser could not open the phone. Another program is probably using it: close fastboot and adb (run `adb kill-server`), other installer tabs, and try again.",
    );
    this.name = "UsbBusyError";
  }
}

export interface ConnectorState {
  waiting: boolean;
  expect: Where;
  reason: "reboot" | "lost";
  /** The user has to pick the phone again (no permission for its new USB identity yet). */
  needsPick: boolean;
  since: number;
}

type Listener = (s: ConnectorState | null) => void;

/**
 * Connection manager. `connect()` must be called from a click (the browser
 * asks the user to choose the phone). After a restart the phone often comes
 * back with another USB product id, which needs a new permission: then
 * `needsPick` turns on and the UI shows a button that calls `pick()`.
 */
export class UsbConnector implements Connector {
  private client: FastbootClient | null = null;
  private transport: UsbTransport | null = null;
  private waiter: { resolve: (c: FastbootClient) => void; reject: (e: unknown) => void } | null = null;
  private listeners = new Set<Listener>();
  private state: ConnectorState | null = null;
  private poll: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly safety: () => SafetyContext,
    private readonly log: (l: string) => void,
  ) {
    navigator.usb.addEventListener("disconnect", (e) => {
      if (this.transport && e.device === this.transport.device) {
        this.log("USB: phone disconnected");
        this.transport.dead = true;
        this.transport = null;
        this.client = null;
      }
    });
    navigator.usb.addEventListener("connect", () => {
      if (this.waiter) void this.tryKnown();
    });
  }

  subscribe(f: Listener): () => void {
    this.listeners.add(f);
    f(this.state);
    return () => this.listeners.delete(f);
  }

  private setState(s: ConnectorState | null) {
    this.state = s;
    this.listeners.forEach((f) => f(s));
  }

  current(): FastbootClient | null {
    return this.client;
  }

  private async attach(dev: USBDevice): Promise<FastbootClient> {
    const t = await UsbTransport.open(dev);
    this.transport = t;
    this.client = new FastbootClient(t, this.safety, this.log);
    this.log(`USB: connected to ${t.label}${dev.serialNumber ? ` (${dev.serialNumber.slice(0, 4)}…)` : ""} ${hex(dev.vendorId)}:${hex(dev.productId)}`);
    return this.client;
  }

  /** First connection: shows the browser's device chooser. */
  async connect(): Promise<FastbootClient> {
    const dev = await navigator.usb.requestDevice({ filters: [FASTBOOT] });
    if (this.transport && this.transport.device !== dev) await this.transport.close();
    return this.attach(dev);
  }

  async disconnect() {
    await this.transport?.close();
    this.transport = null;
    this.client = null;
  }

  /** Called from the "Reconnect" button while waiting. */
  async pick(): Promise<void> {
    const dev = await navigator.usb.requestDevice({ filters: [FASTBOOT] });
    await this.finishWith(dev, true);
  }

  private trying = false;
  private busySince = 0;

  private async finishWith(dev: USBDevice, fromPick = false) {
    if (!this.waiter) return;
    try {
      const c = await this.attach(dev);
      const w = this.waiter;
      this.waiter = null;
      this.busySince = 0;
      this.stopWaiting();
      w?.resolve(c);
    } catch (e) {
      this.log(`USB: ${e instanceof Error ? e.message : String(e)}`);
      if (!(e instanceof UsbBusyError)) return;
      // Right after a stuck transfer the browser may still hold the device
      // for a moment; keep trying for a while before giving up.
      if (!this.busySince) this.busySince = Date.now();
      if (fromPick || Date.now() - this.busySince > 45_000) {
        const w = this.waiter;
        this.waiter = null;
        this.busySince = 0;
        this.stopWaiting();
        w?.reject(e);
      }
    }
  }

  private async tryKnown() {
    if (this.trying) return;
    this.trying = true;
    try {
      const devs = await navigator.usb.getDevices();
      for (const d of devs) {
        if (!this.waiter) return;
        if (!fastbootInterface(d)) continue;
        if (this.transport && d === this.transport.device && !this.transport.dead) continue;
        await this.finishWith(d);
      }
    } finally {
      this.trying = false;
    }
  }

  private stopWaiting() {
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
    this.setState(null);
  }

  /** Gives up on a connection that stopped answering: reset the port, release it. */
  private async drop(t: UsbTransport) {
    t.dead = true;
    if (this.transport === t) {
      this.transport = null;
      this.client = null;
    }
    // a USB reset ends a half-finished transfer on both sides; it does not
    // touch the phone's storage
    await t.device.reset().catch(() => {});
    await t.close();
    this.log("USB: closed the stuck connection");
  }

  reconnect(expect: Where, reason: "reboot" | "lost"): Promise<FastbootClient> {
    return new Promise<FastbootClient>((resolve, reject) => {
      this.waiter = { resolve, reject };
      const since = Date.now();
      this.setState({ waiting: true, expect, reason, needsPick: false, since });
      const old = this.transport;
      let dropping: Promise<void> | null = null;
      // After a reboot the old connection goes away on its own; wait for that.
      // After a lost connection it may still be open but stuck: drop it now.
      this.poll = setInterval(() => {
        if (old && !old.dead && this.transport === old) {
          if (reason === "lost" || Date.now() - since > 20_000) dropping ??= this.drop(old);
          else return;
        }
        if (dropping) {
          void dropping.then(() => this.tryKnown());
        } else {
          void this.tryKnown();
        }
        if (this.state && !this.state.needsPick && Date.now() - since > 4000) {
          this.setState({ ...this.state, needsPick: true });
        }
      }, 700);
    });
  }

  /** Stop waiting (the user cancelled). */
  cancel() {
    const w = this.waiter;
    this.waiter = null;
    this.stopWaiting();
    w?.reject(new DOMException("cancelled", "AbortError"));
  }
}

const hex = (n: number) => n.toString(16).padStart(4, "0");
