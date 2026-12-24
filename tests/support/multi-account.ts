// Fixture for the multi-account isolation tests.
//
// It builds the real Gateway application with:
//   - real JWT verification (a local test key instead of Keycloak);
//   - the real file registry (a temporary file);
//   - the real MCP handler and the real upstream client;
//   - synthetic in-memory bridges instead of the network.
//
// All identities, tokens and WhatsApp data are synthetic.

import assert from "node:assert/strict";

import {
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";

import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  SignJWT,
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  type JWTPayload
} from "jose";

import {
  Client,
  StreamableHTTPClientTransport
} from "@modelcontextprotocol/client";

import { createApp } from "../../src/app.js";
import { createAuthenticator } from "../../src/auth.js";
import { config } from "../../src/config.js";
import { FileAccountRegistry } from "../../src/registry.js";
import type { WhatsNewStore } from "../../src/whats-new.js";

import {
  INSTANCE_NAMES,
  type InstanceName
} from "../../src/instances.js";

import {
  createBridgeNetwork,
  type BridgeNetwork
} from "./mock-bridge.js";

export const SUBJECTS: Record<InstanceName, string> = {
  personal: "11111111-1111-4111-8111-111111111111",
  "friend-a": "22222222-2222-4222-8222-222222222222",
  "friend-b": "33333333-3333-4333-8333-333333333333",
  "friend-c": "44444444-4444-4444-8444-444444444444",
  "friend-d": "55555555-5555-4555-8555-555555555555",
  "friend-e": "66666666-6666-4666-8666-666666666666"
};

// A valid Keycloak identity that has no registry entry.
export const UNREGISTERED_SUBJECT =
  "99999999-9999-4999-8999-999999999999";

export interface TestAccount {
  subject: string;
  instance: InstanceName;
  enabled: boolean;
  permissionLevel?: "core" | "extended" | "full";
  revokedBefore?: number;
}

export function defaultAccounts(): TestAccount[] {
  return INSTANCE_NAMES.map(instance => ({
    subject: SUBJECTS[instance],
    instance,
    enabled: true,
    permissionLevel: "full" as const
  }));
}

const trusted = await generateKeyPair("RS256");
const untrusted = await generateKeyPair("RS256");

const authenticate = createAuthenticator(
  createLocalJWKSet({
    keys: [{
      ...(await exportJWK(trusted.publicKey)),
      kid: "trusted-test-key",
      alg: "RS256",
      use: "sig"
    }]
  })
);

export interface SignOptions {
  scope?: string;
  issuedAt?: number;
  lifetime?: number;
  claims?: Record<string, unknown>;
  key?: "trusted" | "untrusted";
}

export async function sign(
  subject: string,
  options: SignOptions = {}
): Promise<string> {
  const issuedAt =
    options.issuedAt ?? Math.floor(Date.now() / 1000);

  const claims: JWTPayload = {
    iss: config.issuer,
    aud: config.resource,
    sub: subject,
    azp: config.clientId,
    typ: "Bearer",
    scope: options.scope ?? "openid whatsapp:full",
    iat: issuedAt,
    exp: issuedAt + (options.lifetime ?? 300),
    ...options.claims
  };

  return new SignJWT(claims)
    .setProtectedHeader({
      alg: "RS256",
      kid: "trusted-test-key",
      typ: "JWT"
    })
    .sign(
      options.key === "untrusted"
        ? untrusted.privateKey
        : trusted.privateKey
    );
}

export interface ToolOutcome {
  isError: boolean;
  text: string;
  payload: Record<string, unknown> | null;
}

export interface ConnectOptions {
  // Changes each outgoing request (headers, URL) before it reaches
  // the Gateway. Used for spoofing attempts.
  mutate?: (request: Request) => Request;
  mode?: "legacy" | { pin: string };
}

export interface MultiAccountFixture {
  network: BridgeNetwork;
  // Connector files (content) by instance, as whatthebridge-instancectl
  // writes them. Empty: no connector link exists.
  connectors: Map<InstanceName, string>;
  // Links files (content) by instance, as ./setup.sh link writes
  // them. Empty: no named link exists.
  links: Map<InstanceName, string>;
  // "jumped": how far the clock of the host was set forward, so that
  // "now - jumped" is the time that really went by (milliseconds).
  clock: { now: number; jumped: number };
  // token: sent as "Authorization: Bearer <token>" (a connector
  // key in the header form).
  connectPath(path: string, token?: string | null): Promise<Client>;
  logs: string[];
  transcript: string[];
  app: ReturnType<typeof createApp>["app"];
  setAccounts(accounts: TestAccount[]): void;
  breakRegistry(): void;
  wrongCredential(instance: InstanceName, token: string): void;
  missingCredential(instance: InstanceName): void;
  request(path: string, init?: RequestInit): Promise<Response>;
  post(
    token: string | null,
    body: unknown,
    options?: { path?: string; headers?: Record<string, string> }
  ): Promise<{ status: number; text: string; headers: Headers }>;
  connect(token: string, options?: ConnectOptions): Promise<Client>;
  call(
    client: Client,
    name: string,
    args?: Record<string, unknown>
  ): Promise<ToolOutcome>;
  // Everything a client received, plus every log line.
  observableText(): string;
  close(): Promise<void>;
}

// The settings a test may give its Gateway in place of the defaults.
export interface FixtureOptions {
  // False: as WHATTHEBRIDGE_PAIRING_HELPER=off. Not given: on, whatever
  // the environment of the test run says.
  pairingHelper?: boolean;
  // Where whats_new keeps its places. Not given: in memory.
  whatsNewStore?: WhatsNewStore;
}

export function createFixture(
  accounts: TestAccount[] = defaultAccounts(),
  options: FixtureOptions = {}
): MultiAccountFixture {
  const directory = mkdtempSync(
    join(tmpdir(), "whatthebridge-multi-account-")
  );

  const path = join(directory, "accounts.json");

  function setAccounts(next: TestAccount[]) {
    const temporary = join(directory, "accounts.tmp");

    writeFileSync(
      temporary,
      JSON.stringify(next),
      { mode: 0o600 }
    );

    renameSync(temporary, path);
  }

  setAccounts(accounts);

  const network = createBridgeNetwork();

  const credentialOverrides =
    new Map<InstanceName, string | null>();

  const connectors = new Map<InstanceName, string>();
  const links = new Map<InstanceName, string>();
  const clock = { now: Date.now(), jumped: 0 };

  const logs: string[] = [];
  const transcript: string[] = [];
  const pending: Promise<void>[] = [];

  const original = {
    log: console.log,
    warn: console.warn,
    error: console.error
  };

  const capture = (...values: unknown[]) => {
    logs.push(values.map(String).join(" "));
  };

  console.log = capture;
  console.warn = capture;
  console.error = capture;

  const gateway = createApp({
    registry: new FileAccountRegistry(path),
    authenticateUser: authenticate,

    internalToken(instance) {
      const name = instance as InstanceName;

      if (credentialOverrides.has(name)) {
        const override = credentialOverrides.get(name);

        if (override === null || override === undefined) {
          throw new Error("ENOENT: synthetic missing credential");
        }

        return override;
      }

      const bridge = network.bridges[name];

      if (!bridge) {
        throw new Error("Unknown instance");
      }

      return bridge.token;
    },

    upstreamFetch: network.fetch,
    healthFetcher: network.healthFetch,
    connectorFile: instance => connectors.get(instance) ?? null,
    linksFile: instance => links.get(instance) ?? null,
    now: () => clock.now,
    elapsed: () => clock.now - clock.jumped,
    pairingHelper: options.pairingHelper ?? true,
    ...(options.whatsNewStore
      ? { whatsNewStore: options.whatsNewStore }
      : {})
  });

  function remember(response: Response): Response {
    const copy = response.clone();

    const headerText = [...copy.headers.entries()]
      .map(([key, value]) => `${key}: ${value}`)
      .join("\n");

    pending.push(
      copy.text().then(
        body => {
          transcript.push(headerText + "\n" + body);
        },
        () => {
          transcript.push(headerText);
        }
      )
    );

    return response;
  }

  async function request(
    path: string,
    init?: RequestInit
  ): Promise<Response> {
    return remember(
      await gateway.app.request(path, init)
    );
  }

  const clients: Client[] = [];
  let closed = false;

  async function connectAt(
    url: string,
    token: string | null,
    options: ConnectOptions = {}
  ): Promise<Client> {
    const client = new Client(
      {
        name: "whatthebridge-isolation-test",
        version: "1.0.0"
      },
      {
        versionNegotiation: {
          mode: options.mode ?? "legacy"
        }
      }
    );

    const transport = new StreamableHTTPClientTransport(
      new URL(url),
      {
        fetch: async (input, init) => {
          let outgoing = new Request(input, init);

          if (token !== null) {
            const headers = new Headers(outgoing.headers);

            headers.set("Authorization", `Bearer ${token}`);
            outgoing = new Request(outgoing, { headers });
          }

          if (options.mutate) {
            outgoing = options.mutate(outgoing);
          }

          return remember(
            await gateway.app.fetch(outgoing)
          );
        }
      }
    );

    await client.connect(transport);

    clients.push(client);

    return client;
  }

  return {
    network,
    connectors,
    links,
    clock,
    logs,
    transcript,
    app: gateway.app,
    setAccounts,

    breakRegistry() {
      writeFileSync(path, "{not json", { mode: 0o600 });
    },

    wrongCredential(instance, token) {
      credentialOverrides.set(instance, token);
    },

    missingCredential(instance) {
      credentialOverrides.set(instance, null);
    },

    request,

    async post(token, body, options = {}) {
      const response = await request(
        options.path ?? "/mcp",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            ...(token
              ? { Authorization: `Bearer ${token}` }
              : {}),
            ...options.headers
          },
          body: JSON.stringify(body)
        }
      );

      return {
        status: response.status,
        text: await response.text(),
        headers: response.headers
      };
    },

    async connect(token, options = {}) {
      return connectAt("http://localhost/mcp", token, options);
    },

    async connectPath(path, token = null) {
      return connectAt(`http://localhost${path}`, token);
    },

    async call(client, name, args = {}) {
      const result = await client.callTool({
        name,
        arguments: args
      });

      const content = result.content as
        { type: string; text?: string }[];

      const text = content
        .map(item => item.text ?? "")
        .join("\n");

      let payload: Record<string, unknown> | null = null;

      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }

      return {
        isError: result.isError === true,
        text,
        payload
      };
    },

    observableText() {
      return [...transcript, ...logs].join("\n");
    },

    async close() {
      if (closed) return;
      closed = true;

      for (const client of clients) {
        try {
          await client.close();
        } catch {
          // The test already has its result.
        }
      }

      await Promise.allSettled(pending);

      try {
        await gateway.close();
      } finally {
        console.log = original.log;
        console.warn = original.warn;
        console.error = original.error;

        rmSync(directory, {
          recursive: true,
          force: true
        });
      }
    }
  };
}

// Runs a test body with a fixture and always releases it.
export async function withFixture(
  body: (fixture: MultiAccountFixture) => Promise<void>,
  accounts?: TestAccount[],
  options?: FixtureOptions
): Promise<void> {
  const fixture = createFixture(accounts, options);

  try {
    await body(fixture);
  } finally {
    await fixture.close();
  }
}

// Fails if any text that a client or a log reader can see holds a
// bridge token, or data of an instance other than `allowed`.
export function assertNoLeak(
  fixture: MultiAccountFixture,
  text: string,
  allowed: InstanceName[] = []
): void {
  for (const token of fixture.network.allTokens()) {
    assert.equal(
      text.includes(token),
      false,
      "A bridge token is visible"
    );
  }

  for (const name of INSTANCE_NAMES) {
    if (allowed.includes(name)) continue;

    assert.equal(
      text.includes(fixture.network.bridges[name].marker),
      false,
      `Data of ${name} is visible`
    );
  }
}
