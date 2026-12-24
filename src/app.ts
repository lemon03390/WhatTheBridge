import {
  requestLogFields,
  setRequestInstance,
  setRequestLink,
  setRequestPermission
} from "./request-context.js";
import { createHash } from "node:crypto";

import { Hono, type Context } from "hono";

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
  capPermission,
  effectivePermission,
  type PermissionLevel
} from "./permissions.js";
import { getInternalToken } from "./credentials.js";
import {
  connectorKeyFromHeaders,
  createFaultLog,
  firstLink,
  presentedConnectorKey,
  readConnectorFile,
  readLinksFile,
  resolveLink,
  type LinkedRecord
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
  createSettling,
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
// The longest JSON-RPC batch the MCP SDK takes (it answers 400 to a
// longer one and runs nothing of it). The SDK does not export its
// number; tests/request-limits.test.ts fails when the two differ.
const MAX_BATCH_MESSAGES = 100;

// The whole body of a POST as text, or null when it is larger than
// the limit. Called only for a caller whose key or sign-in was
// accepted: until then the Gateway reads nothing of a body, so nobody
// without a credential can make it hold one.
//
// Decoded piece by piece, as the MCP SDK decodes a body: no second
// copy of the bytes is made.
async function readText(
  request: Request
): Promise<string | null> {
  // A declared length over the limit is refused without reading. A
  // length beside a transfer encoding does not count.
  if (
    !request.headers.has("transfer-encoding") &&
    Number(request.headers.get("content-length")) > MAX_REQUEST_BYTES
  ) {
    return null;
  }

  if (!request.body) return "";

  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;

  for (;;) {
    const { done, value } = await reader.read();

    if (done) break;

    size += value.byteLength;

    if (size > MAX_REQUEST_BYTES) {
      await reader.cancel();
      return null;
    }

    text += decoder.decode(value, { stream: true });
  }

  return text + decoder.decode();
}

// The body of a POST, read and parsed once: the MCP handler is given
// the parsed value. "tooLarge": over the limit. parsed undefined: not
// JSON. The text is not kept after this returns.
async function readMessage(
  request: Request
): Promise<{ tooLarge: boolean; parsed?: unknown }> {
  const text = await readText(request);

  if (text === null) return { tooLarge: true };

  try {
    return { tooLarge: false, parsed: JSON.parse(text) };
  } catch {
    console.warn(JSON.stringify({
      event: "request_body_not_json",
      ...requestLogFields()
    }));

    return { tooLarge: false };
  }
}

// What a body counts for in the limit per minute: one for each
// JSON-RPC message in it that asks for work, and at least one. A
// message asks for work when it is a request (it has a method and an
// id: each one is answered, and a tools/list or tools/call opens a
// session with the bridge) or names tools/call, with or without an id.
// Other notifications and responses cost nothing of their own.
// A batch longer than the SDK takes runs nothing: it counts one.
function requestCost(parsed: unknown): number {
  if (Array.isArray(parsed) && parsed.length > MAX_BATCH_MESSAGES) {
    return 1;
  }

  const asking = (Array.isArray(parsed) ? parsed : [parsed])
    .filter(message => {
      if (message === null || typeof message !== "object") return false;

      const { method, id } = message as {
        method?: unknown;
        id?: unknown;
      };

      return typeof method === "string" &&
        (id !== undefined || method === "tools/call");
    });

  return Math.max(1, asking.length);
}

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
  // Tests only: the content of a links file, or null.
  linksFile?: (instance: InstanceName) => string | null;
  // Tests only: the clock of the pairing links.
  now?: () => number;
  // Tests only: a clock that only goes forward, in milliseconds, for
  // the settling of whats_new. With none, the one of the process.
  elapsed?: () => number;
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
  // permission level applies, lowered by the level of a named link).
  scopes: string[] | null;
  connector: LinkedRecord | null;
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

  const linksFile =
    deps.linksFile ?? readLinksFile;

  // One line for each fault of a key file, not one for each request.
  const fileFaults = createFaultLog();

  const oauthEnabled =
    deps.oauthEnabled ?? config.oauthEnabled;

  const pairingHelper =
    deps.pairingHelper ?? config.pairingHelper;

  const whatsNewStore: WhatsNewStore =
    deps.whatsNewStore ?? new MemoryWhatsNewStore();

  const now = deps.now ?? Date.now;

  // Made with the application: from the start each instance settles.
  const settlingOf = createSettling(
    deps.elapsed ?? (() => performance.now())
  );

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

  // Takes "cost" from what the subject has left in this minute. When
  // that is not enough, nothing is taken and the answer is false.
  function allowRequest(subject: string, cost: number): boolean {
    const now = Date.now();

    for (const [key, entry] of rateLimits) {
      if (now - entry.start >= 60000) {
        rateLimits.delete(key);
      }
    }

    const current = rateLimits.get(subject);

    if ((current?.count ?? 0) + cost > MAX_REQUESTS_PER_MINUTE) {
      return false;
    }

    if (!current) {
      rateLimits.set(subject, {
        start: now,
        count: cost
      });
    } else {
      current.count += cost;
    }

    return true;
  }

  function throttled(c: Context) {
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
  // to ask for: the metadata addresses and /mcp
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

  // A connector key is the only credential of its request. A missing
  // or unknown key gets the same answer as an unknown path, and no
  // OAuth challenge: there is nothing to sign in to.
  async function serveConnectorKey(
    c: Context,
    key: string | null
  ) {
    const record = key === null
      ? null
      : resolveLink(key, connectorFile, linksFile, fileFaults);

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
    const record =
      resolveLink(param, connectorFile, linksFile, fileFaults);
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

    if (record.level !== null) {
      setRequestLink(record.link);
    }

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
        // A named link cannot start a pairing: its page says who can.
        linked,
        ...(record.level === null
          ? {}
          : {
              named: {
                name: record.link,
                level: record.level,
                // The type has no other value: both are levels.
                now: capPermission(
                  account.permissionLevel, record.level
                ) ?? "core"
              }
            })
      }),
      200,
      PAGE_HEADERS
    );
  });

  // Whether the key that asked for a QR page still opens the account:
  // it is the instance's connector key now, and the registry gives its
  // account this instance. Only a first link makes such a page.
  function keyStillOpens(
    instance: InstanceName,
    keySha256: string
  ): boolean {
    const record = firstLink(instance, connectorFile, fileFaults);

    return record !== null &&
      record.keySha256 === keySha256 &&
      deps.registry.resolve(record.subject, record.issuedAt)
        ?.instance === instance;
  }

  // The QR page of a pairing link (see pairing.ts).
  app.get("/qr/:token", async c => {
    const found = pairing.lookup(c.req.param("token"));

    if (!found) {
      return c.body(pageInvalid(), 404, PAGE_HEADERS);
    }

    const { instance } = found;

    setRequestInstance(instance);

    try {
      // Asked at every load: a key that is replaced or closed closes
      // the page with it.
      if (!keyStillOpens(instance, found.keySha256)) {
        console.warn(JSON.stringify({
          event: "authorization_denied",
          ...requestLogFields(),
          reason: "pairing_link_closed"
        }));

        return c.body(pageInvalid(), 404, PAGE_HEADERS);
      }
    } catch (error) {
      if (!(error instanceof RegistryUnavailableError)) {
        throw error;
      }

      console.warn(JSON.stringify({
        event: "account_registry_unavailable",
        ...requestLogFields()
      }));

      return c.json({ error: "registry_unavailable" }, 503);
    }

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

  // The connect tool of a first link.
  function connectorHooks(instance: InstanceName, keySha256: string) {
    return {
      state: () => pairing.state(instance),
      createLink: () => pairing.createLink(instance, keySha256),
      requestCodes: () => {
        pairing.requestCodes(instance);
      },
      helper: pairingHelper
    };
  }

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

    // Set for a named link only, so the log of a first link keeps
    // its shape.
    const named = user.connector !== null && user.connector.level !== null
      ? user.connector
      : null;

    if (named) {
      setRequestLink(named.link);
    }

    // The one value every check reads. A link can only lower what
    // the registry allows the account.
    const permission: PermissionLevel | null =
      user.scopes === null
        ? capPermission(
            account.permissionLevel,
            user.connector?.level ?? "full"
          )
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

    // One for the request itself, before its body is read. What a
    // batch holds beyond that is taken below.
    if (!allowRequest(user.subject, 1)) {
      return throttled(c);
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

      // The places of whats_new belong to this person on this
      // instance: both from the registry entry of the verified
      // subject. When an instance is given to another person, the
      // places of the one before are not theirs. The subject itself
      // is not written to the state file, only a hash. A named link
      // has a scope of its own inside that: "_" is in no instance
      // name, hash or link name.
      const accountScope = `${instance}-${createHash("sha256")
        .update(user.subject)
        .digest("hex")
        .slice(0, 12)}`;

      // The MCP handler reads a body only of a POST.
      let request = c.req.raw;
      let parsedBody: unknown;

      if (c.req.method === "POST") {
        const message = await readMessage(c.req.raw);

        if (message.tooLarge) {
          console.warn(JSON.stringify({
            event: "request_refused",
            ...requestLogFields(),
            reason: "request_too_large"
          }));

          return c.json({ error: "request_too_large" }, 413);
        }

        parsedBody = message.parsed;

        // Before anything in the body runs: a batch that would pass
        // the limit is refused as a whole.
        const more = requestCost(parsedBody) - 1;

        if (more > 0 && !allowRequest(user.subject, more)) {
          return throttled(c);
        }

        // The body has been read: the handler gets the request
        // without it, and the parsed value beside it. For a body that
        // is not JSON it gets an empty one, which the SDK answers
        // with its parse error. (The bytes are not passed on: the SDK
        // could read them otherwise than they were counted here.)
        request = new Request(c.req.raw.url, {
          method: "POST",
          headers: c.req.raw.headers,
          signal: c.req.raw.signal
        });
      }

      const response = await mcp.fetch(
        request,
        {
          upstream: account.upstream,
          token,
          permission,
          ...(deps.upstreamFetch
            ? { fetcher: deps.upstreamFetch }
            : {}),
          whatsNew: {
            settling: settlingOf(instance),
            store: whatsNewStore,
            scope: named
              ? `${accountScope}_${named.link}`
              : accountScope,
            ...(named
              ? { link: { name: named.link, firstScope: accountScope } }
              : {}),
            now,
            // The caller hung up before the answer was ready.
            cancelled: () => c.req.raw.signal.aborted
          },
          // Pairing through the AI is for a friend's bridge. The
          // owner's bridge is never re-paired or restarted by a
          // tool, so the owner key gets no connect tool.
          // A named link is one assistant's: it is told the state and
          // cannot start a pairing.
          ...(user.connector && instance !== "personal"
            ? {
                connect: named
                  ? {
                      statusOnly: true as const,
                      state: () => pairing.state(instance)
                    }
                  : connectorHooks(instance, user.connector.keySha256)
              }
            : {})
        },
        parsedBody
      );



      if (!response.body) {
        return response;
      }

      // Hono answers HEAD by running this route and dropping the
      // body: a stream handed out here would be neither read nor
      // cancelled, and its slot never given back. So the stream is
      // cancelled now, and the slot is released on the way out.
      if (c.req.method === "HEAD") {
        await response.body.cancel();

        return new Response(null, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers
        });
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

    } catch (error) {
      console.warn(JSON.stringify({
        event: "mcp_request_failed",
        ...requestLogFields(),
        // The kind of the error only: a message can hold what the
        // caller sent.
        error: error instanceof Error ? error.name : "unknown",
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
