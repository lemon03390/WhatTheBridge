import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

import { createApp } from "../src/app.js";

import {
  AuthenticationError,
  AuthorizationError
} from "../src/auth.js";

import {
  AccountRegistry,
  RegistryUnavailableError,
  type RegistryProvider
} from "../src/registry.js";

import { getRequestId } from "../src/request-context.js";
import { config } from "../src/config.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";

type Log = {
  event: string;
  requestId?: string | null;
  reason?: string;
  status?: number;
  permission?: string | null;
  [key: string]: unknown;
};

function fixture() {
  const logs: Log[] = [];

  const originals = {
    log: console.log,
    warn: console.warn,
    error: console.error
  };

  function capture(...args: unknown[]) {
    for (const arg of args) {
      if (typeof arg === "string") {
        try {
          logs.push(JSON.parse(arg));
        } catch {
          logs.push({
            event: "unstructured",
            message: arg
          });
        }
      }
    }
  }

  console.log = capture;
  console.warn = capture;
  console.error = capture;

  const accounts = new AccountRegistry([
    {
      subject: A,
      instance: "personal",
      enabled: true,
      permissionLevel: "full"
    },
    {
      subject: B,
      instance: "friend-a",
      enabled: true,
      permissionLevel: "core"
    },
    {
      subject: C,
      instance: "friend-b",
      enabled: false
    }
  ]);

  let registryUnavailable = false;
  let upstreamFailure = false;

  const registry: RegistryProvider = {
    resolve(subject, issuedAt) {
      if (registryUnavailable) {
        throw new RegistryUnavailableError();
      }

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

    authenticateUser: async authorization => {
      if (authorization === "Bearer no-scope") {
        throw new AuthorizationError();
      }

      const subjects: Record<string, string> = {
        "Bearer full": A,
        "Bearer core": B,
        "Bearer disabled": C,
        "Bearer unknown":
          "44444444-4444-4444-8444-444444444444"
      };

      const subject = subjects[authorization ?? ""];

      if (!subject) {
        throw new AuthenticationError();
      }

      const now = Math.floor(Date.now() / 1000);

      return {
        subject,
        clientId: config.clientId,
        scopes: ["whatsapp:full"],
        issuedAt: now,
        expiresAt: now + 300
      };
    },

    internalToken: () => "a".repeat(64),

    mcp: {
      async fetch(_request, options) {
        await delay(1);

        if (upstreamFailure) {
          throw new Error("SENSITIVE_UPSTREAM_ERROR");
        }

        return Response.json({
          requestId: getRequestId(),
          permission: options.permission
        });
      },

      async close() {}
    }
  });

  return {
    logs,

    setRegistryUnavailable() {
      registryUnavailable = true;
    },

    setUpstreamFailure() {
      upstreamFailure = true;
    },

    async request(token = "full", origin?: string) {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      };

      if (origin) headers.Origin = origin;

      const response = await gateway.app.request("/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list"
        })
      });

      const body = await response.json();

      return {
        status: response.status,
        requestId: response.headers.get("X-Request-ID"),
        body
      };
    },

    async close() {
      try {
        await gateway.close();
      } finally {
        console.log = originals.log;
        console.warn = originals.warn;
        console.error = originals.error;
      }
    }
  };
}

function httpEvent(logs: Log[], requestId: string | null) {
  assert.ok(requestId);

  const matches = logs.filter(
    log =>
      log.event === "http_request" &&
      log.requestId === requestId
  );

  assert.equal(matches.length, 1);

  return matches[0]!;
}

test("Gateway logs effective full permission", async () => {
  const f = fixture();

  try {
    const r = await f.request();

    assert.equal(r.status, 200);

    const log = httpEvent(f.logs, r.requestId);

    assert.equal(log.permission, "full");
    assert.equal(r.body.requestId, r.requestId);
    assert.equal(r.body.permission, "full");
  } finally {
    await f.close();
  }
});

test("Gateway logs account permission ceiling", async () => {
  const f = fixture();

  try {
    const r = await f.request("core");

    assert.equal(r.status, 200);
    assert.equal(r.body.permission, "core");

    assert.equal(
      httpEvent(f.logs, r.requestId).permission,
      "core"
    );
  } finally {
    await f.close();
  }
});

test("Gateway logs unauthorized HTTP request", async () => {
  const f = fixture();

  try {
    const r = await f.request("invalid");

    assert.equal(r.status, 401);

    const log = httpEvent(f.logs, r.requestId);

    assert.equal(log.status, 401);
    assert.equal(log.permission, null);
  } finally {
    await f.close();
  }
});

for (const scenario of [
  { token: "no-scope", reason: "insufficient_scope" },
  { token: "disabled", reason: "account_unavailable" },
  { token: "unknown", reason: "account_unavailable" }
]) {
  test(`Gateway correlates denial: ${scenario.token}`, async () => {
    const f = fixture();

    try {
      const r = await f.request(scenario.token);

      assert.equal(r.status, 403);

      const log = httpEvent(f.logs, r.requestId);

      assert.equal(log.status, 403);
      assert.equal(log.permission, null);

      const denied = f.logs.filter(
        entry =>
          entry.event === "authorization_denied" &&
          entry.requestId === r.requestId
      );

      assert.equal(denied.length, 1);
      assert.equal(denied[0]!.reason, scenario.reason);
    } finally {
      await f.close();
    }
  });
}

test("Gateway correlates invalid origin denial", async () => {
  const f = fixture();

  try {
    const r = await f.request(
      "full",
      "https://invalid.example"
    );

    assert.equal(r.status, 403);

    assert.equal(
      httpEvent(f.logs, r.requestId).status,
      403
    );

    assert.ok(f.logs.some(
      log =>
        log.event === "authorization_denied" &&
        log.reason === "invalid_origin" &&
        log.requestId === r.requestId
    ));
  } finally {
    await f.close();
  }
});

test("Gateway correlates registry failure", async () => {
  const f = fixture();

  try {
    f.setRegistryUnavailable();

    const r = await f.request();

    assert.equal(r.status, 503);

    assert.equal(
      httpEvent(f.logs, r.requestId).status,
      503
    );

    assert.ok(f.logs.some(
      log =>
        log.event === "account_registry_unavailable" &&
        log.requestId === r.requestId
    ));
  } finally {
    await f.close();
  }
});

test("Gateway correlates upstream failure without sensitive details", async () => {
  const f = fixture();

  try {
    f.setUpstreamFailure();

    const r = await f.request();

    assert.equal(r.status, 502);

    assert.equal(
      httpEvent(f.logs, r.requestId).permission,
      "full"
    );

    assert.ok(f.logs.some(
      log =>
        log.event === "mcp_request_failed" &&
        log.requestId === r.requestId
    ));

    assert.doesNotMatch(
      JSON.stringify(f.logs),
      /SENSITIVE_UPSTREAM_ERROR/
    );
  } finally {
    await f.close();
  }
});

test("Gateway correlates rate limit event", async () => {
  const f = fixture();

  try {
    for (let i = 0; i < 120; i++) {
      const r = await f.request();
      assert.equal(r.status, 200);
    }

    const r = await f.request();

    assert.equal(r.status, 429);

    assert.equal(
      httpEvent(f.logs, r.requestId).status,
      429
    );

    assert.ok(f.logs.some(
      log =>
        log.event === "request_throttled" &&
        log.reason === "rate_limit_exceeded" &&
        log.requestId === r.requestId
    ));
  } finally {
    await f.close();
  }
});

test("Gateway isolates concurrent request permissions", async () => {
  const f = fixture();

  try {
    const responses = await Promise.all([
      f.request("full"),
      f.request("core"),
      f.request("full"),
      f.request("core")
    ]);

    const expected = [
      "full", "core", "full", "core"
    ];

    for (const [i, r] of responses.entries()) {
      assert.equal(r.status, 200);

      assert.equal(
        httpEvent(f.logs, r.requestId).permission,
        expected[i]
      );

      assert.equal(r.body.permission, expected[i]);
      assert.equal(r.body.requestId, r.requestId);
    }

    assert.equal(
      new Set(responses.map(r => r.requestId)).size,
      4
    );
  } finally {
    await f.close();
  }
});

test("Gateway emits no duplicate legacy HTTP event", async () => {
  const f = fixture();

  try {
    const r = await f.request();

    assert.equal(r.status, 200);

    httpEvent(f.logs, r.requestId);

    assert.equal(
      f.logs.filter(
        log => log.event === "mcp_http_request"
      ).length,
      0
    );
  } finally {
    await f.close();
  }
});
