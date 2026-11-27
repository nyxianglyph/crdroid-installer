// Publishes release zips as a GitHub release the installer page can read.
//
//   npm run release -- --repo owner/name [options] <zip> [<zip> ...]
//
// Options:
//   --tag <tag>          release tag (default: <device>-<android>.0-v<version>-<yyyymmdd>)
//   --title <text>       release title (default: crDroid <android>.0 v<version> for <phone>)
//   --notes <file>       changelog in Markdown, shown on GitHub and on the page
//   --prerelease         mark as pre-release: listed, but never as the newest build
//   --firmware <text>    stock firmware the build is made for (default: from core/devices.ts)
//   --work-dir <dir>     where one part at a time is written before upload (default: next to the zip)
//   --dry-run            run the checks and write the notes, upload nothing
//   --out <dir>          dry run: where to write <tag>.md and <tag>.json (default: dev/releases)
//
// Zips of 2000 MiB or more are uploaded in parts (<zip>.001, <zip>.002, ...),
// because GitHub refuses release assets of 2 GiB. The release is created as a
// draft, so the page does not list it before every part is uploaded; a run
// that stopped half way continues with the parts that are missing.

import { spawnSync } from "node:child_process";
import { createReadStream, createWriteStream, mkdirSync, mkdtempSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { getDevice } from "../core/devices";
import { type GhRelease, embedManifests, extractManifests } from "../core/github";
import type { ReleaseManifest } from "../core/manifest";
import { CheckError, PART_SIZE, checkZip, partLayout } from "./check-zip";

interface Args {
  repo?: string;
  tag?: string;
  title?: string;
  notes?: string;
  prerelease: boolean;
  firmware?: string;
  workDir?: string;
  dryRun: boolean;
  out: string;
  partSize: number;
  zips: string[];
}

function parseArgs(argv: string[]): Args {
  const a: Args = { prerelease: false, dryRun: false, out: "dev/releases", partSize: PART_SIZE, zips: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]!;
    const v = () => {
      const x = argv[++i];
      if (x === undefined) die(`${k} needs a value`);
      return x;
    };
    if (k === "--repo") a.repo = v();
    else if (k === "--tag") a.tag = v();
    else if (k === "--title") a.title = v();
    else if (k === "--notes") a.notes = v();
    else if (k === "--prerelease") a.prerelease = true;
    else if (k === "--firmware") a.firmware = v();
    else if (k === "--work-dir") a.workDir = v();
    else if (k === "--dry-run") a.dryRun = true;
    else if (k === "--out") a.out = v();
    else if (k === "--part-size") a.partSize = Number(v()); // for tests with small zips
    else if (k === "-h" || k === "--help") {
      console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("//")).map((l) => l.slice(3)).join("\n"));
      process.exit(0);
    } else if (k.startsWith("--")) die(`unknown option ${k}`);
    else a.zips.push(resolve(k));
  }
  if (!a.zips.length) die("no zip given (see --help)");
  if (!a.dryRun && !a.repo) die("--repo owner/name is needed");
  if (a.repo && !/^[\w.-]+\/[\w.-]+$/.test(a.repo)) die(`--repo must look like owner/name`);
  if (!Number.isSafeInteger(a.partSize) || a.partSize < 1 << 20 || a.partSize > PART_SIZE) die("bad --part-size");
  return a;
}

function die(msg: string): never {
  console.error(`error: ${msg}`);
  process.exit(1);
}

/** An error that still runs the cleanup in finally blocks. */
function fail(msg: string): never {
  throw new Error(msg);
}

/** GitHub lists a new draft a moment after creating it. */
function waitForRelease(repo: string, tag: string): GhRelease {
  for (let i = 0; i < 15; i++) {
    const r = releaseByTag(repo, tag);
    if (r) return r;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
  }
  fail("the draft release did not show up");
}

function gh(args: string[], opts: { quiet?: boolean } = {}): string {
  const r = spawnSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", opts.quiet ? "pipe" : "inherit"] });
  if (r.error) die(`gh could not be started: ${r.error.message}`);
  if (r.status !== 0) throw new Error((r.stderr || "").trim() || `gh ${args[0]} failed`);
  return r.stdout;
}

function releaseByTag(repo: string, tag: string): GhRelease | null {
  // drafts have no tag yet, so look through the list (it includes drafts for
  // the owner); the newest 100 are enough, and older gh has no --slurp
  const list = JSON.parse(gh(["api", `repos/${repo}/releases?per_page=100`], { quiet: true })) as GhRelease[];
  return list.find((r) => r.tag_name === tag) ?? null;
}

async function main() {
  const a = parseArgs(process.argv.slice(2));

  const manifests: ReleaseManifest[] = [];
  for (const z of a.zips) {
    try {
      manifests.push(await checkZip(z, { firmware: a.firmware, partSize: a.partSize, log: (l) => console.log(l) }));
    } catch (e) {
      die(e instanceof CheckError || e instanceof Error ? e.message : String(e));
    }
  }
  const first = manifests[0]!;
  const devices = [...new Set(manifests.map((m) => m.device))];
  const phone = devices.map((d) => getDevice(d)!.name).join(" and ");
  const tag = a.tag ?? `${devices.join("-")}-${first.android}.0-v${first.version}-${first.date.replace(/-/g, "")}`;
  const title = a.title ?? `${first.rom} ${first.android}.0 v${first.version} for ${phone}`;
  const notes = a.notes ? readFileSync(a.notes, "utf8") : "";
  const body = embedManifests(notes, manifests);
  if (new Set(manifests.map((m) => m.id)).size !== manifests.length) die("two zips with the same build id");

  if (a.dryRun) {
    const out = resolve(a.out);
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, `${tag}.md`), body);
    // the release as the GitHub API would return it, for the local dev page
    const repo = a.repo ?? "local/dev";
    const release: GhRelease = {
      tag_name: tag,
      name: title,
      body,
      draft: false,
      prerelease: a.prerelease,
      published_at: new Date().toISOString(),
      html_url: `https://github.com/${repo}/releases/tag/${tag}`,
      assets: manifests.flatMap((m) =>
        m.zip.parts.map((p) => ({
          name: p.name,
          size: p.size,
          state: "uploaded",
          digest: `sha256:${p.sha256}`,
          browser_download_url: `https://github.com/${repo}/releases/download/${tag}/${p.name}`,
          download_count: 0,
        })),
      ),
    };
    writeFileSync(join(out, `${tag}.json`), JSON.stringify(release, null, 2));
    console.log(`\ndry run: nothing uploaded. Notes: ${join(out, `${tag}.md`)}`);
    return;
  }

  const repo = a.repo!;
  gh(["auth", "status"], { quiet: true });
  let rel = releaseByTag(repo, tag);
  if (rel && !rel.draft) die(`release ${tag} is already published. Make it a draft first (gh release edit ${tag} --draft) to change it.`);
  const notesFile = join(mkdtempSync(join(resolve(a.workDir ?? dirname(a.zips[0]!)), ".wf-notes-")), "notes.md");
  writeFileSync(notesFile, body);
  try {
    if (!rel) {
      console.log(`\ncreating draft release ${tag} in ${repo}`);
      gh(["release", "create", tag, "--repo", repo, "--draft", "--title", title, "--notes-file", notesFile, ...(a.prerelease ? ["--prerelease"] : [])]);
    } else {
      console.log(`\ncontinuing draft release ${tag} in ${repo}`);
      gh(["release", "edit", tag, "--repo", repo, "--title", title, "--notes-file", notesFile, `--prerelease=${a.prerelease}`]);
    }
    rel = waitForRelease(repo, tag);

    for (let i = 0; i < manifests.length; i++) {
      const m = manifests[i]!;
      const zip = a.zips[i]!;
      const layout = partLayout(m.zip.name, m.zip.size, a.partSize);
      for (const [j, p] of m.zip.parts.entries()) {
        const have = rel.assets.find((x) => x.name === p.name);
        if (have && have.size === p.size && (!have.digest || have.digest === `sha256:${p.sha256}`) && (!have.state || have.state === "uploaded")) {
          console.log(`  ${p.name}: already uploaded`);
          continue;
        }
        if (have) gh(["release", "delete-asset", tag, p.name, "--repo", repo, "--yes"]);
        const range = layout[j]!;
        if (layout.length === 1) {
          console.log(`  uploading ${p.name} (${(p.size / 1e9).toFixed(2)} GB)`);
          gh(["release", "upload", tag, zip, "--repo", repo]);
          continue;
        }
        const work = resolve(a.workDir ?? dirname(zip));
        const fs = statfsSync(work);
        if (fs.bavail * fs.bsize < p.size + 256e6) fail(`not enough free space in ${work} for ${p.name} (${(p.size / 1e9).toFixed(2)} GB)`);
        const dir = mkdtempSync(join(work, ".wf-part-"));
        const file = join(dir, p.name);
        try {
          console.log(`  writing ${p.name}`);
          await pipeline(createReadStream(zip, { start: range.offset, end: range.offset + range.size - 1 }), createWriteStream(file));
          console.log(`  uploading ${p.name} (${(p.size / 1e9).toFixed(2)} GB)`);
          gh(["release", "upload", tag, file, "--repo", repo]);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    }

    // GitHub hashes every asset; compare with the manifests before publishing
    rel = releaseByTag(repo, tag)!;
    const embedded = extractManifests(rel.body ?? "").manifests as ReleaseManifest[];
    if (embedded.length !== manifests.length) fail("the release notes on GitHub do not carry the manifests");
    for (const m of manifests) {
      for (const p of m.zip.parts) {
        const x = rel.assets.find((y) => y.name === p.name);
        if (!x || x.size !== p.size) fail(`${p.name} is missing or has the wrong size on GitHub; run again`);
        if (x.digest && x.digest !== `sha256:${p.sha256}`) fail(`${p.name} on GitHub has a different SHA-256; run again`);
      }
    }
    gh(["release", "edit", tag, "--repo", repo, "--draft=false"]);
    console.log(`\npublished: ${releaseByTag(repo, tag)?.html_url ?? tag}`);
  } finally {
    rmSync(dirname(notesFile), { recursive: true, force: true });
  }
}

main().catch((e) => die(e instanceof Error ? e.message : String(e)));
