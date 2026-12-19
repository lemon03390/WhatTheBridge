import { test } from "node:test";
import assert from "node:assert/strict";

import {
  Client,
  StreamableHTTPClientTransport
} from "@modelcontextprotocol/client";

import {
  createWhatTheBridgeMcpHandler
} from "../src/mcp/server.js";

import type {
  UpstreamOptions
} from "../src/upstream/client.js";

const tools = [
  {
    name: "connection_status",
    description: "Connection status",
    inputSchema: {
      type: "object" as const,
      properties: {}
    }
  },
  {
    name: "send_message",
    description: "Send message",
    inputSchema: {
      type: "object" as const,
      properties: {}
    }
  }
];

const full: UpstreamOptions = {
  upstream: "http://127.0.0.1:18081/mcp",
  token: "mock-token-a",
  permission: "full"
};

const core: UpstreamOptions = {
  upstream: "http://127.0.0.1:18101/mcp",
  token: "mock-token-b",
  permission: "core"
};

function setup() {
  const calls: string[] = [];

  const handler = createWhatTheBridgeMcpHandler({
    listTools: async () => ({ tools }),

    callTool: async (options, name) => {
      calls.push(name);

      return {
        content: [{
          type: "text" as const,
          text: options.upstream
        }]
      };
    }
  });

  return { handler, calls };
}

async function connect(
  handler: ReturnType<
    typeof createWhatTheBridgeMcpHandler
  >,
  options: UpstreamOptions,
  mode: "legacy" | { pin: string }
) {
  const client = new Client(
    {
      name: "whatthebridge-test",
      version: "1.0.0"
    },
    {
      versionNegotiation: { mode }
    }
  );

  const transport =
    new StreamableHTTPClientTransport(
      new URL("http://localhost/mcp"),
      {
        fetch: async (input, init) => {
          const response = await handler.fetch(
            new Request(input, init),
            options
          );

          assert.equal(
            response.headers.has("Mcp-Session-Id"),
            false
          );

          return response;
        }
      }
    );

  await client.connect(transport);

  return client;
}

for (const era of ["legacy", "modern"] as const) {
  test(`${era}: discovery and execution`, async () => {
    const { handler, calls } = setup();

    try {
      const client = await connect(
        handler,
        full,
        era === "legacy"
          ? "legacy"
          : { pin: "2026-07-28" }
      );

      try {
        assert.equal(
          client.getProtocolEra(),
          era
        );

        const result = await client.listTools();

        assert.equal(result.tools.length, 2);

        const response = await client.callTool({
          name: "connection_status",
          arguments: {}
        });

        assert.notEqual(response.isError, true);

        assert.deepEqual(
          calls,
          ["connection_status"]
        );
      } finally {
        await client.close();
      }
    } finally {
      await handler.close();
    }
  });
}

test("Core permission filters write tools", async () => {
  const { handler } = setup();

  try {
    const client = await connect(
      handler,
      core,
      "legacy"
    );

    try {
      const result = await client.listTools();

      assert.deepEqual(
        result.tools.map(t => t.name),
        ["connection_status"]
      );
    } finally {
      await client.close();
    }
  } finally {
    await handler.close();
  }
});

test("Direct write request cannot bypass ACL", async () => {
  const { handler, calls } = setup();

  try {
    const response = await handler.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept":
            "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "send_message",
            arguments: {}
          }
        })
      }),
      core
    );

    const body = await response.text();

    assert.ok(body.includes("Tool access denied"));
    assert.equal(calls.length, 0);
  } finally {
    await handler.close();
  }
});

test("Concurrent account contexts remain isolated", async () => {
  const { handler } = setup();

  const clients: Client[] = [];

  try {
    const a = await connect(
      handler, full, { pin: "2026-07-28" }
    );

    clients.push(a);

    const b = await connect(
      handler, core, { pin: "2026-07-28" }
    );

    clients.push(b);

    const [ra, rb] = await Promise.all([
      a.callTool({
        name: "connection_status",
        arguments: {}
      }),
      b.callTool({
        name: "connection_status",
        arguments: {}
      })
    ]);

    assert.ok(
      JSON.stringify(ra).includes(full.upstream)
    );

    assert.ok(
      JSON.stringify(rb).includes(core.upstream)
    );

    assert.ok(
      !JSON.stringify(ra).includes(core.upstream)
    );

    assert.ok(
      !JSON.stringify(rb).includes(full.upstream)
    );
  } finally {
    await Promise.all(
      clients.map(client => client.close())
    );

    await handler.close();
  }
});
