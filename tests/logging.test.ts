import { test } from "node:test";
import assert from "node:assert/strict";

import { Hono } from "hono";

import { httpLogging } from "../src/logging.js";

type LogEntry = {
  timestamp: string;
  event: string;
  requestId: string;
  method: string;
  path: string;
  status: number;
  protocolVersion: string | null;
  durationMs: number;
};

function fixture() {
  const entries: {
    level: string;
    message: string;
  }[] = [];

  const originals = {
    log: console.log,
    warn: console.warn,
    error: console.error
  };

  console.log = (...args: unknown[]) => {
    entries.push({
      level: "info",
      message: args.map(String).join(" ")
    });
  };

  console.warn = (...args: unknown[]) => {
    entries.push({
      level: "warn",
      message: args.map(String).join(" ")
    });
  };

  console.error = (...args: unknown[]) => {
    entries.push({
      level: "error",
      message: args.map(String).join(" ")
    });
  };

  const app = new Hono();

  app.use("*", httpLogging);

  let status = 200;

  app.all("/mcp", c =>
    c.json({ ok: status < 400 },
      status as 200 | 401 | 403 | 413 | 429 | 502 | 503)
  );

  app.get("/healthz", c =>
    c.json({ ok: status === 200 },
      status as 200 | 503)
  );

  app.get(
    "/.well-known/oauth-protected-resource",
    c => c.json({ resource: "test" })
  );

  app.onError((_error, c) =>
    c.json({ error: "internal_error" }, 500)
  );

  app.get("/throw", () => {
    throw new Error("SENSITIVE_INTERNAL_ERROR");
  });

  return {
    app,
    entries,

    setStatus(value: number) {
      status = value;
    },

    events(): LogEntry[] {
      return entries.map(entry =>
        JSON.parse(entry.message)
      );
    },

    restore() {
      console.log = originals.log;
      console.warn = originals.warn;
      console.error = originals.error;
    }
  };
}

test("Logging records successful MCP request", async () => {
  const f = fixture();

  try {
    const response = await f.app.request("/mcp", {
      method: "POST",
      headers: {
        "MCP-Protocol-Version": "2026-07-28"
      }
    });

    assert.equal(response.status, 200);
    assert.equal(f.entries.length, 1);

    const event = f.events()[0]!;

    assert.equal(event.event, "http_request");
    assert.equal(event.path, "/mcp");
    assert.equal(event.method, "POST");
    assert.equal(event.status, 200);
    assert.equal(event.protocolVersion, "2026-07-28");
    assert.equal(f.entries[0]!.level, "info");
  } finally {
    f.restore();
  }
});

test("Request ID matches response header", async () => {
  const f = fixture();

  try {
    const response = await f.app.request("/mcp");
    const event = f.events()[0]!;

    assert.equal(
      response.headers.get("X-Request-ID"),
      event.requestId
    );

    assert.match(
      event.requestId,
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    );
  } finally {
    f.restore();
  }
});

test("Concurrent requests receive unique IDs", async () => {
  const f = fixture();

  try {
    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        f.app.request("/mcp")
      )
    );

    const ids = responses.map(response =>
      response.headers.get("X-Request-ID")
    );

    assert.equal(f.entries.length, 10);
    assert.ok(ids.every(id => id !== null));
    assert.equal(new Set(ids).size, 10);

    assert.deepEqual(
      new Set(ids),
      new Set(f.events().map(e => e.requestId))
    );
  } finally {
    f.restore();
  }
});

for (const status of [401, 403, 413, 429]) {
  test(`Logging records HTTP ${status}`, async () => {
    const f = fixture();

    try {
      f.setStatus(status);

      const response = await f.app.request("/mcp");

      assert.equal(response.status, status);
      assert.equal(f.entries.length, 1);
      assert.equal(f.events()[0]!.status, status);
      assert.equal(f.entries[0]!.level, "warn");
    } finally {
      f.restore();
    }
  });
}

for (const status of [502, 503]) {
  test(`Logging records server error ${status}`, async () => {
    const f = fixture();

    try {
      f.setStatus(status);

      const response = await f.app.request("/mcp");

      assert.equal(response.status, status);
      assert.equal(f.events()[0]!.status, status);
      assert.equal(f.entries[0]!.level, "error");
    } finally {
      f.restore();
    }
  });
}

test("Logging suppresses successful health probes", async () => {
  const f = fixture();

  try {
    const response = await f.app.request("/healthz");

    assert.equal(response.status, 200);
    assert.equal(f.entries.length, 0);
    assert.ok(response.headers.get("X-Request-ID"));
  } finally {
    f.restore();
  }
});

test("Logging records failed health probes", async () => {
  const f = fixture();

  try {
    f.setStatus(503);

    const response = await f.app.request("/healthz");

    assert.equal(response.status, 503);
    assert.equal(f.entries.length, 1);
    assert.equal(f.events()[0]!.path, "/healthz");
    assert.equal(f.events()[0]!.status, 503);
  } finally {
    f.restore();
  }
});

test("Logging excludes authorization and request body", async () => {
  const f = fixture();

  try {
    await f.app.request("/mcp", {
      method: "POST",
      headers: {
        Authorization: "Bearer SENSITIVE_TOKEN",
        "Content-Type": "application/json",
        Cookie: "session=SENSITIVE_COOKIE"
      },
      body: JSON.stringify({
        message: "SENSITIVE_MESSAGE",
        phone: "SENSITIVE_PHONE"
      })
    });

    assert.equal(f.entries.length, 1);

    for (const entry of f.entries) {
      assert.doesNotMatch(entry.message, /SENSITIVE_/);
    }
  } finally {
    f.restore();
  }
});

test("Logging excludes query string", async () => {
  const f = fixture();

  try {
    await f.app.request(
      "/mcp?token=SENSITIVE_QUERY"
    );

    assert.equal(f.entries.length, 1);
    assert.equal(f.events()[0]!.path, "/mcp");

    assert.doesNotMatch(
      f.entries[0]!.message,
      /SENSITIVE_QUERY/
    );
  } finally {
    f.restore();
  }
});

test("Logging sanitizes unknown paths", async () => {
  const f = fixture();

  try {
    const response = await f.app.request(
      "/SENSITIVE_PATH"
    );

    assert.equal(response.status, 404);
    assert.equal(f.events()[0]!.path, "other");

    assert.doesNotMatch(
      f.entries[0]!.message,
      /SENSITIVE_PATH/
    );
  } finally {
    f.restore();
  }
});

test("Logging sanitizes unknown protocol version", async () => {
  const f = fixture();

  try {
    await f.app.request("/mcp", {
      headers: {
        "MCP-Protocol-Version": "SENSITIVE_PROTOCOL"
      }
    });

    assert.equal(
      f.events()[0]!.protocolVersion,
      "other"
    );

    assert.doesNotMatch(
      f.entries[0]!.message,
      /SENSITIVE_PROTOCOL/
    );
  } finally {
    f.restore();
  }
});

test("Logging records absent protocol as null", async () => {
  const f = fixture();

  try {
    await f.app.request("/mcp");

    assert.equal(
      f.events()[0]!.protocolVersion,
      null
    );
  } finally {
    f.restore();
  }
});

test("Logging records valid timestamp and duration", async () => {
  const f = fixture();

  try {
    await f.app.request("/mcp");

    const event = f.events()[0]!;

    assert.ok(
      Number.isFinite(Date.parse(event.timestamp))
    );

    assert.ok(
      Number.isFinite(event.durationMs)
    );

    assert.ok(event.durationMs >= 0);
  } finally {
    f.restore();
  }
});

test("Logging records discovery endpoint", async () => {
  const f = fixture();

  try {
    await f.app.request(
      "/.well-known/oauth-protected-resource"
    );

    assert.equal(
      f.events()[0]!.path,
      "/.well-known/oauth-protected-resource"
    );
  } finally {
    f.restore();
  }
});

test("Logging records handled exception without leaking details", async () => {
  const f = fixture();

  try {
    const response = await f.app.request("/throw");

    assert.equal(response.status, 500);
    assert.equal(f.entries.length, 1);
    assert.equal(f.events()[0]!.status, 500);
    assert.equal(f.entries[0]!.level, "error");

    assert.doesNotMatch(
      f.entries[0]!.message,
      /SENSITIVE_INTERNAL_ERROR/
    );
  } finally {
    f.restore();
  }
});
