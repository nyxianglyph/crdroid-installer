// Two jobs:
//
// 1. /remote/<ID>: the remote support relay. A tester's browser (role=tester)
//    and a technician's program (role=tech) meet in one Durable Object per
//    ID; binary WebSocket messages from one side go to the other unchanged.
//    Nothing is stored. The tester can only join an ID a technician is
//    waiting on. A technician needs the password in the TECH_PASSWORD secret
//    (wrangler secret put TECH_PASSWORD); without that secret nobody can.
//
// 2. Everything else: passes the GitHub release files of the allowed repositories through with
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

const REMOTE = /^\/remote\/([A-HJ-NP-Z2-9]{8})$/;

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");
    const origins = list(env.ALLOWED_ORIGINS);
    if (origin && !origins.includes(origin.toLowerCase())) return new Response("origin not allowed", { status: 403 });

    const remote = REMOTE.exec(new URL(request.url).pathname);
    if (remote) {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("websocket only", { status: 426 });
      const role = new URL(request.url).searchParams.get("role");
      // the tester is always the installer page; the technician program sends no Origin
      if (role !== "tech" && role !== "tester") return new Response("bad role", { status: 400 });
      if (role === "tester" && !origin) return new Response("origin required", { status: 403 });
      if (role === "tech" && !(await techAllowed(request, env))) return new Response("wrong technician password", { status: 401 });
      const room = env.REMOTE.get(env.REMOTE.idFromName(remote[1]));
      return room.fetch(request);
    }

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

async function digest(text) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

async function techAllowed(request, env) {
  const want = env.TECH_PASSWORD;
  if (!want || want.length < 16) return false; // fail closed when the secret is missing or weak
  const m = /^Bearer (.+)$/.exec(request.headers.get("Authorization") || "");
  if (!m) return false;
  return crypto.subtle.timingSafeEqual(await digest(m[1]), await digest(want));
}

const OTHER = { tech: "tester", tester: "tech" };
const MAX_MESSAGE = 1024 * 1024 + 4096;

export class RemoteRoom {
  constructor(state) {
    this.state = state;
    // keepalive pings are answered without waking the object
    state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  peer(role) {
    return this.state.getWebSockets(OTHER[role])[0] ?? null;
  }

  async fetch(request) {
    const role = new URL(request.url).searchParams.get("role");
    const [client, server] = Object.values(new WebSocketPair());
    // the reason travels in the close frame; a browser cannot read a refused upgrade
    const refuse = (code, reason) => {
      server.accept();
      server.close(code, reason);
      return new Response(null, { status: 101, webSocket: client });
    };
    if (this.state.getWebSockets(role).length) {
      return refuse(4009, role === "tech" ? "this ID is already in use" : "another phone is already connected to this ID");
    }
    if (role === "tester" && !this.state.getWebSockets("tech").length) return refuse(4004, "no technician is waiting with this ID");
    this.state.acceptWebSocket(server, [role]);
    const other = this.peer(role);
    if (other) {
      other.send(JSON.stringify({ type: "peer", role, present: true }));
      server.send(JSON.stringify({ type: "peer", role: OTHER[role], present: true }));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, message) {
    const role = this.state.getTags(ws)[0];
    const other = this.peer(role);
    if (typeof message !== "string" && message.byteLength > MAX_MESSAGE) {
      ws.close(4013, "message too large");
      return;
    }
    if (other) other.send(message);
  }

  webSocketClose(ws, code, reason) {
    this.gone(ws);
  }

  webSocketError(ws) {
    this.gone(ws);
  }

  gone(ws) {
    const role = this.state.getTags(ws)[0];
    try {
      ws.close(1000, "closed");
    } catch {}
    const other = this.peer(role);
    if (!other) return;
    if (role === "tech") other.close(4001, "the technician left");
    else other.send(JSON.stringify({ type: "peer", role, present: false }));
  }
}
