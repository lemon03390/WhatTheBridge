// Synthetic WhatsApp bridges for the isolated integration test.
//
// One process, one independent HTTP server for each instance, each on
// its production loopback port, with its own bearer token (read from
// /secrets/<instance>.env) and its own recognisable synthetic data.
// No dependency, no real WhatsApp connection, no real data.
//
// Endpoints (as the real bridge): GET /healthz, GET /pair, /mcp
// (streamable HTTP with sessions). Test control: the file
// /control/<instance>.json can set {"mode":"down"} or
// {"linked":false}; it is read for every request.
//
// Container mode (integration/quickstart/run.sh): when
// WHATSAPP_MCP_ADDR is set, as in the real bridge's Compose file,
// the process is ONE bridge on that address with the token from
// WHATSAPP_MCP_TOKEN. It starts unlinked (waiting for a QR scan).
// POST /__link {"jid": "..."} with the bearer token simulates the
// scan; POST /__unlink simulates an unlink by WhatsApp.

import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const INSTANCES = {
  personal: 18081,
  "friend-a": 18101,
  "friend-b": 18102,
};

const CORE = [
  "connection_status", "recent_messages", "list_chats",
  "list_messages", "search_messages", "search_contacts",
  "message_context",
];

const EXTENDED = [
  "get_media", "contact_info", "group_info", "list_calls",
  "message_receipts", "poll_results", "get_profile_picture",
  "list_status_updates",
];

const FULL = [
  "check_number", "fetch_older_messages", "create_group",
  "delete_message", "edit_message", "forward_message",
  "group_invite_link", "leave_group", "mark_read", "post_status",
  "react", "reject_call", "send_contact", "send_location",
  "send_media", "send_message", "send_poll", "set_chat_state",
  "set_disappearing_timer", "set_group_info",
  "update_group_members",
];

// Not in any permission level. The Gateway must hide and refuse it.
const UNKNOWN = "admin_debug_dump";

const TOOLS = [...CORE, ...EXTENDED, ...FULL, UNKNOWN];

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("synthetic-pairing-code"),
]);

function marker(instance) {
  return "SYNTHETIC-DATA-OF-" + instance.toUpperCase() + "-" +
    createHash("sha256").update("marker:" + instance)
      .digest("hex").slice(0, 12);
}

function readToken(instance) {
  const text = readFileSync(`/secrets/${instance}.env`, "utf8");
  const match = text.match(/^WHATSAPP_MCP_TOKEN=([a-f0-9]{64})$/m);

  if (!match) throw new Error("invalid token file");

  return match[1];
}

function control(instance) {
  try {
    return JSON.parse(
      readFileSync(`/control/${instance}.json`, "utf8")
    );
  } catch {
    return {};
  }
}

function start(instance, port, host = "127.0.0.1", source = null) {
  source = source ?? {
    token: () => readToken(instance),
    state: () => control(instance),
    link: null,
  };

  const sessions = new Set();
  const own = marker(instance);

  // Counters only. They let the test prove which bridge was used.
  const stats = { mcp: 0, calls: 0, sent: 0, sessionsOpen: 0 };

  function json(response, status, body, headers = {}) {
    response.writeHead(status, {
      "Content-Type": "application/json",
      ...headers,
    });
    response.end(JSON.stringify(body));
  }

  const server = createServer((request, response) => {
    const state = source.state();

    if (state.mode === "down") {
      request.socket.destroy();
      return;
    }

    const url = new URL(request.url, "http://127.0.0.1");

    if (url.pathname === "/healthz") {
      // The real bridge answers "pairing" while a code waits and no
      // account is linked. Followed only when asked for
      // (MOCK_BRIDGE_REAL_HEALTH=1): the other harnesses count on
      // "ok" from the start.
      response.writeHead(200, { "Content-Type": "text/plain" });
      response.end(
        source.realHealth && state.linked === false ? "pairing\n" : "ok\n"
      );
      return;
    }

    if (url.pathname === "/__stats") {
      stats.sessionsOpen = sessions.size;
      json(response, 200, stats);
      return;
    }

    let token;

    try {
      token = source.token();
    } catch {
      json(response, 500, { error: "no_token" });
      return;
    }

    if (request.headers.authorization !== `Bearer ${token}`) {
      json(response, 401, { error: "unauthorized" });
      return;
    }

    const linked = state.linked !== false;

    if (source.link && request.method === "POST" &&
        (url.pathname === "/__link" || url.pathname === "/__unlink")) {
      const parts = [];

      request.on("data", chunk => parts.push(chunk));
      request.on("end", () => {
        let body = {};

        try {
          body = JSON.parse(Buffer.concat(parts).toString("utf8") || "{}");
        } catch {
          body = {};
        }

        source.link(url.pathname === "/__link" ? body.jid ?? "" : null);
        json(response, 200, { ok: true });
      });
      return;
    }

    if (url.pathname === "/pair") {
      if (linked) {
        response.writeHead(404);
        response.end();
      } else {
        response.writeHead(200, { "Content-Type": "image/png" });
        response.end(PNG);
      }
      return;
    }

    if (url.pathname !== "/mcp") {
      json(response, 404, { error: "not_found" });
      return;
    }

    stats.mcp++;

    const session = request.headers["mcp-session-id"];

    if (request.method === "GET") {
      response.writeHead(405);
      response.end();
      return;
    }

    if (request.method === "DELETE") {
      const known = sessions.delete(session);
      response.writeHead(known ? 200 : 404);
      response.end();
      return;
    }

    const chunks = [];

    request.on("data", chunk => chunks.push(chunk));

    request.on("end", () => {
      let message;

      try {
        message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        json(response, 400, { error: "bad_request" });
        return;
      }

      if (message.method === "initialize") {
        const id = randomUUID();
        sessions.add(id);

        json(response, 200, {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion:
              message.params?.protocolVersion ?? "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "mock-whatsapp-bridge", version: "0" },
          },
        }, { "Mcp-Session-Id": id });
        return;
      }

      if (!session || !sessions.has(session)) {
        json(response, 404, {
          jsonrpc: "2.0",
          id: message.id ?? null,
          error: { code: -32001, message: "Session not found" },
        });
        return;
      }

      if (message.id === undefined) {
        response.writeHead(202);
        response.end();
        return;
      }

      if (message.method === "tools/list") {
        json(response, 200, {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            tools: TOOLS.map(name => ({
              name,
              description: `Synthetic ${name}`,
              inputSchema: { type: "object", properties: {} },
            })),
          },
        });
        return;
      }

      if (message.method === "tools/call") {
        const name = message.params?.name ?? "";

        stats.calls++;

        if (FULL.includes(name)) stats.sent++;

        const payload = name === "connection_status"
          ? {
              connected: linked,
              logged_in: linked,
              pairing: !linked,
              jid: linked ? state.jid ?? "" : "",
            }
          : {
              owner: instance,
              marker: own,
              tool: name,
              messages: [{
                id: `${own}-MSG-1`,
                text: `private message ${own}`,
              }],
              // As the real bridge answers recent_messages.
              ...(name === "recent_messages"
                ? {
                    chats: [{
                      jid: `${own}-CHAT@s.whatsapp.net`,
                      messages: [{
                        chat_jid: `${own}-CHAT@s.whatsapp.net`,
                        id: `${own}-MSG-1`,
                        timestamp: "2026-01-01T00:00:00Z",
                        from_me: false,
                        text: `private message ${own}`,
                      }],
                    }],
                    total: 1,
                    truncated: false,
                  }
                : {}),
            };

        json(response, 200, {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [{ type: "text", text: JSON.stringify(payload) }],
            ...(name === "connection_status"
              ? { structuredContent: payload }
              : {}),
          },
        });
        return;
      }

      json(response, 200, {
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: "Method not found" },
      });
    });
  });

  server.listen(port, host, () => {
    console.log(JSON.stringify({ event: "mock_bridge_started", instance, port }));
  });
}

if (process.env.WHATSAPP_MCP_ADDR) {
  const [host, port] = process.env.WHATSAPP_MCP_ADDR.split(":");
  const token = process.env.WHATSAPP_MCP_TOKEN ?? "";
  const state = { linked: false, jid: "" };

  if (!/^[a-f0-9]{64}$/.test(token)) {
    console.error("WHATSAPP_MCP_TOKEN is missing or invalid");
    process.exit(1);
  }

  start("container", Number(port), host, {
    realHealth: process.env.MOCK_BRIDGE_REAL_HEALTH === "1",
    token: () => token,
    state: () => state,
    link: jid => {
      state.linked = jid !== null;
      state.jid = jid ?? "";
    },
  });
} else {
  for (const [instance, port] of Object.entries(INSTANCES)) {
    start(instance, port);
  }
}

process.on("SIGTERM", () => process.exit(0));
