// The connection the UI works with: real WebUSB, or (dev builds only) a
// simulated phone that answers like the degas bootloader and fastbootd.

import type { FastbootClient } from "../../../core/fastboot";
import type { Connector, Where } from "../../../core/installer";
import type { SafetyContext } from "../../../core/safety";
import type { ReleaseManifest } from "../../../core/manifest";
import { type ConnectorState, UsbConnector } from "./usb";

export interface PhoneConnector extends Connector {
  connect(): Promise<FastbootClient>;
  pick(): Promise<void>;
  cancel(): void;
  disconnect(): Promise<void>;
  subscribe(f: (s: ConnectorState | null) => void): () => void;
  readonly simulated: boolean;
}

export function usbConnector(safety: () => SafetyContext, log: (l: string) => void): PhoneConnector {
  const c = new UsbConnector(safety, log) as UsbConnector & { simulated: boolean };
  c.simulated = false;
  return c;
}

/** Dev only. The import is dynamic so production bundles do not contain the mock. */
export async function simConnector(
  manifest: ReleaseManifest,
  safety: () => SafetyContext,
  log: (l: string) => void,
): Promise<PhoneConnector> {
  if (!import.meta.env.DEV) throw new Error("The simulated phone only exists in development builds.");
  const [{ MockPhone, defaultPartitions }, { FastbootClient }] = await Promise.all([
    import("../../../core/mock-device"),
    import("../../../core/fastboot"),
  ]);
  const parts = defaultPartitions();
  // real degas sizes; only grow a partition when a (demo) image would not fit
  for (const i of manifest.images) {
    const d = parts[i.partition]!;
    if (!d.logical && d.size < i.size) parts[i.partition] = { size: i.size };
  }
  const phone = new MockPhone({ product: manifest.device, rebootDelayMs: 2500, partitions: parts });
  let client: FastbootClient | null = null;
  let state: ConnectorState | null = null;
  const listeners = new Set<(s: ConnectorState | null) => void>();
  let waiter: { resolve: (c: FastbootClient) => void; reject: (e: unknown) => void } | null = null;
  const set = (s: ConnectorState | null) => {
    state = s;
    listeners.forEach((f) => f(s));
  };
  const open = () => {
    const t = phone.connect();
    if (!t) return null;
    client = new FastbootClient(t, safety, log);
    return client;
  };
  (window as unknown as { simPhone: unknown }).simPhone = phone; // for poking at it from devtools
  const self: PhoneConnector = {
    simulated: true,
    current: () => client,
    async connect() {
      const c = open();
      if (!c) throw new Error("The simulated phone is off.");
      log("SIM: connected to simulated phone");
      return c;
    },
    async pick() {
      const c = open();
      if (!c || !waiter) return;
      const w = waiter;
      waiter = null;
      set(null);
      w.resolve(c);
    },
    cancel() {
      const w = waiter;
      waiter = null;
      set(null);
      w?.reject(new DOMException("cancelled", "AbortError"));
    },
    async disconnect() {
      phone.unplug();
      client = null;
    },
    subscribe(f) {
      listeners.add(f);
      f(state);
      return () => listeners.delete(f);
    },
    reconnect(expect: Where, reason: "reboot" | "lost") {
      client = null;
      return new Promise((resolve, reject) => {
        waiter = { resolve, reject };
        // like a real phone after reboot-fastboot: new USB identity, the user picks it again
        set({ waiting: true, expect, reason, needsPick: false, since: Date.now() });
        const off = phone.onAttach(() => {
          off();
          if (expect === "fastbootd") set({ waiting: true, expect, reason, needsPick: true, since: Date.now() });
          else void self.pick();
        });
        if (phone.mode === "bootloader" || phone.mode === "fastbootd") {
          off();
          void self.pick();
        }
      });
    },
  };
  return self;
}
