import { test } from "node:test";
import assert from "node:assert/strict";

import { createApp } from "../src/app.js";
import { AccountRegistry } from "../src/registry.js";
import {
  AuthenticationError,
  AuthorizationError
} from "../src/auth.js";

import {
  createWhatTheBridgeMcpHandler
} from "../src/mcp/server.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const UNKNOWN = "33333333-3333-4333-8333-333333333333";

function setup() {
  const calls: string[] = [];

  const registry = new AccountRegistry([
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
    }
  ]);

  const mcp = createWhatTheBridgeMcpHandler({
    listTools: async () => ({
      tools: [
        {
          name: "connection_status",
          inputSchema: {
            type: "object",
            properties: {}
          }
        },
        {
          name: "send_message",
          inputSchema: {
            type: "object",
            properties: {}
          }
        }
      ]
    }),

    callTool: async (options, name) => {
      calls.push(`${options.upstream}:${name}`);

      return {
        content: [{
          type: "text",
          text: options.upstream
        }]
      };
    }
  });

  const gateway = createApp({
    registry,
    mcp,

    authenticateUser: async authorization => {
      if (authorization === "Bearer no-scope") {
        throw new AuthorizationError();
      }

      const subjects: Record<string, string> = {
        "Bearer token-a": A,
        "Bearer token-b": B,
        "Bearer token-read": A,
        "Bearer token-unknown": UNKNOWN
      };

      const subject = subjects[authorization ?? ""];

      if (!subject) {
        throw new AuthenticationError();
      }

      return {
        subject,
        clientId: "whatthebridge-mcp",
        scopes: authorization === "Bearer token-read"
          ? ["whatsapp:read"]
          : ["whatsapp:full"],
        issuedAt: Math.floor(Date.now() / 1000),
        expiresAt: Math.floor(Date.now() / 1000) + 300
      };
    },

    internalToken: () => "a".repeat(64)
  });

  return { ...gateway, calls };
}

function post(
  gateway: ReturnType<typeof setup>,
  token: string,
  method = "tools/list",
  params?: unknown,
  extraHeaders: Record<string, string> = {}
) {
  return gateway.app.request("/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...extraHeaders
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params
    })
  });
}

test("V2 rejects invalid credentials", async () => {
  const g = setup();

  try {
    const r = await post(g, "invalid");
    assert.equal(r.status, 401);
    assert.ok(r.headers.has("WWW-Authenticate"));
    assert.equal(g.calls.length, 0);
  } finally {
    await g.close();
  }
});

test("V2 rejects insufficient scope", async () => {
  const g = setup();

  try {
    const r = await post(g, "no-scope");
    assert.equal(r.status, 403);
    assert.equal(g.calls.length, 0);
  } finally {
    await g.close();
  }
});

test("V2 rejects unknown accounts", async () => {
  const g = setup();

  try {
    const r = await post(g, "token-unknown");
    assert.equal(r.status, 403);
  } finally {
    await g.close();
  }
});

test("V2 rejects invalid origin", async () => {
  const g = setup();

  try {
    const r = await post(
      g, "token-a", "tools/list", undefined,
      { Origin: "https://untrusted.example" }
    );

    assert.equal(r.status, 403);
  } finally {
    await g.close();
  }
});

test("V2 full permission exposes write tools", async () => {
  const g = setup();

  try {
    const r = await post(g, "token-a");

    assert.equal(r.status, 200);

    const body = await r.text();

    assert.ok(body.includes("send_message"));
    assert.ok(body.includes("connection_status"));
    assert.equal(r.headers.has("Mcp-Session-Id"), false);
  } finally {
    await g.close();
  }
});

test("V2 core account filters write tools", async () => {
  const g = setup();

  try {
    const r = await post(g, "token-b");

    assert.equal(r.status, 200);

    const body = await r.text();

    assert.ok(body.includes("connection_status"));
    assert.ok(!body.includes("send_message"));
  } finally {
    await g.close();
  }
});

test("V2 read scope caps full account permission", async () => {
  const g = setup();

  try {
    const r = await post(g, "token-read");

    assert.equal(r.status, 200);

    const body = await r.text();

    assert.ok(body.includes("connection_status"));
    assert.ok(!body.includes("send_message"));
  } finally {
    await g.close();
  }
});

test("V2 direct write cannot bypass ACL", async () => {
  const g = setup();

  try {
    const r = await post(g, "token-b", "tools/call", {
      name: "send_message",
      arguments: {}
    });

    assert.ok((await r.text()).includes("Tool access denied"));
    assert.equal(g.calls.length, 0);
  } finally {
    await g.close();
  }
});

test("V2 concurrent accounts route independently", async () => {
  const g = setup();

  try {
    const params = {
      name: "connection_status",
      arguments: {}
    };

    const [a, b] = await Promise.all([
      post(g, "token-a", "tools/call", params),
      post(g, "token-b", "tools/call", params)
    ]);

    const [ra, rb] = await Promise.all([
      a.text(),
      b.text()
    ]);

    assert.ok(ra.includes(":18081/mcp"));
    assert.ok(!ra.includes(":18101/mcp"));

    assert.ok(rb.includes(":18101/mcp"));
    assert.ok(!rb.includes(":18081/mcp"));
  } finally {
    await g.close();
  }
});

test("V2 pairing endpoint remains private", async () => {
  const g = setup();

  try {
    const r = await g.app.request("/pair");
    assert.equal(r.status, 404);
  } finally {
    await g.close();
  }
});

test("V2 resource metadata remains public", async () => {
  const g = setup();

  try {
    const r = await g.app.request(
      "/.well-known/oauth-protected-resource/mcp"
    );

    assert.equal(r.status, 200);

    const body = await r.json() as {
      resource: string;
    };

    assert.equal(
      body.resource,
      "https://mcp.gateway.example/mcp"
    );
  } finally {
    await g.close();
  }
});

test("V2 enforces request rate limit", async () => {
  const g = setup();

  try {
    for (let i = 0; i < 120; i++) {
      const r = await post(g, "token-a");
      assert.equal(r.status, 200);
      await r.text();
    }

    const blocked = await post(g, "token-a");

    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get("Retry-After"), "60");

    const other = await post(g, "token-b");

    assert.equal(other.status, 200);
    await other.text();
  } finally {
    await g.close();
  }
});

test("V2 rejects malformed JSON", async () => {
  const g = setup();

  try {
    const r = await g.app.request("/mcp", {
      method: "POST",
      headers: {
        Authorization: "Bearer token-a",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream"
      },
      body: "{invalid-json"
    });

    const body = await r.text();

    assert.equal(g.calls.length, 0);
    assert.ok(
      r.status >= 400 || body.includes('"error"')
    );
  } finally {
    await g.close();
  }
});

test("V2 rejects invalid JSON-RPC version", async () => {
  const g = setup();

  try {
    const r = await g.app.request("/mcp", {
      method: "POST",
      headers: {
        Authorization: "Bearer token-a",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream"
      },
      body: JSON.stringify({
        jsonrpc: "1.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "connection_status",
          arguments: {}
        }
      })
    });

    const body = await r.text();

    assert.equal(g.calls.length, 0);
    assert.ok(
      r.status >= 400 || body.includes('"error"')
    );
  } finally {
    await g.close();
  }
});

test("V2 rejects unsupported methods", async () => {
  const g = setup();

  try {
    const r = await post(
      g, "token-a", "admin/shutdown"
    );

    const body = await r.text();

    assert.equal(g.calls.length, 0);
    assert.ok(
      r.status >= 400 || body.includes('"error"')
    );
  } finally {
    await g.close();
  }
});

test("V2 rejects missing tool name", async () => {
  const g = setup();

  try {
    const r = await post(
      g, "token-a", "tools/call",
      { arguments: {} }
    );

    const body = await r.text();

    assert.equal(g.calls.length, 0);
    assert.ok(
      r.status >= 400 || body.includes('"error"')
    );
  } finally {
    await g.close();
  }
});

test("V2 full scope rejects unknown tools", async () => {
  const g = setup();

  try {
    const r = await post(
      g, "token-a", "tools/call",
      {
        name: "unknown_admin_tool",
        arguments: {}
      }
    );

    const body = await r.text();

    assert.ok(body.includes("Tool access denied"));
    assert.equal(g.calls.length, 0);
  } finally {
    await g.close();
  }
});

test("V2 client cannot override upstream routing", async () => {
  const g = setup();

  try {
    const r = await post(
      g, "token-a", "tools/call",
      {
        name: "connection_status",
        arguments: {
          upstream: "http://127.0.0.1:18101/mcp",
          permission: "full",
          instance: "friend-a"
        }
      }
    );

    const body = await r.text();

    assert.ok(
      g.calls.every(
        call => call.startsWith(
          "http://127.0.0.1:18081/mcp:"
        )
      )
    );

    assert.ok(!body.includes(":18101/mcp"));
  } finally {
    await g.close();
  }
});


function setupSlowGateway() {
  const registry = new AccountRegistry([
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
      permissionLevel: "full"
    }
  ]);

  const streams: ReadableStreamDefaultController<
    Uint8Array
  >[] = [];

  const gateway = createApp({
    registry,

    authenticateUser: async authorization => {
      const subject =
        authorization === "Bearer token-a" ? A :
        authorization === "Bearer token-b" ? B :
        null;

      if (!subject) {
        throw new AuthenticationError();
      }

      return {
        subject,
        clientId: "whatthebridge-mcp",
        scopes: ["whatsapp:full"],
        issuedAt: Math.floor(Date.now() / 1000),
        expiresAt: Math.floor(Date.now() / 1000) + 300
      };
    },

    internalToken: () => "a".repeat(64),

    mcp: {
      fetch: async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            streams.push(controller);
          }
        });

        return new Response(stream, {
          status: 200,
          headers: {
            "Content-Type": "text/event-stream"
          }
        });
      },

      close: async () => {}
    }
  });

  function request(token = "token-a") {
    return gateway.app.request("/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list"
      })
    });
  }

  return { gateway, streams, request };
}

test("A HEAD request gives its slot back at once", async () => {
  const g = setupSlowGateway();
  const responses: Response[] = [];

  try {
    // Hono answers HEAD by running the route and dropping the body:
    // nothing ever reads or cancels the stream of the handler.
    for (let i = 0; i < 6; i++) {
      const head = await g.gateway.app.request("/mcp", {
        method: "HEAD",
        headers: { Authorization: "Bearer token-a" }
      });

      assert.equal(head.status, 200, `HEAD ${i + 1}`);
      assert.equal(head.body, null);
      assert.equal(
        head.headers.get("Content-Type"),
        "text/event-stream"
      );
      // The handler's stream was cancelled, not left open.
      assert.throws(() => g.streams[i]!.enqueue(new Uint8Array(1)));
    }

    // The quota is whole again, and no larger than it was.
    for (let i = 0; i < 4; i++) {
      const r = await g.request();
      assert.equal(r.status, 200);
      responses.push(r);
    }

    assert.equal((await g.request()).status, 429);
  } finally {
    await Promise.all(responses.map(r => r.body?.cancel()));
    await g.gateway.close();
  }
});

test("V2 rejects fifth concurrent request", async () => {
  const g = setupSlowGateway();

  const responses: Response[] = [];

  try {
    for (let i = 0; i < 4; i++) {
      const r = await g.request();
      assert.equal(r.status, 200);
      responses.push(r);
    }

    const blocked = await g.request();

    assert.equal(blocked.status, 429);

    const body = await blocked.json() as {
      error: string
    };

    assert.equal(
      body.error,
      "too_many_active_requests"
    );

  } finally {
    await Promise.all(
      responses.map(r => r.body?.cancel())
    );

    await g.gateway.close();
  }
});

test("V2 concurrency quotas are isolated by account", async () => {
  const g = setupSlowGateway();

  const responses: Response[] = [];

  try {
    for (let i = 0; i < 4; i++) {
      responses.push(await g.request("token-a"));
    }

    const other = await g.request("token-b");

    assert.equal(other.status, 200);

    responses.push(other);

  } finally {
    await Promise.all(
      responses.map(r => r.body?.cancel())
    );

    await g.gateway.close();
  }
});

test("V2 releases quota after stream completion", async () => {
  const g = setupSlowGateway();

  const responses: Response[] = [];

  try {
    for (let i = 0; i < 4; i++) {
      responses.push(await g.request());
    }

    assert.equal((await g.request()).status, 429);

    g.streams[0]!.close();

    await responses[0]!.text();

    const next = await g.request();

    assert.equal(next.status, 200);

    responses.push(next);

  } finally {
    await Promise.allSettled(
      responses.map(r => r.body?.cancel())
    );

    await g.gateway.close();
  }
});

test("V2 releases quota after stream cancellation", async () => {
  const g = setupSlowGateway();

  const responses: Response[] = [];

  try {
    for (let i = 0; i < 4; i++) {
      responses.push(await g.request());
    }

    assert.equal((await g.request()).status, 429);

    await responses[0]!.body?.cancel();

    const next = await g.request();

    assert.equal(next.status, 200);

    responses.push(next);

  } finally {
    await Promise.allSettled(
      responses.map(r => r.body?.cancel())
    );

    await g.gateway.close();
  }
});
