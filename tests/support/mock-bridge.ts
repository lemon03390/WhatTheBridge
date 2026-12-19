// Synthetic WhatsApp bridges for the multi-account tests.
//
// Each mock bridge is an in-memory MCP server (streamable HTTP, with
// sessions) that holds its own synthetic data and its own bearer
// token. Nothing here opens a socket, reads a real database or sends
// a message. The data is recognisable by a marker that is unique for
// each instance, so a test can prove that a response came from one
// instance and from no other.

import { createHash, randomUUID } from "node:crypto";

import {
  CORE_READ_TOOLS,
  EXTENDED_READ_TOOLS,
  FULL_ACCESS_TOOLS
} from "../../src/permissions.js";

import {
  INSTANCE_NAMES,
  bridgeHealthUrl,
  bridgePairUrl,
  upstreamUrl,
  type InstanceName
} from "../../src/instances.js";

import { config } from "../../src/config.js";

export interface RecordedRequest {
  instance: InstanceName;
  httpMethod: string;
  url: string;
  rpcMethod: string | null;
  toolName: string | null;
  toolArguments: unknown;
  sessionId: string | null;
  authorization: string | null;
  headers: Record<string, string>;
}

export type BridgeMode =
  | "ok"
  | "down"            // connection refused
  | "hang"            // accepts, and never answers (until aborted)
  | "unauthorized";   // rejects every token

// A tool that is not in any permission level. The Gateway must never
// list it and never call it.
export const UNKNOWN_UPSTREAM_TOOL = "admin_debug_dump";

const ALL_TOOL_NAMES = [
  ...CORE_READ_TOOLS,
  ...EXTENDED_READ_TOOLS,
  ...FULL_ACCESS_TOOLS,
  UNKNOWN_UPSTREAM_TOOL
];

const OUTBOUND_TOOLS = new Set<string>(FULL_ACCESS_TOOLS);

// Deterministic, unique, and in the production token format
// (64 lower-case hex characters). Not a real credential.
export function syntheticToken(
  instance: InstanceName
): string {
  return createHash("sha256")
    .update(`whatthebridge-synthetic-bridge-token:${instance}`)
    .digest("hex");
}

export function syntheticMarker(
  instance: InstanceName
): string {
  return `SYNTHETIC-DATA-OF-${instance.toUpperCase()}-` +
    createHash("sha256")
      .update(`marker:${instance}`)
      .digest("hex")
      .slice(0, 12);
}

function json(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...headers
    }
  });
}

export class MockBridge {
  readonly token: string;
  readonly marker: string;
  readonly url: string;

  readonly requests: RecordedRequest[] = [];
  readonly sessions = new Set<string>();
  readonly issuedSessions: string[] = [];
  readonly terminatedSessions: string[] = [];
  readonly rejectedSessions: string[] = [];
  readonly sent: { tool: string; arguments: unknown }[] = [];

  mode: BridgeMode = "ok";

  // As the real bridge (cmd/whatsapp-mcp/main.go): /healthz answers
  // 200 "ok" when logged in, 200 "pairing" while a code waits, 503
  // when neither (the codes ended).
  linkState: "linked" | "pairing" | "ended" = "linked";

  // A synthetic PNG with the instance marker. Not a QR code.
  pairingImage(): Buffer {
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from(`synthetic-qr-${this.marker}`)
    ]);
  }

  // When set, every tools/call waits for this promise. Tests use it
  // to keep one account's request open while another account works.
  gate: Promise<void> | null = null;

  // The whole result of one tool, in place of the synthetic one
  // (for example with structuredContent or isError).
  readonly results = new Map<string, (args: unknown) => unknown>();

  // Tools this bridge does not list, and tools it lists in addition.
  readonly hiddenTools = new Set<string>();
  readonly extraTools = new Set<string>();

  constructor(readonly instance: InstanceName) {
    this.token = syntheticToken(instance);
    this.marker = syntheticMarker(instance);
    this.url = upstreamUrl(instance);
  }

  private payload(
    tool: string,
    args: unknown
  ): Record<string, unknown> {
    const base = {
      owner: this.instance,
      marker: this.marker,
      tool
    };

    switch (tool) {
      case "connection_status":
        return {
          ...base,
          connected: true,
          logged_in: true,
          pairing: false,
          jid: `${this.marker}@s.whatsapp.net`
        };

      // As the real bridge (internal/mcpserver/recent.go): chats with
      // their messages, a total, and whether the list is cut. The
      // flat "messages" is kept for the tests that read it.
      case "recent_messages":
        return {
          ...base,
          messages: [
            {
              id: `${this.marker}-MSG-1`,
              text: `private message ${this.marker}`
            }
          ],
          chats: [{
            jid: `${this.marker}-CHAT@s.whatsapp.net`,
            messages: [{
              chat_jid: `${this.marker}-CHAT@s.whatsapp.net`,
              id: `${this.marker}-MSG-1`,
              timestamp: "2026-01-01T00:00:00Z",
              from_me: false,
              text: `private message ${this.marker}`
            }]
          }],
          total: 1,
          truncated: false
        };

      case "list_messages":
      case "search_messages":
      case "message_context":
        return {
          ...base,
          messages: [
            {
              id: `${this.marker}-MSG-1`,
              text: `private message ${this.marker}`
            }
          ]
        };

      case "list_chats":
        return {
          ...base,
          chats: [{ jid: `${this.marker}-CHAT@s.whatsapp.net` }]
        };

      case "search_contacts":
      case "contact_info":
        return {
          ...base,
          contacts: [
            {
              jid: `${this.marker}-CONTACT@s.whatsapp.net`,
              name: `Contact of ${this.marker}`
            }
          ]
        };

      case "group_info":
        return {
          ...base,
          group: {
            jid: `${this.marker}-GROUP@g.us`,
            subject: `Group of ${this.marker}`
          }
        };

      case "get_media":
      case "get_profile_picture":
        return {
          ...base,
          media: Buffer
            .from(`media bytes ${this.marker}`)
            .toString("base64"),
          mediaMarker: `${this.marker}-MEDIA`
        };

      default:
        return { ...base, arguments: args ?? null };
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    const headers: Record<string, string> = {};

    request.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });

    const record: RecordedRequest = {
      instance: this.instance,
      httpMethod: request.method,
      url: request.url,
      rpcMethod: null,
      toolName: null,
      toolArguments: null,
      sessionId: headers["mcp-session-id"] ?? null,
      authorization: headers["authorization"] ?? null,
      headers
    };

    this.requests.push(record);

    if (this.mode === "down") {
      throw new TypeError("fetch failed: ECONNREFUSED");
    }

    if (this.mode === "hang") {
      // Like a bridge that took the connection and says nothing: the
      // request ends only when the caller aborts it.
      await new Promise<never>((_resolve, reject) => {
        const abort = () => reject(
          request.signal.reason ?? new Error("aborted")
        );

        if (request.signal.aborted) {
          abort();
          return;
        }

        request.signal.addEventListener("abort", abort, { once: true });
      });
    }

    if (url.pathname === "/healthz") {
      if (this.linkState === "linked") return new Response("ok\n");
      if (this.linkState === "pairing") return new Response("pairing\n");

      return new Response("not logged in to WhatsApp\n", { status: 503 });
    }

    if (
      this.mode === "unauthorized" ||
      record.authorization !== `Bearer ${this.token}`
    ) {
      return json({ error: "unauthorized" }, 401);
    }

    if (url.pathname === "/pair" && request.method === "GET") {
      if (this.linkState !== "pairing") {
        return new Response(null, { status: 404 });
      }

      return new Response(new Uint8Array(this.pairingImage()), {
        headers: { "Content-Type": "image/png" }
      });
    }

    if (url.pathname !== "/mcp") {
      return json({ error: "not_found" }, 404);
    }

    if (request.method === "GET") {
      return new Response(null, { status: 405 });
    }

    if (request.method === "DELETE") {
      const id = record.sessionId;

      if (!id || !this.sessions.has(id)) {
        if (id) this.rejectedSessions.push(id);
        return new Response(null, { status: 404 });
      }

      this.sessions.delete(id);
      this.terminatedSessions.push(id);

      return new Response(null, { status: 200 });
    }

    if (request.method !== "POST") {
      return new Response(null, { status: 405 });
    }

    const message = await request.json() as {
      id?: unknown;
      method?: string;
      params?: {
        protocolVersion?: string;
        name?: string;
        arguments?: unknown;
      };
    };

    record.rpcMethod = message.method ?? null;

    if (message.method === "initialize") {
      const session = randomUUID();

      this.sessions.add(session);
      this.issuedSessions.push(session);

      return json({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion:
            message.params?.protocolVersion ?? "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: {
            name: "mock-whatsapp-bridge",
            version: "0.0.0-test"
          }
        }
      }, 200, { "Mcp-Session-Id": session });
    }

    const session = record.sessionId;

    if (!session || !this.sessions.has(session)) {
      if (session) this.rejectedSessions.push(session);

      return json({
        jsonrpc: "2.0",
        id: message.id ?? null,
        error: { code: -32001, message: "Session not found" }
      }, 404);
    }

    if (message.id === undefined) {
      // A notification (for example notifications/initialized).
      return new Response(null, { status: 202 });
    }

    if (message.method === "tools/list") {
      return json({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          tools: [
            ...ALL_TOOL_NAMES.filter(name => !this.hiddenTools.has(name)),
            ...this.extraTools
          ].map(name => ({
            name,
            description: `Synthetic ${name}`,
            inputSchema: {
              type: "object",
              properties: {}
            }
          }))
        }
      });
    }

    if (message.method === "tools/call") {
      const name = message.params?.name ?? "";
      const args = message.params?.arguments ?? null;

      record.toolName = name;
      record.toolArguments = args;

      if (this.gate) {
        await this.gate;
      }

      if (OUTBOUND_TOOLS.has(name)) {
        this.sent.push({ tool: name, arguments: args });
      }

      const custom = this.results.get(name);

      return json({
        jsonrpc: "2.0",
        id: message.id,
        result: custom ? custom(args) : {
          content: [{
            type: "text",
            text: JSON.stringify(this.payload(name, args))
          }]
        }
      });
    }

    return json({
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32601, message: "Method not found" }
    });
  }

  toolCalls(): RecordedRequest[] {
    return this.requests.filter(
      request => request.rpcMethod === "tools/call"
    );
  }

  mcpRequests(): RecordedRequest[] {
    return this.requests.filter(
      request => new URL(request.url).pathname === "/mcp"
    );
  }
}

export interface BridgeNetwork {
  bridges: Record<InstanceName, MockBridge>;
  // Requests to an address that is not a known bridge.
  unexpected: string[];
  keycloak: "ok" | "down";
  fetch: typeof fetch;
  healthFetch: typeof fetch;
  allRequests(): RecordedRequest[];
  allMarkers(): string[];
  allTokens(): string[];
}

export function createBridgeNetwork(): BridgeNetwork {
  const bridges = Object.fromEntries(
    INSTANCE_NAMES.map(name => [name, new MockBridge(name)])
  ) as Record<InstanceName, MockBridge>;

  const byUrl = new Map<string, MockBridge>();

  for (const name of INSTANCE_NAMES) {
    byUrl.set(upstreamUrl(name), bridges[name]);
    byUrl.set(bridgeHealthUrl(name), bridges[name]);
    byUrl.set(bridgePairUrl(name), bridges[name]);
  }

  const network: BridgeNetwork = {
    bridges,
    unexpected: [],
    keycloak: "ok",

    fetch: async (input, init) => {
      const request = new Request(input, init);
      const bridge = byUrl.get(request.url);

      if (!bridge) {
        network.unexpected.push(request.url);
        throw new TypeError("fetch failed: unknown address");
      }

      return bridge.fetch(request);
    },

    healthFetch: async (input, init) => {
      const url = String(
        input instanceof Request ? input.url : input
      );

      if (url.includes(":18082/")) {
        if (network.keycloak === "down") {
          throw new TypeError("fetch failed: ECONNREFUSED");
        }

        return Response.json({
          issuer: config.issuer,
          jwks_uri:
            config.issuer + "/protocol/openid-connect/certs"
        });
      }

      return network.fetch(input, init);
    },

    allRequests() {
      return INSTANCE_NAMES.flatMap(
        name => bridges[name].requests
      );
    },

    allMarkers() {
      return INSTANCE_NAMES.map(name => bridges[name].marker);
    },

    allTokens() {
      return INSTANCE_NAMES.map(name => bridges[name].token);
    }
  };

  return network;
}
