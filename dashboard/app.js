const $ = selector => document.querySelector(selector);
const login = $("#login");
const app = $("#app");
let activePage = "overview";
let pollTimer;
let currentLogs = [];
async function api(url, options = {}) {
  const response = await fetch(url, { credentials: "same-origin", cache: "no-store", ...options });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401) showLogin();
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}
function showLogin() { clearInterval(pollTimer); app.classList.add("hidden"); login.classList.remove("hidden"); }
function showApp() { login.classList.add("hidden"); app.classList.remove("hidden"); startPolling(); }
function duration(seconds) {
  const s = Math.max(0, Number(seconds) || 0);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return [h,m,r].map(v => String(v).padStart(2,"0")).join(":");
}
function page(name) {
  activePage = name;
  document.querySelectorAll("[data-page]").forEach(button => button.classList.toggle("active", button.dataset.page === name));
  document.querySelectorAll(".page").forEach(section => section.classList.toggle("hidden", section.id !== `page-${name}`));
  if (name === "console") loadLogs();
}
async function loadOverview() {
  const data = await api("/api/overview");
  $("#runner-status").textContent = "Online";
  $("#runner-host").textContent = data.hostname;
  $("#memory").textContent = data.memory.usedPercent + "%";
  $("#memory-detail").textContent = `${(data.memory.usedBytes/1024**3).toFixed(2)} / ${(data.memory.totalBytes/1024**3).toFixed(2)} GB`;
  $("#cpu").textContent = data.cpuCount;
  $("#uptime").textContent = duration(data.uptimeSeconds);
  $("#observed").textContent = new Date(data.observedAt).toLocaleTimeString();
  $("#runtime-details").innerHTML = "";
  const details = [["Platform",data.platform],["Runner uptime",duration(data.runnerUptimeSeconds)],["CPU cores",data.cpuCount],["Captured log size",`${(data.logBytes/1024).toFixed(1)} KB`]];
  for (const [label,value] of details) {
    const item=document.createElement("div"); item.className="detail";
    const key=document.createElement("span"); key.textContent=label;
    const val=document.createElement("strong"); val.textContent=value;
    item.append(key,val); $("#runtime-details").append(item);
  }
  $("#connection").innerHTML = "<i></i> Connected";
}
async function loadLogs() {
  const params = new URLSearchParams({limit:"500",q:$("#log-search").value,level:$("#log-level").value});
  const data = await api("/api/logs?"+params);
  currentLogs = data.lines;
  $("#line-count").textContent = `${data.totalLines} lines${data.truncated ? " · last 1 MB" : ""}`;
  $("#log-output").textContent = currentLogs.join("\n") || "No matching log entries.";
  if ($("#auto-scroll").checked) $("#log-output").scrollTop = $("#log-output").scrollHeight;
}
function startPolling() {
  clearInterval(pollTimer);
  const tick = async () => {
    try { if (activePage === "overview") await loadOverview(); if (activePage === "console") await loadLogs(); }
    catch (error) { $("#connection").textContent = "Disconnected"; }
  };
  tick(); pollTimer = setInterval(tick, 3000);
}
$("#login-form").addEventListener("submit", async event => {
  event.preventDefault();
  const loginForm = event.currentTarget;
  $("#login-error").textContent = "";
  const form = new FormData(event.currentTarget);
  try {
    await api("/api/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({username:form.get("username"),password:form.get("password")})});
    loginForm.reset(); showApp();
  } catch(error) { $("#login-error").textContent=error.message; }
});
$("#logout").addEventListener("click",async()=>{try{await api("/api/logout",{method:"POST"});}finally{showLogin();}});
document.querySelectorAll("[data-page]").forEach(button=>button.addEventListener("click",()=>page(button.dataset.page)));
$("#refresh").addEventListener("click",()=>loadOverview().catch(error=>$("#connection").textContent=error.message));
$("#log-search").addEventListener("input",()=>loadLogs().catch(()=>{}));
$("#log-level").addEventListener("change",()=>loadLogs().catch(()=>{}));
$("#clear-view").addEventListener("click",()=>{$("#log-output").textContent="View cleared. Source logs are unchanged.";});
$("#save-log").addEventListener("click",()=>{const blob=new Blob([currentLogs.join("\n")],{type:"text/plain"});const url=URL.createObjectURL(blob);const a=document.createElement("a");a.href=url;a.download="omnibot-live-log.txt";a.click();URL.revokeObjectURL(url);});
api("/api/overview").then(showApp).catch(showLogin);