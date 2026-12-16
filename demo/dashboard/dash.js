/* Operator dashboard — token in localStorage, all state pulled over the API.
 * Views: login → (forced) password change → console. Polling, not sockets:
 * the dashboard is a back-office surface, a few seconds of lag is invisible
 * in practice and the transport stays trivially simple. */
"use strict";

const TOKEN_KEY = "ocd_token";
const NAME_KEY = "ocd_agent_name";

const $ = (id) => document.getElementById(id);
const views = {
  login: $("view-login"),
  change: $("view-change"),
  console: $("view-console"),
};

let openSessionId = null;
let sessionsTimer = null;
let threadTimer = null;

function show(name) {
  for (const [key, el] of Object.entries(views)) el.hidden = key !== name;
  if (name === "console") startPolling();
  else stopPolling();
}

// ---- api -------------------------------------------------------------------

function token() {
  return localStorage.getItem(TOKEN_KEY) || "";
}

async function api(path, { method = "GET", body, auth = true } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (auth && token()) headers["Authorization"] = `Bearer ${token()}`;
  const res = await fetch(`/dashboard/api${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && auth) {
    localStorage.removeItem(TOKEN_KEY);
    show("login");
    throw new Error("signed out");
  }
  if (res.status === 403 && auth) {
    const payload = await res.json().catch(() => null);
    if (payload?.error?.code === "password_change_required") {
      prepareChangeView({ forced: true });
      throw new Error("password change required");
    }
  }
  return res;
}

async function apiJson(path, opts) {
  const res = await api(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = data?.error?.message || `Request failed (${res.status})`;
    const err = new Error(message);
    err.code = data?.error?.code;
    err.status = res.status;
    throw err;
  }
  return data;
}

// ---- auth views --------------------------------------------------------------

function showError(el, err) {
  el.textContent = err?.message || "Something went wrong.";
  el.hidden = false;
}

$("loginform").addEventListener("submit", async (event) => {
  event.preventDefault();
  const errEl = $("loginerr");
  errEl.hidden = true;
  const password = $("loginpass").value;
  try {
    const res = await fetch("/dashboard/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showError(errEl, { message: data?.error?.message || `Sign-in failed (${res.status})` });
      return;
    }
    localStorage.setItem(TOKEN_KEY, data.sessionToken);
    if (data.passwordChangeRequired) {
      // The password just typed is the current one — prefill it so the forced
      // change is one step, not a re-type.
      prepareChangeView({ forced: true, prefillCurrent: password });
    } else {
      $("loginpass").value = "";
      show("console");
      await refreshSessions();
    }
  } catch {
    showError(errEl, { message: "Network error — could not reach the worker." });
  }
});

function prepareChangeView({ forced, prefillCurrent } = {}) {
  $("changecur").value = prefillCurrent || "";
  $("changenext").value = "";
  $("changerep").value = "";
  $("changeerr").hidden = true;
  $("changehint").textContent = forced
    ? "The bootstrap password must be replaced before the dashboard is usable. It stays valid as the recovery path only."
    : "Changing the password signs out every other session.";
  $("changecancel").hidden = !!forced;
  show("change");
  $(prefillCurrent ? "changenext" : "changecur").focus();
}

$("changecancel").addEventListener("click", () => show("console"));

$("changeform").addEventListener("submit", async (event) => {
  event.preventDefault();
  const errEl = $("changeerr");
  errEl.hidden = true;
  const currentPassword = $("changecur").value;
  const nextPassword = $("changenext").value;
  if (nextPassword !== $("changerep").value) {
    showError(errEl, { message: "The two new passwords do not match." });
    return;
  }
  if (nextPassword.length < 10) {
    showError(errEl, { message: "New password must be at least 10 characters." });
    return;
  }
  try {
    const res = await fetch("/dashboard/api/change-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ currentPassword, nextPassword }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showError(errEl, { message: data?.error?.message || `Change failed (${res.status})` });
      return;
    }
    localStorage.setItem(TOKEN_KEY, data.sessionToken);
    $("loginpass").value = "";
    show("console");
    await refreshSessions();
  } catch {
    showError(errEl, { message: "Network error — could not reach the worker." });
  }
});

$("logoutbtn").addEventListener("click", async () => {
  try {
    await api("/logout", { method: "POST" });
  } catch { /* signing out locally regardless */ }
  localStorage.removeItem(TOKEN_KEY);
  openSessionId = null;
  show("login");
});

$("pwbtn").addEventListener("click", () => prepareChangeView({ forced: false }));

// ---- console -----------------------------------------------------------------

const agentNameInput = $("agentname");
agentNameInput.value = localStorage.getItem(NAME_KEY) || "Support";
agentNameInput.addEventListener("change", () => {
  localStorage.setItem(NAME_KEY, agentNameInput.value.trim() || "Support");
});

function relTime(ms) {
  const delta = Date.now() - ms;
  if (delta < 60e3) return "just now";
  if (delta < 3600e3) return `${Math.floor(delta / 60e3)}m ago`;
  if (delta < 86400e3) return `${Math.floor(delta / 3600e3)}h ago`;
  return `${Math.floor(delta / 86400e3)}d ago`;
}

async function refreshSessions() {
  let list;
  try {
    list = await apiJson("/sessions");
  } catch {
    return; // auth transitions already handled inside api()
  }
  const box = $("sessions");
  box.replaceChildren();
  if (!Array.isArray(list) || list.length === 0) {
    const none = document.createElement("div");
    none.className = "sessnone";
    none.textContent = "No conversations yet. They appear here the moment a visitor starts a chat.";
    box.append(none);
    return;
  }
  for (const s of list) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "sess" + (s.sessionId === openSessionId ? " active" : "");
    const n = document.createElement("div");
    n.className = "n";
    const name = document.createElement("span");
    name.textContent = s.name;
    const time = document.createElement("time");
    time.textContent = relTime(s.lastActive);
    n.append(name, time);
    const e = document.createElement("div");
    e.className = "e";
    e.textContent = s.email;
    btn.append(n, e);
    btn.addEventListener("click", () => openThread(s.sessionId));
    box.append(btn);
  }
}

async function openThread(sessionId) {
  openSessionId = sessionId;
  $("threadempty").hidden = true;
  $("threadview").hidden = false;
  await refreshThread();
  await refreshSessions(); // repaint active state
  clearInterval(threadTimer);
  threadTimer = setInterval(() => {
    if (!document.hidden && openSessionId) refreshThread();
  }, 3000);
}

async function refreshThread() {
  if (!openSessionId) return;
  let data;
  try {
    const res = await api(`/thread/${openSessionId}`);
    if (res.status === 404) {
      data = { user: null, history: [] };
    } else {
      data = await res.json();
    }
  } catch {
    return;
  }
  $("tname").textContent = data.user?.name || "Visitor";
  $("tmail").textContent = data.user?.email || "";
  const box = $("msgs");
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  box.replaceChildren();
  for (const m of data.history || []) {
    const div = document.createElement("div");
    div.className = `m ${m.from}`;
    if (m.from === "agent") {
      const meta = document.createElement("span");
      meta.className = "meta";
      meta.textContent = `${m.agentName || "agent"} · ${relTime(m.ts)}`;
      div.append(meta);
    }
    div.append(document.createTextNode(m.text));
    box.append(div);
  }
  if (atBottom) box.scrollTop = box.scrollHeight;
}

$("replyform").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!openSessionId) return;
  const errEl = $("replyerr");
  errEl.hidden = true;
  const input = $("replytext");
  const text = input.value.trim();
  if (!text) return;
  input.disabled = true;
  try {
    const data = await apiJson(`/thread/${openSessionId}/reply`, {
      method: "POST",
      body: { text, agentName: agentNameInput.value.trim() || "Support" },
    });
    input.value = "";
    if (data.mirrorError) {
      showError(errEl, { message: `Delivered to the visitor, but mirroring to the team inbox failed: ${data.mirrorError}` });
    }
    await refreshThread();
    await refreshSessions();
  } catch (err) {
    showError(errEl, err);
  } finally {
    input.disabled = false;
    input.focus();
  }
});

function startPolling() {
  if (sessionsTimer) return;
  sessionsTimer = setInterval(() => {
    if (!document.hidden) refreshSessions();
  }, 5000);
}

function stopPolling() {
  if (sessionsTimer) clearInterval(sessionsTimer);
  if (threadTimer) clearInterval(threadTimer);
  sessionsTimer = null;
  threadTimer = null;
}

// ---- boot --------------------------------------------------------------------

(async function boot() {
  if (!token()) {
    show("login");
    return;
  }
  try {
    const me = await apiJson("/me");
    if (me.passwordChangeRequired) {
      prepareChangeView({ forced: true });
      return;
    }
    show("console");
    await refreshSessions();
  } catch {
    // api() already routed 401 to login and 403 to the change view; only a
    // network-level failure lands here, and login is the safe fallback.
    if (views.login.hidden && views.change.hidden) show("login");
  }
})();
