// Connector keys.
//
// A friend's account signs in with a secret key in the connector
// address. The key must reach only its own instance; a disabled or
// revoked account must be refused; the key must never appear in a
// response or a log; and the connect_whatsapp tool must give a QR
// page that shows only that instance's pairing code.
//
// The owner's account can have one key in addition to its OAuth
// sign-in. It must reach only the owner's instance, stop when its
// file is removed or replaced, and leave the OAuth sign-in alone. A
// key also works in a header (/c/mcp), and nowhere else.
//
// All keys, subjects, tokens and data are synthetic.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";

import { originHostForLog } from "../src/app.js";
import {
  connectorKeyFromHeaders,
  parseConnectorFile,
  presentedConnectorKey,
  resolveConnectorKey
} from "../src/connectors.js";
import { INSTANCE_NAMES } from "../src/instances.js";
import {
  CORE_READ_TOOLS,
  EXTENDED_READ_TOOLS,
  FULL_ACCESS_TOOLS
} from "../src/permissions.js";
import { LINK_TTL_MS, REQUEST_INTERVAL_MS } from "../src/pairing.js";
import type { InstanceName } from "../src/instances.js";

import {
  SUBJECTS,
  defaultAccounts,
  sign,
  withFixture,
  type MultiAccountFixture
} from "./support/multi-account.js";

const LIST = { jsonrpc: "2.0", id: 1, method: "tools/list" };

function newKey(): string {
  return randomBytes(32).toString("base64url");
}

function connectorFile(
  key: string,
  subject: string,
  issuedAt = Math.floor(Date.now() / 1000)
): string {
  return [
    `CONNECTOR_KEY_SHA256=${createHash("sha256").update(key).digest("hex")}`,
    `SUBJECT=${subject}`,
    `ISSUED_AT=${issuedAt}`,
    ""
  ].join("\n");
}

function give(
  fixture: MultiAccountFixture,
  instance: InstanceName,
  options: { subject?: string; issuedAt?: number } = {}
): string {
  const key = newKey();

  fixture.connectors.set(
    instance,
    connectorFile(
      key,
      options.subject ?? SUBJECTS[instance],
      options.issuedAt
    )
  );

  return key;
}

async function post(
  fixture: MultiAccountFixture,
  path: string,
  body: unknown = LIST
) {
  return fixture.post(null, body, { path });
}

function linkFrom(text: string): string {
  const match = text.match(
    /https:\/\/join\.gateway\.example\/qr\/([A-Za-z0-9_-]{43})/
  );

  assert.ok(match, "the tool gives a QR page link");

  return `/qr/${match[1]}`;
}

async function page(fixture: MultiAccountFixture, path: string) {
  const response = await fixture.request(path);

  return {
    status: response.status,
    text: await response.text(),
    headers: response.headers
  };
}

// ------------------------------------------------------------ sign-in

test("A connector key reaches only its own instance", async () => {
  await withFixture(async fixture => {
    const keys = {
      "friend-a": give(fixture, "friend-a"),
      "friend-b": give(fixture, "friend-b")
    };

    for (const [instance, key] of Object.entries(keys)) {
      const client = await fixture.connectPath(`/c/${key}/mcp`);
      const outcome = await fixture.call(client, "list_messages");

      assert.equal(outcome.isError, false);
      assert.equal(outcome.payload?.owner, instance);

      for (const other of ["personal", "friend-a", "friend-b",
        "friend-c", "friend-d"] as const) {
        if (other === instance) continue;

        assert.ok(
          !outcome.text.includes(fixture.network.bridges[other].marker)
        );
      }
    }
  });
});

test("Unknown, malformed or removed keys get 404 and reach no bridge", async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "friend-a");
    const before = fixture.network.allRequests().length;

    for (const path of [
      `/c/${newKey()}/mcp`,
      `/c/${key.slice(0, 42)}/mcp`,
      `/c/${key}x/mcp`,
      `/c/${key.toUpperCase()}/mcp`,
      "/c//mcp",
      `/c/${encodeURIComponent("../../mcp")}/mcp`
    ]) {
      const reply = await post(fixture, path);

      assert.equal(reply.status, 404, path);
      assert.equal(reply.headers.get("www-authenticate"), null);
    }

    fixture.connectors.delete("friend-a");
    assert.equal((await post(fixture, `/c/${key}/mcp`)).status, 404);

    assert.equal(fixture.network.allRequests().length, before);
  });
});

test("The registry decides: a key of a disabled account is refused", async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "friend-a");

    assert.equal((await post(fixture, `/c/${key}/mcp`)).status, 200);

    fixture.setAccounts(defaultAccounts().map(account =>
      account.instance === "friend-a"
        ? { ...account, enabled: false }
        : account
    ));

    const reply = await post(fixture, `/c/${key}/mcp`);

    assert.equal(reply.status, 403);
    assert.match(reply.text, /account_unavailable/);
  });
});

test("A revocation cutoff closes the key; a newer key works", async () => {
  await withFixture(async fixture => {
    const now = Math.floor(Date.now() / 1000);
    const old = give(fixture, "friend-a", { issuedAt: now - 100 });

    fixture.setAccounts(defaultAccounts().map(account =>
      account.instance === "friend-a"
        ? { ...account, revokedBefore: now - 50 }
        : account
    ));

    assert.equal((await post(fixture, `/c/${old}/mcp`)).status, 403);

    const fresh = give(fixture, "friend-a", { issuedAt: now });

    assert.equal((await post(fixture, `/c/${old}/mcp`)).status, 404);
    assert.equal((await post(fixture, `/c/${fresh}/mcp`)).status, 200);
  });
});

test("A connector file cannot point at another instance or the owner", async () => {
  await withFixture(async fixture => {
    // friend-a's file names friend-b's subject.
    const crossed = give(fixture, "friend-a", {
      subject: SUBJECTS["friend-b"]
    });

    assert.equal((await post(fixture, `/c/${crossed}/mcp`)).status, 403);

    // friend-a's file names the owner's subject.
    const owner = give(fixture, "friend-a", {
      subject: SUBJECTS.personal
    });

    assert.equal((await post(fixture, `/c/${owner}/mcp`)).status, 403);

    // The owner's file names a friend's subject.
    fixture.connectors.clear();

    const reversed = give(fixture, "personal", {
      subject: SUBJECTS["friend-b"]
    });

    assert.equal((await post(fixture, `/c/${reversed}/mcp`)).status, 403);
    assert.equal(
      (await fixture.post(reversed, LIST, { path: "/c/mcp" })).status,
      403
    );

    for (const bridge of ["personal", "friend-b"] as const) {
      assert.equal(
        fixture.network.bridges[bridge].mcpRequests().length, 0
      );
    }
  });
});

test("The permission level of the registry applies to a key", async () => {
  await withFixture(async fixture => {
    fixture.setAccounts(defaultAccounts().map(account =>
      account.instance === "friend-a"
        ? { ...account, permissionLevel: "core" as const }
        : account
    ));

    const key = give(fixture, "friend-a");
    const client = await fixture.connectPath(`/c/${key}/mcp`);
    const names = (await client.listTools()).tools.map(t => t.name);

    assert.deepEqual(
      names.sort(),
      ["connect_whatsapp", "whats_new", ...CORE_READ_TOOLS].sort()
    );

    const send = await fixture.call(client, "send_message", {
      recipient: "x", message: "y"
    });

    assert.equal(send.isError, true);
    assert.equal(fixture.network.bridges["friend-a"].sent.length, 0);
  });
});

test("An OAuth bearer token is not a way into a connector path", async () => {
  await withFixture(async fixture => {
    give(fixture, "friend-a");

    const token = await sign(SUBJECTS["friend-a"]);
    const reply = await fixture.post(token, LIST, {
      path: `/c/${newKey()}/mcp`
    });

    assert.equal(reply.status, 404);
  });
});

test("The owner's OAuth account gets no connect tool", async () => {
  await withFixture(async fixture => {
    const client = await fixture.connect(await sign(SUBJECTS.personal));
    const names = (await client.listTools()).tools.map(t => t.name);

    assert.ok(!names.includes("connect_whatsapp"));
  });
});

test("A connector key appears in no response and no log line", async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "friend-a");
    const client = await fixture.connectPath(`/c/${key}/mcp`);

    await fixture.call(client, "list_messages");
    await post(fixture, `/c/${newKey()}/mcp`);

    const text = fixture.observableText();

    assert.ok(!text.includes(key));
    assert.ok(
      !text.includes(createHash("sha256").update(key).digest("hex"))
    );
    assert.ok(!text.includes(SUBJECTS["friend-a"]));
    assert.ok(fixture.logs.some(line => line.includes("/c/{key}/mcp")));
  });
});

test("Connector files with errors are refused", () => {
  const key = newKey();
  const good = connectorFile(key, SUBJECTS["friend-a"]);

  assert.equal(
    parseConnectorFile("friend-a", good).subject, SUBJECTS["friend-a"]
  );

  for (const content of [
    "",
    good.replace(/SUBJECT=.*/, "SUBJECT=not-a-uuid"),
    good.replace(/ISSUED_AT=.*/, "ISSUED_AT=-1"),
    good.replace(/CONNECTOR_KEY_SHA256=.*/, "CONNECTOR_KEY_SHA256=abc"),
    good + "EXTRA=1\n",
    good + good,
    good.replace("SUBJECT=", "SUBJECT ")
  ]) {
    assert.throws(() => parseConnectorFile("friend-a", content));
  }
});

// ------------------------------------------------------------ pairing

test("connect_whatsapp on a linked account says so and gives no link", async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "friend-a");
    const client = await fixture.connectPath(`/c/${key}/mcp`);
    const outcome = await fixture.call(client, "connect_whatsapp");

    assert.equal(outcome.isError, false);
    assert.match(outcome.text, /already connected/);
    assert.ok(!outcome.text.includes("/qr/"));
  });
});

test("The QR page shows the code of its own instance only", async () => {
  await withFixture(async fixture => {
    const a = fixture.network.bridges["friend-a"];
    const b = fixture.network.bridges["friend-b"];

    a.linkState = "pairing";
    b.linkState = "pairing";

    const client = await fixture.connectPath(
      `/c/${give(fixture, "friend-a")}/mcp`
    );
    const path = linkFrom(
      (await fixture.call(client, "connect_whatsapp")).text
    );

    const shown = await page(fixture, path);
    const codeA = a.pairingImage().toString("base64");
    const codeB = b.pairingImage().toString("base64");

    assert.equal(shown.status, 200);
    assert.ok(shown.text.includes(codeA));
    assert.ok(!shown.text.includes(codeB));
    assert.match(shown.text, /http-equiv="refresh"/);
    assert.equal(shown.headers.get("x-frame-options"), "DENY");
    assert.equal(shown.headers.get("cache-control"), "no-store");
    assert.match(
      shown.headers.get("content-security-policy") ?? "",
      /default-src 'none'.*frame-ancestors 'none'/
    );

    // The bridge token went to friend-a's bridge only.
    const pairCalls = fixture.network.allRequests()
      .filter(request => request.url.endsWith("/pair"));

    assert.ok(pairCalls.length > 0);
    assert.ok(pairCalls.every(request =>
      request.instance === "friend-a" &&
      request.authorization === `Bearer ${a.token}`
    ));

    // After the scan the page says so and shows no code.
    a.linkState = "linked";

    const done = await page(fixture, path);

    assert.match(done.text, /WhatsApp 已連接/);
    assert.ok(!done.text.includes(codeA));
  });
});

test("Ended codes are asked for once in a while, never in a loop", async () => {
  await withFixture(async fixture => {
    const bridge = fixture.network.bridges["friend-a"];

    bridge.linkState = "ended";

    const client = await fixture.connectPath(
      `/c/${give(fixture, "friend-a")}/mcp`
    );
    const path = linkFrom(
      (await fixture.call(client, "connect_whatsapp")).text
    );

    for (let i = 0; i < 5; i++) {
      const waiting = await page(fixture, path);

      assert.equal(waiting.status, 200);
      assert.match(waiting.text, /正在準備 QR 碼/);
    }

    const requested = () => fixture.logs.filter(line =>
      line.includes("\"pairing_requested\"")
    );

    assert.equal(requested().length, 1);
    assert.match(requested()[0]!, /"instance":"friend-a"/);

    fixture.clock.now += REQUEST_INTERVAL_MS;
    await page(fixture, path);

    assert.equal(requested().length, 2);

    // The helper restarted the bridge: the page shows a code.
    bridge.linkState = "pairing";

    assert.ok(
      (await page(fixture, path)).text.includes(
        bridge.pairingImage().toString("base64")
      )
    );
  });
});

// An installation with no helper (WHATTHEBRIDGE_PAIRING_HELPER=off).
const NO_HELPER = { pairingHelper: false };

test("With no helper, a bridge without codes is not waited for: the tool and the page say what to do", async () => {
  await withFixture(async fixture => {
    const bridge = fixture.network.bridges["friend-a"];
    const client = await fixture.connectPath(
      `/c/${give(fixture, "friend-a")}/mcp`
    );

    const without: [string, () => void][] = [
      ["ended", () => { bridge.linkState = "ended"; }],
      ["unreachable", () => { bridge.mode = "down"; }]
    ];

    for (const [name, set] of without) {
      bridge.mode = "ok";
      bridge.linkState = "linked";
      set();

      const outcome = await fixture.call(client, "connect_whatsapp");

      assert.equal(outcome.isError, false, name);

      // It names the command, in both languages, gives the page, and
      // does not send the person to a page that only waits.
      assert.match(outcome.text, /offers no QR code now/, name);
      assert.match(outcome.text, /\.\/setup\.sh pair[^]*\.\/setup\.sh pair/, name);
      assert.match(outcome.text, /現在沒有 QR 碼/, name);
      assert.ok(!outcome.text.includes("The page updates by itself"), name);

      // A person who has just run the command is told to wait; one
      // who cannot run it is told whom to ask; and the assistant is
      // told not to try again and again.
      assert.match(outcome.text, /has just been run, wait/, name);
      assert.match(outcome.text, /如果剛剛已經執行，請稍候/, name);
      assert.match(outcome.text, /ask the person who runs it/, name);
      assert.match(outcome.text, /請負責運行的人/, name);
      assert.match(outcome.text, /The link is valid for 15 minutes/, name);
      assert.match(outcome.text, /Do not call this tool again and again/, name);

      const path = linkFrom(outcome.text);

      for (let i = 0; i < 3; i++) {
        const shown = await page(fixture, path);

        assert.equal(shown.status, 200, name);
        assert.match(shown.text, /No QR code now/, name);
        assert.match(shown.text, /現在沒有 QR 碼/, name);
        // The command stands in both languages.
        assert.equal(
          shown.text.split("<code>./setup.sh pair</code>").length - 1,
          2,
          name
        );
        assert.ok(!shown.text.includes("正在準備 QR 碼"), name);
        assert.ok(!shown.text.includes("data:image/png"), name);
        assert.match(shown.text, /has just been run, wait/, name);
        assert.match(shown.text, /如果剛剛已經執行，請稍候/, name);
        assert.match(shown.text, /ask the person who runs it/, name);
        assert.match(shown.text, /請聯絡負責運行的人/, name);

        // It reloads itself, and has the headers of every QR page.
        assert.match(shown.text, /http-equiv="refresh"/, name);
        assert.equal(shown.headers.get("x-frame-options"), "DENY");
        assert.equal(shown.headers.get("cache-control"), "no-store");
      }

      // Nobody reads such a request here, so none is written.
      fixture.clock.now += REQUEST_INTERVAL_MS;
      await page(fixture, path);
      await fixture.call(client, "connect_whatsapp");

      assert.ok(
        !fixture.logs.some(line => line.includes("pairing_requested")),
        name
      );

      // The person ran the command: the bridge offers a code, and the
      // same page shows it.
      bridge.mode = "ok";
      bridge.linkState = "pairing";

      assert.ok(
        (await page(fixture, path)).text.includes(
          bridge.pairingImage().toString("base64")
        ),
        name
      );
    }
  }, undefined, NO_HELPER);
});

test("With no helper, a bridge that offers a code or is linked answers as ever", async () => {
  await withFixture(async fixture => {
    const bridge = fixture.network.bridges["friend-a"];
    const client = await fixture.connectPath(
      `/c/${give(fixture, "friend-a")}/mcp`
    );

    bridge.linkState = "pairing";

    const offered = await fixture.call(client, "connect_whatsapp");

    assert.match(offered.text, /The page updates by itself/);
    assert.ok(!offered.text.includes("setup.sh"));

    const path = linkFrom(offered.text);
    const shown = await page(fixture, path);

    assert.ok(shown.text.includes(
      bridge.pairingImage().toString("base64")
    ));
    assert.ok(!shown.text.includes("setup.sh"));

    bridge.linkState = "linked";

    const linked = await fixture.call(client, "connect_whatsapp");

    assert.match(linked.text, /already connected/);
    assert.ok(!linked.text.includes("/qr/"));
    assert.ok(!linked.text.includes("setup.sh"));
    assert.match((await page(fixture, path)).text, /WhatsApp 已連接/);

    assert.ok(
      !fixture.logs.some(line => line.includes("pairing_requested"))
    );
  }, undefined, NO_HELPER);
});

test("With no helper, a code that cannot be fetched is waited for", async () => {
  await withFixture(async fixture => {
    const bridge = fixture.network.bridges["friend-a"];
    const client = await fixture.connectPath(
      `/c/${give(fixture, "friend-a")}/mcp`
    );

    bridge.linkState = "pairing";

    const path = linkFrom(
      (await fixture.call(client, "connect_whatsapp")).text
    );

    // The bridge says it offers a code, and refuses to give it.
    bridge.mode = "unauthorized";

    const shown = await page(fixture, path);

    assert.equal(shown.status, 200);
    assert.match(shown.text, /正在準備 QR 碼/);
    assert.ok(!shown.text.includes("setup.sh"));
    assert.ok(!shown.text.includes("data:image/png"));
  }, undefined, NO_HELPER);
});

test("With no helper, an expired link and the owner's key are as ever", async () => {
  await withFixture(async fixture => {
    const bridge = fixture.network.bridges["friend-a"];
    const client = await fixture.connectPath(
      `/c/${give(fixture, "friend-a")}/mcp`
    );

    bridge.linkState = "ended";

    const path = linkFrom(
      (await fixture.call(client, "connect_whatsapp")).text
    );

    fixture.clock.now += LINK_TTL_MS;

    const expired = await page(fixture, path);

    assert.equal(expired.status, 404);
    assert.match(expired.text, /This link has expired/);
    assert.ok(!expired.text.includes("setup.sh"));

    // The owner's bridge is never paired through a tool.
    fixture.network.bridges.personal.linkState = "ended";

    const owner = await fixture.connectPath(
      "/c/mcp", give(fixture, "personal")
    );
    const names = (await owner.listTools()).tools.map(t => t.name);

    assert.ok(!names.includes("connect_whatsapp"));

    const refused = await fixture.call(owner, "connect_whatsapp");

    assert.equal(refused.isError, true);
    assert.ok(!refused.text.includes("/qr/"));
    assert.ok(!refused.text.includes("setup.sh"));
  }, undefined, NO_HELPER);
});

test("With the helper (the default), no answer names the command of the single installation", async () => {
  await withFixture(async fixture => {
    const bridge = fixture.network.bridges["friend-a"];
    const client = await fixture.connectPath(
      `/c/${give(fixture, "friend-a")}/mcp`
    );

    for (const set of [
      () => { bridge.linkState = "ended"; },
      () => { bridge.mode = "down"; }
    ]) {
      bridge.mode = "ok";
      set();

      const outcome = await fixture.call(client, "connect_whatsapp");

      assert.ok(!outcome.text.includes("setup.sh"));
      assert.match(outcome.text, /The page updates by itself/);

      const shown = await page(fixture, linkFrom(outcome.text));

      assert.match(shown.text, /正在準備 QR 碼/);
      assert.ok(!shown.text.includes("setup.sh"));
    }

    assert.ok(
      fixture.logs.some(line => line.includes("pairing_requested"))
    );
  });
});

test("A QR link expires and an unknown one shows nothing", async () => {
  await withFixture(async fixture => {
    const bridge = fixture.network.bridges["friend-a"];

    bridge.linkState = "pairing";

    const client = await fixture.connectPath(
      `/c/${give(fixture, "friend-a")}/mcp`
    );
    const path = linkFrom(
      (await fixture.call(client, "connect_whatsapp")).text
    );

    for (const other of [
      `/qr/${newKey()}`, "/qr/short", `${path}x`, `${path}/`
    ]) {
      const reply = await page(fixture, other);

      assert.ok([404].includes(reply.status), other);
      assert.ok(!reply.text.includes("data:image/png"));
    }

    fixture.clock.now += LINK_TTL_MS;

    const expired = await page(fixture, path);

    assert.equal(expired.status, 404);
    assert.ok(!expired.text.includes("data:image/png"));
  });
});

test("Tools of a friend whose bridge is not linked still list connect", async () => {
  await withFixture(async fixture => {
    const bridge = fixture.network.bridges["friend-a"];

    bridge.linkState = "ended";
    bridge.mode = "down";

    const client = await fixture.connectPath(
      `/c/${give(fixture, "friend-a")}/mcp`
    );
    const names = (await client.listTools()).tools.map(t => t.name);

    assert.deepEqual(names, ["connect_whatsapp"]);
  });
});

// ---------------------------------------------------------- owner key

test("The owner key reaches the owner's instance only, by link and by header", async () => {
  await withFixture(async fixture => {
    give(fixture, "friend-a");

    const key = give(fixture, "personal");

    for (const client of [
      await fixture.connectPath(`/c/${key}/mcp`),
      await fixture.connectPath("/c/mcp", key)
    ]) {
      const outcome = await fixture.call(client, "list_messages");

      assert.equal(outcome.isError, false);
      assert.equal(outcome.payload?.owner, "personal");

      for (const other of ["friend-a", "friend-b", "friend-c",
        "friend-d"] as const) {
        assert.ok(
          !outcome.text.includes(fixture.network.bridges[other].marker)
        );
      }
    }

    for (const other of ["friend-a", "friend-b"] as const) {
      assert.equal(
        fixture.network.bridges[other].mcpRequests().length, 0
      );
    }
  });
});

test("Without the owner's connector file there is no owner key", async () => {
  await withFixture(async fixture => {
    // Friends have keys; the owner has none.
    const friend = give(fixture, "friend-a");
    const guess = newKey();
    const before = fixture.network.bridges.personal.mcpRequests().length;

    assert.equal((await post(fixture, `/c/${guess}/mcp`)).status, 404);
    assert.equal(
      (await fixture.post(guess, LIST, { path: "/c/mcp" })).status, 404
    );

    // A friend's key never becomes the owner's.
    const client = await fixture.connectPath("/c/mcp", friend);
    const outcome = await fixture.call(client, "list_messages");

    assert.equal(outcome.payload?.owner, "friend-a");
    assert.equal(
      fixture.network.bridges.personal.mcpRequests().length, before
    );
  });
});

test("The owner key gets the registry's tools and no connect tool", async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "personal");
    const client = await fixture.connectPath("/c/mcp", key);
    const names = (await client.listTools()).tools.map(t => t.name);

    assert.ok(!names.includes("connect_whatsapp"));
    assert.deepEqual(
      names.sort(),
      [
        "whats_new",
        ...CORE_READ_TOOLS,
        ...EXTENDED_READ_TOOLS,
        ...FULL_ACCESS_TOOLS
      ].sort()
    );

    const refused = await fixture.call(client, "connect_whatsapp");

    assert.equal(refused.isError, true);
    assert.ok(!refused.text.includes("/qr/"));
    assert.ok(
      !fixture.logs.some(line => line.includes("pairing_requested"))
    );

    // The registry's level applies, as for a friend.
    fixture.setAccounts(defaultAccounts().map(account =>
      account.instance === "personal"
        ? { ...account, permissionLevel: "core" as const }
        : account
    ));

    const limited = await fixture.connectPath(`/c/${key}/mcp`);

    assert.deepEqual(
      (await limited.listTools()).tools.map(t => t.name).sort(),
      ["whats_new", ...CORE_READ_TOOLS].sort()
    );

    const send = await fixture.call(limited, "send_message", {
      recipient: "x", message: "y"
    });

    assert.equal(send.isError, true);
    assert.equal(fixture.network.bridges.personal.sent.length, 0);
  });
});

test("Removing or replacing the owner's file closes the key; OAuth is not changed", async () => {
  await withFixture(async fixture => {
    const token = await sign(SUBJECTS.personal);
    const first = give(fixture, "personal");

    assert.equal((await post(fixture, `/c/${first}/mcp`)).status, 200);

    // Replaced: the first key stops, the second works.
    const second = give(fixture, "personal");

    assert.equal((await post(fixture, `/c/${first}/mcp`)).status, 404);
    assert.equal(
      (await fixture.post(first, LIST, { path: "/c/mcp" })).status, 404
    );
    assert.equal(
      (await fixture.post(second, LIST, { path: "/c/mcp" })).status, 200
    );
    assert.equal((await fixture.post(token, LIST)).status, 200);

    // Removed: no key works; the OAuth sign-in still does.
    fixture.connectors.delete("personal");

    assert.equal((await post(fixture, `/c/${second}/mcp`)).status, 404);
    assert.equal(
      (await fixture.post(second, LIST, { path: "/c/mcp" })).status, 404
    );
    assert.equal((await fixture.post(token, LIST)).status, 200);
  });
});

test("The registry decides for the owner key too", async () => {
  await withFixture(async fixture => {
    const now = Math.floor(Date.now() / 1000);
    const key = give(fixture, "personal", { issuedAt: now - 100 });

    assert.equal(
      (await fixture.post(key, LIST, { path: "/c/mcp" })).status, 200
    );

    // A cutoff after the issue time closes the key.
    fixture.setAccounts(defaultAccounts().map(account =>
      account.instance === "personal"
        ? { ...account, revokedBefore: now - 50 }
        : account
    ));

    for (const reply of [
      await post(fixture, `/c/${key}/mcp`),
      await fixture.post(key, LIST, { path: "/c/mcp" })
    ]) {
      assert.equal(reply.status, 403);
      assert.match(reply.text, /account_unavailable/);
    }

    // A disabled owner account closes it as well.
    fixture.setAccounts(defaultAccounts().map(account =>
      account.instance === "personal"
        ? { ...account, enabled: false }
        : account
    ));

    assert.equal(
      (await fixture.post(key, LIST, { path: "/c/mcp" })).status, 403
    );
  });
});

test("The header form takes a key only: no key, no way in", async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "personal");
    const token = await sign(SUBJECTS.personal);
    const before = fixture.network.allRequests().length;

    const refused: [string, Record<string, string>][] = [
      ["no header", {}],
      ["empty", { Authorization: "" }],
      ["scheme only", { Authorization: "Bearer" }],
      ["an OAuth token", { Authorization: `Bearer ${token}` }],
      ["another key", { Authorization: `Bearer ${newKey()}` }],
      ["too short", { Authorization: `Bearer ${key.slice(0, 42)}` }],
      ["too long", { Authorization: `Bearer ${key}x` }],
      ["two values", { Authorization: `Bearer ${key} ${key}` }],
      ["Basic", { Authorization: `Basic ${key}` }],
      ["another header", { "X-Key": key }],
      ["a cookie", { Cookie: `key=${key}` }],
      ["a link of another site", {
        Authorization: `https://join.example.com/c/${key}/mcp`
      }],
      ["a link with a query", {
        Authorization: `https://join.gateway.example/c/${key}/mcp?x=1`
      }]
    ];

    for (const [name, headers] of refused) {
      const reply = await fixture.post(null, LIST, {
        path: "/c/mcp", headers
      });

      assert.equal(reply.status, 404, name);
      assert.equal(reply.headers.get("www-authenticate"), null, name);
    }

    // The key in a query string or in the body is not read.
    assert.equal(
      (await post(fixture, `/c/mcp?key=${key}`)).status, 404
    );
    assert.equal(
      (await post(fixture, "/c/mcp", { ...LIST, key })).status, 404
    );

    assert.equal(fixture.network.allRequests().length, before);

    // The scheme name is not case-sensitive (RFC 9110).
    assert.equal(
      (await fixture.post(null, LIST, {
        path: "/c/mcp", headers: { Authorization: `bearer ${key}` }
      })).status,
      200
    );
  });
});

test("A key is not a way into the OAuth address", async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "personal");
    const before = fixture.network.allRequests().length;
    const reply = await fixture.post(key, LIST);

    assert.equal(reply.status, 401);
    assert.match(
      reply.headers.get("www-authenticate") ?? "", /resource_metadata=/
    );
    assert.equal(fixture.network.allRequests().length, before);
  });
});

test("The owner key appears in no response and no log line", async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "personal");

    await fixture.call(
      await fixture.connectPath("/c/mcp", key), "list_messages"
    );
    await fixture.call(
      await fixture.connectPath(`/c/${key}/mcp`), "list_messages"
    );
    await fixture.post(newKey(), LIST, { path: "/c/mcp" });

    const text = fixture.observableText();

    assert.ok(!text.includes(key));
    assert.ok(
      !text.includes(createHash("sha256").update(key).digest("hex"))
    );
    assert.ok(!text.includes(SUBJECTS.personal));

    const header = fixture.logs.filter(
      line => line.includes('"path":"/c/mcp"')
    );

    assert.ok(header.length > 0);
    assert.ok(header.some(
      line => line.includes('"instance":"personal"') &&
        line.includes('"status":200')
    ));
    assert.ok(fixture.logs.some(
      line => line.includes("/c/{key}/mcp") &&
        line.includes('"instance":"personal"')
    ));
    assert.ok(fixture.logs.some(
      line => line.includes("unknown_connector")
    ));
  });
});

test("Every connector file is read and compared, also after a match", () => {
  const files = new Map<InstanceName, string>();
  const key = newKey();

  files.set("personal", connectorFile(key, SUBJECTS.personal));
  files.set("friend-a", connectorFile(newKey(), SUBJECTS["friend-a"]));

  const read: InstanceName[] = [];

  const record = resolveConnectorKey(key, instance => {
    read.push(instance);
    return files.get(instance) ?? null;
  });

  assert.equal(record?.instance, "personal");
  assert.equal(record?.subject, SUBJECTS.personal);
  assert.deepEqual(read, [...INSTANCE_NAMES]);
});

test("A key is read in the ways people and AI clients write it", () => {
  const key = newKey();
  const link = `https://join.gateway.example/c/${key}/mcp`;

  for (const value of [
    key, `Bearer ${key}`, `BEARER ${key}`, `bearer  ${key}`,
    `  ${key}  `, ` Bearer ${key}\n`, `Bearer Bearer ${key}`,
    link, `${link}/`, `Bearer ${link}`, ` ${link} `,
    `HTTPS://JOIN.GATEWAY.EXAMPLE/c/${key}/mcp`, `/c/${key}/mcp`
  ]) {
    assert.equal(presentedConnectorKey(value), key, JSON.stringify(value));
  }

  for (const value of [
    undefined, "", " ", "Bearer", "Bearer ", `Basic ${key}`,
    `${key} ${key}`, `Bearer ${key},${key}`, `Bearer ${key}=`,
    `Bearer ${key.slice(1)}`, `Bearer ${key}a`, `x${key}`,
    `Token ${key}`, `Bearer Bearer Bearer Bearer ${key}`,
    `https://join.example.com/c/${key}/mcp`,
    `https://join.gateway.example.example.com/c/${key}/mcp`,
    `http://join.gateway.example/c/${key}/mcp`,
    `${link}?x=1`, `${link}#x`, `${link}/more`,
    `https://join.gateway.example/c/${key}`,
    `https://join.gateway.example/x/${key}/mcp`,
    `c/${key}/mcp`, `${key}/mcp`,
    "Bearer aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.b",
    `Bearer ${"a".repeat(600)}`, `${" ".repeat(600)}${key}`
  ]) {
    assert.equal(presentedConnectorKey(value), null, JSON.stringify(value));
  }
});

test("The key is taken from the three headers a client can use", () => {
  const key = newKey();
  const other = newKey();

  const from = (headers: Record<string, string>) =>
    connectorKeyFromHeaders(name =>
      Object.entries(headers).find(
        ([k]) => k.toLowerCase() === name.toLowerCase()
      )?.[1]
    );

  assert.equal(from({ Authorization: `Bearer ${key}` }), key);
  assert.equal(from({ authorization: key }), key);
  assert.equal(from({ "X-API-Key": key }), key);
  assert.equal(from({ "x-auth-token": `Bearer ${key}` }), key);

  // Authorization comes first; a value there that is no key (an
  // OAuth token) does not hide a key in another header.
  assert.equal(
    from({ Authorization: `Bearer ${key}`, "X-API-Key": other }), key
  );
  assert.equal(
    from({ Authorization: "Bearer a.b.c", "X-API-Key": key }), key
  );

  assert.equal(from({}), null);
  assert.equal(from({ "X-Key": key, Cookie: key, Key: key }), null);
});

test("The first header with the shape of a key decides, right or wrong", async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "friend-a");
    const other = give(fixture, "friend-b");
    const before = fixture.network.allRequests().length;

    // A wrong key in Authorization is not passed over for a right
    // one elsewhere: the request is refused.
    const reply = await fixture.post(null, LIST, {
      path: "/c/mcp",
      headers: { Authorization: `Bearer ${newKey()}`, "X-API-Key": key }
    });

    assert.equal(reply.status, 404);
    assert.equal(fixture.network.allRequests().length, before);

    // Two right keys: the account of the first, never both.
    const client = await fixture.connectPath("/c/mcp", key);
    const outcome = await fixture.call(client, "list_messages");

    assert.equal(outcome.payload?.owner, "friend-a");

    const second = await fixture.post(null, LIST, {
      path: "/c/mcp",
      headers: { Authorization: `Bearer ${other}`, "X-API-Key": key }
    });

    assert.equal(second.status, 200);
    assert.equal(
      fixture.network.bridges["friend-b"].mcpRequests().length > 0, true
    );
  });
});

test("A whole link in the path is the same key", async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "friend-a");
    const link = `https://join.gateway.example/c/${key}/mcp`;

    const reply = await post(
      fixture, `/c/${encodeURIComponent(link)}/mcp`
    );

    assert.equal(reply.status, 200);

    const wrong = await post(
      fixture,
      `/c/${encodeURIComponent(link.replace(key, newKey()))}/mcp`
    );

    assert.equal(wrong.status, 404);
    assert.ok(!fixture.logs.join("\n").includes(key));
  });
});

test("Every way of writing the key opens the same account, and no other", async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "friend-a");
    const link = `https://join.gateway.example/c/${key}/mcp`;

    const headers: Record<string, string>[] = [
      { Authorization: key },
      { Authorization: `Bearer ${key}` },
      { Authorization: `Bearer Bearer ${key}` },
      { Authorization: ` ${link} ` },
      { "X-API-Key": key },
      { "X-Auth-Token": `Bearer ${key}` }
    ];

    for (const header of headers) {
      const reply = await fixture.post(null, LIST, {
        path: "/c/mcp", headers: header
      });

      assert.equal(reply.status, 200, JSON.stringify(Object.keys(header)));
    }

    // In the path: "Bearer" and the key, as a client builds it from
    // a value that has the word in it.
    for (const path of [
      `/c/Bearer%20${key}/mcp`, `/c/%20${key}%20/mcp`
    ]) {
      assert.equal((await post(fixture, path)).status, 200, "path form");
    }

    const client = await fixture.connectPath("/c/mcp", `Bearer ${key}`);
    const outcome = await fixture.call(client, "list_messages");

    assert.equal(outcome.payload?.owner, "friend-a");

    // Every request went to friend-a's bridge.
    for (const other of ["personal", "friend-b", "friend-c",
      "friend-d"] as const) {
      assert.equal(
        fixture.network.bridges[other].mcpRequests().length, 0
      );
    }

    const text = fixture.observableText();

    assert.ok(!text.includes(key));
  });
});

test("A foreign Origin does not close a key address; the OAuth address still refuses it", async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "friend-a");
    const token = await sign(SUBJECTS.personal);
    const origin = { Origin: "https://agent.meta.ai" };

    // With the key: served.
    assert.equal(
      (await fixture.post(null, LIST, {
        path: `/c/${key}/mcp`, headers: origin
      })).status,
      200
    );
    assert.equal(
      (await fixture.post(key, LIST, {
        path: "/c/mcp", headers: origin
      })).status,
      200
    );

    // Without a right key: 404 as before, never 403, no bridge.
    const before = fixture.network.allRequests().length;

    for (const reply of [
      await fixture.post(null, LIST, { path: "/c/mcp", headers: origin }),
      await fixture.post(newKey(), LIST, {
        path: "/c/mcp", headers: origin
      }),
      await fixture.post(null, LIST, {
        path: `/c/${newKey()}/mcp`, headers: origin
      })
    ]) {
      assert.equal(reply.status, 404);
      assert.match(reply.text, /not_found/);
    }

    assert.equal(fixture.network.allRequests().length, before);

    // The OAuth address and the pages are not changed.
    const oauth = await fixture.post(token, LIST, { headers: origin });

    assert.equal(oauth.status, 403);
    assert.match(oauth.text, /invalid_origin/);
    assert.equal(
      (await fixture.request("/healthz", { headers: origin })).status,
      403
    );
    assert.equal(
      (await fixture.request(`/qr/${newKey()}`, { headers: origin }))
        .status,
      403
    );

    // The log names the host, once for each such request, and
    // nothing else of the header.
    const seen = fixture.logs.filter(
      line => line.includes('"event":"foreign_origin"')
    );

    assert.equal(seen.length, 5);
    assert.ok(seen.every(
      line => line.includes('"originHost":"agent.meta.ai"')
    ));
    assert.ok(fixture.logs.some(
      line => line.includes('"reason":"invalid_origin"') &&
        line.includes('"originHost":"agent.meta.ai"')
    ));
    assert.ok(!fixture.observableText().includes(key));
  });
});

test("Only a plain host of an Origin header reaches the log", async () => {
  assert.equal(originHostForLog("https://agent.meta.ai"), "agent.meta.ai");
  assert.equal(originHostForLog("HTTPS://Claude.AI"), "claude.ai");
  assert.equal(originHostForLog("http://localhost:3000"), "localhost:3000");
  assert.equal(originHostForLog("https://a.b:65535"), "a.b:65535");
  assert.equal(originHostForLog("null"), "null");

  for (const value of [
    "", "agent.meta.ai", "https://", "https://a b", "ftp://x.example",
    "https://x.example/path", "https://x.example?q=1",
    "https://user:pw@x.example", 'https://x.example","event":"forged',
    "https://x.example\n{}", `https://${"a".repeat(200)}.example`,
    "https://x.example:999999", "javascript:alert(1)",
    "https://a.b:99999", "https://a.b:65536", "https://..--",
    "https://-a.example", "https://a-.example", "https://a..b",
    "https://.a.example", "https://a.example.", "https://a_b.example",
    `https://${"a".repeat(64)}.example`, "https://a.b:"
  ]) {
    assert.equal(originHostForLog(value), "invalid", JSON.stringify(value));
  }

  await withFixture(async fixture => {
    const key = give(fixture, "friend-a");
    const secret = `https://x.example/${key}`;

    await fixture.post(key, LIST, {
      path: "/c/mcp", headers: { Origin: secret }
    });

    const line = fixture.logs.find(
      entry => entry.includes('"event":"foreign_origin"')
    );

    assert.ok(line);
    assert.ok(line.includes('"originHost":"invalid"'));
    assert.ok(!fixture.observableText().includes(key));
  });
});

test("HEAD requests to a connector link do not use up the account's slots", async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "friend-a");

    for (let i = 0; i < 8; i++) {
      const head = await fixture.request(`/c/${key}/mcp`, {
        method: "HEAD"
      });

      // The answer of the MCP handler to a method it does not
      // serve, without its body.
      assert.equal(head.status, 405, `HEAD ${i + 1}`);
      assert.equal(head.headers.get("Content-Type"), "application/json");
      assert.equal(head.body, null);
    }

    assert.equal((await post(fixture, `/c/${key}/mcp`)).status, 200);
  });
});

test("GET and DELETE on a connector link keep their answer and its body", async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "friend-a");

    for (const method of ["GET", "DELETE"]) {
      const response = await fixture.request(`/c/${key}/mcp`, { method });

      assert.equal(response.status, 405, method);

      const body = await response.json() as { error?: unknown };

      assert.ok(body.error, method);
    }
  });
});
