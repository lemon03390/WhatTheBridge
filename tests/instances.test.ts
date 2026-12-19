import { test } from "node:test";
import assert from "node:assert/strict";

import { readFileSync } from "node:fs";

import {
  INSTANCE_NAMES,
  bridgeHealthUrl,
  connectorFileName,
  credentialFileName,
  instancePort,
  isInstanceName,
  upstreamUrl,
  type InstanceName
} from "../src/instances.js";

import { AccountRegistry } from "../src/registry.js";

const EXPECTED: Record<string, number> = {
  personal: 18081,
  "friend-a": 18101,
  "friend-b": 18102,
  "friend-c": 18103,
  "friend-d": 18104,
  "friend-e": 18105
};

test("The instance table is the 0.3.3 table", () => {
  // Changing a name or a port breaks a rollback to 0.3.3 and the
  // installed Compose files. Do it only with a migration plan.
  assert.deepEqual([...INSTANCE_NAMES], Object.keys(EXPECTED));

  for (const [name, port] of Object.entries(EXPECTED)) {
    assert.equal(instancePort(name as InstanceName), port);
  }
});

test("Ports are unique and are not Gateway or Keycloak ports", () => {
  const ports = INSTANCE_NAMES.map(instancePort);

  assert.equal(new Set(ports).size, ports.length);

  for (const port of ports) {
    assert.notEqual(port, 18080);
    assert.notEqual(port, 18082);
  }
});

test("Every upstream address is loopback HTTP on /mcp", () => {
  for (const name of INSTANCE_NAMES) {
    const url = new URL(upstreamUrl(name));

    assert.equal(url.protocol, "http:");
    assert.equal(url.hostname, "127.0.0.1");
    assert.equal(url.port, String(EXPECTED[name]));
    assert.equal(url.pathname, "/mcp");
    assert.equal(url.search, "");
    assert.equal(url.username, "");

    assert.equal(
      bridgeHealthUrl(name),
      `http://127.0.0.1:${EXPECTED[name]}/healthz`
    );
  }
});

test("friend-e has an address, a credential file and a connector file", () => {
  assert.equal(upstreamUrl("friend-e"), "http://127.0.0.1:18105/mcp");
  assert.equal(instancePort("friend-e"), 18105);
  assert.equal(credentialFileName("friend-e"), "friend-e.env");
  assert.equal(connectorFileName("friend-e"), "friend-e.connector");
  assert.ok(isInstanceName("friend-e"));
});

test("Names outside the allowlist are refused", () => {
  for (const value of [
    "friend-z",
    "Personal",
    "personal ",
    "",
    "__proto__",
    "constructor",
    "toString",
    "valueOf",
    "127.0.0.1:18081",
    "http://127.0.0.1:18081/mcp",
    null,
    undefined,
    18081,
    {},
    ["personal"]
  ]) {
    assert.equal(isInstanceName(value), false, String(value));
  }

  for (const name of ["friend-z", "__proto__", "constructor"]) {
    assert.throws(
      () => upstreamUrl(name as InstanceName),
      /Unknown instance/
    );

    assert.throws(
      () => bridgeHealthUrl(name as InstanceName),
      /Unknown instance/
    );

    assert.throws(
      () => instancePort(name as InstanceName),
      /Unknown instance/
    );

    assert.throws(
      () => credentialFileName(name as InstanceName),
      /Unknown instance/
    );
  }
});

test("The registry cannot introduce an instance or an address", () => {
  const subject = "11111111-1111-4111-8111-111111111111";

  for (const entry of [
    { subject, instance: "friend-z", enabled: true },
    { subject, instance: "__proto__", enabled: true },
    {
      subject,
      instance: "personal",
      enabled: true,
      upstream: "http://198.51.100.7/mcp"
    },
    { subject, instance: "personal", enabled: true, port: 9999 },
    { subject, instance: "personal", enabled: true, host: "x" },
    {
      subject,
      instance: "personal",
      enabled: true,
      credentialFile: "/etc/shadow"
    },
    {
      subject,
      instance: "http://198.51.100.7/mcp",
      enabled: true
    }
  ]) {
    assert.throws(
      () => new AccountRegistry([entry]),
      Error,
      JSON.stringify(entry)
    );
  }
});

test("The registry holds at most one account for each instance", () => {
  const accounts = INSTANCE_NAMES.map((instance, index) => ({
    subject:
      `${index + 1}`.repeat(8) +
      "-1111-4111-8111-111111111111",
    instance,
    enabled: true
  }));

  // One account for each of the six instances is accepted.
  assert.equal(INSTANCE_NAMES.length, 6);
  assert.equal(new AccountRegistry(accounts).size, 6);

  // A seventh entry is refused. (Every instance name is taken, so
  // the seventh also repeats one; the limit follows the table.)
  assert.throws(
    () => new AccountRegistry([
      ...accounts,
      { ...accounts[0]!, subject: "88888888-1111-4111-8111-111111111111" }
    ]),
    /too_big|at most|6/i
  );

  assert.throws(() => new AccountRegistry([
    ...accounts,
    {
      subject: "77777777-1111-4111-8111-111111111111",
      instance: "personal",
      enabled: true
    }
  ]));

  // One subject cannot hold two instances.
  assert.throws(() => new AccountRegistry([
    accounts[0],
    { ...accounts[1], subject: accounts[0]!.subject }
  ]), /Duplicate account subject/);

  // Two subjects cannot share one instance.
  assert.throws(() => new AccountRegistry([
    accounts[0],
    { ...accounts[1], instance: accounts[0]!.instance }
  ]), /Duplicate WhatsApp instance/);
});

test("A resolved route is immutable", () => {
  const subject = "11111111-1111-4111-8111-111111111111";

  const registry = new AccountRegistry([
    { subject, instance: "friend-a", enabled: true }
  ]);

  const route = registry.resolve(subject)!;

  assert.equal(route.upstream, "http://127.0.0.1:18101/mcp");
  assert.ok(Object.isFrozen(route));

  assert.throws(() => {
    (route as { upstream: string }).upstream =
      "http://127.0.0.1:18081/mcp";
  });

  assert.equal(
    registry.resolve(subject)!.upstream,
    "http://127.0.0.1:18101/mcp"
  );
});

test("No other source file holds a bridge port or address", () => {
  // The table in src/instances.ts is the single source. A second
  // copy elsewhere could drift and route to the wrong bridge.
  for (const file of [
    "src/registry.ts",
    "src/health.ts",
    "src/credentials.ts",
    "src/app.ts",
    "src/mcp/server.ts",
    "src/upstream/client.ts"
  ]) {
    const text = readFileSync(
      new URL(`../${file}`, import.meta.url),
      "utf8"
    );

    assert.equal(
      /1808[1]|1810[1-4]/.test(text),
      false,
      `${file} holds a bridge port`
    );

    assert.equal(
      /friend-[a-d]/.test(text),
      false,
      `${file} holds an instance name`
    );
  }
});
