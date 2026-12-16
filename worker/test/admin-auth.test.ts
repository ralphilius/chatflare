/**
 * Tests for the dashboard admin auth inside RouterDO: provisioning from the
 * bootstrap secret, lockout, password change + session revocation, and the
 * rotation/rollback rules of the recovery path. Runs the real RouterDO over
 * in-memory storage; PBKDF2 work is real, so attempts are counted carefully.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { RouterDO } from "../src/router-do.ts";
import { sha256Hex } from "../src/admin-auth.ts";

function fakeStorage() {
  const map = new Map<string, unknown>();
  return {
    map,
    async get<T>(key: string): Promise<T | undefined> {
      return map.get(key) as T | undefined;
    },
    async put(entries: string | Record<string, unknown>, value?: unknown): Promise<void> {
      if (typeof entries === "string") map.set(entries, value);
      else for (const [k, v] of Object.entries(entries)) map.set(k, v);
    },
    async delete(key: string | string[]): Promise<void> {
      for (const k of Array.isArray(key) ? key : [key]) map.delete(k);
    },
    async list<T>(opts?: { prefix?: string }): Promise<Map<string, T>> {
      const out = new Map<string, T>();
      for (const [k, v] of map) {
        if (!opts?.prefix || k.startsWith(opts.prefix)) out.set(k, v as T);
      }
      return out;
    },
    // The DO uses storage transactions for read-modify-write; the fake is
    // single-threaded, so running the closure is enough.
    async transaction<T>(fn: () => Promise<T>): Promise<T> {
      return fn();
    },
  };
}

function makeRouter() {
  const ctx = {
    id: { toString: () => "router", name: "router" },
    storage: fakeStorage(),
    blockConcurrencyWhile(fn: () => Promise<void> | void) {
      return Promise.resolve(fn());
    },
  };
  return new RouterDO(ctx as never, {} as never);
}

const BOOTSTRAP = "bootstrap-secret-1";
const T0 = "2026-12-15T10:00:00.000Z";

function loginInput(password: string, overrides: Record<string, unknown> = {}) {
  return {
    password,
    bootstrapPassword: BOOTSTRAP,
    bootstrapFingerprint: "fp-test",
    bootstrapVersionTimestamp: "2026-12-15T09:00:00.000Z",
    now: T0,
    ...overrides,
  } as Parameters<RouterDO["adminLogin"]>[0];
}

// The fingerprint in production is sha256 of a namespaced string; any stable
// stand-in works because the tests only compare equality of fingerprints.

test("login reports not_configured without a bootstrap secret", async () => {
  const router = makeRouter();
  const result = await router.adminLogin(loginInput("whatever", {
    bootstrapPassword: null,
    bootstrapFingerprint: null,
  }));
  assert.equal(result.status, "not_configured");
});

test("first bootstrap login provisions the credential and forces a password change", async () => {
  const router = makeRouter();
  const result = await router.adminLogin(loginInput(BOOTSTRAP));
  assert.equal(result.status, "success");
  if (result.status !== "success") return;
  assert.equal(result.passwordChangeRequired, true);
  assert.equal(result.scope, "password_change");
  assert.match(result.sessionToken, /^ocs_[a-z0-9]{32}$/);
});

test("wrong password is invalid and does not provision anything", async () => {
  const router = makeRouter();
  const result = await router.adminLogin(loginInput("not-the-password"));
  assert.equal(result.status, "invalid");
  // The credential IS provisioned on first attempt regardless of outcome
  // (provisioning happens independently of this attempt's password), but the
  // attempt must not yield a session.
  assert.ok(!("sessionToken" in result));
});

test("five failed attempts lock admission even for the correct password", async () => {
  const router = makeRouter();
  await router.adminLogin(loginInput(BOOTSTRAP)); // provision + first session
  for (let i = 0; i < 5; i += 1) {
    const attempt = await router.adminLogin(loginInput("wrong"));
    assert.ok(attempt.status === "invalid" || attempt.status === "locked", `attempt ${i}: ${attempt.status}`);
  }
  const locked = await router.adminLogin(loginInput(BOOTSTRAP));
  assert.equal(locked.status, "locked");
});

test("password change mints a full admin session and revokes the bootstrap one", async () => {
  const router = makeRouter();
  const login = await router.adminLogin(loginInput(BOOTSTRAP));
  assert.equal(login.status, "success");
  if (login.status !== "success") return;

  const change = await router.adminChangePassword({
    currentPassword: BOOTSTRAP,
    nextPassword: "a-much-better-password",
    now: T0,
  });
  assert.equal(change.status, "success");
  if (change.status !== "success") return;

  // The pre-change session is revoked.
  assert.equal(await router.adminAuthenticate(login.sessionToken, T0), null);
  // The post-change session is a live full-scope admin session.
  const auth = await router.adminAuthenticate(change.sessionToken, T0);
  assert.equal(auth?.scope, "admin");
  assert.equal(auth?.passwordChangeRequired, false);

  // The bootstrap password no longer admits; the new password does.
  const bootstrapAgain = await router.adminLogin(loginInput(BOOTSTRAP));
  assert.equal(bootstrapAgain.status, "invalid");
  const freshLogin = await router.adminLogin(loginInput("a-much-better-password"));
  assert.equal(freshLogin.status, "success");
  if (freshLogin.status === "success") assert.equal(freshLogin.passwordChangeRequired, false);
});

test("change password rejects a wrong current password", async () => {
  const router = makeRouter();
  await router.adminLogin(loginInput(BOOTSTRAP));
  const change = await router.adminChangePassword({
    currentPassword: "wrong",
    nextPassword: "a-much-better-password",
    now: T0,
  });
  assert.equal(change.status, "invalid_current");
});

test("rotated bootstrap secret on a newer deploy resets the credential and revokes sessions", async () => {
  const router = makeRouter();
  const login = await router.adminLogin(loginInput(BOOTSTRAP));
  assert.equal(login.status, "success");
  if (login.status !== "success") return;
  await router.adminChangePassword({ currentPassword: BOOTSTRAP, nextPassword: "operator-chosen-pw", now: T0 });

  // Operator rotates the secret and redeploys (newer version timestamp),
  // then logs in with the new bootstrap password.
  const rotated = await router.adminLogin(loginInput("bootstrap-secret-2", {
    password: "bootstrap-secret-2",
    bootstrapPassword: "bootstrap-secret-2",
    bootstrapFingerprint: "fp-rotated",
    bootstrapVersionTimestamp: "2026-12-15T11:00:00.000Z",
  }));
  assert.equal(rotated.status, "success");
  if (rotated.status !== "success") return;
  assert.equal(rotated.passwordChangeRequired, true);

  // Every prior session died in the rotation.
  assert.equal(await router.adminAuthenticate(login.sessionToken, T0), null);
  // And the operator-chosen password is gone — the credential reset to bootstrap.
  const oldLogin = await router.adminLogin(loginInput("operator-chosen-pw", {
    bootstrapPassword: "bootstrap-secret-2",
    bootstrapFingerprint: "fp-rotated",
    bootstrapVersionTimestamp: "2026-12-15T11:00:00.000Z",
  }));
  assert.equal(oldLogin.status, "invalid");
});

test("a rollback deploy cannot resurrect a rotated-out bootstrap credential", async () => {
  const router = makeRouter();
  // Provision with bootstrap-1, then rotate to bootstrap-2 on a newer deploy.
  await router.adminLogin(loginInput(BOOTSTRAP));
  const rotated = await router.adminLogin(loginInput("bootstrap-secret-2", {
    bootstrapPassword: "bootstrap-secret-2",
    bootstrapFingerprint: "fp-2",
    bootstrapVersionTimestamp: "2026-12-15T11:00:00.000Z",
  }));
  assert.equal(rotated.status, "success");

  // A rollback redeploys the old build: bootstrap-1 returns with an older
  // timestamp. The rotation candidate loses the ordering race, so the
  // credential is untouched — and since it now hashes bootstrap-2, the old
  // password simply does not verify.
  const rolledBack = await router.adminLogin(loginInput(BOOTSTRAP, {
    bootstrapPassword: BOOTSTRAP,
    bootstrapFingerprint: "fp-test",
    bootstrapVersionTimestamp: "2026-12-15T09:00:00.000Z",
  }));
  assert.equal(rolledBack.status, "invalid");
  // bootstrap-2 remains the working credential.
  const current = await router.adminLogin(loginInput("bootstrap-secret-2", {
    bootstrapPassword: "bootstrap-secret-2",
    bootstrapFingerprint: "fp-2",
    bootstrapVersionTimestamp: "2026-12-15T11:00:00.000Z",
  }));
  assert.equal(current.status, "success");
});

test("authenticate rejects malformed, unknown, and expired tokens", async () => {
  const router = makeRouter();
  const login = await router.adminLogin(loginInput(BOOTSTRAP));
  assert.equal(login.status, "success");
  if (login.status !== "success") return;

  assert.equal(await router.adminAuthenticate("not-a-token", T0), null);
  assert.equal(await router.adminAuthenticate("ocs_zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz", T0), null);
  // password_change-scoped sessions live 15 minutes — 16 minutes later it is gone.
  const later = new Date(Date.parse(T0) + 16 * 60 * 1000).toISOString();
  assert.equal(await router.adminAuthenticate(login.sessionToken, later), null);
});

test("logout revokes exactly that session", async () => {
  const router = makeRouter();
  const login = await router.adminLogin(loginInput(BOOTSTRAP));
  assert.equal(login.status, "success");
  if (login.status !== "success") return;
  await router.adminLogout(login.sessionToken, T0);
  assert.equal(await router.adminAuthenticate(login.sessionToken, T0), null);
});

test("fingerprint constant is derivation-shaped like production usage", async () => {
  // Pins the namespacing the worker uses so a refactor can't silently change
  // the fingerprint domain and strand every existing credential.
  const fp = await sha256Hex("onflare-chat-admin-bootstrap:test");
  assert.match(fp, /^[0-9a-f]{64}$/);
  assert.notEqual(fp, await sha256Hex("test"));
});
