#!/usr/bin/env node
/**
 * One-time Telegram setup. Run after `wrangler deploy` and after storing
 * secrets. Reads env vars — never paste the token as an argument.
 *
 *   export TELEGRAM_BOT_TOKEN=...        # from @BotFather
 *   export TELEGRAM_WEBHOOK_SECRET=...   # the same value you `wrangler secret put`
 *   export WORKER_URL=https://chatflare.<acct>.workers.dev
 *
 *   npm run setup:telegram
 */
const token = process.env.TELEGRAM_BOT_TOKEN;
const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
const workerUrl = (process.env.WORKER_URL ?? "").replace(/\/$/, "");

if (!token || !secret || !workerUrl) {
  console.error("Need TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET and WORKER_URL env vars.");
  process.exit(1);
}

const api = `https://api.telegram.org/bot${token}`;
const call = async (method, payload) => {
  const res = await fetch(`${api}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await res.json();
  if (!body.ok) throw new Error(`${method}: ${body.description}`);
  return body.result;
};

const me = await call("getMe", {});
console.log(`Bot: @${me.username} (${me.id})`);

const webhook = await call("setWebhook", {
  url: `${workerUrl}/webhook/telegram`,
  secret_token: secret,
  allowed_updates: ["message"],
  drop_pending_updates: true,
});
console.log("setWebhook:", webhook);

const info = await call("getWebhookInfo", {});
console.log("Webhook:", info.url);
console.log(
  "\nDone. Reminder: the supergroup must have Topics enabled and the bot must be an admin.\n" +
    "Set TELEGRAM_CHAT_ID to the group's id (negative, starts with -100) in the Cloudflare dashboard (Settings -> Variables and Secrets).",
);
