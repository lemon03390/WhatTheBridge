import { test } from "node:test";
import assert from "node:assert/strict";

import {
  getAllowedTools,
  isToolAllowed,
  effectivePermission,
  permissionFromScopes,
} from "../src/permissions.js";

test("Full exposes exactly 36 unique tools", () => {
  const tools = getAllowedTools("full");
  assert.equal(tools.length, 36);
  assert.equal(new Set(tools).size, 36);
});

test("Full includes all core and extended tools", () => {
  for (const name of getAllowedTools("extended")) {
    assert.equal(isToolAllowed(name, "full"), true);
  }
});

test("Full permits sending messages and media", () => {
  for (const name of [
    "send_message",
    "send_media",
    "send_contact",
    "send_location",
    "send_poll",
  ]) {
    assert.equal(isToolAllowed(name, "full"), true);
  }
});

test("Full permits group administration", () => {
  for (const name of [
    "create_group",
    "leave_group",
    "group_invite_link",
    "set_group_info",
    "update_group_members",
  ]) {
    assert.equal(isToolAllowed(name, "full"), true);
  }
});

test("Full permits previously restricted tools", () => {
  assert.equal(
    isToolAllowed("check_number", "full"),
    true
  );

  assert.equal(
    isToolAllowed("fetch_older_messages", "full"),
    true
  );
});

test("Full denies unknown future tools", () => {
  assert.equal(
    isToolAllowed("unknown_future_tool", "full"),
    false
  );
});

test("Full denies server administration tools", () => {
  for (const name of [
    "execute_shell",
    "read_file",
    "manage_accounts",
    "read_other_account",
  ]) {
    assert.equal(isToolAllowed(name, "full"), false);
  }
});

test("Full scope grants full permission", () => {
  assert.equal(
    permissionFromScopes(["whatsapp:full"]),
    "full"
  );
});

test("Read scope limits a full account", () => {
  assert.equal(
    effectivePermission("full", ["whatsapp:read"]),
    "core"
  );
});

test("Extended scope limits a full account", () => {
  assert.equal(
    effectivePermission(
      "full", ["whatsapp:extended"]
    ),
    "extended"
  );
});

test("Account permission caps token scope", () => {
  assert.equal(
    effectivePermission("core", ["whatsapp:full"]),
    "core"
  );
});

test("Missing WhatsApp scope denies access", () => {
  assert.equal(
    effectivePermission("full", ["openid"]),
    null
  );
});

test("Full account and full scope grant full access", () => {
  assert.equal(
    effectivePermission("full", ["whatsapp:full"]),
    "full"
  );
});
