// Minimal stand-ins for the `cloudflare:workers` module the Durable Object
// classes extend, so they can run under plain `node --test`.
export class DurableObject {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
}

export class WebSocketPair {
  constructor() {
    this[0] = {};
    this[1] = {};
  }
}
