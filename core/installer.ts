// The install itself: the same steps as flash-<device>.sh, with state that
// survives a dropped cable.
//
//   clean:  erase metadata, userdata, frp
//           boot chain -> <p>_<slot> (bootloader)
//           reboot fastboot, wait for is-userspace=yes, product check
//           system partitions -> <p>_<slot> (fastbootd, is-logical must be yes)
//           reboot
//   dirty:  the same without the erase

import type { DeviceProfile, InstallMode } from "./devices";
import { FastbootClient, FastbootError, TransportError } from "./fastboot";
import type { ReleaseManifest } from "./manifest";
import { hashingStream, type ImageSource } from "./release";
import type { SafetyContext } from "./safety";
import { sparseSplits } from "./sparse";

export type StepKind = "erase" | "flash" | "reboot-fastboot" | "reboot";
export type Where = "bootloader" | "fastbootd";

export interface Step {
  id: string;
  kind: StepKind;
  partition?: string;
  where: Where;
  /** Image bytes, for progress weighting. */
  bytes: number;
}

const AVB_FOOTER_SIZE = 64;

async function readAll(stream: ReadableStream<Uint8Array>, size: number): Promise<Uint8Array> {
  const out = new Uint8Array(size);
  let at = 0;
  const r = stream.getReader();
  for (;;) {
    const { value, done } = await r.read();
    if (done) break;
    if (at + value.length > size) throw new InstallError("image is longer than its declared size");
    out.set(value, at);
    at += value.length;
  }
  if (at !== size) throw new InstallError(`image ended after ${at} of ${size} bytes`);
  return out;
}

export function buildPlan(device: DeviceProfile, mode: InstallMode, sizes: Record<string, number>): Step[] {
  if (!device.modes.includes(mode)) throw new Error(`${mode} install is not offered for ${device.name}`);
  const steps: Step[] = [];
  if (mode === "clean") {
    for (const p of device.cleanErase) steps.push({ id: `erase:${p}`, kind: "erase", partition: p, where: "bootloader", bytes: 0 });
  }
  for (const p of device.bootChain) {
    steps.push({ id: `flash:${p}`, kind: "flash", partition: p, where: "bootloader", bytes: sizes[p] ?? 0 });
  }
  steps.push({ id: "reboot-fastboot", kind: "reboot-fastboot", where: "bootloader", bytes: 0 });
  for (const p of device.logical) {
    steps.push({ id: `flash:${p}`, kind: "flash", partition: p, where: "fastbootd", bytes: sizes[p] ?? 0 });
  }
  steps.push({ id: "reboot", kind: "reboot", where: "fastbootd", bytes: 0 });
  return steps;
}

export interface InstallState {
  releaseId: string;
  device: string;
  mode: InstallMode;
  slot: "a" | "b" | null;
  done: string[];
  startedAt: number;
}

export interface DeviceInfo {
  product: string | null;
  unlocked: string | null;
  userspace: boolean;
  slot: string | null;
  serial: string | null;
}

export class InstallError extends Error {
  constructor(
    message: string,
    readonly stepId?: string,
    readonly hint?: string,
  ) {
    super(message);
    this.name = "InstallError";
  }
}

/**
 * Supplies the USB connection. The UI implements it: it can find a phone the
 * browser already has permission for, or ask the user to pick it again.
 */
export interface Connector {
  /** The current connection, if any. */
  current(): FastbootClient | null;
  /**
   * Wait until the phone shows up again (after a reboot or a dropped cable).
   * `expect` is a hint for the instructions shown to the user.
   */
  reconnect(expect: Where, reason: "reboot" | "lost"): Promise<FastbootClient>;
}

export type InstallEvent =
  | { type: "step"; id: string; status: "running" | "done" | "skipped" }
  | { type: "progress"; id: string; sent: number; total: number; overallSent: number; overallTotal: number }
  | { type: "phase"; text: string }
  | { type: "state"; state: InstallState }
  | { type: "reconnecting"; expect: Where; reason: "reboot" | "lost" };

export interface InstallerOptions {
  device: DeviceProfile;
  mode: InstallMode;
  manifest: ReleaseManifest;
  image: (partition: string) => ImageSource;
  connector: Connector;
  log: (line: string) => void;
  onEvent: (e: InstallEvent) => void;
  /** Saved state from an interrupted run of the same release. */
  resume?: InstallState | null;
  /** Retries for a step after the cable dropped. */
  maxLost?: number;
  /** How long fastbootd may take to appear. */
  fastbootdTimeoutMs?: number;
}

/** The safety context the client checks every command against. */
export function safetyFor(device: DeviceProfile, mode: InstallMode, slot: "a" | "b" | null): SafetyContext {
  return { device, slot, allowErase: mode === "clean" };
}

export async function readDeviceInfo(fb: FastbootClient): Promise<DeviceInfo> {
  const product = await fb.getVar("product");
  const unlocked = await fb.getVar("unlocked");
  const userspace = (await fb.getVar("is-userspace")) === "yes";
  const slot = await fb.getVar("current-slot");
  const serial = await fb.getVar("serialno");
  return { product, unlocked, userspace, slot, serial };
}

export class Installer {
  readonly steps: Step[];
  readonly state: InstallState;
  private readonly overallTotal: number;
  private aborted = false;

  constructor(private readonly o: InstallerOptions) {
    const sizes = Object.fromEntries(o.manifest.images.map((i) => [i.partition, i.size]));
    this.steps = buildPlan(o.device, o.mode, sizes);
    this.overallTotal = this.steps.reduce((a, s) => a + s.bytes, 0);
    const r = o.resume;
    this.state =
      r && r.releaseId === o.manifest.id && r.device === o.device.codename && r.mode === o.mode
        ? { ...r, done: [...r.done] }
        : { releaseId: o.manifest.id, device: o.device.codename, mode: o.mode, slot: null, done: [], startedAt: Date.now() };
  }

  abort() {
    this.aborted = true;
  }

  private emit(e: InstallEvent) {
    this.o.onEvent(e);
  }

  private save() {
    this.emit({ type: "state", state: { ...this.state, done: [...this.state.done] } });
  }

  private doneBytes(): number {
    return this.steps.filter((s) => this.state.done.includes(s.id)).reduce((a, s) => a + s.bytes, 0);
  }

  /** Device checks of flash-<device>.sh, plus "same slot as before" on resume. */
  private async check(fb: FastbootClient, where: Where): Promise<void> {
    const info = await readDeviceInfo(fb);
    const d = this.o.device;
    this.o.log(`device: product=${info.product} unlocked=${info.unlocked} userspace=${info.userspace} slot=${info.slot}`);
    if (info.product !== d.product) {
      throw new InstallError(`This is not a ${d.name} (${d.codename}); the phone reports "${info.product ?? "nothing"}".`);
    }
    if (where === "bootloader" && info.unlocked !== "yes") {
      throw new InstallError("The bootloader is locked. Unlock it first; this installer never locks or unlocks.");
    }
    if (info.slot !== "a" && info.slot !== "b") throw new InstallError("Cannot read the active slot.");
    if (this.state.slot && this.state.slot !== info.slot) {
      throw new InstallError(
        `The active slot changed from ${this.state.slot} to ${info.slot} since the install started.`,
        undefined,
        "This installer never switches slots. Start a new install from the bootloader.",
      );
    }
    if (where === "fastbootd" && !info.userspace) throw new InstallError("The phone is not in fastbootd.");
    if (where === "bootloader" && info.userspace) throw new InstallError("The phone is in fastbootd, not in the bootloader.");
    if (!this.state.slot) {
      this.state.slot = info.slot;
      this.save();
    }
  }

  private client(): FastbootClient {
    const c = this.o.connector.current();
    if (!c) throw new TransportError("no phone connected");
    return c;
  }

  private async mode(fb: FastbootClient): Promise<Where> {
    return (await fb.getVar("is-userspace")) === "yes" ? "fastbootd" : "bootloader";
  }

  private firstUnfinished(): number {
    const i = this.steps.findIndex((s) => !this.state.done.includes(s.id));
    return i < 0 ? this.steps.length : i;
  }

  /** Runs (or resumes) the install. Resolves when the phone was told to reboot. */
  async run(): Promise<void> {
    let lost = 0;
    const maxLost = this.o.maxLost ?? 5;
    for (;;) {
      try {
        await this.runOnce();
        return;
      } catch (e) {
        if (this.aborted) throw new InstallError("Cancelled.");
        if (e instanceof TransportError && lost < maxLost) {
          lost++;
          this.o.log(`connection lost: ${e.message}`);
          this.emit({ type: "reconnecting", expect: this.expectedWhere(), reason: "lost" });
          await this.o.connector.reconnect(this.expectedWhere(), "lost");
          continue;
        }
        throw e;
      }
    }
  }

  private expectedWhere(): Where {
    const i = this.firstUnfinished();
    return this.steps[i]?.where ?? "fastbootd";
  }

  private async runOnce(): Promise<void> {
    let fb = this.client();
    const rebootIdx = this.steps.findIndex((s) => s.kind === "reboot-fastboot");
    let i = this.firstUnfinished();
    if (i >= this.steps.length) return;

    const where = await this.mode(fb);
    if (where === "bootloader" && i > rebootIdx) {
      // fastbootd part was interrupted and the phone fell back to the
      // bootloader: the boot chain is complete, go to fastbootd again.
      this.o.log("phone is in the bootloader; boot chain already written, restarting into fastbootd");
      i = rebootIdx;
    }
    if (where === "fastbootd" && i <= rebootIdx) {
      // boot chain not finished but the phone sits in fastbootd: go back.
      await this.check(fb, "fastbootd");
      this.emit({ type: "phase", text: "Restarting into the bootloader" });
      await fb.reboot("bootloader");
      fb = await this.o.connector.reconnect("bootloader", "reboot");
      return this.runOnce();
    }
    await this.check(fb, where === "bootloader" ? "bootloader" : "fastbootd");

    for (; i < this.steps.length; i++) {
      if (this.aborted) throw new InstallError("Cancelled.");
      const step = this.steps[i]!;
      if (this.state.done.includes(step.id) && step.kind !== "reboot-fastboot") {
        this.emit({ type: "step", id: step.id, status: "skipped" });
        continue;
      }
      this.emit({ type: "step", id: step.id, status: "running" });
      fb = this.client();
      switch (step.kind) {
        case "erase":
          this.emit({ type: "phase", text: `Erasing ${step.partition}` });
          await this.wrap(step, () => fb.erase(step.partition!));
          break;
        case "flash":
          await this.flashStep(fb, step);
          break;
        case "reboot-fastboot": {
          this.emit({ type: "phase", text: "Restarting into fastbootd" });
          await fb.reboot("fastboot");
          this.emit({ type: "reconnecting", expect: "fastbootd", reason: "reboot" });
          fb = await this.o.connector.reconnect("fastbootd", "reboot");
          await this.waitUserspace(fb);
          await this.check(fb, "fastbootd");
          break;
        }
        case "reboot":
          this.emit({ type: "phase", text: "Restarting the phone" });
          await fb.reboot("system");
          break;
      }
      if (!this.state.done.includes(step.id)) this.state.done.push(step.id);
      this.save();
      this.emit({ type: "step", id: step.id, status: "done" });
    }
  }

  private async waitUserspace(fb: FastbootClient) {
    const deadline = Date.now() + (this.o.fastbootdTimeoutMs ?? 120_000);
    for (;;) {
      if ((await fb.getVar("is-userspace")) === "yes") return;
      if (Date.now() > deadline) throw new InstallError("The phone did not come back in fastbootd.");
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  private async wrap<T>(step: Step, f: () => Promise<T>): Promise<T> {
    try {
      return await f();
    } catch (e) {
      if (e instanceof FastbootError) {
        throw new InstallError(`The phone refused ${step.id.replace(":", " ")}: ${e.response || "FAIL"}`, step.id);
      }
      throw e;
    }
  }

  private async flashStep(fb: FastbootClient, step: Step): Promise<void> {
    const slot = this.state.slot!;
    const p = step.partition!;
    const target = `${p}_${slot}`;
    const img = this.o.image(p);
    this.emit({ type: "phase", text: `Writing ${p}` });
    /** Set when a non-logical partition is larger than its image. */
    let partitionSize: number | null = null;

    if (step.where === "bootloader") {
      if ((await fb.getVar("is-userspace")) === "yes") throw new InstallError("Expected the bootloader, found fastbootd.", step.id);
      if ((await fb.getVar(`is-logical:${target}`)) === "yes") {
        throw new InstallError(`${target} is a logical partition; it must not be written from the bootloader.`, step.id);
      }
      const ps = await fb.getVar(`partition-size:${target}`);
      if (ps !== null) {
        const n = parseInt(ps.toLowerCase().replace(/^0x/, ""), 16);
        if (Number.isFinite(n) && n < img.size) {
          throw new InstallError(
            `${target} is ${n} bytes but ${p}.img is ${img.size}. Stopping instead of guessing.`,
            step.id,
            "The partition layout does not match this build.",
          );
        }
        if (Number.isFinite(n) && n > img.size) partitionSize = n;
      }
    } else {
      if ((await fb.getVar(`is-logical:${target}`)) !== "yes") {
        throw new InstallError(`${target} is not a logical partition.`, step.id);
      }
      await this.wrap(step, () => fb.resizeLogical(target, img.size));
    }

    const maxDl = await fb.maxDownloadSize();
    const base = this.doneBytes();
    const progress = (sent: number) =>
      this.emit({ type: "progress", id: step.id, sent, total: img.size, overallSent: base + sent, overallTotal: this.overallTotal });

    const raw = await img.open();
    const { stream, digest } = await hashingStream(raw);

    if (partitionSize !== null) {
      // Same as AOSP fastboot (copy_avb_footer): an image with an AVB footer
      // gets the footer moved to the end of the larger partition; one without
      // (vbmeta*) is written as it is.
      const data = await readAll(stream, img.size);
      const footerAt = data.length - AVB_FOOTER_SIZE;
      const hasFooter = footerAt >= 0 && String.fromCharCode(...data.subarray(footerAt, footerAt + 4)) === "AVBf";
      let payload = data;
      if (hasFooter) {
        if (partitionSize > maxDl) {
          throw new InstallError(`${target} is too large to pad in one download.`, step.id);
        }
        payload = new Uint8Array(partitionSize);
        payload.set(data);
        payload.set(data.subarray(footerAt), partitionSize - AVB_FOOTER_SIZE);
        this.o.log(`  ${p}: partition is ${partitionSize} bytes, AVB footer moved to its end`);
      } else {
        this.o.log(`  ${p}: partition is ${partitionSize} bytes, image has no AVB footer, written as it is`);
      }
      if (payload.length > maxDl) throw new InstallError(`${p}.img does not fit into one download.`, step.id);
      await this.wrap(step, () => fb.download(payload.length, payload, (sent) => progress(Math.min(img.size, sent))));
      await this.wrap(step, () => fb.flash(target));
    } else if (img.size <= maxDl) {
      await this.wrap(step, () => fb.download(img.size, stream, progress));
      await this.wrap(step, () => fb.flash(target));
    } else {
      let covered = 0;
      for await (const split of sparseSplits(stream, img.size, maxDl)) {
        this.o.log(`  ${p}: sparse split ${split.index + 1}, ${split.payload.length} bytes, ${split.imageBytes} image bytes`);
        const at = covered;
        await this.wrap(step, () =>
          fb.download(split.payload.length, split.payload, (sent) =>
            progress(at + Math.round((sent / split.payload.length) * split.imageBytes)),
          ),
        );
        await this.wrap(step, () => fb.flash(target));
        covered += split.imageBytes;
      }
    }
    progress(img.size);
    const got = digest();
    // an own build has no hash to compare with (manifest.unverified)
    const unchecked = this.o.manifest.unverified === true && this.o.device.ownBuilds;
    if (!unchecked && got !== img.sha256) {
      throw new InstallError(
        `${p}.img changed while it was being written (hash mismatch). Stopping.`,
        step.id,
        "Check the file again and restart the install.",
      );
    }
  }
}
