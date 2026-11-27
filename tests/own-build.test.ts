import { describe, expect, it } from "vitest";
import { DEVICES, imagePartitions } from "../core/devices";
import { ManifestError, validateManifest } from "../core/manifest";
import { ReleaseError, ReleasePackage, ownBuildManifest } from "../core/release";
import { buildZip, memSource } from "./helpers";

const rothko = DEVICES.rothko!;
const degas = DEVICES.degas!;

function zipFor(parts: string[], dir = "crDroid-17.0-v13.1-rothko-stable-gapps-20261128-fastboot") {
  return buildZip(parts.map((p) => ({ name: `${dir}/images/${p}.img`, data: new Uint8Array(4096).fill(p.length) })));
}

describe("own build zip", () => {
  it("reads the images of a rothko zip without hashes and skips the check", async () => {
    const src = memSource(zipFor(imagePartitions(rothko)));
    const m = await ownBuildManifest(src, "crDroid-17.0-v13.1-rothko-stable-gapps-20261128-fastboot.zip", rothko, "own-1");
    expect(m.unverified).toBe(true);
    expect(m.images.every((i) => i.sha256 === "")).toBe(true);
    expect(m.version).toBe("13.1");
    expect(() => validateManifest(m)).not.toThrow();
    const pkg = await ReleasePackage.open(src, m, rothko);
    let calls = 0;
    await pkg.verify(() => calls++);
    expect(calls).toBe(0);
  });

  it("takes a renamed zip", async () => {
    const src = memSource(zipFor(imagePartitions(rothko), "x"));
    const m = await ownBuildManifest(src, "mybuild.zip", rothko, "own-2");
    expect(m.version).toBe("");
    expect(() => validateManifest(m)).not.toThrow();
  });

  it("refuses a zip without every image", async () => {
    const src = memSource(zipFor(imagePartitions(rothko).filter((p) => p !== "vendor")));
    await expect(ownBuildManifest(src, "a.zip", rothko, "own-3")).rejects.toThrow(ReleaseError);
  });

  it("is never allowed for degas", async () => {
    const src = memSource(zipFor(imagePartitions(degas)));
    await expect(ownBuildManifest(src, "a.zip", degas, "own-4")).rejects.toThrow(ReleaseError);
    const m = await ownBuildManifest(memSource(zipFor(imagePartitions(rothko))), "a.zip", rothko, "own-5");
    expect(() => validateManifest({ ...m, device: "degas" })).toThrow(ManifestError);
  });
});
