import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createBoundedFetch,
  callUpstreamTool
} from "../src/upstream/client.js";

const URL = "http://127.0.0.1:18081/mcp";

test("Upstream rejects unauthorized tools", async () => {
  let calls = 0;

  const mockFetch: typeof fetch = async () => {
    calls++;
    return new Response("{}");
  };

  await assert.rejects(
    callUpstreamTool({
      upstream: URL,
      token: "mock-token",
      permission: "core",
      fetcher: mockFetch
    }, "send_message", {}),
    /tool_access_denied/
  );

  assert.equal(calls, 0);
});

test("Upstream rejects unknown tools", async () => {
  await assert.rejects(
    callUpstreamTool({
      upstream: URL,
      token: "mock-token",
      permission: "full"
    }, "unknown_admin_tool", {}),
    /tool_access_denied/
  );
});

test("Upstream rejects unexpected destinations", async () => {
  let calls = 0;

  const bounded = createBoundedFetch(
    URL,
    async () => {
      calls++;
      return new Response("{}");
    }
  );

  await assert.rejects(
    bounded("http://127.0.0.1:9999/mcp"),
    /unexpected_upstream_url/
  );

  assert.equal(calls, 0);
});

test("Upstream rejects duplicate tool dispatch", async () => {
  let calls = 0;

  const bounded = createBoundedFetch(
    URL,
    async () => {
      calls++;
      return new Response("{}");
    }
  );

  const init = {
    method: "POST",
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "send_message"
      }
    })
  };

  await bounded(URL, init);

  await assert.rejects(
    bounded(URL, init),
    /duplicate_tool_dispatch/
  );

  assert.equal(calls, 1);
});

test("Upstream enforces declared response size", async () => {
  const bounded = createBoundedFetch(
    URL,
    async () => new Response("test", {
      headers: {
        "Content-Length": "33554433"
      }
    })
  );

  await assert.rejects(
    bounded(URL),
    /response_too_large/
  );
});

test("Upstream enforces streamed response size", async () => {
  const bounded = createBoundedFetch(
    URL,
    async () => new Response(
      new Uint8Array(33 * 1024 * 1024)
    )
  );

  const response = await bounded(URL);

  await assert.rejects(
    response.arrayBuffer(),
    /response_too_large/
  );
});

test("Upstream disables redirects", async () => {
  const bounded = createBoundedFetch(
    URL,
    async (_input, init) => {
      assert.equal(init?.redirect, "error");
      return new Response("{}");
    }
  );

  await bounded(URL);
});

test("Upstream does not redispatch tool after network failure", async () => {
  let dispatches = 0;

  const bounded = createBoundedFetch(
    URL,
    async () => {
      dispatches++;

      throw new TypeError(
        "Simulated network failure after dispatch"
      );
    }
  );

  const request = {
    method: "POST",
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "send_message",
        arguments: {}
      }
    })
  };

  await assert.rejects(
    bounded(URL, request),
    /Simulated network failure/
  );

  await assert.rejects(
    bounded(URL, request),
    /duplicate_tool_dispatch/
  );

  assert.equal(dispatches, 1);
});

test("Independent upstream operations have independent dispatch guards", async () => {
  let dispatches = 0;

  const mockFetch: typeof fetch = async () => {
    dispatches++;
    return new Response("{}");
  };

  const first = createBoundedFetch(URL, mockFetch);
  const second = createBoundedFetch(URL, mockFetch);

  const request = {
    method: "POST",
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "send_message"
      }
    })
  };

  await first(URL, request);
  await second(URL, request);

  assert.equal(dispatches, 2);
});

test("Cleanup retries transient HTTP failure", async () => {
  let attempts = 0;

  const bounded = createBoundedFetch(
    URL,
    async () => new Response(null, {
      status: ++attempts === 1 ? 503 : 204
    })
  );

  const response = await bounded(URL, {
    method: "DELETE"
  });

  assert.equal(response.status, 204);
  assert.equal(attempts, 2);
});

test("Cleanup retries network failure", async () => {
  let attempts = 0;

  const bounded = createBoundedFetch(
    URL,
    async () => {
      attempts++;

      if (attempts === 1) {
        throw new TypeError("Network failure");
      }

      return new Response(null, {
        status: 204
      });
    }
  );

  const response = await bounded(URL, {
    method: "DELETE"
  });

  assert.equal(response.status, 204);
  assert.equal(attempts, 2);
});

test("Cleanup enforces maximum retry count", async () => {
  let attempts = 0;

  const bounded = createBoundedFetch(
    URL,
    async () => {
      attempts++;

      return new Response(null, {
        status: 503
      });
    }
  );

  const response = await bounded(URL, {
    method: "DELETE"
  });

  assert.equal(response.status, 503);
  assert.equal(attempts, 3);
});

test("Cleanup treats missing session as absent", async () => {
  let attempts = 0;

  const bounded = createBoundedFetch(
    URL,
    async () => {
      attempts++;

      return new Response(null, {
        status: 404
      });
    }
  );

  const response = await bounded(URL, {
    method: "DELETE"
  });

  assert.equal(response.status, 204);
  assert.equal(attempts, 1);
});

test("Cleanup reports unsupported termination", async () => {
  let attempts = 0;

  const bounded = createBoundedFetch(
    URL,
    async () => {
      attempts++;

      return new Response(null, {
        status: 405
      });
    }
  );

  await assert.rejects(
    bounded(URL, { method: "DELETE" }),
    /session_termination_unsupported/
  );

  assert.equal(attempts, 1);
});

test("Cleanup does not retry authentication failure", async () => {
  let attempts = 0;

  const bounded = createBoundedFetch(
    URL,
    async () => {
      attempts++;

      return new Response(null, {
        status: 401
      });
    }
  );

  const response = await bounded(URL, {
    method: "DELETE"
  });

  assert.equal(response.status, 401);
  assert.equal(attempts, 1);
});

test("Cleanup respects cancelled requests", async () => {
  let attempts = 0;

  const controller = new AbortController();

  controller.abort();

  const bounded = createBoundedFetch(
    URL,
    async () => {
      attempts++;

      return new Response(null, {
        status: 204
      });
    }
  );

  await assert.rejects(
    bounded(URL, {
      method: "DELETE",
      signal: controller.signal
    })
  );

  assert.equal(attempts, 0);
});
