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

import { createApp } from "../src/app.js";
import { FileAccountRegistry } from "../src/registry.js";
import { config } from "../src/config.js";

const SUBJECT = "11111111-1111-4111-8111-111111111111";

const ACCOUNT = {
  subject: SUBJECT,
  instance: "personal",
  enabled: true,
  permissionLevel: "full"
} as const;

const ISSUED_AT = 1800000000;

function fixture() {
  const directory = mkdtempSync(
    join(tmpdir(), "whatthebridge-revocation-")
  );

  const path = join(directory, "accounts.json");

  const registry = new FileAccountRegistry(path);

  let upstreamCalls = 0;
  let issuedAt = ISSUED_AT;

  const permissions: string[] = [];

  function replace(input: unknown) {
    const temporary = join(directory, "accounts.tmp");

    writeFileSync(
      temporary,
      JSON.stringify(input),
      { mode: 0o600 }
    );

    renameSync(temporary, path);
  }

  replace([ACCOUNT]);

  const gateway = createApp({
    registry,

    authenticateUser: async () => ({
      subject: SUBJECT,
      clientId: config.clientId,
      scopes: ["whatsapp:full"],
      issuedAt,
      expiresAt: issuedAt + 300
    }),

    internalToken: () => "a".repeat(64),

    healthFetcher: async input => {
      const url = String(input);

      if (url.includes(":18082/")) {
        return Response.json({
          issuer: config.issuer,
          jwks_uri:
            config.issuer + "/protocol/openid-connect/certs"
        });
      }

      if (url === "http://127.0.0.1:18081/healthz") {
        return new Response("ok");
      }

      throw new Error("Unexpected health probe");
    },

    mcp: {
      async fetch(_request, options) {
        upstreamCalls++;
        permissions.push(options.permission);

        return new Response(
          JSON.stringify({ ok: true }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json"
            }
          }
        );
      },

      async close() {}
    }
  });

  return {
    path,
    replace,
    permissions,

    get calls() {
      return upstreamCalls;
    },

    setIssuedAt(value: number) {
      issuedAt = value;
    },

    async request() {
      const response = await gateway.app.request(
        "/mcp",
        {
          method: "POST",
          headers: {
            Authorization: "Bearer test-token",
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/list"
          })
        }
      );

      await response.text();
      return response.status;
    },

    async health() {
      return gateway.app.request("/healthz");
    },

    async close() {
      try {
        await gateway.close();
      } finally {
        rmSync(directory, {
          recursive: true,
          force: true
        });
      }
    }
  };
}

test("Gateway permits active account", async () => {
  const f = fixture();

  try {
    assert.equal(await f.request(), 200);
    assert.equal(f.calls, 1);
  } finally {
    await f.close();
  }
});

test("Gateway immediately denies disabled account", async () => {
  const f = fixture();

  try {
    assert.equal(await f.request(), 200);

    f.replace([
      { ...ACCOUNT, enabled: false }
    ]);

    assert.equal(await f.request(), 403);
    assert.equal(f.calls, 1);
  } finally {
    await f.close();
  }
});

test("Gateway denies token issued before cutoff", async () => {
  const f = fixture();

  try {
    f.replace([
      {
        ...ACCOUNT,
        revokedBefore: ISSUED_AT + 1
      }
    ]);

    assert.equal(await f.request(), 403);
    assert.equal(f.calls, 0);
  } finally {
    await f.close();
  }
});

test("Gateway denies token issued exactly at cutoff", async () => {
  const f = fixture();

  try {
    f.replace([
      {
        ...ACCOUNT,
        revokedBefore: ISSUED_AT
      }
    ]);

    assert.equal(await f.request(), 403);
    assert.equal(f.calls, 0);
  } finally {
    await f.close();
  }
});

test("Gateway permits token issued after cutoff", async () => {
  const f = fixture();

  try {
    f.replace([
      {
        ...ACCOUNT,
        revokedBefore: ISSUED_AT
      }
    ]);

    assert.equal(await f.request(), 403);

    f.setIssuedAt(ISSUED_AT + 1);

    assert.equal(await f.request(), 200);
    assert.equal(f.calls, 1);
  } finally {
    await f.close();
  }
});

test("Gateway fails closed on corrupt registry", async () => {
  const f = fixture();

  try {
    writeFileSync(f.path, "{invalid-json");

    assert.equal(await f.request(), 503);
    assert.equal(f.calls, 0);
  } finally {
    await f.close();
  }
});

test("Gateway fails closed on missing registry", async () => {
  const f = fixture();

  try {
    unlinkSync(f.path);

    assert.equal(await f.request(), 503);
    assert.equal(f.calls, 0);
  } finally {
    await f.close();
  }
});

test("Gateway recovers without restart", async () => {
  const f = fixture();

  try {
    writeFileSync(f.path, "{invalid");

    assert.equal(await f.request(), 503);
    assert.equal(f.calls, 0);

    f.replace([ACCOUNT]);

    assert.equal(await f.request(), 200);
    assert.equal(f.calls, 1);
  } finally {
    await f.close();
  }
});

test("Health check reports unavailable registry", async () => {
  const f = fixture();

  try {
    writeFileSync(f.path, "{invalid");

    const response = await f.health();
    const body = await response.json();

    assert.equal(response.status, 503);
    assert.equal(body.status, "degraded");
    assert.equal(body.mcp_ready, false);
  } finally {
    await f.close();
  }
});

test("Health check recovers after registry replacement", async () => {
  const f = fixture();

  try {
    unlinkSync(f.path);

    const unavailable = await f.health();

    assert.equal(unavailable.status, 503);
    await unavailable.text();

    f.replace([ACCOUNT]);

    const response = await f.health();
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.status, "ok");
    assert.equal(body.mcp_ready, true);
  } finally {
    await f.close();
  }
});

test("Gateway immediately applies permission downgrade", async () => {
  const f = fixture();

  try {
    assert.equal(await f.request(), 200);

    f.replace([
      {
        ...ACCOUNT,
        permissionLevel: "core"
      }
    ]);

    assert.equal(await f.request(), 200);

    assert.deepEqual(
      f.permissions,
      ["full", "core"]
    );
  } finally {
    await f.close();
  }
});

test("Disabled account remains denied with newer token", async () => {
  const f = fixture();

  try {
    f.replace([
      {
        ...ACCOUNT,
        enabled: false,
        revokedBefore: ISSUED_AT
      }
    ]);

    f.setIssuedAt(ISSUED_AT + 100);

    assert.equal(await f.request(), 403);
    assert.equal(f.calls, 0);
  } finally {
    await f.close();
  }
});
