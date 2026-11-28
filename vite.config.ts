import { defineConfig, loadEnv, type Plugin } from "vite";
import preact from "@preact/preset-vite";
import { createReadStream, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";

/**
 * Dev server only: answers like the GitHub releases API from the files that
 * "npm run release -- --dry-run" and "npm run demo" write under dev/, and
 * serves the demo parts so the page can be tried without GitHub. Also used
 * by "vite preview", to try the production build the same way.
 */
function devReleases(): Plugin {
  const dir = resolve(__dirname, "dev");
  return {
    name: "dev-releases",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use(handler);
    },
    configurePreviewServer(server) {
      server.middlewares.use(handler);
    },
  };
  function handler(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, next: () => void) {
    {
      {
        const url = (req.url ?? "").split("?")[0]!;
        if (/^\/__gh\/repos\/[\w.-]+\/[\w.-]+\/releases$/.test(url)) {
          const rd = join(dir, "releases");
          const list = existsSync(rd)
            ? readdirSync(rd)
                .filter((f) => f.endsWith(".json"))
                .map((f) => JSON.parse(readFileSync(join(rd, f), "utf8")))
                .sort((a, b) => String(b.published_at).localeCompare(String(a.published_at)))
            : [];
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify(list));
          return;
        }
        const m = /^\/__dev\/files\/([^/]+)$/.exec(url);
        if (m) {
          const f = join(dir, "files", basename(decodeURIComponent(m[1]!)));
          if (!existsSync(f)) {
            res.statusCode = 404;
            res.end();
            return;
          }
          res.setHeader("Content-Length", String(statSync(f).size));
          res.setHeader("Content-Disposition", `attachment; filename="${basename(f)}"`);
          createReadStream(f).pipe(res);
          return;
        }
        next();
      }
    }
  }
}

/**
 * Built page only: GitHub Pages cannot send headers, so the policy goes into
 * a meta tag. hash-wasm needs wasm-unsafe-eval; the only other origins the
 * page talks to are the GitHub API, the download proxy and the support relay.
 */
function csp(api: string, proxy: string, relay: string): Plugin {
  const origins = [api, proxy].filter((x) => x.startsWith("http")).map((x) => new URL(x).origin);
  // remote support relay: same Worker as the proxy unless set apart
  const ws = relay || proxy.replace(/^http/, "ws");
  if (ws.startsWith("ws")) origins.push(new URL(ws).origin);
  const policy = [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    ["connect-src 'self'", ...origins].join(" "),
    "worker-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
  return {
    name: "csp-meta",
    apply: "build",
    transformIndexHtml: () => [{ tag: "meta", attrs: { "http-equiv": "Content-Security-Policy", content: policy }, injectTo: "head-prepend" }],
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, __dirname, "VITE_");
  const api = env.VITE_GITHUB_API || "https://api.github.com";
  return {
    root: "web",
    envDir: __dirname,
    base: env.VITE_BASE || "/",
    publicDir: "public",
    plugins: [preact(), devReleases(), csp(api, env.VITE_ASSET_PROXY || "", env.VITE_REMOTE_RELAY || "")],
    build: {
      outDir: "../dist-web",
      emptyOutDir: true,
      target: "chrome110",
      rollupOptions: {
        input: { main: resolve(__dirname, "web/index.html") },
        // GitHub Pages lets browsers keep index.html for 10 minutes and a
        // deploy replaces every file. With hashed names an index.html from
        // before a deploy points at files that are gone and the page stays
        // blank; with fixed names it loads the files that are there now.
        output: {
          entryFileNames: "assets/[name].js",
          chunkFileNames: "assets/[name].js",
          assetFileNames: "assets/[name][extname]",
        },
      },
    },
    server: { port: 5173 },
    test: { root: ".", include: ["tests/**/*.test.ts"], testTimeout: 600000 },
  } as any;
});
