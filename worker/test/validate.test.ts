import { test } from "node:test";
import assert from "node:assert/strict";
import {
  validateVisitor,
  validateMessageText,
  normalizeEmail,
  LIMITS,
} from "../src/validate.ts";

test("validateVisitor accepts a normal visitor", () => {
  const res = validateVisitor({ name: "Ada", email: "Ada@Example.com", page: "/x" });
  assert.equal(res.ok, true);
  assert.equal(res.value?.email, "ada@example.com");
});

test("validateVisitor rejects missing name and bad email", () => {
  assert.equal(validateVisitor({ name: "", email: "a@b.co" }).ok, false);
  assert.equal(validateVisitor({ name: "A", email: "not-an-email" }).ok, false);
  assert.equal(validateVisitor(null).ok, false);
});

test("validateVisitor trims and caps lengths", () => {
  const res = validateVisitor({ name: "  " + "N".repeat(200) + "  ", email: "a@b.co" });
  assert.equal(res.ok, true);
  assert.equal(res.value?.name.length, LIMITS.name);
});

test("validateVisitor strips control characters", () => {
  const res = validateVisitor({ name: "Ada\u0007bad", email: "a@b.co" });
  assert.equal(res.ok, true);
  assert.equal(res.value?.name, "Adabad");
});

test("validateMessageText caps at 2000 chars and rejects empty", () => {
  assert.equal(validateMessageText("   ").ok, false);
  assert.equal(validateMessageText(null).ok, false);
  const long = validateMessageText("x".repeat(5000));
  assert.equal(long.ok, true);
  assert.equal(long.value?.length, LIMITS.text);
});

test("normalizeEmail lowercases and trims", () => {
  assert.equal(normalizeEmail("  Foo@Bar.COM "), "foo@bar.com");
});
