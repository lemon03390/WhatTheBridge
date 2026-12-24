import { requestLogFields } from "../request-context.js";
import { AsyncLocalStorage } from "node:async_hooks";

import {
  Server,
  createMcpHandler
} from "@modelcontextprotocol/server";

import {
  UpstreamError,
  listUpstreamTools,
  callUpstreamTool,
  type UpstreamOptions
} from "../upstream/client.js";

import {
  filterTools,
  isToolAllowed
} from "../permissions.js";
import type { BridgeLinkState } from "../pairing.js";
import {
  WHATS_NEW_LINK_TOOL,
  WHATS_NEW_TOOL,
  whatsNew,
  type WhatsNewContext
} from "../whats-new.js";
import { GATEWAY_VERSION } from "../version.js";
import { errorFields } from "../error-fields.js";

export interface McpDependencies {
  listTools?: typeof listUpstreamTools;
  callTool?: typeof callUpstreamTool;
}

// Set for an account that signs in with a connector link. It adds the
// connect_whatsapp tool, which pairs the account's own bridge.
export type ConnectHooks = {
  state(): Promise<BridgeLinkState>;
} & (
  // A named link: the tool answers the state and starts nothing.
  | { statusOnly: true }
  | {
      statusOnly?: false;
      createLink(): string;
      // Asks the helper on the host to start the bridge anew.
      requestCodes(): void;
      // False: the installation has no such helper (see pairing.ts).
      // requestCodes is then not called, and the answer says how the
      // person starts the bridge anew.
      helper: boolean;
    }
);

export interface HandlerOptions extends UpstreamOptions {
  connect?: ConnectHooks;
  // Set: the account gets the whats_new tool (see whats-new.ts).
  whatsNew?: WhatsNewContext;
}

// The bridge tools that whats_new calls for the account. It is
// offered and served only where the account may use both.
const WHATS_NEW_NEEDS = ["connection_status", "recent_messages"];

// The names of the Gateway's own tools. A bridge tool with one of
// these names is never listed or called. Today the permission levels
// alone make sure of that: they name bridge tools only
// (tests/whats-new.test.ts pins it). This set keeps it so if a level
// ever names one of them by mistake.
const OWN_TOOLS = new Set<string>([
  "connect_whatsapp",
  WHATS_NEW_TOOL.name
]);

export const CONNECT_TOOL = Object.freeze({
  name: "connect_whatsapp",
  title: "Connect WhatsApp",
  description:
    "Link the user's WhatsApp to this connector, or check that it " +
    "is linked. Returns a link to a page with a QR code. The user " +
    "opens the link on a computer or tablet and scans the code with " +
    "WhatsApp on the phone (Settings > Linked devices > Link a " +
    "device). Use it when the user asks to connect WhatsApp, or " +
    "when another tool reports that WhatsApp is not logged in.",
  inputSchema: {
    type: "object" as const,
    properties: {},
    additionalProperties: false
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false
  }
});

// The same tool as a named link lists it.
export const CONNECT_LINK_TOOL = Object.freeze({
  ...CONNECT_TOOL,
  description:
    "Check that the user's WhatsApp is linked to this connector. " +
    "This connector link cannot start linking: when WhatsApp is not " +
    "connected, the answer says what the owner of the installation " +
    "does."
});

const OWNER_LINKS =
  "WhatsApp is not connected. This connector link cannot start " +
  "linking. The owner of the installation links WhatsApp: run " +
  "./setup.sh pair in the directory quickstart on the machine that " +
  "runs the Gateway, or ask through the first link.\n" +
  "WhatsApp 未連接。這條連結不能開始連結帳戶。請安裝的擁有者在運行 " +
  "Gateway 的電腦上進入 quickstart 目錄並執行 ./setup.sh pair，或用" +
  "第一條連結處理。";

// Put before the answer of connect_whatsapp when the bridge does not
// answer at all.
const UNREACHABLE_NOTE =
  "The WhatsApp bridge cannot be reached right now. It may be " +
  "starting: wait a minute and try again. If it stays so, ask the " +
  "person who runs the Gateway to check that the bridge is running. " +
  "An account that was linked before stays linked and needs no new " +
  "scan once the bridge runs again. The rest of this answer is for " +
  "linking.\n" +
  "現在連不到 WhatsApp 橋接程式。它可能正在啟動：請等一分鐘再試。" +
  "如果一直如此，請負責運行 Gateway 的人檢查橋接程式是否在運行。" +
  "以前已連結的帳戶，橋接程式恢復後仍是已連結，不用重新掃描。" +
  "以下是連結帳戶的步驟。\n\n";

// Put after the description of connect_whatsapp when it is listed
// alone because the list of the bridge could not be had: an
// assistant that sees no chat tools then knows why.
const UNLISTED_NOTE =
  " When this list was made, the WhatsApp bridge could not be " +
  "reached, so the chat tools are not listed. Tell the user that; " +
  "call this tool for what to do, and refresh the connector once " +
  "the bridge runs again.";

// The bridge tools that only read: nothing in WhatsApp changes when
// one of them fails, and it can be called again.
const READ_FAILED =
  "The read failed: the WhatsApp bridge could not be reached or " +
  "gave no usable answer. Nothing in WhatsApp was changed, and the " +
  "call can be tried again. If it keeps failing, tell the user to " +
  "ask the person who runs the Gateway to check that the bridge is " +
  "running.";

async function connectWhatsApp(hooks: ConnectHooks) {
  const state = await hooks.state();
  const note = state === "unreachable" ? UNREACHABLE_NOTE : "";

  if (state === "linked") {
    return {
      content: [{
        type: "text" as const,
        text:
          "WhatsApp is already connected. No QR code is needed. " +
          "(WhatsApp 已經連接，不用再掃描。)"
      }]
    };
  }

  if (hooks.statusOnly) {
    return {
      content: [{ type: "text" as const, text: note + OWNER_LINKS }]
    };
  }

  if (state !== "pairing" && !hooks.helper) {
    const link = hooks.createLink();

    return {
      content: [{
        type: "text" as const,
        text:
          note +
          "The WhatsApp bridge offers no QR code now: it offers one " +
          "only for a few minutes after it starts, and nothing in " +
          "this installation starts it anew. Ask the user to do this " +
          "on the machine that runs the Gateway (or to ask the " +
          "person who runs it): go to the directory quickstart and " +
          "run ./setup.sh pair. That command shows the QR code in " +
          "the terminal; the user scans it in WhatsApp on the phone " +
          "(Settings > Linked devices > Link a device). If the " +
          "command has just been run, wait: the code comes within a " +
          "minute. The page at the link below shows the same code " +
          "once the command has run. The link is valid for 15 " +
          "minutes. Do not call this tool again and again: it " +
          "cannot start the bridge.\n" +
          "WhatsApp 橋接程式現在沒有 QR 碼：它只在啟動後數分鐘內提供，" +
          "而這個安裝不會自動重新啟動它。請在運行 Gateway 的電腦上" +
          "（或請負責運行的人）進入 quickstart 目錄並執行 " +
          "./setup.sh pair，然後用手機 WhatsApp →「設定」→「已連結的" +
          "裝置」→「連結裝置」掃描終端顯示的 QR 碼。如果剛剛已經執行，" +
          "請稍候，QR 碼會在一分鐘內出現。執行後，以下連結也會顯示" +
          "同一個 QR 碼（連結 15 分鐘內有效）：\n" +
          link
      }]
    };
  }

  if (state !== "pairing") {
    hooks.requestCodes();
  }

  const link = hooks.createLink();

  return {
    content: [{
      type: "text" as const,
      text:
        note +
        "Ask the user to open this link on a computer or tablet " +
        "(not on the phone that scans) within 15 minutes, then in " +
        "WhatsApp on the phone: Settings > Linked devices > Link a " +
        "device, and scan the QR code. The page updates by itself " +
        "and says when WhatsApp is connected.\n" +
        "請在電腦或平板開啟以下連結（15 分鐘內有效），然後用手機 " +
        "WhatsApp →「設定」→「已連結的裝置」→「連結裝置」掃描 QR 碼：\n" +
        link
    }]
  };
}

export function createWhatTheBridgeMcpHandler(
  deps: McpDependencies = {}
) {
  const context =
    new AsyncLocalStorage<HandlerOptions>();

  const listTools =
    deps.listTools ?? listUpstreamTools;

  const callTool =
    deps.callTool ?? callUpstreamTool;

  const handler = createMcpHandler(() => {
    const options = context.getStore();

    if (!options) {
      throw new Error("missing_request_context");
    }

    const server = new Server(
      {
        name: "WhatTheBridge",
        version: GATEWAY_VERSION
      },
      {
        capabilities: {
          tools: {}
        }
      }
    );

    server.setRequestHandler(
      "tools/list",
      async () => {
        const extra = !options.connect
          ? []
          : options.connect.statusOnly
            ? [CONNECT_LINK_TOOL]
            : [CONNECT_TOOL];

        try {
          const result = await listTools(options);

          const bridgeTools = filterTools(
            result.tools,
            options.permission
          ).filter(tool => !OWN_TOOLS.has(tool.name));

          const offered = new Set(
            bridgeTools.map(tool => tool.name)
          );

          const lacking = WHATS_NEW_NEEDS.filter(
            name => !offered.has(name)
          );

          // The words go by the link of this request (whats-new.ts).
          const whatsNewTool =
            options.whatsNew && lacking.length === 0
              ? [options.whatsNew.link
                  ? WHATS_NEW_LINK_TOOL
                  : WHATS_NEW_TOOL]
              : [];

          if (options.whatsNew && lacking.length > 0) {
            console.warn(JSON.stringify({
              event: "whats_new_not_offered",
              ...requestLogFields(),
              lacking
            }));
          }

          return {
            tools: [
              ...extra,
              ...whatsNewTool,
              ...bridgeTools
            ]
          };
        } catch (error) {
          console.warn(JSON.stringify({
            event: "mcp_tools_list_failed",
            ...requestLogFields(),
            ...errorFields(error)
          }));

          // A friend's bridge that is not reachable still offers
          // the way to connect.
          if (extra.length > 0) {
            return {
              tools: extra.map(tool => ({
                ...tool,
                description: tool.description + UNLISTED_NOTE
              }))
            };
          }

          throw new Error(
            "upstream_tools_unavailable"
          );
        }
      }
    );

    server.setRequestHandler(
      "tools/call",
      async request => {
        const { name, arguments: args } =
          request.params;

        if (name === CONNECT_TOOL.name && options.connect) {
          return connectWhatsApp(options.connect);
        }

        if (name === WHATS_NEW_TOOL.name && options.whatsNew) {
          if (!WHATS_NEW_NEEDS.every(
            needed => isToolAllowed(needed, options.permission)
          )) {
            return {
              isError: true,
              content: [{
                type: "text",
                text: "Tool access denied"
              }]
            };
          }

          try {
            // Each bridge call passes the permission check of the
            // bridge client again (upstream/client.ts).
            return await whatsNew(
              options.whatsNew,
              args ?? {},
              (tool, toolArgs) => callTool(
                options,
                tool,
                toolArgs
              )
            );
          } catch (error) {
            // A bridge call failed, or a fault of this code. The
            // place is written last in whatsNew, so a failed bridge
            // call has not moved it.
            console.warn(JSON.stringify({
              event: "mcp_tool_execution_failed",
              ...requestLogFields(),
              tool: WHATS_NEW_TOOL.name,
              ...errorFields(error)
            }));

            return {
              isError: true,
              content: [{
                type: "text",
                text:
                  "The new messages could not be read. Call again. " +
                  "The WhatsApp bridge could not be reached or gave no " +
                  "usable answer; if it keeps failing, the person who " +
                  "runs the Gateway should check that the bridge is " +
                  "running. If messages seem to be missing afterwards, call " +
                  "with repeat true."
              }]
            };
          }
        }

        if (!isToolAllowed(
          name,
          options.permission
        )) {
          return {
            isError: true,
            content: [{
              type: "text",
              text: "Tool access denied"
            }]
          };
        }

        try {
          return await callTool(
            options,
            name,
            args ?? {}
          );
        } catch (error) {
          // The name passed the permission check: it is one of the
          // names of permissions.ts.
          console.warn(JSON.stringify({
            event: "mcp_tool_execution_failed",
            ...requestLogFields(),
            tool: name,
            ...errorFields(error)
          }));

          return {
            isError: true,
            content: [{
              type: "text",
              // The levels below full hold the reading tools only.
              text: isToolAllowed(name, "extended")
                ? READ_FAILED
                : "Tool execution failed. " +
                  "The operation outcome may be " +
                  "unknown. Do not automatically retry."
            }]
          };
        }
      }
    );

    return server;
  }, {
    legacy: "stateless",
    responseMode: "auto",
    maxRequestBodySize: 32 * 1024 * 1024
  });

  return {
    // parsedBody: the JSON of the request body, from a caller that
    // has read it already. The body is then not read here.
    fetch(
      request: Request,
      options: HandlerOptions,
      parsedBody?: unknown
    ): Promise<Response> {
      return context.run(
        { ...options },
        () => handler.fetch(
          request,
          parsedBody === undefined ? undefined : { parsedBody }
        )
      );
    },

    close(): Promise<void> {
      return handler.close();
    }
  };
}
