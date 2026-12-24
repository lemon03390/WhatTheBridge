import { test } from "node:test";
import assert from "node:assert/strict";

import {
  CORE_READ_TOOLS,
  EXTENDED_READ_TOOLS,
  isToolAllowed,
  filterTools,
  getAllowedTools,
  capPermission,
} from "../src/permissions.js";

import {
  AccountRegistry,
} from "../src/registry.js";

test("Core exposes exactly seven tools", () => {
  assert.equal(getAllowedTools("core").length, 7);
});

test("Extended exposes exactly fifteen tools", () => {
  assert.equal(
    getAllowedTools("extended").length,
    15
  );
});

test("Core allows basic reading tools", () => {
  for (const name of CORE_READ_TOOLS) {
    assert.equal(isToolAllowed(name, "core"), true);
  }
});

test("Core denies extended tools", () => {
  for (const name of EXTENDED_READ_TOOLS) {
    assert.equal(isToolAllowed(name, "core"), false);
  }
});

test("Extended allows core tools", () => {
  for (const name of CORE_READ_TOOLS) {
    assert.equal(
      isToolAllowed(name, "extended"),
      true
    );
  }
});

test("Extended allows media access", () => {
  assert.equal(
    isToolAllowed("get_media", "extended"),
    true
  );
});

test("Write tools are denied", () => {
  for (const name of [
    "send_message",
    "send_media",
    "delete_message",
    "edit_message",
    "create_group",
  ]) {
    assert.equal(isToolAllowed(name, "core"), false);
    assert.equal(
      isToolAllowed(name, "extended"),
      false
    );
  }
});

test("Restricted tools are denied", () => {
  for (const name of [
    "check_number",
    "fetch_older_messages",
  ]) {
    assert.equal(isToolAllowed(name, "core"), false);
    assert.equal(
      isToolAllowed(name, "extended"),
      false
    );
  }
});

test("Unknown tools are denied", () => {
  assert.equal(
    isToolAllowed("future_unknown_tool", "extended"),
    false
  );
});

test("Tool names are matched exactly", () => {
  assert.equal(
    isToolAllowed("LIST_MESSAGES", "core"),
    false
  );

  assert.equal(
    isToolAllowed("list_messages ", "core"),
    false
  );
});

test("Tool listing is filtered", () => {
  const tools = [
    { name: "list_chats" },
    { name: "get_media" },
    { name: "send_message" },
  ];

  assert.deepEqual(
    filterTools(tools, "core"),
    [{ name: "list_chats" }]
  );

  assert.deepEqual(
    filterTools(tools, "extended"),
    [
      { name: "list_chats" },
      { name: "get_media" },
    ]
  );
});

test("Default account permission is full", () => {
  const subject =
    "11111111-1111-4111-8111-111111111111";

  const registry = new AccountRegistry([
    {
      subject,
      instance: "personal",
      enabled: true,
    },
  ]);

  assert.equal(
    registry.resolve(subject)?.permissionLevel,
    "full"
  );
});

test("Extended permission is preserved", () => {
  const subject =
    "11111111-1111-4111-8111-111111111111";

  const registry = new AccountRegistry([
    {
      subject,
      instance: "personal",
      enabled: true,
      permissionLevel: "extended",
    },
  ]);

  assert.equal(
    registry.resolve(subject)?.permissionLevel,
    "extended"
  );
});

test("Invalid permission level is rejected", () => {
  assert.throws(() => {
    new AccountRegistry([
      {
        subject:
          "11111111-1111-4111-8111-111111111111",
        instance: "personal",
        enabled: true,
        permissionLevel: "admin",
      },
    ]);
  });
});

test("The cap of two levels is the lower one, and never above either", () => {
  const rank = { core: 0, extended: 1, full: 2 };

  // All nine pairs, written out.
  const pairs = [
    ["core", "core", "core"],
    ["core", "extended", "core"],
    ["core", "full", "core"],
    ["extended", "core", "core"],
    ["extended", "extended", "extended"],
    ["extended", "full", "extended"],
    ["full", "core", "core"],
    ["full", "extended", "extended"],
    ["full", "full", "full"]
  ] as const;

  assert.equal(pairs.length, 9);

  for (const [account, link, wanted] of pairs) {
    const got = capPermission(account, link);

    assert.equal(got, wanted, `${account}, ${link}`);
    assert.ok(rank[got!] <= rank[account], `${account}, ${link}`);
    assert.ok(rank[got!] <= rank[link], `${account}, ${link}`);
  }
});

test("The cap of a level that is not one allows nothing", () => {
  const unknown = "admin" as unknown as "full";

  assert.equal(capPermission(unknown, "full"), null);
  assert.equal(capPermission("full", unknown), null);
});
