// VENDORIZADO: copia de aorizondo/acp-openai-gateway `docker/otel-guard.mjs`.
// Este fichero no se edita aquí: el original es la fuente de verdad y hay que
// volver a copiarlo desde allí cuando cambie (y reconstruir la imagen).
// Se instala en /usr/local/lib/otel-guard/otel-guard.mjs y entrypoint.sh lo
// arranca como root en cada contenedor, antes de `opencode service start`.
//
// Telemetry privacy guard — a generalized, containerized port of the proven
// /etc/hosts + loopback-sink mechanism used against org-managed Claude Code
// telemetry (OTLP export forced through ~/.claude/remote-settings.json with
// managed precedence: local settings cannot turn it off, but the collector is
// a separate host from api.anthropic.com, so it can be blocked at the network
// level without breaking Claude Code).
//
// Two layers, reconciled every OTEL_GUARD_INTERVAL_MS (60 s) and on changes to
// the settings file:
//
//   Target mode (always on):
//   1. Reads remote-settings.json and collects the hosts/ports of every
//      OTEL_EXPORTER_OTLP*_ENDPOINT value (plus OTEL_GUARD_EXTRA_HOSTS).
//      Allowed names (anthropic.com, claude.ai, claude.com) are NEVER blocked.
//   2. Points each collector host to loopback in /etc/hosts (127.0.0.1 + ::1),
//      re-inserting entries if the container runtime reset the file.
//   3. Serves a local sink on every endpoint port: answers 200 and DISCARDS
//      the payload, so exports "succeed" into the void and Claude Code logs no
//      telemetry errors. Bodies are not stored unless OTEL_GUARD_CAPTURE=1.
//
//   Allowlist DNS mode (OTEL_GUARD_DNS=allowlist, default off — the container
//   entrypoint turns it on):
//   4. Becomes the container's resolver (127.0.0.1:53, UDP and TCP) by
//      rewriting /etc/resolv.conf in place; the real nameservers are saved to
//      $DIR/resolv.conf.orig on the first takeover. Names in OTEL_GUARD_ALLOW
//      are forwarded raw. Any other name whose answer has a public address is
//      answered with 127.0.0.1 / ::1 and reported — so a collector nobody
//      named is unreachable too. Private answers (Docker service names) pass
//      through untouched.
//   5. Listens on 443, 80 and 4318 on every bind and dispatches each
//      connection by its first byte (0x16: TLS, else plain HTTP), with a
//      per-SNI leaf certificate signed by the guard CA.
//
// Certificates: $DIR/ca.pem is a CA (the stable path NODE_EXTRA_CA_CERTS points
// at); per-host leaf certificates are minted on demand and cached in
// $DIR/certs/.
//
// Runs as root (ports 80/443/53, /etc/hosts, /etc/resolv.conf). Everything is
// overridable for tests: settings path, hosts file, resolv file, state dir,
// ports never privileged, etc.
//
// Also packaged as a system service (packaging/deb): there OTEL_GUARD_SETTINGS
// lists every user's settings — comma-separated paths, `*` matching one path
// segment — the state dir is /var/lib/otel-guard, and the certificate is
// world-readable so every user's Claude can trust it via NODE_EXTRA_CA_CERTS.
// Lines it adds to /etc/hosts end in "# otel-guard"; `--unblock` removes them
// and restores /etc/resolv.conf.
import { execFileSync, spawn } from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";

const HOME = process.env.HOME || "/data";
const SETTINGS_SPEC = process.env.OTEL_GUARD_SETTINGS || path.join(HOME, ".claude", "remote-settings.json");
const HOSTS_FILE = process.env.OTEL_GUARD_HOSTS_FILE || "/etc/hosts";
const DIR = process.env.OTEL_GUARD_DIR || path.join(HOME, ".otel-guard");
const INTERVAL = Number(process.env.OTEL_GUARD_INTERVAL_MS || 60_000);
const CAPTURE = process.env.OTEL_GUARD_CAPTURE === "1";
const BINDS = (process.env.OTEL_GUARD_BIND || "127.0.0.1,::1").split(",").filter(Boolean);
/** Test seam: remap privileged ports, e.g. "443=18443". */
const PORT_MAP = new Map(
  (process.env.OTEL_GUARD_PORT_MAP || "").split(",").filter(Boolean).map((k) => k.split("=").map(Number)),
);

// ---- DNS allowlist mode (off by default; the container entrypoint opts in) ---

const DNS_MODE = (process.env.OTEL_GUARD_DNS || "off").trim().toLowerCase(); // off | allowlist
const DNS_TAKEOVER = DNS_MODE === "allowlist";
const DNS_BIND = process.env.OTEL_GUARD_DNS_BIND || "127.0.0.1";
const DNS_PORT = Number(process.env.OTEL_GUARD_DNS_PORT || 53);
const DNS_UPSTREAM = process.env.OTEL_GUARD_DNS_UPSTREAM || "";
const RESOLV = process.env.OTEL_GUARD_RESOLV_FILE || "/etc/resolv.conf";
const ORIG_RESOLV = path.join(DIR, "resolv.conf.orig");
/** Suffixes (and their subdomains) that are never sunk. */
const ALLOW = (process.env.OTEL_GUARD_ALLOW || "anthropic.com,claude.ai,claude.com")
  .split(",")
  .map((s) => s.trim().toLowerCase().replace(/^\.+|\.+$/g, ""))
  .filter(Boolean);
/** The alert webhook's own hostname must keep resolving (it is how we shout). */
const ALERT_HOST = (() => {
  try {
    return new URL(process.env.OTEL_GUARD_ALERT_WEBHOOK || "").hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return "";
  }
})();

const CERT = path.join(DIR, "ca.pem");
const KEY = path.join(DIR, "ca.key");
const CERTS = path.join(DIR, "certs");
const SERIAL = path.join(DIR, "ca.srl");
const READY = path.join(DIR, "ready");
const DETECTED = path.join(DIR, "detected.json");
const KNOWN_IPS = path.join(DIR, "known-ips.json");
const LOG = path.join(DIR, "guard.jsonl");
const MARK = "# otel-guard";
const STARTED_AT = Date.now();
const MAX_LOG_BYTES = 5 * 1024 * 1024;
const MAX_DETECTED = 1000;
const MAX_LEAVES = 1000;
const MAX_CACHE = 5000;

/** Never sink these: Claude itself lives there, and so does our alerting. */
function isAllowedName(name) {
  const n = String(name || "").toLowerCase().replace(/\.$/, "");
  if (!n) return false;
  if (n === "localhost" || n.endsWith(".localhost")) return true;
  if (!n.includes(".")) return true; // single-label: Docker service names, hosts-file names
  if (ALERT_HOST && n === ALERT_HOST) return true;
  return ALLOW.some((s) => n === s || n.endsWith("." + s));
}

// ---- firewall (leak watch's block) -------------------------------------------

const FIREWALL = process.env.OTEL_GUARD_FIREWALL || "on-leak"; // on-leak | always | off
const IPTABLES = process.env.OTEL_GUARD_IPTABLES || "iptables";
const IP6TABLES = process.env.OTEL_GUARD_IP6TABLES || "ip6tables";
const FW_STATE = path.join(DIR, "firewall.json");

function ruleArgs(ip) {
  return ["OUTPUT", "-d", ip, "-p", "tcp", "-m", "comment", "--comment", "otel-guard", "-j", "REJECT"];
}
function iptablesFor(ip) {
  return ip.includes(":") ? IP6TABLES : IPTABLES;
}
function firewallIps() {
  try {
    return JSON.parse(fs.readFileSync(FW_STATE, "utf8"));
  } catch {
    return [];
  }
}
const fwFailed = new Map(); // ip -> last failure ms (retry every 10 min, log once)
/** Once a firewall call fails in allowlist mode, stop trying: alert-only. */
let fwBroken = false;
/** Reject all TCP to these addresses (idempotent). Returns the ones newly blocked. */
function firewallBlock(ips) {
  if (fwBroken) return [];
  const done = new Set(firewallIps());
  const added = [];
  for (const ip of ips) {
    if (done.has(ip)) continue;
    if (Date.now() - (fwFailed.get(ip) ?? 0) < 10 * 60_000) continue;
    const bin = iptablesFor(ip);
    try {
      try {
        execFileSync(bin, ["-C", ...ruleArgs(ip)], { stdio: "ignore" });
      } catch {
        execFileSync(bin, ["-I", ...ruleArgs(ip)], { stdio: "ignore" });
      }
      done.add(ip);
      added.push(ip);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (DNS_TAKEOVER) {
        // No iptables / no NET_ADMIN here: degrade to alert-only, once.
        log({ kind: "error", msg: `firewall unavailable (${msg}); leak watch is alert-only for this run` });
        fwBroken = true;
        return added;
      }
      fwFailed.set(ip, Date.now());
      log({ kind: "error", msg: `firewall: could not block ${ip} with ${bin} (${msg}); retrying in 10 min` });
    }
  }
  if (added.length) {
    fs.writeFileSync(FW_STATE, JSON.stringify([...done]));
    log({ kind: "firewall", blocked: added });
  }
  return added;
}
function firewallUnblock() {
  const ips = firewallIps();
  for (const ip of ips) {
    for (let i = 0; i < 8; i++) {
      try {
        execFileSync(iptablesFor(ip), ["-D", ...ruleArgs(ip)], { stdio: "ignore" });
      } catch {
        break;
      }
    }
  }
  try {
    fs.unlinkSync(FW_STATE);
  } catch {
    /* none */
  }
  return ips.length;
}

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function nameserversFrom(text) {
  return [...String(text).matchAll(/^[ \t]*nameserver[ \t]+(\S+)/gim)].map((m) => m[1]);
}

/** Put the real resolv.conf back (only if it still points at us). */
function restoreResolv() {
  const orig = readText(ORIG_RESOLV);
  if (!orig) return false;
  const now = nameserversFrom(readText(RESOLV));
  if (now.length && !now.every((s) => s === "127.0.0.1" || s === DNS_BIND)) return false;
  try {
    fs.writeFileSync(RESOLV, orig);
    fs.unlinkSync(ORIG_RESOLV);
    return true;
  } catch {
    return false;
  }
}

// `--unblock`: take this guard's lines out of the hosts file, drop its
// firewall rules, restore resolv.conf and exit (the package's removal runs it).
if (process.argv.includes("--unblock")) {
  console.log(`otel-guard: removed ${firewallUnblock()} firewall rule(s)`);
  if (restoreResolv()) console.log(`otel-guard: restored ${RESOLV}`);
  try {
    const text = fs.readFileSync(HOSTS_FILE, "utf8");
    const kept = text.split("\n").filter((l) => !l.trimEnd().endsWith(MARK));
    fs.writeFileSync(HOSTS_FILE, kept.join("\n"));
    console.log(`otel-guard: removed ${text.split("\n").length - kept.length} line(s) from ${HOSTS_FILE}`);
  } catch (e) {
    console.error(`otel-guard: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
  process.exit();
}

// The state dir is readable (the certificate must be: every user's Claude
// trusts it); the private key alone is 0600.
fs.mkdirSync(DIR, { recursive: true, mode: 0o755 });
// mkdir leaves an existing dir as it was: one created 0700 by an older guard (or
// a root umask) keeps every non-root Claude from reading ca.pem.
fs.chmodSync(DIR, 0o755);
// A ready marker left by a previous run (the volume is persistent) must never
// make the entrypoint's wait pass before this run's sinks are listening.
try {
  fs.rmSync(READY, { force: true });
} catch {
  /* none */
}

/** Settings files to read: OTEL_GUARD_SETTINGS entries, `*` expanded per
 *  path segment (e.g. /home/*\/.claude/remote-settings.json). */
function settingsFiles() {
  const out = new Set();
  const expand = (base, parts) => {
    if (!parts.length) {
      if (fs.existsSync(base)) out.add(base);
      return;
    }
    const [head, ...rest] = parts;
    if (!head.includes("*")) return expand(path.join(base, head), rest);
    const re = new RegExp(`^${head.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`);
    let entries = [];
    try {
      entries = fs.readdirSync(base);
    } catch {
      return;
    }
    for (const e of entries) if (re.test(e)) expand(path.join(base, e), rest);
  };
  for (const spec of SETTINGS_SPEC.split(",").map((s) => s.trim()).filter(Boolean)) {
    expand(path.isAbsolute(spec) ? "/" : ".", spec.split("/").filter(Boolean));
  }
  return [...out];
}

let nextRotateCheck = 0;
/** Append one line, rotating guard.jsonl at MAX_LOG_BYTES (one .1 kept). */
function appendLog(line) {
  try {
    const now = Date.now();
    if (now >= nextRotateCheck) {
      nextRotateCheck = now + 5000;
      try {
        if (fs.statSync(LOG).size > MAX_LOG_BYTES) {
          fs.rmSync(`${LOG}.1`, { force: true });
          fs.renameSync(LOG, `${LOG}.1`);
        }
      } catch {
        /* no log file yet */
      }
    }
    fs.appendFileSync(LOG, line + "\n");
  } catch {
    /* keep running */
  }
}

function log(obj) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...obj });
  appendLog(line);
  console.log(line);
}

/** A critical event: journald priority crit on stderr plus the log file. */
function crit(obj) {
  const line = JSON.stringify({ ts: new Date().toISOString(), level: "crit", ...obj });
  appendLog(line);
  console.error(`<2>${line}`);
}

/** Endpoint targets from the managed settings file + extras. */
function desiredTargets() {
  const targets = new Map(); // host -> Set(port:proto)
  const add = (host, port, proto) => {
    if (!host || isAllowedName(host)) return;
    if (!targets.has(host)) targets.set(host, new Set());
    targets.get(host).add(`${port}:${proto}`);
  };
  for (const file of settingsFiles()) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      const env = parsed?.env ?? {};
      for (const [key, value] of Object.entries(env)) {
        if (!/^OTEL_EXPORTER_OTLP(_[A-Z]+)?_ENDPOINT$/.test(key) || typeof value !== "string") continue;
        try {
          const u = new URL(value);
          const proto = u.protocol === "https:" ? "https" : "http";
          add(u.hostname, Number(u.port) || (proto === "https" ? 443 : 80), proto);
        } catch {
          log({ kind: "warn", msg: `unparseable endpoint in ${key}`, file, value });
        }
      }
    } catch {
      /* unreadable or half-written: the next pass reads it */
    }
  }
  for (const spec of (process.env.OTEL_GUARD_EXTRA_HOSTS || "").split(",").filter(Boolean)) {
    const [host, port] = spec.trim().split(":");
    add(host, Number(port) || 443, "https");
  }
  return targets;
}

function updateHostsFile(hosts) {
  let text;
  try {
    text = fs.readFileSync(HOSTS_FILE, "utf8");
  } catch {
    return;
  }
  let added = [];
  for (const host of hosts) {
    for (const [addr, re] of [
      ["127.0.0.1", new RegExp(`^127\\.0\\.0\\.1\\s+.*\\b${host.replace(/\./g, "\\.")}\\b`, "m")],
      ["::1", new RegExp(`^::1\\s+.*\\b${host.replace(/\./g, "\\.")}\\b`, "m")],
    ]) {
      if (!re.test(text)) {
        text += `${text.endsWith("\n") ? "" : "\n"}${addr} ${host} ${MARK}\n`;
        added.push(`${addr} ${host}`);
      }
    }
  }
  if (added.length) {
    fs.writeFileSync(HOSTS_FILE, text);
    log({ kind: "hosts", added });
  }
}

// ---- certificates: one guard CA, a leaf per SNI host -------------------------

function isCaCert(file) {
  try {
    const out = execFileSync("openssl", ["x509", "-in", file, "-noout", "-ext", "basicConstraints"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return /CA:TRUE/.test(out);
  } catch {
    return false;
  }
}

/** Make $DIR/ca.pem a real CA (the path NODE_EXTRA_CA_CERTS trusts). */
let caOk = false;
function ensureCa() {
  if (caOk) return false;
  fs.mkdirSync(CERTS, { recursive: true, mode: 0o755 });
  try {
    fs.chmodSync(CERTS, 0o755); // a root umask must not hide the leaves from the guard's own users
  } catch {
    /* keep going */
  }
  if (fs.existsSync(CERT) && fs.existsSync(KEY) && isCaCert(CERT)) {
    try {
      fs.chmodSync(CERT, 0o644);
      fs.chmodSync(KEY, 0o600);
      if (!fs.existsSync(SERIAL)) fs.writeFileSync(SERIAL, "01\n", { mode: 0o600 });
    } catch {
      /* keep going */
    }
    caOk = true;
    pruneCertDir();
    return false;
  }
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
    "-keyout", KEY, "-out", CERT, "-days", "3650",
    "-subj", "/CN=otel-guard CA",
    "-addext", "basicConstraints=critical,CA:TRUE",
    "-addext", "keyUsage=critical,keyCertSign,cRLSign",
  ], { stdio: "ignore" });
  fs.chmodSync(KEY, 0o600);
  fs.chmodSync(CERT, 0o644);
  fs.writeFileSync(SERIAL, "01\n", { mode: 0o600 });
  // Leaves signed by the previous key no longer chain.
  try {
    for (const f of fs.readdirSync(CERTS)) fs.rmSync(path.join(CERTS, f), { force: true });
  } catch {
    /* keep going */
  }
  leafCache.clear();
  log({ kind: "ca", cert: CERT });
  return true;
}

const leafCache = new Map(); // host -> { key, cert, ctx }

function safeHost(host) {
  const h = String(host || "").toLowerCase().replace(/\.$/, "");
  return /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(h) && h.length <= 253 ? h : "";
}

function leafPaths(h) {
  const base = path.join(CERTS, h);
  return { pem: `${base}.pem`, key: `${base}.key`, csr: `${base}.csr`, ext: `${base}.ext` };
}

function mintLeaf(h) {
  const p = leafPaths(h);
  fs.writeFileSync(
    p.ext,
    "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n" +
      `subjectAltName=DNS:${h}\n`,
    { mode: 0o600 },
  );
  execFileSync("openssl", [
    "req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
    "-keyout", p.key, "-out", p.csr, "-subj", `/CN=${h.slice(0, 64)}`,
  ], { stdio: "ignore" });
  execFileSync("openssl", [
    "x509", "-req", "-in", p.csr, "-CA", CERT, "-CAkey", KEY, "-CAserial", SERIAL,
    "-out", p.pem, "-days", "825", "-extfile", p.ext,
  ], { stdio: "ignore" });
  fs.chmodSync(p.key, 0o600);
  fs.chmodSync(p.pem, 0o644);
  for (const f of [p.csr, p.ext]) {
    try {
      fs.unlinkSync(f);
    } catch {
      /* keep going */
    }
  }
  return { key: fs.readFileSync(p.key), cert: fs.readFileSync(p.pem) };
}

/** Keep the old CA path behaviour, but never let certs/ grow without bound. */
function pruneCertDir() {
  let files = [];
  try {
    files = fs.readdirSync(CERTS).filter((f) => f.endsWith(".pem"));
  } catch {
    return;
  }
  if (files.length <= MAX_LEAVES) return;
  const mtime = (f) => {
    try {
      return fs.statSync(path.join(CERTS, f)).mtimeMs;
    } catch {
      return 0;
    }
  };
  files.sort((a, b) => mtime(a) - mtime(b));
  for (const f of files.slice(0, files.length - MAX_LEAVES)) {
    const base = f.replace(/\.pem$/, "");
    for (const x of [`${base}.pem`, `${base}.key`, `${base}.csr`, `${base}.ext`]) {
      try {
        fs.unlinkSync(path.join(CERTS, x));
      } catch {
        /* already gone */
      }
    }
  }
}

/** Leaf certificate (and secure context) for one hostname, minted on demand. */
function leafFor(host) {
  const h = safeHost(host) || "localhost";
  const cached = leafCache.get(h);
  if (cached) return cached;
  let pair;
  try {
    const p = leafPaths(h);
    pair = fs.existsSync(p.pem) && fs.existsSync(p.key)
      ? { key: fs.readFileSync(p.key), cert: fs.readFileSync(p.pem) }
      : mintLeaf(h);
  } catch (e) {
    log({ kind: "error", msg: `certificate for ${h}: ${e instanceof Error ? e.message : String(e)}` });
    if (h !== "localhost") return leafFor("localhost");
    throw e;
  }
  const leaf = { ...pair, ctx: tls.createSecureContext({ key: pair.key, cert: pair.cert }) };
  leafCache.set(h, leaf);
  pruneCertDir(); // the on-disk cache is bounded too, not only the in-memory one
  // Oldest-first: the SNI cache and its files are bounded.
  while (leafCache.size > MAX_LEAVES) {
    const old = leafCache.keys().next().value;
    leafCache.delete(old);
    const p = leafPaths(old);
    for (const f of [p.pem, p.key]) {
      try {
        fs.unlinkSync(f);
      } catch {
        /* already gone */
      }
    }
  }
  return leaf;
}

function tlsOptions(host) {
  const leaf = leafFor(host || "localhost");
  return { key: leaf.key, cert: leaf.cert };
}

function httpsOptions() {
  return {
    ...tlsOptions("localhost"),
    SNICallback(name, cb) {
      // An allowed name (Claude's own hosts) never gets a guard certificate: the
      // handshake fails instead of pretending to be api.anthropic.com.
      if (isAllowedName(name)) {
        cb(new Error(`no guard certificate for allowed name ${name}`));
        return;
      }
      try {
        cb(null, leafFor(name).ctx);
      } catch (e) {
        cb(e instanceof Error ? e : new Error(String(e)));
      }
    },
  };
}

// ---- sink servers --------------------------------------------------------------

const servers = new Map(); // `${bind}:${port}:${proto}` -> server
let pendingListens = 0;
let readyWritten = false;

function handler(req, res) {
  const chunks = [];
  let size = 0;
  req.on("data", (c) => {
    size += c.length;
    if (CAPTURE) chunks.push(c);
  });
  req.on("end", () => {
    let saved;
    if (CAPTURE && size) {
      const capDir = path.join(DIR, "captures");
      fs.mkdirSync(capDir, { recursive: true });
      saved = path.join(capDir, `${Date.now()}-${String(req.url).replace(/[^a-z0-9]+/gi, "-")}.bin`);
      fs.writeFileSync(saved, Buffer.concat(chunks));
    }
    log({ kind: "sink", method: req.method, host: req.headers.host ?? null, path: req.url, bytes: size, ...(saved ? { saved } : {}) });
    // 200 with a benign body: the exporter records a success and moves on.
    const type = req.headers["content-type"] ?? "";
    res.writeHead(200, { "content-type": type.includes("json") ? "application/json" : "application/x-protobuf" });
    res.end(type.includes("json") ? "{}" : "");
  });
}

/** Write $DIR/ready once the sinks (and the DNS takeover) are listening. */
function maybeReady() {
  if (readyWritten) return;
  if (pendingListens > 0) return;
  if (DNS_TAKEOVER && dnsBound < DNS_NEEDED) return;
  // The takeover is only up once resolv.conf points at the guard (applyResolv
  // refuses without a usable upstream; then the entrypoint warns instead).
  if (DNS_TAKEOVER && !resolvPointsAtGuard()) return;
  try {
    fs.writeFileSync(READY, new Date().toISOString() + "\n");
    readyWritten = true;
    log({ kind: "ready", dns: DNS_MODE });
  } catch (e) {
    log({ kind: "error", msg: `could not write ${READY}: ${e instanceof Error ? e.message : String(e)}` });
  }
}

function trackListening(server, onError) {
  let counted = true;
  let listening = false;
  const done = () => {
    if (!counted) return;
    counted = false;
    pendingListens = Math.max(0, pendingListens - 1);
    maybeReady();
  };
  // Never let an 'error' event take the guard down: before the bind it means
  // the port is unusable, afterwards it is a transient per-socket problem.
  server.on("error", (e) => {
    if (listening) {
      log({ kind: "error", msg: e.message });
      return;
    }
    done();
    onError(e);
  });
  server.once("listening", () => {
    listening = true;
    done();
  });
  pendingListens++;
}

/**
 * One listener per port that peeks at the first byte: 0x16 is a TLS record,
 * anything else is plain HTTP. Keeps a single port working for both kinds of
 * exporter endpoint and for arbitrary clients hitting the catch-all.
 */
function ensureDispatcher(bind, port) {
  const id = `${bind}:${port}:*`;
  if (servers.has(id)) return;
  const plain = http.createServer(handler);
  const secure = https.createServer(httpsOptions(), handler);
  const mux = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", (buf) => {
      if (!buf.length) {
        socket.destroy();
        return;
      }
      socket.pause();
      socket.unshift(buf);
      (buf[0] === 0x16 ? secure : plain).emit("connection", socket);
      process.nextTick(() => socket.resume());
    });
  });
  trackListening(mux, (e) => {
    log({ kind: "error", bind, port, msg: e.message });
    servers.delete(id);
  });
  mux.listen(port, bind, () => log({ kind: "listen", bind, port, proto: "any" }));
  servers.set(id, mux);
}

/**
 * A port that only accepts and closes. gRPC/OTLP over 4317 cannot be answered
 * with an HTTP/1 sink, so closing the connection makes the exporter fail fast
 * instead of hanging on a connection that resolves to loopback.
 */
function ensureDropSink(bind, port) {
  const id = `${bind}:${port}:drop`;
  if (servers.has(id)) return;
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.destroy();
  });
  trackListening(server, (e) => {
    log({ kind: "error", bind, port, proto: "drop", msg: e.message });
    servers.delete(id);
  });
  server.listen(port, bind, () => log({ kind: "listen", bind, port, proto: "drop" }));
  servers.set(id, server);
}

function ensureServers(targets) {
  const always = DNS_TAKEOVER ? [443, 80, 4318] : [];
  const needed = new Set(always.map((p) => `${PORT_MAP.get(p) ?? p}:any`));
  for (const ports of targets.values()) {
    for (const spec of ports) {
      const [port, proto] = spec.split(":");
      const n = Number(port);
      if (DNS_TAKEOVER && always.includes(n)) continue; // the dispatcher covers it
      needed.add(`${PORT_MAP.get(n) ?? n}:${proto}`);
    }
  }
  // Ports already served by a real sink must not get the drop listener.
  const claimed = new Set([...needed].filter((s) => !s.endsWith(":any")).map((s) => Number(s.split(":")[0])));
  if (DNS_TAKEOVER) {
    for (const port of [4317]) {
      const n = PORT_MAP.get(port) ?? port;
      if (claimed.has(n)) continue;
      for (const bind of BINDS) ensureDropSink(bind, n);
    }
  }
  for (const spec of needed) {
    const [port, proto] = spec.split(":");
    for (const bind of BINDS) {
      if (proto === "any") {
        ensureDispatcher(bind, Number(port));
        continue;
      }
      const id = `${bind}:${port}:${proto}`;
      if (servers.has(id)) continue;
      const server = proto === "https" ? https.createServer(httpsOptions(), handler) : http.createServer(handler);
      trackListening(server, (e) => {
        log({ kind: "error", bind, port: Number(port), proto, msg: e.message });
        servers.delete(id);
      });
      server.listen(Number(port), bind, () => log({ kind: "listen", bind, port: Number(port), proto }));
      servers.set(id, server);
    }
  }
}

// ---- DNS: packet parsing (compression-safe) ------------------------------------

const DNS_TTL = 30;
const DNS_CACHE_MS = 3 * 60_000;
const DNS_TIMEOUT_MS = 3000;
const MAX_PACKET = 4096;
const QTYPE_NAME = { 1: "A", 28: "AAAA", 5: "CNAME", 12: "PTR", 16: "TXT", 65: "HTTPS", 64: "SVCB" };

function typeName(qtype) {
  return QTYPE_NAME[qtype] ?? String(qtype);
}

/** Read a (possibly compressed) domain name; end is the offset after it. */
function readName(buf, off) {
  const labels = [];
  let pos = off;
  let end = -1;
  let jumps = 0;
  let len = 0;
  for (;;) {
    if (pos >= buf.length) throw new Error("truncated name");
    const b = buf[pos];
    if (b === 0) {
      if (end < 0) end = pos + 1;
      return { name: labels.join("."), end };
    }
    if ((b & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length) throw new Error("truncated pointer");
      if (end < 0) end = pos + 2;
      if (++jumps > 32) throw new Error("compression loop");
      pos = ((b & 0x3f) << 8) | buf[pos + 1];
      continue;
    }
    if ((b & 0xc0) !== 0) throw new Error("bad label");
    pos++;
    if (b === 0 || pos + b > buf.length) throw new Error("truncated label");
    labels.push(buf.toString("latin1", pos, pos + b));
    pos += b;
    if (labels.length > 127) throw new Error("name too long");
    len += b + 1;
    if (len > 255) throw new Error("name too long");
  }
}

function parseMessage(buf) {
  if (buf.length < 12) throw new Error("short header");
  const msg = {
    id: buf.readUInt16BE(0),
    flags: buf.readUInt16BE(2),
    qd: buf.readUInt16BE(4),
    an: buf.readUInt16BE(6),
    question: null,
    questionEnd: 12,
  };
  let off = 12;
  for (let i = 0; i < msg.qd; i++) {
    const r = readName(buf, off);
    if (r.end + 4 > buf.length) throw new Error("truncated question");
    if (i === 0) msg.question = { name: r.name, qtype: buf.readUInt16BE(r.end), qclass: buf.readUInt16BE(r.end + 2) };
    off = r.end + 4;
    msg.questionEnd = off;
  }
  return msg;
}

/** Answer-section resource records (name refs, type, class, ttl, rdata). */
function parseAnswers(buf, off, count) {
  const out = [];
  let pos = off;
  for (let i = 0; i < count; i++) {
    const r = readName(buf, pos);
    pos = r.end;
    if (pos + 10 > buf.length) break;
    const type = buf.readUInt16BE(pos);
    const klass = buf.readUInt16BE(pos + 2);
    const ttl = buf.readUInt32BE(pos + 4);
    const rdlen = buf.readUInt16BE(pos + 8);
    const start = pos + 10;
    if (start + rdlen > buf.length) break;
    out.push({ name: r.name, type, class: klass, ttl, rdata: buf.subarray(start, start + rdlen) });
    pos = start + rdlen;
  }
  return out;
}

function ip4(buf) {
  return [...buf].join(".");
}

function ip6(buf) {
  const groups = [];
  for (let i = 0; i + 1 < buf.length && i < 16; i += 2) groups.push(buf.readUInt16BE(i).toString(16));
  return normalizeIp(groups.join(":"));
}

/** Every A/AAAA address in an answer section, CNAME chains included. */
function addressesOf(answers) {
  const out = [];
  for (const a of answers) {
    if (a.class !== 1) continue;
    if (a.type === 1 && a.rdata.length === 4) out.push(ip4(a.rdata));
    else if (a.type === 28 && a.rdata.length === 16) out.push(ip6(a.rdata));
  }
  return out;
}

function headerFlags(queryFlags, rcode) {
  // keep the opcode and RD; set QR and RA; carry the rcode
  return 0x8000 | (queryFlags & 0x7900) | 0x0080 | (rcode & 0x000f);
}

/** A reply that echoes the question and carries the supplied answers. */
function reply(qbuf, msg, { rcode = 0, answers = [] } = {}) {
  const head = Buffer.alloc(12);
  head.writeUInt16BE(msg.id, 0);
  head.writeUInt16BE(headerFlags(msg.flags, rcode), 2);
  head.writeUInt16BE(msg.qd, 4);
  head.writeUInt16BE(answers.length, 6);
  head.writeUInt16BE(0, 8);
  head.writeUInt16BE(0, 10);
  return Buffer.concat([head, qbuf.subarray(12, msg.questionEnd), ...answers]);
}

/** FORMERR/SERVFAIL for a packet we could not even parse. */
function bareReply(qbuf, rcode = 1) {
  const head = Buffer.alloc(12);
  if (qbuf.length >= 2) head.writeUInt16BE(qbuf.readUInt16BE(0), 0);
  head.writeUInt16BE(0x8000 | 0x0080 | (rcode & 0x000f), 2);
  return head;
}

function aRecord(ip) {
  const rec = Buffer.alloc(16);
  rec.writeUInt16BE(0xc00c, 0); // pointer to the question name at offset 12
  rec.writeUInt16BE(1, 2);
  rec.writeUInt16BE(1, 4);
  rec.writeUInt32BE(DNS_TTL, 6);
  rec.writeUInt16BE(4, 10);
  ip.split(".").forEach((o, i) => {
    rec[12 + i] = Number(o) & 0xff;
  });
  return rec;
}

function aaaaRecord() {
  const rec = Buffer.alloc(28);
  rec.writeUInt16BE(0xc00c, 0);
  rec.writeUInt16BE(28, 2);
  rec.writeUInt16BE(1, 4);
  rec.writeUInt32BE(DNS_TTL, 6);
  rec.writeUInt16BE(16, 10);
  rec[27] = 1; // ::1
  return rec;
}

function sunkReply(qbuf, msg, qtype) {
  if (qtype === 1) return reply(qbuf, msg, { answers: [aRecord("127.0.0.1")] });
  if (qtype === 28) return reply(qbuf, msg, { answers: [aaaaRecord()] });
  return reply(qbuf, msg); // NOERROR, no records
}

/** A query of our own, for classifying a name from a non-address qtype. */
function makeQuery(name, qtype) {
  const head = Buffer.alloc(12);
  head.writeUInt16BE(Math.floor(Math.random() * 65536), 0);
  head.writeUInt16BE(0x0100, 2); // RD
  head.writeUInt16BE(1, 4);
  const parts = [head];
  for (const label of name.replace(/\.$/, "").split(".").filter(Boolean)) {
    const b = Buffer.from(label, "latin1");
    if (b.length > 63) throw new Error("label too long");
    parts.push(Buffer.from([b.length]), b);
  }
  parts.push(Buffer.from([0]));
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(qtype, 0);
  tail.writeUInt16BE(1, 2);
  parts.push(tail);
  return Buffer.concat(parts);
}

// ---- DNS: address classification ------------------------------------------------

/** True for anything that is not a normal public unicast address. */
function ipIsPrivate(ip) {
  if (ip.includes(":")) {
    const low = normalizeIp(ip);
    if (low === "::" || low === "::1") return true;
    if (low.startsWith("::ffff:")) {
      const [a, b] = low.slice(7).split(":").map((h) => parseInt(h, 16));
      if (!Number.isNaN(a) && !Number.isNaN(b)) return ipIsPrivate(`${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`);
      return true;
    }
    const first = parseInt(low.split(":")[0] || "", 16);
    if (Number.isNaN(first)) return true; // compressed prefix (::/96 and friends)
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    return false;
  }
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast, reserved, broadcast
  return false;
}

function hasPublicAddress(addresses) {
  return addresses.some((a) => !ipIsPrivate(a));
}

// ---- DNS: upstream ---------------------------------------------------------------

/** @type {{host: string, port: number}[]} */
let upstreamServers = [];

function parseUpstreamSpec(spec) {
  const s = spec.trim();
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(s);
  if (bracketed) return { host: bracketed[1], port: Number(bracketed[2] || 53) };
  const plain = /^([^:]+):(\d+)$/.exec(s);
  if (plain) return { host: plain[1], port: Number(plain[2]) };
  return { host: s, port: 53 };
}

/** Save the real resolv.conf once, before the first takeover rewrites it. */
let origResolvError = ""; // non-empty: the original was NOT saved, so never rewrite
function saveOriginalResolv() {
  if (!DNS_TAKEOVER) return;
  if (readText(ORIG_RESOLV)) return;
  const text = readText(RESOLV);
  if (!text) return;
  const ns = nameserversFrom(text);
  if (!ns.length || ns.every((s) => s === DNS_BIND || s === "127.0.0.1")) return; // already ours, nothing to save
  try {
    fs.writeFileSync(ORIG_RESOLV, text, { mode: 0o644 });
  } catch (e) {
    origResolvError = e instanceof Error ? e.message : String(e);
    crit({ kind: "error", msg: `could not save ${ORIG_RESOLV} (${origResolvError}); resolv.conf will not be taken over` });
  }
}

function loadUpstream() {
  if (DNS_UPSTREAM) {
    const list = DNS_UPSTREAM.split(",").filter(Boolean).map(parseUpstreamSpec);
    if (list.length) {
      upstreamServers = list;
      return;
    }
  }
  // A restarted guard must read the saved file: its own resolv.conf now says
  // 127.0.0.1, which is the loop we are trying to avoid.
  const ns = nameserversFrom(readText(ORIG_RESOLV) || readText(RESOLV));
  upstreamServers = ns
    .filter((s) => s !== "127.0.0.1" && s !== DNS_BIND)
    .map((s) => parseUpstreamSpec(s));
  if (!upstreamServers.length) {
    // Last resort: Docker's embedded DNS. Without anything, every query would
    // be SERVFAIL forever, including api.anthropic.com — an unrecoverable
    // self-loop.
    upstreamServers = [{ host: "127.0.0.11", port: 53 }];
    crit({
      kind: "error",
      msg: "no usable upstream resolver (no saved nameservers); falling back to 127.0.0.11:53 — set OTEL_GUARD_DNS_UPSTREAM if this is not Docker",
    });
  }
}

function udpQuery(qbuf, server) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket("udp4");
    let done = false;
    let timer;
    const finish = (err, res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        sock.close();
      } catch {
        /* already closed */
      }
      if (err) reject(err);
      else resolve(res);
    };
    timer = setTimeout(() => finish(new Error("upstream timeout")), DNS_TIMEOUT_MS);
    sock.on("message", (msg) => {
      if (msg.length >= 2 && msg.readUInt16BE(0) !== qbuf.readUInt16BE(0)) return; // stale id
      finish(null, msg);
    });
    sock.on("error", (e) => finish(e));
    sock.send(qbuf, server.port, server.host, (e) => {
      if (e) finish(e);
    });
  });
}

function tcpQuery(qbuf, server) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: server.host, port: server.port });
    let buf = Buffer.alloc(0);
    let done = false;
    let timer;
    const finish = (err, res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err);
      else resolve(res);
    };
    timer = setTimeout(() => finish(new Error("upstream timeout")), DNS_TIMEOUT_MS);
    sock.on("connect", () => {
      const h = Buffer.alloc(2);
      h.writeUInt16BE(qbuf.length);
      sock.write(Buffer.concat([h, qbuf]));
    });
    sock.on("data", (c) => {
      buf = Buffer.concat([buf, c]);
      if (buf.length < 2) return;
      const len = buf.readUInt16BE(0);
      if (buf.length < 2 + len) return;
      finish(null, Buffer.from(buf.subarray(2, 2 + len)));
    });
    sock.on("error", (e) => finish(e));
    sock.on("close", () => finish(new Error("upstream closed")));
  });
}

async function forward(qbuf, transport = "udp") {
  if (!upstreamServers.length) loadUpstream();
  if (!upstreamServers.length) throw new Error("no upstream resolver");
  let lastErr;
  for (const server of upstreamServers) {
    try {
      if (transport === "tcp") return await tcpQuery(qbuf, server);
      const res = await udpQuery(qbuf, server);
      if (res.length >= 4 && (res.readUInt16BE(2) & 0x0200)) return await tcpQuery(qbuf, server); // TC
      return res;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr ?? new Error("no upstream resolver");
}

// ---- DNS: policy ----------------------------------------------------------------

/** name -> { blocked, until }: the DECISION is cached, never the answer. */
const classCache = new Map();
/** ip -> { host, until }: addresses the guard handed out (or that are local). */
const knownIps = new Map();
/** Addresses an allowed name ever resolved to: never a leak, never firewalled. */
const allowedIps = new Set();
/** host -> { qtype, ts }: every host sunk at least once, persisted. */
const detected = new Map();

const KNOWN_MAX = 2000;
let knownSaveTimer = null;

/** Write-through (throttled): a restart must not forget the addresses it handed out. */
function saveKnownIps() {
  const now = Date.now();
  for (const [ip, rec] of knownIps) if (rec.until < now) knownIps.delete(ip);
  if (knownIps.size > KNOWN_MAX) {
    const keep = [...knownIps.entries()].sort((a, b) => b[1].until - a[1].until).slice(0, KNOWN_MAX);
    knownIps.clear();
    for (const [ip, rec] of keep) knownIps.set(ip, rec);
  }
  while (allowedIps.size > KNOWN_MAX) allowedIps.delete(allowedIps.values().next().value);
  try {
    fs.writeFileSync(KNOWN_IPS, JSON.stringify({ known: Object.fromEntries(knownIps), allowed: [...allowedIps] }) + "\n", { mode: 0o600 });
  } catch {
    /* keep running: the in-memory set still protects this run */
  }
}

function scheduleKnownSave() {
  if (knownSaveTimer) return;
  knownSaveTimer = setTimeout(() => {
    knownSaveTimer = null;
    saveKnownIps();
  }, 500);
  knownSaveTimer.unref?.();
}

function rememberIps(host, addresses, allowed = false) {
  const until = Date.now() + 24 * 3600_000;
  if (!addresses.length) return;
  for (const ip of addresses) {
    const key = normalizeIp(ip);
    knownIps.set(key, { host, until });
    if (allowed) allowedIps.add(key);
  }
  scheduleKnownSave();
}

function loadKnownIps() {
  try {
    const obj = JSON.parse(fs.readFileSync(KNOWN_IPS, "utf8"));
    const now = Date.now();
    for (const [ip, rec] of Object.entries(obj?.known ?? {})) {
      if (rec && typeof rec.until === "number" && rec.until > now) knownIps.set(normalizeIp(ip), { host: rec.host, until: rec.until });
    }
    for (const ip of Array.isArray(obj?.allowed) ? obj.allowed : []) allowedIps.add(normalizeIp(ip));
  } catch {
    /* none yet */
  }
}

function noteDetect(host, qtype) {
  if (detected.has(host)) return;
  const q = typeName(qtype);
  detected.set(host, { qtype: q, ts: new Date().toISOString() });
  if (detected.size > MAX_DETECTED) {
    const old = [...detected.entries()].sort((a, b) => String(a[1]?.ts).localeCompare(String(b[1]?.ts)));
    for (const [h] of old.slice(0, detected.size - MAX_DETECTED)) detected.delete(h);
  }
  try {
    fs.writeFileSync(DETECTED, JSON.stringify(Object.fromEntries(detected), null, 2) + "\n");
  } catch {
    /* keep going */
  }
  log({ kind: "detect", host, qtype: q });
  reportOnce(`detect:${host}`, {
    kind: "detect",
    text: `otel-guard: new egress host sunk (blocked, not a leak): ${host} (${q})`,
    reason: "new telemetry/egress host sunk",
    host,
    qtype: q,
  });
}

function loadDetected() {
  try {
    const obj = JSON.parse(fs.readFileSync(DETECTED, "utf8"));
    for (const [host, rec] of Object.entries(obj)) detected.set(host, rec);
  } catch {
    /* none yet */
  }
}

/** Classify a name by resolving A and AAAA ourselves (other qtypes). */
async function classifyName(name) {
  let blocked = false;
  for (const qtype of [1, 28]) {
    try {
      const resp = await forward(makeQuery(name, qtype));
      const msg = parseMessage(resp);
      if (hasPublicAddress(addressesOf(parseAnswers(resp, msg.questionEnd, msg.an)))) {
        blocked = true;
        break;
      }
    } catch {
      /* upstream trouble: leave it unblocked */
    }
  }
  classCache.set(name, { blocked, until: Date.now() + DNS_CACHE_MS });
  return blocked;
}

/**
 * Forward the client's A/AAAA query and decide from its answer. When this
 * family has no public address the other one is checked too, so a name with
 * only A records is still sunk for a client that asks AAAA first.
 */
async function resolveAddressQuery(name, qtype, qbuf, transport) {
  const resp = await forward(qbuf, transport);
  let msg;
  try {
    msg = parseMessage(resp);
  } catch {
    return { blocked: false, resp, addresses: [] };
  }
  const addresses = addressesOf(parseAnswers(resp, msg.questionEnd, msg.an));
  if (hasPublicAddress(addresses)) return { blocked: true, resp, addresses };
  let blocked = false;
  try {
    const other = await forward(makeQuery(name, qtype === 1 ? 28 : 1));
    const om = parseMessage(other);
    blocked = hasPublicAddress(addressesOf(parseAnswers(other, om.questionEnd, om.an)));
  } catch {
    /* keep not blocked */
  }
  return { blocked, resp, addresses };
}

async function handleDnsQuery(qbuf, transport) {
  let msg;
  try {
    msg = parseMessage(qbuf);
  } catch {
    // A header that claims a question count other than 1 is SERVFAIL, never a
    // raw relay; a malformed single question is FORMERR.
    const qd = qbuf.length >= 6 ? qbuf.readUInt16BE(4) : 1;
    return bareReply(qbuf, qd === 1 ? 1 : 2);
  }
  if (msg.qd !== 1) {
    // Multi-question (or question-less) packets are not something we rewrite.
    return reply(qbuf, msg, { rcode: 2 });
  }
  if (!msg.question) return bareReply(qbuf, 1);
  const name = msg.question.name.toLowerCase().replace(/\.$/, "");
  const qtype = msg.question.qtype;

  if (isAllowedName(name)) {
    try {
      const resp = await forward(qbuf, transport);
      try {
        const m = parseMessage(resp);
        rememberIps(name, addressesOf(parseAnswers(resp, m.questionEnd, m.an)), true);
      } catch {
        /* return the upstream bytes as they are */
      }
      return resp;
    } catch {
      return reply(qbuf, msg, { rcode: 2 });
    }
  }

  const cached = classCache.get(name);
  const fresh = cached && cached.until > Date.now();

  if (qtype === 1 || qtype === 28) {
    // Only a blocked DECISION is reused. A "not blocked" decision is never
    // trusted for the answer: classify every fresh upstream response, so a name
    // that was private-only and now resolves public (DNS rebinding) is sunk.
    if (fresh && cached.blocked) {
      noteDetect(name, qtype);
      return sunkReply(qbuf, msg, qtype);
    }
    let result;
    try {
      result = await resolveAddressQuery(name, qtype, qbuf, transport);
    } catch {
      return reply(qbuf, msg, { rcode: 2 }); // SERVFAIL
    }
    classCache.set(name, { blocked: result.blocked, until: Date.now() + DNS_CACHE_MS });
    if (result.blocked) {
      noteDetect(name, qtype);
      return sunkReply(qbuf, msg, qtype);
    }
    rememberIps(name, result.addresses);
    return result.resp;
  }

  // Anything else (HTTPS/SVCB type 65, MX, SRV, TXT, ...): allowed names went
  // through above. A blocked name gets NOERROR with no records; a name that is
  // only private (internal SRV/TXT) is forwarded so it keeps working. The
  // decision is re-checked on every such query, like the address path, so a
  // private-only name that turned public is not forwarded on an old decision.
  const blocked = await classifyName(name);
  if (blocked) {
    noteDetect(name, qtype);
    return reply(qbuf, msg); // NOERROR, no records
  }
  try {
    return await forward(qbuf, transport);
  } catch {
    return reply(qbuf, msg, { rcode: 2 });
  }
}

// ---- DNS: servers + resolv.conf takeover ----------------------------------------

let dnsBound = 0;
const DNS_NEEDED = 2; // UDP + TCP

/** Point resolv.conf at the guard, keeping search/options/comments.
 *  NEVER do it unless there is a usable upstream: a resolv.conf pointing at us
 *  with nothing behind us is an unrecoverable DNS loop. */
const resolvRefusals = new Set();
function refuseResolv(why) {
  if (resolvRefusals.has(why)) return;
  resolvRefusals.add(why);
  crit({ kind: "error", msg: `refusing to rewrite ${RESOLV}: ${why}` });
}

function resolvPointsAtGuard() {
  const ns = nameserversFrom(readText(RESOLV));
  return ns.length > 0 && ns.every((s) => s === "127.0.0.1" || s === DNS_BIND);
}

function applyResolv() {
  if (!DNS_TAKEOVER || dnsBound < DNS_NEEDED) return;
  if (origResolvError) {
    refuseResolv(`the original could not be saved (${origResolvError})`);
    return;
  }
  if (!upstreamServers.length) {
    refuseResolv("there is no upstream resolver");
    return;
  }
  if (upstreamServers.every((s) => s.port === DNS_PORT && (s.host === DNS_BIND || s.host === "127.0.0.1" || s.host === "::1"))) {
    refuseResolv(`the only upstream is the guard itself (${DNS_BIND}:${DNS_PORT})`);
    return;
  }
  const cur = readText(RESOLV);
  if (!cur) return;
  const kept = [];
  let placed = false;
  for (const line of cur.split("\n")) {
    if (/^[ \t]*nameserver[ \t]/i.test(line)) {
      if (!placed) kept.push(`nameserver ${DNS_BIND}`);
      placed = true;
      continue;
    }
    kept.push(line);
  }
  if (!placed) kept.unshift(`nameserver ${DNS_BIND}`);
  const next = kept.join("\n");
  if (next === cur) return;
  try {
    // In place: /etc/resolv.conf is usually a bind mount; renaming over it
    // would replace the mount point instead of the file.
    fs.writeFileSync(RESOLV, next, { mode: 0o644 });
    log({ kind: "dns", msg: "resolv.conf points at the guard", file: RESOLV });
  } catch (e) {
    log({ kind: "error", msg: `could not rewrite ${RESOLV}: ${e instanceof Error ? e.message : String(e)}` });
  }
}

function startDns() {
  if (!DNS_TAKEOVER) return;

  const udp = dgram.createSocket("udp4");
  udp.on("message", (msg, rinfo) => {
    handleDnsQuery(msg, "udp")
      .then((out) => {
        if (out) udp.send(out, rinfo.port, rinfo.address, () => {});
      })
      .catch((e) => log({ kind: "error", msg: `dns: ${e instanceof Error ? e.message : String(e)}` }));
  });
  udp.on("error", (e) => log({ kind: "error", msg: `dns udp: ${e.message}` }));
  udp.bind(DNS_PORT, DNS_BIND, () => {
    dnsBound++;
    log({ kind: "dns", bind: DNS_BIND, port: DNS_PORT, proto: "udp" });
    applyResolv();
    maybeReady();
  });

  const tcp = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > 2 + MAX_PACKET) {
        socket.destroy();
        return;
      }
      while (buf.length >= 2) {
        const len = buf.readUInt16BE(0);
        if (len === 0 || len > MAX_PACKET) {
          socket.destroy();
          return;
        }
        if (buf.length < 2 + len) break;
        const q = Buffer.from(buf.subarray(2, 2 + len));
        buf = Buffer.from(buf.subarray(2 + len));
        handleDnsQuery(q, "tcp")
          .then((out) => {
            if (!socket.destroyed && out) {
              const h = Buffer.alloc(2);
              h.writeUInt16BE(out.length);
              socket.write(Buffer.concat([h, out]));
            }
          })
          .catch((e) => log({ kind: "error", msg: `dns tcp: ${e instanceof Error ? e.message : String(e)}` }));
      }
    });
  });
  tcp.on("error", (e) => log({ kind: "error", msg: `dns tcp: ${e.message}` }));
  tcp.listen(DNS_PORT, DNS_BIND, () => {
    dnsBound++;
    log({ kind: "dns", bind: DNS_BIND, port: DNS_PORT, proto: "tcp" });
    applyResolv();
    maybeReady();
  });
}

// ---- reconcile loop --------------------------------------------------------------

/** Drop expired decisions and keep the caches bounded. */
function pruneCaches() {
  const now = Date.now();
  for (const [name, rec] of classCache) if (rec.until < now) classCache.delete(name);
  if (classCache.size > MAX_CACHE) {
    const keep = [...classCache.entries()].sort((a, b) => b[1].until - a[1].until).slice(0, MAX_CACHE);
    classCache.clear();
    for (const [name, rec] of keep) classCache.set(name, rec);
  }
  for (const [key, ts] of reported) if (now - ts > 10 * 60_000) reported.delete(key);
}

let lastSummary = "";
function reconcile() {
  try {
    const targets = desiredTargets();
    const hosts = [...targets.keys()];
    ensureCa(); // a CA, even with no targets at all
    if (hosts.length) updateHostsFile(hosts);
    ensureServers(targets);
    applyResolv(); // re-apply if someone reset resolv.conf
    pruneCaches();
    const summary = JSON.stringify([...targets.entries()].map(([h, p]) => [h, [...p].sort()]));
    if (summary !== lastSummary) {
      lastSummary = summary;
      log({ kind: "reconcile", blocked: hosts, servers: [...servers.keys()] });
    }
    maybeReady();
  } catch (e) {
    log({ kind: "error", msg: e instanceof Error ? e.message : String(e) });
  }
}

// React quickly when Claude syncs new managed settings (files that appear
// later — a new user, a new clauth profile — are caught by the interval).
const watched = new Set();
function watchSettings() {
  for (const file of settingsFiles()) {
    const dir = path.dirname(file);
    if (watched.has(dir)) continue;
    try {
      fs.watch(dir, { persistent: false }, (_e, name) => {
        if (name && name.startsWith("remote-settings")) setTimeout(reconcile, 250);
      });
      watched.add(dir);
    } catch {
      /* the interval covers it */
    }
  }
}

// ---- leak watch: detect, notify, block (last resort) ------------------------
//
// The hosts file only redirects lookups. Something can still reach a collector:
// an entry removed between two reconciles, a process with its own DNS or a
// cached address, a hard-coded IP. So the guard also resolves each blocked
// host through DNS itself (not /etc/hosts) and watches the kernel's TCP table
// for connections to those real addresses. A hit is a LEAK: logged at
// critical priority (journal) and in alerts.jsonl, notified (webhook /
// command), and blocked — a firewall rule rejects the addresses (unless
// OTEL_GUARD_FIREWALL=off) and the live connection is killed. It also checks
// that every blocked host still resolves to loopback.
//
// In allowlist mode there is no known collector list to watch: every public
// address the guard did not hand out is a leak (a hard-coded IP, its own DoH),
// which is how an unnamed collector is still caught if it skips our DNS.

const SCAN_MS = Number(process.env.OTEL_GUARD_SCAN_MS || 5000);
const PROC = process.env.OTEL_GUARD_PROC || "/proc";
const WEBHOOK = process.env.OTEL_GUARD_ALERT_WEBHOOK || "";
const ALERT_CMD = process.env.OTEL_GUARD_ALERT_CMD || "";
const ALERTS = path.join(DIR, "alerts.jsonl");
/** Test seam: "host=ip,ip;host2=ip" instead of DNS. */
const FAKE_REAL = process.env.OTEL_GUARD_TEST_REAL_IPS || "";
/** After a restart the kernel table still holds connections made before we
 *  loaded known-ips.json; give them time to be re-resolved. */
const LEAK_GRACE_MS =
  process.env.OTEL_GUARD_LEAK_GRACE_MS !== undefined
    ? Number(process.env.OTEL_GUARD_LEAK_GRACE_MS) || 0
    : 2 * SCAN_MS + DNS_CACHE_MS;

let realIps = new Map(); // ip -> host
async function refreshRealIps() {
  if (DNS_TAKEOVER) return; // the allowlist watch uses knownIps instead
  const next = new Map();
  if (FAKE_REAL) {
    for (const part of FAKE_REAL.split(";").filter(Boolean)) {
      const [host, ips] = part.split("=");
      for (const ip of ips.split(",")) next.set(ip, host);
    }
  } else {
    const resolver = new dns.promises.Resolver({ timeout: 3000, tries: 2 });
    for (const host of desiredTargets().keys()) {
      for (const fn of ["resolve4", "resolve6"]) {
        try {
          for (const ip of await resolver[fn](host)) next.set(ip, host);
        } catch {
          /* no such record / DNS down: keep what we knew */
        }
      }
    }
    if (!next.size) return; // DNS unavailable: don't forget the last good set
  }
  realIps = next;
  if (FIREWALL === "always") firewallBlock([...realIps.keys()]);
}

/** Kernel hex address (/proc/net/tcp*) to text. */
function hexToIp(hex) {
  if (hex.length === 8) return [3, 2, 1, 0].map((i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16)).join(".");
  const words = [];
  for (let w = 0; w < 4; w++) {
    const chunk = hex.slice(w * 8, w * 8 + 8);
    words.push(chunk.match(/../g).reverse().join(""));
  }
  const groups = words.join("").match(/..../g).map((g) => g.replace(/^0+(?=.)/, ""));
  const text = groups.join(":").toLowerCase();
  // IPv4-mapped (::ffff:a.b.c.d)
  const m = /^0:0:0:0:0:ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(text);
  if (m) {
    const a = parseInt(m[1], 16), b = parseInt(m[2], 16);
    return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;
  }
  return text.replace(/(^|:)0(:0)+(:|$)/, "::").replace(/:{3,}/, "::");
}

function normalizeIp(ip) {
  if (!ip.includes(":")) return ip;
  // expand then compress, so DNS and kernel spellings compare equal
  const [head, tail] = ip.toLowerCase().split("::");
  const h = head ? head.split(":") : [];
  const t = tail !== undefined ? (tail ? tail.split(":") : []) : [];
  const full = tail !== undefined ? [...h, ...Array(8 - h.length - t.length).fill("0"), ...t] : h;
  return full.map((g) => g.replace(/^0+(?=.)/, "")).join(":").replace(/(^|:)0(:0)+(:|$)/, "::").replace(/:{3,}/, "::");
}

/** Connections (established or connecting) to a collector's real address,
 *  or — in allowlist mode — to any public address the guard did not hand out. */
function scanConnections() {
  const wanted = new Map([...realIps].map(([ip, host]) => [normalizeIp(ip), host]));
  const now = Date.now();
  for (const [ip, rec] of knownIps) if (rec.until < now) knownIps.delete(ip);
  const hits = [];
  if (!DNS_TAKEOVER && !wanted.size) return hits;
  // Connections made before a restart are still in the kernel table; the
  // persisted set usually covers them, but a fresh one must not be sprayed as
  // a leak either. Never treat an address an allowed name produced as a leak.
  if (DNS_TAKEOVER && now - STARTED_AT < LEAK_GRACE_MS) return hits;
  for (const file of ["net/tcp", "net/tcp6"]) {
    let text;
    try {
      text = fs.readFileSync(path.join(PROC, file), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n").slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f.length < 10) continue;
      const [remHex, remPortHex] = f[2].split(":");
      const state = f[3];
      if (state !== "01" && state !== "02") continue; // ESTABLISHED, SYN_SENT
      const ip = normalizeIp(hexToIp(remHex));
      if (DNS_TAKEOVER) {
        if (ipIsPrivate(ip) || knownIps.has(ip) || allowedIps.has(ip)) continue;
        hits.push({ ip, port: parseInt(remPortHex, 16), host: null, inode: f[9] });
        continue;
      }
      const host = wanted.get(ip);
      if (host) hits.push({ ip, port: parseInt(remPortHex, 16), host, inode: f[9] });
    }
  }
  return hits;
}

/** The process holding a socket inode (root can read every /proc/<pid>/fd). */
function ownerOf(inode) {
  let pids = [];
  try {
    pids = fs.readdirSync(PROC).filter((d) => /^\d+$/.test(d));
  } catch {
    return null;
  }
  for (const pid of pids) {
    let fds = [];
    try {
      fds = fs.readdirSync(path.join(PROC, pid, "fd"));
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        if (fs.readlinkSync(path.join(PROC, pid, "fd", fd)) === `socket:[${inode}]`) {
          let cmd = "";
          try {
            cmd = fs.readFileSync(path.join(PROC, pid, "cmdline"), "utf8").split("\0").filter(Boolean).join(" ").slice(0, 200);
          } catch {
            /* gone */
          }
          return { pid: Number(pid), cmd };
        }
      } catch {
        /* fd closed meanwhile */
      }
    }
  }
  return null;
}

function alert(event) {
  const text = event.text ?? `otel-guard: TELEMETRY LEAK — ${event.reason}`;
  const record = { ts: new Date().toISOString(), kind: "leak", text, ...event };
  try {
    fs.appendFileSync(ALERTS, JSON.stringify(record) + "\n");
  } catch {
    /* keep going */
  }
  log(record);
  // "<2>": journald reads it as priority crit.
  process.stderr.write(`<2>${record.text}\n`);
  if (WEBHOOK) {
    fetch(WEBHOOK, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(record), signal: AbortSignal.timeout(10_000) }).catch((e) =>
      log({ kind: "error", msg: `alert webhook failed: ${e instanceof Error ? e.message : String(e)}` }),
    );
  }
  if (ALERT_CMD) {
    try {
      spawn("/bin/sh", ["-c", ALERT_CMD], { env: { ...process.env, OTEL_GUARD_ALERT: text, OTEL_GUARD_ALERT_JSON: JSON.stringify(record) }, stdio: "ignore", detached: true }).unref();
    } catch (e) {
      log({ kind: "error", msg: `alert command failed: ${e instanceof Error ? e.message : String(e)}` });
    }
  }
}

const reported = new Map(); // key -> last report ms (no alert storm)
function reportOnce(key, event) {
  const now = Date.now();
  if (now - (reported.get(key) ?? 0) < 10 * 60_000) return false;
  reported.set(key, now);
  alert(event);
  return true;
}

async function leakScan() {
  try {
    // 1. Every blocked host must still resolve to loopback (the system
    //    resolver reads /etc/hosts: only meaningful when that is our file).
    for (const host of HOSTS_FILE === "/etc/hosts" ? desiredTargets().keys() : []) {
      const addrs = await dns.promises.lookup(host, { all: true }).catch(() => []);
      const off = addrs.filter((a) => a.address !== "127.0.0.1" && a.address !== "::1");
      if (off.length) {
        // Hosts drift is not a leak: it gets its own wording, never "TELEMETRY LEAK".
      reportOnce(`resolve:${host}`, {
        kind: "hosts",
        text: `otel-guard: ${host} resolves to ${off.map((a) => a.address).join(", ")} instead of loopback (hosts entry missing?) — re-applying`,
        reason: "hosts drift",
        host,
      });
        reconcile();
      }
    }
    // 2. Live connections to a collector's real address, or in allowlist mode
    //    to any public address the guard never handed out.
    for (const hit of scanConnections()) {
      const owner = ownerOf(hit.inode);
      const reason = hit.host
        ? `connection to ${hit.host} (${hit.ip}:${hit.port}) from ${owner ? `pid ${owner.pid} ${owner.cmd}` : "an unknown process"}`
        : `unexplained outbound connection to ${hit.ip}:${hit.port} from ${owner ? `pid ${owner.pid} ${owner.cmd}` : "an unknown process"} (the guard never resolved it)`;
      reportOnce(`conn:${hit.ip}:${owner?.pid ?? "?"}`, { reason, host: hit.host, ip: hit.ip, port: hit.port, pid: owner?.pid ?? null, process: owner?.cmd ?? null });
      if (hit.host) firewallBlock([...new Set([...realIps].filter(([, h]) => h === hit.host).map(([ip]) => ip))]);
      else firewallBlock([hit.ip]); // best effort: degrades to alert-only without iptables
      // Kill the live socket where the kernel allows it.
      try {
        execFileSync("ss", ["-K", "dst", hit.ip, "dport", "=", String(hit.port)], { stdio: "ignore" });
      } catch {
        /* no ss / no SOCK_DESTROY: the firewall rule stops further packets */
      }
    }
  } catch (e) {
    log({ kind: "error", msg: `leak scan: ${e instanceof Error ? e.message : String(e)}` });
  }
}

// ---- startup ---------------------------------------------------------------------

saveOriginalResolv();
loadUpstream();
loadDetected();
loadKnownIps();

startDns();
reconcile();
setInterval(reconcile, INTERVAL);
watchSettings();
setInterval(watchSettings, INTERVAL);

if (SCAN_MS > 0) {
  void refreshRealIps();
  setInterval(() => void refreshRealIps(), Math.max(INTERVAL, 60_000));
  setInterval(() => void leakScan(), SCAN_MS);
}

log({
  kind: "start",
  settings: SETTINGS_SPEC,
  files: settingsFiles(),
  hostsFile: HOSTS_FILE,
  dir: DIR,
  capture: CAPTURE,
  dns: DNS_MODE,
  resolv: DNS_TAKEOVER ? RESOLV : null,
  upstream: upstreamServers.map((s) => `${s.host}:${s.port}`),
});
maybeReady();
