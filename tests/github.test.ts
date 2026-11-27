import { describe, expect, it } from "vitest";
import { mkdtempSync, openAsBlob, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEVICES } from "../core/devices";
import { type GhRelease, buildsFromReleases, embedManifests, extractManifests, matchParts } from "../core/github";
import type { ReleaseManifest } from "../core/manifest";
import { ReleasePackage } from "../core/release";
import { blobSource } from "../core/zip";
import { checkZip, partLayout } from "../tools/check-zip";
import { buildZip, makeRelease, sha256 } from "./helpers";

const PART = 1 << 20;

/** A release zip checked by the publish tool, split like it uploads it. */
async function published(seed: number, variant = "gapps") {
  const name = `crDroid-17.0-v13.${seed}-degas-stable-${variant}-20261127-fastboot`;
  const rel = makeRelease(DEVICES.degas!, seed, name);
  const dir = mkdtempSync(join(tmpdir(), "wf-gh-"));
  const path = join(dir, `${name}.zip`);
  writeFileSync(path, rel.zip);
  const manifest = await checkZip(path, { partSize: PART });
  rmSync(dir, { recursive: true });
  const parts = partLayout(manifest.zip.name, rel.zip.length, PART).map((p) => rel.zip.subarray(p.offset, p.offset + p.size));
  return { rel, manifest, parts };
}

function release(tag: string, manifests: ReleaseManifest[], over: Partial<GhRelease> = {}): GhRelease {
  return {
    tag_name: tag,
    name: tag,
    body: embedManifests("Changes:\n- fixed -- things", manifests),
    draft: false,
    prerelease: false,
    published_at: "2026-11-27T10:00:00Z",
    html_url: `https://github.com/o/r/releases/tag/${tag}`,
    assets: manifests.flatMap((m) =>
      m.zip.parts.map((p) => ({
        name: p.name,
        size: p.size,
        state: "uploaded",
        digest: `sha256:${p.sha256}`,
        browser_download_url: `https://github.com/o/r/releases/download/${tag}/${p.name}`,
        download_count: 3,
      })),
    ),
    ...over,
  };
}

describe("publish tool", () => {
  it("checks the zip and describes every part", async () => {
    const { rel, manifest, parts } = await published(1);
    expect(manifest.zip.parts.length).toBe(Math.ceil(rel.zip.length / PART));
    expect(manifest.zip.parts[0]!.name).toBe(`${manifest.zip.name}.001`);
    expect(manifest.zip.sha256).toBe(sha256(rel.zip));
    manifest.zip.parts.forEach((p, i) => expect(p.sha256).toBe(sha256(parts[i]!)));
    for (const img of manifest.images) expect(img.sha256).toBe(sha256(rel.images[img.partition]!));
    expect(manifest.firmware).toBe(DEVICES.degas!.firmware);
    expect(manifest.modes).toEqual(["clean", "dirty"]);
  });

  it("keeps a zip below the limit in one piece", () => {
    expect(partLayout("a.zip", 5, 10)).toEqual([{ name: "a.zip", offset: 0, size: 5 }]);
    expect(partLayout("a.zip", 25, 10).map((p) => [p.name, p.size])).toEqual([
      ["a.zip.001", 10],
      ["a.zip.002", 10],
      ["a.zip.003", 5],
    ]);
  });

  it("rejects a zip that does not match its SHA256SUMS", async () => {
    const name = "crDroid-17.0-v13.1-degas-stable-gapps-20261127-fastboot";
    const rel = makeRelease(DEVICES.degas!, 5, name);
    const other = makeRelease(DEVICES.degas!, 6, name);
    // the images of one build with the SHA256SUMS of another
    const dir = mkdtempSync(join(tmpdir(), "wf-gh-"));
    const path = join(dir, `${name}.zip`);
    const sums = Object.entries(other.images).map(([p, b]) => `${sha256(b)}  images/${p}.img`).join("\n");
    writeFileSync(
      path,
      buildZip([
        { name: `${name}/SHA256SUMS`, data: new TextEncoder().encode(sums) },
        ...Object.entries(rel.images).map(([p, data]) => ({ name: `${name}/images/${p}.img`, data })),
      ]),
    );
    await expect(checkZip(path)).rejects.toThrow(/does not match SHA256SUMS/);
    rmSync(dir, { recursive: true });
  });
});

describe("release notes", () => {
  it("round-trips the manifests and hides them from the notes", async () => {
    const { manifest } = await published(2);
    const m = { ...manifest, id: "has--dashes-->" };
    const body = embedManifests("Line one\n\n- item", [m]);
    expect(body).not.toMatch(/"has--/);
    expect(body.indexOf("-->")).toBe(body.lastIndexOf("-->"));
    const out = extractManifests(body);
    expect(out.notes).toBe("Line one\n\n- item");
    expect(out.manifests).toEqual([m]);
  });

  it("ignores a broken block", () => {
    const out = extractManifests("notes\n<!-- crdroid-flasher v1\n{nope\n-->");
    expect(out.manifests).toEqual([]);
    expect(out.notes).toBe("notes");
  });
});

describe("builds from GitHub releases", () => {
  it("lists complete builds and marks the newest full release", async () => {
    const a = await published(3);
    const b = await published(4, "vanilla");
    const c = await published(5);
    const { builds, skipped } = buildsFromReleases("o/r", [
      release("new-pre", [c.manifest], { prerelease: true, published_at: "2026-11-29T00:00:00Z" }),
      release("stable", [a.manifest, b.manifest], { published_at: "2026-11-28T00:00:00Z" }),
    ]);
    expect(skipped).toEqual([]);
    expect(builds.map((x) => [x.tag, x.manifest.variant, x.latest])).toEqual([
      ["new-pre", "gapps", false],
      ["stable", "gapps", true],
      ["stable", "vanilla", true],
    ]);
    expect(builds[1]!.notes).toBe("Changes:\n- fixed -- things");
    expect(builds[1]!.parts[0]!.url).toContain("/releases/download/stable/");
    expect(builds[1]!.downloads).toBe(3);
  });

  it("leaves out drafts and builds with missing or different files", async () => {
    const a = await published(6);
    const missing = release("missing", [a.manifest]);
    missing.assets.pop();
    const size = release("size", [a.manifest]);
    size.assets[0]!.size += 1;
    const digest = release("digest", [a.manifest]);
    digest.assets[0]!.digest = `sha256:${"0".repeat(64)}`;
    const open = release("open", [a.manifest]);
    open.assets[0]!.state = "open";
    const { builds, skipped } = buildsFromReleases("o/r", [
      release("draft", [a.manifest], { draft: true }),
      missing,
      size,
      digest,
      open,
    ]);
    expect(builds).toEqual([]);
    expect(skipped.join("\n")).toMatch(/is not uploaded[\s\S]*is \d+ bytes[\s\S]*different SHA-256[\s\S]*is not uploaded/);
  });

  it("works without the GitHub digest (older assets)", async () => {
    const a = await published(7);
    const r = release("old", [a.manifest]);
    for (const x of r.assets) x.digest = null;
    expect(buildsFromReleases("o/r", [r]).builds.length).toBe(1);
  });

  it("refuses a manifest that does not validate", async () => {
    const a = await published(8);
    const bad = { ...a.manifest, images: a.manifest.images.slice(1) };
    const { builds, skipped } = buildsFromReleases("o/r", [release("bad", [bad])]);
    expect(builds).toEqual([]);
    expect(skipped[0]).toMatch(/must contain exactly/);
  });
});

describe("picked files", () => {
  it("orders parts by name, by number suffix, or by size", async () => {
    const { manifest } = await published(9);
    const ps = manifest.zip.parts;
    const files = ps.map((p) => ({ name: p.name, size: p.size }));
    expect(matchParts(manifest, [...files].reverse()).ordered).toEqual(files);
    const copies = files.map((f) => ({ ...f, name: f.name.replace(/(\.\d{3})$/, " (1)$1") }));
    expect(matchParts(manifest, [...copies].reverse()).ordered).toEqual(copies);
    const renamed = files.map((f, i) => ({ ...f, name: `download.${String(i + 1).padStart(3, "0")}` }));
    expect(matchParts(manifest, [...renamed].reverse()).ordered).toEqual(renamed);
    const half = matchParts(manifest, files.slice(1));
    expect(half.ordered).toBeNull();
    expect(half.missing).toEqual([ps[0]!.name]);
    expect(half.byPart[0]).toBeUndefined();
    expect(half.byPart[1]).toBe(files[1]);
  });

  it("does not take a part of another build of the same size", async () => {
    const a = await published(13);
    const b = await published(14, "vanilla");
    const other = b.manifest.zip.parts.map((p) => ({ name: p.name, size: p.size }));
    // same part size, so the first parts are the same size
    expect(other[0]!.size).toBe(a.manifest.zip.parts[0]!.size);
    const r = matchParts(a.manifest, other);
    expect(r.byPart.every((x) => x === undefined)).toBe(true);
    expect(r.unknown.length).toBe(other.length);
  });

  it("takes the parts joined by hand as the zip", async () => {
    const { manifest } = await published(10);
    const joined = { name: manifest.zip.name, size: manifest.zip.size };
    expect(matchParts(manifest, [joined]).ordered).toEqual([joined]);
  });

  it("reports files that belong to no part", async () => {
    const { manifest } = await published(11);
    const r = matchParts(manifest, [{ name: "x.zip", size: 12345 }]);
    expect(r.unknown.length).toBe(1);
    expect(r.ordered).toBeNull();
  });

  it("joined parts from disk verify like the browser does it", async () => {
    const { manifest, parts } = await published(12);
    const dir = mkdtempSync(join(tmpdir(), "wf-gh-"));
    const blobs = [];
    for (const [i, p] of parts.entries()) {
      const f = join(dir, manifest.zip.parts[i]!.name);
      writeFileSync(f, p);
      blobs.push(await openAsBlob(f));
    }
    const pkg = await ReleasePackage.open(blobSource(new Blob(blobs)), manifest, DEVICES.degas!);
    await pkg.verify(() => {});
    // the wrong order is caught before anything is installed
    await expect(
      (async () => {
        const bad = await ReleasePackage.open(blobSource(new Blob([...blobs].reverse())), manifest, DEVICES.degas!);
        await bad.verify(() => {});
      })(),
    ).rejects.toThrow();
    rmSync(dir, { recursive: true });
  });
});
