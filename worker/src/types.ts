/** Shared types for the chatflare worker. */

export interface Env {
  CHAT_SESSIONS: DurableObjectNamespace;
  ROUTER: DurableObjectNamespace;
  ASSETS: Fetcher;

  INBOX_ADAPTER?: string; // "dev" (default) | "telegram"
  ALLOWED_ORIGINS: string;
  TURNSTILE_SITE_KEY: string;
  TURNSTILE_SECRET_KEY?: string;
  TELEGRAM_CHAT_ID?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  DEV_CONSOLE_TOKEN?: string;
  /** Bootstrap secret for the operator dashboard. Once the password is changed
   *  in the dashboard it only remains as the recovery path — rotate it and
   *  redeploy to force-reset a forgotten password. */
  ADMIN_INITIAL_PASSWORD?: string;
  CF_VERSION_METADATA?: { id: string; tag: string; timestamp: string };
}

export interface VisitorInfo {
  name: string;
  email: string;
  page?: string;
}

export interface ChatMessage {
  from: "visitor" | "agent";
  text: string;
  ts: number;
  agentName?: string;
}

/** Wire protocol — client -> worker */
export type ClientEvent =
  | {
      type: "init";
      data: VisitorInfo & { turnstileToken?: string };
    }
  | { type: "message"; data: { text: string } };

/** Wire protocol — worker -> client */
export type ServerEvent =
  | {
      type: "ready";
      data: {
        sessionId: string;
        resumed: boolean;
        message: string;
        history: ChatMessage[];
      };
    }
  | { type: "message"; data: ChatMessage }
  | { type: "sent"; data: { ts: number } }
  | { type: "error"; data: { message: string } };

export interface SessionRecord {
  sessionId: string;
  user: VisitorInfo;
  threadId: string | null;
  createdAt: number;
  lastActive: number;
}
