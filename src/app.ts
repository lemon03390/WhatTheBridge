import {
  requestLogFields,
  setRequestInstance,
  setRequestPermission
} from "./request-context.js";
import { createHash } from "node:crypto";

import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";

import { config } from "./config.js";
import { createHealthChecks } from "./health.js";
import { httpLogging } from "./logging.js";

import {
  authenticate,
  AuthorizationError
} from "./auth.js";

import {
  protectedResourceMetadata,
  authenticationChallenge
} from "./discovery.js";

import {
  RegistryUnavailableError,
  type RegistryProvider
} from "./registry.js";
import {
  effectivePermission,
  type PermissionLevel
} from "./permissions.js";
import { getInternalToken } from "./credentials.js";
import {
  connectorKeyFromHeaders,
  presentedConnectorKey,
  readConnectorFile,
  resolveConnectorKey,
  type ConnectorRecord
} from "./connectors.js";
import {
  PAGE_HEADERS,
  createPairing,
  pageCode,
  pageInvalid,
  pageLinked,
  pageNoCode,
  pageWaiting
} from "./pairing.js";
import type { InstanceName } from "./instances.js";
import { pageSetup } from "./setup-page.js";
import {
  MemoryWhatsNewStore,
  type WhatsNewStore
} from "./whats-new.js";

import {
  createWhatTheBridgeMcpHandler
} from "./mcp/server.js";
import { GATEWAY_VERSION } from "./version.js";

// The host of an Origin header, in a form that is safe to log: a
// plain host name with an optional port, or a fixed word. The header
// is request input; nothing else of it reaches the log.
export function originHostForLog(origin: string): string {
  if (origin === "null") return "null";

  if (origin.length > 120) return "invalid";

  const label = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";

  const match = origin.match(new RegExp(
    `^https?://(${label}(?:\\.${label})*)(?::([0-9]{1,5}))?$`, "i"
  ));

  if (!match?.[1]) return "invalid";

  if (match[2] !== undefined && Number(match[2]) > 65535) {
    return "invalid";
  }

  return match[1].toLowerCase() +
    (match[2] !== undefined ? `:${match[2]}` : "");
}

const MAX_REQUEST_BYTES = 32 * 1024 * 1024;
const MAX_REQUESTS_PER_MINUTE = 120;
const MAX_CONCURRENT_PER_USER = 4;

export interface GatewayDependencies {
  registry: RegistryProvider;
  healthFetcher?: typeof fetch;
  authenticateUser?: typeof authenticate;
  internalToken?: typeof getInternalToken;
  mcp?: ReturnType<typeof createWhatTheBridgeMcpHandler>;
  // Tests only: replaces the network call to the bridges. The
  // address and the token still come from the registry entry.
  upstreamFetch?: typeof fetch;
  // Tests only: the content of a connector file, or null.
  connectorFile?: (instance: InstanceName) => string | null;
  // Tests only: the clock of the pairing links.
  now?: () => number;
  // Tests only: replaces the setting WHATTHEBRIDGE_OAUTH.
  oauthEnabled?: boolean;
  // Tests only: replaces the setting WHATTHEBRIDGE_PAIRING_HELPER.
  pairingHelper?: boolean;
  // Where whats_new keeps the place of each reader. The start gives
  // the store of the state directory (index.ts); with none given the
  // places live in memory.
  whatsNewStore?: WhatsNewStore;
}

interface Identity {
  subject: string;
  issuedAt: number;
  // OAuth scopes, or null for a connector link (the registry's
  // permission level applies alone).
  scopes: string[] | null;
  connector: ConnectorRecord | null;
}

export function createApp(
  deps: GatewayDependencies
) {
  const app = new Hono();

  app.use("*", httpLogging);

  const authenticateUser =
    deps.authenticateUser ?? authenticate;

  const internalToken =
    deps.internalToken ?? getInternalToken;

  const mcp =
    deps.mcp ?? createWhatTheBridgeMcpHandler();

  const connectorFile =
    deps.connectorFile ?? readConnectorFile;

  const oauthEnabled =
    deps.oauthEnabled ?? config.oauthEnabled;

  const pairingHelper =
    deps.pairingHelper ?? config.pairingHelper;

  const whatsNewStore: WhatsNewStore =
    deps.whatsNewStore ?? new MemoryWhatsNewStore();

  const now = deps.now ?? Date.now;

  const pairing = createPairing({
    origin: config.connectorOrigin,
    fetcher: deps.healthFetcher ?? deps.upstreamFetch ?? fetch,
    internalToken,
    ...(deps.now ? { now: deps.now } : {})
  });

  const rateLimits = new Map<
    string,
    { start: number; count: number }
  >();

  const activeRequests =
    new Map<string, number>();

  function allowRequest(subject: string): boolean {
    const now = Date.now();

    for (const [key, entry] of rateLimits) {
      if (now - entry.start >= 60000) {
        rateLimits.delete(key);
      }
    }

    const current = rateLimits.get(subject);

    if (!current) {
      rateLimits.set(subject, {
        start: now,
        count: 1
      });

      return true;
    }

    if (current.count >= MAX_REQUESTS_PER_MINUTE) {
      return false;
    }

    current.count++;
    return true;
  }

  app.use("*", async (c, next) => {
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");

    const origin = c.req.header("Origin");

    if (origin && origin !== config.publicOrigin) {
      // A connector key is in every request of its account, and no
      // web page can know it. So a foreign Origin on a key address
      // is no sign of an attack: some AI clients send one from their
      // own cloud. The request goes on to the key check (a missing
      // or wrong key still gets 404). The host is logged, to learn
      // which clients send it.
      if (c.req.path.startsWith("/c/")) {
        console.log(JSON.stringify({
          event: "foreign_origin",
          ...requestLogFields(),
          originHost: originHostForLog(origin)
        }));
      } else {
        console.warn(JSON.stringify({
          event: "authorization_denied",
          ...requestLogFields(),
          reason: "invalid_origin",
          originHost: originHostForLog(origin)
        }));

        return c.json(
          { error: "invalid_origin" },
          403
        );
      }
    }

    await next();
  });

  const health = createHealthChecks({
    registry: deps.registry,
    internalToken,
    fetcher: deps.healthFetcher,
    oauthEnabled,
    connectorFile
  });

  app.get("/livez", c => c.json({
    status: "ok",
    service: "whatthebridge-gateway",
    version: GATEWAY_VERSION
  }));

  app.get("/readyz", c => {
    const result = health.readiness();

    return c.json({
      status: result.ready ? "ok" : "degraded",
      ...result
    }, result.ready ? 200 : 503);
  });

  app.get("/healthz", async c => {
    const result = await health.diagnostics();

    return c.json({
      status: result.healthy ? "ok" : "degraded",
      service: "whatthebridge-gateway",
      version: GATEWAY_VERSION,
      // True when at least one account can use MCP now. With
      // several accounts, one failed bridge sets "scope":"instance"
      // and "status":"degraded" but leaves mcp_ready true.
      mcp_ready: result.usableInstances.length > 0,
      protocolMode: "dual-stateless",
      ...result
    }, result.healthy ? 200 : 503);
  });

  // With OAuth switched off there is no sign-in to describe and none
  // to ask for: the metadata addresses and /mcp (with its body limit)
  // are not registered, so they answer as any unknown path. A
  // challenge that names an issuer nobody runs would send an AI
  // client to a dead address.
  if (oauthEnabled) {
    app.get(
      "/.well-known/oauth-protected-resource",
      c => c.json(protectedResourceMetadata())
    );

    app.get(
      "/.well-known/oauth-protected-resource/mcp",
      c => c.json(protectedResourceMetadata())
    );
  }

  if (oauthEnabled) app.use("/mcp", bodyLimit({
    maxSize: MAX_REQUEST_BYTES,
    onError: c => c.json(
      { error: "request_too_large" },
      413
    )
  }));

  app.use("/c/*", bodyLimit({
    maxSize: MAX_REQUEST_BYTES,
    onError: c => c.json(
      { error: "request_too_large" },
      413
    )
  }));

  // A connector key is the only credential of its request. A missing
  // or unknown key gets the same answer as an unknown path, and no
  // OAuth challenge: there is nothing to sign in to.
  async function serveConnectorKey(
    c: Context,
    key: string | null
  ) {
    const record = key === null
      ? null
      : resolveConnectorKey(key, connectorFile);

    if (!record) {
      console.warn(JSON.stringify({
        event: "authorization_denied",
        ...requestLogFields(),
        reason: "unknown_connector"
      }));

      return c.json({ error: "not_found" }, 404);
    }

    return serve(c, {
      subject: record.subject,
      issuedAt: record.issuedAt,
      scopes: null,
      connector: record
    });
  }

  // The key in the path: a connector link.
  app.all("/c/:key/mcp", c =>
    serveConnectorKey(c, presentedConnectorKey(c.req.param("key")))
  );

  // The same key in a header, for a client that keeps secrets in a
  // credential store and not in an address. An OAuth access token
  // is not accepted here (it does not have the shape of a key).
  app.all("/c/mcp", c =>
    serveConnectorKey(
      c,
      connectorKeyFromHeaders(name => c.req.header(name))
    )
  );

  // The set-up page of a key (see setup-page.ts): what to do in each
  // AI client, for the holder of the key. Shown only while the key
  // works: an unknown, replaced or closed key gets the answer of an
  // unknown path.
  app.get("/c/:key/setup", async c => {
    // The address of the page is made by the tool: the key as it
    // is, in no other written form.
    const param = c.req.param("key") ?? "";
    const record = resolveConnectorKey(param, connectorFile);
    const key = record ? param : null;

    let account: ReturnType<RegistryProvider["resolve"]> = null;

    if (key !== null && record) {
      try {
        account = deps.registry.resolve(
          record.subject,
          record.issuedAt
        );
      } catch (error) {
        if (!(error instanceof RegistryUnavailableError)) {
          throw error;
        }

        console.warn(JSON.stringify({
          event: "account_registry_unavailable",
          ...requestLogFields(),
        }));

        return c.json({ error: "registry_unavailable" }, 503);
      }
    }

    if (
      key === null ||
      !record ||
      !account ||
      account.instance !== record.instance
    ) {
      console.warn(JSON.stringify({
        event: "authorization_denied",
        ...requestLogFields(),
        reason: "unknown_connector"
      }));

      return c.json({ error: "not_found" }, 404);
    }

    setRequestInstance(account.instance);

    // The owner's WhatsApp is linked. For a friend, ask the bridge
    // (bounded by the probe time-out of pairing.state): a room made
    // on the entry page is linked before its key exists. Only
    // "linked" counts; any other answer shows the connect steps.
    const owner = account.instance === "personal";
    const linked = owner ||
      (await pairing.state(account.instance)) === "linked";

    return c.body(
      pageSetup({
        link: `${config.connectorOrigin}/c/${key}/mcp`,
        headerUrl: `${config.connectorOrigin}/c/mcp`,
        key,
        owner,
        linked
      }),
      200,
      PAGE_HEADERS
    );
  });

  // The QR page of a pairing link (see pairing.ts).
  app.get("/qr/:token", async c => {
    const instance = pairing.lookup(c.req.param("token"));

    if (!instance) {
      return c.body(pageInvalid(), 404, PAGE_HEADERS);
    }

    setRequestInstance(instance);

    const state = await pairing.state(instance);

    if (state === "linked") {
      return c.body(pageLinked(), 200, PAGE_HEADERS);
    }

    if (state === "pairing") {
      const png = await pairing.qrImage(instance);

      if (png) {
        return c.body(pageCode(png), 200, PAGE_HEADERS);
      }
    } else if (pairingHelper) {
      pairing.requestCodes(instance);
    } else {
      // No helper will start the bridge anew: say what to do.
      return c.body(pageNoCode(), 200, PAGE_HEADERS);
    }

    return c.body(pageWaiting(), 200, PAGE_HEADERS);
  });

  if (oauthEnabled) app.all("/mcp", async c => {
    let user: Awaited<ReturnType<typeof authenticateUser>>;

    try {
      user = await authenticateUser(
        c.req.header("Authorization")
      );
    } catch (error) {
      if (error instanceof AuthorizationError) {
        c.header(
          "WWW-Authenticate",
          'Bearer error="insufficient_scope", ' +
          `scope="${config.scope}"`
        );

        console.warn(JSON.stringify({
          event: "authorization_denied",
          ...requestLogFields(),
          reason: "insufficient_scope"
        }));

        return c.json(
          { error: "insufficient_scope" },
          403
        );
      }

      c.header(
        "WWW-Authenticate",
        authenticationChallenge()
      );

      return c.json(
        { error: "unauthorized" },
        401
      );
    }

    return serve(c, {
      subject: user.subject,
      issuedAt: user.issuedAt,
      scopes: user.scopes,
      connector: null
    });
  });

  async function serve(c: Context, user: Identity) {
    const started = Date.now();

    let account: ReturnType<RegistryProvider["resolve"]>;

    try {
      account = deps.registry.resolve(
        user.subject,
        user.issuedAt
      );
    } catch (error) {
      if (!(error instanceof RegistryUnavailableError)) {
        throw error;
      }

      console.warn(JSON.stringify({
        event: "account_registry_unavailable",
        ...requestLogFields(),
      }));

      return c.json(
        { error: "registry_unavailable" },
        503
      );
    }

    // A connector key belongs to one instance. The registry entry of
    // its subject must be that instance. So a friend's connector
    // file that names the owner's subject opens nothing: only the
    // owner's own file (the owner key) reaches the owner's account.
    if (
      account &&
      user.connector &&
      account.instance !== user.connector.instance
    ) {
      account = null;
    }

    if (!account) {
      console.warn(JSON.stringify({
        event: "authorization_denied",
        ...requestLogFields(),
        reason: "account_unavailable"
      }));

      return c.json(
        { error: "account_unavailable" },
        403
      );
    }

    // From here every log event of this request names the instance.
    // The instance comes from the registry entry of the verified
    // subject. No request input (header, query, body) is used.
    setRequestInstance(account.instance);

    const permission: PermissionLevel | null =
      user.scopes === null
        ? account.permissionLevel
        : effectivePermission(
            account.permissionLevel,
            user.scopes
          );

    if (!permission) {
      console.warn(JSON.stringify({
        event: "authorization_denied",
        ...requestLogFields(),
        reason: "permission_denied"
      }));

      return c.json(
        { error: "permission_denied" },
        403
      );
    }

    setRequestPermission(permission);

    if (!allowRequest(user.subject)) {
      c.header("Retry-After", "60");

      console.warn(JSON.stringify({
        event: "request_throttled",
        ...requestLogFields(),
        reason: "rate_limit_exceeded"
      }));

      return c.json(
        { error: "rate_limit_exceeded" },
        429
      );
    }

    const running =
      activeRequests.get(user.subject) ?? 0;

    if (running >= MAX_CONCURRENT_PER_USER) {
      c.header("Retry-After", "5");

      console.warn(JSON.stringify({
        event: "request_throttled",
        ...requestLogFields(),
        reason: "too_many_active_requests"
      }));

      return c.json(
        { error: "too_many_active_requests" },
        429
      );
    }

    activeRequests.set(
      user.subject,
      running + 1
    );

    let handedOff = false;
    let released = false;

    function release() {
      if (released) return;
      released = true;

      const count =
        activeRequests.get(user.subject) ?? 1;

      if (count <= 1) {
        activeRequests.delete(user.subject);
      } else {
        activeRequests.set(
          user.subject,
          count - 1
        );
      }
    }

    try {
      let token: string;

      try {
        token = internalToken(account.instance);
      } catch {
        // Only this account is affected. The cause (a missing or
        // malformed token file) is not sent to the client.
        console.warn(JSON.stringify({
          event: "instance_unavailable",
          ...requestLogFields(),
          reason: "credential_unavailable"
        }));

        return c.json(
          { error: "instance_unavailable" },
          503
        );
      }

      const instance = account.instance;

      const response = await mcp.fetch(
        c.req.raw,
        {
          upstream: account.upstream,
          token,
          permission,
          ...(deps.upstreamFetch
            ? { fetcher: deps.upstreamFetch }
            : {}),
          // The places of whats_new belong to this person on this
          // instance: both from the registry entry of the verified
          // subject. When an instance is given to another person,
          // the places of the one before are not theirs. The subject
          // itself is not written to the state file, only a hash.
          whatsNew: {
            store: whatsNewStore,
            scope: `${instance}-${createHash("sha256")
              .update(user.subject)
              .digest("hex")
              .slice(0, 12)}`,
            now,
            // The caller hung up before the answer was ready.
            cancelled: () => c.req.raw.signal.aborted
          },
          // Pairing through the AI is for a friend's bridge. The
          // owner's bridge is never re-paired or restarted by a
          // tool, so the owner key gets no connect tool.
          ...(user.connector && instance !== "personal"
            ? {
                connect: {
                  state: () => pairing.state(instance),
                  createLink: () => pairing.createLink(instance),
                  requestCodes: () => {
                    pairing.requestCodes(instance);
                  },
                  helper: pairingHelper
                }
              }
            : {})
        }
      );



      if (!response.body) {
        return response;
      }

      const reader = response.body.getReader();

      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const chunk = await reader.read();

            if (chunk.done) {
              controller.close();
              release();
              return;
            }

            controller.enqueue(chunk.value);
          } catch (error) {
            release();
            controller.error(error);
          }
        },

        async cancel(reason) {
          try {
            await reader.cancel(reason);
          } finally {
            release();
          }
        }
      });

      const wrapped = new Response(stream, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers
      });

      handedOff = true;

      return wrapped;

    } catch {
      console.warn(JSON.stringify({
        event: "mcp_request_failed",
        ...requestLogFields(),
        durationMs: Date.now() - started
      }));

      return c.json(
        { error: "mcp_request_failed" },
        502
      );

    } finally {
      if (!handedOff) release();
    }
  }

  app.notFound(c => c.json(
    { error: "not_found" },
    404
  ));

  return {
    app,
    close: () => mcp.close()
  };
}
