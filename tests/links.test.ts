// Named connector links: one for each assistant, beside the first link
// of an account. Each has its own key, level of access and name.
//
// All keys, subjects and data are synthetic.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  LinksFileError,
  MAX_LINKS,
  MAX_LINKS_BYTES,
  parseLinksFile
} from "../src/links.js";

import {
  createFaultLog,
  parseConnectorFile,
  resolveConnectorKey,
  resolveLink
} from "../src/connectors.js";
import { createApp } from "../src/app.js";
import { INSTANCE_NAMES, type InstanceName } from "../src/instances.js";
import { FileAccountRegistry } from "../src/registry.js";

import {
  CORE_READ_TOOLS,
  EXTENDED_READ_TOOLS,
  FULL_ACCESS_TOOLS,
  type PermissionLevel
} from "../src/permissions.js";

import {
  SUBJECTS,
  defaultAccounts,
  sign,
  withFixture,
  type MultiAccountFixture
} from "./support/multi-account.js";

const SUBJECT = SUBJECTS["friend-a"];

function sha(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function line(
  name: string,
  level = "core",
  hash = sha(name),
  issuedAt = 1797638400,
  subject = SUBJECT
): string {
  return `${name} ${level} ${hash} ${issuedAt} ${subject}`;
}

function file(...lines: string[]): string {
  return lines.map(entry => `${entry}\n`).join("");
}

// The parser refuses the whole file, for the given reason.
function refused(content: string, reason: string, at?: number): void {
  assert.throws(
    () => parseLinksFile(content),
    (error: unknown) => {
      assert.ok(error instanceof LinksFileError, String(error));
      assert.equal(error.reason, reason, JSON.stringify(content));

      if (at !== undefined) assert.equal(error.line, at);

      // Nothing of the file is in the error.
      assert.ok(!/[a-f0-9]{64}/.test(`${error.message} ${error.stack}`));

      return true;
    },
    JSON.stringify(content)
  );
}

// ------------------------------------------------------------- parser

test("A links file gives each link with its name, level and account", () => {
  const content = file(
    "# comment",
    "",
    line("claude", "full"),
    "   ",
    "#another comment",
    line("muse", "extended", sha("m"), 5),
    line("a".repeat(24), "core")
  );

  assert.deepEqual(parseLinksFile(content), [
    {
      name: "claude",
      level: "full",
      keySha256: sha("claude"),
      subject: SUBJECT,
      issuedAt: 1797638400
    },
    {
      name: "muse",
      level: "extended",
      keySha256: sha("m"),
      subject: SUBJECT,
      issuedAt: 5
    },
    {
      name: "a".repeat(24),
      level: "core",
      keySha256: sha("a".repeat(24)),
      subject: SUBJECT,
      issuedAt: 1797638400
    }
  ]);

  // Lines that end as another system writes them.
  assert.equal(
    parseLinksFile(`${line("claude")}\r\n${line("muse")}\r\n`).length, 2
  );

  for (const empty of ["", "\n", "# nothing\n"]) {
    assert.deepEqual(parseLinksFile(empty), []);
  }
});

test("One bad line refuses the whole file", () => {
  const good = line("muse");
  const bad: [string, string][] = [
    ["bad_line", "claude core"],
    ["bad_line", `${line("claude")} more`],
    ["bad_line", `${line("claude")} `],
    ["bad_line", ` ${line("claude")}`],
    ["bad_line", line("claude").replace(" ", "  ")],
    ["bad_line", line("claude").replaceAll(" ", "\t")],
    ["bad_line", ` # not a comment`],
    ["bad_name", line("Claude")],
    ["bad_name", line("cl_aude")],
    ["bad_name", line("-claude")],
    ["bad_name", line("cl.aude")],
    ["bad_name", line("a".repeat(25))],
    ["bad_level", line("claude", "admin")],
    ["bad_level", line("claude", "Full")],
    ["bad_hash", line("claude", "core", "abc")],
    ["bad_hash", line("claude", "core", sha("x").toUpperCase())],
    ["bad_hash", line("claude", "core", `${sha("x")}0`)],
    ["bad_issued_at", line("claude", "core", sha("x"), -1)],
    ["bad_issued_at", line("claude", "core", sha("x"), 1.5)],
    ["bad_issued_at", line("claude", "core", sha("x"), 1e15)],
    ["bad_subject", line("claude", "core", sha("x"), 5, "not-a-uuid")]
  ];

  for (const [reason, wrong] of bad) {
    refused(file(good, wrong), reason, 2);
  }
});

test("A name or a key that stands twice refuses the file", () => {
  refused(
    file(line("claude"), line("claude", "full", sha("other"))),
    "duplicate_name",
    2
  );
  refused(
    file(line("claude"), line("muse", "full", sha("claude"))),
    "duplicate_hash",
    2
  );
});

test("The names that mean something else are not link names", () => {
  for (const name of ["default", "core", "extended", "full", "all"]) {
    refused(file(line(name)), "reserved_name", 1);
  }
});

test("At most 8 links and 8 KiB", () => {
  assert.equal(MAX_LINKS, 8);
  assert.equal(MAX_LINKS_BYTES, 8192);

  const links = (count: number) =>
    Array.from({ length: count }, (_, i) => line(`agent-${i}`));

  assert.equal(parseLinksFile(file(...links(8))).length, 8);
  refused(file(...links(9)), "too_many_links", 9);

  const filled = (bytes: number) => {
    const start = file(line("claude"));

    return `${start}#${"x".repeat(bytes - start.length - 2)}\n`;
  };

  assert.equal(Buffer.byteLength(filled(8192)), 8192);
  assert.equal(parseLinksFile(filled(8192)).length, 1);
  refused(filled(8193), "too_large");

  // Bytes are counted, not letters.
  refused(`#${"é".repeat(4096)}\n`, "too_large");
});

// ------------------------------------------------------------- lookup

function newKey(): string {
  return randomBytes(32).toString("base64url");
}

function connectorText(key: string, subject = SUBJECT): string {
  return [
    `CONNECTOR_KEY_SHA256=${sha(key)}`,
    `SUBJECT=${subject}`,
    "ISSUED_AT=1797638400",
    ""
  ].join("\n");
}

// Files by instance, and a note of every read.
function files() {
  const connectors = new Map<InstanceName, string>();
  const links = new Map<InstanceName, string>();
  const read: string[] = [];

  return {
    connectors,
    links,
    read,
    find: (key: string) => resolveLink(
      key,
      instance => {
        read.push(`${instance}.connector`);
        return connectors.get(instance) ?? null;
      },
      instance => {
        read.push(`${instance}.links`);
        return links.get(instance) ?? null;
      }
    )
  };
}

const EVERY_FILE = INSTANCE_NAMES.flatMap(
  instance => [`${instance}.connector`, `${instance}.links`]
);

function captured<T>(body: () => T): { value: T; lines: string[] } {
  const lines: string[] = [];
  const original = console.warn;

  console.warn = (line: unknown) => { lines.push(String(line)); };

  try {
    return { value: body(), lines };
  } finally {
    console.warn = original;
  }
}

test("A named key gives its account, name and level; the first link is as before", () => {
  const home = files();
  const first = newKey();
  const named = newKey();

  home.connectors.set("friend-a", connectorText(first));
  home.links.set("friend-a", file(line("claude", "full", sha(named), 7)));

  assert.deepEqual(home.find(named), {
    instance: "friend-a",
    keySha256: sha(named),
    subject: SUBJECT,
    issuedAt: 7,
    link: "claude",
    level: "full"
  });

  // The first link: the record as before, with no level of its own.
  const record = parseConnectorFile("friend-a", connectorText(first));

  assert.deepEqual(home.find(first), {
    ...record, link: "default", level: null
  });
  assert.deepEqual(
    resolveConnectorKey(first, () => connectorText(first)),
    { ...record, instance: "personal" }
  );
  assert.equal(home.find(newKey()), null);
  assert.equal(home.find("short"), null);
});

test("Every file is read and compared, also after a match", () => {
  const home = files();
  const first = newKey();
  const named = newKey();

  home.connectors.set("personal", connectorText(first, SUBJECTS.personal));
  home.links.set("personal", file(line("claude", "core", sha(named))));

  for (const key of [first, named, newKey()]) {
    home.read.length = 0;
    home.find(key);

    assert.deepEqual(home.read, EVERY_FILE);
  }
});

test("A first link is never displaced by a named one with the same key", () => {
  const home = files();
  const key = newKey();

  // Only a file written by hand can hold this.
  home.links.set("personal", file(line("claude", "core", sha(key))));
  home.connectors.set("friend-a", connectorText(key));

  assert.equal(home.find(key)?.instance, "friend-a");
  assert.equal(home.find(key)?.link, "default");
});

test("A links file that is refused closes the named links only, and is logged", () => {
  const home = files();
  const first = newKey();
  const named = newKey();
  const other = newKey();

  home.connectors.set("friend-a", connectorText(first));
  home.links.set(
    "friend-b",
    file(line("muse", "core", sha(other), 7, SUBJECTS["friend-b"]))
  );

  for (const [wrong, reason] of [
    ["claude core", "bad_line"],
    [line("claude", "root", sha(named)), "bad_level"]
  ] as const) {
    home.links.set(
      "friend-a", file(line("claude", "core", sha(named)), wrong)
    );

    const { value, lines } = captured(() => home.find(named));

    assert.equal(value, null);
    assert.deepEqual(lines.map(entry => JSON.parse(entry)), [{
      event: "links_file_refused",
      requestId: null,
      instance: "friend-a",
      reason,
      line: 2
    }]);

    // The first link of the instance and the links of others work.
    assert.equal(captured(() => home.find(first)).value?.link, "default");
    assert.equal(captured(() => home.find(other)).value?.link, "muse");
  }
});

test("A links file that cannot be read closes the named links only, and says why", () => {
  const home = files();
  const first = newKey();

  home.connectors.set("friend-a", connectorText(first));

  const { value, lines } = captured(() => resolveLink(
    first,
    instance => home.connectors.get(instance) ?? null,
    instance => {
      if (instance !== "friend-a") return null;

      throw Object.assign(
        new Error("EACCES: permission denied, open '/a/secret/path'"),
        { code: "EACCES" }
      );
    }
  ));

  assert.equal(value?.link, "default");
  assert.deepEqual(lines.map(entry => JSON.parse(entry)), [{
    event: "links_file_refused",
    requestId: null,
    instance: "friend-a",
    reason: "read_failed",
    error: "Error",
    cause: "EACCES"
  }]);
});

// ------------------------------------------------ through the Gateway

const LIST = { jsonrpc: "2.0", id: 1, method: "tools/list" };

const SEND = { recipient: "99900000001", message: "y" };

const TOOLS_OF: Record<PermissionLevel, readonly string[]> = {
  core: CORE_READ_TOOLS,
  extended: [...CORE_READ_TOOLS, ...EXTENDED_READ_TOOLS],
  full: [
    ...CORE_READ_TOOLS, ...EXTENDED_READ_TOOLS, ...FULL_ACCESS_TOOLS
  ]
};

// The first link of an instance, and named links beside it.
function give(
  fixture: MultiAccountFixture,
  instance: InstanceName,
  named: Record<string, PermissionLevel> = {},
  subject: string = SUBJECTS[instance]
): { first: string; keys: Record<string, string> } {
  const issuedAt = Math.floor(Date.now() / 1000);
  const first = newKey();
  const keys: Record<string, string> = {};
  const lines: string[] = [];

  for (const [name, level] of Object.entries(named)) {
    keys[name] = newKey();
    lines.push(line(name, level, sha(keys[name]!), issuedAt, subject));
  }

  fixture.connectors.set(instance, [
    `CONNECTOR_KEY_SHA256=${sha(first)}`,
    `SUBJECT=${subject}`,
    `ISSUED_AT=${issuedAt}`,
    ""
  ].join("\n"));
  fixture.links.set(instance, file(...lines));

  return { first, keys };
}

function accountsWith(level: PermissionLevel) {
  return defaultAccounts().map(account =>
    account.instance === "friend-a"
      ? { ...account, permissionLevel: level }
      : account
  );
}

function httpLines(fixture: MultiAccountFixture) {
  return fixture.logs
    .map(entry => JSON.parse(entry))
    .filter(entry => entry.event === "http_request");
}

test("The level of a request is the lower of the account and the link", async () => {
  const rank: PermissionLevel[] = ["core", "extended", "full"];

  for (const account of rank) {
    for (const link of rank) {
      const wanted = rank[Math.min(rank.indexOf(account), rank.indexOf(link))]!;
      const what = `account ${account}, link ${link}`;

      await withFixture(async fixture => {
        const { keys } = give(fixture, "friend-a", { claude: link });
        const client = await fixture.connectPath(`/c/${keys.claude}/mcp`);
        const names = (await client.listTools()).tools.map(t => t.name);

        assert.deepEqual(
          names.sort(),
          ["connect_whatsapp", "whats_new", ...TOOLS_OF[wanted]].sort(),
          what
        );

        const send = await fixture.call(client, "send_message", SEND);

        assert.equal(send.isError, wanted !== "full", what);
        assert.equal(
          fixture.network.bridges["friend-a"].sent.length,
          wanted === "full" ? 1 : 0,
          what
        );

        assert.ok(
          httpLines(fixture).every(entry => entry.permission === wanted),
          what
        );
      }, accountsWith(account));
    }
  }
});

test("The log names a named link, and nothing else changes for the first link", async () => {
  await withFixture(async fixture => {
    const { first, keys } = give(fixture, "friend-a", { claude: "core" });

    await fixture.post(null, LIST, { path: `/c/${first}/mcp` });

    const before = httpLines(fixture);

    assert.equal(before.length, 1);
    assert.deepEqual(Object.keys(before[0]).sort(), [
      "durationMs", "event", "instance", "method", "path", "permission",
      "protocolVersion", "requestId", "status", "timestamp"
    ]);
    assert.ok(!fixture.logs.some(entry => entry.includes('"link"')));

    fixture.logs.length = 0;

    const client = await fixture.connectPath(`/c/${keys.claude}/mcp`);

    await fixture.call(client, "send_message", SEND);
    await fixture.call(client, "list_messages");

    const lines = fixture.logs.map(entry => JSON.parse(entry));

    assert.ok(lines.length > 0);
    assert.ok(lines.every(entry => entry.link === "claude"),
      fixture.logs.join("\n"));
  });
});

test("A disabled account and a cut-off close every link", async () => {
  for (const change of [
    { enabled: false },
    { revokedBefore: Math.floor(Date.now() / 1000) + 10 }
  ]) {
    await withFixture(async fixture => {
      const { first, keys } = give(
        fixture, "friend-a", { claude: "core", muse: "full" }
      );
      const all = [first, keys.claude!, keys.muse!];

      for (const key of all) {
        assert.equal(
          (await fixture.post(key, LIST, { path: "/c/mcp" })).status, 200
        );
      }

      fixture.setAccounts(defaultAccounts().map(account =>
        account.instance === "friend-a"
          ? { ...account, ...change }
          : account
      ));

      for (const key of all) {
        const reply = await fixture.post(key, LIST, { path: "/c/mcp" });

        assert.equal(reply.status, 403);
        assert.match(reply.text, /account_unavailable/);
        assert.equal(
          (await fixture.request(`/c/${key}/setup`)).status, 404
        );
      }
    });
  }
});

test("A link of one instance cannot open another account", async () => {
  await withFixture(async fixture => {
    const { keys } = give(
      fixture, "friend-a", { claude: "full" }, SUBJECTS.personal
    );
    const reply = await fixture.post(keys.claude!, LIST, { path: "/c/mcp" });

    assert.equal(reply.status, 403);
    assert.equal(fixture.network.allRequests().length, 0);
  });
});

test("A removed link is closed at the next request; the others work", async () => {
  await withFixture(async fixture => {
    const { first, keys } = give(
      fixture, "friend-a", { claude: "core", muse: "core" }
    );
    const status = async (key: string) =>
      (await fixture.post(null, LIST, { path: `/c/${key}/mcp` })).status;

    assert.equal(await status(keys.claude!), 200);

    fixture.links.set("friend-a", fixture.links.get("friend-a")!
      .split("\n")
      .filter(entry => !entry.startsWith("claude "))
      .join("\n"));

    const removed = await fixture.post(
      null, LIST, { path: `/c/${keys.claude}/mcp` }
    );
    const unknown = await fixture.post(
      null, LIST, { path: `/c/${newKey()}/mcp` }
    );

    assert.equal(removed.status, 404);
    assert.equal(removed.text, unknown.text);
    assert.equal(removed.headers.get("www-authenticate"), null);
    assert.equal(await status(keys.muse!), 200);
    assert.equal(await status(first), 200);
  });
});

test("A named key works in a header and on its set-up page, and is nowhere to be read", async () => {
  await withFixture(async fixture => {
    const { first, keys } = give(fixture, "friend-a", { claude: "core" });
    const key = keys.claude!;
    const client = await fixture.connectPath("/c/mcp", key);

    assert.equal((await fixture.call(client, "list_messages")).isError, false);

    const page = await fixture.request(`/c/${key}/setup`);

    assert.equal(page.status, 200);

    await fixture.post(newKey(), LIST, { path: "/c/mcp" });
    fixture.links.set("friend-a", `${fixture.links.get("friend-a")}bad\n`);
    await fixture.post(key, LIST, { path: "/c/mcp" });

    const logs = fixture.logs.join("\n");

    assert.ok(logs.includes('"event":"links_file_refused"'));

    for (const secret of [key, first]) {
      assert.ok(!logs.includes(secret));
    }

    for (const hidden of [sha(key), sha(first), SUBJECTS["friend-a"]]) {
      assert.ok(!fixture.observableText().includes(hidden));
    }

    // The transcript holds the page, which shows its own key.
    assert.ok(!fixture.observableText().includes(first));
  });
});

test("An OAuth sign-in is as before with links beside it", async () => {
  await withFixture(async fixture => {
    give(fixture, "friend-a", { claude: "core" });

    const client = await fixture.connect(await sign(SUBJECTS["friend-a"]));
    const names = (await client.listTools()).tools.map(t => t.name);

    assert.ok(names.includes("send_message"));
    assert.ok(!fixture.logs.some(entry => entry.includes('"link"')));
  });
});

// ------------------------------------------- a connector file at fault

test("A connector file that is refused is logged, without any of its content", () => {
  const home = files();
  const key = newKey();
  const other = newKey();

  home.connectors.set("friend-b", connectorText(other, SUBJECTS["friend-b"]));

  for (const wrong of [
    `${connectorText(key)}EXTRA=1\n`,
    connectorText(key).replace("SUBJECT=", "SUBJECT "),
    ""
  ]) {
    home.connectors.set("friend-a", wrong);

    const { value, lines } = captured(() => home.find(key));

    assert.equal(value, null);
    assert.deepEqual(lines.map(entry => JSON.parse(entry)), [{
      event: "connector_file_refused",
      requestId: null,
      instance: "friend-a",
      reason: "invalid_content"
    }]);
    assert.equal(captured(() => home.find(other)).value?.instance, "friend-b");
  }
});

test("A connector file that cannot be read is logged with its cause", () => {
  const { value, lines } = captured(() => resolveLink(
    newKey(),
    instance => {
      if (instance !== "friend-a") return null;

      throw Object.assign(
        new Error("EACCES: permission denied, open '/a/secret/path'"),
        { code: "EACCES" }
      );
    },
    () => null
  ));

  assert.equal(value, null);
  assert.deepEqual(lines.map(entry => JSON.parse(entry)), [{
    event: "connector_file_refused",
    requestId: null,
    instance: "friend-a",
    reason: "read_failed",
    error: "Error",
    cause: "EACCES"
  }]);
});

test("A request by key logs a bad connector file, once for the fault; the health check does not", async () => {
  await withFixture(async fixture => {
    const { first, keys } = give(fixture, "friend-a", { claude: "core" });
    const faults = () => fixture.logs.filter(
      entry => entry.includes('"event":"connector_file_refused"')
    );

    fixture.connectors.set(
      "friend-a", `${fixture.connectors.get("friend-a")}EXTRA=1\n`
    );

    for (const [key, status] of [
      [first, 404], [keys.claude!, 200], [newKey(), 404]
    ] as const) {
      assert.equal(
        (await fixture.post(key, LIST, { path: "/c/mcp" })).status, status
      );
      assert.equal(faults().length, 1);
      assert.ok(!fixture.logs.join("\n").includes(key));
      assert.ok(!fixture.logs.join("\n").includes(sha(first)));
    }

    fixture.logs.length = 0;

    for (let i = 0; i < 3; i++) {
      await fixture.request("/healthz");
      await fixture.request("/readyz");
    }

    assert.deepEqual(faults(), []);
  });
});

// With OAuth off the health check reads the connector files itself. It
// is asked every few seconds: it says "missing" and logs no line.
test("With OAuth off the health check reports a bad connector file and logs nothing", async t => {
  const directory = mkdtempSync(join(tmpdir(), "links-health-"));
  const path = join(directory, "accounts.json");

  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(path, JSON.stringify(
    [{ subject: SUBJECT, instance: "friend-a", enabled: true }]
  ));

  const gateway = createApp({
    registry: new FileAccountRegistry(path),
    oauthEnabled: false,
    connectorFile: instance => instance === "friend-a" ? "bad" : null,
    internalToken: () => "a".repeat(64),
    healthFetcher: async () => new Response("ok\n")
  });
  const lines: string[] = [];
  const original = {
    log: console.log, warn: console.warn, error: console.error
  };
  const capture = (line: unknown) => { lines.push(String(line)); };

  console.log = console.warn = console.error = capture;

  try {
    const body = await (await gateway.app.request("/healthz")).json();

    assert.equal(body.instances[0].connector, "missing");
    assert.ok(!lines.some(line => line.includes("connector_file_refused")));
  } finally {
    Object.assign(console, original);
    await gateway.close();
  }
});

// ------------------------------------------------------------ pairing

function qrPath(text: string): string {
  const match = text.match(/\/qr\/[A-Za-z0-9_-]{43}/);

  assert.ok(match, "the tool gives a QR page");

  return match[0];
}

async function qr(fixture: MultiAccountFixture, path: string) {
  const response = await fixture.request(path);

  return { status: response.status, text: await response.text() };
}

test("A QR page stops answering when the key that made it no longer opens the account", async () => {
  const closings: [string, (
    fixture: MultiAccountFixture
  ) => void][] = [
    // As ./setup.sh new-key and link revoke default: another hash.
    ["a new key", fixture => { give(fixture, "friend-a"); }],
    ["no file", fixture => { fixture.connectors.delete("friend-a"); }],
    ["a bad file", fixture => { fixture.connectors.set("friend-a", "x"); }],
    ["disabled", fixture => {
      fixture.setAccounts(defaultAccounts().map(account =>
        account.instance === "friend-a"
          ? { ...account, enabled: false }
          : account
      ));
    }],
    ["cut off", fixture => {
      fixture.setAccounts(defaultAccounts().map(account =>
        account.instance === "friend-a"
          ? {
              ...account,
              revokedBefore: Math.floor(Date.now() / 1000) + 10
            }
          : account
      ));
    }]
  ];

  for (const [what, close] of closings) {
    await withFixture(async fixture => {
      const bridge = fixture.network.bridges["friend-a"];

      bridge.linkState = "pairing";

      const { first } = give(fixture, "friend-a", { claude: "core" });
      const client = await fixture.connectPath(`/c/${first}/mcp`);
      const path = qrPath(
        (await fixture.call(client, "connect_whatsapp")).text
      );
      const code = bridge.pairingImage().toString("base64");

      assert.ok((await qr(fixture, path)).text.includes(code), what);

      // Changes to the named links do not concern this page.
      fixture.links.delete("friend-a");
      assert.ok((await qr(fixture, path)).text.includes(code), what);

      const before = fixture.network.allRequests().length;

      close(fixture);

      const after = await qr(fixture, path);

      assert.equal(after.status, 404, what);
      assert.ok(!after.text.includes(code), what);
      assert.match(after.text, /This link has expired/, what);
      assert.equal(fixture.network.allRequests().length, before, what);
    });
  }
});

test("A QR page with the registry unreadable answers 503 and shows no code", async () => {
  await withFixture(async fixture => {
    const bridge = fixture.network.bridges["friend-a"];

    bridge.linkState = "pairing";

    const { first } = give(fixture, "friend-a");
    const client = await fixture.connectPath(`/c/${first}/mcp`);
    const path = qrPath(
      (await fixture.call(client, "connect_whatsapp")).text
    );

    fixture.breakRegistry();

    const reply = await qr(fixture, path);

    assert.equal(reply.status, 503);
    assert.ok(!reply.text.includes("data:image/png"));
  });
});

test("A named link of any level says that the owner does the linking, and starts none", async () => {
  for (const level of ["core", "extended", "full"] as const) {
    await withFixture(async fixture => {
      const bridge = fixture.network.bridges["friend-a"];
      const { keys } = give(fixture, "friend-a", { claude: level });
      const client = await fixture.connectPath(`/c/${keys.claude}/mcp`);
      const tool = (await client.listTools()).tools
        .find(entry => entry.name === "connect_whatsapp")!;

      assert.match(tool.description!, /cannot start linking/, level);
      assert.doesNotMatch(tool.description!, /QR code\./, level);

      for (const [name, set] of [
        ["pairing", () => { bridge.linkState = "pairing"; }],
        ["ended", () => { bridge.linkState = "ended"; }],
        ["down", () => { bridge.mode = "down"; }]
      ] as const) {
        bridge.mode = "ok";
        set();

        const outcome = await fixture.call(client, "connect_whatsapp");
        const what = `${level}, ${name}`;

        assert.equal(outcome.isError, false, what);
        assert.match(outcome.text, /WhatsApp is not connected/, what);
        assert.match(outcome.text, /cannot start linking/, what);
        assert.match(outcome.text, /\.\/setup\.sh pair/, what);
        assert.match(outcome.text, /first link/, what);
        assert.match(outcome.text, /WhatsApp 未連接/, what);
        assert.match(outcome.text, /這條連結不能開始連結帳戶/, what);
        assert.match(outcome.text, /第一條連結/, what);
        assert.ok(!outcome.text.includes("/qr/"), what);
        assert.equal(
          /cannot be reached/.test(outcome.text), name === "down", what
        );
      }

      assert.ok(
        !fixture.logs.some(line => line.includes("pairing_requested")),
        level
      );
      assert.ok(fixture.network.allRequests()
        .every(request => !request.url.endsWith("/pair")), level);

      bridge.mode = "ok";
      bridge.linkState = "linked";

      assert.equal(
        (await fixture.call(client, "connect_whatsapp")).text,
        "WhatsApp is already connected. No QR code is needed. " +
        "(WhatsApp 已經連接，不用再掃描。)",
        level
      );
    });
  }
});

test("The set-up page of a named link does not promise a QR page", async () => {
  await withFixture(async fixture => {
    fixture.network.bridges["friend-a"].linkState = "pairing";

    const { first, keys } = give(fixture, "friend-a", { claude: "full" });
    const named =
      (await qr(fixture, `/c/${keys.claude}/setup`)).text;

    assert.ok(named.includes("This link cannot start linking"));
    assert.ok(named.includes("這條連結不能開始連結帳戶"));
    assert.ok(named.includes("./setup.sh pair"));
    assert.ok(!named.includes("connect my WhatsApp"));
    assert.ok(!named.includes("連接我的 WhatsApp"));

    const plain = (await qr(fixture, `/c/${first}/setup`)).text;

    assert.ok(plain.includes("connect my WhatsApp"));
    assert.ok(!plain.includes("cannot start linking"));

    fixture.network.bridges["friend-a"].linkState = "linked";

    assert.ok((await qr(fixture, `/c/${keys.claude}/setup`)).text
      .includes("Your WhatsApp is linked already"));
  });
});

// ------------------------------------------- one line for each change

test("A fault of a file is logged once, again when it changes, and again after a repair", async () => {
  await withFixture(async fixture => {
    give(fixture, "friend-a", { claude: "core" });
    give(fixture, "friend-b");

    const goodConnector = fixture.connectors.get("friend-b")!;
    const goodLinks = fixture.links.get("friend-a")!;
    const logged = (event: string) => fixture.logs
      .filter(line => line.includes(`"event":"${event}"`))
      .map(line => JSON.parse(line));
    const ask = async (times: number) => {
      for (let i = 0; i < times; i++) {
        assert.equal(
          (await fixture.post(newKey(), LIST, { path: "/c/mcp" })).status,
          404
        );
      }
    };

    fixture.links.set("friend-a", "bad line\n");
    fixture.connectors.set("friend-b", "bad");
    await ask(100);

    assert.equal(logged("links_file_refused").length, 1);
    assert.equal(logged("connector_file_refused").length, 1);

    // Another fault in the same file, and the same kind of fault in a
    // changed file.
    fixture.links.set("friend-a", `${goodLinks}bad line\n`);
    await ask(3);
    fixture.links.set("friend-a", `${goodLinks}other line\n`);
    fixture.connectors.set("friend-b", "worse");
    await ask(3);

    assert.deepEqual(
      logged("links_file_refused").map(entry => entry.line), [1, 2, 2]
    );
    assert.equal(logged("connector_file_refused").length, 2);

    // Repaired, then broken again in the way it was before.
    fixture.links.set("friend-a", goodLinks);
    fixture.connectors.set("friend-b", goodConnector);
    await ask(3);
    fixture.links.set("friend-a", `${goodLinks}other line\n`);
    fixture.connectors.set("friend-b", "worse");
    await ask(3);

    assert.equal(logged("links_file_refused").length, 4);
    assert.equal(logged("connector_file_refused").length, 3);

    // Taken away is a repair too.
    fixture.connectors.delete("friend-b");
    await ask(1);
    fixture.connectors.set("friend-b", "worse");
    await ask(1);

    assert.equal(logged("connector_file_refused").length, 4);
  });
});

test("A file that cannot be read is logged once for each cause", () => {
  const faults = createFaultLog();
  const failing = (code: string) => () => {
    throw Object.assign(new Error("x"), { code });
  };
  const count = (read: () => string | null) => captured(
    () => resolveLink(newKey(), () => null, instance =>
      instance === "friend-a" ? read() : null, faults)
  ).lines.length;

  assert.equal(count(failing("EACCES")), 1);
  assert.equal(count(failing("EACCES")), 0);
  assert.equal(count(failing("EIO")), 1);
  assert.equal(count(() => null), 0);
  assert.equal(count(failing("EIO")), 1);
});

// ------------------------------------------------- the header form

test("The level of a link holds for a key in a header too", async () => {
  for (const [account, link] of [["full", "core"], ["core", "full"]] as const) {
    await withFixture(async fixture => {
      const { keys } = give(fixture, "friend-a", { claude: link });
      const client = await fixture.connectPath("/c/mcp", keys.claude!);
      const names = (await client.listTools()).tools.map(t => t.name);

      assert.deepEqual(
        names.sort(),
        ["connect_whatsapp", "whats_new", ...CORE_READ_TOOLS].sort()
      );

      const send = await fixture.call(client, "send_message", SEND);

      assert.equal(send.isError, true);
      assert.equal(fixture.network.bridges["friend-a"].sent.length, 0);
      assert.ok(
        httpLines(fixture).every(entry => entry.permission === "core")
      );
    }, accountsWith(account));
  }
});
