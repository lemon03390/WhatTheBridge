import { test } from "node:test";
import assert from "node:assert/strict";

import {
  collectUpstreamTools
} from "../src/upstream/client.js";

function tool(name: string) {
  return {
    name,
    inputSchema: {
      type: "object" as const,
      properties: {}
    }
  };
}

test("Pagination collects all tool pages", async () => {
  const client = {
    listTools: async (params?: { cursor?: string }) => {
      if (!params?.cursor) {
        return {
          tools: [tool("connection_status")],
          nextCursor: "page-2"
        };
      }

      assert.equal(params.cursor, "page-2");

      return {
        tools: [tool("list_chats")]
      };
    }
  };

  const result = await collectUpstreamTools(
    client, "full"
  );

  assert.deepEqual(
    result.tools.map(t => t.name),
    ["connection_status", "list_chats"]
  );
});

test("Pagination preserves permission filtering", async () => {
  const client = {
    listTools: async (params?: { cursor?: string }) =>
      params?.cursor
        ? { tools: [tool("send_message")] }
        : {
            tools: [tool("connection_status")],
            nextCursor: "next"
          }
  };

  const result = await collectUpstreamTools(
    client, "core"
  );

  assert.deepEqual(
    result.tools.map(t => t.name),
    ["connection_status"]
  );
});

test("Pagination rejects duplicate tool names", async () => {
  const client = {
    listTools: async (params?: { cursor?: string }) =>
      params?.cursor
        ? { tools: [tool("connection_status")] }
        : {
            tools: [tool("connection_status")],
            nextCursor: "next"
          }
  };

  await assert.rejects(
    collectUpstreamTools(client, "full"),
    /duplicate_upstream_tool/
  );
});

test("Pagination rejects cursor loops", async () => {
  const client = {
    listTools: async () => ({
      tools: [],
      nextCursor: "same-cursor"
    })
  };

  await assert.rejects(
    collectUpstreamTools(client, "full"),
    /pagination_cursor_loop/
  );
});

test("Pagination enforces maximum page count", async () => {
  let pages = 0;

  const client = {
    listTools: async () => ({
      tools: [],
      nextCursor: `page-${++pages}`
    })
  };

  await assert.rejects(
    collectUpstreamTools(client, "full"),
    /pagination_limit_exceeded/
  );

  assert.equal(pages, 32);
});

test("Pagination handles an empty tool list", async () => {
  const client = {
    listTools: async () => ({
      tools: []
    })
  };

  const result = await collectUpstreamTools(
    client, "full"
  );

  assert.deepEqual(result.tools, []);
});
