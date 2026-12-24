// Settings from the environment.
//
// With no variable set, every value is the one the first deployment
// has always had. Each variable changes its own value and nothing
// else, and a value that fails its check stops the start.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

import {
  ConfigError,
  ENVIRONMENT,
  hostForUrl,
  loadConfig,
  unknownVariables
} from "../src/config.js";
import { createApp } from "../src/app.js";
import { createHealthChecks } from "../src/health.js";
import { AccountRegistry } from "../src/registry.js";

// The default values, written out: the defaults must not
// follow a change of the code by themselves.
const FIRST_DEPLOYMENT = {
  host: "127.0.0.1",
  port: 18080,
  publicOrigin: "https://mcp.gateway.example",
  resource: "https://mcp.gateway.example/mcp",
  oauthEnabled: true,
  issuer: "https://auth.gateway.example/realms/whatthebridge",
  issuerInternalUrl: "http://127.0.0.1:18082/realms/whatthebridge",
  clientId: "whatthebridge-mcp",
  connectorOrigin: "https://join.gateway.example",
  scope: "whatsapp:full",
  metadataUrl:
    "https://mcp.gateway.example/.well-known/oauth-protected-resource/mcp",
  bridgeHost: "127.0.0.1",
  stateDirectory: null,
  pairingHelper: true
};

test("No variable set: the values of the first deployment", () => {
  assert.deepEqual(loadConfig({}), FIRST_DEPLOYMENT);
});

test("An empty variable is an unset one", () => {
  const empty = Object.fromEntries(
    Object.values(ENVIRONMENT).map(name => [name, ""])
  );

  assert.deepEqual(loadConfig(empty), FIRST_DEPLOYMENT);
});

test("The settings cannot be changed after the start", () => {
  const loaded = loadConfig({});

  assert.throws(() => {
    (loaded as { port: number }).port = 1;
  }, TypeError);
});

test("Each variable sets its own value", () => {
  const loaded = loadConfig({
    WHATTHEBRIDGE_LISTEN_HOST: "0.0.0.0",
    WHATTHEBRIDGE_LISTEN_PORT: "8443",
    WHATTHEBRIDGE_PUBLIC_ORIGIN: "https://wa.example.org",
    WHATTHEBRIDGE_CONNECTOR_ORIGIN: "https://links.example.org:8443",
    WHATTHEBRIDGE_OAUTH: "off",
    WHATTHEBRIDGE_OAUTH_ISSUER: "https://id.example.org/realms/home",
    WHATTHEBRIDGE_OAUTH_INTERNAL_URL: "http://keycloak:8080/realms/home",
    WHATTHEBRIDGE_OAUTH_CLIENT_ID: "home-mcp",
    WHATTHEBRIDGE_BRIDGE_HOST: "bridge",
    WHATTHEBRIDGE_STATE_DIR: "/var/lib/gateway",
    WHATTHEBRIDGE_PAIRING_HELPER: "off"
  });

  assert.deepEqual(loaded, {
    host: "0.0.0.0",
    port: 8443,
    publicOrigin: "https://wa.example.org",
    resource: "https://wa.example.org/mcp",
    oauthEnabled: false,
    issuer: "https://id.example.org/realms/home",
    issuerInternalUrl: "http://keycloak:8080/realms/home",
    clientId: "home-mcp",
    connectorOrigin: "https://links.example.org:8443",
    scope: "whatsapp:full",
    metadataUrl:
      "https://wa.example.org/.well-known/oauth-protected-resource/mcp",
    bridgeHost: "bridge",
    stateDirectory: "/var/lib/gateway",
    pairingHelper: false
  });
});

test("One variable alone leaves every other value as it was", () => {
  const cases: [string, string, keyof typeof FIRST_DEPLOYMENT][] = [
    ["WHATTHEBRIDGE_LISTEN_HOST", "::1", "host"],
    ["WHATTHEBRIDGE_LISTEN_PORT", "1", "port"],
    ["WHATTHEBRIDGE_OAUTH", "off", "oauthEnabled"],
    ["WHATTHEBRIDGE_OAUTH_CLIENT_ID", "a", "clientId"],
    ["WHATTHEBRIDGE_BRIDGE_HOST", "10.0.0.9", "bridgeHost"],
    ["WHATTHEBRIDGE_STATE_DIR", "/state", "stateDirectory"],
    ["WHATTHEBRIDGE_PAIRING_HELPER", "off", "pairingHelper"]
  ];

  for (const [variable, value, changed] of cases) {
    const loaded = loadConfig({ [variable]: value }) as
      unknown as Record<string, unknown>;

    for (const [key, original] of Object.entries(FIRST_DEPLOYMENT)) {
      if (key === changed) {
        assert.notDeepEqual(loaded[key], original, variable);
      } else {
        assert.deepEqual(loaded[key], original, `${variable}: ${key}`);
      }
    }
  }
});

test("The public origin alone also names the connector links", () => {
  const loaded = loadConfig({
    WHATTHEBRIDGE_PUBLIC_ORIGIN: "http://192.168.1.20:18080",
    WHATTHEBRIDGE_OAUTH: "off"
  });

  assert.equal(loaded.publicOrigin, "http://192.168.1.20:18080");
  assert.equal(loaded.connectorOrigin, "http://192.168.1.20:18080");
  assert.equal(loaded.resource, "http://192.168.1.20:18080/mcp");
  assert.equal(
    loaded.metadataUrl,
    "http://192.168.1.20:18080/.well-known/oauth-protected-resource/mcp"
  );

  // A connector origin of its own is kept.
  assert.equal(
    loadConfig({
      WHATTHEBRIDGE_PUBLIC_ORIGIN: "https://wa.example.org",
      WHATTHEBRIDGE_CONNECTOR_ORIGIN: "https://links.example.org",
      WHATTHEBRIDGE_OAUTH: "off"
    }).connectorOrigin,
    "https://links.example.org"
  );
});

test("An installation with its own name is not left half on the first deployment's names", () => {
  const refused = (env: Record<string, string>, variable: string) =>
    assert.throws(
      () => loadConfig(env),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.ok(
          error.message.startsWith(`${variable}: `),
          error.message
        );

        return true;
      },
      JSON.stringify(env)
    );

  // Connector links on a new name, /mcp still on the old one.
  refused(
    { WHATTHEBRIDGE_CONNECTOR_ORIGIN: "https://links.example.org" },
    "WHATTHEBRIDGE_CONNECTOR_ORIGIN"
  );

  // A new public name with the sign-in of the first deployment.
  refused(
    { WHATTHEBRIDGE_PUBLIC_ORIGIN: "https://wa.example.org" },
    "WHATTHEBRIDGE_OAUTH"
  );

  // The issuer has two addresses. One of them alone leaves the other
  // on the first deployment's.
  refused(
    { WHATTHEBRIDGE_OAUTH_ISSUER: "https://id.example.org/realms/home" },
    "WHATTHEBRIDGE_OAUTH_INTERNAL_URL"
  );
  refused(
    { WHATTHEBRIDGE_OAUTH_INTERNAL_URL: "http://keycloak:8080/realms/home" },
    "WHATTHEBRIDGE_OAUTH_ISSUER"
  );
  refused(
    {
      WHATTHEBRIDGE_PUBLIC_ORIGIN: "https://wa.example.org",
      WHATTHEBRIDGE_OAUTH: "off",
      WHATTHEBRIDGE_OAUTH_ISSUER: "https://id.example.org/realms/home"
    },
    "WHATTHEBRIDGE_OAUTH_INTERNAL_URL"
  );

  // With the sign-in off, or with a sign-in of its own, it starts.
  assert.equal(
    loadConfig({
      WHATTHEBRIDGE_PUBLIC_ORIGIN: "https://wa.example.org",
      WHATTHEBRIDGE_OAUTH: "off"
    }).oauthEnabled,
    false
  );
  assert.equal(
    loadConfig({
      WHATTHEBRIDGE_PUBLIC_ORIGIN: "https://wa.example.org",
      WHATTHEBRIDGE_OAUTH_ISSUER: "https://id.example.org/realms/home",
      WHATTHEBRIDGE_OAUTH_INTERNAL_URL: "http://keycloak:8080/realms/home"
    }).issuer,
    "https://id.example.org/realms/home"
  );

  // The first deployment may move to another issuer and keep its
  // public names.
  const moved = loadConfig({
    WHATTHEBRIDGE_OAUTH_ISSUER: "https://id.example.org",
    WHATTHEBRIDGE_OAUTH_INTERNAL_URL: "http://10.0.0.5:8080"
  });

  assert.equal(moved.issuer, "https://id.example.org");
  assert.equal(moved.issuerInternalUrl, "http://10.0.0.5:8080");
  assert.equal(moved.publicOrigin, FIRST_DEPLOYMENT.publicOrigin);
});

test("The bridge host is this machine or its private network", () => {
  for (const near of [
    "127.0.0.1", "127.8.9.10", "10.0.0.9", "172.16.0.2", "172.31.255.254",
    "192.168.1.5", "::1", "fd00::2",
    // An overlay network such as Tailscale.
    "100.64.0.1", "100.127.255.254",
    "bridge", "localhost", "whatsapp-mcp", "wa_bridge", "b",
    "host.docker.internal", "gateway.docker.internal",
    "host.containers.internal"
  ]) {
    assert.equal(
      loadConfig({ WHATTHEBRIDGE_BRIDGE_HOST: near }).bridgeHost,
      near
    );
  }

  for (const far of [
    // The bridge token would leave the private network in clear text.
    "8.8.8.8", "172.32.0.1", "172.15.0.1", "192.169.0.1", "11.0.0.1",
    "100.63.255.255", "100.128.0.1",
    "2001:db8::1", "bridge.example.org", "example.org",
    "evil.internal.example.org", "internal.example.org",
    // Not every name under .internal: only the host machine's.
    "evil.internal", "metadata.google.internal", "1.1.1.1.internal",
    // Link-local: the metadata service of cloud hosts is there.
    "169.254.169.254", "169.254.10.10", "fe80::1", "[::1]",
    // Forms an address reads differently from what they say.
    "fe80::1%eth0", "::ffff:127.0.0.1", "127.1", "0177.0.0.1",
    "0x7f.0.0.1", "2130706433"
  ]) {
    assert.throws(
      () => loadConfig({ WHATTHEBRIDGE_BRIDGE_HOST: far }),
      ConfigError,
      far
    );
  }
});

test("A variable that looks like a setting and is none is found", () => {
  assert.deepEqual(unknownVariables({}), []);

  const known = Object.fromEntries([
    ...Object.values(ENVIRONMENT).map(name => [name, "x"]),
    ["WHATTHEBRIDGE_REGISTRY_PATH", "/registry/accounts.json"],
    ["PATH", "/usr/bin"],
    ["NODE_ENV", "production"],
    ["HOME", "/home/gateway"],
    ["HOSTNAME", "whatthebridge"]
  ]);

  assert.deepEqual(unknownVariables(known), []);

  // The start of the name mistyped, or in small letters.
  assert.deepEqual(
    unknownVariables({
      ...known,
      WHATTHEBRIGE_STATE_DIR: "/state",
      WHATTHEBRIDGE_STATE_DI: "/state",
      whatthebridge_oauth: "off",
      Whatthebridge_Listen_Port: "8080",
      WHTATHEBRIDGE_OAUTH: "off"
    }),
    [
      "WHATTHEBRIDGE_STATE_DI",
      "WHATTHEBRIGE_STATE_DIR",
      "WHTATHEBRIDGE_OAUTH",
      "Whatthebridge_Listen_Port",
      "whatthebridge_oauth"
    ]
  );

  assert.deepEqual(
    unknownVariables({
      ...known,
      WHATTHEBRIDGE_OAUTH_ENABLED: "off",
      WHATTHEBRIDGE_STATE_DIRECTORY: "/state",
      WHATTHEBRIDGE_CONNECTER_ORIGIN: "https://x.example.org",
      WHATTHEBRIDGE_LISTN_PORT: "8080",
      WHATTHEBRIDGE_: "x"
    }),
    [
      "WHATTHEBRIDGE_",
      "WHATTHEBRIDGE_CONNECTER_ORIGIN",
      "WHATTHEBRIDGE_LISTN_PORT",
      "WHATTHEBRIDGE_OAUTH_ENABLED",
      "WHATTHEBRIDGE_STATE_DIRECTORY"
    ]
  );
});

test("Variables that Docker links and Kubernetes put in are not taken for settings", () => {
  // For services named "whatthebridge" and "whatthebridge-gateway".
  assert.deepEqual(unknownVariables({
    WHATTHEBRIDGE_PORT: "tcp://10.0.0.7:18080",
    WHATTHEBRIDGE_PORT_18080_TCP: "tcp://10.0.0.7:18080",
    WHATTHEBRIDGE_PORT_18080_TCP_ADDR: "10.0.0.7",
    WHATTHEBRIDGE_PORT_18080_TCP_PORT: "18080",
    WHATTHEBRIDGE_PORT_18080_TCP_PROTO: "tcp",
    WHATTHEBRIDGE_SERVICE_HOST: "10.0.0.7",
    WHATTHEBRIDGE_SERVICE_PORT: "18080",
    WHATTHEBRIDGE_SERVICE_PORT_HTTP: "18080",
    WHATTHEBRIDGE_GATEWAY_SERVICE_HOST: "10.0.0.7",
    WHATTHEBRIDGE_GATEWAY_PORT: "udp://10.0.0.7:18080",
    WHATTHEBRIDGE_GATEWAY_PORT_18080_UDP_ADDR: "10.0.0.7",
    WHATTHEBRIDGE_GW_PORT_80_SCTP: "sctp://10.0.0.7:80",
    // Docker's older links.
    WHATTHEBRIDGE_GW_NAME: "/gateway/whatthebridge_gw",
    WHATTHEBRIDGE_GW_ENV_NODE_ENV: "production"
  }), []);

  // A name that ends as theirs do and holds a plain number is a
  // mistyped setting.
  assert.deepEqual(
    unknownVariables({
      WHATTHEBRIDGE_LISTEN_PORTS: "1",
      WHATTHEBRIDGE_LISEN_PORT: "8080",
      WHATTHEBRIDGE_BRIDGE_NAME: "bridge"
    }),
    ["WHATTHEBRIDGE_BRIDGE_NAME", "WHATTHEBRIDGE_LISEN_PORT", "WHATTHEBRIDGE_LISTEN_PORTS"]
  );
});

test("A value that fails its check stops the start and is not repeated", () => {
  const refused: [string, string][] = [
    ["WHATTHEBRIDGE_LISTEN_HOST", "localhost"],
    ["WHATTHEBRIDGE_LISTEN_HOST", "0.0.0.0:80"],
    ["WHATTHEBRIDGE_LISTEN_HOST", " 10.1.2.3"],
    ["WHATTHEBRIDGE_LISTEN_HOST", "10.1.2.3/8"],
    // An IPv6 zone cannot stand in an address.
    ["WHATTHEBRIDGE_LISTEN_HOST", "fe80::1%eth0"],
    ["WHATTHEBRIDGE_LISTEN_PORT", "0"],
    ["WHATTHEBRIDGE_LISTEN_PORT", "65536"],
    ["WHATTHEBRIDGE_LISTEN_PORT", "80a"],
    ["WHATTHEBRIDGE_LISTEN_PORT", "-1"],
    ["WHATTHEBRIDGE_LISTEN_PORT", "1e3"],
    ["WHATTHEBRIDGE_PUBLIC_ORIGIN", "https://wa.example.org/"],
    ["WHATTHEBRIDGE_PUBLIC_ORIGIN", "https://wa.example.org/mcp"],
    ["WHATTHEBRIDGE_PUBLIC_ORIGIN", "https://WA.example.org"],
    ["WHATTHEBRIDGE_PUBLIC_ORIGIN", "wa.example.org"],
    ["WHATTHEBRIDGE_PUBLIC_ORIGIN", "ftp://wa.example.org"],
    ["WHATTHEBRIDGE_PUBLIC_ORIGIN", "https://user@wa.example.org"],
    ["WHATTHEBRIDGE_PUBLIC_ORIGIN", "https://wa.example.org:443"],
    ["WHATTHEBRIDGE_CONNECTOR_ORIGIN", "https://links.example.org?x=1"],
    ["WHATTHEBRIDGE_CONNECTOR_ORIGIN", "null"],
    ["WHATTHEBRIDGE_OAUTH", "false"],
    ["WHATTHEBRIDGE_OAUTH", "OFF"],
    ["WHATTHEBRIDGE_OAUTH", "0"],
    ["WHATTHEBRIDGE_PAIRING_HELPER", "no"],
    ["WHATTHEBRIDGE_PAIRING_HELPER", "Off"],
    ["WHATTHEBRIDGE_PAIRING_HELPER", "manual"],
    ["WHATTHEBRIDGE_OAUTH_ISSUER", "https://id.example.org/realms/home/"],
    ["WHATTHEBRIDGE_OAUTH_ISSUER", "https://id.example.org/?a=1"],
    ["WHATTHEBRIDGE_OAUTH_ISSUER", "https://u:p@id.example.org/realms/home"],
    ["WHATTHEBRIDGE_OAUTH_ISSUER", "id.example.org/realms/home"],
    ["WHATTHEBRIDGE_OAUTH_ISSUER", "file:///etc/passwd"],
    ["WHATTHEBRIDGE_OAUTH_INTERNAL_URL", "http://keycloak:8080/realms/home#x"],
    ["WHATTHEBRIDGE_OAUTH_CLIENT_ID", "has space"],
    ["WHATTHEBRIDGE_OAUTH_CLIENT_ID", "x".repeat(129)],
    ["WHATTHEBRIDGE_BRIDGE_HOST", "http://bridge"],
    ["WHATTHEBRIDGE_BRIDGE_HOST", "bridge:8080"],
    ["WHATTHEBRIDGE_BRIDGE_HOST", "bridge/mcp"],
    ["WHATTHEBRIDGE_BRIDGE_HOST", "Bridge"],
    ["WHATTHEBRIDGE_BRIDGE_HOST", "user@bridge"],
    ["WHATTHEBRIDGE_BRIDGE_HOST", "-bridge"],
    ["WHATTHEBRIDGE_BRIDGE_HOST", "x".repeat(64)],
    ["WHATTHEBRIDGE_BRIDGE_HOST", "bridge.example.org"],
    ["WHATTHEBRIDGE_STATE_DIR", "state"],
    ["WHATTHEBRIDGE_STATE_DIR", "/var/../etc"],
    ["WHATTHEBRIDGE_STATE_DIR", "/var/lib\0/x"],
    ["WHATTHEBRIDGE_STATE_DIR", "/var/lib/whatthebridge "],
    ["WHATTHEBRIDGE_STATE_DIR", " /var/lib/whatthebridge"]
  ];

  for (const [variable, value] of refused) {
    assert.throws(
      () => loadConfig({ [variable]: value }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError, `${variable}=${value}`);
        assert.ok(error.message.startsWith(`${variable}: `));
        // The message names the variable and the rule, not the value.
        assert.ok(
          !error.message.includes(value),
          `${variable}: the message repeats the value`
        );

        return true;
      },
      `${variable} accepted a bad value`
    );
  }
});

test("An IPv6 bridge host stands in brackets in an address", () => {
  assert.equal(hostForUrl("::1"), "[::1]");
  assert.equal(hostForUrl("127.0.0.1"), "127.0.0.1");
  assert.equal(hostForUrl("bridge"), "bridge");
});

// The whole way from the environment of a real process to the
// addresses the Gateway uses.
function inProcess(
  env: Record<string, string>,
  expression: string
): unknown {
  const output = execFileSync(
    process.execPath,
    [
      "--import", "tsx", "--input-type=module", "-e",
      `const i = await import("./src/instances.ts");
       const c = await import("./src/config.ts");
       console.log(JSON.stringify(${expression}));`
    ],
    {
      env: { PATH: process.env.PATH ?? "", ...env },
      encoding: "utf8"
    }
  );

  return JSON.parse(output);
}

test("The bridge host of the environment reaches every bridge address", () => {
  const expression =
    `[i.upstreamUrl("personal"), i.bridgeHealthUrl("friend-a"), ` +
    `i.bridgePairUrl("friend-d"), c.config.bridgeHost]`;

  assert.deepEqual(inProcess({}, expression), [
    "http://127.0.0.1:18081/mcp",
    "http://127.0.0.1:18101/healthz",
    "http://127.0.0.1:18104/pair",
    "127.0.0.1"
  ]);

  assert.deepEqual(
    inProcess({ WHATTHEBRIDGE_BRIDGE_HOST: "bridge" }, expression),
    [
      "http://bridge:18081/mcp",
      "http://bridge:18101/healthz",
      "http://bridge:18104/pair",
      "bridge"
    ]
  );

  assert.deepEqual(
    inProcess({ WHATTHEBRIDGE_BRIDGE_HOST: "fd00::2" }, expression),
    [
      "http://[fd00::2]:18081/mcp",
      "http://[fd00::2]:18101/healthz",
      "http://[fd00::2]:18104/pair",
      "fd00::2"
    ]
  );
});

test("A bad variable stops a real process before it listens", () => {
  assert.throws(
    () => inProcess({ WHATTHEBRIDGE_LISTEN_PORT: "eighty" }, "c.config.port"),
    (error: unknown) => {
      const stderr = String((error as { stderr?: unknown }).stderr);

      assert.match(stderr, /ConfigError: WHATTHEBRIDGE_LISTEN_PORT: /);

      return true;
    }
  );
});

// --------------------------------------------------- OAuth switched off

function appWithOauth(oauthEnabled: boolean) {
  return createApp({
    registry: new AccountRegistry([]),
    oauthEnabled,
    healthFetcher: async () => {
      throw new TypeError("fetch failed: nothing listens");
    }
  });
}

test("OAuth on: /mcp asks for a sign-in and the metadata is served", async () => {
  const gateway = appWithOauth(true);

  try {
    const mcp = await gateway.app.request("/mcp", { method: "POST" });

    assert.equal(mcp.status, 401);
    assert.match(
      mcp.headers.get("WWW-Authenticate") ?? "",
      /^Bearer resource_metadata="/
    );

    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp"
    ]) {
      const metadata = await gateway.app.request(path);

      assert.equal(metadata.status, 200);
      assert.ok(
        Array.isArray((await metadata.json()).authorization_servers)
      );
    }
  } finally {
    await gateway.close();
  }
});

test("OAuth off: /mcp and the metadata answer as unknown paths, with no challenge", async () => {
  const gateway = appWithOauth(false);

  try {
    for (const [path, method] of [
      ["/mcp", "POST"],
      ["/mcp", "GET"],
      ["/.well-known/oauth-protected-resource", "GET"],
      ["/.well-known/oauth-protected-resource/mcp", "GET"]
    ] as const) {
      const response = await gateway.app.request(path, {
        method,
        headers: { Authorization: "Bearer anything" }
      });

      assert.equal(response.status, 404, `${method} ${path}`);
      assert.deepEqual(await response.json(), { error: "not_found" });
      assert.equal(response.headers.get("WWW-Authenticate"), null);
    }

    // The other addresses are as before.
    assert.equal((await gateway.app.request("/livez")).status, 200);
  } finally {
    await gateway.close();
  }
});

test("OAuth off: the issuer is not asked and does not count against health", async () => {
  const asked: string[] = [];

  const options = {
    registry: new AccountRegistry([]),
    fetcher: (async (input: Parameters<typeof fetch>[0]) => {
      asked.push(String(input));
      throw new TypeError("fetch failed: nothing listens");
    }) as typeof fetch
  };

  const off = await createHealthChecks({
    ...options,
    oauthEnabled: false
  }).diagnostics();

  assert.equal(off.keycloak, "disabled");
  assert.equal(off.healthy, true);
  assert.equal(off.scope, "none");
  assert.deepEqual(asked, []);

  // The same world with OAuth on: the issuer is asked, is not there,
  // and no account works.
  const on = await createHealthChecks({
    ...options,
    oauthEnabled: true
  }).diagnostics();

  assert.equal(on.keycloak, "unavailable");
  assert.equal(on.healthy, false);
  assert.equal(on.scope, "global");
  assert.equal(asked.length, 1);
  assert.match(asked[0]!, /\/\.well-known\/openid-configuration$/);
});

test("OAuth off: an oversized body to /mcp is an unknown path too", async () => {
  const gateway = appWithOauth(false);

  try {
    const response = await gateway.app.request("/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(64 * 1024 * 1024)
      },
      body: "{}"
    });

    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: "not_found" });
  } finally {
    await gateway.close();
  }

  // With OAuth on, a caller without a sign-in is asked for one before
  // the body is looked at. (The limit for a signed-in caller:
  // request-limits.test.ts.)
  const guarded = appWithOauth(true);

  try {
    const response = await guarded.app.request("/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(64 * 1024 * 1024)
      },
      body: "{}"
    });

    assert.equal(response.status, 401);
  } finally {
    await guarded.close();
  }
});

// ------------------------------- OAuth off: a key is the only way in

const SUBJECT = "11111111-1111-4111-8111-111111111111";

function healthOf(options: {
  oauthEnabled: boolean;
  connector: string | null | Error;
}) {
  return createHealthChecks({
    registry: new AccountRegistry([{
      subject: SUBJECT,
      instance: "friend-a",
      enabled: true,
      permissionLevel: "full"
    }]),
    internalToken: () => "ab".repeat(32),
    oauthEnabled: options.oauthEnabled,
    connectorFile: () => {
      if (options.connector instanceof Error) throw options.connector;

      return options.connector;
    },
    fetcher: (async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);

      if (url.endsWith("/healthz")) return new Response("ok\n");

      // The issuer answers as it should.
      return Response.json({
        issuer: "https://auth.gateway.example/realms/whatthebridge",
        jwks_uri: "https://auth.gateway.example/realms/whatthebridge" +
          "/protocol/openid-connect/certs"
      });
    }) as typeof fetch
  }).diagnostics();
}

const CONNECTOR = [
  `CONNECTOR_KEY_SHA256=${"0f".repeat(32)}`,
  `SUBJECT=${SUBJECT}`,
  "ISSUED_AT=1797638400",
  ""
].join("\n");

test("OAuth off: an instance without a readable connector file is not usable", async () => {
  const good = await healthOf({ oauthEnabled: false, connector: CONNECTOR });

  assert.equal(good.healthy, true);
  assert.deepEqual(good.usableInstances, ["friend-a"]);
  assert.equal(good.instances[0]?.connector, "ok");

  for (const connector of [
    null,
    "",
    "CONNECTOR_KEY_SHA256=short\n",
    new Error("EACCES"),
    // A good file for a subject the registry does not give this
    // instance: its key opens nothing.
    CONNECTOR.replace(SUBJECT, "22222222-2222-4222-8222-222222222222")
  ]) {
    const bad = await healthOf({ oauthEnabled: false, connector });

    assert.equal(bad.healthy, false, String(connector));
    assert.deepEqual(bad.usableInstances, []);
    assert.deepEqual(bad.degradedInstances, ["friend-a"]);
    assert.equal(bad.scope, "instance");
    assert.equal(bad.instances[0]?.connector, "missing");
    assert.equal(bad.instances[0]?.usable, false);
  }
});

test("OAuth on: the connector file is not part of health, as before", async () => {
  for (const connector of [CONNECTOR, null]) {
    const result = await healthOf({ oauthEnabled: true, connector });

    assert.equal(result.healthy, true);
    assert.deepEqual(result.usableInstances, ["friend-a"]);
    assert.deepEqual(result.instances, [{
      instance: "friend-a",
      credentials: "ok",
      bridge: "reachable",
      usable: true
    }]);
  }
});

// ------------------------------------------------- the real start

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync as writeFile } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A port nobody listens on now.
async function freePort(): Promise<number> {
  const { createServer } = await import("node:net");
  const server = createServer();

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));

  const { port } = server.address() as { port: number };

  await new Promise(resolve => server.close(resolve));

  return port;
}

function start(env: Record<string, string>) {
  return spawnSync(
    process.execPath,
    ["--import", "tsx", "src/index.ts"],
    {
      env: { PATH: process.env.PATH ?? "", ...env },
      encoding: "utf8",
      timeout: 20000
    }
  );
}

test("A mistyped variable name stops the start; the line names it, not its value", () => {
  const result = start({
    WHATTHEBRIDGE_OAUTH_ENABLED: "off-SECRET-VALUE",
    // A bad value too: the unknown name is found first.
    WHATTHEBRIDGE_LISTEN_PORT: "eighty"
  });

  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stderr.trim()), {
    event: "gateway_start_refused",
    reason: "unknown_variables",
    variables: ["WHATTHEBRIDGE_OAUTH_ENABLED"]
  });
  assert.ok(!result.stderr.includes("SECRET-VALUE"));
  assert.ok(!result.stdout.includes("gateway_started"));
});

test("A value that fails its check stops the start with one line", () => {
  const result = start({ WHATTHEBRIDGE_LISTEN_PORT: "eighty-SECRET-VALUE" });

  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stderr.trim()), {
    event: "gateway_start_refused",
    reason: "invalid_setting",
    setting: "WHATTHEBRIDGE_LISTEN_PORT: must be a port number from 1 to 65535"
  });
  assert.ok(!result.stderr.includes("SECRET-VALUE"));
  assert.equal(result.stdout.trim(), "");

  // Settings that do not fit together are reported the same way.
  const half = start({ WHATTHEBRIDGE_PUBLIC_ORIGIN: "https://wa.example.org" });

  assert.equal(half.status, 1);
  assert.equal(
    JSON.parse(half.stderr.trim()).reason,
    "invalid_setting"
  );
  assert.match(JSON.parse(half.stderr.trim()).setting, /^WHATTHEBRIDGE_OAUTH: /);
});

test("A state directory that cannot be used stops the start", async () => {
  const parent = mkdtempSync(join(tmpdir(), "whatthebridge-start-"));

  try {
    const file = join(parent, "a-file");

    writeFile(file, "not a directory");

    for (const [directory, code] of [
      [join(parent, "missing"), "ENOENT"],
      [file, "ENOTDIR"]
    ] as const) {
      const result = start({
        WHATTHEBRIDGE_STATE_DIR: directory,
        WHATTHEBRIDGE_LISTEN_PORT: String(await freePort())
      });

      assert.equal(result.status, 1, directory);
      // The last line says why the start was refused.
      assert.deepEqual(JSON.parse(result.stderr.trim().split("\n").at(-1)!), {
        event: "gateway_start_refused",
        reason: "state_directory_unusable",
        variable: "WHATTHEBRIDGE_STATE_DIR",
        code
      });
      assert.ok(!result.stdout.includes("gateway_started"));
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("The start line is written when the Gateway listens, with the addresses in effect", async () => {
  const state = mkdtempSync(join(tmpdir(), "whatthebridge-start-"));
  const port = await freePort();

  const child = spawn(
    process.execPath,
    ["--import", "tsx", "src/index.ts"],
    {
      env: {
        PATH: process.env.PATH ?? "",
        WHATTHEBRIDGE_LISTEN_PORT: String(port),
        WHATTHEBRIDGE_PUBLIC_ORIGIN: `http://localhost:${port}`,
        WHATTHEBRIDGE_OAUTH: "off",
        WHATTHEBRIDGE_BRIDGE_HOST: "bridge",
        WHATTHEBRIDGE_STATE_DIR: state,
        WHATTHEBRIDGE_PAIRING_HELPER: "off"
      },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );

  try {
    const line = await new Promise<string>((resolve, reject) => {
      let output = "";
      const timer = setTimeout(
        () => reject(new Error(`no start line: ${output}`)),
        20000
      );

      child.stdout.on("data", chunk => {
        output += String(chunk);

        const found = output
          .split("\n")
          .find(item => item.includes("gateway_started"));

        if (found) {
          clearTimeout(timer);
          resolve(found);
        }
      });

      child.on("exit", () => {
        clearTimeout(timer);
        reject(new Error(`exited before the start line: ${output}`));
      });
    });

    const started = JSON.parse(line);

    assert.equal(started.host, "127.0.0.1");
    assert.equal(started.port, port);
    assert.equal(started.publicOrigin, `http://localhost:${port}`);
    // Derived from the public origin: shown, so it is no surprise.
    assert.equal(started.connectorOrigin, `http://localhost:${port}`);
    assert.equal(started.bridgeHost, "bridge");
    assert.equal(started.oauth, "off");
    assert.equal(started.issuer, undefined);
    assert.equal(started.state, "directory");
    assert.equal(started.pairingHelper, "off");

    // It listens when the line is there.
    const live = await fetch(`http://127.0.0.1:${port}/livez`);

    assert.equal(live.status, 200);
  } finally {
    child.kill("SIGTERM");
    await new Promise(resolve => child.once("exit", resolve));
    rmSync(state, { recursive: true, force: true });
  }
});

test("A port that is taken does not write a start line", async () => {
  const { createServer } = await import("node:net");
  const taken = createServer();

  await new Promise<void>(resolve =>
    taken.listen(0, "127.0.0.1", resolve)
  );

  const { port } = taken.address() as { port: number };

  try {
    const result = start({ WHATTHEBRIDGE_LISTEN_PORT: String(port) });

    assert.notEqual(result.status, 0);
    assert.ok(!result.stdout.includes("gateway_started"));
    assert.match(result.stderr, /EADDRINUSE/);
  } finally {
    await new Promise(resolve => taken.close(resolve));
  }
});
