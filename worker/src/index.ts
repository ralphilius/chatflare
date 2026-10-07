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

/**
 * ACAO headers for cross-origin JSON endpoints. Required (not just the Origin
 * gate) because an embedded widget on another origin can't read the response
 * at all without them.
 */
function corsHeaders(request: Request, env: Env): Headers {
  const headers = new Headers({ Vary: "Origin" });
  const allowed = env.ALLOWED_ORIGINS.trim();
  const origin = request.headers.get("Origin") ?? "";
  if (!allowed || allowed === "*") {
    headers.set("Access-Control-Allow-Origin", "*");
  } else if (
    allowed
      .split(",")
      .map((o) => o.trim())
      .includes(origin)
  ) {
    headers.set("Access-Control-Allow-Origin", origin);
  }
  return headers;
}

function withCors(request: Request, env: Env, response: Response): Response {
  const headers = corsHeaders(request, env);
  const next = new Response(response.body, response);
  headers.forEach((v, k) => next.headers.set(k, v));
  return next;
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

    // CORS preflight for the cross-origin JSON API.
    if (request.method === "OPTIONS" && path.startsWith("/api/")) {
      const headers = corsHeaders(request, env);
      headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      headers.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
      return new Response(null, { status: 204, headers });
    }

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
      return withCors(
        request,
        env,
        Response.json({
          wsUrl: `${proto}://${url.host}/api/ws`,
          turnstileSiteKey: env.TURNSTILE_SITE_KEY || null,
        }),
      );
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
        // Dedupe: Telegram retries un-acked updates; drop already-seen ids so
        // agent replies aren't duplicated.
        if (update.update_id != null) {
          const seen = await routerStub(env)
            .fetch("https://router/mark-update-seen", {
              method: "POST",
              body: JSON.stringify({ updateId: update.update_id }),
            })
            .then(async (r) => ((await r.json()) as { seen: boolean }).seen);
          if (seen) return Response.json({ ok: true, deduped: true });
        }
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
      if ((env.INBOX_ADAPTER || "dev") !== "dev") {
        return Response.json({ error: "dev adapter not active" }, { status: 404 });
      }
      // These endpoints expose every session's history and can inject agent
      // replies. They stay open without a token only on localhost.
      if (env.DEV_CONSOLE_TOKEN) {
        const auth = request.headers.get("Authorization") ?? "";
        if (auth !== `Bearer ${env.DEV_CONSOLE_TOKEN}`) {
          return withCors(
            request,
            env,
            Response.json({ error: "unauthorized" }, { status: 401 }),
          );
        }
      } else if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
        return withCors(
          request,
          env,
          Response.json({ error: "dev console disabled: set DEV_CONSOLE_TOKEN" }, { status: 403 }),
        );
      }
      if (path === "/api/dev/sessions" && request.method === "GET") {
        return withCors(request, env, await routerStub(env).fetch("https://router/sessions"));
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
          return withCors(
            request,
            env,
            await stub.fetch("https://session/inbound", {
              method: "POST",
              body: JSON.stringify({ text: body.text ?? "", agentName: body.agentName ?? "You (agent)" }),
            }),
          );
        }
        if (!match[2] && request.method === "GET") {
          return withCors(request, env, await stub.fetch("https://session/history"));
        }
      }
      return new Response("not found", { status: 404 });
    }

    // --- everything else: static demo site -----------------------------------
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
