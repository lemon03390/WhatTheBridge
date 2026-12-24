// The set-up page of a connector key.
//
// The page is for the holder of a working key. It must show the
// values of that key and of no other, load nothing from outside, run
// no script, and exist only while the key works. Its address holds
// the key, so the address must never reach a log line.
//
// All keys, subjects and data are synthetic.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";

import {
  chatgptOpenUrl,
  claudeAddUrl,
  museOpenUrl,
  musePrompt,
  pageSetup
} from "../src/setup-page.js";
import { bridgeHealthUrl, type InstanceName } from "../src/instances.js";

import {
  SUBJECTS,
  defaultAccounts,
  withFixture,
  type MultiAccountFixture
} from "./support/multi-account.js";

function newKey(): string {
  return randomBytes(32).toString("base64url");
}

function give(
  fixture: MultiAccountFixture,
  instance: InstanceName,
  options: { subject?: string; issuedAt?: number; key?: string } = {}
): string {
  const key = options.key ?? newKey();

  fixture.connectors.set(instance, [
    `CONNECTOR_KEY_SHA256=${createHash("sha256").update(key).digest("hex")}`,
    `SUBJECT=${options.subject ?? SUBJECTS[instance]}`,
    `ISSUED_AT=${options.issuedAt ?? Math.floor(Date.now() / 1000)}`,
    ""
  ].join("\n"));

  return key;
}

async function get(fixture: MultiAccountFixture, path: string) {
  const response = await fixture.request(path);

  return {
    status: response.status,
    text: await response.text(),
    headers: response.headers
  };
}

function unescape(html: string): string {
  return html
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function hrefs(html: string): string[] {
  return [...html.matchAll(/href="([^"]*)"/g)].map(m => unescape(m[1]!));
}

test("The set-up page shows the values of its own key", async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "friend-a");
    const other = give(fixture, "friend-b");
    const link = `https://join.gateway.example/c/${key}/mcp`;

    fixture.network.bridges["friend-a"].linkState = "pairing";

    const reply = await get(fixture, `/c/${key}/setup`);

    assert.equal(reply.status, 200);
    assert.match(
      reply.headers.get("content-type") ?? "", /^text\/html/
    );

    const page = unescape(reply.text);

    assert.ok(page.includes(link));
    assert.ok(page.includes("https://join.gateway.example/c/mcp"));
    assert.ok(page.includes(musePrompt(link)));
    assert.ok(page.includes("連接我的 WhatsApp"));
    assert.ok(!page.includes("Your WhatsApp is linked already"));
    assert.ok(!reply.text.includes(other));

    // The three buttons, and nothing else that leaves the page.
    assert.deepEqual(hrefs(reply.text), [
      claudeAddUrl(), museOpenUrl(), chatgptOpenUrl()
    ]);

    // Only the health of this key's own bridge is asked.
    assert.deepEqual(
      fixture.network.allRequests().map(r => r.url),
      [bridgeHealthUrl("friend-a")]
    );
  });
});

test("No button carries the address or the key to another site", () => {
  const claude = new URL(claudeAddUrl());

  assert.equal(claude.origin + claude.pathname,
    "https://claude.ai/customize/connectors");
  assert.equal(claude.searchParams.get("modal"), "add-custom-connector");
  assert.equal(claude.searchParams.get("connectorName"), "WhatsApp");
  assert.equal(claude.searchParams.get("connectorUrl"), null);

  assert.equal(museOpenUrl(), "https://muse.ai/chat");

  // ChatGPT gets a chat message, and a chat is kept: no address and
  // no key in it.
  const chatgpt = new URL(chatgptOpenUrl());

  assert.equal(chatgpt.origin + chatgpt.pathname, "https://chatgpt.com/");
  assert.ok(
    chatgpt.searchParams.get("q")!.includes("No authentication")
  );
  assert.ok(!chatgptOpenUrl().includes("/c/"));

  const lines = musePrompt("https://x.example/c/k/mcp").split("\n");

  assert.equal(lines.length, 4);
  assert.ok(lines[0]!.endsWith("https://x.example/c/k/mcp"));
});

test("No link of the page holds the key or this installation's address", async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "friend-a");
    const page = (await get(fixture, `/c/${key}/setup`)).text;
    const links = hrefs(page);

    assert.equal(links.length, 3);

    for (const href of links) {
      const read = decodeURIComponent(href);

      assert.ok(!read.includes(key), href);
      assert.ok(!read.includes("join.gateway.example"), href);
      assert.ok(!read.includes("/c/"), href);
    }

    // The person pastes, and the page says so in both languages, with
    // what pasting into a chat means.
    assert.ok(page.includes("複製下面四行"));
    assert.ok(page.includes("Copy the four lines below"));
    assert.ok(page.includes("這四行含有你的 key"));
    assert.ok(page.includes("These four lines hold your key"));
    assert.ok(page.includes("複製下面的網址"));
    assert.ok(page.includes("Copy the address below"));
  });
});

test("The page is served to a browser on any site, and to HEAD without a body", async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "friend-a");

    const framed = await fixture.request(`/c/${key}/setup`, {
      headers: { Origin: "https://other.example" }
    });

    assert.equal(framed.status, 200);
    assert.equal(framed.headers.get("access-control-allow-origin"), null);

    const head = await fixture.request(`/c/${key}/setup`, {
      method: "HEAD"
    });

    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    assert.equal(head.headers.get("cache-control"), "no-store");
  });
});

test("Other spellings of the page address show nothing and leave no key in the log", async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "friend-a");

    for (const path of [
      `/c/${key}/setup/`, `/c/${key}/SETUP`, `//c/${key}/setup`,
      `/c/${key}/setup%2F`, `/c/${key}%2Fsetup`
    ]) {
      const reply = await get(fixture, path);

      assert.equal(reply.status, 404, path);
      assert.ok(!reply.text.includes(key), path);
    }

    assert.ok(!fixture.logs.join("\n").includes(key));
  });
});

test("The Muse text puts the address in once, as it is", () => {
  // An address with characters that a replace pattern would read as
  // commands ($&, $1) must arrive unchanged.
  const odd = "https://x.example/c/$&$1$$/mcp";
  const text = musePrompt(odd);

  assert.equal(text.split("\n").length, 4);
  assert.equal(text.split(odd).length, 2);
  assert.ok(!text.includes("{link}"));
});

test("The page has the headers of a private page and runs nothing", async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "friend-a");
    const reply = await get(fixture, `/c/${key}/setup`);

    assert.equal(reply.headers.get("cache-control"), "no-store");
    assert.equal(reply.headers.get("referrer-policy"), "no-referrer");
    assert.equal(reply.headers.get("x-frame-options"), "DENY");
    assert.equal(
      reply.headers.get("x-robots-tag"), "noindex, nofollow"
    );

    const csp = reply.headers.get("content-security-policy") ?? "";

    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /form-action 'none'/);
    assert.ok(!/script-src|unsafe-eval/.test(csp));

    assert.ok(!/<script|<iframe|<form|<img|<link|onclick|javascript:/i
      .test(reply.text));
    assert.ok(!/src="/i.test(reply.text));

    for (const href of hrefs(reply.text)) {
      assert.match(href, /^https:\/\/(claude\.ai|muse\.ai|chatgpt\.com)\//);
    }

    for (const anchor of reply.text.match(/<a [^>]*>/g) ?? []) {
      assert.ok(anchor.includes("rel=\"noopener noreferrer\""));
    }
  });
});

test("The owner's page has no pairing step and asks no bridge", async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "personal");
    const reply = await get(fixture, `/c/${key}/setup`);

    assert.equal(reply.status, 200);
    assert.ok(reply.text.includes("Your WhatsApp is linked already"));
    assert.ok(!reply.text.includes("連接我的 WhatsApp"));
    assert.equal(fixture.network.allRequests().length, 0);
  });
});

test("A friend whose WhatsApp is linked is not told to scan again", async () => {
  await withFixture(async fixture => {
    // A fixed key, with the letters that the page is searched for: a
    // random key held them now and then, and the test failed by chance.
    const key = give(fixture, "friend-e", { key: "QR".padEnd(43, "A") });

    fixture.network.bridges["friend-e"].linkState = "linked";

    const reply = await get(fixture, `/c/${key}/setup`);

    assert.equal(reply.status, 200);
    assert.ok(reply.text.includes("Your WhatsApp is linked already"));
    assert.ok(!reply.text.includes("連接我的 WhatsApp"));
    assert.ok(!reply.text.includes("connect my WhatsApp"));
    // Everything of the page but the key itself. The key is the only
    // text of the page that differs from one run to the next.
    assert.ok(reply.text.includes(key));
    assert.ok(!reply.text.replaceAll(key, "").includes("QR"));
    assert.equal(
      fixture.network.bridges["friend-e"].requests.length, 1
    );
  });
});

test("A friend whose WhatsApp is not confirmed linked gets the connect steps", async () => {
  for (const state of ["pairing", "ended", "unreachable"] as const) {
    await withFixture(async fixture => {
      const key = give(fixture, "friend-a");
      const bridge = fixture.network.bridges["friend-a"];

      if (state === "unreachable") {
        bridge.mode = "down";
      } else {
        bridge.linkState = state;
      }

      const reply = await get(fixture, `/c/${key}/setup`);

      assert.equal(reply.status, 200, state);
      assert.ok(reply.text.includes("連接我的 WhatsApp"), state);
      assert.ok(
        !reply.text.includes("Your WhatsApp is linked already"), state
      );
    });
  }
});

test("A bridge that never answers the health request does not hold the page", async () => {
  // The probe time-out of src/pairing.ts (3 s) is a constant and
  // cannot be injected without a change of src/, so this test waits
  // for the real time-out. Without AbortSignal.timeout the page never
  // answers and the race below fails the test.
  await withFixture(async fixture => {
    const key = give(fixture, "friend-a");
    const bridge = fixture.network.bridges["friend-a"];

    bridge.mode = "hang";

    const started = Date.now();
    let timer: NodeJS.Timeout | undefined;

    try {
      const reply = await Promise.race([
        get(fixture, `/c/${key}/setup`),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error(
              "the set-up page did not answer in 8 s"
            )),
            8000
          );
        })
      ]);

      const seconds = (Date.now() - started) / 1000;

      assert.equal(reply.status, 200);
      assert.ok(reply.text.includes("連接我的 WhatsApp"));
      assert.ok(
        !reply.text.includes("Your WhatsApp is linked already")
      );
      assert.equal(bridge.requests.length, 1);
      // It waited for the time-out of the probe, and not much more.
      assert.ok(seconds >= 2.5, `answered too early: ${seconds}`);
      assert.ok(seconds < 6, `answered too late: ${seconds}`);
    } finally {
      clearTimeout(timer);
    }
  });
});

test("An unknown or closed key gets 404 before any bridge call", async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "friend-a");

    assert.equal((await get(fixture, `/c/${newKey()}/setup`)).status, 404);
    assert.equal(fixture.network.allRequests().length, 0);

    fixture.setAccounts(defaultAccounts().map(account =>
      account.instance === "friend-a"
        ? { ...account, enabled: false }
        : account
    ));

    assert.equal((await get(fixture, `/c/${key}/setup`)).status, 404);
    assert.equal(fixture.network.allRequests().length, 0);
  });
});

test("The page function shows the linked text for the owner or a linked friend", () => {
  const base = {
    link: "https://x.example/c/k/mcp",
    headerUrl: "https://x.example/c/mcp",
    key: "k"
  };
  const done = "Your WhatsApp is linked already";

  assert.ok(pageSetup({ ...base, owner: true, linked: false }).includes(done));
  assert.ok(pageSetup({ ...base, owner: false, linked: true }).includes(done));
  assert.ok(!pageSetup({ ...base, owner: false, linked: false }).includes(done));
});

test("Only a working key has a page", async () => {
  await withFixture(async fixture => {
    const now = Math.floor(Date.now() / 1000);
    const key = give(fixture, "friend-a", { issuedAt: now - 100 });

    assert.equal((await get(fixture, `/c/${key}/setup`)).status, 200);

    const refused = async (path: string, name: string) => {
      const reply = await get(fixture, path);

      assert.equal(reply.status, 404, name);
      assert.equal(reply.text, "{\"error\":\"not_found\"}", name);
      assert.ok(!reply.text.includes("<"), name);
    };

    await refused(`/c/${newKey()}/setup`, "an unknown key");
    await refused(`/c/${key.slice(0, 42)}/setup`, "a short key");
    await refused(`/c/${key}/setup/`, "a longer path");
    await refused(`/c/${key}/setup/x`, "a path under it");
    await refused("/c/setup", "no key");
    await refused(`/c/Bearer%20${key}/setup`, "another written form");
    await refused(
      `/c/${encodeURIComponent("<script>alert(1)</script>")}/setup`,
      "markup in place of a key"
    );

    // Closed by the registry: a cutoff after the issue time.
    fixture.setAccounts(defaultAccounts().map(account =>
      account.instance === "friend-a"
        ? { ...account, revokedBefore: now - 50 }
        : account
    ));
    await refused(`/c/${key}/setup`, "a key before the cutoff");

    // Disabled.
    fixture.setAccounts(defaultAccounts().map(account =>
      account.instance === "friend-a"
        ? { ...account, enabled: false }
        : account
    ));
    await refused(`/c/${key}/setup`, "a disabled account");

    // The file names another account's subject.
    fixture.setAccounts(defaultAccounts());

    const crossed = give(fixture, "friend-a", {
      subject: SUBJECTS["friend-b"]
    });

    await refused(`/c/${crossed}/setup`, "a file of another account");

    // Replaced, then removed.
    await refused(`/c/${key}/setup`, "a replaced key");
    fixture.connectors.delete("friend-a");
    await refused(`/c/${crossed}/setup`, "a removed key");

    // Only GET shows a page.
    const fresh = give(fixture, "friend-a");

    for (const method of ["POST", "PUT", "DELETE"]) {
      const response = await fixture.request(`/c/${fresh}/setup`, {
        method
      });

      assert.equal(response.status, 404, method);
    }
  });
});

test("A registry that cannot be read gives no page", async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "friend-a");

    fixture.breakRegistry();

    const reply = await get(fixture, `/c/${key}/setup`);

    assert.equal(reply.status, 503);
    assert.ok(!reply.text.includes(key));
  });
});

test("The address of the page is in no log line", async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "friend-a");

    await get(fixture, `/c/${key}/setup`);
    await get(fixture, `/c/${newKey()}/setup`);

    const logs = fixture.logs.join("\n");

    assert.ok(!logs.includes(key));
    assert.ok(
      !logs.includes(createHash("sha256").update(key).digest("hex"))
    );
    assert.ok(!logs.includes(SUBJECTS["friend-a"]));
    assert.ok(fixture.logs.some(
      line => line.includes('"path":"/c/{key}/setup"') &&
        line.includes('"status":200') &&
        line.includes('"instance":"friend-a"')
    ));
    assert.ok(fixture.logs.some(
      line => line.includes('"path":"/c/{key}/setup"') &&
        line.includes('"status":404')
    ));
  });
});

test("Text in the page is escaped", () => {
  const html = pageSetup({
    link: "https://x.example/c/<k>&\"'/mcp",
    headerUrl: "https://x.example/c/mcp",
    key: "<img src=x onerror=1>",
    owner: false,
    linked: false
  });

  assert.ok(!html.includes("<img"));
  assert.ok(!html.includes("<k>"));
  assert.ok(html.includes("&lt;img src=x onerror=1&gt;"));
});

// -------------------------------------------------------- named links

// The first link of an instance and two named links beside it.
function giveLinks(
  fixture: MultiAccountFixture,
  instance: InstanceName,
  level: "core" | "extended" | "full" = "core"
) {
  const first = give(fixture, instance);
  const keys = { "night-owl": newKey(), "morning-lark": newKey() };

  fixture.links.set(instance, Object.entries(keys).map(([name, key]) =>
    `${name} ${level} ${createHash("sha256").update(key).digest("hex")} ` +
    `${Math.floor(Date.now() / 1000)} ${SUBJECTS[instance]}\n`
  ).join(""));

  return { first, ...keys };
}

test("The page of a named link shows its name, level and the hint for a task, and names no other", async () => {
  await withFixture(async fixture => {
    const keys = giveLinks(fixture, "friend-a");
    const key = keys["night-owl"];
    const reply = await get(fixture, `/c/${key}/setup`);

    assert.equal(reply.status, 200);

    const page = unescape(reply.text);

    assert.ok(page.includes("這條連結：night-owl"));
    assert.ok(page.includes("This link: night-owl"));
    assert.ok(page.includes("權限：core（只讀，不會傳送或更改任何內容）"));
    assert.ok(page.includes("Level: core (read only: nothing is sent or changed)"));
    assert.ok(page.includes("以 reader「任務名稱」呼叫 whats_new"));
    assert.ok(page.includes(
      "For a scheduled task that needs its own place: call whats_new " +
      "with reader <task name>."
    ));
    assert.ok(page.includes(
      "排程任務要有自己的閱讀位置時，叫它以 reader「任務名稱」呼叫 whats_new。"
    ));
    // Escaped in the page.
    assert.ok(reply.text.includes("reader &lt;task name&gt;"));
    assert.ok(!reply.text.includes("<task"));

    assert.ok(page.includes(`https://join.gateway.example/c/${key}/mcp`));
    assert.ok(!reply.text.includes("morning-lark"));
    assert.ok(!reply.text.includes(keys["morning-lark"]));
    assert.ok(!reply.text.includes(keys.first));

    for (const href of hrefs(reply.text)) {
      assert.ok(!decodeURIComponent(href).includes(key), href);
    }
  });
});

test("The page shows what a link can do now when the account allows less", async () => {
  await withFixture(async fixture => {
    fixture.setAccounts(defaultAccounts().map(account =>
      ({ ...account, permissionLevel: "core" as const })
    ));

    const keys = giveLinks(fixture, "friend-a", "full");
    const page = unescape(
      (await get(fixture, `/c/${keys["night-owl"]}/setup`)).text
    );

    assert.ok(page.includes("Level: full"));
    assert.ok(page.includes("Now: core (read only: nothing is sent or changed)"));
    assert.ok(page.includes("現在：core（只讀，不會傳送或更改任何內容）"));
  });
});

test("The page of the first link is as before, and a removed link has no page", async () => {
  await withFixture(async fixture => {
    const before = give(fixture, "friend-a");
    const plain = (await get(fixture, `/c/${before}/setup`)).text;
    const keys = giveLinks(fixture, "friend-a");
    const first = (await get(fixture, `/c/${keys.first}/setup`)).text;

    assert.equal(first.replaceAll(keys.first, before), plain);
    assert.ok(!first.includes("This link"));

    assert.equal(
      (await get(fixture, `/c/${keys["night-owl"]}/setup`)).status, 200
    );

    fixture.links.delete("friend-a");

    assert.equal(
      (await get(fixture, `/c/${keys["night-owl"]}/setup`)).status, 404
    );
  });
});

test("The values of a link are escaped", () => {
  const page = pageSetup({
    link: "l",
    headerUrl: "h",
    key: "k",
    owner: false,
    linked: false,
    named: {
      name: "<b>\"x\"&",
      level: "core",
      now: "core"
    }
  });

  assert.ok(page.includes("&lt;b&gt;&quot;x&quot;&amp;"));
  assert.ok(!page.includes("<b>"));
});
