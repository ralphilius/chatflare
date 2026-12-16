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
import { telegramAdapter } from "./adapters/telegram.ts";
import { devAdapter } from "./adapters/dev.ts";
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH, sha256Hex } from "./admin-auth.ts";
import type { RouterDO as RouterDOClass } from "./router-do.ts";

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

/** The router as a typed RPC object — auth methods are plain async methods. */
function routerRpc(env: Env): RouterDOClass {
  return routerStub(env) as unknown as RouterDOClass;
}

function bearerToken(request: Request): string | null {
  const header = request.headers.get("Authorization") ?? "";
  return header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : null;
}

function dashError(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status });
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

    // --- operator dashboard API ---------------------------------------------
    // Same-origin operator surface: bearer-token auth, no cookies, so no CSRF
    // exposure and no CORS headers — cross-origin pages can neither send the
    // token nor read responses. Unauthenticated requests get 401/404 shapes
    // that reveal nothing about whether a credential exists.
    if (path.startsWith("/dashboard/api/")) {
      const now = new Date().toISOString();
      const router = routerRpc(env);

      if (path === "/dashboard/api/login" && request.method === "POST") {
        let body: { password?: unknown };
        try {
          body = (await request.json()) as { password?: unknown };
        } catch {
          return dashError(400, "bad_request", "Expected a JSON body.");
        }
        const password = body.password;
        if (typeof password !== "string" || password.length === 0 || password.length > MAX_PASSWORD_LENGTH) {
          return dashError(400, "bad_request", "Missing password.");
        }
        const bootstrapPassword = env.ADMIN_INITIAL_PASSWORD && env.ADMIN_INITIAL_PASSWORD.length > 0
          ? env.ADMIN_INITIAL_PASSWORD
          : null;
        const result = await router.adminLogin({
          password,
          bootstrapPassword,
          bootstrapFingerprint: bootstrapPassword === null
            ? null
            : await sha256Hex(`onflare-chat-admin-bootstrap:${bootstrapPassword}`),
          bootstrapVersionTimestamp: bootstrapPassword === null
            ? null
            : env.CF_VERSION_METADATA?.timestamp ?? null,
          now,
        });
        if (result.status === "not_configured") {
          return dashError(503, "admin_not_configured", "The dashboard is not configured. Set the ADMIN_INITIAL_PASSWORD secret and redeploy.");
        }
        if (result.status === "locked") {
          return dashError(429, "admin_login_locked", "Too many failed attempts. Try again in 15 minutes.");
        }
        if (result.status === "invalid") {
          return dashError(401, "invalid_admin_password", "Incorrect password.");
        }
        if (result.status === "credential_changed") {
          return dashError(409, "credential_changed", "The credential changed while logging in. Try again.");
        }
        return Response.json({
          sessionToken: result.sessionToken,
          expiresAt: result.expiresAt,
          passwordChangeRequired: result.passwordChangeRequired,
        });
      }

      if (path === "/dashboard/api/change-password" && request.method === "POST") {
        let body: { currentPassword?: unknown; nextPassword?: unknown };
        try {
          body = (await request.json()) as { currentPassword?: unknown; nextPassword?: unknown };
        } catch {
          return dashError(400, "bad_request", "Expected a JSON body.");
        }
        // Knowing the current password is the authentication for this call —
        // the same lockout protects it. The fresh session it returns is the
        // only one left valid afterwards.
        const { currentPassword, nextPassword } = body;
        if (typeof currentPassword !== "string" || currentPassword.length === 0 || currentPassword.length > MAX_PASSWORD_LENGTH) {
          return dashError(400, "bad_request", "Missing current password.");
        }
        if (typeof nextPassword !== "string" || nextPassword.length < MIN_PASSWORD_LENGTH || nextPassword.length > MAX_PASSWORD_LENGTH) {
          return dashError(400, "bad_request", `New password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
        }
        const result = await router.adminChangePassword({ currentPassword, nextPassword, now });
        if (result.status === "not_configured") {
          return dashError(503, "admin_not_configured", "The dashboard is not configured. Set the ADMIN_INITIAL_PASSWORD secret and redeploy.");
        }
        if (result.status === "locked") {
          return dashError(429, "admin_login_locked", "Too many failed attempts. Try again in 15 minutes.");
        }
        if (result.status === "invalid_current") {
          return dashError(401, "invalid_current_password", "The current password is incorrect.");
        }
        if (result.status === "credential_changed") {
          return dashError(409, "credential_changed", "The credential changed while updating. Log in again.");
        }
        return Response.json({ sessionToken: result.sessionToken, expiresAt: result.expiresAt });
      }

      // Everything below requires a live session. /me answers for any valid
      // session — it is how the UI learns whether it must force the password
      // change — while the rest need full admin scope: a session minted before
      // a forced password change is deliberately useless there.
      const token = bearerToken(request);
      const session = token ? await router.adminAuthenticate(token, now) : null;
      if (!session) return dashError(401, "unauthorized", "Not signed in.");

      if (path === "/dashboard/api/me" && request.method === "GET") {
        return Response.json({ ok: true, scope: session.scope, passwordChangeRequired: session.passwordChangeRequired });
      }

      if (session.scope !== "admin" || session.passwordChangeRequired) {
        return dashError(403, "password_change_required", "The password must be changed before the dashboard is usable.");
      }

      if (path === "/dashboard/api/logout" && request.method === "POST") {
        await router.adminLogout(token!, now);
        return Response.json({ ok: true });
      }

      if (path === "/dashboard/api/sessions" && request.method === "GET") {
        return Response.json(await router.listSessions());
      }

      const threadMatch = path.match(/^\/dashboard\/api\/thread\/([0-9a-f]+)(\/reply)?$/);
      if (threadMatch) {
        let stub: DurableObjectStub;
        try {
          stub = sessionStub(env, threadMatch[1]);
        } catch {
          return dashError(400, "bad_request", "Invalid session id.");
        }
        if (!threadMatch[2] && request.method === "GET") {
          return stub.fetch("https://session/history");
        }
        if (threadMatch[2] && request.method === "POST") {
          let body: { text?: unknown; agentName?: unknown };
          try {
            body = (await request.json()) as { text?: unknown; agentName?: unknown };
          } catch {
            return dashError(400, "bad_request", "Expected a JSON body.");
          }
          const agentName = typeof body.agentName === "string" && body.agentName.trim()
            ? body.agentName.trim().slice(0, 80)
            : "Support";
          const inbound = await stub.fetch("https://session/inbound", {
            method: "POST",
            body: JSON.stringify({ text: typeof body.text === "string" ? body.text : "", agentName }),
          });
          if (!inbound.ok) return inbound;

          // Mirror the reply into the team inbox thread (Telegram topic) so the
          // external record stays complete even when the team answers from the
          // dashboard. Best-effort: the visitor already has the reply, a mirror
          // failure must not fail the send — it is reported instead.
          let mirrored = false;
          let mirrorError: string | null = null;
          try {
            const summary = await router.getSessionSummary(threadMatch[1]);
            if (summary?.threadId) {
              const adapter = env.INBOX_ADAPTER === "telegram" ? telegramAdapter : devAdapter;
              if (adapter.ownsThread(summary.threadId)) {
                await adapter.postMessage(env, summary.threadId, { name: agentName, text: String(body.text) });
                mirrored = true;
              }
            }
          } catch (err) {
            mirrorError = (err as Error).message;
          }
          return Response.json({ ok: true, mirrored, mirrorError });
        }
      }
      return dashError(404, "not_found", "Not found.");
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
