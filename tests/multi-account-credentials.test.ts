// Accounts kept apart: credential isolation.
//
// Each bridge has its own token. A token goes only to its own
// bridge. It never appears in an MCP response or in a log.

import { test } from "node:test";
import assert from "node:assert/strict";

import { getInternalToken } from "../src/credentials.js";
import { createHealthChecks } from "../src/health.js";
import { AccountRegistry } from "../src/registry.js";

import {
  INSTANCE_NAMES,
  credentialFileName,
  type InstanceName
} from "../src/instances.js";

import {
  syntheticToken
} from "./support/mock-bridge.js";

import {
  SUBJECTS,
  assertNoLeak,
  defaultAccounts,
  sign,
  withFixture
} from "./support/multi-account.js";

test("Every bridge receives only its own token", async () => {
  await withFixture(async fixture => {
    for (const instance of INSTANCE_NAMES) {
      const client = await fixture.connect(
        await sign(SUBJECTS[instance])
      );

      await client.listTools();
      await fixture.call(client, "list_messages");
    }

    const tokens = fixture.network.allTokens();

    assert.equal(new Set(tokens).size, INSTANCE_NAMES.length);

    for (const instance of INSTANCE_NAMES) {
      const bridge = fixture.network.bridges[instance];
      const seen = bridge.mcpRequests();

      assert.ok(seen.length > 0);

      for (const request of seen) {
        assert.equal(
          request.authorization,
          `Bearer ${bridge.token}`
        );

        // The client's OAuth token is not sent to a bridge.
        assert.equal(
          request.authorization?.includes("eyJ"),
          false
        );
      }
    }
  });
});

test("A token is not sent to an address outside the allowlist", async () => {
  await withFixture(async fixture => {
    for (const instance of INSTANCE_NAMES) {
      const client = await fixture.connect(
        await sign(SUBJECTS[instance])
      );

      await fixture.call(client, "list_messages", {
        upstream: "http://198.51.100.7/mcp",
        url: "http://127.0.0.1:9999/mcp"
      });
    }

    assert.deepEqual(fixture.network.unexpected, []);

    for (const request of fixture.network.allRequests()) {
      assert.match(
        request.url,
        /^http:\/\/127\.0\.0\.1:(18081|1810[1-5])\/mcp$/
      );
    }
  });
});

test("Tokens never appear in responses or logs", async () => {
  await withFixture(async fixture => {
    // Success, tool denial, bridge down, bridge rejecting its
    // token, wrong credential, missing credential, bad requests.
    fixture.network.bridges["friend-a"].mode = "down";
    fixture.network.bridges["friend-b"].mode = "unauthorized";

    fixture.wrongCredential(
      "friend-c",
      "f".repeat(64)
    );

    fixture.missingCredential("friend-d");

    for (const instance of INSTANCE_NAMES) {
      const token = await sign(SUBJECTS[instance]);

      await fixture.post(token, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list"
      });

      await fixture.post(token, "not an object");

      try {
        const client = await fixture.connect(token);

        await client.listTools().catch(() => undefined);
        await fixture.call(client, "list_messages");
        await fixture.call(client, "not_a_tool");
        await client.close();
      } catch {
        // friend-d cannot connect: its credential is missing.
      }
    }

    await fixture.request("/healthz").then(r => r.text());
    await fixture.request("/readyz").then(r => r.text());
    await fixture.close();

    const visible = fixture.observableText();

    for (const token of fixture.network.allTokens()) {
      assert.equal(visible.includes(token), false);
    }

    assert.equal(visible.includes("f".repeat(64)), false);
    assert.equal(/WHATSAPP_MCP_TOKEN/.test(visible), false);
    assert.equal(/Bearer [a-f0-9]{64}/.test(visible), false);

    // Foreign data is not visible either.
    assertNoLeak(fixture, fixture.logs.join("\n"));
  });
});

test("A wrong credential fails closed and reaches no other bridge", async () => {
  await withFixture(async fixture => {
    // friend-a is configured, by mistake, with the owner's token.
    fixture.wrongCredential(
      "friend-a",
      fixture.network.bridges.personal.token
    );

    const client = await fixture.connect(
      await sign(SUBJECTS["friend-a"])
    );

    const result = await fixture.call(client, "list_messages");

    // The request goes to friend-a's port (routing does not
    // depend on the token). That bridge rejects the wrong token.
    assert.equal(result.isError, true);

    assert.equal(
      fixture.network.bridges.personal.requests.length,
      0
    );

    assert.equal(
      result.text.includes(
        fixture.network.bridges.personal.marker
      ),
      false
    );
  });
});

test("Readiness reports duplicate credentials, not the token", () => {
  const registry = new AccountRegistry(defaultAccounts());
  const shared = "c".repeat(64);

  const health = createHealthChecks({
    registry,

    internalToken(instance) {
      const name = instance as InstanceName;

      return name === "friend-a" || name === "friend-b"
        ? shared
        : syntheticToken(name);
    }
  });

  const result = health.readiness();

  assert.equal(result.ready, false);
  assert.equal(result.scope, "instance");
  assert.equal(result.credentials, "unavailable");

  assert.deepEqual(
    [...result.duplicateCredentials].sort(),
    ["friend-a", "friend-b"]
  );

  assert.deepEqual(result.unavailableCredentials, []);
  assert.equal(JSON.stringify(result).includes(shared), false);
});

test("Readiness accepts six different credentials", () => {
  const health = createHealthChecks({
    registry: new AccountRegistry(defaultAccounts()),
    internalToken: instance =>
      syntheticToken(instance as InstanceName)
  });

  const result = health.readiness();

  assert.equal(result.ready, true);
  assert.equal(result.scope, "none");
  assert.deepEqual(result.duplicateCredentials, []);
});

test("A credential path can come only from the allowlist", () => {
  for (const name of [
    "../personal",
    "personal/../../etc/passwd",
    "personal.env",
    "/etc/passwd",
    "friend-z",
    "FRIEND-A",
    "friend-a ",
    "",
    "__proto__",
    "constructor",
    "toString",
    "hasOwnProperty"
  ]) {
    assert.throws(
      () => getInternalToken(name),
      /Unknown instance/,
      name
    );

    assert.throws(
      () => credentialFileName(name as InstanceName),
      /Unknown instance/,
      name
    );
  }

  for (const name of INSTANCE_NAMES) {
    assert.equal(credentialFileName(name), `${name}.env`);
  }
});
