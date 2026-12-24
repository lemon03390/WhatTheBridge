// What the assistant and the log are told when the bridge cannot be
// reached or a call to it fails.
//
// All data is synthetic.

import { test } from "node:test";
import assert from "node:assert/strict";

import { createWhatTheBridgeMcpHandler } from "../src/mcp/server.js";
import { createPairing } from "../src/pairing.js";
import { MemoryWhatsNewStore } from "../src/whats-new.js";

const TOKEN = "a".repeat(64);
const SECRET_TEXT = "private words of a message";

// As Node's fetch fails when nothing listens.
function refused(): TypeError {
  return new TypeError("fetch failed", {
    cause: Object.assign(
      new Error(`connect ECONNREFUSED ${SECRET_TEXT}`),
      { code: "ECONNREFUSED" }
    )
  });
}

async function ask(
  method: string,
  params: Record<string, unknown>,
  options: {
    state?: "unreachable" | "ended" | "pairing";
    helper?: boolean;
    connect?: boolean;
    permission?: "core" | "full";
    fetcher?: typeof fetch;
  } = {}
) {
  const handler = createWhatTheBridgeMcpHandler();
  const lines: string[] = [];
  const original = { log: console.log, warn: console.warn };
  const collect = (line: unknown) => { lines.push(String(line)); };

  console.log = collect;
  console.warn = collect;

  try {
    const response = await handler.fetch(
      new Request("http://gateway.test/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
      }),
      {
        upstream: "http://127.0.0.1:18101/mcp",
        token: TOKEN,
        permission: options.permission ?? "full",
        fetcher: options.fetcher ?? (async () => { throw refused(); }),
        whatsNew: {
          store: new MemoryWhatsNewStore(),
          scope: "friend-a",
          now: () => 1797638400000
        },
        ...(options.connect === false
          ? {}
          : {
              connect: {
                state: async () => options.state ?? "unreachable",
                createLink: () => "https://x.example/qr/LINK",
                requestCodes: () => {},
                helper: options.helper ?? false
              }
            })
      }
    );

    const text = await response.text();
    const data = text.match(/^data: (\{.*\})$/m)?.[1] ?? text;

    return {
      message: JSON.parse(data),
      log: lines.join("\n"),
      events: lines.map(line => JSON.parse(line))
    };
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    await handler.close();
  }
}

const callTool = (
  name: string,
  options: Parameters<typeof ask>[2] = {}
) => ask(
  "tools/call",
  {
    name,
    arguments: name === "send_message"
      ? { recipient: "99900000001", message: SECRET_TEXT }
      : {}
  },
  options
);

function assertNothingSecret(log: string) {
  assert.ok(!log.includes(TOKEN));
  assert.ok(!log.includes(SECRET_TEXT));
}

test("Bridge not reachable: the list still succeeds, and the list and the log say why", async () => {
  const { message, events, log } = await ask("tools/list", {});
  const tools = message.result.tools;

  assert.deepEqual(
    tools.map((tool: { name: string }) => tool.name), ["connect_whatsapp"]
  );
  assert.match(
    tools[0].description,
    /bridge could not be reached, so the chat tools are not listed/
  );

  const failed = events.find(e => e.event === "mcp_tools_list_failed");

  assert.equal(failed.error, "TypeError");
  assert.equal(failed.cause, "ECONNREFUSED");
  assertNothingSecret(log);
});

test("Bridge not reachable: connect_whatsapp says so, and what to do", async () => {
  for (const helper of [false, true]) {
    const { message } = await callTool("connect_whatsapp", { helper });
    const text = message.result.content[0].text;

    assert.match(text, /^The WhatsApp bridge cannot be reached right now/);
    assert.match(text, /連不到 WhatsApp 橋接程式/);
    assert.ok(text.includes("https://x.example/qr/LINK"));
    assert.equal(text.includes("./setup.sh pair"), !helper);
  }

  // A bridge that is reachable is not said to be unreachable.
  for (const state of ["ended", "pairing"] as const) {
    const { message } = await callTool("connect_whatsapp", { state });

    assert.doesNotMatch(
      message.result.content[0].text, /cannot be reached/
    );
  }
});

test("A failed read says nothing was changed and can be tried again", async () => {
  for (const name of ["list_chats", "get_media"]) {
    const { message, events, log } = await callTool(name);
    const text = message.result.content[0].text;

    assert.equal(message.result.isError, true);
    assert.match(text, /Nothing in WhatsApp was changed/);
    assert.match(text, /can be tried again/);
    assert.match(text, /bridge could not be reached or gave no usable answer/);
    assert.doesNotMatch(text, /unknown|Do not automatically retry/);

    const failed = events.find(e => e.event === "mcp_tool_execution_failed");

    assert.equal(failed.tool, name);
    assert.equal(failed.error, "TypeError");
    assert.equal(failed.cause, "ECONNREFUSED");
    assertNothingSecret(log);
  }
});

test("A failed call that changes something keeps the careful words", async () => {
  for (const name of ["send_message", "fetch_older_messages"]) {
    const { message, events, log } = await callTool(name);

    assert.equal(
      message.result.content[0].text,
      "Tool execution failed. The operation outcome may be " +
      "unknown. Do not automatically retry."
    );

    const failed = events.find(e => e.event === "mcp_tool_execution_failed");

    assert.equal(failed.tool, name);
    assert.equal(failed.cause, "ECONNREFUSED");
    assertNothingSecret(log);
  }
});

test("whats_new from an old list says that the bridge could not be reached", async () => {
  const { message, events, log } = await callTool("whats_new");
  const text = message.result.content[0].text;

  assert.equal(message.result.isError, true);
  assert.match(text, /could not be read\. Call again\./);
  assert.match(text, /bridge could not be reached or gave no usable answer/);

  const failed = events.find(e => e.event === "mcp_tool_execution_failed");

  assert.equal(failed.tool, "whats_new");
  assert.equal(failed.cause, "ECONNREFUSED");
  assertNothingSecret(log);
});

test("A bridge that answers with an HTTP error: the log has the status, the assistant a fixed text", async () => {
  const texts = new Set<string>();

  for (const status of [401, 500, 503]) {
    const fetcher = async () =>
      new Response(SECRET_TEXT, { status });
    const { message, events, log } =
      await callTool("list_chats", { fetcher });

    texts.add(message.result.content[0].text);

    const failed = events.find(e => e.event === "mcp_tool_execution_failed");

    assert.equal(failed.error, "SdkHttpError");
    assert.equal(failed.status, status);
    assertNothingSecret(log);

    const listed = await ask("tools/list", {}, { fetcher });

    assert.equal(
      listed.events.find(e => e.event === "mcp_tools_list_failed").status,
      status
    );
  }

  assert.equal(texts.size, 1);
});

test("A JSON-RPC error of the bridge: the log has its number", async () => {
  const fetcher: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const message = await request.json() as { id?: number };

    if (message.id === undefined) {
      return new Response(null, { status: 202 });
    }

    return Response.json({
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32603, message: SECRET_TEXT }
    });
  };
  const { events, log } = await callTool("list_chats", { fetcher });
  const failed = events.find(e => e.event === "mcp_tool_execution_failed");

  assert.equal(failed.error, "ProtocolError");
  assert.equal(failed.cause, "rpc_-32603");
  assertNothingSecret(log);
});

test("A bridge whose state cannot be asked: the log says why", async () => {
  const lines: string[] = [];
  const original = console.warn;

  console.warn = (line: unknown) => { lines.push(String(line)); };

  try {
    for (const [fetcher, expected] of [
      [async () => { throw refused(); },
        { error: "TypeError", cause: "ECONNREFUSED" }],
      [async () => new Response(SECRET_TEXT, { status: 500 }),
        { error: "unexpected_answer", status: 500 }]
    ] as const) {
      lines.length = 0;

      const pairing = createPairing({
        origin: "https://x.example",
        fetcher,
        internalToken: () => TOKEN
      });

      assert.equal(await pairing.state("friend-a"), "unreachable");

      const events = lines.map(line => JSON.parse(line));

      assert.equal(events.length, 1);
      assert.equal(events[0].event, "bridge_state_unknown");
      assert.equal(events[0].instance, "friend-a");

      for (const [name, value] of Object.entries(expected)) {
        assert.equal(events[0][name], value, name);
      }

      assertNothingSecret(lines.join("\n"));
    }
  } finally {
    console.warn = original;
  }
});
