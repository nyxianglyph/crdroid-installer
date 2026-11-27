// A small fake release for trying the page locally, without GitHub:
//   npm run demo && npm run dev
// Writes two demo builds for degas under dev/: the zips split into parts
// (like big releases are), and the release as the GitHub API returns it.
// The images are random data with the right headers; they are not bootable
// and only the simulated phone of the dev build should ever see them.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DEVICES } from "../core/devices";
import { type GhRelease, embedManifests } from "../core/github";
import { makeRelease } from "../tests/helpers";
import { checkZip, partLayout } from "./check-zip";

const root = resolve(import.meta.dirname, "..", "dev");
const files = join(root, "files");
const releases = join(root, "releases");
rmSync(files, { recursive: true, force: true });
mkdirSync(files, { recursive: true });
mkdirSync(releases, { recursive: true });

const PART = 1 << 21; // 2 MiB, so the 3.8 MB demo zips come in two parts
const manifests = [];
const assets: GhRelease["assets"] = [];
for (const [variant, seed] of [["gapps", 11], ["vanilla", 23]] as const) {
  const name = `crDroid-17.0-v0.0-degas-demo-${variant}-20261127-fastboot`;
  const rel = makeRelease(DEVICES.degas!, seed, name);
  const zip = join(files, `${name}.zip`);
  writeFileSync(zip, rel.zip);
  const m = await checkZip(zip, { partSize: PART, firmware: "Demo build, not bootable" });
  for (const p of partLayout(m.zip.name, m.zip.size, PART)) {
    writeFileSync(join(files, p.name), readFileSync(zip).subarray(p.offset, p.offset + p.size));
  }
  rmSync(zip);
  manifests.push(m);
  for (const p of m.zip.parts) {
    assets.push({
      name: p.name,
      size: p.size,
      state: "uploaded",
      digest: `sha256:${p.sha256}`,
      browser_download_url: `/__dev/files/${p.name}`,
      download_count: 0,
    });
  }
}

const release: GhRelease = {
  tag_name: "degas-17.0-v0.0-demo",
  name: "crDroid 17.0 v0.0 demo for Xiaomi 14T",
  body: embedManifests("Demo release for trying the page.\n\n- Two builds, each in two parts\n- Not bootable", manifests),
  draft: false,
  prerelease: true,
  published_at: new Date().toISOString(),
  html_url: "https://github.com/local/dev/releases/tag/degas-17.0-v0.0-demo",
  assets,
};
writeFileSync(join(releases, "demo.json"), JSON.stringify(release, null, 2));
console.log(`demo release written to ${releases}; parts in ${files}`);
