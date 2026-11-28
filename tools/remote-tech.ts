// Technician side of remote support. Joins the relay with a fresh ID and
// serves the tester's phone on a local TCP port in the adbd TCP protocol, so
// `adb connect 127.0.0.1:<port>` makes it a normal adb device here.
//
//   npm run tech -- [--port 7100] [--relay wss://...] [--id XXXX-XXXX] [--no-adb]
//
// The relay only lets in technicians with its password: REMOTE_PASSWORD from
// the environment, else ~/.config/crdroid-installer/tech-password, else typed
// in when asked.
//
// The bytes are not looked at here; the tester's page reads the headers and
// refuses the services that leave Android or change partitions.

import { spawn, spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { type Socket, createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { ID_ALPHABET, formatId, normalizeId } from "../core/adb-relay";

const DEFAULT_RELAY = "wss://crdroid-files.nyxianglyph.workers.dev";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

function die(msg: string): never {
  console.error(msg);
  process.exit(1);
}

const port = Number(arg("port") ?? 7100);
if (!Number.isInteger(port) || port < 1024 || port > 65535) die("--port must be 1024-65535");
const relay = (arg("relay") ?? process.env.REMOTE_RELAY ?? DEFAULT_RELAY).replace(/\/+$/, "");
const id = arg("id") ? normalizeId(arg("id")!) : Array.from({ length: 8 }, () => ID_ALPHABET[randomInt(ID_ALPHABET.length)]).join("");
if (!id) die("--id must look like ABCD-2345");
const useAdb = !flag("no-adb") && spawnSync("adb", ["version"], { stdio: "ignore" }).status === 0;
const target = `127.0.0.1:${port}`;

const time = () => new Date().toTimeString().slice(0, 8);
const say = (s: string) => console.log(`${time()}  ${s}`);

let phone = false; // the tester's page has the phone's ADB interface open
let tcp: Socket | null = null;

function adb(...args: string[]) {
  if (!useAdb) return;
  const p = spawn("adb", args, { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  p.on("close", () => out.trim() && say(`adb ${args.join(" ")}: ${out.trim()}`));
}

function dropTcp() {
  if (!tcp) return;
  tcp.destroy();
  tcp = null;
  adb("disconnect", target);
}

async function password(): Promise<string> {
  if (process.env.REMOTE_PASSWORD) return process.env.REMOTE_PASSWORD;
  const file = join(homedir(), ".config", "crdroid-installer", "tech-password");
  if (existsSync(file)) return readFileSync(file, "utf8").trim();
  if (!process.stdin.isTTY) die("set REMOTE_PASSWORD or run this in a terminal");
  process.stdout.write("Technician password: ");
  const stdin = process.stdin;
  stdin.setRawMode(true);
  stdin.resume();
  let pw = "";
  return new Promise((ok) => {
    const on = (b: Buffer) => {
      for (const c of b.toString("utf8")) {
        if (c === "\r" || c === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", on);
          process.stdout.write("\n");
          return ok(pw);
        }
        if (c === "\u0003") process.exit(130);
        if (c === "\u007f" || c === "\b") pw = pw.slice(0, -1);
        else pw += c;
      }
    };
    stdin.on("data", on);
  });
}

const secret = await password();
// Node's WebSocket takes headers as an extension of the standard constructor
const ws = new (WebSocket as unknown as new (url: string, init: object) => WebSocket)(`${relay}/remote/${id}?role=tech`, {
  headers: { Authorization: `Bearer ${secret}` },
});
ws.binaryType = "arraybuffer";
let opened = false;
const control = (m: object) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(m));

ws.onopen = () => {
  opened = true;
  console.log("");
  console.log(`  Technician ID   ${formatId(id)}`);
  console.log(`  Give this ID to the tester. They open the installer page, choose Remote support,`);
  console.log(`  enter it and connect the phone.`);
  console.log("");
  say(`waiting for the tester (relay ${new URL(relay).host})`);
  setInterval(() => ws.readyState === WebSocket.OPEN && ws.send("ping"), 30000).unref();
};

ws.onmessage = (e) => {
  if (typeof e.data !== "string") {
    if (tcp) tcp.write(new Uint8Array(e.data as ArrayBuffer));
    return;
  }
  if (e.data === "pong") return;
  let m: { type?: string; role?: string; present?: boolean; state?: string; name?: string; text?: string };
  try {
    m = JSON.parse(e.data);
  } catch {
    return;
  }
  if (m.type === "peer" && m.role === "tester") {
    say(m.present ? "tester joined" : "tester left");
    if (!m.present) {
      phone = false;
      dropTcp();
    }
  } else if (m.type === "usb") {
    if (m.state === "connected") {
      phone = true;
      say(`phone connected: ${m.name ?? "Android device"}`);
      if (useAdb) {
        say(`running adb connect ${target}; accept "Allow USB debugging" on the phone if it asks`);
        adb("connect", target);
      } else say(`run: adb connect ${target}`);
    } else {
      phone = false;
      say(m.state === "gone" ? "phone disconnected (restart or cable), waiting for it" : "phone link reset");
      dropTcp();
    }
  } else if (m.type === "log" && m.text) {
    say(`tester page: ${m.text}`);
  }
};

ws.onclose = (e) => {
  if (!opened) die("the relay refused the connection: wrong technician password, or the relay is not reachable");
  say(`relay closed: ${e.reason || e.code}`);
  dropTcp();
  process.exit(e.code === 1000 ? 0 : 2);
};
ws.onerror = () => {};

const server = createServer((s) => {
  if (tcp || !phone) {
    // one adb connection at a time, and only while the phone is there
    s.destroy();
    return;
  }
  tcp = s;
  s.setNoDelay(true);
  say("adb connected to the local port");
  s.on("data", (d) => ws.readyState === WebSocket.OPEN && ws.send(d));
  s.on("close", () => {
    if (tcp !== s) return;
    tcp = null;
    say("adb disconnected from the local port");
    control({ type: "adb", state: "closed" });
  });
  s.on("error", () => {});
});
server.on("error", (e) => die(`cannot listen on ${target}: ${(e as Error).message}`));
server.listen(port, "127.0.0.1");

process.on("SIGINT", () => {
  dropTcp();
  ws.close(1000, "technician ended the session");
  setTimeout(() => process.exit(0), 300);
});
