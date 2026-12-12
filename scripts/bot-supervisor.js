import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import dotenv from "dotenv";
import { readFile } from "node:fs/promises";

const settings = dotenv.parse(await readFile("settings.txt", "utf8"));
const rawNumbers = settings.BOT_NUMBERS || settings.BOT_NUMBER || process.env.BOT_NUMBERS || process.env.BOT_NUMBER || "";
const numbers = rawNumbers.split(",").map(value => value.replace(/\D/g, "")).filter(Boolean);
if (!numbers.length || numbers.some(number => !/^\d{8,15}$/.test(number)) || new Set(numbers).size !== numbers.length) {
  throw new Error("BOT_NUMBERS in settings.txt must contain unique international phone numbers (digits only).");
}
if (numbers.length > 20) throw new Error("A maximum of 20 bot accounts is supported.");
const selectedInput = String(process.env.OMNIBOT_START_ACCOUNTS || "all").replace(/\s/g, "");
const selected = selectedInput === "all"
  ? numbers.map((_, index) => index + 1)
  : selectedInput.split(",").map(Number);
if (!selected.length || selected.some(index => !Number.isInteger(index) || index < 1 || index > numbers.length) || new Set(selected).size !== selected.length) {
  throw new Error("OMNIBOT_START_ACCOUNTS must be all or valid account indexes such as 1,2.");
}

const root = process.cwd();
const ownerNumber = (settings.OWNER_NUMBER || "").replace(/\D/g, "");
const prefix = settings.PREFIX || ".";
const authMethod = (settings.AUTH_METHOD || "pairing").toLowerCase();
if (!["qr", "pairing", "both"].includes(authMethod)) throw new Error("AUTH_METHOD must be qr, pairing, or both.");

const token = randomBytes(32).toString("hex");
const server = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const supplied = request.headers.authorization?.replace(/^Bearer\s+/i, "") || "";
  const a = Buffer.from(supplied);
  const b = Buffer.from(token);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    response.writeHead(403).end("Forbidden");
    return;
  }
  if (request.method !== "POST" || request.url !== "/command") {
    response.writeHead(404).end("Not found");
    return;
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const result = await handleCommand(body);
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
  } catch (error) {
    response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, message: error.message }));
  }
});
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
const port = server.address().port;

const bots = new Map(numbers.map((number, offset) => [offset + 1, {
  index: offset + 1, number, child: null, status: "stopped", restartRequested: false, intentionalStop: false,
  crashCount: 0, startedAt: 0, restartTimer: null
}]));
let shuttingDown = false;
let startupComplete = false;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function statusText() {
  return [...bots.values()].map(bot =>
    `• Bot ${bot.index} (${bot.number}): ${bot.status}`
  ).join("\n");
}

async function startBot(bot) {
  if (shuttingDown || bot.child || bot.status === "starting") return;
  bot.status = "starting";
  bot.intentionalStop = false;
  const sessionDir = path.join(root, "auth_info", bot.number);
  const dataDir = path.join(root, "data", bot.number);
  const tempDir = path.join(root, "temp", bot.number);
  await Promise.all([mkdir(sessionDir, { recursive: true }), mkdir(dataDir, { recursive: true }), mkdir(tempDir, { recursive: true })]);
  const childEnv = { ...process.env };
  // Keep the workflow token inside the supervisor; bot plugins do not need it.
  delete childEnv.GITHUB_TOKEN;
  delete childEnv.GH_TOKEN;
  const env = {
    ...childEnv,
    BOT_NUMBER: bot.number,
    PAIRING_PHONE_NUMBER: bot.number,
    OWNER_NUMBER: ownerNumber,
    AUTH_METHOD: authMethod,
    PREFIX: prefix,
    SESSION_DIR: sessionDir,
    DATA_DIR: dataDir,
    TEMP_DIR: tempDir,
    OMNIBOT_CONTROL_URL: `http://127.0.0.1:${port}/command`,
    OMNIBOT_CONTROL_TOKEN: token,
    OMNIBOT_ACCOUNT_INDEX: String(bot.index),
    OMNIBOT_SESSION_VALID_MARKER: path.join(process.env.RUNNER_TEMP || "/tmp", `omnibot-${bot.number}-valid`),
    OMNIBOT_SESSION_INVALID_MARKER: path.join(process.env.RUNNER_TEMP || "/tmp", `omnibot-${bot.number}-invalid`)
  };
  bot.child = spawn(process.execPath, ["src/index.js"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  bot.startedAt = Date.now();
  const child = bot.child;
  const logPrefix = `[Bot ${bot.index} ${bot.number}] `;
  for (const stream of [child.stdout, child.stderr]) {
    let pending = "";
    stream.setEncoding("utf8");
    stream.on("data", chunk => {
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop() || "";
      for (const line of lines) console.log(logPrefix + line);
    });
    stream.on("end", () => { if (pending) console.log(logPrefix + pending); });
  }
  child.once("error", error => {
    bot.status = "failed to spawn";
    console.error(logPrefix + error.message);
  });
  bot.status = "running";
  console.log(`[supervisor] Started Bot ${bot.index} (${bot.number}), PID ${child.pid}`);
  child.once("exit", async (code, signal) => {
    if (bot.child !== child) return;
    bot.child = null;
    if (shuttingDown) {
      bot.status = "stopped";
      return;
    }
    if (bot.restartRequested) {
      bot.restartRequested = false;
      bot.status = "restarting";
      await sleep(800);
      await startBot(bot);
      return;
    }
    if (code === 42) {
      bot.status = "pairing again";
      console.warn(`[supervisor] WhatsApp invalidated Bot ${bot.index}; restarting it with fresh authentication.`);
      await rm(path.join(root, "auth_info", bot.number), { recursive: true, force: true });
      await sleep(1200);
      await startBot(bot);
      return;
    }
    const runtimeMs = bot.startedAt ? Date.now() - bot.startedAt : 0;
    bot.startedAt = 0;
    if (runtimeMs >= 120000) bot.crashCount = 0;

    console.log(`[supervisor] Bot ${bot.index} exited: code=${code}, signal=${signal}, runtime=${Math.round(runtimeMs / 1000)}s`);

    // A clean exit is intentional (.shutdown). Unexpected failures are
    // restarted with bounded exponential backoff so transient Baileys errors
    // do not leave an account silently dead while the Actions job stays alive.
    if (code !== 0) {
      bot.crashCount += 1;
      const maxCrashRestarts = 8;
      if (bot.crashCount <= maxCrashRestarts) {
        const delayMs = Math.min(60000, 2000 * (2 ** (bot.crashCount - 1)));
        bot.status = `crashed; retry ${bot.crashCount}/${maxCrashRestarts} in ${Math.ceil(delayMs / 1000)}s`;
        console.warn(`[supervisor] Bot ${bot.index} will restart after an unexpected exit (attempt ${bot.crashCount}/${maxCrashRestarts}) in ${Math.ceil(delayMs / 1000)}s.`);
        bot.restartTimer = setTimeout(async () => {
          bot.restartTimer = null;
          if (shuttingDown || bot.child) return;
          try {
            await startBot(bot);
          } catch (error) {
            bot.status = "restart failed";
            console.error(`[supervisor] Could not restart Bot ${bot.index}: ${error.stack || error}`);
          }
        }, delayMs);
        return;
      }
      bot.status = `failed after ${maxCrashRestarts} restart attempts (exit ${code ?? signal})`;
      console.error(`[supervisor] Bot ${bot.index} reached the crash-restart limit; manual .rerun ${bot.index} is required.`);
    } else {
      bot.status = "stopped";
      // A clean exit is the .shutdown path. Keep the supervisor alive while any
      // selected account is still running, but finish the Actions job when the
      // last selected bot has shut down.
    }
    const noSelectedBotsRunning = startupComplete && selected.every(index => {
      const candidate = bots.get(index);
      return !candidate.child && !candidate.restartRequested &&
        !["starting", "running", "restarting", "pairing again"].includes(candidate.status);
    });
    if (code === 0 && noSelectedBotsRunning) {
      await shutdown("all selected bots stopped");
    }
  });
}

async function restartBot(bot) {
  if (bot.restartRequested) return `Bot ${bot.index} is already restarting.`;
  if (bot.restartTimer) {
    clearTimeout(bot.restartTimer);
    bot.restartTimer = null;
    bot.crashCount = 0;
    bot.status = "stopped";
    await startBot(bot);
    return `Bot ${bot.index} had a crash-restart queued; starting it immediately.`;
  }
  if (!bot.child) {
    bot.crashCount = 0;
    await startBot(bot);
    return `Bot ${bot.index} was stopped; starting it now.`;
  }
  bot.restartRequested = true;
  bot.status = "restarting";
  const child = bot.child;
  setTimeout(() => { if (bot.child === child) child.kill("SIGTERM"); }, 1200).unref();
  return `Restart requested for Bot ${bot.index}. Its WhatsApp session will be saved before reconnecting.`;
}

async function dispatchUpdate(reason = "manual .update") {
  const token = process.env.GITHUB_TOKEN;
  const repository = process.env.GITHUB_REPOSITORY;
  if (!token || !repository) {
    throw new Error("Self-update is unavailable: the GitHub Actions token is missing.");
  }
  const ref = process.env.GITHUB_REF_NAME || "main";
  const response = await fetch(`https://api.github.com/repos/${repository}/actions/workflows/whatsapp.yml/dispatches`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "x-github-api-version": "2022-11-28"
    },
    body: JSON.stringify({ ref, inputs: { accounts: selected.join(",") } })
  });
  if (response.status !== 204) {
    const detail = (await response.text()).slice(0, 500);
    throw new Error(`GitHub could not queue the updated run (HTTP ${response.status}). ${detail}`);
  }
  console.log(`[supervisor] Workflow run queued (${reason}) from branch "${ref}" for accounts: ${selected.join(",")}`);
  setTimeout(() => void shutdown("self-update dispatched: " + reason), 2500).unref();
  return {
    ok: true,
    message: `🚀 *Update queued!* I’ll save the WhatsApp session, stop this run, and restart from the latest code on *${ref}*. No QR or pairing should be needed.`
  };
}

async function runScheduledUpdate() {
  if (shuttingDown) return;
  try {
    await dispatchUpdate("automatic 5-hour refresh");
  } catch (error) {
    console.error("[supervisor] Automatic 5-hour refresh could not be queued; retrying in 5 minutes:", error.message);
    const retry = setTimeout(() => void runScheduledUpdate(), 5 * 60 * 1000);
    retry.unref();
  }
}

async function handleCommand(body) {
  const action = String(body.action || "");
  if (action === "status") return { ok: true, message: "🤖 *OmniBot status*\n" + statusText() };
  if (action === "update") {
    const result = await dispatchUpdate("manual .update");
    return result;
  }
  if (action !== "rerun") throw new Error("Unknown supervisor command.");
  const target = String(body.target || "").toLowerCase();
  if (target === "all") {
    const results = await Promise.all([...bots.values()].map(restartBot));
    return { ok: true, message: "🔄 *Restarting all configured bots*\n" + results.map(value => "• " + value).join("\n") };
  }
  if (!/^\d+$/.test(target)) throw new Error("Use .rerun 1, .rerun 2, or .rerun all.");
  const bot = bots.get(Number(target));
  if (!bot) throw new Error(`Bot ${target} is not configured. Configured bots: 1-${numbers.length}.`);
  return { ok: true, message: "🔄 " + await restartBot(bot) };
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[supervisor] ${signal} received; gracefully stopping all bot processes.`);
  server.close();
  const children = [...bots.values()].filter(bot => bot.child);
  for (const bot of children) {
    bot.intentionalStop = true;
    bot.child.kill("SIGTERM");
  }
  await Promise.race([
    Promise.all(children.map(bot => new Promise(resolve => {
      const child = bot.child;
      if (!child) return resolve();
      child.once("exit", resolve);
    }))),
    sleep(12000)
  ]);
  for (const bot of bots.values()) {
    if (bot.child) bot.child.kill("SIGKILL");
    bot.child = null;
    bot.status = "stopped";
  }
  process.exit(0);
}
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

console.log(`[supervisor] Managing ${numbers.length} configured account(s) in one Actions job.`);
console.log(`[supervisor] Initially starting account(s): ${selected.join(", ")}`);
for (const index of selected) await startBot(bots.get(index));
startupComplete = true;
// Refresh the Actions runner before its six-hour hard limit. The new workflow
// queues behind this run, allowing encrypted sessions to be saved first.
const autoUpdateTimer = setTimeout(() => void runScheduledUpdate(), 5 * 60 * 60 * 1000);
autoUpdateTimer.unref();
// Handle a bot that exited cleanly while the remaining selected accounts were starting.
if (selected.every(index => !bots.get(index).child && bots.get(index).status === "stopped")) {
  await shutdown("all selected bots stopped during startup");
}
console.log("[supervisor] Owner commands: .update, .rerun 1, .rerun 2, .rerun all, .status");
