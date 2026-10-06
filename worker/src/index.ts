/**
 * chatflare worker — entrypoint.
 *
 *   GET  /api/config                       widget bootstrap (ws url, turnstile sitekey)
 *   GET  /api/ws[?session=<id>]            WebSocket upgrade -> ChatSessionDO
 *   POST /webhook/telegram                 agent replies in forum topics (telegram adapter)
 *   GET  /api/dev/sessions                 dev console: list sessions
 *   GET  /api/dev/thread/:sessionId        dev console: read a thread
 *   POST /api/dev/thread/:sessionId/reply  dev console: inject an agent reply
 *   *                                    static assets (demo site)
 */

import type { Env } from "./types.ts";
import { parseTelegramUpdate, type TelegramUpdate } from "./adapters/telegram.ts";

export { ChatSessionDO } from "./session-do.ts";
export { RouterDO } from "./router-do.ts";

function corsOk(request: Request, env: Env): boolean {
  const allowed = env.ALLOWED_ORIGINS.trim();
  if (!allowed || allowed === "*") return true;
  const origin = request.headers.get("Origin") ?? "";
  return allowed
    .split(",")
    .map((o) => o.trim())
    .includes(origin);
}

function sessionStub(env: Env, sessionId: string): DurableObjectStub {
  return env.CHAT_SESSIONS.get(env.CHAT_SESSIONS.idFromString(sessionId));
}

function routerStub(env: Env): DurableObjectStub {
  return env.ROUTER.get(env.ROUTER.idFromName("router"));
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // --- WebSocket upgrade -------------------------------------------------
    if (path === "/api/ws") {
      if (!corsOk(request, env)) return new Response("forbidden origin", { status: 403 });
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("expected websocket", { status: 426 });
      }
      const sessionId = url.searchParams.get("session");
      let stub: DurableObjectStub;
      try {
        stub = sessionId
          ? sessionStub(env, sessionId)
          : env.CHAT_SESSIONS.get(env.CHAT_SESSIONS.newUniqueId());
      } catch {
        return new Response("invalid session id", { status: 400 });
      }
      return stub.fetch("https://session/ws", request);
    }

    // --- widget bootstrap ---------------------------------------------------
    if (path === "/api/config") {
      if (!corsOk(request, env)) return new Response("forbidden origin", { status: 403 });
      const proto = url.protocol === "https:" ? "wss" : "ws";
      return Response.json({
        wsUrl: `${proto}://${url.host}/api/ws`,
        turnstileSiteKey: env.TURNSTILE_SITE_KEY || null,
      });
    }

    // --- Telegram webhook ---------------------------------------------------
    if (path === "/webhook/telegram" && request.method === "POST") {
      let update: TelegramUpdate;
      try {
        update = (await request.json()) as TelegramUpdate;
      } catch {
        return new Response("bad json", { status: 400 });
      }
      try {
        const inbound = parseTelegramUpdate(request, env, update);
        if (!inbound) return Response.json({ ok: true, ignored: true });
        const sessionId = await routerStub(env)
          .fetch(`https://router/by-thread/${encodeURIComponent(inbound.threadId)}`)
          .then(async (r) => ((await r.json()) as { sessionId: string | null }).sessionId);
        if (!sessionId) return Response.json({ ok: true, unrouted: true });
        await sessionStub(env, sessionId).fetch("https://session/inbound", {
          method: "POST",
          body: JSON.stringify({ text: inbound.text, agentName: inbound.agentName }),
        });
        return Response.json({ ok: true });
      } catch {
        return new Response("unauthorized", { status: 401 });
      }
    }

    // --- dev console API -----------------------------------------------------
    if (path.startsWith("/api/dev/")) {
      if (!corsOk(request, env)) return new Response("forbidden origin", { status: 403 });
      if (env.INBOX_ADAPTER !== "dev") {
        return Response.json({ error: "dev adapter not active" }, { status: 404 });
      }
      if (path === "/api/dev/sessions" && request.method === "GET") {
        return routerStub(env).fetch("https://router/sessions");
      }
      const match = path.match(/^\/api\/dev\/thread\/([0-9a-f]+)(\/reply)?$/);
      if (match) {
        let stub: DurableObjectStub;
        try {
          stub = sessionStub(env, match[1]);
        } catch {
          return new Response("invalid session id", { status: 400 });
        }
        if (match[2] && request.method === "POST") {
          const body = (await request.json()) as { text?: string; agentName?: string };
          return stub.fetch("https://session/inbound", {
            method: "POST",
            body: JSON.stringify({ text: body.text ?? "", agentName: body.agentName ?? "You (agent)" }),
          });
        }
        if (!match[2] && request.method === "GET") {
          return stub.fetch("https://session/history");
        }
      }
      return new Response("not found", { status: 404 });
    }

    // --- everything else: static demo site -----------------------------------
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
