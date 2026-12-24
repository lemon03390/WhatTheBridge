// What the Gateway spends on a request before it knows who sends it,
// and what one request counts for in the limit per minute.
//
// All keys, subjects and data are synthetic.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";

import {
  Client,
  StreamableHTTPClientTransport
} from "@modelcontextprotocol/client";

import { createApp } from "../src/app.js";
import { AuthenticationError } from "../src/auth.js";
import { AccountRegistry } from "../src/registry.js";
import { createWhatTheBridgeMcpHandler } from "../src/mcp/server.js";

const SUBJECT = "11111111-1111-4111-8111-111111111111";
const KEY = randomBytes(32).toString("base64url");

function setup() {
  const calls: string[] = [];

  const gateway = createApp({
    registry: new AccountRegistry([{
      subject: SUBJECT,
      instance: "friend-a",
      enabled: true,
      permissionLevel: "full"
    }]),
    oauthEnabled: true,
    connectorFile: instance => instance === "friend-a"
      ? [
          `CONNECTOR_KEY_SHA256=${createHash("sha256").update(KEY).digest("hex")}`,
          `SUBJECT=${SUBJECT}`,
          `ISSUED_AT=${Math.floor(Date.now() / 1000)}`,
          ""
        ].join("\n")
      : null,
    internalToken: () => "a".repeat(64),
    authenticateUser: async authorization => {
      if (authorization !== "Bearer signed-in") {
        throw new AuthenticationError();
      }

      return {
        subject: SUBJECT,
        clientId: "whatthebridge-mcp",
        scopes: ["whatsapp:full"],
        issuedAt: Math.floor(Date.now() / 1000),
        expiresAt: Math.floor(Date.now() / 1000) + 300
      };
    },
    mcp: createWhatTheBridgeMcpHandler({
      listTools: async () => ({ tools: [] }),
      callTool: async (_options, name) => {
        calls.push(name);

        return { content: [{ type: "text", text: "done" }] };
      }
    })
  });

  function post(
    body: string | ReadableStream<Uint8Array>,
    path = `/c/${KEY}/mcp`,
    headers: Record<string, string> = {}
  ) {
    return gateway.app.request(path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...headers
      },
      body,
      ...(typeof body === "string" ? {} : { duplex: "half" })
    } as RequestInit);
  }

  return { gateway, calls, post };
}

const call = (id: number) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name: "send_message", arguments: {} }
});

function batch(count: number): string {
  return JSON.stringify(
    Array.from({ length: count }, (_, i) => call(i + 1))
  );
}

async function answered(response: Response | Promise<Response>) {
  const r = await response;

  await r.text();

  return r.status;
}

// ------------------------------------------- the limit per minute

test("A batch counts each call in it; one that would pass the limit runs nothing", async () => {
  const g = setup();

  try {
    assert.equal(await answered(g.post(batch(100))), 200);
    assert.equal(g.calls.length, 100);

    const refused = await g.post(batch(100));

    assert.equal(refused.status, 429);
    assert.equal(refused.headers.get("Retry-After"), "60");
    assert.deepEqual(
      await refused.json(), { error: "rate_limit_exceeded" }
    );
    // Not one of the hundred ran.
    assert.equal(g.calls.length, 100);

    // 100, and 1 for the refused request: 19 are left. A batch of 19
    // fits, and nothing after it.
    assert.equal(await answered(g.post(batch(19))), 200);
    assert.equal(g.calls.length, 119);
    assert.equal(await answered(g.post(JSON.stringify(call(1)))), 429);
    assert.equal(g.calls.length, 119);
  } finally {
    await g.gateway.close();
  }
});

test("A batch that fills the limit to the last call is served", async () => {
  const g = setup();

  try {
    assert.equal(await answered(g.post(batch(100))), 200);
    assert.equal(await answered(g.post(batch(20))), 200);
    assert.equal(g.calls.length, 120);
    assert.equal(await answered(g.post(batch(1))), 429);
  } finally {
    await g.gateway.close();
  }
});

test("The sign-in path counts the calls of a batch too", async () => {
  const g = setup();
  const signed = { Authorization: "Bearer signed-in" };

  try {
    assert.equal(await answered(g.post(batch(100), "/mcp", signed)), 200);
    assert.equal(await answered(g.post(batch(100), "/mcp", signed)), 429);
    assert.equal(g.calls.length, 100);
  } finally {
    await g.gateway.close();
  }
});

test("Every request in a batch counts, whatever its method; a notification adds nothing", async () => {
  const g = setup();

  try {
    const lists = JSON.stringify(Array.from({ length: 60 }, (_, i) => ({
      jsonrpc: "2.0", id: i + 1, method: "tools/list"
    })));

    assert.equal(await answered(g.post(lists)), 200);
    assert.equal(await answered(g.post(lists)), 200);
    assert.equal(await answered(g.post(batch(1))), 429);
  } finally {
    await g.gateway.close();
  }

  const h = setup();

  try {
    const notes = JSON.stringify(Array.from({ length: 100 }, () => ({
      jsonrpc: "2.0", method: "notifications/initialized"
    })));

    // One each, as one HTTP request.
    for (let i = 0; i < 120; i++) {
      assert.equal(await answered(h.post(notes)), 202, `request ${i + 1}`);
    }

    assert.equal(await answered(h.post(notes)), 429);
  } finally {
    await h.gateway.close();
  }
});

test("A tools/call with no id counts too", async () => {
  const g = setup();

  try {
    const bare = JSON.stringify(Array.from({ length: 100 }, () => ({
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: "send_message", arguments: {} }
    })));

    assert.equal(await answered(g.post(bare)), 202);
    assert.equal(await answered(g.post(bare)), 429);
  } finally {
    await g.gateway.close();
  }
});

// ---------------------------------- the body, before and after the key

// A body of 32 MB in pieces of 64 KB that says how much of it was
// taken.
function hugeBody(pieces = 512) {
  const taken = { bytes: 0 };
  let sent = 0;

  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent++ >= pieces) {
        controller.close();
        return;
      }

      const piece = new Uint8Array(64 * 1024).fill(32);

      taken.bytes += piece.byteLength;
      controller.enqueue(piece);
    }
  }, { highWaterMark: 0 });

  return { stream, taken };
}

test("Without a key or a sign-in no body is read", async () => {
  const wrong = randomBytes(32).toString("base64url");

  for (const [path, headers, status] of [
    [`/c/${wrong}/mcp`, {}, 404],
    ["/c/mcp", { Authorization: `Bearer ${wrong}` }, 404],
    ["/c/mcp", {}, 404],
    ["/c/x/mcp", {}, 404],
    ["/mcp", { Authorization: "Bearer nobody" }, 401],
    ["/mcp", {}, 401]
  ] as const) {
    const g = setup();
    const body = hugeBody();

    try {
      assert.equal(
        await answered(g.post(body.stream, path, headers)), status, path
      );
      assert.equal(body.taken.bytes, 0, path);
    } finally {
      await g.gateway.close();
    }
  }
});

test("With a key, a body of 32 MB is taken, and one byte more is not", async () => {
  const g = setup();
  const limit = 32 * 1024 * 1024;
  const message = JSON.stringify(call(1));

  try {
    // A large send_media call: JSON followed by white space up to the
    // limit, sent with no length in advance.
    const exact = message + " ".repeat(limit - message.length);

    assert.equal(await answered(g.post(exact)), 200);
    assert.equal(g.calls.length, 1);

    const over = await g.post(hugeBody(513).stream);

    assert.equal(over.status, 413);
    assert.deepEqual(await over.json(), { error: "request_too_large" });

    // Declared too large: refused without reading.
    const body = hugeBody();
    const declared = await g.post(body.stream, `/c/${KEY}/mcp`, {
      "Content-Length": String(limit + 1)
    });

    assert.equal(declared.status, 413);
    assert.equal(body.taken.bytes, 0);
    await declared.text();

    const signedIn = await g.post("{}", "/mcp", {
      Authorization: "Bearer signed-in",
      "Content-Length": String(limit + 1)
    });

    assert.equal(signedIn.status, 413);
    await signedIn.text();

    // The refusals gave their slots back.
    for (let i = 0; i < 6; i++) {
      assert.equal(await answered(g.post(hugeBody(513).stream)), 413);
    }
  } finally {
    await g.gateway.close();
  }
});

// ------------------------------------------- one copy, one parse

test("The MCP handler gets the parsed message and no second copy of the body", async () => {
  const seen: { body: unknown; parsed: unknown }[] = [];
  const gateway = createApp({
    registry: new AccountRegistry([{
      subject: SUBJECT,
      instance: "friend-a",
      enabled: true,
      permissionLevel: "full"
    }]),
    connectorFile: instance => instance === "friend-a"
      ? [
          `CONNECTOR_KEY_SHA256=${createHash("sha256").update(KEY).digest("hex")}`,
          `SUBJECT=${SUBJECT}`,
          `ISSUED_AT=${Math.floor(Date.now() / 1000)}`,
          ""
        ].join("\n")
      : null,
    internalToken: () => "a".repeat(64),
    mcp: {
      fetch: async (request, _options, parsedBody) => {
        seen.push({ body: request.body, parsed: parsedBody });

        return new Response(null, { status: 202 });
      },
      close: async () => {}
    }
  });

  try {
    const response = await gateway.app.request(`/c/${KEY}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(call(1))
    });

    assert.equal(response.status, 202);
    assert.deepEqual(seen, [{ body: null, parsed: call(1) }]);
  } finally {
    await gateway.close();
  }
});

test("A body that is not JSON gets the parse error and runs nothing", async () => {
  const g = setup();

  try {
    // Two byte order marks: a decoder takes one off, and a second
    // decoding of the same text would take off the other.
    for (const body of [
      "", "{", "\uFEFF\uFEFF" + batch(100)
    ]) {
      const response = await g.post(body);

      assert.equal(response.status, 400);
      assert.equal((await response.json()).error.code, -32700);
    }

    assert.equal(g.calls.length, 0);
  } finally {
    await g.gateway.close();
  }
});

for (const mode of ["legacy", { pin: "2026-07-28" }] as const) {
  test(`A client of the ${JSON.stringify(mode)} protocol lists and calls through the parsed body`, async () => {
    const g = setup();
    const client = new Client(
      { name: "test", version: "1" },
      { versionNegotiation: { mode } }
    );

    try {
      await client.connect(new StreamableHTTPClientTransport(
        new URL(`http://gateway.test/c/${KEY}/mcp`),
        {
          fetch: async (input, init) =>
            g.gateway.app.request(new Request(input, init))
        }
      ));
      await client.listTools();

      const result = await client.callTool({
        name: "send_message",
        arguments: {}
      });

      assert.deepEqual(result.content, [{ type: "text", text: "done" }]);
      assert.deepEqual(g.calls, ["send_message"]);
    } finally {
      await client.close();
      await g.gateway.close();
    }
  });
}

// ------------------------------------------- longer than the SDK takes

test("A batch longer than the SDK takes counts one and gets the SDK's answer", async () => {
  const g = setup();

  try {
    for (const count of [101, 121, 500]) {
      const response = await g.post(batch(count));

      assert.equal(response.status, 400, `${count}`);
      assert.match(
        (await response.json()).error.message,
        /Batch must not exceed 100 messages/
      );
    }

    assert.equal(g.calls.length, 0);

    // Three of the 120 are used. 100 and 17 fit, and no more.
    assert.equal(await answered(g.post(batch(100))), 200);
    assert.equal(await answered(g.post(batch(17))), 200);
    assert.equal(await answered(g.post(batch(1))), 429);
    assert.equal(g.calls.length, 117);
  } finally {
    await g.gateway.close();
  }
});
