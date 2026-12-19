import { test } from "node:test";
import assert from "node:assert/strict";

import { createApp } from "../src/app.js";
import { config } from "../src/config.js";

import {
  AccountRegistry,
  RegistryUnavailableError,
  type RegistryProvider
} from "../src/registry.js";

const ACCOUNT = {
  subject: "11111111-1111-4111-8111-111111111111",
  instance: "personal",
  enabled: true,
  permissionLevel: "full"
} as const;

function fixture(input: unknown = [ACCOUNT]) {
  const accounts = new AccountRegistry(input);

  let registryUnavailable = false;
  let credentialsUnavailable = false;
  let keycloakUnavailable = false;
  let bridgeUnavailable = false;
  let credentialChecks = 0;

  const requests: string[] = [];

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

  const gateway = createApp({
    registry,

    internalToken: () => {
      credentialChecks++;

      if (credentialsUnavailable) {
        throw new Error("SENSITIVE_CREDENTIAL_ERROR");
      }

      return "a".repeat(64);
    },

    healthFetcher: async input => {
      const url = String(input);

      requests.push(url);

      if (url ===
        "http://127.0.0.1:18082/realms/whatthebridge/" +
        ".well-known/openid-configuration"
      ) {
        return Response.json({
          issuer: config.issuer,
          jwks_uri:
            config.issuer + "/protocol/openid-connect/certs"
        }, {
          status: keycloakUnavailable ? 503 : 200
        });
      }

      if (url === "http://127.0.0.1:18081/healthz") {
        return new Response("ok", {
          status: bridgeUnavailable ? 503 : 200
        });
      }

      throw new Error("Unexpected health probe");
    },

    mcp: {
      async fetch() {
        throw new Error(
          "Health checks must not invoke MCP"
        );
      },

      async close() {}
    }
  });

  return {
    requests,

    get credentialChecks() {
      return credentialChecks;
    },

    failRegistry() {
      registryUnavailable = true;
    },

    failCredentials() {
      credentialsUnavailable = true;
    },

    failKeycloak() {
      keycloakUnavailable = true;
    },

    failBridge() {
      bridgeUnavailable = true;
    },

    async request(path: string) {
      const response = await gateway.app.request(path);

      return {
        status: response.status,
        headers: response.headers,
        body: await response.json()
      };
    },

    async close() {
      await gateway.close();
    }
  };
}

test("Liveness reports running gateway", async () => {
  const f = fixture();

  try {
    const r = await f.request("/livez");

    assert.equal(r.status, 200);
    assert.equal(r.body.status, "ok");
    assert.equal(r.body.service, "whatthebridge-gateway");
    assert.equal(f.requests.length, 0);
    assert.equal(f.credentialChecks, 0);
  } finally {
    await f.close();
  }
});

test("Readiness validates local configuration only", async () => {
  const f = fixture();

  try {
    const r = await f.request("/readyz");

    assert.equal(r.status, 200);
    assert.equal(r.body.ready, true);
    assert.equal(r.body.registry, "ok");
    assert.equal(r.body.credentials, "ok");
    assert.equal(f.requests.length, 0);
    assert.equal(f.credentialChecks, 1);
  } finally {
    await f.close();
  }
});

test("Diagnostics checks healthy dependencies", async () => {
  const f = fixture();

  try {
    const r = await f.request("/healthz");

    assert.equal(r.status, 200);
    assert.equal(r.body.healthy, true);
    assert.equal(r.body.mcp_ready, true);
    assert.equal(r.body.keycloak, "ok");
    assert.equal(r.body.protocolMode, "dual-stateless");
    assert.equal(f.requests.length, 2);
  } finally {
    await f.close();
  }
});

test("Registry failure does not affect liveness", async () => {
  const f = fixture();

  try {
    f.failRegistry();

    assert.equal(
      (await f.request("/livez")).status, 200
    );

    assert.equal(
      (await f.request("/readyz")).status, 503
    );

    const r = await f.request("/healthz");

    assert.equal(r.status, 503);
    assert.equal(r.body.mcp_ready, false);
    assert.equal(r.body.registry, "unavailable");
  } finally {
    await f.close();
  }
});

test("Credential failure degrades local readiness", async () => {
  const f = fixture();

  try {
    f.failCredentials();

    assert.equal(
      (await f.request("/livez")).status, 200
    );

    const ready = await f.request("/readyz");

    assert.equal(ready.status, 503);
    assert.equal(ready.body.credentials, "unavailable");

    const health = await f.request("/healthz");

    assert.equal(health.status, 503);
    assert.equal(health.body.mcp_ready, false);

    assert.doesNotMatch(
      JSON.stringify(health.body),
      /SENSITIVE_CREDENTIAL_ERROR/
    );
  } finally {
    await f.close();
  }
});

test("Keycloak failure affects diagnostics only", async () => {
  const f = fixture();

  try {
    f.failKeycloak();

    assert.equal(
      (await f.request("/livez")).status, 200
    );

    assert.equal(
      (await f.request("/readyz")).status, 200
    );

    const r = await f.request("/healthz");

    assert.equal(r.status, 503);
    assert.equal(r.body.keycloak, "unavailable");
    assert.equal(r.body.mcp_ready, false);
  } finally {
    await f.close();
  }
});

test("Bridge failure affects diagnostics only", async () => {
  const f = fixture();

  try {
    f.failBridge();

    assert.equal(
      (await f.request("/livez")).status, 200
    );

    assert.equal(
      (await f.request("/readyz")).status, 200
    );

    const r = await f.request("/healthz");

    assert.equal(r.status, 503);
    assert.equal(r.body.bridges[0].reachable, false);
    assert.equal(r.body.mcp_ready, false);
  } finally {
    await f.close();
  }
});

test("Disabled account is not treated as service failure", async () => {
  const f = fixture([
    { ...ACCOUNT, enabled: false }
  ]);

  try {
    assert.equal(
      (await f.request("/readyz")).status, 200
    );

    const r = await f.request("/healthz");

    assert.equal(r.status, 200);
    assert.equal(r.body.healthy, true);
    assert.equal(r.body.mcp_ready, false);
    assert.deepEqual(r.body.bridges, []);
    assert.equal(f.credentialChecks, 0);
    assert.equal(f.requests.length, 1);
  } finally {
    await f.close();
  }
});

test("Empty registry has no available MCP accounts", async () => {
  const f = fixture([]);

  try {
    const r = await f.request("/healthz");

    assert.equal(r.status, 200);
    assert.equal(r.body.registeredAccounts, 0);
    assert.equal(r.body.mcp_ready, false);
    assert.deepEqual(r.body.bridges, []);
  } finally {
    await f.close();
  }
});

test("Health responses preserve request ID and no-store headers", async () => {
  const f = fixture();

  try {
    for (const path of [
      "/livez",
      "/readyz",
      "/healthz"
    ]) {
      const r = await f.request(path);

      assert.ok(r.headers.get("X-Request-ID"));

      assert.equal(
        r.headers.get("Cache-Control"),
        "no-store"
      );
    }
  } finally {
    await f.close();
  }
});

test("Health responses exclude credentials and account subjects", async () => {
  const f = fixture();

  try {
    for (const path of [
      "/livez",
      "/readyz",
      "/healthz"
    ]) {
      const r = await f.request(path);
      const serialized = JSON.stringify(r.body);

      assert.ok(!serialized.includes(ACCOUNT.subject));
      assert.ok(!serialized.includes("a".repeat(64)));
    }
  } finally {
    await f.close();
  }
});
