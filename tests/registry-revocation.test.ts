import { test } from "node:test";
import assert from "node:assert/strict";

import {
  mkdtempSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  rmSync
} from "node:fs";

import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AccountRegistry,
  FileAccountRegistry,
  RegistryUnavailableError
} from "../src/registry.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";

const accountA = {
  subject: A,
  instance: "personal",
  enabled: true,
  permissionLevel: "full"
} as const;

const accountB = {
  subject: B,
  instance: "friend-a",
  enabled: true,
  permissionLevel: "full"
} as const;

const CUTOFF = 1800000000;

function fixture() {
  const directory = mkdtempSync(
    join(tmpdir(), "whatthebridge-registry-")
  );

  const path = join(directory, "accounts.json");
  const registry = new FileAccountRegistry(path);

  function replace(input: unknown) {
    const temporary = join(directory, "accounts.tmp");

    writeFileSync(
      temporary,
      JSON.stringify(input),
      { mode: 0o600 }
    );

    renameSync(temporary, path);
  }

  replace([accountA, accountB]);

  return {
    path,
    registry,
    replace,

    close() {
      rmSync(directory, {
        recursive: true,
        force: true
      });
    }
  };
}

test("Revocation rejects token issued before cutoff", () => {
  const registry = new AccountRegistry([
    { ...accountA, revokedBefore: CUTOFF }
  ]);

  assert.equal(
    registry.resolve(A, CUTOFF - 1),
    null
  );
});

test("Revocation rejects token issued at cutoff", () => {
  const registry = new AccountRegistry([
    { ...accountA, revokedBefore: CUTOFF }
  ]);

  assert.equal(
    registry.resolve(A, CUTOFF),
    null
  );
});

test("Revocation accepts token issued after cutoff", () => {
  const registry = new AccountRegistry([
    { ...accountA, revokedBefore: CUTOFF }
  ]);

  assert.ok(
    registry.resolve(A, CUTOFF + 1)
  );
});

test("Revocation rejects missing issuedAt", () => {
  const registry = new AccountRegistry([
    { ...accountA, revokedBefore: CUTOFF }
  ]);

  assert.equal(registry.resolve(A), null);
});

test("Revocation rejects invalid issuedAt", () => {
  const registry = new AccountRegistry([
    { ...accountA, revokedBefore: CUTOFF }
  ]);

  for (const value of [
    NaN, Infinity, -Infinity, CUTOFF + 0.5
  ]) {
    assert.equal(registry.resolve(A, value), null);
  }
});

test("Registry rejects invalid revocation cutoff", () => {
  for (const value of [
    -1, 0.5, NaN, Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    "1800000000"
  ]) {
    assert.throws(() => new AccountRegistry([
      { ...accountA, revokedBefore: value }
    ]));
  }
});

test("Disabled account rejects newly issued token", () => {
  const registry = new AccountRegistry([
    {
      ...accountA,
      enabled: false,
      revokedBefore: CUTOFF
    }
  ]);

  assert.equal(
    registry.resolve(A, CUTOFF + 100),
    null
  );
});

test("Dynamic registry detects atomic account disable", () => {
  const f = fixture();

  try {
    assert.ok(f.registry.resolve(A));

    f.replace([
      { ...accountA, enabled: false },
      accountB
    ]);

    assert.equal(f.registry.resolve(A), null);
  } finally {
    f.close();
  }
});

test("Dynamic registry isolates account revocation", () => {
  const f = fixture();

  try {
    f.replace([
      { ...accountA, revokedBefore: CUTOFF },
      accountB
    ]);

    assert.equal(
      f.registry.resolve(A, CUTOFF),
      null
    );

    assert.ok(
      f.registry.resolve(B, CUTOFF)
    );
  } finally {
    f.close();
  }
});

test("Dynamic registry applies permission downgrade", () => {
  const f = fixture();

  try {
    assert.equal(
      f.registry.resolve(A)?.permissionLevel,
      "full"
    );

    f.replace([
      { ...accountA, permissionLevel: "core" },
      accountB
    ]);

    assert.equal(
      f.registry.resolve(A)?.permissionLevel,
      "core"
    );

    assert.equal(
      f.registry.resolve(B)?.permissionLevel,
      "full"
    );
  } finally {
    f.close();
  }
});

test("Dynamic registry denies removed account", () => {
  const f = fixture();

  try {
    assert.ok(f.registry.resolve(A));

    f.replace([accountB]);

    assert.equal(f.registry.resolve(A), null);
    assert.equal(f.registry.size, 1);
  } finally {
    f.close();
  }
});

test("Dynamic registry fails closed on malformed JSON", () => {
  const f = fixture();

  try {
    assert.ok(f.registry.resolve(A));

    writeFileSync(f.path, "{invalid-json");

    assert.throws(
      () => f.registry.resolve(A),
      RegistryUnavailableError
    );
  } finally {
    f.close();
  }
});

test("Dynamic registry fails closed on invalid schema", () => {
  const f = fixture();

  try {
    f.replace([
      { ...accountA, permissionLevel: "admin" }
    ]);

    assert.throws(
      () => f.registry.resolve(A),
      RegistryUnavailableError
    );
  } finally {
    f.close();
  }
});

test("Dynamic registry fails closed when file disappears", () => {
  const f = fixture();

  try {
    assert.ok(f.registry.resolve(A));

    unlinkSync(f.path);

    assert.throws(
      () => f.registry.resolve(A),
      RegistryUnavailableError
    );
  } finally {
    f.close();
  }
});

test("Dynamic registry fails closed on duplicate instance", () => {
  const f = fixture();

  try {
    f.replace([
      accountA,
      { ...accountB, instance: "personal" }
    ]);

    assert.throws(
      () => f.registry.resolve(A),
      RegistryUnavailableError
    );
  } finally {
    f.close();
  }
});

test("Dynamic registry recovers after valid replacement", () => {
  const f = fixture();

  try {
    writeFileSync(f.path, "{invalid");

    assert.throws(
      () => f.registry.resolve(A),
      RegistryUnavailableError
    );

    f.replace([accountA, accountB]);

    assert.ok(f.registry.resolve(A));
    assert.ok(f.registry.resolve(B));
    assert.equal(f.registry.size, 2);
  } finally {
    f.close();
  }
});

test("Dynamic registry size fails closed on invalid file", () => {
  const f = fixture();

  try {
    writeFileSync(f.path, "{invalid");

    assert.throws(
      () => f.registry.size,
      RegistryUnavailableError
    );
  } finally {
    f.close();
  }
});

test("Dynamic registry supports empty account list", () => {
  const f = fixture();

  try {
    f.replace([]);

    assert.equal(f.registry.size, 0);
    assert.equal(f.registry.resolve(A), null);
    assert.equal(f.registry.resolve(B), null);
  } finally {
    f.close();
  }
});
