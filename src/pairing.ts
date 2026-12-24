// Pairing through the AI client: the connect_whatsapp tool and the
// short-lived QR page it links to.
//
// The tool gives the friend a link to /qr/<token>. The page shows the
// bridge's current pairing code and reloads itself. The token is
// random, lives 15 minutes, is kept only in memory (as a SHA-256) and
// belongs to one instance. It gives nothing but the pairing code of
// that instance. It is bound to the connector key that asked for it
// (the key's SHA-256, never the key): the page asks, each time it is
// served, whether that key still opens the account (app.ts).
//
// A bridge offers codes for a few minutes after it starts, then stops
// ("pairing ended"). The Gateway cannot restart a bridge. It logs a
// "pairing_requested" event; the root helper whatthebridge-pairing-helper
// reads the Gateway log and restarts that one bridge, if it is a
// friend's bridge that is not linked.
//
// An installation without that helper (WHATTHEBRIDGE_PAIRING_HELPER=off,
// the single installation of quickstart/) logs no such event. There
// the tool and the page say that the bridge offers no code, and how
// the person starts it anew.

import { createHash, randomBytes } from "node:crypto";

import { errorFields } from "./error-fields.js";
import { requestLogFields } from "./request-context.js";
import {
  bridgeHealthUrl,
  bridgePairUrl,
  type InstanceName
} from "./instances.js";

export type BridgeLinkState =
  | "linked"      // a WhatsApp account is logged in
  | "pairing"     // a pairing code waits to be scanned
  | "ended"       // no account and no code: the bridge needs a restart
  | "unreachable";

export const LINK_TTL_MS = 15 * 60 * 1000;
export const REQUEST_INTERVAL_MS = 20 * 1000;
const PROBE_TIMEOUT_MS = 3000;
const MAX_LINKS = 50;
const MAX_QR_BYTES = 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a
]);

export const LINK_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

interface PairingDependencies {
  origin: string;
  fetcher: typeof fetch;
  internalToken: (instance: string) => string;
  now?: () => number;
}

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export interface PairingLink {
  instance: InstanceName;
  // The SHA-256 of the connector key that asked for the page.
  keySha256: string;
}

export function createPairing(deps: PairingDependencies) {
  const now = deps.now ?? Date.now;
  const links = new Map<
    string,
    PairingLink & { expiresAt: number }
  >();
  const lastRequest = new Map<InstanceName, number>();

  function prune() {
    const time = now();

    for (const [key, link] of links) {
      if (link.expiresAt <= time) links.delete(key);
    }
  }

  // Why the state of a bridge could not be told.
  function unknownState(
    instance: InstanceName,
    fields: Record<string, unknown>
  ) {
    console.warn(JSON.stringify({
      event: "bridge_state_unknown",
      ...requestLogFields(),
      instance,
      ...fields
    }));
  }

  async function state(
    instance: InstanceName
  ): Promise<BridgeLinkState> {
    try {
      const response = await deps.fetcher(
        bridgeHealthUrl(instance),
        {
          redirect: "error",
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
        }
      );

      const body = (await response.text()).trim();

      if (response.status === 200 && body === "ok") return "linked";
      if (response.status === 200 && body === "pairing") return "pairing";
      if (response.status === 503) return "ended";

      unknownState(instance, {
        error: "unexpected_answer",
        status: response.status
      });

      return "unreachable";
    } catch (error) {
      unknownState(instance, errorFields(error));

      return "unreachable";
    }
  }

  function createLink(
    instance: InstanceName,
    keySha256: string
  ): string {
    prune();

    // Bounded: a client that calls the tool in a loop cannot grow
    // the table. The oldest link goes first.
    while (links.size >= MAX_LINKS) {
      const oldest = links.keys().next().value;

      if (oldest === undefined) break;

      links.delete(oldest);
    }

    const token = randomBytes(32).toString("base64url");

    links.set(digest(token), {
      instance,
      keySha256,
      expiresAt: now() + LINK_TTL_MS
    });

    return `${deps.origin}/qr/${token}`;
  }

  function lookup(token: string): PairingLink | null {
    if (!LINK_TOKEN_PATTERN.test(token)) return null;

    const link = links.get(digest(token));

    if (!link || link.expiresAt <= now()) return null;

    return { instance: link.instance, keySha256: link.keySha256 };
  }

  // Ask the root helper for fresh codes. At most one request for an
  // instance in REQUEST_INTERVAL_MS.
  function requestCodes(instance: InstanceName): boolean {
    const time = now();
    const last = lastRequest.get(instance);

    if (last !== undefined && time - last < REQUEST_INTERVAL_MS) {
      return false;
    }

    lastRequest.set(instance, time);

    console.log(JSON.stringify({
      event: "pairing_requested",
      ...requestLogFields(),
      instance
    }));

    return true;
  }

  async function qrImage(
    instance: InstanceName
  ): Promise<Buffer | null> {
    try {
      const response = await deps.fetcher(
        bridgePairUrl(instance),
        {
          redirect: "error",
          headers: {
            Authorization: `Bearer ${deps.internalToken(instance)}`
          },
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
        }
      );

      if (response.status !== 200) {
        await response.body?.cancel();
        return null;
      }

      const data = Buffer.from(await response.arrayBuffer());

      if (
        data.length > MAX_QR_BYTES ||
        !data.subarray(0, 8).equals(PNG_SIGNATURE)
      ) {
        return null;
      }

      return data;
    } catch {
      return null;
    }
  }

  return { state, createLink, lookup, requestCodes, qrImage };
}

export type Pairing = ReturnType<typeof createPairing>;

// ------------------------------------------------------------ page

const STYLE =
  "body{font-family:system-ui,-apple-system,'Segoe UI'," +
  "'Noto Sans TC',sans-serif;margin:0;background:#f4f5f7;" +
  "color:#1c1e21;line-height:1.55}" +
  "main{max-width:32rem;margin:0 auto;padding:1.5rem 1.25rem}" +
  "h1{font-size:1.3rem}.en{color:#55606e;font-size:.92rem}" +
  ".card{background:#fff;border:1px solid #d9dde3;" +
  "border-radius:10px;padding:1rem 1.2rem;margin:1rem 0}" +
  ".qr{text-align:center}.qr img{width:min(80vw,300px);" +
  "height:auto;image-rendering:pixelated;border:10px solid #fff}" +
  // The set-up page (setup-page.ts).
  "h2{font-size:1.15rem;margin:.2rem 0 .6rem}" +
  ".btn{display:block;text-align:center;text-decoration:none;" +
  "font-weight:600;padding:.8rem 1rem;border-radius:10px;" +
  "background:#128c7e;color:#fff}.btn .en{color:#e7f5f2}" +
  ".copy{white-space:pre-wrap;overflow-wrap:anywhere;" +
  "user-select:all;-webkit-user-select:all;font-size:.85rem;" +
  "background:rgba(127,127,127,.15);border-radius:8px;" +
  "padding:.7rem;margin:.5rem 0}" +
  ".warn{border:2px solid #c0392b}";

export const PAGE_HEADERS: Record<string, string> = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "X-Robots-Tag": "noindex, nofollow",
  "Content-Security-Policy":
    "default-src 'none'; img-src data:; style-src 'unsafe-inline'; " +
    "form-action 'none'; frame-ancestors 'none'; base-uri 'none'"
};

export function renderPage(
  titleZh: string,
  titleEn: string,
  body: string,
  refreshSeconds: number | null
): string {
  const refresh = refreshSeconds
    ? `<meta http-equiv="refresh" content="${refreshSeconds}">`
    : "";

  return "<!doctype html><html lang=\"zh-Hant\"><head>" +
    "<meta charset=\"utf-8\">" +
    "<meta name=\"viewport\" content=\"width=device-width," +
    "initial-scale=1\">" +
    "<meta name=\"robots\" content=\"noindex,nofollow\">" +
    refresh +
    `<title>${titleZh} · WhatTheBridge</title>` +
    `<style>${STYLE}</style></head><body><main>` +
    `<h1>${titleZh}<br><span class="en">${titleEn}</span></h1>` +
    body +
    "</main></body></html>";
}

export function pageInvalid(): string {
  return renderPage(
    "這條連結已失效", "This link has expired",
    "<div class=\"card\"><p>請回到你的 AI，再說一次「連接我的 " +
    "WhatsApp」，取得新的連結。<br><span class=\"en\">Go back to " +
    "your AI and ask it again to connect your WhatsApp for a new " +
    "link.</span></p></div>",
    null
  );
}

export function pageLinked(): string {
  return renderPage(
    "WhatsApp 已連接", "WhatsApp is connected",
    "<div class=\"card\"><p>完成。可以關閉這一頁，回到你的 AI 直接" +
    "問問題。<br><span class=\"en\">Done. Close this page and go " +
    "back to your AI.</span></p></div>",
    null
  );
}

export function pageWaiting(): string {
  return renderPage(
    "正在準備 QR 碼", "Preparing the QR code",
    "<div class=\"card\"><p>請稍候，這一頁會自動更新。<br>" +
    "<span class=\"en\">Please wait; this page updates by itself." +
    "</span></p></div>",
    4
  );
}

// For an installation with no helper: nothing will start the bridge
// anew, so "please wait" would be false. The page still reloads
// itself: it shows the code when the person has started the bridge.
export function pageNoCode(): string {
  return renderPage(
    "現在沒有 QR 碼", "No QR code now",
    "<div class=\"card\"><p>WhatsApp 橋接程式只在啟動後數分鐘內提供 " +
    "QR 碼。請在運行它的電腦上，進入 <code>quickstart</code> 目錄並執行 " +
    "<code>./setup.sh pair</code>。之後這一頁會自動顯示 QR 碼。" +
    "如果剛剛已經執行，請稍候，QR 碼會在一分鐘內出現。如果那不是你的" +
    "電腦，請聯絡負責運行的人。<br>" +
    "<span class=\"en\">The WhatsApp bridge offers a QR code only for " +
    "a few minutes after it starts. On the machine that runs it, go " +
    "to the directory <code>quickstart</code> and run " +
    "<code>./setup.sh pair</code>. This page then shows the code by " +
    "itself. If the command has just been run, wait: the code comes " +
    "within a minute. If that is not your machine, ask the person " +
    "who runs it.</span></p></div>",
    5
  );
}

export function pageCode(png: Buffer): string {
  return renderPage(
    "用手機掃描", "Scan with your phone",
    "<div class=\"card qr\"><img alt=\"WhatsApp QR code\" " +
    `src="data:image/png;base64,${png.toString("base64")}"></div>` +
    "<p>手機開啟 WhatsApp →「設定」→「已連結的裝置」→「連結裝置」，" +
    "掃描上面的 QR 碼。QR 碼約每 20 秒更新，這一頁會自動更新。" +
    "<br><span class=\"en\">On your phone: WhatsApp → Settings → " +
    "Linked devices → Link a device, then scan the code above. " +
    "It changes about every 20 seconds; this page updates by " +
    "itself.</span></p>",
    5
  );
}
