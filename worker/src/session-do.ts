/**
 * ChatSessionDO — one Durable Object per chat session. Owns the visitor's
 * WebSocket (with hibernation, so sessions survive Worker restarts), the
 * thread id in the team inbox, and a replayable message history.
 */

import { DurableObject } from "cloudflare:workers";
import type { ChatMessage, ClientEvent, Env, ServerEvent, VisitorInfo } from "./types.ts";
import { validateMessageText, validateVisitor } from "./validate.ts";
import { devAdapter } from "./adapters/dev.ts";
import { telegramAdapter } from "./adapters/telegram.ts";
import { REUSE_WINDOW_MS, type InboxAdapter } from "./adapters/types.ts";

const HISTORY_LIMIT = 100;

interface StoredState {
  user: VisitorInfo;
  threadId: string | null;
  createdAt: number;
}

function adapterFor(env: Env): InboxAdapter {
  return env.INBOX_ADAPTER === "telegram" ? telegramAdapter : devAdapter;
}

export class ChatSessionDO extends DurableObject<Env> {
  private state: StoredState | null = null;
  private history: ChatMessage[] = [];

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.state = (await ctx.storage.get<StoredState>("state")) ?? null;
      this.history = (await ctx.storage.get<ChatMessage[]>("history")) ?? [];
    });
  }

  // ---- helpers ----------------------------------------------------------

  private send(ws: WebSocket | undefined, event: ServerEvent) {
    if (!ws) return;
    try {
      ws.send(JSON.stringify(event));
    } catch {
      // socket already closing; hibernation will drop it
    }
  }

  private sockets(): WebSocket[] {
    return this.ctx.getWebSockets();
  }

  private broadcast(event: ServerEvent): number {
    const payload = JSON.stringify(event);
    let delivered = 0;
    for (const ws of this.sockets()) {
      try {
        ws.send(payload);
        delivered += 1;
      } catch {
        // dead socket; hibernation GCs it
      }
    }
    return delivered;
  }

  private async persist(): Promise<void> {
    await this.ctx.storage.put({
      state: this.state,
      history: this.history.slice(-HISTORY_LIMIT),
    });
  }

  private routerStub(): DurableObjectStub {
    return this.env.ROUTER.get(this.env.ROUTER.idFromName("router"));
  }

  private async appendHistory(msg: ChatMessage): Promise<void> {
    this.history.push(msg);
    if (this.history.length > HISTORY_LIMIT) {
      this.history = this.history.slice(-HISTORY_LIMIT);
    }
    await this.persist();
  }

  private async verifyTurnstile(token: string | undefined): Promise<boolean> {
    const secret = this.env.TURNSTILE_SECRET_KEY;
    if (!secret) return true; // flag off
    if (!token) return false;
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ secret, response: token }),
    });
    const body = (await res.json()) as { success: boolean };
    return body.success === true;
  }

  // ---- websocket events -------------------------------------------------

  override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    let event: ClientEvent;
    try {
      event = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    } catch {
      this.send(ws, { type: "error", data: { message: "Malformed message." } });
      return;
    }

    if (event.type === "init") {
      await this.handleInit(ws, event.data);
    } else if (event.type === "message") {
      await this.handleVisitorMessage(ws, event.data?.text);
    }
  }

  override async webSocketClose() {
    // Nothing to persist on close; hibernation keeps state.
  }

  override async webSocketError() {
    // Same — errors just drop the socket.
  }

  private async handleInit(
    ws: WebSocket,
    data: { name: string; email: string; page?: string; turnstileToken?: string },
  ) {
    const checked = validateVisitor(data);
    if (!checked.ok || !checked.value) {
      this.send(ws, { type: "error", data: { message: checked.error ?? "Invalid details." } });
      return;
    }

    // This DO already holds an initialised session -> the client is resuming.
    // Resume skips the human check (the widget has no fresh token) and keeps
    // the stored visitor identity.
    const resumed = this.state !== null;
    if (!resumed && !(await this.verifyTurnstile(data.turnstileToken))) {
      this.send(ws, { type: "error", data: { message: "Human check failed. Try again." } });
      return;
    }

    const sessionId = this.ctx.id.toString();
    this.state = {
      user: this.state?.user ?? checked.value,
      threadId: this.state?.threadId ?? null,
      createdAt: this.state?.createdAt ?? Date.now(),
    };

    // Thread: keep the stored one, else reuse the visitor's last thread inside
    // the 90-day window, else create a new one via the adapter.
    if (!this.state.threadId) {
      try {
        const adapter = adapterFor(this.env);
        const router = this.routerStub();
        const reuseRes = await router.fetch(
          `https://router/by-email?email=${encodeURIComponent(checked.value.email)}`,
        );
        const reuse = (await reuseRes.json()) as { threadId: string; updatedAt: number } | null;

        let reusedThread = false;
        if (reuse?.threadId && Date.now() - reuse.updatedAt < REUSE_WINDOW_MS) {
          this.state.threadId = reuse.threadId;
          reusedThread = true;
        } else {
          this.state.threadId = await adapter.ensureThread(this.env, sessionId, checked.value);
        }

        await router.fetch("https://router/register", {
          method: "POST",
          body: JSON.stringify({ sessionId, user: checked.value, threadId: this.state.threadId }),
        });
        if (!reusedThread && adapter.greet) {
          await adapter.greet(this.env, this.state.threadId, checked.value);
        }
      } catch (err) {
        // Upstream (router DO, inbox adapter) failure: report instead of
        // leaving the socket hanging. threadId stays null so a retry retries
        // thread setup; the stored state makes that retry a resume.
        this.state.threadId = null;
        this.send(ws, {
          type: "error",
          data: { message: `Could not start chat: ${(err as Error).message}` },
        });
        return;
      }
    }

    await this.persist();
    this.send(ws, {
      type: "ready",
      data: {
        sessionId,
        resumed,
        message: "Connected to support. An agent will be with you shortly.",
        history: this.history,
      },
    });
  }

  private async handleVisitorMessage(ws: WebSocket, rawText: unknown) {
    const checked = validateMessageText(rawText);
    if (!checked.ok || !checked.value) {
      this.send(ws, { type: "error", data: { message: checked.error ?? "Invalid message." } });
      return;
    }
    if (!this.state?.threadId) {
      this.send(ws, { type: "error", data: { message: "Session not initialised." } });
      return;
    }

    // Deliver to the inbox first — only successful sends enter history, so a
    // visitor retry after a failure can't duplicate the message.
    try {
      await adapterFor(this.env).postMessage(this.env, this.state.threadId, {
        name: this.state.user.name,
        text: checked.value,
      });
    } catch (err) {
      this.send(ws, {
        type: "error",
        data: { message: `Could not reach support inbox: ${(err as Error).message}` },
      });
      return;
    }

    const msg: ChatMessage = { from: "visitor", text: checked.value, ts: Date.now() };
    await this.appendHistory(msg);
    this.send(ws, { type: "sent", data: { ts: msg.ts } });
    void this.routerStub().fetch("https://router/touch", {
      method: "POST",
      body: JSON.stringify({ sessionId: this.ctx.id.toString() }),
    });
  }

  // ---- inbound agent replies (webhook / dev console) ---------------------

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/ws") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === "/inbound" && request.method === "POST") {
      const body = (await request.json()) as { text: string; agentName?: string };
      const checked = validateMessageText(body.text);
      if (!checked.ok || !checked.value) {
        return Response.json({ error: checked.error }, { status: 400 });
      }
      const msg: ChatMessage = {
        from: "agent",
        text: checked.value,
        ts: Date.now(),
        agentName: body.agentName,
      };
      await this.appendHistory(msg);
      // Broadcast: a session can legitimately have several sockets (same chat
      // open in two tabs), so every open socket gets the reply.
      const delivered = this.broadcast({ type: "message", data: msg });
      return Response.json({ ok: true, delivered });
    }

    if (url.pathname === "/history" && request.method === "GET") {
      return Response.json({ user: this.state?.user ?? null, history: this.history });
    }

    return new Response("not found", { status: 404 });
  }
}
