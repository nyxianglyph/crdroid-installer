// Published builds come from GitHub releases. tools/publish.ts writes the
// manifest of every zip into the release notes as a hidden HTML comment; the
// page reads the notes and the asset list through the GitHub API.
//
// Only the owners of the configured repositories can create releases there,
// so only their builds show up, and the installer refuses any zip whose
// images do not hash to what a release manifest says.

import { getDevice } from "./devices";
import { type ReleaseManifest, validateManifest } from "./manifest";

const MARK = "crdroid-flasher";
const BLOCK_RE = new RegExp(`<!--\\s*${MARK}\\s+v1\\s*\\n([\\s\\S]*?)\\n\\s*-->`, "g");

/** Release notes with the manifests appended as a comment GitHub does not render. */
export function embedManifests(notes: string, manifests: ReleaseManifest[]): string {
  // "--" can only occur inside JSON strings; escaping it keeps the comment closed
  const json = JSON.stringify({ manifests }).replace(/--/g, "-\\u002d");
  return `${notes.trimEnd()}\n\n<!-- ${MARK} v1\n${json}\n-->\n`;
}

/** Splits release notes into the visible text and the embedded manifests. */
export function extractManifests(body: string): { notes: string; manifests: unknown[] } {
  const manifests: unknown[] = [];
  const notes = (body ?? "")
    .replace(BLOCK_RE, (_, json: string) => {
      try {
        const v = JSON.parse(json) as { manifests?: unknown[] };
        if (Array.isArray(v.manifests)) manifests.push(...v.manifests);
      } catch {
        /* a broken block is the same as none */
      }
      return "";
    })
    .trim();
  return { notes, manifests };
}

/** The fields of the GitHub REST API this page uses. */
export interface GhAsset {
  name: string;
  size: number;
  state?: string;
  /** "sha256:<hex>", set by GitHub for assets uploaded since mid 2025 */
  digest?: string | null;
  browser_download_url: string;
  download_count: number;
}

export interface GhRelease {
  tag_name: string;
  name: string | null;
  body: string | null;
  draft: boolean;
  prerelease: boolean;
  published_at: string | null;
  html_url: string;
  assets: GhAsset[];
}

export interface PublishedPart {
  name: string;
  size: number;
  sha256: string;
  url: string;
  downloads: number;
}

export interface PublishedBuild {
  manifest: ReleaseManifest;
  repo: string;
  tag: string;
  title: string;
  releaseUrl: string;
  notes: string;
  prerelease: boolean;
  publishedAt: string;
  parts: PublishedPart[];
  /** Times the first part was downloaded: one per full download. */
  downloads: number;
  /** In the newest full release (not a pre-release) that has a build for this phone. */
  latest: boolean;
}

/**
 * Every installable build in a list of releases, newest first. A build is
 * left out, with a reason, when its manifest is not valid or its files are
 * not all uploaded with the sizes and hashes the manifest gives.
 */
export function buildsFromReleases(repo: string, releases: GhRelease[]): { builds: PublishedBuild[]; skipped: string[] } {
  const builds: PublishedBuild[] = [];
  const skipped: string[] = [];
  const ids = new Set<string>();
  for (const r of releases) {
    if (r.draft || !r.published_at) continue;
    const { notes, manifests } = extractManifests(r.body ?? "");
    for (const raw of manifests) {
      const m = raw as ReleaseManifest;
      const where = `${repo} ${r.tag_name} ${m?.zip?.name ?? "?"}`;
      try {
        // a published build always carries hashes
        if (m?.unverified !== undefined) throw new Error("a published build cannot be unverified");
        validateManifest(m);
      } catch (e) {
        skipped.push(`${where}: ${(e as Error).message}`);
        continue;
      }
      if (ids.has(m.id)) {
        skipped.push(`${where}: build id ${m.id} is used twice`);
        continue;
      }
      const parts: PublishedPart[] = [];
      let problem = "";
      for (const p of m.zip.parts) {
        const a = r.assets.find((x) => x.name === p.name);
        if (!a || (a.state && a.state !== "uploaded")) {
          problem = `${p.name} is not uploaded`;
          break;
        }
        if (a.size !== p.size) {
          problem = `${p.name} is ${a.size} bytes, the manifest says ${p.size}`;
          break;
        }
        if (a.digest && a.digest.toLowerCase() !== `sha256:${p.sha256}`) {
          problem = `${p.name} has a different SHA-256 than the manifest`;
          break;
        }
        parts.push({ name: p.name, size: p.size, sha256: p.sha256, url: a.browser_download_url, downloads: a.download_count });
      }
      if (problem) {
        skipped.push(`${where}: ${problem}`);
        continue;
      }
      ids.add(m.id);
      builds.push({
        manifest: m,
        repo,
        tag: r.tag_name,
        title: r.name || r.tag_name,
        releaseUrl: r.html_url,
        notes,
        prerelease: r.prerelease,
        publishedAt: r.published_at,
        parts,
        downloads: parts[0]?.downloads ?? 0,
        latest: false,
      });
    }
  }
  return { builds: sortAndMarkLatest(builds), skipped };
}

/** Newest first; marks the builds of the newest full release per phone. */
export function sortAndMarkLatest(builds: PublishedBuild[]): PublishedBuild[] {
  const out = [...builds].sort(
    (a, b) => b.publishedAt.localeCompare(a.publishedAt) || b.manifest.date.localeCompare(a.manifest.date),
  );
  const latestTag = new Map<string, string>();
  for (const b of out) {
    if (b.prerelease || !getDevice(b.manifest.device)) continue;
    const key = b.manifest.device;
    if (!latestTag.has(key)) latestTag.set(key, `${b.repo}@${b.tag}`);
    b.latest = latestTag.get(key) === `${b.repo}@${b.tag}`;
  }
  return out;
}

const PART_NAME = /^crDroid-.+\.zip(\.\d{3})?$/i;

/** The name without the " (1)" a browser adds when the file already exists. */
const plainName = (n: string) => n.replace(/ \(\d+\)(?=(\.[^.]*)?$)/, "");

/**
 * Puts picked files in part order. `byPart[i]` is the file found for part i;
 * `ordered` is null while parts are missing. A single file with the size of
 * the whole zip (the parts joined by hand) is taken as the zip itself.
 */
export function matchParts<F extends { name: string; size: number }>(
  m: ReleaseManifest,
  files: F[],
): { ordered: F[] | null; byPart: Array<F | undefined>; missing: string[]; whole: F | null; unknown: F[] } {
  const whole = (m.zip.parts.length > 1 && files.find((f) => f.size === m.zip.size)) || null;
  const used = new Set<F>();
  const byPart: Array<F | undefined> = [];
  const missing: string[] = [];
  for (const p of m.zip.parts) {
    const same = files.filter((f) => !used.has(f) && f !== whole && f.size === p.size);
    // Every part but the last has the same size in every build, so the name
    // decides. A browser saves a second copy as "x.zip (1).001"; that still
    // counts. A file renamed to something else is taken by size and number
    // suffix, unless its name is that of a part of another build.
    const suffix = /\.(\d{3})$/.exec(p.name)?.[1];
    const f =
      same.find((x) => plainName(x.name) === p.name) ??
      same.find((x) => !PART_NAME.test(plainName(x.name)) && (!suffix || x.name.endsWith(`.${suffix}`)));
    if (f) used.add(f);
    else missing.push(p.name);
    byPart.push(f);
  }
  const unknown = files.filter((f) => !used.has(f) && f !== whole);
  if (whole) return { ordered: [whole], byPart: m.zip.parts.map(() => whole), missing: [], whole, unknown };
  return { ordered: missing.length ? null : (byPart as F[]), byPart, missing, whole: null, unknown };
}
