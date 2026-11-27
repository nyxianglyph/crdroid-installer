// Passes the GitHub release files of the allowed repositories through with
// CORS headers, so the installer page can download them itself. GitHub sends
// no CORS headers for release files, so a page cannot read them directly.
//
// Only GET/HEAD of /<owner>/<repo>/releases/download/<tag>/<file> for the
// repositories in ALLOWED_REPOS. Browsers are only answered for the origins
// in ALLOWED_ORIGINS. Nothing is stored or cached here.

const PASS_HEADERS = ["Content-Length", "Content-Range", "Accept-Ranges", "Content-Type", "ETag", "Last-Modified"];
const PATH = /^\/([\w.-]+)\/([\w.-]+)\/releases\/download\/([^/]+)\/([^/]+)$/;

const list = (v) =>
  String(v || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");
    const origins = list(env.ALLOWED_ORIGINS);
    if (origin && !origins.includes(origin.toLowerCase())) return new Response("origin not allowed", { status: 403 });

    const cors = new Headers({
      "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
      "Access-Control-Allow-Headers": "Range",
      "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, ETag",
      "Access-Control-Max-Age": "86400",
      Vary: "Origin",
    });
    if (origin) cors.set("Access-Control-Allow-Origin", origin);
    const reply = (status, text) => new Response(text, { status, headers: cors });

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "GET" && request.method !== "HEAD") return reply(405, "method not allowed");

    const url = new URL(request.url);
    const m = PATH.exec(url.pathname);
    if (!m || !list(env.ALLOWED_REPOS).includes(`${m[1]}/${m[2]}`.toLowerCase())) return reply(404, "not found");

    const range = request.headers.get("Range");
    if (range && !/^bytes=\d+-\d*$/.test(range)) return reply(416, "one byte range only");

    const upstream = await fetch(`https://github.com${url.pathname}`, {
      method: request.method,
      headers: range ? { Range: range } : {},
      redirect: "follow",
    });
    if (upstream.status !== 200 && upstream.status !== 206) {
      return reply(upstream.status === 404 ? 404 : 502, `github answered ${upstream.status}`);
    }
    const headers = new Headers(cors);
    for (const k of PASS_HEADERS) {
      const v = upstream.headers.get(k);
      if (v) headers.set(k, v);
    }
    headers.set("Cache-Control", "no-store");
    return new Response(upstream.body, { status: upstream.status, headers });
  },
};
