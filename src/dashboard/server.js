import { createServer } from "node:http";
import { readFile, stat, mkdir, writeFile, rename } from "node:fs/promises";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../");
const publicDir = path.join(root, "dashboard");
const port = Number(process.env.DASHBOARD_PORT || 4173);
const username = process.env.DASHBOARD_USERNAME || "";
const password = process.env.DASHBOARD_PASSWORD || "";
const sessionSecret = process.env.DASHBOARD_SESSION_SECRET || randomBytes(32).toString("hex");
const logFile = process.env.OMNIBOT_LOG_FILE || path.join(os.tmpdir(), "omnibot.log");
const dataRoot = path.resolve(process.env.OMNIBOT_DATA_ROOT || path.join(root, "data"));
const accountNumbers = (process.env.BOT_NUMBERS || "").split(",").map(value => value.replace(/\\D/g, "")).filter(value => /^\\d{8,15}$/.test(value));
const settingsFile = account => path.join(dataRoot, account, "settings.json");
const startedAt = Date.now();
const sessions = new Map();
const maxBodyBytes = 4096;
let failedLogins = 0;
let loginBlockedUntil = 0;

if (!username || username.length > 128 || !password) {
  throw new Error("Remote dashboard requires non-empty DASHBOARD_USERNAME and DASHBOARD_PASSWORD values.");
}
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("DASHBOARD_PORT must be between 1024 and 65535.");

const mime = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml" };
const safeEqual = (left, right) => {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && timingSafeEqual(a, b);
};
const sign = value => createHmac("sha256", sessionSecret).update(value).digest("hex");
function cookies(header = "") {
  return Object.fromEntries(header.split(";").map(part => {
    const index = part.indexOf("=");
    return index < 0 ? ["", ""] : [part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())];
  }).filter(([key]) => key));
}
function authenticated(request) {
  const token = cookies(request.headers.cookie).omnibot_session;
  if (!token) return false;
  const record = sessions.get(token);
  if (!record || record.expiresAt < Date.now()) {
    sessions.delete(token);
    return false;
  }
  return true;
}
function send(response, status, body, headers = {}) {
  response.writeHead(status, { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'", ...headers });
  response.end(body);
}
async function readBody(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBodyBytes) throw new Error("Request body is too large.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}
function requireSameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return;
  const host = request.headers.host;
  if (!host || new URL(origin).host !== host) throw new Error("Cross-origin request rejected.");
}
async function overview() {
  let logBytes = 0;
  try { logBytes = (await stat(logFile)).size; } catch {}
  const total = os.totalmem();
  const free = os.freemem();
  return {
    status: "runner-online",
    hostname: os.hostname(),
    platform: os.platform(),
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    runnerUptimeSeconds: Math.floor(os.uptime()),
    cpuCount: os.cpus().length,
    memory: { totalBytes: total, freeBytes: free, usedBytes: total - free, usedPercent: Math.round(((total - free) / total) * 100) },
    logBytes,
    observedAt: new Date().toISOString()
  };
}
async function logs(url) {
  const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") || 200)));
  const query = (url.searchParams.get("q") || "").slice(0, 200).toLowerCase();
  const level = (url.searchParams.get("level") || "all").toLowerCase();
  let content = "";
  try {
    const info = await stat(logFile);
    const handle = await import("node:fs/promises").then(module => module.open(logFile, "r"));
    try {
      const length = Math.min(info.size, 1024 * 1024);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, Math.max(0, info.size - length));
      content = buffer.toString("utf8");
    } finally { await handle.close(); }
  } catch {}
  const lines = content.split(/\r?\n/).filter(Boolean);
  const filtered = lines.filter(line => {
    if (query && !line.toLowerCase().includes(query)) return false;
    if (level !== "all" && !line.toLowerCase().includes(level)) return false;
    return true;
  });
  return { lines: filtered.slice(-limit), totalLines: lines.length, truncated: content.length >= 1024 * 1024 };
}

async function readAccountSettings() {
  const accounts = [];
  for (let index = 0; index < accountNumbers.length; index++) {
    const number = accountNumbers[index];
    let saved = {};
    try { saved = JSON.parse(await readFile(settingsFile(number), "utf8")); } catch {}
    accounts.push({ index: index + 1, prefix: saved.prefix || process.env.PREFIX || ".", mode: saved.mode === "private" ? "private" : "public" });
  }
  return { accounts };
}
async function saveAccountSettings(body) {
  const prefix = String(body.prefix ?? "").trim();
  const mode = String(body.mode ?? "");
  if (!/^[^\\s]{1,3}$/.test(prefix)) throw new Error("Prefix must be 1–3 characters with no spaces.");
  if (!["public", "private"].includes(mode)) throw new Error("Choose Public or Private mode.");
  if (!accountNumbers.length) throw new Error("No bot accounts were provided to the dashboard.");
  for (const number of accountNumbers) {
    const file = settingsFile(number);
    let saved = {};
    try { saved = JSON.parse(await readFile(file, "utf8")); } catch {}
    const next = { ...saved, prefix, mode };
    await mkdir(path.dirname(file), { recursive: true });
    const temporary = file + ".tmp";
    await writeFile(temporary, JSON.stringify(next, null, 2) + "\\n", { mode: 0o600 });
    await rename(temporary, file);
  }
  return { ok: true, accounts: accountNumbers.length, prefix, mode };
}
async function downloadJobs() {
  let content = "";
  try {
    const info = await stat(logFile);
    const handle = await import("node:fs/promises").then(module => module.open(logFile, "r"));
    try {
      const length = Math.min(info.size, 2 * 1024 * 1024);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, Math.max(0, info.size - length));
      content = buffer.toString("utf8");
    } finally { await handle.close(); }
  } catch {}
  const jobs = new Map();
  for (const line of content.split(/\\r?\\n/)) {
    const at = line.indexOf("DASHBOARD_EVENT:");
    if (at < 0) continue;
    try {
      const event = JSON.parse(line.slice(at + "DASHBOARD_EVENT:".length));
      if (!event.id) continue;
      const job = jobs.get(event.id) || { id: event.id, label: event.label, account: event.account, status: "Downloading", percent: 0, detail: "", updatedAt: event.at };
      if (event.type === "download-start") job.status = "Downloading";
      if (event.type === "download-progress") { job.status = "Downloading"; if (event.percent !== null) job.percent = event.percent; }
      if (event.type === "download-stage") { job.status = "Preparing"; job.detail = event.detail; }
      if (event.type === "download-complete") { job.status = "Completed"; job.percent = 100; job.detail = event.detail; }
      if (event.type === "download-failed") { job.status = "Failed"; job.detail = event.detail; }
      job.updatedAt = event.at || job.updatedAt;
      jobs.set(event.id, job);
    } catch {}
  }
  return [...jobs.values()].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, 100);
}


const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url || "/", "http://127.0.0.1");
    if (request.method === "GET" && url.pathname === "/health") return send(response, 200, "ok", { "content-type": "text/plain" });
    if (request.method === "POST" && url.pathname === "/api/login") {
      requireSameOrigin(request);
      if (Date.now() < loginBlockedUntil) return send(response, 429, JSON.stringify({ error: "Too many login attempts. Try again in 15 minutes." }), { "content-type": "application/json", "retry-after": String(Math.ceil((loginBlockedUntil - Date.now()) / 1000)) });
      const body = await readBody(request);
      if (!safeEqual(body.username || "", username) || !safeEqual(body.password || "", password)) {
        failedLogins += 1;
        if (failedLogins >= 5) loginBlockedUntil = Date.now() + 15 * 60 * 1000;
        return send(response, failedLogins >= 5 ? 429 : 401, JSON.stringify({ error: failedLogins >= 5 ? "Too many login attempts. Try again in 15 minutes." : "Invalid username or password." }), { "content-type": "application/json", ...(failedLogins >= 5 ? { "retry-after": "900" } : {}) });
      }
      failedLogins = 0;
      loginBlockedUntil = 0;
      const token = randomBytes(32).toString("base64url");
      sessions.set(token, { expiresAt: Date.now() + 8 * 60 * 60 * 1000 });
      return send(response, 200, JSON.stringify({ ok: true }), {
        "content-type": "application/json",
        "set-cookie": `omnibot_session=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=28800`
      });
    }
    if (request.method === "POST" && url.pathname === "/api/logout") {
      requireSameOrigin(request);
      const token = cookies(request.headers.cookie).omnibot_session;
      if (token) sessions.delete(token);
      return send(response, 200, JSON.stringify({ ok: true }), {
        "content-type": "application/json",
        "set-cookie": "omnibot_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0"
      });
    }
    if (url.pathname.startsWith("/api/")) {
      if (!authenticated(request)) return send(response, 401, JSON.stringify({ error: "Authentication required." }), { "content-type": "application/json" });
      if (request.method === "GET" && url.pathname === "/api/overview") return send(response, 200, JSON.stringify(await overview()), { "content-type": "application/json" });
      if (request.method === "GET" && url.pathname === "/api/logs") return send(response, 200, JSON.stringify(await logs(url)), { "content-type": "application/json" });
      if (request.method === "GET" && url.pathname === "/api/downloads") return send(response, 200, JSON.stringify({ jobs: await downloadJobs() }), { "content-type": "application/json" });
      if (request.method === "GET" && url.pathname === "/api/settings") return send(response, 200, JSON.stringify(await readAccountSettings()), { "content-type": "application/json" });
      if (request.method === "POST" && url.pathname === "/api/settings") {
        requireSameOrigin(request);
        const result = await saveAccountSettings(await readBody(request));
        return send(response, 200, JSON.stringify(result), { "content-type": "application/json" });
      }
      if (request.method === "GET" && url.pathname === "/api/stats") return send(response, 200, JSON.stringify({ available: false, message: "Download and command instrumentation will populate statistics in a later integration stage." }), { "content-type": "application/json" });
      return send(response, 404, JSON.stringify({ error: "Not found." }), { "content-type": "application/json" });
    }
    if (request.method !== "GET") return send(response, 405, "Method not allowed");
    const requested = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    if (!["index.html", "app.css", "app.js"].includes(requested)) return send(response, 404, "Not found");
    const file = path.join(publicDir, requested);
    const body = await readFile(file);
    return send(response, 200, body, { "content-type": mime[path.extname(file)] || "application/octet-stream" });
  } catch (error) {
    return send(response, 400, JSON.stringify({ error: error.message || "Bad request." }), { "content-type": "application/json" });
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`[dashboard] Listening on 127.0.0.1:${port}`);
});
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => {
  server.close(() => process.exit(0));
});
