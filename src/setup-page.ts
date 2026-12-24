// The set-up page of a connector key: /c/<key>/setup.
//
// The owner sends this one address to a friend. The page shows, for
// each AI client, the shortest way to add the connector: a button
// that opens the client with the values filled in, and the same
// values as text to copy.
//
// The page is for the holder of the key: it shows the key. It has
// the same headers as the QR page (no script, no outside resource,
// no referrer, no cache, no index). The buttons are plain links to
// the AI clients. No link carries the connector address or the key:
// an address of another site goes into the browser history and that
// site's logs. The person copies the text and pastes it there.
//
// The button addresses are the ones that the clients accept for a
// filled-in start (a client can change
// them). When one stops working, the text under it still does.

import { renderPage } from "./pairing.js";
import type { PermissionLevel } from "./permissions.js";

export interface SetupPageInput {
  // https://<public name>/c/<key>/mcp
  link: string;
  // https://<public name>/c/mcp
  headerUrl: string;
  key: string;
  // The owner's own key: the WhatsApp is linked already.
  owner: boolean;
  // The bridge of this key reports a linked WhatsApp account (a room
  // made on the entry page is linked before its key exists). Only
  // a confirmed "linked" is true; any doubt is false, and the page
  // then shows the connect steps.
  linked: boolean;
  // A named link (see links.ts): its name, its level and what it can
  // do now (the lower of its level and the account's). Not given for
  // the first link. The page names no other link.
  named?: {
    name: string;
    level: PermissionLevel;
    now: PermissionLevel;
  };
}

// The text that makes Muse build the connector; {link} stands for
// the address. The host tools of an installation with several
// accounts (not published) print the same four lines.
export const MUSE_PROMPT_LINES = Object.freeze([
  "Create a Custom Connector named WhatsApp for this remote MCP " +
    "server: {link}",
  "Transport: remote Streamable HTTP.",
  "Authentication: none. The URL itself is the secret. " +
    "Do not ask me for an API key.",
  "After creating it, list its tools and save it so that I can " +
    "use it in new chats."
]);

export function musePrompt(link: string): string {
  return MUSE_PROMPT_LINES.join("\n").replace("{link}", () => link);
}

// The text for ChatGPT. It becomes a chat message, and ChatGPT cannot
// add a connector from a message: the person types the address into
// a settings form in any case. So the text does not hold the
// address, and the key stays out of the chat.
export function chatgptPrompt(): string {
  return [
    "Help me add a custom MCP server to ChatGPT, one step at a time.",
    "Name: WhatsApp",
    "URL: I have it ready and will paste it into the form myself.",
    "Authentication: No authentication",
    "Tell me where to click. If my account has no option to add a " +
      "custom MCP server, say so."
  ].join("\n");
}

export function claudeAddUrl(): string {
  const query = new URLSearchParams({
    modal: "add-custom-connector",
    connectorName: "WhatsApp"
  });

  return `https://claude.ai/customize/connectors?${query.toString()}`;
}

export function museOpenUrl(): string {
  return "https://muse.ai/chat";
}

export function chatgptOpenUrl(): string {
  return "https://chatgpt.com/?q=" +
    encodeURIComponent(chatgptPrompt());
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function button(href: string, zh: string, en: string): string {
  return `<p><a class="btn" href="${escapeHtml(href)}" ` +
    "target=\"_blank\" rel=\"noopener noreferrer\">" +
    `${zh}<br><span class="en">${en}</span></a></p>`;
}

function copy(text: string): string {
  return `<pre class="copy">${escapeHtml(text)}</pre>`;
}

// What a level does: [Chinese, English].
const LEVEL_WORDS: Record<PermissionLevel, [string, string]> = {
  core: ["只讀，不會傳送或更改任何內容", "read only: nothing is sent or changed"],
  extended: [
    "只讀，不會傳送或更改任何內容；可看媒體、聯絡人和群組",
    "read only: nothing is sent or changed; with media, contacts and groups"
  ],
  full: [
    "AI 可以用你的名義傳送、修改和刪除",
    "the assistant can also send, edit and delete as you"
  ]
};

function namedCard(named: NonNullable<SetupPageInput["named"]>): string {
  const name = escapeHtml(named.name);
  const level = escapeHtml(named.level);
  const [zh, en] = LEVEL_WORDS[named.now];
  const lower = named.now !== named.level;

  return `<div class="card"><h2>這條連結：${name}<br>` +
    `<span class="en">This link: ${name}</span></h2>` +
    `<p>權限：${level}` +
    (lower ? `。帳戶的權限較低，現在：${escapeHtml(named.now)}` : "") +
    `（${zh}）<br><span class="en">Level: ${level}` +
    (lower
      ? `. The account allows less. Now: ${escapeHtml(named.now)}`
      : "") +
    ` (${en}).</span></p>` +
    "<p>排程任務要有自己的閱讀位置時，叫它以 reader「任務名稱」呼叫 " +
    "whats_new。<br><span class=\"en\">For a scheduled task that needs " +
    "its own place: call whats_new with reader " +
    `${escapeHtml("<task name>")}.</span></p></div>`;
}

export function pageSetup(input: SetupPageInput): string {
  const { link, headerUrl, key, owner, linked, named } = input;

  // A named link cannot start a pairing (see mcp/server.ts).
  const ownerLinks =
    "<div class=\"card\"><h2>加好之後：連結 WhatsApp</h2>" +
    "<p>WhatsApp 未連接。這條連結不能開始連結帳戶。請安裝的擁有者在" +
    "運行 Gateway 的電腦上執行 <code>./setup.sh pair</code>，或用" +
    "第一條連結。<br><span class=\"en\">WhatsApp is not connected. " +
    "This link cannot start linking. The owner of the installation " +
    "runs <code>./setup.sh pair</code>, or uses the first link." +
    "</span></p></div>";

  const after = owner || linked
    ? "<div class=\"card\"><h2>之後</h2><p>你的 WhatsApp 已經連接。" +
      "直接問 AI「我的 WhatsApp 連線狀態」。<br>" +
      "<span class=\"en\">Your WhatsApp is linked already: ask for " +
      "the connection status.</span></p></div>"
    : named
    ? ownerLinks
    : "<div class=\"card\"><h2>加好之後：連結 WhatsApp</h2>" +
      "<p>1. 對 AI 說「連接我的 WhatsApp」。<br>" +
      "2. AI 會給你一條 QR 頁的連結。用<strong>電腦或平板</strong>" +
      "開啟。<br>" +
      "3. 手機開啟 WhatsApp →「設定」→「已連結的裝置」→「連結裝置」，" +
      "掃描 QR 碼。<br>" +
      "<span class=\"en\">Then say to the AI: \"connect my " +
      "WhatsApp\". Open the QR page it gives on a computer or " +
      "tablet and scan the code with the phone: WhatsApp → Settings " +
      "→ Linked devices → Link a device.</span></p></div>";

  const body =
    "<div class=\"card warn\"><p><strong>這一頁等同密碼。</strong>" +
    "不要轉發、截圖或貼到群組。<br><span class=\"en\">This page is " +
    "like a password. Do not forward it, and take no screenshot." +
    "</span></p></div>" +

    (named ? namedCard(named) : "") +

    "<div class=\"card\"><h2>Claude</h2>" +
    "<p>1. 複製下面的網址。<br>2. 按按鈕，把網址貼到網址欄，按" +
    "「Add」，再按「Connect」。用網頁版或電腦版加一次，手機 App " +
    "之後也可以用。<br><span class=\"en\">1. Copy the address below. " +
    "2. Press the button, paste it into the URL field, press Add, " +
    "then Connect. Add it once on the web or the desktop app; the " +
    "phone app can use it afterwards.</span></p>" +
    copy(link) +
    button(
      claudeAddUrl(), "開啟 Claude 加入連接器", "Add to Claude"
    ) +
    "<p>按鈕不行的話：Customize → Connectors → Add custom connector，" +
    "名稱填 WhatsApp，網址貼上面那條，登入方式選「No sign-in」。" +
    "<br><span class=\"en\">If the button does not work: Customize " +
    "→ Connectors → Add custom connector, name WhatsApp, the " +
    "address above, sign-in \"No sign-in\".</span></p></div>" +

    "<div class=\"card\"><h2>Meta Muse</h2>" +
    "<p>1. 複製下面四行。<br>2. 按按鈕開啟 Muse，貼到新對話後送出。" +
    "<br><span class=\"en\">1. Copy the four lines below. 2. Press " +
    "the button to open Muse, paste them into a new chat and send." +
    "</span></p>" +
    copy(musePrompt(link)) +
    button(museOpenUrl(), "開啟 Muse", "Open Muse") +
    "<p><strong>這四行含有你的 key</strong>，送出後會留在 Muse 的" +
    "對話紀錄裡。不要分享或匯出那段對話；如果分享了，請換一條新的 " +
    "key。<br><span class=\"en\"><strong>These four lines hold your " +
    "key</strong>, and they stay in the chat history of Muse. Do not " +
    "share or export that chat; if you did, get a new key.</span></p>" +
    "<p>如果 Muse 要求 API key，貼上這一頁最下面的 key。<br>" +
    "<span class=\"en\">If Muse asks for an API key, paste the key " +
    "from the end of this page.</span></p></div>" +

    "<div class=\"card\"><h2>ChatGPT</h2>" +
    button(
      chatgptOpenUrl(), "開啟 ChatGPT（會一步步帶你做）",
      "Open ChatGPT"
    ) +
    "<p>ChatGPT 問你網址時，把下面這條貼到它的設定表格，不要貼到" +
    "對話裡。<br><span class=\"en\">When ChatGPT asks for the " +
    "address, paste the one below into its settings form, not into " +
    "the chat.</span></p>" +
    "<p>要用網頁版。加入自訂 MCP 伺服器：名稱 WhatsApp，網址貼下面" +
    "這條，驗證選「No authentication」。<strong>不是每個帳戶都有" +
    "這個選項</strong>；沒有的話請改用 Claude 或 Muse。<br>" +
    "<span class=\"en\">On the web: add a custom MCP server, name " +
    "WhatsApp, this address, authentication \"No authentication\". " +
    "Not every account offers this; use Claude or Muse " +
    "then.</span></p>" +
    copy(link) + "</div>" +

    after +

    "<div class=\"card\"><h2>如果 AI 要求 API key</h2>" +
    "<p>網址 / Address:</p>" + copy(headerUrl) +
    "<p>API key（header：Authorization）:</p>" + copy(key) + "</div>";

  return renderPage(
    "把 WhatsApp 接到你的 AI", "Connect WhatsApp to your AI",
    body, null
  );
}
