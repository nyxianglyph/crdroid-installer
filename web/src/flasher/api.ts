import { DEVICES, type InstallMode } from "../../../core/devices";
import { type GhRelease, type PublishedBuild, type PublishedPart, buildsFromReleases, sortAndMarkLatest } from "../../../core/github";
import { type ReleaseManifest, allowedModes } from "../../../core/manifest";

export interface ReleaseSummary {
  id: string;
  device: string;
  rom: string;
  android: string;
  version: string;
  channel: string;
  variant: string;
  date: string;
  firmware: string;
  changelog: string;
  size: number;
  imageBytes: number;
  latest: boolean;
  modes: InstallMode[];
  fileName: string;
  prerelease: boolean;
  releaseUrl: string;
  title: string;
  parts: PublishedPart[];
  downloads: number;
  manifest: ReleaseManifest;
}

export interface DeviceSummary {
  codename: string;
  name: string;
  firmware: string;
  testing: boolean;
  /** Takes a zip the user built, unchecked (see DeviceProfile.ownBuilds). */
  ownBuilds: boolean;
  modes: InstallMode[];
  releases: ReleaseSummary[];
}

/** GitHub repositories whose releases are listed, from the build ("owner/name,owner/name"). */
export const RELEASE_REPOS = String(import.meta.env.VITE_RELEASE_REPOS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter((s) => /^[\w.-]+\/[\w.-]+$/.test(s));
const API = String(import.meta.env.VITE_GITHUB_API || "https://api.github.com").replace(/\/+$/, "");
/** CORS proxy in front of the GitHub release files (cf-worker/), if this build has one. */
const ASSET_PROXY = String(import.meta.env.VITE_ASSET_PROXY ?? "").replace(/\/+$/, "");

/**
 * Where the page itself can fetch a release file: through the proxy for
 * GitHub files, as is for files of this site (development). Null when the
 * browser would refuse to read it (GitHub sends no CORS headers).
 */
export function downloadUrl(url: string): string | null {
  const u = new URL(url, location.href);
  if (u.origin === location.origin) return u.href;
  if (u.hostname === "github.com" && ASSET_PROXY) return `${ASSET_PROXY}${u.pathname}`;
  return null;
}

async function releasesOf(repo: string): Promise<GhRelease[]> {
  // The browser cache revalidates with the ETag GitHub sends; a 304 does not
  // count against the limit of 60 requests an hour per address.
  const r = await fetch(`${API}/repos/${repo}/releases?per_page=100`, {
    headers: { Accept: "application/vnd.github+json" },
  });
  if (r.status === 403 || r.status === 429) {
    const reset = Number(r.headers.get("x-ratelimit-reset"));
    const mins = reset ? Math.max(1, Math.ceil((reset * 1000 - Date.now()) / 60000)) : 0;
    throw new Error(
      `GitHub allows a limited number of requests per hour from your network and that limit is used up.${mins ? ` Try again in ${mins} min.` : " Try again later."}`,
    );
  }
  if (r.status === 404) throw new Error(`The release repository ${repo} does not exist or is private.`);
  if (!r.ok) throw new Error(`GitHub answered ${r.status} for ${repo}.`);
  return (await r.json()) as GhRelease[];
}

function summary(b: PublishedBuild): ReleaseSummary {
  const m = b.manifest;
  return {
    id: m.id,
    device: m.device,
    rom: m.rom,
    android: m.android,
    version: m.version,
    channel: m.channel,
    variant: m.variant,
    date: m.date,
    firmware: m.firmware,
    changelog: b.notes,
    size: m.zip.size,
    imageBytes: m.images.reduce((a, i) => a + i.size, 0),
    latest: b.latest,
    modes: allowedModes(m),
    fileName: m.zip.name,
    prerelease: b.prerelease,
    releaseUrl: b.releaseUrl,
    title: b.title,
    parts: b.parts,
    downloads: b.downloads,
    manifest: m,
  };
}

let loaded: ReleaseSummary[] = [];

export const api = {
  async devices(): Promise<DeviceSummary[]> {
    if (!RELEASE_REPOS.length) throw new Error("This copy of the page was built without a release repository.");
    const all: PublishedBuild[] = [];
    for (const repo of RELEASE_REPOS) {
      const { builds, skipped } = buildsFromReleases(repo, await releasesOf(repo));
      for (const s of skipped) console.warn(`not listed: ${s}`);
      all.push(...builds);
    }
    loaded = sortAndMarkLatest(all).map(summary);
    return Object.values(DEVICES).map((d) => ({
      codename: d.codename,
      name: d.name,
      firmware: d.firmware,
      testing: d.testing,
      ownBuilds: d.ownBuilds,
      modes: [...d.modes],
      releases: loaded.filter((r) => r.device === d.codename),
    }));
  },
  async manifest(id: string): Promise<ReleaseManifest> {
    const r = loaded.find((x) => x.id === id);
    if (!r) throw new Error("That build is no longer published.");
    return r.manifest;
  },
  async manifests(device: string): Promise<ReleaseManifest[]> {
    return loaded.filter((r) => r.device === device).map((r) => r.manifest);
  },
  release: (id: string) => loaded.find((x) => x.id === id) ?? null,
};

export function formatBytes(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e8 ? 0 : 1)} MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)} KB`;
  return `${n} B`;
}

export function formatDate(iso: string): string {
  const d = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
}

export function formatDuration(s: number): string {
  if (!Number.isFinite(s) || s < 0) return "";
  if (s < 60) return `${Math.max(1, Math.round(s))} s`;
  const m = Math.floor(s / 60);
  const r = Math.round(s % 60);
  return m < 60 ? `${m} min ${r.toString().padStart(2, "0")} s` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

export const variantName = (v: string) => (v === "gapps" ? "GApps" : v === "vanilla" ? "Vanilla" : v);
export const channelName = (c: string) => c.charAt(0).toUpperCase() + c.slice(1);
