// Accounts kept apart: permission isolation.
//
// Core, Extended and Full are enforced for each account. The
// registry level is a cap that an OAuth scope cannot raise.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  CORE_READ_TOOLS,
  EXTENDED_READ_TOOLS,
  FULL_ACCESS_TOOLS
} from "../src/permissions.js";

import { UNKNOWN_UPSTREAM_TOOL } from "./support/mock-bridge.js";

import {
  SUBJECTS,
  defaultAccounts,
  sign,
  withFixture,
  type TestAccount
} from "./support/multi-account.js";

type Level = "core" | "extended" | "full";

// The bridge tools of the level, and the Gateway's own whats_new,
// which every level gets (it reads what the core level may read).
const EXPECTED: Record<Level, readonly string[]> = {
  core: ["whats_new", ...CORE_READ_TOOLS],
  extended: ["whats_new", ...CORE_READ_TOOLS, ...EXTENDED_READ_TOOLS],
  full: [
    "whats_new",
    ...CORE_READ_TOOLS,
    ...EXTENDED_READ_TOOLS,
    ...FULL_ACCESS_TOOLS
  ]
};

const SCOPE: Record<Level, string> = {
  core: "openid whatsapp:read",
  extended: "openid whatsapp:extended",
  full: "openid whatsapp:full"
};

function withLevels(
  levels: Partial<Record<string, Level>>
): TestAccount[] {
  return defaultAccounts().map(account => ({
    ...account,
    permissionLevel:
      levels[account.instance] ?? account.permissionLevel
  }));
}

for (const level of ["core", "extended", "full"] as const) {
  test(`${level}: discovery shows exactly the permitted tools`, async () => {
    await withFixture(async fixture => {
      const client = await fixture.connect(
        await sign(SUBJECTS["friend-a"])
      );

      const listed = (await client.listTools()).tools
        .map(tool => tool.name)
        .sort();

      assert.deepEqual(listed, [...EXPECTED[level]].sort());

      assert.equal(
        listed.includes(UNKNOWN_UPSTREAM_TOOL),
        false
      );
    }, withLevels({ "friend-a": level }));
  });

  test(`${level}: a direct call cannot pass the discovery limit`, async () => {
    await withFixture(async fixture => {
      const client = await fixture.connect(
        await sign(SUBJECTS["friend-a"])
      );

      const bridge = fixture.network.bridges["friend-a"];

      const forbidden = EXPECTED.full.filter(
        name => !EXPECTED[level].includes(name)
      );

      for (const name of [
        ...forbidden,
        UNKNOWN_UPSTREAM_TOOL
      ]) {
        const result = await fixture.call(client, name);

        assert.equal(result.isError, true, name);
        assert.equal(result.text, "Tool access denied");
      }

      // No refused call reached the bridge.
      assert.equal(bridge.toolCalls().length, 0);
      assert.equal(bridge.sent.length, 0);

      // A permitted call still works.
      const allowed = await fixture.call(
        client,
        "connection_status"
      );

      assert.equal(allowed.isError, false);
      assert.equal(bridge.toolCalls().length, 1);
    }, withLevels({ "friend-a": level }));
  });
}

test("An OAuth scope cannot raise the registry level", async () => {
  await withFixture(async fixture => {
    // Registry: core. Token: every scope, full first.
    const client = await fixture.connect(
      await sign(SUBJECTS["friend-a"], {
        scope:
          "openid whatsapp:full whatsapp:extended whatsapp:read"
      })
    );

    const listed = (await client.listTools()).tools
      .map(tool => tool.name)
      .sort();

    assert.deepEqual(listed, [...EXPECTED.core].sort());

    const send = await fixture.call(client, "send_message", {
      to: "synthetic",
      text: "must not be sent"
    });

    assert.equal(send.isError, true);

    assert.equal(
      fixture.network.bridges["friend-a"].sent.length,
      0
    );
  }, withLevels({ "friend-a": "core" }));
});

test("A narrow scope lowers a Full account", async () => {
  await withFixture(async fixture => {
    const client = await fixture.connect(
      await sign(SUBJECTS["friend-a"], {
        scope: SCOPE.core
      })
    );

    const listed = (await client.listTools()).tools
      .map(tool => tool.name)
      .sort();

    assert.deepEqual(listed, [...EXPECTED.core].sort());
  });
});

test("A token without a WhatsApp scope is refused", async () => {
  await withFixture(async fixture => {
    const response = await fixture.post(
      await sign(SUBJECTS["friend-a"], {
        scope: "openid profile email"
      }),
      { jsonrpc: "2.0", id: 1, method: "tools/list" }
    );

    assert.equal(response.status, 403);

    assert.equal(
      fixture.network.allRequests().length,
      0
    );
  });
});

test("A permission reduction takes effect on the next request", async () => {
  await withFixture(async fixture => {
    const token = await sign(SUBJECTS["friend-a"]);
    const client = await fixture.connect(token);
    const bridge = fixture.network.bridges["friend-a"];

    const before = await fixture.call(client, "send_message", {
      to: "synthetic",
      text: "allowed while full"
    });

    assert.equal(before.isError, false);
    assert.equal(bridge.sent.length, 1);

    // The owner lowers the account. The client keeps its token.
    fixture.setAccounts(withLevels({ "friend-a": "core" }));

    const after = await fixture.call(client, "send_message", {
      to: "synthetic",
      text: "refused after the reduction"
    });

    assert.equal(after.isError, true);
    assert.equal(bridge.sent.length, 1);

    const listed = (await client.listTools()).tools
      .map(tool => tool.name)
      .sort();

    assert.deepEqual(listed, [...EXPECTED.core].sort());

    const media = await fixture.call(client, "get_media");

    assert.equal(media.isError, true);
  });
});

test("Each account keeps its own level at the same time", async () => {
  await withFixture(async fixture => {
    const levels: Record<string, Level> = {
      personal: "full",
      "friend-a": "core",
      "friend-b": "extended",
      "friend-c": "full",
      "friend-d": "core"
    };

    const results = await Promise.all(
      Object.entries(levels).map(async ([instance, level]) => {
        const client = await fixture.connect(
          await sign(
            SUBJECTS[instance as keyof typeof SUBJECTS]
          )
        );

        const listed = (await client.listTools()).tools
          .map(tool => tool.name)
          .sort();

        return { level, listed };
      })
    );

    for (const { level, listed } of results) {
      assert.deepEqual(listed, [...EXPECTED[level]].sort());
    }
  }, withLevels({
    "friend-a": "core",
    "friend-b": "extended",
    "friend-d": "core"
  }));
});

test("A Core account cannot send through another account's level", async () => {
  await withFixture(async fixture => {
    // friend-a is core, the owner is full. friend-a tries every
    // outbound tool; nothing is sent from any bridge.
    const client = await fixture.connect(
      await sign(SUBJECTS["friend-a"])
    );

    for (const name of FULL_ACCESS_TOOLS) {
      const result = await fixture.call(client, name, {
        instance: "personal"
      });

      assert.equal(result.isError, true, name);
    }

    for (const bridge of
      Object.values(fixture.network.bridges)) {
      assert.equal(bridge.sent.length, 0);
    }
  }, withLevels({ "friend-a": "core" }));
});
