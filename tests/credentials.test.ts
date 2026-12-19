import { test } from "node:test";
import assert from "node:assert/strict";

import {
  parseInternalToken,
  getInternalToken,
} from "../src/credentials.js";

const TOKEN = "a".repeat(64);

test("Valid internal token is parsed", () => {
  assert.equal(
    parseInternalToken(
      `WHATSAPP_MCP_TOKEN=${TOKEN}\n`
    ),
    TOKEN
  );
});

test("Missing token is rejected", () => {
  assert.throws(() =>
    parseInternalToken("")
  );
});

test("Short token is rejected", () => {
  assert.throws(() =>
    parseInternalToken(
      "WHATSAPP_MCP_TOKEN=short"
    )
  );
});

test("Non-hex token is rejected", () => {
  assert.throws(() =>
    parseInternalToken(
      `WHATSAPP_MCP_TOKEN=${"z".repeat(64)}`
    )
  );
});

test("Duplicate tokens are rejected", () => {
  assert.throws(() => parseInternalToken(
    `WHATSAPP_MCP_TOKEN=${TOKEN}\n` +
    `WHATSAPP_MCP_TOKEN=${TOKEN}\n`
  ));
});

test("Business credentials cannot be requested", () => {
  assert.throws(() =>
    getInternalToken("business")
  );
});

test("Path traversal is rejected", () => {
  assert.throws(() =>
    getInternalToken("../../etc/passwd")
  );
});

test("Unknown instance is rejected", () => {
  assert.throws(() =>
    getInternalToken("unknown")
  );
});

test("Prototype property is rejected", () => {
  assert.throws(() =>
    getInternalToken("constructor")
  );
});
