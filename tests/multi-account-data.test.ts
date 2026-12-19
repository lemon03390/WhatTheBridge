// Accounts kept apart: data isolation.
//
// Messages, contacts, groups and media of one account are never
// returned to another account, also under concurrent load. Outbound
// operations leave only through the caller's own bridge.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  INSTANCE_NAMES,
  type InstanceName
} from "../src/instances.js";

import {
  SUBJECTS,
  assertNoLeak,
  sign,
  withFixture
} from "./support/multi-account.js";

const READ_TOOLS = [
  "list_messages",
  "recent_messages",
  "search_messages",
  "message_context",
  "list_chats",
  "search_contacts",
  "contact_info",
  "group_info",
  "get_media",
  "get_profile_picture",
  "connection_status"
];

test("Read tools return only the caller's data", async () => {
  await withFixture(async fixture => {
    for (const instance of INSTANCE_NAMES) {
      const client = await fixture.connect(
        await sign(SUBJECTS[instance])
      );

      for (const tool of READ_TOOLS) {
        const result = await fixture.call(client, tool);

        assert.equal(result.isError, false, tool);
        assert.equal(result.payload?.owner, instance);

        for (const other of INSTANCE_NAMES) {
          if (other === instance) continue;

          assert.equal(
            result.text.includes(
              fixture.network.bridges[other].marker
            ),
            false,
            `${tool} of ${instance} shows data of ${other}`
          );
        }
      }
    }
  });
});

test("Media of one account is not returned to another", async () => {
  await withFixture(async fixture => {
    const owner = await fixture.connect(
      await sign(SUBJECTS.personal)
    );

    const ownerMedia = await fixture.call(owner, "get_media", {
      message_id: "synthetic-1"
    });

    const friend = await fixture.connect(
      await sign(SUBJECTS["friend-a"])
    );

    // The friend asks with the owner's identifiers.
    const friendMedia = await fixture.call(friend, "get_media", {
      message_id: "synthetic-1",
      chat_jid: `${fixture.network.bridges.personal.marker}-CHAT@s.whatsapp.net`
    });

    assert.equal(friendMedia.payload?.owner, "friend-a");

    assert.notEqual(
      friendMedia.payload?.media,
      ownerMedia.payload?.media
    );

    assert.equal(
      friendMedia.payload?.mediaMarker,
      `${fixture.network.bridges["friend-a"].marker}-MEDIA`
    );

    assert.equal(
      fixture.network.bridges.personal.toolCalls().length,
      1
    );
  });
});

test("Outbound operations leave only through the caller's bridge", async () => {
  await withFixture(async fixture => {
    const client = await fixture.connect(
      await sign(SUBJECTS["friend-b"])
    );

    for (const tool of [
      "send_message",
      "send_media",
      "forward_message",
      "react",
      "delete_message",
      "create_group",
      "post_status"
    ]) {
      const result = await fixture.call(client, tool, {
        to: "synthetic-recipient",
        instance: "personal",
        from: fixture.network.bridges.personal.marker
      });

      assert.equal(result.isError, false, tool);
      assert.equal(result.payload?.owner, "friend-b");
    }

    for (const instance of INSTANCE_NAMES) {
      const sent =
        fixture.network.bridges[instance].sent.length;

      assert.equal(
        sent,
        instance === "friend-b" ? 7 : 0,
        `${instance} sent ${sent}`
      );
    }
  });
});

test("Concurrent accounts never receive each other's data", async () => {
  await withFixture(async fixture => {
    const clients = new Map<InstanceName, Awaited<
      ReturnType<typeof fixture.connect>
    >>();

    for (const instance of INSTANCE_NAMES) {
      clients.set(
        instance,
        await fixture.connect(await sign(SUBJECTS[instance]))
      );
    }

    // Hold the owner's bridge so that its calls stay open while
    // the other accounts work.
    let open!: () => void;

    fixture.network.bridges.personal.gate =
      new Promise<void>(resolve => {
        open = resolve;
      });

    const slow = [1, 2, 3].map(() =>
      fixture.call(clients.get("personal")!, "list_messages")
    );

    const jobs: Promise<void>[] = [];

    for (let round = 0; round < 12; round++) {
      for (const instance of INSTANCE_NAMES) {
        if (instance === "personal") continue;

        const tool = READ_TOOLS[round % READ_TOOLS.length]!;

        jobs.push(
          fixture
            .call(clients.get(instance)!, tool)
            .then(result => {
              assert.equal(result.isError, false);
              assert.equal(result.payload?.owner, instance);

              assert.equal(
                result.payload?.marker,
                fixture.network.bridges[instance].marker
              );
            })
        );
      }
    }

    await Promise.all(jobs);

    open();

    for (const result of await Promise.all(slow)) {
      assert.equal(result.payload?.owner, "personal");
    }

    // Every request on a bridge used that bridge's own token.
    for (const instance of INSTANCE_NAMES) {
      const bridge = fixture.network.bridges[instance];

      for (const seen of bridge.mcpRequests()) {
        assert.equal(
          seen.authorization,
          `Bearer ${bridge.token}`
        );
      }
    }

    assert.deepEqual(fixture.network.unexpected, []);
  });
});

test("Tool discovery of one account is not reused for another", async () => {
  await withFixture(async fixture => {
    fixture.setAccounts([
      {
        subject: SUBJECTS.personal,
        instance: "personal",
        enabled: true,
        permissionLevel: "full"
      },
      {
        subject: SUBJECTS["friend-a"],
        instance: "friend-a",
        enabled: true,
        permissionLevel: "core"
      }
    ]);

    const owner = await fixture.connect(
      await sign(SUBJECTS.personal)
    );

    const friend = await fixture.connect(
      await sign(SUBJECTS["friend-a"])
    );

    // Interleave: a cache of the owner's list would show 37 tools
    // to the friend. (36 and 7 bridge tools, and whats_new.)
    for (let round = 0; round < 5; round++) {
      const [ownerTools, friendTools] = await Promise.all([
        owner.listTools(),
        friend.listTools()
      ]);

      assert.equal(ownerTools.tools.length, 37);
      assert.equal(friendTools.tools.length, 8);
    }

    assert.ok(
      fixture.network.bridges["friend-a"]
        .requests.some(seen => seen.rpcMethod === "tools/list")
    );
  });
});

test("An upstream failure of one account shows no foreign data", async () => {
  await withFixture(async fixture => {
    fixture.network.bridges["friend-a"].mode = "down";

    const owner = await fixture.connect(
      await sign(SUBJECTS.personal)
    );

    await fixture.call(owner, "list_messages");

    const friend = await fixture.connect(
      await sign(SUBJECTS["friend-a"])
    );

    const failed = await fixture.call(friend, "list_messages");

    assert.equal(failed.isError, true);

    assert.equal(
      failed.text.includes(
        fixture.network.bridges.personal.marker
      ),
      false
    );

    assertNoLeak(fixture, failed.text);
  });
});

test("Everything observable holds only the caller's data", async () => {
  await withFixture(async fixture => {
    const client = await fixture.connect(
      await sign(SUBJECTS["friend-c"])
    );

    for (const tool of READ_TOOLS) {
      await fixture.call(client, tool);
    }

    await client.close();
    await fixture.close();

    // Responses may hold friend-c data. Logs must hold none.
    assertNoLeak(
      fixture,
      fixture.transcript.join("\n"),
      ["friend-c"]
    );

    assertNoLeak(fixture, fixture.logs.join("\n"));
  });
});
