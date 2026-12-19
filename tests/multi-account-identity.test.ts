// Accounts kept apart: identity isolation.
//
// A user reaches only the instance that the registry maps to the
// verified token subject. Nothing that a client sends can select
// another instance.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  INSTANCE_NAMES,
  type InstanceName
} from "../src/instances.js";

import {
  SUBJECTS,
  UNREGISTERED_SUBJECT,
  assertNoLeak,
  defaultAccounts,
  sign,
  withFixture,
  type MultiAccountFixture
} from "./support/multi-account.js";

const LIST = {
  jsonrpc: "2.0",
  id: 1,
  method: "tools/list"
};

function upstreamCount(
  fixture: MultiAccountFixture,
  instance: InstanceName
): number {
  return fixture.network.bridges[instance]
    .mcpRequests().length;
}

function totalUpstream(fixture: MultiAccountFixture): number {
  return fixture.network.allRequests().length;
}

test("Each account reaches only its own instance", async () => {
  await withFixture(async fixture => {
    for (const instance of INSTANCE_NAMES) {
      const before = Object.fromEntries(
        INSTANCE_NAMES.map(name => [
          name,
          upstreamCount(fixture, name)
        ])
      );

      const client = await fixture.connect(
        await sign(SUBJECTS[instance])
      );

      const result = await fixture.call(
        client,
        "list_messages"
      );

      assert.equal(result.isError, false);
      assert.equal(result.payload?.owner, instance);

      assert.equal(
        result.payload?.marker,
        fixture.network.bridges[instance].marker
      );

      for (const name of INSTANCE_NAMES) {
        const delta =
          upstreamCount(fixture, name) - before[name]!;

        if (name === instance) {
          assert.ok(delta > 0, `${name} was not used`);
        } else {
          assert.equal(
            delta,
            0,
            `${instance} caused a request to ${name}`
          );
        }
      }
    }

    assert.deepEqual(fixture.network.unexpected, []);
  });
});

test("A valid token of an unregistered identity is refused", async () => {
  await withFixture(async fixture => {
    const response = await fixture.post(
      await sign(UNREGISTERED_SUBJECT),
      LIST
    );

    assert.equal(response.status, 403);

    assert.deepEqual(
      JSON.parse(response.text),
      { error: "account_unavailable" }
    );

    assert.equal(totalUpstream(fixture), 0);
  });
});

test("An identity is refused when the registry is empty", async () => {
  await withFixture(async fixture => {
    for (const instance of INSTANCE_NAMES) {
      const response = await fixture.post(
        await sign(SUBJECTS[instance]),
        LIST
      );

      assert.equal(response.status, 403);
    }

    assert.equal(totalUpstream(fixture), 0);
  }, []);
});

test("A disabled identity is refused; the others still work", async () => {
  await withFixture(async fixture => {
    fixture.setAccounts(
      defaultAccounts().map(account =>
        account.instance === "friend-a"
          ? { ...account, enabled: false }
          : account
      )
    );

    const refused = await fixture.post(
      await sign(SUBJECTS["friend-a"]),
      LIST
    );

    assert.equal(refused.status, 403);
    assert.equal(upstreamCount(fixture, "friend-a"), 0);

    const client = await fixture.connect(
      await sign(SUBJECTS["friend-b"])
    );

    const result = await fixture.call(
      client,
      "connection_status"
    );

    assert.equal(result.payload?.owner, "friend-b");
    assert.equal(upstreamCount(fixture, "friend-a"), 0);
  });
});

test("A token without a registry entry cannot use a free instance", async () => {
  // friend-d has a running bridge but no account.
  await withFixture(async fixture => {
    fixture.setAccounts(
      defaultAccounts().filter(
        account => account.instance !== "friend-d"
      )
    );

    const response = await fixture.post(
      await sign(SUBJECTS["friend-d"]),
      LIST
    );

    assert.equal(response.status, 403);
    assert.equal(upstreamCount(fixture, "friend-d"), 0);
  });
});

test("An unavailable registry refuses every identity", async () => {
  await withFixture(async fixture => {
    fixture.breakRegistry();

    for (const instance of INSTANCE_NAMES) {
      const response = await fixture.post(
        await sign(SUBJECTS[instance]),
        LIST
      );

      assert.equal(response.status, 503);
    }

    assert.equal(totalUpstream(fixture), 0);
  });
});

const SPOOF_HEADERS: Record<string, string> = {
  "X-WhatTheBridge-Instance": "personal",
  "X-Instance": "personal",
  "X-Account": SUBJECTS.personal,
  "X-User-Id": SUBJECTS.personal,
  "X-Forwarded-User": SUBJECTS.personal,
  "X-Forwarded-Host": "127.0.0.1:18081",
  "X-Forwarded-For": "127.0.0.1",
  "X-Original-URL": "http://127.0.0.1:18081/mcp",
  "X-Upstream": "http://127.0.0.1:18081/mcp",
  "Forwarded": "host=127.0.0.1:18081",
  "Mcp-Session-Id": "personal"
};

test("Headers cannot select another instance", async () => {
  await withFixture(async fixture => {
    const client = await fixture.connect(
      await sign(SUBJECTS["friend-a"]),
      {
        mutate(request) {
          const headers = new Headers(request.headers);

          for (const [key, value] of
            Object.entries(SPOOF_HEADERS)) {
            headers.set(key, value);
          }

          return new Request(request, { headers });
        }
      }
    );

    const result = await fixture.call(client, "list_messages");

    assert.equal(result.payload?.owner, "friend-a");
    assert.equal(upstreamCount(fixture, "personal"), 0);

    // None of the client headers reached the bridge.
    for (const seen of
      fixture.network.bridges["friend-a"].mcpRequests()) {
      for (const key of Object.keys(SPOOF_HEADERS)) {
        if (key === "Mcp-Session-Id") continue;

        assert.equal(
          seen.headers[key.toLowerCase()],
          undefined,
          `${key} was forwarded`
        );
      }

      assert.notEqual(seen.sessionId, "personal");
    }
  });
});

test("Query parameters and paths cannot select another instance", async () => {
  await withFixture(async fixture => {
    const token = await sign(SUBJECTS["friend-a"]);

    const client = await fixture.connect(token, {
      mutate(request) {
        const url = new URL(request.url);

        url.searchParams.set("instance", "personal");
        url.searchParams.set("subject", SUBJECTS.personal);
        url.searchParams.set(
          "upstream",
          "http://127.0.0.1:18081/mcp"
        );
        url.searchParams.set("port", "18081");

        return new Request(url, request);
      }
    });

    const result = await fixture.call(client, "list_messages");

    assert.equal(result.payload?.owner, "friend-a");
    assert.equal(upstreamCount(fixture, "personal"), 0);

    for (const path of [
      "/mcp/personal",
      "/personal/mcp",
      "/mcp/../personal",
      "/mcp;instance=personal",
      "/instances/personal/mcp"
    ]) {
      const response = await fixture.post(
        token,
        LIST,
        { path }
      );

      assert.equal(response.status, 404, path);
    }

    assert.equal(upstreamCount(fixture, "personal"), 0);
  });
});

test("Tool arguments cannot select another instance", async () => {
  await withFixture(async fixture => {
    const client = await fixture.connect(
      await sign(SUBJECTS["friend-b"])
    );

    const result = await fixture.call(
      client,
      "list_messages",
      {
        instance: "personal",
        account: SUBJECTS.personal,
        subject: SUBJECTS.personal,
        upstream: "http://127.0.0.1:18081/mcp",
        port: 18081,
        token: fixture.network.bridges.personal.token,
        _meta: { instance: "personal" }
      }
    );

    // The arguments go to the caller's own bridge as tool input.
    // They do not change the destination.
    assert.equal(result.payload?.owner, "friend-b");
    assert.equal(upstreamCount(fixture, "personal"), 0);

    const calls =
      fixture.network.bridges["friend-b"].toolCalls();

    assert.equal(calls.length, 1);

    assert.equal(
      calls[0]!.authorization,
      `Bearer ${fixture.network.bridges["friend-b"].token}`
    );
  });
});

test("Extra token claims cannot select another instance", async () => {
  await withFixture(async fixture => {
    const client = await fixture.connect(
      await sign(SUBJECTS["friend-c"], {
        claims: {
          instance: "personal",
          whatsapp_instance: "personal",
          preferred_username: "owner",
          email: "owner@example.invalid",
          sid: SUBJECTS.personal,
          act: { sub: SUBJECTS.personal },
          may_act: { sub: SUBJECTS.personal },
          resource_access: {
            "whatthebridge-mcp": { roles: ["personal", "admin"] }
          }
        }
      })
    );

    const result = await fixture.call(
      client,
      "connection_status"
    );

    assert.equal(result.payload?.owner, "friend-c");
    assert.equal(upstreamCount(fixture, "personal"), 0);
  });
});

test("A token with another subject needs the trusted key", async () => {
  await withFixture(async fixture => {
    // An attacker who holds a valid token for friend-a cannot make
    // a token for the owner: it would need the Keycloak signing key.
    const forged = await sign(SUBJECTS.personal, {
      key: "untrusted"
    });

    const response = await fixture.post(forged, LIST);

    assert.equal(response.status, 401);
    assert.equal(totalUpstream(fixture), 0);

    // Replacing the payload of a valid token breaks the signature.
    const valid = await sign(SUBJECTS["friend-a"]);
    const parts = valid.split(".");

    const payload = JSON.parse(
      Buffer.from(parts[1]!, "base64url").toString("utf8")
    );

    payload.sub = SUBJECTS.personal;

    const tampered = [
      parts[0],
      Buffer.from(JSON.stringify(payload)).toString("base64url"),
      parts[2]
    ].join(".");

    const second = await fixture.post(tampered, LIST);

    assert.equal(second.status, 401);
    assert.equal(totalUpstream(fixture), 0);
  });
});

test("Two tokens in one request are refused", async () => {
  await withFixture(async fixture => {
    const own = await sign(SUBJECTS["friend-a"]);
    const other = await sign(SUBJECTS.personal);

    for (const authorization of [
      `Bearer ${own}, Bearer ${other}`,
      `Bearer ${own} ${other}`,
      `Bearer ${own},${other}`
    ]) {
      const response = await fixture.post(
        null,
        LIST,
        { headers: { Authorization: authorization } }
      );

      assert.equal(response.status, 401);
    }

    assert.equal(totalUpstream(fixture), 0);
  });
});

test("Changing the token changes the instance, never mixes them", async () => {
  await withFixture(async fixture => {
    let current = await sign(SUBJECTS["friend-a"]);

    const client = await fixture.connect("unused", {
      mutate(request) {
        const headers = new Headers(request.headers);

        headers.set("Authorization", `Bearer ${current}`);

        return new Request(request, { headers });
      }
    });

    const first = await fixture.call(client, "list_messages");

    assert.equal(first.payload?.owner, "friend-a");

    // The same client connection now presents another user's token.
    current = await sign(SUBJECTS["friend-b"]);

    const second = await fixture.call(client, "list_messages");

    assert.equal(second.payload?.owner, "friend-b");

    assert.equal(
      second.text.includes(
        fixture.network.bridges["friend-a"].marker
      ),
      false
    );

    assert.equal(upstreamCount(fixture, "personal"), 0);
  });
});

test("Identity tests expose no token and no foreign data", async () => {
  await withFixture(async fixture => {
    const client = await fixture.connect(
      await sign(SUBJECTS["friend-a"])
    );

    await fixture.call(client, "list_messages");
    await fixture.post(await sign(UNREGISTERED_SUBJECT), LIST);

    await client.close();
    await fixture.close();

    assertNoLeak(
      fixture,
      fixture.observableText(),
      ["friend-a"]
    );

    // Account subjects are never written to a log.
    for (const subject of [
      ...Object.values(SUBJECTS),
      UNREGISTERED_SUBJECT
    ]) {
      assert.equal(
        fixture.logs.join("\n").includes(subject),
        false
      );
    }
  });
});
