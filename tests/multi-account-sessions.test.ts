// Accounts kept apart: session and failure isolation.
//
// Upstream sessions belong to one operation of one account. A
// session identifier is never accepted from a client and never
// reused on another instance. One failed bridge and one busy
// account do not stop the other accounts.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  INSTANCE_NAMES,
  type InstanceName
} from "../src/instances.js";

import {
  SUBJECTS,
  sign,
  withFixture
} from "./support/multi-account.js";

const LIST = {
  jsonrpc: "2.0",
  id: 1,
  method: "tools/list"
};

test("The Gateway gives no session identifier to a client", async () => {
  await withFixture(async fixture => {
    const client = await fixture.connect(
      await sign(SUBJECTS["friend-a"])
    );

    await fixture.call(client, "list_messages");
    await client.close();
    await fixture.close();

    const issued = INSTANCE_NAMES.flatMap(
      name => fixture.network.bridges[name].issuedSessions
    );

    assert.ok(issued.length > 0);

    const visible = fixture.transcript.join("\n");

    assert.equal(/mcp-session-id/i.test(visible), false);

    for (const session of issued) {
      assert.equal(visible.includes(session), false);
    }
  });
});

test("An upstream session identifier cannot be reused on another instance", async () => {
  await withFixture(async fixture => {
    const owner = await fixture.connect(
      await sign(SUBJECTS.personal)
    );

    // Keep the owner's upstream session open at the bridge.
    let open!: () => void;

    fixture.network.bridges.personal.gate =
      new Promise<void>(resolve => {
        open = resolve;
      });

    const held = fixture.call(owner, "list_messages");

    // Wait until the owner's bridge has an active session.
    for (let i = 0; i < 200; i++) {
      if (fixture.network.bridges.personal.sessions.size > 0) {
        break;
      }

      await new Promise(resolve => setTimeout(resolve, 5));
    }

    const stolen =
      [...fixture.network.bridges.personal.sessions][0];

    assert.ok(stolen, "no active upstream session");

    const personalBefore =
      fixture.network.bridges.personal.requests.length;

    // friend-a presents the owner's live upstream session ID.
    const friend = await fixture.connect(
      await sign(SUBJECTS["friend-a"]),
      {
        mutate(request) {
          const headers = new Headers(request.headers);

          headers.set("Mcp-Session-Id", stolen);

          return new Request(request, { headers });
        }
      }
    );

    const result = await fixture.call(friend, "list_messages");

    assert.equal(result.payload?.owner, "friend-a");

    // The owner's bridge saw nothing new.
    assert.equal(
      fixture.network.bridges.personal.requests.length,
      personalBefore
    );

    // friend-a's bridge never saw the stolen identifier.
    for (const seen of
      fixture.network.bridges["friend-a"].requests) {
      assert.notEqual(seen.sessionId, stolen);
    }

    assert.deepEqual(
      fixture.network.bridges["friend-a"].rejectedSessions,
      []
    );

    // A DELETE with the stolen identifier ends nothing upstream.
    const response = await fixture.request("/mcp", {
      method: "DELETE",
      headers: {
        Authorization:
          `Bearer ${await sign(SUBJECTS["friend-a"])}`,
        "Mcp-Session-Id": stolen
      }
    });

    await response.text();

    assert.ok(
      fixture.network.bridges.personal.sessions.has(stolen),
      "the owner's session was terminated by another account"
    );

    open();

    const ownerResult = await held;

    assert.equal(ownerResult.payload?.owner, "personal");
  });
});

test("Each upstream session is terminated on its own bridge", async () => {
  await withFixture(async fixture => {
    for (const instance of INSTANCE_NAMES) {
      const client = await fixture.connect(
        await sign(SUBJECTS[instance])
      );

      await client.listTools();
      await fixture.call(client, "list_messages");
      await fixture.call(client, "search_contacts");
    }

    for (const instance of INSTANCE_NAMES) {
      const bridge = fixture.network.bridges[instance];

      // Three operations, three sessions, all terminated here.
      assert.equal(bridge.issuedSessions.length, 3);

      assert.deepEqual(
        [...bridge.terminatedSessions].sort(),
        [...bridge.issuedSessions].sort()
      );

      assert.equal(bridge.sessions.size, 0);
      assert.deepEqual(bridge.rejectedSessions, []);
    }

    // No session identifier appears on two bridges.
    const all = INSTANCE_NAMES.flatMap(
      name => fixture.network.bridges[name].issuedSessions
    );

    assert.equal(new Set(all).size, all.length);

    for (const instance of INSTANCE_NAMES) {
      const own = new Set(
        fixture.network.bridges[instance].issuedSessions
      );

      for (const seen of
        fixture.network.bridges[instance].requests) {
        if (seen.sessionId) {
          assert.ok(own.has(seen.sessionId));
        }
      }
    }
  });
});

test("One unavailable bridge does not stop the other accounts", async () => {
  await withFixture(async fixture => {
    fixture.network.bridges["friend-a"].mode = "down";

    const failing = await fixture.connect(
      await sign(SUBJECTS["friend-a"])
    );

    const failed = await fixture.call(failing, "list_messages");

    assert.equal(failed.isError, true);

    for (const instance of INSTANCE_NAMES) {
      if (instance === "friend-a") continue;

      const client = await fixture.connect(
        await sign(SUBJECTS[instance])
      );

      const result = await fixture.call(
        client,
        "list_messages"
      );

      assert.equal(result.isError, false, instance);
      assert.equal(result.payload?.owner, instance);
    }

    const health = await fixture.request("/healthz");
    const body = await health.json() as {
      status: string;
      scope: string;
      mcp_ready: boolean;
      keycloak: string;
      registry: string;
      degradedInstances: InstanceName[];
      usableInstances: InstanceName[];
    };

    // 503 as in 0.3.3, but the body says that only one instance
    // is affected and that MCP still works.
    assert.equal(health.status, 503);
    assert.equal(body.status, "degraded");
    assert.equal(body.scope, "instance");
    assert.equal(body.keycloak, "ok");
    assert.equal(body.registry, "ok");
    assert.equal(body.mcp_ready, true);
    assert.deepEqual(body.degradedInstances, ["friend-a"]);

    assert.deepEqual(
      [...body.usableInstances].sort(),
      INSTANCE_NAMES.filter(name => name !== "friend-a").sort()
    );
  });
});

test("A bridge that rejects its token affects only its account", async () => {
  await withFixture(async fixture => {
    fixture.network.bridges["friend-b"].mode = "unauthorized";

    const failing = await fixture.connect(
      await sign(SUBJECTS["friend-b"])
    );

    const failed = await fixture.call(failing, "list_messages");

    assert.equal(failed.isError, true);

    const owner = await fixture.connect(
      await sign(SUBJECTS.personal)
    );

    const result = await fixture.call(owner, "list_messages");

    assert.equal(result.payload?.owner, "personal");
  });
});

test("A missing credential affects only its account", async () => {
  await withFixture(async fixture => {
    fixture.missingCredential("friend-c");

    const response = await fixture.post(
      await sign(SUBJECTS["friend-c"]),
      LIST
    );

    assert.equal(response.status, 503);

    assert.deepEqual(
      JSON.parse(response.text),
      { error: "instance_unavailable" }
    );

    assert.equal(
      fixture.network.bridges["friend-c"].requests.length,
      0
    );

    const owner = await fixture.connect(
      await sign(SUBJECTS.personal)
    );

    const result = await fixture.call(owner, "list_messages");

    assert.equal(result.payload?.owner, "personal");

    const event = fixture.logs
      .map(line => JSON.parse(line))
      .find(entry => entry.event === "instance_unavailable");

    assert.equal(event?.instance, "friend-c");
    assert.equal(event?.reason, "credential_unavailable");
  });
});

test("The request limit is counted for each account", async () => {
  await withFixture(async fixture => {
    const noisy = await sign(SUBJECTS["friend-a"]);

    let refused = 0;

    for (let i = 0; i < 130; i++) {
      const response = await fixture.post(noisy, LIST);

      if (response.status === 429) refused++;
    }

    assert.equal(refused, 10);

    // The other accounts are not limited by friend-a's traffic.
    for (const instance of INSTANCE_NAMES) {
      if (instance === "friend-a") continue;

      const response = await fixture.post(
        await sign(SUBJECTS[instance]),
        LIST
      );

      assert.equal(response.status, 200, instance);
    }
  });
});

test("The active-request limit is counted for each account", async () => {
  await withFixture(async fixture => {
    let open!: () => void;

    fixture.network.bridges["friend-a"].gate =
      new Promise<void>(resolve => {
        open = resolve;
      });

    const client = await fixture.connect(
      await sign(SUBJECTS["friend-a"])
    );

    // Four calls stay open at friend-a's bridge.
    const held = [1, 2, 3, 4].map(() =>
      fixture.call(client, "list_messages")
    );

    for (let i = 0; i < 400; i++) {
      if (
        fixture.network.bridges["friend-a"]
          .toolCalls().length === 4
      ) {
        break;
      }

      await new Promise(resolve => setTimeout(resolve, 5));
    }

    const fifth = await fixture.post(
      await sign(SUBJECTS["friend-a"]),
      LIST
    );

    assert.equal(fifth.status, 429);

    assert.deepEqual(
      JSON.parse(fifth.text),
      { error: "too_many_active_requests" }
    );

    // Another account works while friend-a is at its limit.
    const owner = await fixture.connect(
      await sign(SUBJECTS.personal)
    );

    const result = await fixture.call(owner, "list_messages");

    assert.equal(result.payload?.owner, "personal");

    open();

    for (const outcome of await Promise.all(held)) {
      assert.equal(outcome.payload?.owner, "friend-a");
    }

    // The limit is released: friend-a works again.
    const again = await fixture.post(
      await sign(SUBJECTS["friend-a"]),
      LIST
    );

    assert.equal(again.status, 200);
  });
});

test("Each request log line names the caller's instance", async () => {
  await withFixture(async fixture => {
    for (const instance of ["personal", "friend-b"] as const) {
      const client = await fixture.connect(
        await sign(SUBJECTS[instance])
      );

      await fixture.call(client, "list_messages");
      await client.close();
    }

    await fixture.close();

    const events = fixture.logs
      .map(line => JSON.parse(line))
      .filter(entry =>
        entry.event === "http_request" &&
        entry.path === "/mcp"
      );

    const named = new Set(
      events.map(entry => entry.instance)
    );

    assert.deepEqual(
      [...named].sort(),
      ["friend-b", "personal"]
    );

    // Upstream events of a request carry the same instance.
    const lifecycle = fixture.logs
      .map(line => JSON.parse(line))
      .filter(entry => entry.event === "upstream_lifecycle");

    assert.ok(lifecycle.length > 0);

    for (const entry of lifecycle) {
      assert.ok(
        ["friend-b", "personal"].includes(entry.instance)
      );

      const request = events.find(
        event => event.requestId === entry.requestId
      );

      assert.equal(request?.instance, entry.instance);
    }
  });
});
