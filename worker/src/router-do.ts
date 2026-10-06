/**
 * RouterDO — a single registry Durable Object holding the lookup tables that
 * connect the three identities a chat has:
 *
 *   email hash -> { sessionId, threadId, updatedAt }   (90-day thread reuse)
 *   threadId   -> sessionId                            (inbound agent replies)
 *   sessionId  -> summary                              (dev console listing)
 */

import { DurableObject } from "cloudflare:workers";
import type { Env, VisitorInfo } from "./types.ts";
import { emailKey } from "./validate.ts";

interface EmailEntry {
  sessionId: string;
  threadId: string;
  updatedAt: number;
}

interface SessionSummary {
  sessionId: string;
  name: string;
  email: string;
  threadId: string | null;
  lastActive: number;
}

export class RouterDO extends DurableObject<Env> {
  // ---- used by ChatSessionDO -------------------------------------------

  async lookupByEmail(email: string): Promise<EmailEntry | null> {
    return (await this.ctx.storage.get<EmailEntry>(`email:${await emailKey(email)}`)) ?? null;
  }

  async lookupByThread(threadId: string): Promise<string | null> {
    return (await this.ctx.storage.get<string>(`thread:${threadId}`)) ?? null;
  }

  async register(
    sessionId: string,
    user: VisitorInfo,
    threadId: string,
  ): Promise<void> {
    const now = Date.now();
    const batch: Record<string, unknown> = {
      [`email:${await emailKey(user.email)}`]: {
        sessionId,
        threadId,
        updatedAt: now,
      } satisfies EmailEntry,
      [`thread:${threadId}`]: sessionId,
      [`sess:${sessionId}`]: {
        sessionId,
        name: user.name,
        email: user.email,
        threadId,
        lastActive: now,
      } satisfies SessionSummary,
    };
    await this.ctx.storage.put(batch);
  }

  async touch(sessionId: string): Promise<void> {
    const key = `sess:${sessionId}`;
    const existing = await this.ctx.storage.get<SessionSummary>(key);
    if (existing) {
      existing.lastActive = Date.now();
      await this.ctx.storage.put(key, existing);
    }
  }

  async listSessions(): Promise<SessionSummary[]> {
    const entries = await this.ctx.storage.list<SessionSummary>({ prefix: "sess:" });
    return [...entries.values()].sort((a, b) => b.lastActive - a.lastActive);
  }

  // ---- HTTP surface (worker calls these over fetch) ---------------------

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/by-email") {
      const email = url.searchParams.get("email") ?? "";
      return Response.json(await this.lookupByEmail(email));
    }
    if (request.method === "GET" && url.pathname.startsWith("/by-thread/")) {
      const threadId = decodeURIComponent(url.pathname.slice("/by-thread/".length));
      return Response.json({ sessionId: await this.lookupByThread(threadId) });
    }
    if (request.method === "POST" && url.pathname === "/register") {
      const body = (await request.json()) as {
        sessionId: string;
        user: VisitorInfo;
        threadId: string;
      };
      await this.register(body.sessionId, body.user, body.threadId);
      return Response.json({ ok: true });
    }
    if (request.method === "POST" && url.pathname === "/touch") {
      const { sessionId } = (await request.json()) as { sessionId: string };
      await this.touch(sessionId);
      return Response.json({ ok: true });
    }
    if (request.method === "GET" && url.pathname === "/sessions") {
      return Response.json(await this.listSessions());
    }
    return new Response("not found", { status: 404 });
  }
}
