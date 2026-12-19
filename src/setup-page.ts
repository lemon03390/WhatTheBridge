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
// the AI clients. The Claude and Muse links carry the connector
// address to that client, which is what adding a connector there
// does; the ChatGPT link does not need it and does not carry it.
//
// The button addresses are the ones that the clients accept for a
// filled-in start (a client can change
// them). When one stops working, the text under it still does.

import { renderPage } from "./pairing.js";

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

export function claudeAddUrl(link: string): string {
  const query = new URLSearchParams({
    modal: "add-custom-connector",
    connectorName: "WhatsApp",
    connectorUrl: link
  });

  return `https://claude.ai/customize/connectors?${query.toString()}`;
}

export function museOpenUrl(link: string): string {
  return "https://muse.ai/chat?prompt=" +
    encodeURIComponent(musePrompt(link));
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

export function pageSetup(input: SetupPageInput): string {
  const { link, headerUrl, key, owner, linked } = input;

  const after = owner || linked
    ? "<div class=\"card\"><h2>之後</h2><p>你的 WhatsApp 已經連接。" +
      "直接問 AI「我的 WhatsApp 連線狀態」。<br>" +
      "<span class=\"en\">Your WhatsApp is linked already: ask for " +
      "the connection status.</span></p></div>"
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

    "<div class=\"card\"><h2>Claude</h2>" +
    button(
      claudeAddUrl(link), "在 Claude 加入（已填好）", "Add to Claude"
    ) +
    "<p>按「Add」，再按「Connect」。用網頁版或電腦版加一次，手機 " +
    "App 之後也可以用。<br><span class=\"en\">Press Add, then " +
    "Connect. Add it once on the web or the desktop app; the phone " +
    "app can use it afterwards.</span></p>" +
    "<p>按鈕不行的話：Customize → Connectors → Add custom connector，" +
    "名稱填 WhatsApp，網址貼下面這條，登入方式選「No sign-in」。" +
    "<br><span class=\"en\">If the button does not work: Customize " +
    "→ Connectors → Add custom connector, name WhatsApp, this " +
    "address, sign-in \"No sign-in\".</span></p>" +
    copy(link) + "</div>" +

    "<div class=\"card\"><h2>Meta Muse</h2>" +
    button(
      museOpenUrl(link), "開啟 Muse（訊息已寫好）", "Open Muse"
    ) +
    "<p>送出已寫好的訊息。如果 Muse 要求 API key，貼上這一頁最下面" +
    "的 key。<br><span class=\"en\">Send the message that is " +
    "written already. If Muse asks for an API key, paste the key " +
    "from the end of this page.</span></p>" +
    "<p>按鈕不行的話，把下面四行貼到 Muse 的新對話：<br>" +
    "<span class=\"en\">If the button does not work, paste these " +
    "four lines into a new chat:</span></p>" +
    copy(musePrompt(link)) + "</div>" +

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
