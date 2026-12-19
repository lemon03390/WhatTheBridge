import { test } from "node:test";
import assert from "node:assert/strict";

import { createHealthChecks } from "../src/health.js";

import {
  AccountRegistry,
  RegistryUnavailableError,
  type RegistryProvider
} from "../src/registry.js";

import { config } from "../src/config.js";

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
  permissionLevel: "core"
} as const;

function fixture(input: unknown = [accountA]) {
  const accounts = new AccountRegistry(input);

  const requests: string[] = [];
  const credentialChecks: string[] = [];
  const missingCredentials = new Set<string>();
  const failedBridges = new Set<string>();

  let registryUnavailable = false;
  let keycloakStatus = 200;
  let keycloakIssuer: string = config.issuer;
  let malformedDiscovery = false;
  let bridgeBody = "ok";
  let networkFailure = false;

  const registry: RegistryProvider = {
    resolve(subject, issuedAt) {
      return accounts.resolve(subject, issuedAt);
    },

    healthSnapshot() {
      if (registryUnavailable) {
        throw new RegistryUnavailableError();
      }

      return accounts.healthSnapshot();
    },

    get size() {
      return accounts.size;
    }
  };

  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);

    requests.push(url);

    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal);

    if (networkFailure) {
      throw new Error("Simulated network failure");
    }

    if (url.includes(":18082/")) {
      if (malformedDiscovery) {
        return new Response("not-json");
      }

      return Response.json({
        issuer: keycloakIssuer,
        jwks_uri:
          config.issuer + "/protocol/openid-connect/certs"
      }, {
        status: keycloakStatus
      });
    }

    return new Response(bridgeBody, {
      status: failedBridges.has(url) ? 503 : 200
    });
  };

  const health = createHealthChecks({
    registry,

    internalToken(instance) {
      credentialChecks.push(instance);

      if (missingCredentials.has(instance)) {
        throw new Error("SENSITIVE_CREDENTIAL_ERROR");
      }

      return "a".repeat(64);
    },

    fetcher
  });

  return {
    accounts,
    health,
    requests,
    credentialChecks,
    missingCredentials,
    failedBridges,

    failRegistry() {
      registryUnavailable = true;
    },

    failKeycloak() {
      keycloakStatus = 503;
    },

    wrongIssuer() {
      keycloakIssuer = "https://invalid.example";
    },

    invalidDiscovery() {
      malformedDiscovery = true;
    },

    invalidBridgeBody() {
      bridgeBody = "unexpected";
    },

    failNetwork() {
      networkFailure = true;
    }
  };
}

test("Registry snapshot separates enabled and disabled instances", () => {
  const f = fixture([
    accountA,
    { ...accountB, enabled: false }
  ]);

  assert.deepEqual(
    f.accounts.healthSnapshot(),
    {
      registered: 2,
      enabledInstances: ["personal"],
      disabledInstances: [accountB.instance]
    }
  );
});

test("Readiness accepts valid local configuration", () => {
  const f = fixture();

  const result = f.health.readiness();

  assert.equal(result.ready, true);
  assert.equal(result.registry, "ok");
  assert.equal(result.credentials, "ok");
  assert.equal(result.registeredAccounts, 1);
  assert.deepEqual(result.enabledInstances, ["personal"]);
});

test("Readiness performs no network requests", () => {
  const f = fixture();

  f.health.readiness();

  assert.equal(f.requests.length, 0);
});

test("Readiness rejects unavailable registry", () => {
  const f = fixture();

  f.failRegistry();

  const result = f.health.readiness();

  assert.equal(result.ready, false);
  assert.equal(result.registry, "unavailable");
  assert.equal(result.credentials, "not_checked");
  assert.equal(f.credentialChecks.length, 0);
});

test("Readiness rejects unavailable credentials", () => {
  const f = fixture();

  f.missingCredentials.add("personal");

  const result = f.health.readiness();

  assert.equal(result.ready, false);
  assert.equal(result.credentials, "unavailable");

  assert.deepEqual(
    result.unavailableCredentials,
    ["personal"]
  );

  assert.doesNotMatch(
    JSON.stringify(result),
    /SENSITIVE_CREDENTIAL_ERROR/
  );
});

test("Readiness rejects malformed internal token", () => {
  const health = createHealthChecks({
    registry: new AccountRegistry([accountA]),
    internalToken: () => "invalid-token"
  });

  const result = health.readiness();

  assert.equal(result.ready, false);
  assert.equal(result.credentials, "unavailable");
});

test("Readiness ignores disabled account credentials", () => {
  const f = fixture([
    accountA,
    { ...accountB, enabled: false }
  ]);

  f.missingCredentials.add("friend-a");

  assert.equal(f.health.readiness().ready, true);

  assert.deepEqual(
    f.credentialChecks,
    ["personal"]
  );
});

test("Readiness permits intentionally disabled accounts", () => {
  const f = fixture([
    { ...accountA, enabled: false }
  ]);

  const result = f.health.readiness();

  assert.equal(result.ready, true);
  assert.equal(result.registeredAccounts, 1);
  assert.deepEqual(result.enabledInstances, []);
  assert.equal(f.credentialChecks.length, 0);
});

test("Readiness permits valid empty registry", () => {
  const f = fixture([]);

  const result = f.health.readiness();

  assert.equal(result.ready, true);
  assert.equal(result.registeredAccounts, 0);
  assert.deepEqual(result.enabledInstances, []);
});

test("Diagnostics accepts healthy dependencies", async () => {
  const f = fixture();

  const result = await f.health.diagnostics();

  assert.equal(result.healthy, true);
  assert.equal(result.keycloak, "ok");

  assert.deepEqual(result.bridges, [
    { instance: "personal", reachable: true }
  ]);

  assert.equal(f.requests.length, 2);
});

test("Diagnostics detects unavailable Keycloak", async () => {
  const f = fixture();

  f.failKeycloak();

  const result = await f.health.diagnostics();

  assert.equal(result.ready, true);
  assert.equal(result.healthy, false);
  assert.equal(result.keycloak, "unavailable");
});

test("Diagnostics rejects incorrect Keycloak issuer", async () => {
  const f = fixture();

  f.wrongIssuer();

  const result = await f.health.diagnostics();

  assert.equal(result.healthy, false);
  assert.equal(result.keycloak, "unavailable");
});

test("Diagnostics rejects malformed OIDC discovery", async () => {
  const f = fixture();

  f.invalidDiscovery();

  const result = await f.health.diagnostics();

  assert.equal(result.healthy, false);
  assert.equal(result.keycloak, "unavailable");
});

test("Diagnostics detects unavailable WhatsApp bridge", async () => {
  const f = fixture();

  f.failedBridges.add(
    "http://127.0.0.1:18081/healthz"
  );

  const result = await f.health.diagnostics();

  assert.equal(result.ready, true);
  assert.equal(result.healthy, false);
  assert.equal(result.bridges[0]?.reachable, false);
});

test("Diagnostics rejects unexpected bridge health body", async () => {
  const f = fixture();

  f.invalidBridgeBody();

  const result = await f.health.diagnostics();

  assert.equal(result.healthy, false);
  assert.equal(result.bridges[0]?.reachable, false);
});

test("Diagnostics handles network errors", async () => {
  const f = fixture();

  f.failNetwork();

  const result = await f.health.diagnostics();

  assert.equal(result.healthy, false);
  assert.equal(result.keycloak, "unavailable");
  assert.equal(result.bridges[0]?.reachable, false);
});

test("Diagnostics isolates bridge health by instance", async () => {
  const f = fixture([accountA, accountB]);

  f.failedBridges.add(
    "http://127.0.0.1:18101/healthz"
  );

  const result = await f.health.diagnostics();

  assert.equal(result.healthy, false);

  assert.deepEqual(result.bridges, [
    { instance: "personal", reachable: true },
    { instance: "friend-a", reachable: false }
  ]);
});

test("Diagnostics does not probe disabled instances", async () => {
  const f = fixture([
    accountA,
    { ...accountB, enabled: false }
  ]);

  const result = await f.health.diagnostics();

  assert.equal(result.healthy, true);
  assert.equal(result.bridges.length, 1);

  assert.ok(
    f.requests.every(url => !url.includes(":18101/"))
  );
});

test("Diagnostics does not expose subjects or internal tokens", async () => {
  const f = fixture();

  const result = await f.health.diagnostics();
  const serialized = JSON.stringify(result);

  assert.ok(!serialized.includes(A));
  assert.ok(!serialized.includes("a".repeat(64)));
});
