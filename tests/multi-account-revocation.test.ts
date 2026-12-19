// Accounts kept apart: revocation at the Gateway.
//
// This file covers the Gateway half of the lifecycle: registry
// disable, token cutoff, residual access-token lifetime,
// reauthorization and reactivation, with real JWT verification.
//
// The Keycloak half (session revocation, refresh-token rejection)
// needs a real Keycloak. It is not covered by these tests.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  SUBJECTS,
  defaultAccounts,
  sign,
  withFixture,
  type MultiAccountFixture,
  type TestAccount
} from "./support/multi-account.js";

const LIST = {
  jsonrpc: "2.0",
  id: 1,
  method: "tools/list"
};

function patch(
  instance: string,
  change: Partial<TestAccount>
): TestAccount[] {
  return defaultAccounts().map(account =>
    account.instance === instance
      ? { ...account, ...change }
      : account
  );
}

async function status(
  fixture: MultiAccountFixture,
  token: string
): Promise<number> {
  return (await fixture.post(token, LIST)).status;
}

test("Registry disable refuses a still-valid token at once", async () => {
  await withFixture(async fixture => {
    const token = await sign(SUBJECTS["friend-a"]);

    assert.equal(await status(fixture, token), 200);

    fixture.setAccounts(patch("friend-a", { enabled: false }));

    // Keycloak would still accept this token: it is signed, not
    // expired and not changed. The Gateway refuses it.
    assert.equal(await status(fixture, token), 403);

    const before =
      fixture.network.bridges["friend-a"].requests.length;

    const client = fixture.connect(token);

    await assert.rejects(client);

    assert.equal(
      fixture.network.bridges["friend-a"].requests.length,
      before
    );
  });
});

test("Disabling one account does not change the others", async () => {
  await withFixture(async fixture => {
    fixture.setAccounts(patch("friend-a", {
      enabled: false,
      revokedBefore: Math.floor(Date.now() / 1000)
    }));

    for (const instance of [
      "personal",
      "friend-b",
      "friend-c",
      "friend-d"
    ] as const) {
      assert.equal(
        await status(fixture, await sign(SUBJECTS[instance])),
        200,
        instance
      );
    }
  });
});

test("The cutoff refuses tokens issued at or before it", async () => {
  await withFixture(async fixture => {
    const now = Math.floor(Date.now() / 1000);

    const older = await sign(SUBJECTS["friend-a"], {
      issuedAt: now - 60
    });

    const sameSecond = await sign(SUBJECTS["friend-a"], {
      issuedAt: now - 30
    });

    const newer = await sign(SUBJECTS["friend-a"], {
      issuedAt: now - 10
    });

    fixture.setAccounts(patch("friend-a", {
      revokedBefore: now - 30
    }));

    assert.equal(await status(fixture, older), 403);
    assert.equal(await status(fixture, sameSecond), 403);
    assert.equal(await status(fixture, newer), 200);
  });
});

test("The residual lifetime of an issued token is closed by the cutoff", async () => {
  await withFixture(async fixture => {
    const now = Math.floor(Date.now() / 1000);

    // Issued one second ago; valid at Keycloak for 299 s more.
    const token = await sign(SUBJECTS["friend-b"], {
      issuedAt: now - 1,
      lifetime: 300
    });

    assert.equal(await status(fixture, token), 200);

    fixture.setAccounts(patch("friend-b", {
      enabled: true,
      revokedBefore: now
    }));

    assert.equal(await status(fixture, token), 403);
  });
});

test("A token cannot live longer than five minutes", async () => {
  await withFixture(async fixture => {
    const long = await sign(SUBJECTS["friend-a"], {
      lifetime: 301
    });

    assert.equal(await status(fixture, long), 401);

    const expired = await sign(SUBJECTS["friend-a"], {
      issuedAt: Math.floor(Date.now() / 1000) - 400,
      lifetime: 300
    });

    assert.equal(await status(fixture, expired), 401);
  });
});

test("Reauthorization needs both a new token and an enabled account", async () => {
  await withFixture(async fixture => {
    const now = Math.floor(Date.now() / 1000);

    const before = await sign(SUBJECTS["friend-a"], {
      issuedAt: now - 20
    });

    // Suspension: disabled and cut off.
    fixture.setAccounts(patch("friend-a", {
      enabled: false,
      revokedBefore: now - 10
    }));

    const after = await sign(SUBJECTS["friend-a"], {
      issuedAt: now - 5
    });

    // A new login alone is not enough while the account is
    // disabled.
    assert.equal(await status(fixture, before), 403);
    assert.equal(await status(fixture, after), 403);

    // Reactivation: enabled again; the cutoff stays.
    fixture.setAccounts(patch("friend-a", {
      enabled: true,
      revokedBefore: now - 10
    }));

    // The old token stays dead. The new one works.
    assert.equal(await status(fixture, before), 403);
    assert.equal(await status(fixture, after), 200);

    const client = await fixture.connect(after);
    const result = await fixture.call(client, "list_messages");

    assert.equal(result.payload?.owner, "friend-a");
  });
});

test("A revoked account cannot use another account's instance", async () => {
  await withFixture(async fixture => {
    fixture.setAccounts(patch("friend-a", {
      enabled: false,
      revokedBefore: Math.floor(Date.now() / 1000)
    }));

    const response = await fixture.post(
      await sign(SUBJECTS["friend-a"]),
      LIST,
      {
        headers: { "X-WhatTheBridge-Instance": "friend-b" },
        path: "/mcp?instance=friend-b"
      }
    );

    assert.equal(response.status, 403);
    assert.equal(fixture.network.allRequests().length, 0);
  });
});

test("A refused account gets no detail about the reason", async () => {
  await withFixture(async fixture => {
    const now = Math.floor(Date.now() / 1000);

    fixture.setAccounts([
      ...patch("friend-a", { enabled: false })
        .filter(account => account.instance !== "friend-b"),
      {
        subject: SUBJECTS["friend-b"],
        instance: "friend-b",
        enabled: true,
        revokedBefore: now + 3600
      }
    ]);

    // Disabled and cut off give the same answer as "not
    // registered": a client cannot tell which accounts exist.
    const bodies = new Set<string>();

    for (const subject of [
      SUBJECTS["friend-a"],
      SUBJECTS["friend-b"],
      "99999999-9999-4999-8999-999999999999"
    ]) {
      const response = await fixture.post(
        await sign(subject),
        LIST
      );

      assert.equal(response.status, 403);
      bodies.add(response.text);
    }

    assert.deepEqual(
      [...bodies],
      ['{"error":"account_unavailable"}']
    );
  });
});
