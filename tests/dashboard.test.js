import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

let child;
let baseUrl;
let tempDir;
let cookie = "";

test("remote dashboard protects APIs and serves live runner/log data", async t => {
  tempDir = await mkdtemp(path.join(os.tmpdir(), "omnibot-dashboard-test-"));
  const logFile = path.join(tempDir, "omnibot.log");
  await writeFile(logFile, "[supervisor] Bot 1 connected\n[supervisor] Warning: test warning\n");
  const portServer = createServer();
  await new Promise(resolve => portServer.listen(0, "127.0.0.1", resolve));
  const port = portServer.address().port;
  await new Promise(resolve => portServer.close(resolve));
  baseUrl = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ["src/dashboard/server.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DASHBOARD_PORT: String(port),
      DASHBOARD_USERNAME: "dashboard-test",
      DASHBOARD_PASSWORD: "abc",
      DASHBOARD_SESSION_SECRET: "test-session-secret",
      OMNIBOT_LOG_FILE: logFile,
      OMNIBOT_DATA_ROOT: path.join(tempDir, "data"),
      BOT_NUMBERS: "94781276319",
      PREFIX: "."
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  t.after(async () => {
    child?.kill("SIGTERM");
    await new Promise(resolve => setTimeout(resolve, 100));
    await rm(tempDir, { recursive: true, force: true });
  });

  let ready = false;
  for (let attempt = 0; attempt < 40; attempt++) {
    if (child.exitCode !== null) break;
    try {
      const response = await fetch(baseUrl + "/health");
      if (response.ok) { ready = true; break; }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(ready, true, "dashboard server should become healthy; output: " + output);

  const unauthorized = await fetch(baseUrl + "/api/overview");
  assert.equal(unauthorized.status, 401);

  const badLogin = await fetch(baseUrl + "/api/login", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "dashboard-test", password: "incorrect-password" })
  });
  assert.equal(badLogin.status, 401);

  const login = await fetch(baseUrl + "/api/login", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "dashboard-test", password: "abc" })
  });
  assert.equal(login.status, 200);
  cookie = login.headers.get("set-cookie").split(";")[0];
  assert.match(login.headers.get("set-cookie"), /HttpOnly/);
  assert.match(login.headers.get("set-cookie"), /SameSite=Strict/);

  const overview = await fetch(baseUrl + "/api/overview", { headers: { cookie } });
  assert.equal(overview.status, 200);
  const data = await overview.json();
  assert.equal(data.status, "runner-online");
  assert.ok(data.memory.totalBytes > 0);
  assert.ok(data.cpuCount > 0);

  const logs = await fetch(baseUrl + "/api/logs?level=all", { headers: { cookie } });
  assert.equal(logs.status, 200);
  const logData = await logs.json();
  assert.equal(logData.lines.length, 2);
  assert.match(logData.lines[0], /Bot 1 connected/);

  const initialSettings = await fetch(baseUrl + "/api/settings", { headers: { cookie } });
  assert.equal(initialSettings.status, 200);
  assert.equal((await initialSettings.json()).accounts[0].prefix, ".");

  const savedSettings = await fetch(baseUrl + "/api/settings", {
    method: "POST", headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ prefix: "!", mode: "private" })
  });
  assert.equal(savedSettings.status, 200);
  assert.equal((await savedSettings.json()).accounts, 1);
  const persisted = JSON.parse(await readFile(path.join(tempDir, "data", "94781276319", "settings.json"), "utf8"));
  assert.equal(persisted.prefix, "!");
  assert.equal(persisted.mode, "private");

  await writeFile(logFile, '[supervisor] DASHBOARD_EVENT:' + JSON.stringify({
    id: "test-download", type: "download-progress", label: "example.com",
    account: "1", percent: 42, detail: "42 MB received", at: new Date().toISOString()
  }) + "\\n', { flag: "a" });
  const downloads = await fetch(baseUrl + "/api/downloads", { headers: { cookie } });
  assert.equal(downloads.status, 200);
  const jobs = await downloads.json();
  assert.equal(jobs.jobs[0].id, "test-download");
  assert.equal(jobs.jobs[0].percent, 42);

  const logout = await fetch(baseUrl + "/api/logout", { method: "POST", headers: { cookie } });
  assert.equal(logout.status, 200);
  const afterLogout = await fetch(baseUrl + "/api/overview", { headers: { cookie } });
  assert.equal(afterLogout.status, 401);
  for (let attempt = 0; attempt < 4; attempt++) {
    const failed = await fetch(baseUrl + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "wrong", password: "wrong" }) });
    assert.equal(failed.status, 401);
  }
  const locked = await fetch(baseUrl + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "wrong", password: "wrong" }) });
  assert.equal(locked.status, 429);
  assert.equal(locked.headers.get("retry-after"), "900");

  const page = await fetch(baseUrl + "/");
  assert.equal(page.status, 200);
  assert.match(await page.text(), /OmniBot Control Panel/);
});
