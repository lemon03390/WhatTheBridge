// Health diagnostics with several accounts: one failed bridge is
// reported as an instance problem, not as a Gateway or
// authentication outage.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  INSTANCE_NAMES,
  type InstanceName
} from "../src/instances.js";

import {
  SUBJECTS,
  defaultAccounts,
  withFixture,
  type MultiAccountFixture
} from "./support/multi-account.js";

interface HealthBody {
  status: string;
  healthy: boolean;
  ready: boolean;
  scope: "none" | "instance" | "global";
  registry: string;
  keycloak: string;
  credentials: string;
  mcp_ready: boolean;
  registeredAccounts: number | null;
  enabledInstances: InstanceName[];
  disabledInstances: InstanceName[];
  unavailableCredentials: InstanceName[];
  duplicateCredentials: InstanceName[];
  bridges: { instance: InstanceName; reachable: boolean }[];
  instances: {
    instance: InstanceName;
    credentials: string;
    bridge: string;
    usable: boolean;
  }[];
  usableInstances: InstanceName[];
  degradedInstances: InstanceName[];
}

async function get(
  fixture: MultiAccountFixture,
  path: string
): Promise<{ status: number; body: HealthBody }> {
  const response = await fixture.request(path);

  return {
    status: response.status,
    body: await response.json() as HealthBody
  };
}

test("All instances healthy: scope none", async () => {
  await withFixture(async fixture => {
    const { status, body } = await get(fixture, "/healthz");

    assert.equal(status, 200);
    assert.equal(body.status, "ok");
    assert.equal(body.healthy, true);
    assert.equal(body.scope, "none");
    assert.equal(body.mcp_ready, true);
    assert.equal(body.registeredAccounts, INSTANCE_NAMES.length);
    assert.deepEqual(body.enabledInstances, [...INSTANCE_NAMES]);
    assert.deepEqual(body.disabledInstances, []);
    assert.deepEqual(body.degradedInstances, []);
    assert.deepEqual(body.usableInstances, [...INSTANCE_NAMES]);
    assert.equal(body.instances.length, INSTANCE_NAMES.length);

    for (const instance of body.instances) {
      assert.deepEqual(instance, {
        instance: instance.instance,
        credentials: "ok",
        bridge: "reachable",
        usable: true
      });
    }
  });
});

test("One bridge down: scope instance, the rest usable", async () => {
  await withFixture(async fixture => {
    fixture.network.bridges["friend-b"].mode = "down";

    const { status, body } = await get(fixture, "/healthz");

    assert.equal(status, 503);
    assert.equal(body.status, "degraded");
    assert.equal(body.healthy, false);
    assert.equal(body.scope, "instance");
    assert.equal(body.keycloak, "ok");
    assert.equal(body.registry, "ok");
    assert.equal(body.mcp_ready, true);
    assert.deepEqual(body.degradedInstances, ["friend-b"]);
    assert.equal(body.usableInstances.length, INSTANCE_NAMES.length - 1);

    assert.deepEqual(
      body.instances.find(i => i.instance === "friend-b"),
      {
        instance: "friend-b",
        credentials: "ok",
        bridge: "unreachable",
        usable: false
      }
    );

    // The 0.3.3 field is kept.
    assert.deepEqual(
      body.bridges.find(b => b.instance === "friend-b"),
      { instance: "friend-b", reachable: false }
    );

    // Readiness uses no network: it stays ready.
    const ready = await get(fixture, "/readyz");

    assert.equal(ready.status, 200);
    assert.equal(ready.body.scope, "none");
  });
});

test("One credential missing: scope instance in readiness and health", async () => {
  await withFixture(async fixture => {
    fixture.missingCredential("friend-c");

    const ready = await get(fixture, "/readyz");

    assert.equal(ready.status, 503);
    assert.equal(ready.body.status, "degraded");
    assert.equal(ready.body.scope, "instance");
    assert.equal(ready.body.registry, "ok");

    assert.deepEqual(
      ready.body.unavailableCredentials,
      ["friend-c"]
    );

    const health = await get(fixture, "/healthz");

    assert.equal(health.status, 503);
    assert.equal(health.body.scope, "instance");
    assert.equal(health.body.mcp_ready, true);
    assert.deepEqual(health.body.degradedInstances, ["friend-c"]);

    assert.deepEqual(
      health.body.instances.find(
        i => i.instance === "friend-c"
      ),
      {
        instance: "friend-c",
        credentials: "unavailable",
        bridge: "reachable",
        usable: false
      }
    );
  });
});

test("Keycloak down: scope global, no instance usable", async () => {
  await withFixture(async fixture => {
    fixture.network.keycloak = "down";

    const { status, body } = await get(fixture, "/healthz");

    assert.equal(status, 503);
    assert.equal(body.scope, "global");
    assert.equal(body.keycloak, "unavailable");
    assert.equal(body.mcp_ready, false);
    assert.deepEqual(body.usableInstances, []);

    // The bridges themselves are in order: not an instance fault.
    assert.deepEqual(body.degradedInstances, []);

    for (const bridge of body.bridges) {
      assert.equal(bridge.reachable, true);
    }
  });
});

test("Registry unavailable: scope global", async () => {
  await withFixture(async fixture => {
    fixture.breakRegistry();

    const ready = await get(fixture, "/readyz");

    assert.equal(ready.status, 503);
    assert.equal(ready.body.scope, "global");
    assert.equal(ready.body.registry, "unavailable");

    const health = await get(fixture, "/healthz");

    assert.equal(health.status, 503);
    assert.equal(health.body.scope, "global");
    assert.equal(health.body.mcp_ready, false);
    assert.deepEqual(health.body.instances, []);
  });
});

test("Global and instance faults together report global", async () => {
  await withFixture(async fixture => {
    fixture.network.keycloak = "down";
    fixture.network.bridges["friend-a"].mode = "down";

    const { body } = await get(fixture, "/healthz");

    assert.equal(body.scope, "global");
    assert.deepEqual(body.degradedInstances, ["friend-a"]);
    assert.equal(body.mcp_ready, false);
  });
});

test("Disabled instances are listed and are not probed", async () => {
  await withFixture(async fixture => {
    fixture.network.bridges["friend-d"].mode = "down";

    const { status, body } = await get(fixture, "/healthz");

    // friend-d is disabled: its stopped bridge is not a fault.
    assert.equal(status, 200);
    assert.equal(body.scope, "none");
    assert.deepEqual(body.disabledInstances, ["friend-d"]);
    assert.equal(body.enabledInstances.includes("friend-d"), false);

    assert.equal(
      fixture.network.bridges["friend-d"].requests.length,
      0
    );
  }, defaultAccounts().map(account =>
    account.instance === "friend-d"
      ? { ...account, enabled: false }
      : account
  ));
});

test("Every enabled bridge down: instance scope, MCP not ready", async () => {
  await withFixture(async fixture => {
    for (const name of INSTANCE_NAMES) {
      fixture.network.bridges[name].mode = "down";
    }

    const { status, body } = await get(fixture, "/healthz");

    assert.equal(status, 503);
    assert.equal(body.scope, "instance");
    assert.equal(body.mcp_ready, false);
    assert.equal(body.degradedInstances.length, INSTANCE_NAMES.length);
  });
});

test("Health output holds no subject, token or WhatsApp data", async () => {
  await withFixture(async fixture => {
    fixture.network.bridges["friend-a"].mode = "down";
    fixture.missingCredential("friend-b");

    const health = await fixture.request("/healthz");
    const ready = await fixture.request("/readyz");
    const live = await fixture.request("/livez");

    const text =
      await health.text() +
      await ready.text() +
      await live.text();

    for (const subject of Object.values(SUBJECTS)) {
      assert.equal(text.includes(subject), false);
    }

    for (const token of fixture.network.allTokens()) {
      assert.equal(text.includes(token), false);
    }

    for (const marker of fixture.network.allMarkers()) {
      assert.equal(text.includes(marker), false);
    }
  });
});
