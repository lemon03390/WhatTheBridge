import { test } from "node:test";
import assert from "node:assert/strict";

import { setTimeout as delay } from "node:timers/promises";

import { Hono } from "hono";

import {
  getRequestId,
  withRequestContext,
  requestLogFields
} from "../src/request-context.js";

import { httpLogging } from "../src/logging.js";

test("Request context is absent outside request", () => {
  assert.equal(getRequestId(), null);
});

test("Request context exposes assigned ID", () => {
  withRequestContext("request-a", () => {
    assert.equal(getRequestId(), "request-a");
  });
});

test("Request context survives asynchronous operations", async () => {
  await withRequestContext("request-a", async () => {
    await delay(10);

    assert.equal(getRequestId(), "request-a");

    await Promise.resolve();

    assert.equal(getRequestId(), "request-a");
  });
});

test("Request contexts remain isolated under concurrency", async () => {
  await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      withRequestContext(`request-${i}`, async () => {
        await delay((i % 5) + 1);

        assert.equal(
          getRequestId(),
          `request-${i}`
        );

        await delay(1);

        assert.equal(
          getRequestId(),
          `request-${i}`
        );
      })
    )
  );

  assert.equal(getRequestId(), null);
});

test("Nested context restores parent context", () => {
  withRequestContext("parent", () => {
    withRequestContext("child", () => {
      assert.equal(getRequestId(), "child");
    });

    assert.equal(getRequestId(), "parent");
  });

  assert.equal(getRequestId(), null);
});

test("Request context restored after synchronous error", () => {
  assert.throws(() => {
    withRequestContext("failed-request", () => {
      throw new Error("test failure");
    });
  });

  assert.equal(getRequestId(), null);
});

test("Request context restored after asynchronous error", async () => {
  await assert.rejects(
    withRequestContext("failed-request", async () => {
      await delay(1);
      throw new Error("test failure");
    })
  );

  assert.equal(getRequestId(), null);
});

test("Request log fields include current ID", () => {
  withRequestContext("request-a", () => {
    assert.deepEqual(
      requestLogFields(),
      { requestId: "request-a" }
    );
  });
});

test("Request log fields allow non-request events", () => {
  assert.deepEqual(
    requestLogFields(),
    { requestId: null }
  );
});

test("HTTP middleware context matches response request ID", async () => {
  const app = new Hono();

  app.use("*", httpLogging);

  app.get("/healthz", async c => {
    await delay(1);

    return c.json({
      requestId: getRequestId()
    });
  });

  const response = await app.request("/healthz");

  const body = await response.json();

  assert.ok(body.requestId);

  assert.equal(
    body.requestId,
    response.headers.get("X-Request-ID")
  );
});

test("HTTP requests keep independent asynchronous contexts", async () => {
  const app = new Hono();

  app.use("*", httpLogging);

  app.get("/healthz", async c => {
    const before = getRequestId();

    await delay(5);

    return c.json({
      before,
      after: getRequestId()
    });
  });

  const responses = await Promise.all(
    Array.from({ length: 20 }, () =>
      app.request("/healthz")
    )
  );

  const ids = new Set<string>();

  for (const response of responses) {
    const body = await response.json();
    const id = response.headers.get("X-Request-ID");

    assert.ok(id);
    assert.equal(body.before, id);
    assert.equal(body.after, id);

    ids.add(id);
  }

  assert.equal(ids.size, 20);
  assert.equal(getRequestId(), null);
});
