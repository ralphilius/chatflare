/**
 * Admin authentication primitives for the operator dashboard — the same model
 * as Onflare Mail's admin panel, adapted to key-value DO storage:
 *
 *   - passwords are PBKDF2-SHA256 (100k iterations) with a random salt, never
 *     stored or compared in plaintext
 *   - session tokens are `ocs_`-prefixed random strings; only their SHA-256
 *     hash is stored, so a storage read leak does not leak usable tokens
 *   - five failed password attempts lock password admission for 15 minutes
 *   - the bootstrap secret (ADMIN_INITIAL_PASSWORD) can provision the first
 *     credential and recover a forgotten password, but only with proof of
 *     possession and rollback protection via the deploying version's timestamp
 */

export const ADMIN_SESSION_TOKEN_PREFIX = "ocs_";
export const ADMIN_SESSION_LIFETIME_MS = 12 * 60 * 60 * 1000;
export const PASSWORD_CHANGE_SESSION_LIFETIME_MS = 15 * 60 * 1000;
export const LOGIN_LOCK_LIFETIME_MS = 15 * 60 * 1000;
export const LOGIN_LOCK_THRESHOLD = 5;
export const PBKDF2_ITERATIONS = 100000;
export const MIN_PASSWORD_LENGTH = 10;
export const MAX_PASSWORD_LENGTH = 4096;

const TOKEN_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

export function encodeUtf8(value: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(value) as Uint8Array<ArrayBuffer>;
}

export function randomToken(bytes = 24): string {
  const values = crypto.getRandomValues(new Uint8Array(bytes));
  return [...values].map((byte) => TOKEN_ALPHABET[byte % TOKEN_ALPHABET.length]).join("");
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encodeUtf8(value));
  return bytesToHex(new Uint8Array(digest));
}

export function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function hexToBytes(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^(?:[0-9a-f]{2})+$/.test(value)) return null;
  const bytes = new Uint8Array(value.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes as Uint8Array<ArrayBuffer>;
}

/** Constant-time string comparison, length-independent for equal-length inputs. */
export function timingSafeStringEqual(left: string, right: string): boolean {
  const a = encodeUtf8(left);
  const b = encodeUtf8(right);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) diff |= a[index] ^ b[index];
  return diff === 0;
}

export async function hashAdminPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", encodeUtf8(password), "PBKDF2", false, ["deriveBits"]);
  const derived = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_ITERATIONS },
    key,
    256,
  );
  return `pbkdf2-sha256$${PBKDF2_ITERATIONS}$${bytesToHex(salt)}$${bytesToHex(new Uint8Array(derived))}`;
}

export async function verifyAdminPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split("$");
  if (parts.length !== 4) return false;
  const [algorithm, iterationText, saltHex, expectedHex] = parts;
  if (algorithm !== "pbkdf2-sha256" || !iterationText || !saltHex || !expectedHex) return false;
  if (!/^\d+$/.test(iterationText)) return false;
  const iterations = Number(iterationText);
  if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > PBKDF2_ITERATIONS) return false;
  if (!/^[0-9a-f]{32}$/.test(saltHex) || !/^[0-9a-f]{64}$/.test(expectedHex)) return false;
  const salt = hexToBytes(saltHex);
  if (!salt) return false;
  const key = await crypto.subtle.importKey("raw", encodeUtf8(password), "PBKDF2", false, ["deriveBits"]);
  const derived = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    256,
  );
  return timingSafeStringEqual(bytesToHex(new Uint8Array(derived)), expectedHex);
}

export function addMilliseconds(iso: string, milliseconds: number): string {
  return new Date(Date.parse(iso) + milliseconds).toISOString();
}

export function parseTimestampMs(value: string): number | null {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}
