// Heavy check against a real release zip, opt-in:
//   REAL_ZIP=/path/to/crDroid-...-fastboot.zip SIMG2IMG=/path/to/simg2img npx vitest run tests/real-zip.test.ts
// Reads the zip with the same code the browser uses, compares every image
// with SHA256SUMS, and checks the sparse splits of the largest image with
// AOSP simg2img, byte for byte over the range each split carries.
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEVICES } from "../core/devices";
import { findImages } from "../core/release";
import { sparseSplits } from "../core/sparse";
import { openEntry, readCentralDirectory } from "../core/zip";
import { fileSource } from "../tools/check-zip";

const zip = process.env.REAL_ZIP;
const tool = process.env.SIMG2IMG;

async function sha(stream: ReadableStream<Uint8Array>) {
  const h = createHash("sha256");
  const r = stream.getReader();
  for (;;) {
    const { value, done } = await r.read();
    if (done) break;
    h.update(value);
  }
  return h.digest("hex");
}

function fileRangeSha(path: string, start: number, len: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(path, { start, end: start + len - 1 })
      .on("data", (d) => h.update(d))
      .on("end", () => resolve(h.digest("hex")))
      .on("error", reject);
  });
}

describe.skipIf(!zip || !existsSync(zip))("real release zip", () => {
  it("images match SHA256SUMS", async () => {
    const src = fileSource(zip!);
    const entries = await readCentralDirectory(src);
    const images = findImages(entries, DEVICES.degas!);
    const sumsEntry = entries.find((e) => e.name.endsWith("/SHA256SUMS"))!;
    const sums = new TextDecoder().decode(await new Response(await openEntry(src, sumsEntry)).arrayBuffer());
    for (const [p, e] of images) {
      const want = new RegExp(`^([0-9a-f]{64})\\s+images/${p}\\.img$`, "m").exec(sums)![1];
      expect(await sha(await openEntry(src, e)), p).toBe(want);
    }
  });

  it.skipIf(!tool || !existsSync(tool!))("vendor sparse splits decode with simg2img", async () => {
    const src = fileSource(zip!);
    const images = findImages(await readCentralDirectory(src), DEVICES.degas!);
    const e = images.get("vendor")!;
    // the image itself, for range comparison
    const dir = mkdtempSync(join(tmpdir(), "realsparse-"));
    try {
      const raw = join(dir, "vendor.img");
      writeFileSync(raw, new Uint8Array(await new Response(await openEntry(src, e)).arrayBuffer()));
      let at = 0;
      let n = 0;
      for await (const s of sparseSplits(await openEntry(src, e), e.size, 0x10000000)) {
        expect(s.payload.length).toBeLessThanOrEqual(0x10000000);
        const f = join(dir, "split.simg");
        writeFileSync(f, s.payload);
        execFileSync(tool!, [f, join(dir, "out.img")]);
        expect(await fileRangeSha(join(dir, "out.img"), at, s.imageBytes), `split ${n}`).toBe(await fileRangeSha(raw, at, s.imageBytes));
        rmSync(join(dir, "out.img"));
        at += s.imageBytes;
        n++;
      }
      expect(at).toBe(e.size);
      expect(n).toBeGreaterThan(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The whole GitHub path on the real zip: the publish tool's checks, the
// manifest in the release notes, the page's reading of the release, and the
// parts joined into one Blob the way the browser joins the picked files.
// The parts are slices of the zip on disk, so nothing is copied.
describe.skipIf(!zip || !existsSync(zip))("real release zip as GitHub parts", () => {
  it("publishes in parts and verifies after joining", async () => {
    const { openAsBlob } = await import("node:fs");
    const { checkZip, partLayout } = await import("../tools/check-zip");
    const { buildsFromReleases, embedManifests, matchParts } = await import("../core/github");
    const { ReleasePackage } = await import("../core/release");
    const { blobSource } = await import("../core/zip");

    const t0 = Date.now();
    const m = await checkZip(zip!);
    console.log(`checkZip ${((Date.now() - t0) / 1000).toFixed(0)} s, ${m.zip.parts.length} parts`);
    expect(m.zip.parts.length).toBeGreaterThan(1);
    for (const p of m.zip.parts) expect(p.size).toBeLessThan(2 ** 31);

    const { builds, skipped } = buildsFromReleases("o/r", [
      {
        tag_name: "t",
        name: "t",
        body: embedManifests("notes", [m]),
        draft: false,
        prerelease: false,
        published_at: "2026-11-27T00:00:00Z",
        html_url: "https://github.com/o/r/releases/tag/t",
        assets: m.zip.parts.map((p) => ({
          name: p.name,
          size: p.size,
          digest: `sha256:${p.sha256}`,
          browser_download_url: "",
          download_count: 0,
        })),
      },
    ]);
    expect(skipped).toEqual([]);
    const got = builds[0]!.manifest;

    const whole = await openAsBlob(zip!);
    const files = partLayout(got.zip.name, got.zip.size).map(
      (p) => Object.assign(whole.slice(p.offset, p.offset + p.size), { name: p.name }) as Blob & { name: string },
    );
    const picked = matchParts(got, [...files].reverse());
    expect(picked.ordered).not.toBeNull();
    const pkg = await ReleasePackage.open(blobSource(new Blob(picked.ordered!)), got, DEVICES.degas!);
    const t1 = Date.now();
    await pkg.verify(() => {});
    console.log(`verify of the joined parts ${((Date.now() - t1) / 1000).toFixed(0)} s`);
  });
});
