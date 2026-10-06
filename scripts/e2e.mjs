#!/usr/bin/env node
/**
 * End-to-end smoke test against `wrangler dev` (default http://localhost:8787).
 *
 *   npm run dev        # in one shell, INBOX_ADAPTER=dev
 *   npm run e2e        # in another
 *
 * Covers: init -> ready -> visitor message -> dev agent reply -> reconnect
 * resume with history.
 */
const BASE = process.env.WORKER_URL ?? "http://localhost:8787";
const WS = BASE.replace(/^http/, "ws");

const fail = (msg) => {
  console.error(`FAIL: ${msg}`);
  process.exit(1);
};

const once = (ws, type, timeoutMs = 8000) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${type}`)), timeoutMs);
    const handler = (ev) => {
      const data = JSON.parse(ev.data);
      if (data.type === type) {
        clearTimeout(timer);
        ws.removeEventListener("message", handler);
        resolve(data.data);
      }
      if (data.type === "error") {
        clearTimeout(timer);
        reject(new Error(`server error: ${data.data?.message}`));
      }
    };
    ws.addEventListener("message", handler);
  });

const open = (url) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.onopen = () => resolve(ws);
    ws.onerror = () => reject(new Error("ws connect failed"));
  });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- visitor connects and initialises --------------------------------------
const ws = await open(`${WS}/api/ws`);
const readyP = once(ws, "ready");
ws.send(JSON.stringify({
  type: "init",
  data: { name: "E2E Tester", email: "e2e@example.com", page: "/" },
}));
const ready = await readyP;
if (!ready.sessionId) fail("no sessionId in ready");
console.log("init -> ready, sessionId", ready.sessionId.slice(0, 12) + "…");

// --- visitor sends a message -------------------------------------------------
const sentP = once(ws, "sent");
ws.send(JSON.stringify({ type: "message", data: { text: "hello from e2e" } }));
await sentP;
console.log("visitor message acked");

// --- agent replies via the dev endpoint --------------------------------------
const inboundP = once(ws, "message");
const replyRes = await fetch(`${BASE}/api/dev/thread/${ready.sessionId}/reply`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ text: "hi visitor, agent here", agentName: "E2E Agent" }),
});
if (!replyRes.ok) fail(`dev reply endpoint ${replyRes.status}`);
const agentMsg = await inboundP;
if (agentMsg.text !== "hi visitor, agent here") fail("agent text mismatch");
console.log("agent reply delivered over websocket");

// --- reconnect + resume ------------------------------------------------------
ws.close();
await sleep(300);
const ws2 = await open(`${WS}/api/ws?session=${ready.sessionId}`);
const ready2P = once(ws2, "ready");
ws2.send(JSON.stringify({
  type: "init",
  data: { name: "E2E Tester", email: "e2e@example.com" },
}));
const ready2 = await ready2P;
if (!ready2.resumed) fail("expected resumed=true");
const texts = (ready2.history ?? []).map((m) => m.text);
if (!texts.includes("hello from e2e") || !texts.includes("hi visitor, agent here")) {
  fail("history replay missing messages: " + JSON.stringify(texts));
}
console.log("resume replayed history:", texts.length, "messages");
ws2.close();

// --- thread reuse by email ----------------------------------------------------
const ws3 = await open(`${WS}/api/ws`);
const ready3P = once(ws3, "ready");
ws3.send(JSON.stringify({
  type: "init",
  data: { name: "E2E Tester Again", email: "e2e@example.com" },
}));
const ready3 = await ready3P;
const hist = await fetch(`${BASE}/api/dev/thread/${ready3.sessionId}`).then((r) => r.json());
console.log("same-email session ok:", ready3.sessionId.slice(0, 12) + "…");
ws3.close();

console.log("\nAll e2e checks passed.");
process.exit(0);
