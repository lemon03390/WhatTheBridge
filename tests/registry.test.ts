import { test } from "node:test";
import assert from "node:assert/strict";
import { AccountRegistry } from "../src/registry.js";

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const USER_C = "33333333-3333-4333-8333-333333333333";

const accountA = {
  subject: USER_A,
  instance: "personal",
  enabled: true,
};

const accountB = {
  subject: USER_B,
  instance: "friend-a",
  enabled: true,
};

test("Personal account resolves correctly", () => {
  const registry = new AccountRegistry([accountA]);

  assert.equal(
    registry.resolve(USER_A)?.upstream,
    "http://127.0.0.1:18081/mcp"
  );
});

test("Friend account resolves to its own instance", () => {
  const registry = new AccountRegistry([
    accountA,
    accountB,
  ]);

  assert.equal(
    registry.resolve(USER_B)?.upstream,
    "http://127.0.0.1:18101/mcp"
  );

  assert.notEqual(
    registry.resolve(USER_A)?.upstream,
    registry.resolve(USER_B)?.upstream
  );
});

test("Unknown account is denied", () => {
  const registry = new AccountRegistry([accountA]);
  assert.equal(registry.resolve(USER_C), null);
});

test("Disabled account is denied", () => {
  const registry = new AccountRegistry([
    { ...accountA, enabled: false },
  ]);

  assert.equal(registry.resolve(USER_A), null);
});

test("Duplicate subject is rejected", () => {
  assert.throws(() => {
    new AccountRegistry([
      accountA,
      { ...accountB, subject: USER_A },
    ]);
  });
});

test("Duplicate instance is rejected", () => {
  assert.throws(() => {
    new AccountRegistry([
      accountA,
      { ...accountB, instance: "personal" },
    ]);
  });
});

test("Business instance is rejected", () => {
  assert.throws(() => {
    new AccountRegistry([
      { ...accountA, instance: "business" },
    ]);
  });
});

test("Arbitrary upstream is rejected", () => {
  assert.throws(() => {
    new AccountRegistry([
      {
        ...accountA,
        upstream: "http://example.com",
      },
    ]);
  });
});

test("Invalid subject is rejected", () => {
  assert.throws(() => {
    new AccountRegistry([
      { ...accountA, subject: "invalid" },
    ]);
  });
});

test("Empty registry denies everyone", () => {
  const registry = new AccountRegistry([]);
  assert.equal(registry.size, 0);
  assert.equal(registry.resolve(USER_A), null);
});
