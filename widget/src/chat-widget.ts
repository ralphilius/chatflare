/**
 * <chat-widget> — zero-dependency Web Component. Drop-in usage:
 *
 *   <script src="https://your-worker.example.com/chat-widget.js" defer></script>
 *   <chat-widget endpoint="https://your-worker.example.com"></chat-widget>
 *
 * Talks JSON over a single WebSocket to the worker, persists {sessionId, user}
 * in localStorage for a 1-hour resume window, and reconnects with exponential
 * backoff. Everything renders inside a closed shadow root — no style bleed.
 */

interface WidgetConfig {
  wsUrl: string;
  turnstileSiteKey: string | null;
}

interface StoredSession {
  sessionId: string;
  name: string;
  email: string;
  ts: number;
}

interface ChatMsg {
  from: "visitor" | "agent";
  text: string;
  ts: number;
  agentName?: string;
}

const STORE_KEY = "chatflare:session";
const RESUME_MS = 60 * 60 * 1000;
const BACKOFF = [2000, 4000, 8000, 16000, 30000];

declare global {
  interface Window {
    turnstile?: {
      render(el: HTMLElement, opts: { sitekey: string }): string;
      getResponse(id: string): string;
    };
    onChatflareTurnstile?: (token: string) => void;
  }
}

const CSS = `
  :host { all: initial; font-family: system-ui, -apple-system, sans-serif; }
  * { box-sizing: border-box; }
  .btn {
    position: fixed; bottom: 20px; right: 20px; width: 56px; height: 56px;
    border-radius: 50%; border: none; cursor: pointer; z-index: 999998;
    background: var(--cw-accent, #5865f2); color: #fff; display: flex;
    align-items: center; justify-content: center;
    box-shadow: 0 4px 16px rgba(0,0,0,.25); transition: transform .15s;
  }
  .btn:hover { transform: scale(1.06); }
  .btn svg { width: 26px; height: 26px; fill: currentColor; }
  .panel {
    position: fixed; bottom: 88px; right: 20px; z-index: 999999;
    width: min(360px, calc(100vw - 40px)); height: min(480px, calc(100vh - 120px));
    background: #fff; border-radius: 14px; overflow: hidden; display: none;
    flex-direction: column; box-shadow: 0 8px 40px rgba(0,0,0,.28);
    color: #1f2330;
  }
  .panel.open { display: flex; }
  .head {
    background: var(--cw-accent, #5865f2); color: #fff; padding: 14px 16px;
    font-size: 15px; font-weight: 600; display: flex; align-items: center; gap: 8px;
  }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: #f59e0b; }
  .dot.on { background: #34d399; }
  .body { flex: 1; display: flex; flex-direction: column; min-height: 0; }
  .msgs { flex: 1; overflow-y: auto; padding: 14px; display: flex; flex-direction: column; gap: 8px; }
  .msg { max-width: 82%; padding: 9px 12px; border-radius: 12px; font-size: 14px; line-height: 1.4; word-break: break-word; white-space: pre-wrap; }
  .msg.visitor { align-self: flex-end; background: var(--cw-accent, #5865f2); color: #fff; border-bottom-right-radius: 4px; }
  .msg.agent { align-self: flex-start; background: #f1f2f6; border-bottom-left-radius: 4px; }
  .msg .who { display: block; font-size: 11px; opacity: .65; margin-bottom: 2px; }
  .sys { align-self: center; font-size: 12px; color: #8a8f9e; padding: 4px 0; }
  .composer { display: flex; gap: 8px; padding: 10px; border-top: 1px solid #e8eaf0; }
  .composer input {
    flex: 1; border: 1px solid #d9dce5; border-radius: 8px; padding: 9px 10px;
    font-size: 14px; font-family: inherit; outline: none;
  }
  .composer input:focus { border-color: var(--cw-accent, #5865f2); }
  .composer button {
    border: none; background: var(--cw-accent, #5865f2); color: #fff;
    border-radius: 8px; padding: 0 16px; font-size: 14px; cursor: pointer;
  }
  .composer button:disabled { opacity: .5; cursor: default; }
  form.setup { padding: 18px 14px; display: flex; flex-direction: column; gap: 10px; }
  form.setup label { font-size: 13px; color: #4a4f60; display: flex; flex-direction: column; gap: 4px; }
  form.setup input {
    border: 1px solid #d9dce5; border-radius: 8px; padding: 9px 10px;
    font-size: 14px; font-family: inherit; outline: none;
  }
  form.setup input:focus { border-color: var(--cw-accent, #5865f2); }
  form.setup button {
    border: none; background: var(--cw-accent, #5865f2); color: #fff;
    border-radius: 8px; padding: 11px; font-size: 14px; font-weight: 600; cursor: pointer;
  }
  form.setup button:disabled { opacity: .55; cursor: default; }
  .formerr { font-size: 13px; color: #c0392b; background: #fdecea; border-radius: 8px; padding: 8px 10px; }
  .hint { font-size: 12px; color: #8a8f9e; text-align: center; padding: 0 14px 12px; }
  @media (prefers-color-scheme: dark) {
    .panel { background: #1b1e27; color: #e8eaf0; }
    .msg.agent { background: #2a2e3b; }
    .composer { border-top-color: #2a2e3b; }
    .composer input, form.setup input {
      background: #12141b; border-color: #2a2e3b; color: #e8eaf0;
    }
    form.setup label { color: #a0a6b8; }
    .sys, .hint { color: #6b7080; }
  }
`;

class ChatWidget extends HTMLElement {
  private root: ShadowRoot;
  private ws: WebSocket | null = null;
  private session: StoredSession | null = null;
  private config: WidgetConfig | null = null;
  private retries = 0;
  private open = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private turnstileWidgetId: string | null = null;

  constructor() {
    super();
    this.root = this.attachShadow({ mode: "closed" });
  }

  connectedCallback() {
    const style = document.createElement("style");
    style.textContent = CSS;
    this.root.appendChild(style);

    const btn = document.createElement("button");
    btn.className = "btn";
    btn.setAttribute("aria-label", "Open chat");
    btn.innerHTML = `<svg viewBox="0 0 24 24"><path d="M20 2H4a2 2 0 0 0-2 2v18l4-4h14a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2zm-9 9H7V9h4zm6 0h-4V9h4z"/></svg>`;
    btn.addEventListener("click", () => this.toggle());
    this.root.appendChild(btn);

    const panel = document.createElement("div");
    panel.className = "panel";
    panel.innerHTML = `
      <div class="head"><span class="dot"></span><span>${this.titleText()}</span></div>
      <div class="body"></div>`;
    this.root.appendChild(panel);

    this.session = this.loadSession();
  }

  private titleText(): string {
    return this.getAttribute("title") ?? "Chat with us";
  }

  private endpoint(): string {
    const attr = this.getAttribute("endpoint");
    if (attr) return attr.replace(/\/$/, "");
    const script = document.querySelector<HTMLScriptElement>(
      'script[src*="chat-widget"]',
    );
    if (script?.src) return new URL(script.src).origin;
    return location.origin;
  }

  private loadSession(): StoredSession | null {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (!raw) return null;
      const s = JSON.parse(raw) as StoredSession;
      return Date.now() - s.ts < RESUME_MS ? s : null;
    } catch {
      return null;
    }
  }

  private saveSession() {
    if (this.session) localStorage.setItem(STORE_KEY, JSON.stringify(this.session));
  }

  private get panel(): HTMLElement {
    return this.root.querySelector(".panel") as HTMLElement;
  }

  private get bodyEl(): HTMLElement {
    return this.root.querySelector(".body") as HTMLElement;
  }

  private setStatus(on: boolean) {
    const dot = this.root.querySelector(".dot");
    if (dot) dot.classList.toggle("on", on);
  }

  private toggle() {
    this.open = !this.open;
    this.panel.classList.toggle("open", this.open);
    if (this.open) this.start();
  }

  private async start() {
    if (!this.config) {
      this.config = await (await fetch(`${this.endpoint()}/api/config`)).json();
    }
    if (this.session && this.ws === null) {
      // Returning visitor: skip the form, resume straight into the chat view.
      this.renderChat();
      this.connect(this.session.sessionId);
      return;
    }
    if (!this.session) this.renderForm();
  }

  // ---- views --------------------------------------------------------------

  private renderForm(prefill?: { name?: string; email?: string; error?: string }) {
    // Any Turnstile widget mounted in the form dies with this DOM — clear the
    // id so mountTurnstile renders a fresh one and resubmits get a live token.
    this.turnstileWidgetId = null;
    this.bodyEl.innerHTML = `
      <form class="setup">
        ${prefill?.error ? `<div class="formerr"></div>` : ""}
        <label>Name<input name="name" required maxlength="80" autocomplete="name"></label>
        <label>Email<input name="email" type="email" required maxlength="254" autocomplete="email"></label>
        <div class="cf-slot"></div>
        <button type="submit">Start chat</button>
      </form>
      <div class="hint">We reply as soon as we can — usually minutes.</div>`;
    const nameInput = this.bodyEl.querySelector<HTMLInputElement>('input[name="name"]');
    const emailInput = this.bodyEl.querySelector<HTMLInputElement>('input[name="email"]');
    if (nameInput && prefill?.name) nameInput.value = prefill.name;
    if (emailInput && prefill?.email) emailInput.value = prefill.email;
    const errEl = this.bodyEl.querySelector(".formerr");
    if (errEl && prefill?.error) errEl.textContent = prefill.error;
    const form = this.bodyEl.querySelector("form") as HTMLFormElement;
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const name = String(fd.get("name") ?? "").trim();
      const email = String(fd.get("email") ?? "").trim();
      if (!name || !email) return;
      const turnstileToken =
        this.turnstileWidgetId && window.turnstile
          ? window.turnstile.getResponse(this.turnstileWidgetId)
          : undefined;
      this.beginSession(name, email, turnstileToken);
    });
    this.mountTurnstile();
  }

  private async mountTurnstile() {
    const siteKey = this.config?.turnstileSiteKey;
    if (!siteKey) return;
    if (!document.querySelector('script[src*="challenges.cloudflare.com"]')) {
      const s = document.createElement("script");
      s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js";
      s.async = true;
      document.head.appendChild(s);
      await new Promise<void>((resolve) => {
        s.onload = () => resolve();
      });
    }
    const slot = this.bodyEl.querySelector(".cf-slot") as HTMLElement;
    const tryRender = () => {
      if (window.turnstile && slot.isConnected && !this.turnstileWidgetId) {
        this.turnstileWidgetId = window.turnstile.render(slot, { sitekey: siteKey });
      } else if (!window.turnstile) {
        setTimeout(tryRender, 250);
      }
    };
    tryRender();
  }

  private renderChat() {
    this.bodyEl.innerHTML = `
      <div class="msgs"></div>
      <div class="composer">
        <input placeholder="Type a message…" maxlength="2000" aria-label="Message">
        <button type="button">Send</button>
      </div>`;
    const input = this.bodyEl.querySelector("input") as HTMLInputElement;
    const send = this.bodyEl.querySelector("button") as HTMLButtonElement;
    const submit = () => {
      const text = input.value.trim();
      if (!text || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      this.ws.send(JSON.stringify({ type: "message", data: { text } }));
      this.addMessage({ from: "visitor", text, ts: Date.now() });
      input.value = "";
    };
    send.addEventListener("click", submit);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") submit();
    });
    input.focus();
  }

  private addMessage(msg: ChatMsg) {
    const list = this.bodyEl.querySelector(".msgs");
    if (!list) return;
    const el = document.createElement("div");
    el.className = `msg ${msg.from}`;
    if (msg.agentName) {
      const who = document.createElement("span");
      who.className = "who";
      who.textContent = msg.agentName;
      el.appendChild(who);
    }
    el.appendChild(document.createTextNode(msg.text));
    list.appendChild(el);
    list.scrollTop = list.scrollHeight;
  }

  private addSystem(text: string) {
    const list = this.bodyEl.querySelector(".msgs");
    if (!list) return;
    const el = document.createElement("div");
    el.className = "sys";
    el.textContent = text;
    list.appendChild(el);
    list.scrollTop = list.scrollHeight;
  }

  // ---- connection ----------------------------------------------------------

  private beginSession(name: string, email: string, turnstileToken?: string) {
    this.pendingUser = { name, email, turnstileToken };
    this.renderChat();
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      // Socket from a failed attempt is still open and bound to the same
      // session DO — resend init so the server can resume its setup where
      // it stopped (a fresh socket would get a new DO and lose progress).
      this.sendInit();
      return;
    }
    this.connect(this.session?.sessionId);
  }

  private pendingUser: { name: string; email: string; turnstileToken?: string } | null = null;

  private sendInit() {
    const user = this.pendingUser ?? this.session;
    if (!user || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(
      JSON.stringify({
        type: "init",
        data: {
          name: user.name,
          email: user.email,
          page: location.pathname,
          turnstileToken: (user as { turnstileToken?: string }).turnstileToken,
        },
      }),
    );
  }

  private connect(sessionId?: string) {
    if (!this.config) return;
    // One socket at a time: cancel any pending backoff retry and never
    // double-connect (e.g. reopening the panel while a retry is queued).
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) return;
    const base = this.config.wsUrl;
    const url = sessionId ? `${base}?session=${encodeURIComponent(sessionId)}` : base;
    this.setStatus(false);
    const ws = (this.ws = new WebSocket(url));

    ws.onopen = () => this.sendInit();

    ws.onmessage = (ev) => {
      let event: { type: string; data: Record<string, unknown> };
      try {
        event = JSON.parse(ev.data as string);
      } catch {
        return;
      }
      if (event.type === "ready") {
        this.retries = 0;
        this.setStatus(true);
        const data = event.data as unknown as {
          sessionId: string;
          resumed: boolean;
          message: string;
          history: ChatMsg[];
        };
        const user = this.pendingUser ?? this.session;
        this.session = {
          sessionId: data.sessionId,
          name: user?.name ?? "",
          email: user?.email ?? "",
          ts: Date.now(),
        };
        this.saveSession();
        this.pendingUser = null;
        // A retry can deliver ready while the error form is showing — swap to
        // the chat view before painting history or the stale banner lingers.
        if (!this.bodyEl.querySelector(".msgs")) this.renderChat();
        const list = this.bodyEl.querySelector(".msgs");
        if (list) list.innerHTML = "";
        for (const m of data.history ?? []) this.addMessage(m);
        this.addSystem(data.message);
      } else if (event.type === "message") {
        this.addMessage(event.data as unknown as ChatMsg);
      } else if (event.type === "error") {
        const text = String(event.data?.message ?? "Something went wrong.");
        if (!this.session && this.pendingUser) {
          // Init was rejected (e.g. failed human check) — put the visitor back
          // on the form instead of stranding them on a dead chat view.
          this.renderForm({
            name: this.pendingUser.name,
            email: this.pendingUser.email,
            error: text,
          });
        } else {
          this.addSystem(text);
        }
      }
    };

    ws.onclose = () => {
      // A superseded socket's late close must not clear the live replacement.
      if (this.ws !== ws) return;
      this.ws = null;
      this.setStatus(false);
      if (this.open) this.scheduleReconnect();
    };
    ws.onerror = () => ws.close();
  }

  private scheduleReconnect() {
    const delay = BACKOFF[Math.min(this.retries, BACKOFF.length - 1)];
    this.retries += 1;
    this.addSystem(`Connection lost — retrying in ${Math.round(delay / 1000)}s…`);
    this.reconnectTimer = setTimeout(() => {
      if (this.session) this.connect(this.session.sessionId);
      else this.connect();
    }, delay);
  }
}

customElements.define("chat-widget", ChatWidget);

export {};
