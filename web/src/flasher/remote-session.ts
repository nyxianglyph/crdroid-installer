// Remote support, tester side: the phone's ADB USB interface piped to the
// relay. The page sends no ADB commands of its own. It reads the headers of
// what the technician sends, logs the services opened, and answers a refused
// service with CLSE itself so it never reaches the phone.

import {
  A_AUTH,
  A_CLSE,
  A_CNXN,
  A_OPEN,
  AdbStreamParser,
  HEADER,
  blockedService,
  encodeMessage,
  readHeader,
  serviceName,
} from "../../../core/adb-relay";

const ADB = { classCode: 0xff, subclassCode: 0x42, protocolCode: 0x01 };

const PROXY = String(import.meta.env.VITE_ASSET_PROXY ?? "").replace(/\/+$/, "");
/** The relay lives in the same Worker as the download proxy. */
export const RELAY = String(import.meta.env.VITE_REMOTE_RELAY || PROXY.replace(/^http/, "ws")).replace(/\/+$/, "");

export class UsbBusy extends Error {}

function adbInterface(dev: USBDevice) {
  for (const cfg of dev.configurations) {
    for (const itf of cfg.interfaces) {
      for (const alt of itf.alternates) {
        if (alt.interfaceClass === ADB.classCode && alt.interfaceSubclass === ADB.subclassCode && alt.interfaceProtocol === ADB.protocolCode) {
          return { cfg, itf, alt };
        }
      }
    }
  }
  return null;
}

class AdbUsb {
  private writing: Promise<void> = Promise.resolve();
  private constructor(
    readonly dev: USBDevice,
    private readonly itf: number,
    private readonly epIn: number,
    private readonly epOut: number,
    private readonly outPacket: number,
  ) {}

  static async open(dev: USBDevice): Promise<AdbUsb> {
    const f = adbInterface(dev);
    if (!f) throw new Error("This USB device has no ADB interface. Turn on USB debugging on the phone.");
    try {
      if (!dev.opened) await dev.open();
      if (dev.configuration?.configurationValue !== f.cfg.configurationValue) await dev.selectConfiguration(f.cfg.configurationValue);
      await dev.claimInterface(f.itf.interfaceNumber);
    } catch (e) {
      throw new UsbBusy(String(e));
    }
    if (f.alt.alternateSetting !== 0) await dev.selectAlternateInterface(f.itf.interfaceNumber, f.alt.alternateSetting);
    const ein = f.alt.endpoints.find((e) => e.direction === "in" && e.type === "bulk");
    const eout = f.alt.endpoints.find((e) => e.direction === "out" && e.type === "bulk");
    if (!ein || !eout) throw new Error("The ADB interface has no bulk endpoints.");
    return new AdbUsb(dev, f.itf.interfaceNumber, ein.endpointNumber, eout.endpointNumber, eout.packetSize);
  }

  private async out(data: Uint8Array) {
    const r = await this.dev.transferOut(this.epOut, data as BufferSource);
    if (r.status !== "ok" || r.bytesWritten !== data.length) throw new Error(`USB write ${r.status}`);
  }

  /** One message: header and data as separate transfers, like adb does over USB. */
  write(header: Uint8Array, data: Uint8Array): Promise<void> {
    const job = this.writing.then(async () => {
      await this.out(header);
      if (data.length) {
        await this.out(data);
        // a transfer that ends on a packet boundary needs a zero-length packet
        if (data.length % this.outPacket === 0) await this.out(new Uint8Array(0));
      }
    });
    this.writing = job.catch(() => {});
    return job;
  }

  private async inExact(n: number): Promise<Uint8Array> {
    const out = new Uint8Array(n);
    let got = 0;
    while (got < n) {
      const r = await this.dev.transferIn(this.epIn, n - got);
      if (r.status === "stall") {
        await this.dev.clearHalt("in", this.epIn).catch(() => {});
        continue;
      }
      if (r.status !== "ok" || !r.data) throw new Error(`USB read ${r.status}`);
      const b = new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
      if (got + b.length > n) throw new Error("USB read longer than asked");
      out.set(b, got);
      got += b.length;
    }
    return out;
  }

  /** One whole message from the phone, header and data joined. */
  async read(): Promise<Uint8Array> {
    const header = await this.inExact(HEADER);
    const h = readHeader(header);
    const msg = new Uint8Array(HEADER + h.length);
    msg.set(header);
    if (h.length) msg.set(await this.inExact(h.length), HEADER);
    return msg;
  }

  async close() {
    await this.dev.releaseInterface(this.itf).catch(() => {});
    await this.dev.close().catch(() => {});
  }
}

export type SessionEvent =
  | { type: "log"; text: string; kind?: "info" | "open" | "blocked" | "warn" }
  | { type: "state"; phone: "connected" | "away"; technician: "waiting" | "authorizing" | "connected" }
  | { type: "bytes"; toPhone: number; fromPhone: number }
  | { type: "ended"; reason: string; error: boolean };

const WS_CHUNK = 256 * 1024;

export class RemoteSession {
  private ws: WebSocket | null = null;
  private usb: AdbUsb | null = null;
  private parser = new AdbStreamParser();
  private ended = false;
  private toPhone = 0;
  private fromPhone = 0;
  private serial: string | undefined;
  private technician: "waiting" | "authorizing" | "connected" = "waiting";
  private ping: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly id: string,
    private readonly emit: (e: SessionEvent) => void,
  ) {}

  private log(text: string, kind: "info" | "open" | "blocked" | "warn" = "info") {
    this.emit({ type: "log", text, kind });
  }

  private state() {
    this.emit({ type: "state", phone: this.usb ? "connected" : "away", technician: this.technician });
  }

  private control(m: object) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  private sendUp(bytes: Uint8Array) {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    for (let i = 0; i < bytes.length; i += WS_CHUNK) this.ws.send(bytes.subarray(i, i + WS_CHUNK));
    this.fromPhone += bytes.length;
    this.emit({ type: "bytes", toPhone: this.toPhone, fromPhone: this.fromPhone });
  }

  /** Opens the phone, then joins the technician's ID on the relay. */
  async start(dev: USBDevice) {
    if (!RELAY) throw new Error("This copy of the page was built without a relay.");
    this.serial = dev.serialNumber ?? undefined;
    this.usb = await AdbUsb.open(dev);
    navigator.usb.addEventListener("disconnect", this.onUsbGone);
    navigator.usb.addEventListener("connect", this.onUsbBack);
    window.addEventListener("pagehide", this.onPageHide);
    this.log(`Phone opened: ${dev.productName || "Android device"}`);

    const ws = new WebSocket(`${RELAY}/remote/${this.id}?role=tester`);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    try {
      // joined once the relay says the technician is there; a refusal arrives as a close
      await new Promise<void>((ok, fail) => {
        ws.onmessage = (e) => {
          if (typeof e.data === "string" && /"role":"tech","present":true/.test(e.data)) ok();
        };
        ws.onclose = (e) => fail(new Error(e.reason || "The relay could not be reached."));
        setTimeout(() => fail(new Error("The relay did not answer. Check the internet connection and try again.")), 15000);
      });
    } catch (e) {
      ws.close();
      this.ended = true;
      navigator.usb.removeEventListener("disconnect", this.onUsbGone);
      navigator.usb.removeEventListener("connect", this.onUsbBack);
      window.removeEventListener("pagehide", this.onPageHide);
      await this.usb?.close();
      this.usb = null;
      throw e;
    }
    ws.onclose = (e) => this.end(e.reason || "The connection to the relay was lost.", e.code !== 1000);
    ws.onmessage = (e) => this.onRelay(e.data);
    this.ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send("ping"), 30000);
    this.log("Joined the technician's session");
    this.control({ type: "usb", state: "connected", name: dev.productName || "Android device" });
    this.state();
    void this.readLoop();
  }

  private async readLoop() {
    const usb = this.usb;
    while (usb && this.usb === usb && !this.ended) {
      let msg: Uint8Array;
      try {
        msg = await usb.read();
      } catch (e) {
        if (this.usb === usb && !this.ended) this.log(`Reading from the phone stopped: ${(e as Error).message}`, "warn");
        return;
      }
      const h = readHeader(msg);
      if (h.command === A_CNXN) {
        this.technician = "connected";
        this.log("The technician is connected to the phone");
        this.state();
      } else if (h.command === A_AUTH && this.technician !== "connected") {
        this.technician = "authorizing";
        this.state();
      }
      this.sendUp(msg);
    }
  }

  private onRelay(data: unknown) {
    if (typeof data === "string") {
      if (data === "pong") return;
      let m: { type?: string; state?: string; role?: string; present?: boolean };
      try {
        m = JSON.parse(data);
      } catch {
        return;
      }
      if (m.type === "adb" && m.state === "closed") {
        this.parser.reset();
        this.technician = "waiting";
        this.log("The technician's adb disconnected");
        this.state();
      }
      return;
    }
    const bytes = new Uint8Array(data as ArrayBuffer);
    let msgs;
    try {
      msgs = this.parser.push(bytes);
    } catch (e) {
      this.end(`The technician sent data that is not ADB (${(e as Error).message}).`, true);
      return;
    }
    for (const m of msgs) {
      if (m.command === A_CNXN) this.log("The technician's adb is starting a connection");
      if (m.command === A_AUTH && m.arg0 === 3) {
        this.log('The phone asks "Allow USB debugging?" for the technician\'s computer. Allow it to start the session.', "warn");
      }
      if (m.command === A_OPEN) {
        const service = serviceName(m);
        const why = blockedService(service);
        if (why) {
          this.log(`Refused ${service} (${why})`, "blocked");
          this.control({ type: "log", text: `refused ${service}: ${why}` });
          // answer for the phone: the stream is closed before it opens
          this.sendUp(encodeMessage(A_CLSE, 0, m.arg0));
          continue;
        }
        this.log(`Opened ${service}`, "open");
      }
      if (!this.usb) continue; // phone away (restarting); adb on the other side is reset
      this.toPhone += HEADER + m.data.length;
      this.usb.write(m.header, m.data).catch((e) => this.log(`Writing to the phone failed: ${(e as Error).message}`, "warn"));
    }
    this.emit({ type: "bytes", toPhone: this.toPhone, fromPhone: this.fromPhone });
  }

  private onUsbGone = (e: USBConnectionEvent) => {
    if (!this.usb || e.device !== this.usb.dev) return;
    this.usb = null;
    this.parser.reset();
    this.technician = "waiting";
    this.control({ type: "usb", state: "gone" });
    this.log("The phone is gone from USB (restart or cable). Waiting for it to come back.", "warn");
    this.state();
  };

  private onUsbBack = async (e: USBConnectionEvent) => {
    if (this.usb || this.ended || !this.serial || e.device.serialNumber !== this.serial) return;
    try {
      // right after a restart adbd may not be up yet
      await new Promise((r) => setTimeout(r, 1500));
      if (this.usb || this.ended) return;
      this.usb = await AdbUsb.open(e.device);
    } catch (err) {
      this.log(`The phone is back but could not be opened: ${(err as Error).message}`, "warn");
      return;
    }
    this.log("The phone is back");
    this.control({ type: "usb", state: "connected", name: e.device.productName || "Android device" });
    this.state();
    void this.readLoop();
  };

  private onPageHide = () => this.stop();

  stop() {
    this.end("You ended the session.", false);
  }

  private end(reason: string, error: boolean) {
    if (this.ended) return;
    this.ended = true;
    if (this.ping) clearInterval(this.ping);
    navigator.usb.removeEventListener("disconnect", this.onUsbGone);
    navigator.usb.removeEventListener("connect", this.onUsbBack);
    window.removeEventListener("pagehide", this.onPageHide);
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) this.ws.close(1000, "tester ended the session");
    void this.usb?.close();
    this.usb = null;
    this.emit({ type: "ended", reason, error });
  }
}

export function requestAdbDevice(): Promise<USBDevice> {
  return navigator.usb.requestDevice({ filters: [ADB] });
}
