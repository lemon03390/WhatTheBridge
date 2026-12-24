// The reader list and reset (src/readers.ts, the command line of the
// image): "list" shows where each reader stands and touches no file,
// "forget" takes places away with the Gateway's own parser and writer.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runReaders } from "../src/readers.js";
import { WORDS } from "./support/reader-words.js";
import {
  FileWhatsNewStore,
  STATE_FILE,
  parseState,
  whatsNew,
  type Place,
  type WhatsNewStore
} from "../src/whats-new.js";

const ENTRY = join(import.meta.dirname, "..", "src", "readers-cli.ts");

// 2026-12-19T00:00:00Z
const T0 = 1797638400;

// As app.ts makes them: the instance and 12 signs of a hash.
const ACCOUNT = "friend-a-0123456789ab";
const OTHER = "personal-ba9876543210";

const SEEN = "abcdef0123456789";

function place(seconds: number): Place {
  return {
    place: seconds, previous: seconds - 100, at: seconds + 60,
    seen: [SEEN], times: [seconds]
  };
}

function directory(t: { after(run: () => void): void }, content?: unknown) {
  const path = mkdtempSync(join(tmpdir(), "whatthebridge-readers-"));

  t.after(() => rmSync(path, { recursive: true, force: true }));

  if (content !== undefined) {
    writeFileSync(
      join(path, STATE_FILE),
      typeof content === "string" ? content : JSON.stringify(content) + "\n"
    );
  }

  return path;
}

const TWO_LINKS = {
  version: 1,
  marks: {
    [ACCOUNT]: { default: place(T0), claude: place(T0 + 1) },
    [`${ACCOUNT}_claude`]: { claude: place(T0 + 2), digest: place(T0 + 3) },
    [`${ACCOUNT}_muse`]: { muse: place(T0 + 4) }
  }
};

// Every file of the directory, and what tells whether it was touched.
function snapshot(path: string) {
  return readdirSync(path).sort().map(name => ({
    name,
    content: readFileSync(join(path, name), "utf8"),
    inode: statSync(join(path, name)).ino,
    changed: statSync(join(path, name)).mtimeMs
  }));
}

// A port nothing listens on.
async function freePort(): Promise<number> {
  const server = createServer();

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));

  const { port } = server.address() as AddressInfo;

  await new Promise(resolve => server.close(resolve));

  return port;
}

async function run(
  state: string,
  args: string[],
  env: Record<string, string> = {}
) {
  const out: string[] = [];
  const err: string[] = [];
  const status = await runReaders(
    args,
    {
      WHATTHEBRIDGE_STATE_DIR: state,
      WHATTHEBRIDGE_LISTEN_PORT: String(await freePort()),
      ...env
    },
    { out: line => out.push(line), err: line => err.push(line) }
  );

  return {
    status,
    out: out.join("\n"),
    err: err.join("\n"),
    // The rows of the table, cell by cell.
    rows: out.filter(line => /\dZ/.test(line))
      .map(line => line.trim().split(/ +/))
  };
}

const iso = (seconds: number) =>
  new Date(seconds * 1000).toISOString().replace(".000Z", "Z");

// The name of an account where the file holds several: the instance
// and six signs made from the scope. It does not depend on what else
// the file holds.
function label(account: string): string {
  const tag = createHash("sha256").update(account).digest("hex").slice(0, 6);

  return `${account.replace(/-[0-9a-f]{12}$/, "")}.${tag}`;
}

function noHash(text: string): void {
  assert.doesNotMatch(text, /0123456789ab|ba9876543210|abcdef0123456789/);
}

// The places in the file: without the marks of forgotten readers,
// which the Gateway does not read as places.
function marks(path: string) {
  const { marks } = JSON.parse(readFileSync(join(path, STATE_FILE), "utf8"));

  return Object.fromEntries(Object.entries(
    marks as Record<string, Record<string, { reset?: boolean }>>
  )
    .map(([scope, readers]) => [scope, Object.fromEntries(
      Object.entries(readers).filter(([, entry]) => entry.reset !== true)
    )] as const)
    .filter(([, readers]) => Object.keys(readers).length > 0)) as
    Record<string, any>;
}

test("list shows link, reader, place and last look, no hash, and writes nothing", async t => {
  const state = directory(t, TWO_LINKS);
  const before = snapshot(state);
  const result = await run(state, ["list"]);

  assert.equal(result.status, 0, result.err);
  assert.match(result.out, /^link +reader +place +last look$/m);
  assert.deepEqual(result.rows, [
    ["default", "claude", iso(T0 + 1), iso(T0 + 61)],
    ["default", "default", iso(T0), iso(T0 + 60)],
    ["claude", "claude", iso(T0 + 2), iso(T0 + 62)],
    ["claude", "digest", iso(T0 + 3), iso(T0 + 63)],
    ["muse", "muse", iso(T0 + 4), iso(T0 + 64)]
  ]);
  assert.match(result.out, /UTC/);
  noHash(result.out + result.err);
  assert.deepEqual(snapshot(state), before);
});

test("list with no state file says so and makes none", async t => {
  const state = directory(t);
  const result = await run(state, ["list"]);

  assert.equal(result.status, 0, result.err);
  assert.match(result.out, /No reading places/);
  assert.deepEqual(readdirSync(state), []);
});

test("An invalid state file is said, and neither list nor forget touches any file", async t => {
  for (const content of [
    "not json",
    JSON.stringify({ version: 2, marks: {} }),
    JSON.stringify({ version: 1 })
  ]) {
    const state = directory(t, content);
    const before = snapshot(state);

    for (const args of [["list"], ["forget", "default"]]) {
      const result = await run(state, args);

      assert.equal(result.status, 1, content);
      assert.match(result.err, /not valid/);
      assert.match(result.err, /[Nn]othing was changed/);
      assert.deepEqual(snapshot(state), before, content);
    }
  }
});

test("A state file with a bad entry: list shows the good ones and says so; forget refuses", async t => {
  const state = directory(t, {
    version: 1,
    marks: { [ACCOUNT]: { default: place(T0), bad: { place: "x" } } }
  });
  const before = snapshot(state);
  const listed = await run(state, ["list"]);

  assert.equal(listed.status, 1);
  assert.deepEqual(listed.rows.map(row => row[1]), ["default"]);
  assert.match(listed.err, /1 entry .* cannot be read/);

  const forgot = await run(state, ["forget", "default"]);

  assert.equal(forgot.status, 1);
  assert.match(forgot.err, /[Nn]othing was changed/);
  assert.deepEqual(snapshot(state), before);
});

test("A state file that cannot be opened is said with its cause, without a path", {
  skip: process.getuid?.() === 0
}, async t => {
  const state = directory(t, TWO_LINKS);
  const path = join(state, STATE_FILE);

  chmodSync(path, 0o000);

  try {
    const result = await run(state, ["list"]);

    assert.equal(result.status, 1);
    assert.match(result.err, /cannot be read \(EACCES\)/);
    assert.ok(!result.err.includes(state));
  } finally {
    chmodSync(path, 0o600);
  }
});

test("forget removes one reader, and leaves every other as it was", async t => {
  const state = directory(t, TWO_LINKS);
  const result = await run(state, ["forget", "claude", "digest"]);

  assert.equal(result.status, 0, result.err);
  assert.match(result.out, /claude digest/);

  const after = marks(state);

  assert.deepEqual(after[`${ACCOUNT}_claude`], { claude: place(T0 + 2) });
  assert.deepEqual(after[ACCOUNT], TWO_LINKS.marks[ACCOUNT]);
  assert.deepEqual(
    after[`${ACCOUNT}_muse`], TWO_LINKS.marks[`${ACCOUNT}_muse`]
  );
  // The Gateway loads what was written, with no word.
  assert.deepEqual(
    new FileWhatsNewStore(state).readers(`${ACCOUNT}_claude`), ["claude"]
  );
  assert.equal(statSync(join(state, STATE_FILE)).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(state), [STATE_FILE]);
});

test("forget a link removes all its readers and its notes, and no other link", async t => {
  const state = directory(t, {
    ...TWO_LINKS,
    givenUp: { [`${ACCOUNT}_claude`]: ["old"], [`${ACCOUNT}_muse`]: ["x"] }
  });
  const result = await run(state, ["forget", "claude"]);

  assert.equal(result.status, 0, result.err);

  const after = JSON.parse(readFileSync(join(state, STATE_FILE), "utf8"));

  assert.deepEqual(
    Object.keys(marks(state)).sort(), [ACCOUNT, `${ACCOUNT}_muse`]
  );
  assert.deepEqual(after.givenUp, { [`${ACCOUNT}_muse`]: ["x"] });

  // "default" is the first link: all its readers, and not the named
  // links.
  assert.equal((await run(state, ["forget", "default"])).status, 0);
  assert.deepEqual(Object.keys(marks(state)), [`${ACCOUNT}_muse`]);
});

test("forget a reader takes its note that a place was given up", async t => {
  const state = directory(t, {
    ...TWO_LINKS, givenUp: { [`${ACCOUNT}_claude`]: ["old"] }
  });
  const result = await run(state, ["forget", "claude", "old"]);

  assert.equal(result.status, 0, result.err);
  assert.equal(
    new FileWhatsNewStore(state).gaveUp(`${ACCOUNT}_claude`, "old"), false
  );
});

test("forget of a name that has no place changes nothing and says so", async t => {
  const state = directory(t, TWO_LINKS);
  const before = snapshot(state);

  for (const args of [["nobody"], ["claude", "nobody"], ["default", "digest"]]) {
    const result = await run(state, ["forget", ...args]);

    assert.equal(result.status, 1, args.join(" "));
    assert.match(result.err, /[Nn]othing was changed/);
  }

  assert.deepEqual(snapshot(state), before);
});

test("With several accounts list prints names that say which, and forget takes exactly those", async t => {
  const second = "personal-000000000000";
  const state = directory(t, {
    version: 1,
    marks: {
      [ACCOUNT]: { default: place(T0) },
      [OTHER]: { default: place(T0 + 1) },
      [second]: { default: place(T0 + 2) },
      [`${OTHER}_claude`]: { claude: place(T0 + 3) }
    }
  });
  const listed = await run(state, ["list"]);

  assert.deepEqual(listed.rows.map(row => row[0]).sort(), [
    `${label(ACCOUNT)}:default`, `${label(OTHER)}:default`,
    `${label(OTHER)}:claude`, `${label(second)}:default`
  ].sort());
  noHash(listed.out);

  // A name without the account could mean several: refused.
  const before = snapshot(state);

  for (const name of ["default", "personal:default", "personal.2:default"]) {
    const unsure = await run(state, ["forget", name]);

    assert.equal(unsure.status, 1, name);
    assert.match(unsure.err, /[Nn]othing was changed/);
    noHash(unsure.err);
  }

  assert.match((await run(state, ["forget", "default"])).err,
    new RegExp(`${label(ACCOUNT)}:default`));
  assert.deepEqual(snapshot(state), before);

  const forgot = await run(
    state, ["forget", `${label(OTHER)}:default`, "default"]
  );

  assert.equal(forgot.status, 0, forgot.err);
  assert.equal(marks(state)[OTHER], undefined);
  assert.ok(marks(state)[second]);
  assert.ok(marks(state)[ACCOUNT]);
});

test("The same forget a second time removes nobody else's place", async t => {
  const old = "friend-a-111111111111";
  const now = "friend-a-999999999999";
  const state = directory(t, {
    version: 1,
    marks: {
      [old]: { default: place(T0) },
      [now]: { default: place(T0 + 1) },
      [`${now}_claude`]: { claude: place(T0 + 2) }
    }
  });
  const rows = (await run(state, ["list"])).rows;
  const name = rows.find(row => row[2] === iso(T0))![0]!;

  assert.equal((await run(state, ["forget", name])).status, 0);

  const after = snapshot(state);
  const again = await run(state, ["forget", name]);

  assert.equal(again.status, 1, again.out);
  assert.deepEqual(snapshot(state), after);
  assert.ok(marks(state)[now].default);
});

test("Three accounts, forgotten in every order: each name keeps its meaning", async t => {
  const accounts = [
    "friend-a-111111111111", "friend-a-555555555555",
    "friend-a-999999999999"
  ];
  const content = {
    version: 1,
    marks: Object.fromEntries(accounts.map((account, index) =>
      [account, { default: place(T0 + index) }]))
  };
  const orders = [
    [0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]
  ];

  for (const order of orders) {
    const state = directory(t, content);
    const names = accounts.map(account => `${label(account)}:default`);

    assert.deepEqual(
      (await run(state, ["list"])).rows.map(row => row[0]).sort(),
      [...names].sort()
    );

    const gone = new Set<number>();

    for (const index of order) {
      assert.equal(
        (await run(state, ["forget", names[index]!])).status, 0, `${order}`
      );
      gone.add(index);
      assert.equal((await run(state, ["forget", names[index]!])).status, 1);
      assert.deepEqual(
        Object.keys(marks(state)).sort(),
        accounts.filter((_, at) => !gone.has(at)), `${order}`
      );

      // With one account left, list prints the short name, and the
      // long one still means the same.
      const rows = (await run(state, ["list"])).rows;

      if (accounts.length - gone.size === 1) {
        assert.equal(rows[0]![0], "default", `${order}`);
      }
    }
  }
});

test("With one account the long name works too, and only the right one", async t => {
  const state = directory(t, TWO_LINKS);

  assert.equal((await run(state, ["forget", "friend-a:muse"])).status, 1);
  assert.equal(
    (await run(state, ["forget", `${label(OTHER)}:muse`])).status, 1
  );
  assert.equal(
    (await run(state, ["forget", `${label(ACCOUNT)}:muse`])).status, 0
  );
  assert.equal(marks(state)[`${ACCOUNT}_muse`], undefined);
});

test("forget takes a link name only as it is, never a beginning of it", async t => {
  const state = directory(t, TWO_LINKS);
  const before = snapshot(state);

  for (const args of [
    ["cla"], ["mus"], ["def"], ["claude", "dig"],
    [`${label(ACCOUNT)}:cla`]
  ]) {
    assert.equal((await run(state, ["forget", ...args])).status, 1, `${args}`);
  }

  assert.deepEqual(snapshot(state), before);
});

test("A reader name is taken in any case, as the Gateway takes it", async t => {
  const state = directory(t, TWO_LINKS);

  assert.equal(
    (await run(state, ["forget", "default", "CLAUDE"])).status, 0
  );
  assert.deepEqual(Object.keys(marks(state)[ACCOUNT]), ["default"]);
});

// The words both ./setup.sh and the command take, and those neither
// takes (tests/quickstart.test.ts holds the same lists).
test("The command takes the same words as the script", async t => {
  const state = directory(t, TWO_LINKS);

  for (const args of WORDS.taken) {
    assert.notEqual((await run(state, ["forget", ...args])).status, 2,
      JSON.stringify(args));
  }

  for (const args of WORDS.refused) {
    assert.equal((await run(state, ["forget", ...args])).status, 2,
      JSON.stringify(args));
  }
});

test("list shows no row for a note that a place was given up", async t => {
  const state = directory(t, {
    ...TWO_LINKS, givenUp: { [`${ACCOUNT}_claude`]: ["old"] }
  });
  const result = await run(state, ["list"]);

  assert.equal(result.rows.length, 5);
  assert.doesNotMatch(result.out, /\bold\b|1970/);
});

// --------------------------------- a reader that was forgotten

const HOUR = 3600;

// One look of a reader of a named link, with a bridge that has nothing.
async function lookAt(
  store: WhatsNewStore, reader: string, now: number,
  args: Record<string, unknown> = {}
) {
  const result = await whatsNew(
    {
      store,
      scope: `${ACCOUNT}_claude`,
      link: { name: "claude", firstScope: ACCOUNT },
      now: () => now * 1000
    },
    { reader, ...args },
    async name => ({
      content: [{ type: "text", text: JSON.stringify(
        name === "connection_status"
          ? { connected: true, logged_in: true }
          : { chats: [], total: 0, truncated: false }
      ) }]
    })
  );

  return result.structuredContent as { since: string; first_look: boolean };
}

// The first link's readers stopped weeks ago.
const WEEKS = {
  version: 1,
  marks: {
    [ACCOUNT]: {
      claude: place(T0 - 20 * 86400), digest: place(T0 - 30 * 86400)
    },
    [`${ACCOUNT}_claude`]: {
      claude: place(T0 - HOUR), digest: place(T0 - 2 * HOUR)
    }
  }
};

test("A forgotten reader of a named link starts 24 hours back, not where the first link's reader stood", async t => {
  for (const args of [["claude"], ["claude", "claude"], ["claude", "digest"]]) {
    const state = directory(t, WEEKS);

    assert.equal((await run(state, ["forget", ...args])).status, 0);

    const names = args.length === 2 ? [args[1]!] : ["claude", "digest"];
    const listed = await run(state, ["list"]);

    // No row, nothing to forget a second time.
    assert.equal(
      listed.rows.filter(row => row[0] === "claude").length, 2 - names.length
    );
    assert.equal(
      (await run(state, ["forget", "claude", names[0]!])).status, 1
    );

    const store = new FileWhatsNewStore(state);

    for (const reader of names) {
      const peeked = await lookAt(store, reader, T0, { peek: true });

      assert.equal(peeked.since, iso(T0 - 86400), `${args} ${reader}`);

      // Still so after a restart.
      const looked = await lookAt(
        new FileWhatsNewStore(state), reader, T0 + HOUR
      );

      assert.equal(looked.since, iso(T0 + HOUR - 86400));
      assert.equal(looked.first_look, true);
    }

    // It has a place again: the mark is gone.
    assert.doesNotMatch(
      readFileSync(join(state, STATE_FILE), "utf8"), /"reset"/
    );
  }
});

test("The mark of a forgotten reader is an entry with a place 24 hours back, in a file of version 1", async t => {
  const state = directory(t, WEEKS);
  const started = Math.floor(Date.now() / 1000);

  assert.equal((await run(state, ["forget", "claude", "claude"])).status, 0);

  const file = JSON.parse(readFileSync(join(state, STATE_FILE), "utf8"));
  const entry = file.marks[`${ACCOUNT}_claude`].claude;

  assert.equal(file.version, 1);
  // An older Gateway drops "reset" and reads a place no later than 24
  // hours before the forget: it shows more, never less.
  assert.equal(entry.reset, true);
  assert.ok(entry.place >= started - 86400 && entry.place <= started - 86400 + 60);
  assert.equal(entry.previous, entry.place);
  assert.deepEqual(entry.seen, []);

  const store = new FileWhatsNewStore(state);

  assert.equal(store.get(`${ACCOUNT}_claude`, "claude"), null);
  assert.deepEqual(store.readers(`${ACCOUNT}_claude`), ["digest"]);

  // Another save keeps it.
  store.set(ACCOUNT, "claude", place(T0));
  assert.equal(
    JSON.parse(readFileSync(join(state, STATE_FILE), "utf8"))
      .marks[`${ACCOUNT}_claude`].claude.reset,
    true
  );
});

test("A reader of the first link is taken out whole: it has no mark", async t => {
  const state = directory(t, WEEKS);

  assert.equal((await run(state, ["forget", "default"])).status, 0);
  assert.equal(marks(state)[ACCOUNT], undefined);
});

test("The check for a Gateway says nothing when none is there, and says when it cannot be made", async t => {
  const state = directory(t, TWO_LINKS);
  const usual = await run(state, ["forget", "muse"]);

  assert.equal(usual.status, 0);
  assert.equal(usual.err, "");

  const server = createServer((_request, response) => {
    response.end("not the Gateway");
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  const odd = await run(state, ["forget", "claude", "digest"], {
    WHATTHEBRIDGE_LISTEN_PORT: String((server.address() as AddressInfo).port)
  });

  assert.equal(odd.status, 0);
  assert.match(odd.err, /could not check for a Gateway/);
});

test("A Gateway that listens on every IPv6 address is found", async t => {
  const state = directory(t, TWO_LINKS);
  const server = createServer((_request, response) => {
    response.end(JSON.stringify({ service: "whatthebridge-gateway" }));
  });
  const listening = await new Promise<boolean>(resolve => {
    server.once("error", () => resolve(false));
    server.listen(0, "::1", () => resolve(true));
  });

  if (!listening) {
    t.skip("this machine has no IPv6 loopback");

    return;
  }

  t.after(() => server.close());

  const result = await run(state, ["forget", "muse"], {
    WHATTHEBRIDGE_LISTEN_HOST: "::",
    WHATTHEBRIDGE_LISTEN_PORT: String((server.address() as AddressInfo).port)
  });

  assert.equal(result.status, 1);
  assert.match(result.err, /a Gateway is running/);
});

// Connecting to "::" reaches the loopback on some systems, so the
// address that is asked is looked at.
test("A Gateway on every address is asked at the loopback address", async t => {
  const asked: string[] = [];
  const state = directory(t, TWO_LINKS);

  t.mock.method(globalThis, "fetch", async (url: string) => {
    asked.push(url);

    throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
  });

  for (const [host, reader] of [["::", "muse"], ["0.0.0.0", "claude"]]) {
    assert.equal((await run(state, ["forget", reader!], {
      WHATTHEBRIDGE_LISTEN_HOST: host!, WHATTHEBRIDGE_LISTEN_PORT: "18099"
    })).status, 0);
  }

  assert.deepEqual(asked, [
    "http://[::1]:18099/livez", "http://127.0.0.1:18099/livez"
  ]);
});

test("forget refuses when a Gateway answers at the address of this process", async t => {
  const state = directory(t, TWO_LINKS);
  const before = snapshot(state);
  const server = createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ status: "ok", service: "whatthebridge-gateway" }));
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  const env = {
    WHATTHEBRIDGE_LISTEN_HOST: "0.0.0.0",
    WHATTHEBRIDGE_LISTEN_PORT: String((server.address() as AddressInfo).port)
  };
  const result = await run(state, ["forget", "muse"], env);

  assert.equal(result.status, 1);
  assert.match(result.err, /a Gateway is running/);
  assert.match(result.err, /[Nn]othing was changed/);
  assert.deepEqual(snapshot(state), before);
  // list is safe beside it.
  assert.equal((await run(state, ["list"], env)).status, 0);
});

test("Wrong words, help and a missing setting", async t => {
  const state = directory(t, TWO_LINKS);
  const before = snapshot(state);

  for (const args of [
    [], ["remove"], ["list", "all"], ["forget"],
    ["forget", "claude", "a", "b"]
  ]) {
    assert.equal((await run(state, args)).status, 2, args.join(" "));
  }

  const help = await run(state, ["--help"]);

  assert.equal(help.status, 0);
  assert.match(help.out, /forget <link> \[<reader>\]/);
  assert.match(help.out, /Gateway must be stopped/);

  const unset = await run("", ["list"]);

  assert.equal(unset.status, 1);
  assert.match(unset.err, /WHATTHEBRIDGE_STATE_DIR/);
  assert.deepEqual(snapshot(state), before);
});

test("The command of the image runs and gives its exit status", t => {
  const state = directory(t, TWO_LINKS);
  const start = (...args: string[]) => spawnSync(
    process.execPath, ["--import", "tsx", ENTRY, ...args],
    {
      encoding: "utf8",
      env: { PATH: process.env.PATH, WHATTHEBRIDGE_STATE_DIR: state },
      timeout: 30_000
    }
  );
  const listed = start("list");

  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /^muse +muse /m);
  assert.equal(start("nothing").status, 2);
});

test("parseState reads what the store loads and touches nothing", () => {
  const content = JSON.stringify({
    version: 1,
    marks: { [ACCOUNT]: { default: place(T0), bad: 1 }, "Bad": {} },
    givenUp: { [ACCOUNT]: ["gone", 7] }
  });
  const parsed = parseState(content);

  assert.ok(parsed.ok);
  assert.deepEqual(parsed.marks, [[ACCOUNT, "default", place(T0)]]);
  assert.deepEqual(parsed.givenUp, [[ACCOUNT, "gone"]]);
  assert.equal(parsed.dropped, 2);
  assert.equal(parsed.droppedGivenUp, 1);

  for (const bad of ["", "null", "[]", '{"version":2,"marks":{}}']) {
    assert.deepEqual(parseState(bad), { ok: false }, bad);
  }
});
