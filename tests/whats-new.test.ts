// whats_new: the Gateway remembers where each reader of an account
// stopped, and asks the bridge for what arrived since.
//
// The rule under test: a message shown twice is a small fault, a
// message never shown is a large one. So a place is a time of
// WhatsApp, not of this host; it moves only after the bridge really
// answered while connected; and it moves for nobody who has gone.
//
// The bridge of these tests keeps an archive and answers as the real
// one: messages at or after "since" and before "until", the newest
// when more than the limit match.

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  AT_REFRESH_SECONDS,
  DEFAULT_LIMIT,
  FIRST_LOOK_SECONDS,
  FileWhatsNewStore,
  MAX_LIMIT,
  MAX_LINK_READERS,
  MAX_READERS,
  MemoryWhatsNewStore,
  OVERLAP_SECONDS,
  READER_IDLE_SECONDS,
  SETTLE_SECONDS,
  STATE_FILE,
  WHATS_NEW_LINK_TOOL,
  WHATS_NEW_TOOL,
  createSettling,
  whatsNew,
  type Place,
  type Settling,
  type ToolResult,
  type WhatsNewStore
} from "../src/whats-new.js";
import { INSTANCE_NAMES, type InstanceName } from "../src/instances.js";
import {
  CORE_READ_TOOLS,
  EXTENDED_READ_TOOLS,
  FULL_ACCESS_TOOLS,
  isToolAllowed
} from "../src/permissions.js";

import {
  SUBJECTS,
  defaultAccounts,
  sign,
  withFixture,
  type MultiAccountFixture
} from "./support/multi-account.js";

// 2026-12-19T00:00:00Z
const T0 = 1797638400;
const HOUR = 3600;
// Numbers that no telephone has: the country code 999 is not assigned.
const CHAT = "99900000001@s.whatsapp.net";
const OTHER_CHAT = "99900000002@s.whatsapp.net";

function iso(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace(".000Z", "Z");
}

interface BridgeCall {
  name: string;
  args: Record<string, unknown>;
}

function text(value: unknown): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }]
  };
}

interface Message {
  chat_jid: string;
  id: string;
  timestamp: string;
  from_me: boolean;
  text: string;
}

// A message as the bridge returns it.
function message(
  id: string,
  seconds: number,
  chat = CHAT,
  fromMe = false
): Message {
  return {
    chat_jid: chat,
    id,
    timestamp: iso(seconds),
    from_me: fromMe,
    text: `text of ${id}`
  };
}

function stamp(item: Message): number {
  return Date.parse(item.timestamp) / 1000;
}

// The answer of recent_messages for an archive, as the real bridge
// gives it (internal/store/store.go, internal/mcpserver/recent.go).
function answerFor(archive: Message[], args: Record<string, unknown>) {
  const since = Date.parse(String(args.since)) / 1000;
  const until = args.until === undefined
    ? Infinity
    : Date.parse(String(args.until)) / 1000;
  const limit = Math.min(
    500,
    typeof args.limit === "number" ? args.limit : 200
  );

  // The real bridge refuses such a call.
  assert.ok(until > since, "until must be after since");

  const matching = archive
    .filter(item => stamp(item) >= since && stamp(item) < until)
    .filter(item => args.include_from_me === true || !item.from_me)
    .sort((a, b) => stamp(b) - stamp(a));

  const returned = matching.slice(0, limit);
  const chats = new Map<string, Message[]>();

  for (const item of returned) {
    chats.set(item.chat_jid, [...(chats.get(item.chat_jid) ?? []), item]);
  }

  return {
    chats: [...chats].map(([jid, list]) => ({
      jid,
      // Oldest first within a chat.
      messages: [...list].reverse()
    })),
    total: returned.length,
    truncated: matching.length > limit
  };
}

function hash(id: string, chat = CHAT): string {
  return createHash("sha256")
    .update(`${chat}\n${id}`)
    .digest("hex")
    .slice(0, 16);
}

// The ids of the messages in an answer of whats_new.
function ids(structured: Record<string, unknown> | null): string[] {
  const payload = structured?.messages as
    { chats: { messages: { id: string }[] }[] } | undefined;

  return (payload?.chats ?? [])
    .flatMap(chat => chat.messages)
    .map(item => item.id)
    .sort();
}

// A bridge with an archive, and a clock. With "settles" the Gateway
// of this world has just started and settles as app.ts makes it do;
// without, no look settles.
function world(
  store: WhatsNewStore = new MemoryWhatsNewStore(),
  settles = false
) {
  const state = {
    seconds: T0,
    // How far the clock of the host was set forward, so that
    // "seconds - jumped" is the time that really went by.
    jumped: 0,
    calls: [] as BridgeCall[],
    archive: [] as Message[],
    status: text({ connected: true, logged_in: true, pairing: false }),
    // Set: the answer of the read, in place of the archive's.
    recent: null as ToolResult | Error | null,
    // Seconds the read of the bridge takes.
    readTakes: 0,
    // Runs while the read of the bridge is open.
    duringRead: null as null | (() => Promise<void>),
    cancelled: false
  };

  // The settling of each instance. A new one is a new start.
  const elapsed = () => (state.seconds - state.jumped) * 1000;
  let settlingOf = createSettling(elapsed);
  const settling = (scope: string): Settling =>
    settlingOf(scope.startsWith("friend-b") ? "friend-b" : "friend-a");
  const restart = () => {
    settlingOf = createSettling(elapsed);
  };

  // A scope with "_" is that of a named link, as app.ts makes it:
  // the account's scope, "_" and the name of the link.
  async function look(
    args: Record<string, unknown> = {},
    scope = "friend-a"
  ) {
    const [firstScope, name] = scope.split("_");
    const result = await whatsNew(
      {
        store,
        scope,
        ...(name === undefined
          ? {}
          : { link: { name, firstScope: firstScope! } }),
        ...(settles ? { settling: settling(scope) } : {}),
        now: () => state.seconds * 1000 + 250,
        cancelled: () => state.cancelled
      },
      args,
      async (name, toolArgs) => {
        state.calls.push({ name, args: toolArgs });

        if (name === "connection_status") return state.status;

        // The bridge reads its archive when the call arrives.
        const fromArchive = text(answerFor(state.archive, toolArgs));
        const during = state.duringRead;

        state.duringRead = null;

        if (during) await during();

        state.seconds += state.readTakes;

        if (state.recent instanceof Error) throw state.recent;

        return state.recent ?? fromArchive;
      }
    );

    return {
      result,
      structured: (result.structuredContent ?? null) as
        Record<string, unknown> | null,
      text: result.content
        .map(item => item.type === "text" ? item.text : "")
        .join("\n")
    };
  }

  // The "since" of every recent_messages call so far.
  function asked(): unknown[] {
    return state.calls
      .filter(call => call.name === "recent_messages")
      .map(call => call.args.since);
  }

  const place = (reader = "default", scope = "friend-a") =>
    store.get(scope, reader);

  return { state, store, look, asked, place, restart };
}

async function captureLogs<T>(
  body: () => Promise<T>
): Promise<{ value: T; lines: string[]; events: Record<string, unknown>[] }> {
  const lines: string[] = [];
  const original = { log: console.log, warn: console.warn };

  console.log = (line: unknown) => { lines.push(String(line)); };
  console.warn = (line: unknown) => { lines.push(String(line)); };

  try {
    const value = await body();

    return { value, lines, events: lines.map(line => JSON.parse(line)) };
  } finally {
    console.log = original.log;
    console.warn = original.warn;
  }
}

// --------------------------------------------------------- the tool

test("The first look covers the last 24 hours and sets the place", async () => {
  const w = world();

  w.state.archive = [
    message("TOO-OLD", T0 - FIRST_LOOK_SECONDS - 1),
    message("EDGE", T0 - FIRST_LOOK_SECONDS),
    message("NEWEST", T0 - 500)
  ];

  const { result, structured, text: said } = await w.look();

  assert.notEqual(result.isError, true);

  // The connection is checked first, then one read with a since and
  // nothing else.
  assert.deepEqual(w.state.calls, [
    { name: "connection_status", args: {} },
    {
      name: "recent_messages",
      args: { since: iso(T0 - FIRST_LOOK_SECONDS) }
    }
  ]);

  assert.deepEqual(ids(structured), ["EDGE", "NEWEST"]);
  assert.equal(structured?.reader, "default");
  assert.equal(structured?.first_look, true);
  assert.equal(structured?.places_lost, false);
  assert.equal(structured?.repeated, false);
  assert.equal(structured?.since, iso(T0 - FIRST_LOOK_SECONDS));
  assert.equal(structured?.until, iso(T0));
  assert.equal(structured?.place_moved, true);
  // The margin before the newest message the bridge had.
  assert.equal(structured?.place, iso(T0 - 500 - OVERLAP_SECONDS));
  // Kept in memory: nothing was written to disk.
  assert.equal(structured?.place_saved, null);
  assert.equal(structured?.total, 2);
  assert.equal(structured?.older, null);
  assert.match(said, /\(first look: the last 24 hours\)/);
  assert.match(said, /2 messages\./);

  assert.deepEqual(w.place(), {
    place: T0 - 500 - OVERLAP_SECONDS,
    previous: T0 - FIRST_LOOK_SECONDS,
    at: T0,
    seen: [hash("NEWEST")],
    times: [T0 - 500]
  });
});

test("With no message the place is the start of the look, and stays", async () => {
  const w = world();
  const first = await w.look();

  assert.match(first.text, /Nothing new\./);
  assert.equal(first.structured?.place, iso(T0 - FIRST_LOOK_SECONDS));

  w.state.seconds = T0 + HOUR;

  const second = await w.look();

  assert.equal(second.structured?.first_look, false);
  assert.equal(second.structured?.place_moved, true);
  assert.equal(second.structured?.since, iso(T0 - FIRST_LOOK_SECONDS));
  assert.equal(w.place()?.place, T0 - FIRST_LOOK_SECONDS);

  // The time of the look is used to find readers that have been idle
  // for 30 days. It is noted again once a day, not at every look.
  assert.equal(w.place()?.at, T0);

  w.state.seconds = T0 + AT_REFRESH_SECONDS - 1;
  await w.look();
  assert.equal(w.place()?.at, T0);

  w.state.seconds = T0 + AT_REFRESH_SECONDS;
  await w.look();
  assert.equal(w.place()?.at, T0 + AT_REFRESH_SECONDS);
});

test("The next look starts where the last one stopped and shows only what is new", async () => {
  const w = world();

  w.state.archive = [message("A", T0 - 900)];
  await w.look();

  w.state.seconds = T0 + HOUR;
  w.state.archive.push(message("B", T0 + 1800));

  const second = await w.look();

  assert.equal(second.structured?.first_look, false);
  assert.equal(second.structured?.since, iso(T0 - 900 - OVERLAP_SECONDS));
  // A is at or after the place, so the bridge returns it again. It
  // was shown: only B is new.
  assert.deepEqual(ids(second.structured), ["B"]);
  assert.equal(second.structured?.total, 1);
  assert.match(second.text, /1 message\./);
  assert.doesNotMatch(second.text, /text of A/);
  assert.doesNotMatch(second.text, /first look|a repeat/);

  w.state.seconds = T0 + 2 * HOUR;

  const third = await w.look();

  assert.deepEqual(ids(third.structured), []);
  assert.match(third.text, /Nothing new\./);
  assert.deepEqual(
    (third.structured?.messages as { chats: unknown[] }).chats,
    []
  );

  assert.deepEqual(w.asked(), [
    iso(T0 - FIRST_LOOK_SECONDS),
    iso(T0 - 900 - OVERLAP_SECONDS),
    iso(T0 + 1800 - OVERLAP_SECONDS)
  ]);
});

test("A message that WhatsApp stamped before the last look and hands over after it is shown once", async () => {
  const w = world();

  w.state.archive = [message("SEEN", T0 - 10)];
  await w.look();

  // Stamped a minute before the look; the bridge gets it after.
  w.state.archive.push(message("LATE", T0 - 60));
  w.state.seconds = T0 + HOUR;

  const second = await w.look();

  assert.deepEqual(ids(second.structured), ["LATE"]);

  w.state.seconds = T0 + 2 * HOUR;

  assert.deepEqual(ids((await w.look()).structured), []);
});

test("The same message id in another chat is another message", async () => {
  const w = world();

  w.state.archive = [message("SAME", T0 - 10)];
  await w.look();

  w.state.archive.push(message("SAME", T0 + 5, OTHER_CHAT));
  w.state.seconds = T0 + HOUR;

  const second = await w.look();

  assert.deepEqual(ids(second.structured), ["SAME"]);
  assert.match(second.text, new RegExp(OTHER_CHAT));
  // Both are at or after the new place: both are noted, each under
  // its own chat.
  assert.deepEqual(
    [...(w.place()?.seen ?? [])].sort(),
    [hash("SAME"), hash("SAME", OTHER_CHAT)].sort()
  );
  assert.notEqual(hash("SAME"), hash("SAME", OTHER_CHAT));
});

test("A message with no id or no time is shown once too", async () => {
  const w = world();

  const noId = { chat_jid: "c", timestamp: iso(T0 - 10), text: "no id" };
  const noTime = { chat_jid: "c", id: "NOTIME", text: "no time" };

  const texts = (structured: Record<string, unknown> | null) =>
    (structured?.messages as
      { chats: { messages: { text: string }[] }[] }).chats
      .flatMap(chat => chat.messages)
      .map(item => item.text);

  w.state.recent = text({
    chats: [{ jid: "c", messages: [noId, noTime] }],
    total: 2,
    truncated: false
  });

  assert.deepEqual(texts((await w.look()).structured), ["no id", "no time"]);
  assert.ok(w.place()?.seen.includes(hash("NOTIME", "c")));
  assert.equal(w.place()?.seen.length, 2);

  w.state.seconds = T0 + HOUR;

  // Another message with no id is another message.
  const other = { chat_jid: "c", timestamp: iso(T0 - 5), text: "other" };

  w.state.recent = text({
    chats: [{ jid: "c", messages: [noId, noTime, other] }],
    total: 3,
    truncated: false
  });

  assert.deepEqual(texts((await w.look()).structured), ["other"]);
});

test("A clock of the host that ran ahead hides nothing", async () => {
  const w = world();

  // Real time T0. The clock of the host says an hour more.
  w.state.archive = [message("BEFORE", T0 - 10)];
  w.state.seconds = T0 + HOUR;
  await w.look();

  // The place is a time of WhatsApp, not of this host.
  assert.equal(w.place()?.place, T0 - 10 - OVERLAP_SECONDS);

  // Three messages arrive; the clock is set right.
  w.state.archive.push(
    message("A", T0 + 50),
    message("B", T0 + 100),
    message("C", T0 + 170)
  );
  w.state.seconds = T0 + 300;

  const after = await w.look();

  assert.deepEqual(ids(after.structured), ["A", "B", "C"]);

  // The other way: the clock runs an hour behind, then is set right.
  const behind = world();

  behind.state.archive = [message("BEFORE", T0 - 10)];
  behind.state.seconds = T0 - HOUR;
  await behind.look();

  behind.state.archive.push(message("D", T0 + 60));
  behind.state.seconds = T0 + 300;

  assert.deepEqual(ids((await behind.look()).structured), ["D"]);
});

test("A stamp ahead of the clock of the host counts as now", async () => {
  for (const ahead of [1, 310, 86400]) {
    const w = world();

    await w.look();

    // WhatsApp (or the sender's phone) stamps a message ahead.
    w.state.archive = [message("AHEAD", T0 + 30 + ahead)];
    w.state.seconds = T0 + 30;

    const first = await w.look();

    assert.deepEqual(ids(first.structured), ["AHEAD"], String(ahead));
    // Not ahead of the clock: a place there would hide what
    // WhatsApp stamps before it.
    assert.equal(w.place()?.place, T0 + 30 - OVERLAP_SECONDS);

    // A message with a true stamp arrives after it.
    w.state.archive.push(message("TRUE", T0 + 60));
    w.state.seconds = T0 + HOUR;

    assert.deepEqual(ids((await w.look()).structured), ["TRUE"]);

    // The one from ahead is not shown again, look after look.
    w.state.seconds = T0 + 2 * HOUR;

    assert.deepEqual(ids((await w.look()).structured), []);
  }
});

test("repeat starts where the last call started and shows everything again", async () => {
  const w = world();

  w.state.archive = [message("OLD", T0 - 5000)];
  await w.look();

  w.state.archive.push(message("MID", T0 + 600));
  w.state.seconds = T0 + HOUR;
  await w.look();

  // The answer of the look at T0 + 1 h never arrived.
  w.state.archive.push(message("NEW", T0 + 4000));
  w.state.seconds = T0 + 2 * HOUR;

  const repeated = await w.look({ repeat: true });

  assert.equal(repeated.structured?.repeated, true);
  // Two answers back: here, where the first look started.
  assert.equal(
    repeated.structured?.since,
    iso(T0 - FIRST_LOOK_SECONDS)
  );
  // Everything from that start, also what was shown.
  assert.deepEqual(ids(repeated.structured), ["MID", "NEW", "OLD"]);
  assert.ok(repeated.text.includes(REPEAT_FURTHER));
  assert.equal(repeated.structured?.place_moved, true);
  assert.equal(w.place()?.place, T0 + 4000 - OVERLAP_SECONDS);
  // A repeat keeps the starts: repeat can be asked again.
  assert.equal(w.place()?.previous, T0 - 5000 - OVERLAP_SECONDS);

  // Without repeat the next look is an ordinary one.
  w.state.seconds = T0 + 3 * HOUR;

  const plain = await w.look();

  assert.equal(plain.structured?.repeated, false);
  assert.deepEqual(ids(plain.structured), []);

  // repeat on a reader that never looked is a first look.
  const first = await w.look({ repeat: true, reader: "new" });

  assert.equal(first.structured?.first_look, true);
  assert.equal(first.structured?.repeated, false);
});

test("Two looks at once get the same answer", async () => {
  const w = world();

  w.state.archive = [message("A", T0 - 900)];
  await w.look();

  w.state.archive.push(message("B", T0 + 600));
  w.state.seconds = T0 + HOUR;

  let inner: Awaited<ReturnType<typeof w.look>> | null = null;

  w.state.duringRead = async () => {
    inner = await w.look();
  };

  const outer = await w.look();

  assert.deepEqual(ids(outer.structured), ["B"]);
  assert.deepEqual(ids(inner!.structured), ["B"]);
  assert.equal(w.place()?.place, T0 + 600 - OVERLAP_SECONDS);
});

test("A slow look does not put the place back behind a quicker one", async () => {
  const w = world();

  w.state.archive = [message("A", T0 - 900)];
  await w.look();

  w.state.seconds = T0 + HOUR;

  // While the first look waits for the bridge, a message arrives and
  // a second look of the same reader ends first.
  w.state.duringRead = async () => {
    w.state.archive.push(message("B", T0 + 3000));
    await w.look();
    assert.equal(w.place()?.place, T0 + 3000 - OVERLAP_SECONDS);
  };

  const slow = await w.look();

  // The slow look saw only A. It does not undo the place of B.
  assert.deepEqual(ids(slow.structured), []);
  assert.equal(w.place()?.place, T0 + 3000 - OVERLAP_SECONDS);
  assert.equal(slow.structured?.place, iso(T0 + 3000 - OVERLAP_SECONDS));
});

test("peek looks and leaves the place where it was", async () => {
  const w = world();

  w.state.archive = [message("A", T0 - 900)];

  // A first look with peek: the reader still has no place.
  const peeked = await w.look({ peek: true });

  assert.deepEqual(ids(peeked.structured), ["A"]);
  assert.equal(peeked.structured?.place_moved, false);
  assert.equal(peeked.structured?.place, null);
  assert.equal(peeked.structured?.place_saved, null);
  assert.match(peeked.text, /not moved \(peek\)/);
  assert.equal(w.place(), null);

  await w.look();

  const record = w.place();

  w.state.archive.push(message("B", T0 + 600));
  w.state.seconds = T0 + HOUR;

  const again = await w.look({ peek: true });

  assert.deepEqual(ids(again.structured), ["B"]);
  assert.equal(again.structured?.place_moved, false);
  assert.equal(again.structured?.place, iso(record!.place));
  assert.deepEqual(w.place(), record);

  // The look after the peek shows B: the peek took nothing.
  w.state.seconds = T0 + 2 * HOUR;

  assert.deepEqual(ids((await w.look()).structured), ["B"]);
});

test("Bridge not connected to WhatsApp: nothing is read and the place stays", async () => {
  for (const status of [
    { connected: false, logged_in: true },
    { connected: true, logged_in: false },
    { connected: false, logged_in: false, pairing: true }
  ]) {
    const w = world();

    // Away from the first state: the reader has a place.
    w.state.archive = [message("A", T0 - 900)];
    await w.look();

    const record = w.place();

    w.state.seconds = T0 + HOUR;
    w.state.status = text(status);

    const { value: blocked, events } = await captureLogs(() => w.look());

    assert.equal(blocked.result.isError, true, JSON.stringify(status));
    assert.match(blocked.text, /WhatsApp is not connected now/);
    assert.match(blocked.text, /place was not moved/);
    assert.deepEqual(w.place(), record);
    assert.equal(w.asked().length, 1, "no read while not connected");
    assert.deepEqual(events, [{
      event: "whats_new_refused",
      requestId: null,
      reason: "not_connected"
    }]);
  }
});

test("Connection state not readable: nothing is read, and WhatsApp is not blamed", async () => {
  const cases: [ToolResult, RegExp | null][] = [
    [{ isError: true, content: [{ type: "text", text: "boom" }] }, /boom/],
    // An error is an error, whatever its text says.
    [{
      isError: true,
      content: [{
        type: "text",
        text: JSON.stringify({ connected: true, logged_in: true })
      }]
    }, null],
    [{ content: [{ type: "text", text: "not json" }] }, null],
    [{ content: [] }, null],
    [{ content: [{ type: "text", text: "[1,2]" }] }, null],
    // Fields that are missing or of another kind say nothing about
    // WhatsApp.
    [text({}), null],
    [text({ connected: true }), null],
    [text({ connected: "true", logged_in: true }), null],
    [text({ connected: true, logged_in: 1 }), null],
    [text({ state: "connected", loggedIn: true }), null]
  ];

  for (const [status, words] of cases) {
    const w = world();

    w.state.status = status;

    const { value: blocked, events } = await captureLogs(() => w.look());
    const label = JSON.stringify(status);

    assert.equal(blocked.result.isError, true, label);
    assert.match(blocked.text, /could not be checked/, label);
    assert.doesNotMatch(blocked.text, /is not connected/, label);
    // The bridge's own words are passed on.
    if (words) assert.match(blocked.text, words);
    assert.equal(w.place(), null);
    assert.equal(w.asked().length, 0, label);
    assert.equal(events[0]?.reason, "status_unreadable", label);
  }
});

test("The bridge refuses the read: its words are passed on and the place stays", async () => {
  const w = world();

  w.state.archive = [message("A", T0 - 900)];
  await w.look();

  const record = w.place();

  w.state.seconds = T0 + HOUR;
  w.state.recent = {
    isError: true,
    content: [{ type: "text", text: "since: want RFC 3339" }]
  };

  const { value: failed, events } = await captureLogs(() => w.look());

  assert.equal(failed.result.isError, true);
  assert.match(failed.text, /could not be read/);
  assert.match(failed.text, /since: want RFC 3339/);
  assert.equal(failed.structured, null);
  assert.deepEqual(w.place(), record);
  assert.equal(events[0]?.reason, "bridge_error");
});

test("The bridge call fails: the error is not swallowed and the place stays", async () => {
  const w = world();

  w.state.archive = [message("A", T0 - 900)];
  await w.look();

  const record = w.place();

  w.state.seconds = T0 + HOUR;
  w.state.recent = new Error("upstream_unavailable");

  await assert.rejects(() => w.look(), /upstream_unavailable/);
  assert.deepEqual(w.place(), record);
});

test("An answer that is not the bridge's list moves no place", async () => {
  const late = message("LATE", T0 + 600);

  const cases: ToolResult[] = [
    { content: [{ type: "text", text: "database is locked" }] },
    { content: [] },
    { content: [{ type: "text", text: "[]" }] },
    text({}),
    text({ error: "bad gateway" }),
    text({ chats: "none", total: 0, truncated: false }),
    text({ messages: [late], total: 1, truncated: false }),
    // A list without the word whether it is the whole list.
    text({ chats: [{ jid: CHAT, messages: [late] }], total: 1 }),
    text({
      chats: [{ jid: CHAT, messages: [late] }],
      total: 1,
      truncated: "false"
    }),
    // A chat that is not a chat with a list of messages.
    text({ chats: [42], total: 1, truncated: false }),
    text({ chats: [{ jid: CHAT }], total: 1, truncated: false }),
    text({
      chats: [{ jid: CHAT, messages: [late] }, { jid: "x", items: [] }],
      total: 1,
      truncated: false
    })
  ];

  for (const recent of cases) {
    const w = world();

    w.state.archive = [message("A", T0 - 900)];
    await w.look();

    const record = w.place();

    w.state.seconds = T0 + HOUR;
    w.state.recent = recent;

    const { value: refused, events } = await captureLogs(() => w.look());
    const label = JSON.stringify(recent);

    assert.equal(refused.result.isError, true, label);
    assert.match(refused.text, /answer could not be read/, label);
    assert.match(refused.text, /place was not moved/, label);
    assert.deepEqual(w.place(), record, label);
    assert.equal(events[0]?.reason, "answer_unreadable", label);
  }
});

test("More messages than fit: the answer names the call for the older ones", async () => {
  const w = world();

  w.state.archive = [
    message("M1", T0 - 5000, OTHER_CHAT),
    message("M2", T0 - 4000),
    message("M3", T0 - 3000),
    message("M4", T0 - 2000)
  ];

  const { structured, text: said } = await w.look({ limit: 3 });

  // The bridge returns the newest three.
  assert.deepEqual(ids(structured), ["M2", "M3", "M4"]);
  assert.equal(structured?.truncated, true);
  assert.equal(structured?.total, 3);
  assert.match(said, /3 messages\./);
  assert.match(said, /only the newest are here/);

  // The older ones are before the oldest message of this answer.
  const since = iso(T0 - FIRST_LOOK_SECONDS);
  const until = iso(T0 - 4000 + 1);

  assert.ok(said.includes(
    `call recent_messages with since ${since}, until ${until} ` +
    `and limit ${MAX_LIMIT}.`
  ));
  assert.deepEqual(structured?.older, { since, until, limit: MAX_LIMIT });

  // The place moves all the same.
  assert.equal(structured?.place_moved, true);
  assert.equal(w.place()?.place, T0 - 2000 - OVERLAP_SECONDS);

  // Not truncated: no such hint.
  const calm = world();

  calm.state.archive = [message("ONE", T0 - 500)];

  const once = await calm.look();

  assert.equal(once.structured?.truncated, false);
  assert.equal(once.structured?.older, null);
  assert.match(once.text, /1 message\./);
  assert.doesNotMatch(once.text, /only the newest|did not fit|than fit/);
});

// The ids that the call suggested for the older messages returns.
function olderIds(
  archive: Message[],
  structured: Record<string, unknown> | null
): string[] {
  const older = structured?.older as Record<string, unknown>;

  return answerFor(archive, older).chats
    .flatMap(chat => chat.messages)
    .map(item => item.id);
}

test("The suggested older call loses nothing in the second of the cut", async () => {
  // Five messages in one second (an album) and one later: the cut of
  // a limit of 3 falls inside that second.
  for (const second of [T0 - 1000, T0 - FIRST_LOOK_SECONDS]) {
    const w = world();
    const album = [1, 2, 3, 4, 5].map(n => message(`ALBUM-${n}`, second));

    w.state.archive = [...album, message("LATER", second + 100)];

    const { structured, text: said } = await w.look({ limit: 3 });
    const older = structured?.older as { since: string; until: string };

    assert.equal(structured?.truncated, true);
    assert.deepEqual(
      [...new Set([
        ...ids(structured),
        ...olderIds(w.state.archive, structured)
      ])].sort(),
      w.state.archive.map(item => item.id).sort()
    );
    assert.ok(Date.parse(older.until) > Date.parse(older.since));
    assert.ok(said.includes(
      `with since ${older.since}, until ${older.until} and limit 500.`
    ));
    assert.match(said, /may come again/);
  }
});

test("The suggested older call asks for the user's own messages when the look did", async () => {
  const w = world();

  w.state.archive = [
    message("MINE-OLD", T0 - 3000, CHAT, true),
    message("THEIRS", T0 - 2000),
    message("MINE-NEW", T0 - 1000, CHAT, true)
  ];

  const { structured, text: said } =
    await w.look({ include_from_me: true, limit: 2 });

  assert.ok(olderIds(w.state.archive, structured).includes("MINE-OLD"));
  assert.equal(
    (structured?.older as Record<string, unknown>).include_from_me,
    true
  );
  assert.match(said, /, limit 500 and include_from_me true\./);
});

// A reader with three messages shown in an answer that was lost.
async function lostAnswer() {
  const w = world();

  w.state.archive = [
    message("a", T0 - 3000),
    message("b", T0 - 2000),
    message("c", T0 - 10)
  ];
  assert.deepEqual(ids((await w.look()).structured), ["a", "b", "c"]);
  w.state.seconds = T0 + 60;

  return w;
}

test("A plain call again after a lost answer keeps what repeat can recover", async () => {
  for (const retries of [1, 2]) {
    const w = await lostAnswer();
    const kept = w.place();

    for (let i = 0; i < retries; i++) {
      assert.deepEqual(ids((await w.look()).structured), []);
    }

    // Nothing new: nothing is written.
    assert.deepEqual(w.place(), kept);

    const again = await w.look({ repeat: true });

    assert.deepEqual(ids(again.structured), ["a", "b", "c"], String(retries));
  }
});

test("An empty look a day later still keeps what repeat can recover", async () => {
  const w = await lostAnswer();

  // The time of the look is noted again, and nothing else changes.
  w.state.seconds = T0 + AT_REFRESH_SECONDS;
  await w.look();
  assert.equal(w.place()?.at, T0 + AT_REFRESH_SECONDS);

  assert.deepEqual(
    ids((await w.look({ repeat: true })).structured),
    ["a", "b", "c"]
  );
});

test("After a look with new messages, repeat starts at that look", async () => {
  const w = await lostAnswer();

  w.state.archive.push(message("d", T0 + 30));
  assert.deepEqual(ids((await w.look()).structured), ["d"]);
  await w.look({ peek: true });
  await w.look();

  // Over the look that showed d and the one before it.
  assert.deepEqual(
    ids((await w.look({ repeat: true })).structured),
    ["a", "b", "c", "d"]
  );
});

// What an assistant gets that follows the answer: the suggested call,
// and, only when the text says so, the calls after it while the
// bridge says truncated.
function follow(
  archive: Message[],
  structured: Record<string, unknown> | null,
  said: string
): string[] {
  let call = { ...(structured?.older as Record<string, unknown>) };
  const since = Date.parse(String(call.since)) / 1000;
  const found: string[] = [];
  const pages = /While that answer says truncated is true/.test(said);

  for (let calls = 0; calls < 20; calls++) {
    const answer = answerFor(archive, call);
    const list = answer.chats.flatMap(chat => chat.messages);

    found.push(...list.map(item => item.id));

    if (!answer.truncated || !pages) return found;

    const before = Date.parse(String(call.until)) / 1000;
    let until = Math.min(...list.map(stamp)) + 1;

    // The same until again: one second off it.
    if (until >= before) until = before - 1;

    if (until <= since) return found;

    call = { ...call, until: iso(until) };
  }

  assert.fail("the paging does not end");
}

// Messages three to a second, in two chats, the last ones at T0 - 100.
function crowd(count: number): Message[] {
  return Array.from({ length: count }, (_, n) => message(
    `C${n}`,
    T0 - 100 - Math.floor((count - 1 - n) / 3),
    n % 2 === 0 ? CHAT : OTHER_CHAT
  ));
}

function missing(archive: Message[], got: string[]): string[] {
  const have = new Set(got);

  return archive.map(item => item.id).filter(id => !have.has(id));
}

test("Following the older call to its end reports every message", async () => {
  const w = world();

  w.state.archive = crowd(1500);

  const { structured, text: said } = await w.look();

  assert.deepEqual(
    missing(w.state.archive, [
      ...ids(structured),
      ...follow(w.state.archive, structured, said)
    ]),
    []
  );
  assert.equal(
    (structured?.older as Record<string, unknown>).limit,
    MAX_LIMIT
  );
  assert.ok(said.includes(
    "While that answer says truncated is true, call again with the " +
    "same arguments, but until set to one second after the oldest " +
    "message in that answer, in any chat. If that would not change " +
    `until, more than ${MAX_LIMIT} messages share one second: take ` +
    "one second off until instead, and tell the user that " +
    "list_messages has the rest of that second. Stop when until is " +
    "not after since."
  ));
});

test("Exactly as many left out as the bridge's default: the older call has them all", async () => {
  const w = world();

  // One message to a second.
  w.state.archive = Array.from(
    { length: 2 * DEFAULT_LIMIT },
    (_, n) => message(`E${n}`, T0 - 1000 + n)
  );

  const { structured } = await w.look();
  const older = structured?.older as Record<string, unknown>;

  assert.equal(ids(structured).length, DEFAULT_LIMIT);
  assert.deepEqual(
    missing(w.state.archive, [
      ...ids(structured),
      ...olderIds(w.state.archive, structured)
    ]),
    []
  );
  assert.equal(answerFor(w.state.archive, older).truncated, false);
});

test("More messages in one second than one answer holds: the paging ends and reaches the older ones", async () => {
  const w = world();
  const before = [1, 2, 3].map(n => message(`BEFORE-${n}`, T0 - 2000 + n));
  const burst = Array.from(
    { length: MAX_LIMIT + 50 },
    (_, n) => message(`B${n}`, T0 - 1000)
  );

  w.state.archive = [...before, ...burst, message("AFTER", T0 - 500)];

  const { structured, text: said } = await w.look();
  const got = [
    ...ids(structured),
    ...follow(w.state.archive, structured, said)
  ];

  // Only messages of the crowded second are out of reach, and no
  // more of them than one answer cannot hold.
  const lost = missing(w.state.archive, got);

  assert.ok(lost.every(id => /^B\d+$/.test(id)), lost.join(" "));
  assert.ok(lost.length <= 50, String(lost.length));
});

test("Messages with no time: the older call says what until to set", async () => {
  for (const fromMe of [false, true]) {
    const w = world();

    w.state.recent = text({
      chats: [{ jid: CHAT, messages: [{ id: "NOTIME" }] }],
      total: 1,
      truncated: true
    });

    const { structured, text: said } =
      await w.look({ include_from_me: fromMe });
    const since = iso(T0 - FIRST_LOOK_SECONDS);

    assert.deepEqual(structured?.older, {
      since,
      until: null,
      limit: MAX_LIMIT,
      ...(fromMe ? { include_from_me: true } : {})
    });
    assert.ok(said.includes(
      `call recent_messages with since ${since}, until set to one ` +
      "second after the time of the oldest message below" +
      (fromMe
        ? `, limit ${MAX_LIMIT} and include_from_me true.`
        : ` and limit ${MAX_LIMIT}.`)
    ), said);
  }
});

test("A stamp before since from the bridge: until is still after since", async () => {
  const w = world();
  const since = T0 - FIRST_LOOK_SECONDS;

  w.state.recent = text({
    chats: [{ jid: CHAT, messages: [message("EARLY", since - 100)] }],
    total: 1,
    truncated: true
  });

  const { structured } = await w.look();

  assert.equal(
    (structured?.older as Record<string, unknown>).until,
    iso(since + 1)
  );
});

test("The fake bridge keeps the contract of the real one", () => {
  const archive = [
    message("FIRST", T0),
    message("MIDDLE", T0 + 1),
    message("LAST", T0 + 2)
  ];
  const got = (args: Record<string, unknown>) =>
    answerFor(archive, args).chats
      .flatMap(chat => chat.messages)
      .map(item => item.id);

  // since is inclusive, until is exclusive.
  assert.deepEqual(
    got({ since: iso(T0), until: iso(T0 + 2) }),
    ["FIRST", "MIDDLE"]
  );

  for (const until of [T0, T0 - 1]) {
    assert.throws(
      () => answerFor(archive, { since: iso(T0), until: iso(until) }),
      /until must be after since/
    );
  }

  // The newest are kept, and at most the bridge's maximum.
  assert.deepEqual(got({ since: iso(T0), limit: 1 }), ["LAST"]);
  assert.equal(answerFor(archive, { since: iso(T0), limit: 1 }).truncated, true);
  assert.equal(
    answerFor(crowd(MAX_LIMIT + 1), {
      since: iso(T0 - 1000),
      limit: MAX_LIMIT + 100
    }).total,
    MAX_LIMIT
  );
});

test("A peek or a cancelled look does not move where repeat starts, and the words say so", async () => {
  for (const kind of ["peek", "cancelled"]) {
    const w = world();

    w.state.archive = [message("A", T0 - 1000)];
    await w.look();
    w.state.archive.push(message("B", T0 + 100));
    w.state.seconds = T0 + 200;
    w.state.cancelled = kind === "cancelled";
    await w.look({ peek: kind === "peek" });
    w.state.cancelled = false;

    const again = await w.look({ repeat: true });

    assert.deepEqual(ids(again.structured), ["A", "B"], kind);
    // Only a first look was noted: no look before it to reach.
    assert.ok(again.text.includes(REPEAT_ONE), kind);
  }

  const rule = /at least your last look that showed new messages/;
  const { repeat } = WHATS_NEW_TOOL.inputSchema.properties;

  for (const words of [WHATS_NEW_TOOL.description, repeat.description]) {
    assert.match(words, rule);
    assert.match(words, /a peek never counts/);
  }
});

test("What was shown does not use up the limit", async () => {
  const w = world();

  w.state.archive = [
    message("S1", T0 - 12),
    message("S2", T0 - 11),
    message("S3", T0 - 10)
  ];
  await w.look();

  // WhatsApp hands over a message late, older than the three that
  // were shown. With a limit of 3 the bridge alone would return those
  // three again and cut this one off.
  w.state.archive.push(message("LATE", T0 - 100));
  w.state.seconds = T0 + HOUR;

  const second = await w.look({ limit: 3 });

  // The bridge is asked for room for the three that were shown.
  assert.equal(w.state.calls.at(-1)?.args.limit, 6);
  assert.deepEqual(ids(second.structured), ["LATE"]);
  assert.equal(second.structured?.truncated, false);

  // With no limit given, the bridge's default and the shown ones.
  w.state.seconds = T0 + 2 * HOUR;
  await w.look();

  assert.equal(w.state.calls.at(-1)?.args.limit, DEFAULT_LIMIT + 4);
});

test("More fresh messages than the limit: the newest, and the rest is not lost", async () => {
  const w = world();

  w.state.archive = [message("S", T0 - 10)];
  await w.look();

  w.state.archive.push(
    message("N1", T0 + 100),
    message("N2", T0 + 110),
    message("N3", T0 + 120)
  );
  w.state.seconds = T0 + HOUR;

  // Asked for 2 and the one shown: the bridge returns N3, N2, N1 of
  // four. Two are shown, the oldest fresh one is left out.
  const second = await w.look({ limit: 2 });

  assert.deepEqual(ids(second.structured), ["N2", "N3"]);
  assert.equal(second.structured?.total, 2);
  assert.equal(second.structured?.truncated, true);
  assert.deepEqual(second.structured?.older, {
    since: iso(T0 - 10 - OVERLAP_SECONDS),
    until: iso(T0 + 111),
    limit: MAX_LIMIT
  });

  // The one left out is at or after the new place and was not noted
  // as shown: the next look shows it.
  w.state.seconds = T0 + 2 * HOUR;

  assert.deepEqual(ids((await w.look()).structured), ["N1"]);
});

test("Cut by the bridge with nothing new in it: said as it is", async () => {
  const w = world();
  const shown = message("SHOWN", T0 - 10);

  w.state.archive = [shown];
  await w.look();

  w.state.seconds = T0 + HOUR;
  // The bridge had more than it could return, and what it returned
  // was shown before.
  w.state.recent = text({
    chats: [{ jid: CHAT, messages: [shown] }],
    total: 1,
    truncated: true
  });

  const second = await w.look();

  assert.deepEqual(ids(second.structured), []);
  assert.equal(second.structured?.truncated, true);
  assert.equal(second.structured?.total, 0);
  assert.doesNotMatch(second.text, /Nothing new\./);
  assert.match(second.text, /newest messages were shown to you before/);

  // What the bridge cut off is older than all it returned, also than
  // a message that was shown before.
  assert.deepEqual(second.structured?.older, {
    since: iso(T0 - 10 - OVERLAP_SECONDS),
    until: iso(T0 - 9),
    limit: MAX_LIMIT
  });
  assert.ok(second.text.includes(
    `call recent_messages with since ${iso(T0 - 10 - OVERLAP_SECONDS)}, ` +
    `until ${iso(T0 - 9)} and limit ${MAX_LIMIT}.`
  ));
});

test("Left out by the limit while a shown message is in the answer: the window still holds what was left out", async () => {
  const w = world();

  w.state.archive = [message("S1", T0 - 12), message("S2", T0 - 11)];
  await w.look();

  w.state.archive.push(message("N1", T0 + 100), message("N2", T0 + 110));
  w.state.seconds = T0 + HOUR;

  // Asked for 1 and the two shown: the bridge returns N2, N1, S2.
  const second = await w.look({ limit: 1 });

  assert.deepEqual(ids(second.structured), ["N2"]);
  assert.equal(second.structured?.truncated, true);
  // N1 was left out. It is before N2, not before S2.
  assert.deepEqual(second.structured?.older, {
    since: iso(T0 - 11 - OVERLAP_SECONDS),
    until: iso(T0 + 111),
    limit: MAX_LIMIT
  });

  w.state.seconds = T0 + 2 * HOUR;

  assert.deepEqual(ids((await w.look()).structured), ["N1"]);
});

test("A smaller limit or another choice in between does not show a message twice", async () => {
  const w = world();

  w.state.archive = [
    message("M1", T0 - 50),
    message("M2", T0 - 40),
    message("M3", T0 - 30),
    message("MINE", T0 - 20, CHAT, true)
  ];

  assert.deepEqual(
    ids((await w.look({ include_from_me: true })).structured),
    ["M1", "M2", "M3", "MINE"]
  );

  // A look without the user's own messages, and with a small limit.
  w.state.archive.push(message("N", T0 + 60));
  w.state.seconds = T0 + HOUR;

  assert.deepEqual(ids((await w.look({ limit: 1 })).structured), ["N"]);

  // Back to the first choice: nothing of before comes again.
  w.state.seconds = T0 + 2 * HOUR;

  assert.deepEqual(
    ids((await w.look({ include_from_me: true })).structured),
    []
  );
});

// A sequence of numbers that is the same in every run.
function numbers(seed: number): () => number {
  let state = seed;

  return () => {
    state = (state + 0x6d2b79f5) | 0;

    let value = Math.imul(state ^ (state >>> 15), 1 | state);

    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;

    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

test("Many random days: every message reaches every reader, none without end", async () => {
  for (let seed = 1; seed <= 60; seed++) {
    const random = numbers(seed);
    const pick = (n: number) => Math.floor(random() * n);

    class Flaky extends MemoryWhatsNewStore {
      override get persistent(): boolean {
        return true;
      }

      override set(scope: string, reader: string, place: Place): void {
        super.set(scope, reader, place);

        if (random() < 0.2) {
          throw Object.assign(new Error("disk"), { code: "EIO" });
        }
      }
    }

    // Two faults are tried, one in each run: a clock of the host
    // that is wrong by up to five minutes either way, or stamps that
    // lie ahead of the true time (then the host clock is at most 100
    // seconds ahead). Both at once is the case the document names as
    // not covered: nothing then tells what the time is.
    const stampsAhead = seed % 2 === 0;

    const w = world(new Flaky());
    const readers = ["claude", "muse"];
    const shown = new Map(readers.map(name => [name, new Map<string, number>()]));

    // The time of WhatsApp. The clock of the host is off by a skew
    // that changes.
    let real = T0;
    let skew = 0;
    let made = 0;

    const lookAs = async (reader: string) => {
      w.state.seconds = real + skew;

      const answer = await w.look({ reader });

      if (answer.result.isError === true) return;

      for (const id of ids(answer.structured)) {
        const counts = shown.get(reader)!;

        counts.set(id, (counts.get(id) ?? 0) + 1);
      }
    };

    // Each reader has looked once before the first message.
    for (const reader of readers) await lookAs(reader);

    for (let step = 0; step < 80; step++) {
      const event = pick(10);

      real += 1 + pick(400);

      if (event < 5) {
        // A message. WhatsApp may hand it over late: its stamp is up
        // to 110 seconds old. Or its stamp is ahead of time.
        const late = pick(4) === 0 ? pick(110) : 0;
        const ahead = stampsAhead && pick(12) === 0 ? pick(900) : 0;

        w.state.archive.push(message(
          `M${made++}`,
          real - late + ahead,
          pick(2) === 0 ? CHAT : OTHER_CHAT
        ));
      } else if (event < 8) {
        await lookAs(readers[pick(2)]!);
      } else if (event === 8) {
        // The clock of the host is set, by up to five minutes.
        skew = stampsAhead ? pick(400) - 300 : pick(600) - 300;
      } else {
        // A caller that hangs up, and one that looks at the same time
        // as another.
        w.state.cancelled = true;
        await lookAs(readers[pick(2)]!);
        w.state.cancelled = false;

        w.state.duringRead = async () => { await lookAs(readers[0]!); };
        await lookAs(readers[1]!);
      }
    }

    // A last look, after every stamp has passed.
    real += 2000;

    for (const reader of readers) {
      await lookAs(reader);
      await lookAs(reader);
    }

    for (const reader of readers) {
      const counts = shown.get(reader)!;

      for (let index = 0; index < made; index++) {
        assert.ok(
          counts.has(`M${index}`),
          `seed ${seed}: M${index} never reached ${reader}`
        );
      }

      // Twice at most: a look whose caller had gone, or two looks at
      // once, show a message again. Never look after look.
      for (const [id, count] of counts) {
        assert.ok(
          count <= 4,
          `seed ${seed}: ${id} shown ${count} times to ${reader}`
        );
      }
    }
  }
});

test("The bridge's structured answer is used when it gives one", async () => {
  const w = world();
  const list = answerFor([message("S", T0 - 900)], {
    since: iso(T0 - FIRST_LOOK_SECONDS)
  });

  w.state.recent = {
    content: [{ type: "text", text: "ignored when structured" }],
    structuredContent: list
  };

  const { result, structured, text: said } = await w.look();

  assert.deepEqual(ids(structured), ["S"]);
  assert.ok(!said.includes("ignored when structured"));

  // The answer is a summary and then the list as JSON.
  assert.equal(result.content.length, 2);
  assert.deepEqual(result.content[1], {
    type: "text",
    text: JSON.stringify(list)
  });
  assert.deepEqual(structured?.messages, list);
});

test("include_from_me and limit go to the bridge; nothing else does", async () => {
  const w = world();

  w.state.archive = [
    message("THEIRS", T0 - 900),
    message("MINE", T0 - 800, CHAT, true)
  ];

  const mine = await w.look({
    include_from_me: true,
    limit: 500,
    reader: "x"
  });

  assert.deepEqual(w.state.calls[1], {
    name: "recent_messages",
    args: {
      since: iso(T0 - FIRST_LOOK_SECONDS),
      include_from_me: true,
      limit: 500
    }
  });
  assert.deepEqual(ids(mine.structured), ["MINE", "THEIRS"]);

  const plain = world();

  plain.state.archive = w.state.archive;

  const theirs = await plain.look({
    include_from_me: false,
    peek: false,
    limit: 1
  });

  assert.deepEqual(plain.state.calls[1]?.args, {
    since: iso(T0 - FIRST_LOOK_SECONDS),
    limit: 1
  });
  assert.deepEqual(ids(theirs.structured), ["THEIRS"]);
});

test("Bad arguments are refused before any bridge call", async () => {
  for (const args of [
    { since: "2026-01-01T00:00:00Z" },
    { chat_jid: "1@s.whatsapp.net" },
    { reader: "" },
    { reader: "has space" },
    { reader: "-lead" },
    { reader: "a/b" },
    { reader: "../x" },
    { reader: "x".repeat(33) },
    { reader: 7 },
    { reader: ["claude"] },
    { peek: "true" },
    { peek: 1 },
    { repeat: "yes" },
    { include_from_me: "no" },
    { limit: 0 },
    { limit: 501 },
    { limit: 1.5 },
    { limit: "10" },
    { limit: -1 }
  ] as Record<string, unknown>[]) {
    const w = world();
    const { value: refused, events } = await captureLogs(() => w.look(args));

    assert.equal(refused.result.isError, true, JSON.stringify(args));
    assert.deepEqual(w.state.calls, [], JSON.stringify(args));
    assert.deepEqual(w.store.readers("friend-a"), []);
    assert.equal(events[0]?.reason, "invalid_arguments");
  }
});

test("null for an argument is the same as leaving it out", async () => {
  const w = world();

  const { result, structured } = await w.look({
    reader: null,
    peek: null,
    repeat: null,
    include_from_me: null,
    limit: null
  });

  assert.notEqual(result.isError, true);
  assert.equal(structured?.reader, "default");
  assert.equal(structured?.place_moved, true);
  assert.deepEqual(w.state.calls[1]?.args, {
    since: iso(T0 - FIRST_LOOK_SECONDS)
  });
});

test("Each reader has its own place; a reader name ignores case", async () => {
  const w = world();

  w.state.archive = [message("A", T0 - 900)];
  await w.look({ reader: "claude" });

  w.state.archive.push(message("B", T0 + 600));
  w.state.seconds = T0 + HOUR;

  const muse = await w.look({ reader: "muse" });

  // Claude has seen A. Muse gets its own first look, with A.
  assert.equal(muse.structured?.first_look, true);
  assert.deepEqual(ids(muse.structured), ["A", "B"]);

  w.state.seconds = T0 + 2 * HOUR;

  const claude = await w.look({ reader: "Claude" });

  assert.equal(claude.structured?.reader, "claude");
  assert.equal(claude.structured?.first_look, false);
  assert.deepEqual(ids(claude.structured), ["B"]);

  assert.deepEqual(w.store.readers("friend-a"), ["claude", "muse"]);
});

test("The same reader name in two accounts is two places", async () => {
  const w = world();

  w.state.archive = [message("A", T0 - 900)];
  await w.look({ reader: "claude" }, "friend-a");

  w.state.seconds = T0 + HOUR;

  const other = await w.look({ reader: "claude" }, "friend-b");

  assert.equal(other.structured?.first_look, true);
  assert.deepEqual(ids(other.structured), ["A"]);
  assert.equal(w.place("claude", "friend-a")?.at, T0);
  assert.equal(w.place("claude", "friend-b")?.at, T0 + HOUR);
});

test("An account has at most 16 readers", async () => {
  assert.equal(MAX_READERS, 16);

  const w = world();

  for (let i = 0; i < MAX_READERS; i++) {
    const made = await w.look({ reader: `agent-${i}` });

    assert.notEqual(made.result.isError, true);
  }

  const calls = w.state.calls.length;
  const { value: refused, events } =
    await captureLogs(() => w.look({ reader: "one-more" }));

  assert.equal(refused.result.isError, true);
  assert.match(refused.text, /already has 16 readers/);
  assert.match(refused.text, /agent-0, agent-1, /);
  assert.equal(w.state.calls.length, calls, "no bridge call");
  assert.equal(w.place("one-more"), null);
  assert.equal(events[0]?.reason, "too_many_readers");

  // A look that keeps no place needs no slot.
  const peeked = await w.look({ reader: "one-more", peek: true });

  assert.notEqual(peeked.result.isError, true);
  assert.equal(w.store.readers("friend-a").length, MAX_READERS);

  // A known reader still works, and another account is not affected.
  assert.notEqual(
    (await w.look({ reader: "agent-3" })).result.isError,
    true
  );
  assert.notEqual(
    (await w.look({ reader: "one-more" }, "friend-b")).result.isError,
    true
  );
});

test("New readers that come at once do not pass the limit", async () => {
  const w = world();

  for (let i = 0; i < MAX_READERS - 1; i++) {
    await w.look({ reader: `agent-${i}` });
  }

  w.state.archive = [message("A", T0 - 900)];

  // Three new readers while one slot is free. Each passes the first
  // check before any of them has written.
  let second: Awaited<ReturnType<typeof w.look>> | null = null;
  let third: Awaited<ReturnType<typeof w.look>> | null = null;

  w.state.duringRead = async () => {
    w.state.duringRead = async () => {
      third = await w.look({ reader: "new-3" });
    };

    second = await w.look({ reader: "new-2" });
  };

  const first = await w.look({ reader: "new-1" });

  assert.equal(w.store.readers("friend-a").length, MAX_READERS);

  const kept = [first, second!, third!]
    .filter(look => look.structured?.place_moved === true);
  const notKept = [first, second!, third!]
    .filter(look => look.structured?.place_moved === false);

  assert.equal(kept.length, 1);
  assert.equal(notKept.length, 2);

  // Those without a slot still got the messages, and are told.
  for (const look of notKept) {
    assert.notEqual(look.result.isError, true);
    assert.deepEqual(ids(look.structured), ["A"]);
    assert.match(look.text, /Your place was not kept: this account already has 16 readers/);
  }
});

test("A reader that did not look for 30 days gives up its slot", async () => {
  const w = world();

  // agent-0 looks first, the others a day later.
  await w.look({ reader: "agent-0" });

  w.state.seconds = T0 + 86400;

  for (let i = 1; i < MAX_READERS; i++) {
    await w.look({ reader: `agent-${i}` });
  }

  // Exactly 30 days after agent-0: not yet.
  w.state.seconds = T0 + READER_IDLE_SECONDS;

  assert.equal(
    (await w.look({ reader: "newcomer" })).result.isError,
    true
  );
  assert.ok(w.store.readers("friend-a").includes("agent-0"));

  w.state.seconds = T0 + READER_IDLE_SECONDS + 1;

  const taken = await w.look({ reader: "newcomer" });

  assert.notEqual(taken.result.isError, true);
  assert.equal(taken.structured?.place_moved, true);
  assert.match(taken.text, /The reader "agent-0" had not looked for 30 days/);
  assert.equal(w.place("agent-0"), null);
  assert.equal(w.store.readers("friend-a").length, MAX_READERS);
  assert.ok(w.store.readers("friend-a").includes("newcomer"));

  // The others looked 29 days ago: the next newcomer is refused.
  assert.equal(
    (await w.look({ reader: "another" })).result.isError,
    true
  );
});

test("A reader that looks while a newcomer waits keeps its slot", async () => {
  const w = world();

  await w.look({ reader: "agent-0" });

  w.state.seconds = T0 + 86400;

  for (let i = 1; i < MAX_READERS; i++) {
    await w.look({ reader: `agent-${i}` });
  }

  w.state.seconds = T0 + READER_IDLE_SECONDS + 1;

  // agent-0 was idle when the newcomer asked. It looks before the
  // newcomer's answer is ready.
  w.state.duringRead = async () => {
    await w.look({ reader: "agent-0" });
  };

  const newcomer = await w.look({ reader: "newcomer" });

  assert.equal(newcomer.structured?.place_moved, false);
  assert.match(newcomer.text, /Your place was not kept/);
  assert.notEqual(w.place("agent-0"), null);
  assert.equal(w.place("agent-0")?.at, T0 + READER_IDLE_SECONDS + 1);
  assert.equal(w.place("newcomer"), null);
  assert.equal(w.store.readers("friend-a").length, MAX_READERS);
});

test("A caller that has gone moves no place", async () => {
  const w = world();

  w.state.archive = [message("A", T0 - 900)];
  await w.look();

  const record = w.place();

  w.state.archive.push(message("B", T0 + 600));
  w.state.seconds = T0 + HOUR;
  w.state.cancelled = true;

  const { value: gone, events } = await captureLogs(() => w.look());

  assert.equal(gone.structured?.place_moved, false);
  assert.match(gone.text, /Your place was not moved\./);
  assert.doesNotMatch(gone.text, /peek/);
  assert.deepEqual(w.place(), record);
  assert.equal(events[0]?.cancelled, true);
  assert.equal(events[0]?.placeMoved, false);

  // The call that comes after it gets what the lost answer had.
  w.state.cancelled = false;
  w.state.seconds = T0 + 2 * HOUR;

  assert.deepEqual(ids((await w.look()).structured), ["B"]);
});

class FailingStore extends MemoryWhatsNewStore {
  failSet = true;
  failRemove = false;

  override get persistent(): boolean {
    return true;
  }

  override set(scope: string, reader: string, place: Place): void {
    super.set(scope, reader, place);

    if (this.failSet) {
      throw Object.assign(new Error("read-only file system"), {
        code: "EROFS"
      });
    }
  }

  override remove(scope: string, reader: string): void {
    super.remove(scope, reader);

    if (this.failRemove) {
      throw Object.assign(new Error("no space"), { code: "ENOSPC" });
    }
  }
}

test("The place cannot be saved: the look still answers and says so", async () => {
  const w = world(new FailingStore());

  w.state.archive = [message("A", T0 - 900)];

  const { value, events } = await captureLogs(() => w.look());

  assert.notEqual(value.result.isError, true);
  assert.deepEqual(ids(value.structured), ["A"]);
  assert.equal(value.structured?.place_saved, false);
  assert.equal(value.structured?.place_moved, true);
  assert.match(value.text, /could not be saved to disk/);
  assert.match(value.text, /goes back to its last saved place, or to a first look/);
  assert.deepEqual(events[0], {
    event: "whats_new_state_write_failed",
    requestId: null,
    code: "EROFS"
  });

  // It is kept in memory: the next look goes on from it.
  w.state.seconds = T0 + HOUR;

  assert.deepEqual(ids((await w.look()).structured), []);

  // A store that saves: no such words, and the answer says saved.
  const saving = new FailingStore();

  saving.failSet = false;

  const fine = await world(saving).look();

  assert.equal(fine.structured?.place_saved, true);
  assert.doesNotMatch(fine.text, /could not be saved/);
});

test("Giving up a slot fails to save: the new place is kept all the same", async () => {
  const store = new FailingStore();

  store.failSet = false;

  const w = world(store);

  await w.look({ reader: "agent-0" });

  w.state.seconds = T0 + 86400;

  for (let i = 1; i < MAX_READERS; i++) {
    await w.look({ reader: `agent-${i}` });
  }

  w.state.seconds = T0 + READER_IDLE_SECONDS + 1;
  store.failRemove = true;

  const { value, events } =
    await captureLogs(() => w.look({ reader: "newcomer" }));

  assert.equal(value.structured?.place_moved, true);
  assert.equal(value.structured?.place_saved, false);
  assert.notEqual(w.place("newcomer"), null);
  assert.equal(events[0]?.event, "whats_new_state_write_failed");
  assert.equal(events[0]?.code, "ENOSPC");
});

test("After a start that lost the saved places, the first look says so", async () => {
  class LostStore extends MemoryWhatsNewStore {
    override get placesLost(): boolean {
      return true;
    }
  }

  const w = world(new LostStore());
  const first = await w.look();

  assert.equal(first.structured?.places_lost, true);
  assert.match(first.text, /saved places could not be read when the server started/);
  assert.doesNotMatch(first.text, /\(first look: the last 24 hours\)/);

  // Only the first look of a reader.
  w.state.seconds = T0 + HOUR;

  const second = await w.look();

  assert.equal(second.structured?.places_lost, false);
  assert.doesNotMatch(second.text, /could not be read when the server/);
});

test("A look writes one log line with the reader and no message text", async () => {
  const w = world();

  w.state.archive = [message("SECRET-ID", T0 - 30)];

  const { lines, events } = await captureLogs(() => w.look({ reader: "Muse" }));

  assert.deepEqual(events, [{
    event: "whats_new",
    // No request is open in this test.
    requestId: null,
    reader: "muse",
    firstLook: true,
    repeated: false,
    placeMoved: true,
    truncated: false
  }]);

  const all = lines.join("\n");

  assert.ok(!all.includes("SECRET-ID"));
  assert.ok(!all.includes("99900000001"));
  assert.ok(!all.includes("text of"));
});

test("The tool is described as it is", () => {
  assert.equal(WHATS_NEW_TOOL.name, "whats_new");
  assert.match(WHATS_NEW_TOOL.description, /No message is marked as read/);
  assert.match(WHATS_NEW_TOOL.description, /reader/);
  assert.match(WHATS_NEW_TOOL.description, /repeat true/);
  assert.match(WHATS_NEW_TOOL.description, /unless peek is true/);
  assert.equal(WHATS_NEW_TOOL.inputSchema.additionalProperties, false);
  assert.deepEqual(
    Object.keys(WHATS_NEW_TOOL.inputSchema.properties).sort(),
    ["include_from_me", "limit", "peek", "reader", "repeat"]
  );
  // docs/CONFIGURATION.md section 2.5 says why.
  assert.deepEqual(WHATS_NEW_TOOL.annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false
  });
});

// --------------------------------------------------- the state file

// ------------------------------------------ what is remembered

test("Only the hashes that can still match are kept, so a busy account is not asked for more and more", async () => {
  const w = world();
  const got: string[] = [];

  for (let round = 0; round < 8; round++) {
    // 100 new messages, two a second, ten minutes after the last.
    const start = T0 + round * 600;

    w.state.archive.push(...Array.from({ length: 100 }, (_, n) =>
      message(`R${round}-${n}`, start + Math.floor(n / 2))));
    w.state.seconds = start + 60;

    got.push(...ids((await w.look()).structured));

    assert.equal(w.place()?.seen.length, 100, `round ${round}`);
  }

  // Each message once: none twice, none missed.
  assert.deepEqual(
    [...got].sort(), w.state.archive.map(item => item.id).sort()
  );

  const limits = w.state.calls
    .filter(call => call.name === "recent_messages")
    .map(call => call.args.limit ?? DEFAULT_LIMIT);

  assert.equal(Math.max(...limits as number[]), DEFAULT_LIMIT + 100);
});

test("A message at the very second of the place is still remembered", async () => {
  const w = world();

  w.state.archive = [
    message("AT", T0 - OVERLAP_SECONDS - 10),
    message("BEFORE", T0 - OVERLAP_SECONDS - 11),
    message("NEWEST", T0 - 10)
  ];
  await w.look();

  assert.equal(w.place()?.place, T0 - 10 - OVERLAP_SECONDS);
  assert.deepEqual(
    [...(w.place()?.seen ?? [])].sort(),
    [hash("AT"), hash("NEWEST")].sort()
  );
  assert.deepEqual(ids((await w.look()).structured), []);
});

test("A state file written without the times of the hashes loads, shows nothing twice and shrinks", async () => {
  const directory = temporaryDirectory();

  try {
    // As the version before wrote it: every hash ever shown, and the
    // place 120 seconds before the newest message.
    const newest = T0 - 3000;
    const old = Array.from({ length: 400 }, (_, n) =>
      message(`OLD${n}`, newest - 4000 + n));
    const last = message("LAST", newest);

    writeFileSync(join(directory, STATE_FILE), JSON.stringify({
      version: 1,
      marks: {
        "friend-a": {
          default: {
            place: newest - OVERLAP_SECONDS,
            previous: newest - 5000,
            at: newest + 5,
            seen: [...old.map(item => hash(item.id)), hash("LAST")]
          }
        }
      }
    }) + "\n");

    const w = world(new FileWhatsNewStore(directory));

    w.state.archive = [...old, last];

    // Nothing new: the one that can still match stays and is not
    // shown again.
    assert.deepEqual(ids((await w.look()).structured), []);

    w.state.archive.push(message("NEW", T0 - 10));
    assert.deepEqual(ids((await w.look()).structured), ["NEW"]);
    assert.deepEqual(w.place()?.seen, [hash("NEW")]);

    // And after a restart it asks for one more only.
    const again = world(new FileWhatsNewStore(directory));

    again.state.archive = w.state.archive;
    assert.deepEqual(ids((await again.look()).structured), []);
    assert.equal(
      again.state.calls.at(-1)?.args.limit, DEFAULT_LIMIT + 1
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("A hash of an old state file whose message is in the answer takes the message's time", async () => {
  const store = new MemoryWhatsNewStore();

  // Stamped ahead of the clock of the host, and shown once already.
  store.set("friend-a", "default", {
    place: T0 - 1000,
    previous: T0 - 2000,
    at: T0 - 900,
    seen: [hash("AHEAD")]
  });

  const w = world(store);

  w.state.archive = [
    message("AHEAD", T0 + 5000),
    message("NEW", T0 - 10)
  ];

  assert.deepEqual(ids((await w.look()).structured), ["NEW"]);
  w.state.seconds = T0 + 600;
  w.state.archive.push(message("LATER", T0 + 500));
  assert.deepEqual(ids((await w.look()).structured), ["LATER"]);
});

test("A hash of an old state file whose message is not in the answer stays while it can match", async () => {
  const store = new MemoryWhatsNewStore();

  // The person's own message, shown by a look that asked for them.
  store.set("friend-a", "default", {
    place: T0 - 1000,
    previous: T0 - 2000,
    at: T0 - 870,
    seen: [hash("MINE")]
  });

  const w = world(store);

  w.state.archive = [message("MINE", T0 - 880, CHAT, true)];

  // A look without them does not see it, and keeps its hash.
  assert.deepEqual(ids((await w.look()).structured), []);
  assert.deepEqual(w.place()?.seen, [hash("MINE")]);
  assert.deepEqual(
    ids((await w.look({ include_from_me: true })).structured), []
  );
});

// An old state file: the place P, the time of the last look, and the
// hash of the person's own message, which a look without them does
// not get from the bridge. After a look that moves the place, a look
// with them must still leave it out.
for (const [name, at, mine, newest] of [
  // The estimate is later than the place.
  ["shortly after the last look", 130, 50, 160],
  // A later quiet look: the message was stamped ahead of the clock.
  ["after later quiet looks", 500, 300, 400],
  // The clock ran ahead once: the time of the look is before the place.
  ["after a clock that was set right", -1000, 50, 160]
] as const) {
  test(`An old hash is not dropped too early: ${name}`, async () => {
    const P = T0 - 1000;
    const store = new MemoryWhatsNewStore();

    store.set("friend-a", "default", {
      place: P,
      previous: P - 1000,
      at: P + at,
      seen: [hash("MINE")]
    });

    const w = world(store);

    w.state.archive = [
      message("MINE", P + mine, CHAT, true),
      message("NEW", P + newest)
    ];

    assert.deepEqual(ids((await w.look()).structured), ["NEW"]);
    assert.equal(w.place()?.place, P + newest - OVERLAP_SECONDS);
    assert.deepEqual(
      ids((await w.look({ include_from_me: true })).structured), []
    );
  });
}

test("An old hash whose message is in the answer and before the new place is dropped", async () => {
  const store = new MemoryWhatsNewStore();

  // The estimate (the time of the last look) is after the new place,
  // the message itself is before it.
  store.set("friend-a", "default", {
    place: T0 - 1000,
    previous: T0 - 2000,
    at: T0 - 50,
    seen: [hash("OLD")]
  });

  const w = world(store);

  w.state.archive = [message("OLD", T0 - 990), message("NEW", T0 - 10)];

  assert.deepEqual(ids((await w.look()).structured), ["NEW"]);
  assert.deepEqual(w.place()?.seen, [hash("NEW")]);
});

test("A hash one second before the place is dropped", async () => {
  const w = world();

  w.state.archive = [message("A", T0 - 500)];
  await w.look();
  assert.deepEqual(w.place()?.seen, [hash("A")]);

  // The new place is one second after A.
  w.state.archive.push(message("B", T0 - 499 + OVERLAP_SECONDS));
  await w.look();

  assert.equal(w.place()?.place, T0 - 499);
  assert.deepEqual(w.place()?.seen, [hash("B")]);
});

test("A look with nothing new writes the times of an old state file once", async () => {
  const directory = temporaryDirectory();

  try {
    const old = {
      place: T0 - 1000,
      previous: T0 - 2000,
      at: T0 - 900,
      seen: [hash("KEPT")]
    };

    writeFileSync(join(directory, STATE_FILE), JSON.stringify({
      version: 1,
      marks: { "friend-a": { default: old } }
    }) + "\n");

    const w = world(new FileWhatsNewStore(directory));

    await w.look();

    assert.deepEqual(stored(directory), {
      version: 1,
      marks: {
        "friend-a": {
          // Written, so the time of the look is noted too.
          default: { ...old, at: T0, times: [T0 - 1000 + OVERLAP_SECONDS] }
        }
      }
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("The times of the hashes are saved; a list of times that does not fit is not used and loses nothing", async () => {
  const directory = temporaryDirectory();

  try {
    const first = world(new FileWhatsNewStore(directory));

    first.state.archive = [message("A", T0 - 30)];
    await first.look();

    const saved = new FileWhatsNewStore(directory);

    assert.deepEqual(saved.get("friend-a", "default")?.times, [T0 - 30]);

    for (const times of [[], [1, 2], ["x"], [-1], "no"]) {
      writeFileSync(join(directory, STATE_FILE), JSON.stringify({
        version: 1,
        marks: {
          "friend-a": {
            default: { ...GOOD, seen: ["abcdef0123456789"], times }
          }
        }
      }));

      const read = await captureLogs(async () =>
        new FileWhatsNewStore(directory));

      assert.deepEqual(
        read.value.get("friend-a", "default"),
        { ...GOOD, seen: ["abcdef0123456789"] },
        JSON.stringify(times)
      );
      assert.deepEqual(read.lines, []);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function temporaryDirectory(): string {
  return mkdtempSync(join(tmpdir(), "whatthebridge-whats-new-"));
}

function stored(directory: string): unknown {
  return JSON.parse(readFileSync(join(directory, STATE_FILE), "utf8"));
}

// The names of the files set aside in a directory.
function setAside(directory: string): string[] {
  return readdirSync(directory)
    .filter(name => /^whats-new\.json\.unreadable-[0-9]+$/.test(name));
}

const GOOD: Place = { place: 100, previous: 50, at: 110, seen: [] };

test("Places written to a state directory survive a restart", async () => {
  const directory = temporaryDirectory();

  try {
    const first = world(new FileWhatsNewStore(directory));

    first.state.archive = [message("SECRET-ID", T0 - 30)];

    const looked = await first.look({ reader: "claude" });

    assert.equal(looked.structured?.place_saved, true);

    await first.look({ reader: "muse" }, "friend-b");

    const path = join(directory, STATE_FILE);
    const content = readFileSync(path, "utf8");
    const mark = {
      place: T0 - 30 - OVERLAP_SECONDS,
      previous: T0 - FIRST_LOOK_SECONDS,
      at: T0,
      seen: [hash("SECRET-ID")],
      times: [T0 - 30]
    };

    assert.deepEqual(JSON.parse(content), {
      version: 1,
      marks: {
        "friend-a": { claude: mark },
        "friend-b": { muse: mark }
      }
    });

    // Names, times and hashes only.
    assert.ok(!content.includes("SECRET-ID"));
    assert.ok(!content.includes("99900000001"));
    assert.ok(!content.includes("text of"));

    assert.equal(statSync(path).mode & 0o777, 0o600);
    // No temporary file is left.
    assert.deepEqual(readdirSync(directory), [STATE_FILE]);

    // A new process.
    const store = new FileWhatsNewStore(directory);

    assert.equal(store.placesLost, false);
    assert.equal(store.persistent, true);

    const second = world(store);

    second.state.archive = [
      ...first.state.archive,
      message("AFTER", T0 + 600)
    ];
    second.state.seconds = T0 + HOUR;

    const next = await second.look({ reader: "claude" });

    assert.equal(next.structured?.first_look, false);
    // What was shown before the restart is not shown again.
    assert.deepEqual(ids(next.structured), ["AFTER"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("A look that changes nothing writes nothing", async () => {
  const directory = temporaryDirectory();

  try {
    const store = new FileWhatsNewStore(directory);

    store.set("friend-a", "claude", GOOD);

    const before = statSync(join(directory, STATE_FILE)).ino;

    store.set("friend-a", "claude", GOOD);
    new FileWhatsNewStore(directory).set("friend-a", "claude", GOOD);

    assert.equal(statSync(join(directory, STATE_FILE)).ino, before);

    store.set("friend-a", "claude", { ...GOOD, place: 101 });

    assert.notEqual(statSync(join(directory, STATE_FILE)).ino, before);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("The start check passes for a directory that can be written, and touches no place", () => {
  const directory = temporaryDirectory();

  try {
    new FileWhatsNewStore(directory).probe();

    // Nothing is left behind, and no state file is made.
    assert.deepEqual(readdirSync(directory), []);

    const store = new FileWhatsNewStore(directory);

    store.set("friend-a", "claude", GOOD);

    const before = readFileSync(join(directory, STATE_FILE), "utf8");
    const ino = statSync(join(directory, STATE_FILE)).ino;

    new FileWhatsNewStore(directory).probe();

    assert.equal(readFileSync(join(directory, STATE_FILE), "utf8"), before);
    assert.equal(statSync(join(directory, STATE_FILE)).ino, ino);
    assert.deepEqual(readdirSync(directory), [STATE_FILE]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("A state directory that is missing is not made; the start check fails", () => {
  const parent = temporaryDirectory();
  const directory = join(parent, "state", "gateway");

  try {
    const store = new FileWhatsNewStore(directory);

    assert.throws(() => store.probe(), { code: "ENOENT" });
    assert.throws(() => store.set("friend-a", "claude", GOOD), {
      code: "ENOENT"
    });

    // A mistyped path must not become a new directory.
    assert.equal(existsSync(join(parent, "state")), false);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("A state directory that is a file fails the start check", () => {
  const parent = temporaryDirectory();

  try {
    const blocked = join(parent, "state");

    writeFileSync(blocked, "a file, not a directory");

    assert.throws(
      () => new FileWhatsNewStore(blocked).probe(),
      { code: "ENOTDIR" }
    );
    assert.equal(readFileSync(blocked, "utf8"), "a file, not a directory");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("A save that fails leaves no temporary file and keeps the place in memory", () => {
  const directory = temporaryDirectory();

  try {
    // A directory stands where the state file should be.
    mkdirSync(join(directory, STATE_FILE));

    const store = new FileWhatsNewStore(directory);

    assert.throws(() => store.set("friend-a", "claude", GOOD));
    assert.deepEqual(readdirSync(directory), [STATE_FILE]);
    assert.deepEqual(store.get("friend-a", "claude"), GOOD);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("A state file that is not ours is moved aside, not destroyed", async () => {
  for (const content of [
    "not json",
    "null",
    "[]",
    JSON.stringify({ version: 2, marks: { personal: { muse: GOOD } } }),
    JSON.stringify({ version: 1 }),
    JSON.stringify({ version: 1, marks: [] })
  ]) {
    const directory = temporaryDirectory();

    try {
      writeFileSync(join(directory, STATE_FILE), content);

      const { value: store, events } = await captureLogs(
        async () => new FileWhatsNewStore(directory)
      );

      const kept = setAside(directory);

      assert.equal(kept.length, 1, content);
      assert.deepEqual(store.readers("personal"), [], content);
      assert.equal(store.placesLost, true, content);
      assert.deepEqual(events, [{
        event: "whats_new_state_unreadable",
        reason: "invalid_content",
        keptAs: kept[0]
      }], content);

      // The file of the other kind is kept, whole.
      assert.equal(readFileSync(join(directory, kept[0]!), "utf8"), content);
      assert.equal(existsSync(join(directory, STATE_FILE)), false);

      // The start check and the next save leave it alone.
      store.probe();
      store.set("friend-a", "claude", GOOD);

      assert.deepEqual(stored(directory), {
        version: 1,
        marks: { "friend-a": { claude: GOOD } }
      });
      assert.equal(readFileSync(join(directory, kept[0]!), "utf8"), content);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test("A bad entry in the state file is left out; the others are kept, and the file is copied aside", async () => {
  const bad: [string, unknown][] = [
    ["Bad Name", GOOD],
    ["no-seen", { place: 1, previous: 1, at: 1 }],
    ["fraction", { ...GOOD, place: 1.5 }],
    ["negative", { ...GOOD, previous: -5 }],
    ["text-time", { ...GOOD, at: "soon" }],
    // Not a time: no date can be made of it.
    ["too-large", { ...GOOD, place: 9000000000000000 }],
    ["bad-hash", { ...GOOD, seen: ["XYZ"] }],
    ["seen-text", { ...GOOD, seen: "abcdef0123456789" }],
    ["number", 42],
    ["nothing", null]
  ];

  const directory = temporaryDirectory();

  try {
    const original = JSON.stringify({
      version: 1,
      marks: {
        "friend-a": {
          good: { ...GOOD, seen: ["abcdef0123456789"] },
          ...Object.fromEntries(bad)
        },
        "../etc": { claude: GOOD },
        "friend-b": null,
        "friend-c": { muse: GOOD }
      }
    });

    writeFileSync(join(directory, STATE_FILE), original);

    const { value: store, events } = await captureLogs(
      async () => new FileWhatsNewStore(directory)
    );

    const kept = setAside(directory);

    assert.equal(kept.length, 1);
    assert.deepEqual(store.readers("friend-a"), ["good"]);
    assert.deepEqual(store.get("friend-a", "good"), {
      ...GOOD,
      seen: ["abcdef0123456789"]
    });
    assert.deepEqual(store.readers("friend-c"), ["muse"]);
    assert.deepEqual(store.readers("../etc"), []);
    assert.equal(store.placesLost, true);
    assert.deepEqual(events, [{
      event: "whats_new_state_unreadable",
      reason: "invalid_entries",
      dropped: bad.length + 2,
      keptAs: kept[0]
    }]);

    // The file as it was: in its place, and as a copy.
    assert.equal(readFileSync(join(directory, STATE_FILE), "utf8"), original);
    assert.equal(readFileSync(join(directory, kept[0]!), "utf8"), original);

    // The first save writes the good entries. The copy stays.
    store.set("friend-a", "claude", GOOD);

    assert.deepEqual(stored(directory), {
      version: 1,
      marks: {
        "friend-a": {
          good: { ...GOOD, seen: ["abcdef0123456789"] },
          claude: GOOD
        },
        "friend-c": { muse: GOOD }
      }
    });
    assert.equal(readFileSync(join(directory, kept[0]!), "utf8"), original);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("A good state file is loaded without a word", async () => {
  const directory = temporaryDirectory();

  try {
    writeFileSync(
      join(directory, STATE_FILE),
      JSON.stringify({ version: 1, marks: { personal: { muse: GOOD } } })
    );

    const { value: store, lines } = await captureLogs(
      async () => new FileWhatsNewStore(directory)
    );

    assert.deepEqual(store.get("personal", "muse"), GOOD);
    assert.equal(store.placesLost, false);
    assert.deepEqual(lines, []);
    assert.deepEqual(setAside(directory), []);

    // What the store hands out is a copy.
    store.get("personal", "muse")!.seen.push("0000000000000000");

    assert.deepEqual(store.get("personal", "muse"), GOOD);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("A state file that cannot be opened is left as it is, and the start check fails", {
  // The super user can read every file.
  skip: process.getuid?.() === 0
}, async () => {
  const directory = temporaryDirectory();
  const path = join(directory, STATE_FILE);
  const original =
    JSON.stringify({ version: 1, marks: { personal: { muse: GOOD } } });

  try {
    writeFileSync(path, original);
    chmodSync(path, 0o000);

    const { value: store, events } = await captureLogs(
      async () => new FileWhatsNewStore(directory)
    );

    assert.equal(store.placesLost, true);
    assert.deepEqual(events, [{
      event: "whats_new_state_unreadable",
      reason: "read_failed",
      code: "EACCES"
    }]);

    // The start is refused with the cause, and nothing is written
    // over the places that are only out of reach.
    assert.throws(() => store.probe(), { code: "EACCES" });

    chmodSync(path, 0o600);

    assert.equal(readFileSync(path, "utf8"), original);
    assert.deepEqual(readdirSync(directory), [STATE_FILE]);
  } finally {
    chmodSync(path, 0o600);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Lost places are said for 30 days after the start, not for ever", t => {
  const directory = temporaryDirectory();

  try {
    writeFileSync(join(directory, STATE_FILE), "not json");

    t.mock.timers.enable({ apis: ["Date"], now: T0 * 1000 });

    const original = console.warn;

    console.warn = () => {};

    let store: FileWhatsNewStore;

    try {
      store = new FileWhatsNewStore(directory);
    } finally {
      console.warn = original;
    }

    assert.equal(store.placesLost, true);

    t.mock.timers.setTime((T0 + READER_IDLE_SECONDS - 1) * 1000);
    assert.equal(store.placesLost, true);

    t.mock.timers.setTime((T0 + READER_IDLE_SECONDS) * 1000);
    assert.equal(store.placesLost, false);
  } finally {
    t.mock.timers.reset();
    rmSync(directory, { recursive: true, force: true });
  }
});

// ------------------------------------------------ through the Gateway

function give(
  fixture: MultiAccountFixture,
  instance: InstanceName,
  subject: string = SUBJECTS[instance]
): string {
  const key = randomBytes(32).toString("base64url");

  fixture.connectors.set(instance, [
    `CONNECTOR_KEY_SHA256=${createHash("sha256").update(key).digest("hex")}`,
    `SUBJECT=${subject}`,
    `ISSUED_AT=${Math.floor(Date.now() / 1000)}`,
    ""
  ].join("\n"));

  return key;
}

function sinces(fixture: MultiAccountFixture, instance: InstanceName) {
  return fixture.network.bridges[instance]
    .toolCalls()
    .filter(call => call.toolName === "recent_messages")
    .map(call => (call.toolArguments as { since?: string }).since);
}

// Waits for something that must come soon. A wait with no end would
// hang the whole run when the thing never comes.
async function until(
  condition: () => boolean,
  what: string
): Promise<void> {
  const deadline = Date.now() + 5000;

  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }

    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

function logged(fixture: MultiAccountFixture, event: string) {
  return fixture.logs
    .map(line => JSON.parse(line))
    .filter(line => line.event === event);
}

test("Through a connector key: listed, served by the own bridge only", async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "friend-a");
    const client = await fixture.connectPath(`/c/${key}/mcp`);

    const tools = (await client.listTools()).tools;
    const own = tools.filter(tool => tool.name === "whats_new");

    assert.equal(own.length, 1);
    assert.equal(own[0]?.description, WHATS_NEW_TOOL.description);
    assert.deepEqual(logged(fixture, "whats_new_not_offered"), []);

    // Past the settling after the start, so that the place moves.
    fixture.clock.now += SETTLE_SECONDS * 1000;

    const seconds = Math.floor(fixture.clock.now / 1000);
    const outcome = await fixture.call(client, "whats_new", {
      reader: "claude"
    });

    assert.equal(outcome.isError, false);
    assert.match(outcome.text, /New messages for reader "claude"/);
    assert.match(outcome.text, /1 message\./);
    // The bridge's answer for this account follows the summary.
    assert.ok(
      outcome.text.includes(fixture.network.bridges["friend-a"].marker)
    );

    assert.deepEqual(
      fixture.network.bridges["friend-a"].toolCalls().map(call => [
        call.toolName,
        call.toolArguments
      ]),
      [
        ["connection_status", {}],
        ["recent_messages", { since: iso(seconds - FIRST_LOOK_SECONDS) }]
      ]
    );

    for (const other of INSTANCE_NAMES) {
      if (other === "friend-a") continue;

      assert.deepEqual(
        fixture.network.bridges[other].toolCalls(),
        [],
        other
      );
      assert.ok(
        !outcome.text.includes(fixture.network.bridges[other].marker)
      );
    }

    // One log line, with the instance of the registry entry.
    const lines = logged(fixture, "whats_new");

    assert.equal(lines.length, 1);
    assert.equal(lines[0].instance, "friend-a");
    assert.equal(lines[0].reader, "claude");
    assert.equal(lines[0].placeMoved, true);
    assert.equal(lines[0].cancelled, undefined);

    // The second look of the same reader is no first look.
    const again = await fixture.call(client, "whats_new", {
      reader: "claude"
    });

    assert.doesNotMatch(again.text, /first look/);
  });
});

test("Every instance of the table has whats_new, by key and by sign-in, from its own bridge", async () => {
  await withFixture(async fixture => {
    // The owner's account and every room, whatever the table holds.
    assert.ok(INSTANCE_NAMES.length >= 5);

    for (const instance of INSTANCE_NAMES) {
      const ways = [
        ["key", await fixture.connectPath(`/c/${give(fixture, instance)}/mcp`)],
        ["sign-in", await fixture.connect(await sign(SUBJECTS[instance]))]
      ] as const;

      for (const [way, client] of ways) {
        const label = `${instance} by ${way}`;
        const names = (await client.listTools()).tools.map(t => t.name);

        assert.equal(
          names.filter(name => name === "whats_new").length,
          1,
          label
        );

        const before = fixture.network.bridges[instance].toolCalls().length;
        const outcome = await fixture.call(client, "whats_new", {
          reader: `reader-${way}`
        });

        assert.equal(outcome.isError, false, label);
        assert.match(outcome.text, /first look/, label);
        assert.ok(
          outcome.text.includes(fixture.network.bridges[instance].marker),
          label
        );

        // Its own bridge was asked: the state, then the messages.
        assert.deepEqual(
          fixture.network.bridges[instance]
            .toolCalls()
            .slice(before)
            .map(call => call.toolName),
          ["connection_status", "recent_messages"],
          label
        );

        for (const other of INSTANCE_NAMES) {
          if (other === instance) continue;

          assert.ok(
            !outcome.text.includes(fixture.network.bridges[other].marker),
            `${label}: data of ${other}`
          );
        }
      }
    }

    // One log line for each look, each with its own instance.
    const lines = logged(fixture, "whats_new");

    assert.equal(lines.length, INSTANCE_NAMES.length * 2);
    assert.deepEqual(
      [...new Set(lines.map(line => line.instance))].sort(),
      [...INSTANCE_NAMES].sort()
    );
  });
});

test("Through the Gateway: each account has its own places", async () => {
  await withFixture(async fixture => {
    const a = await fixture.connectPath(
      `/c/${give(fixture, "friend-a")}/mcp`
    );
    const b = await fixture.connectPath(
      `/c/${give(fixture, "friend-b")}/mcp`
    );

    const first = await fixture.call(a, "whats_new", { reader: "claude" });

    assert.match(first.text, /first look/);

    // The same reader name in another account: a first look of its
    // own.
    const other = await fixture.call(b, "whats_new", { reader: "claude" });

    assert.match(other.text, /first look/);

    assert.doesNotMatch(
      (await fixture.call(a, "whats_new", { reader: "claude" })).text,
      /first look/
    );
    assert.doesNotMatch(
      (await fixture.call(b, "whats_new", { reader: "claude" })).text,
      /first look/
    );

    assert.equal(sinces(fixture, "friend-a").length, 2);
    assert.equal(sinces(fixture, "friend-b").length, 2);
  });
});

test("Through the Gateway: an instance given to another person starts without the places of the one before", async () => {
  await withFixture(async fixture => {
    const first = await fixture.connectPath(
      `/c/${give(fixture, "friend-a")}/mcp`
    );

    await fixture.call(first, "whats_new", { reader: "claude" });

    assert.doesNotMatch(
      (await fixture.call(first, "whats_new", { reader: "claude" })).text,
      /first look/
    );

    // The registry gives friend-a to a new subject, with a new key.
    const newcomer = "99999999-9999-4999-8999-999999999999";

    fixture.setAccounts(defaultAccounts().map(account =>
      account.instance === "friend-a"
        ? { ...account, subject: newcomer }
        : account
    ));

    const second = await fixture.connectPath(
      `/c/${give(fixture, "friend-a", newcomer)}/mcp`
    );

    const look = await fixture.call(second, "whats_new", {
      reader: "claude"
    });

    assert.equal(look.isError, false);
    assert.match(look.text, /first look/);
  });
});

test("Through the Gateway: a caller that hangs up moves no place", {
  timeout: 30000
}, async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "friend-a");
    const bridge = fixture.network.bridges["friend-a"];

    let release: () => void = () => {};

    bridge.gate = new Promise<void>(resolve => { release = resolve; });

    const hangUp = new AbortController();

    const pending = fixture.request(`/c/${key}/mcp`, {
      method: "POST",
      signal: hangUp.signal,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "whats_new", arguments: { reader: "claude" } }
      })
    }).then(response => response.text(), () => "aborted");

    // The Gateway is waiting for the bridge.
    try {
      await until(
        () => bridge.toolCalls().length > 0,
        "the call to the bridge"
      );

      hangUp.abort();
    } finally {
      release();
      bridge.gate = null;
    }

    await pending;
    await until(
      () => logged(fixture, "whats_new").length > 0,
      "the log line of the look"
    );

    const line = logged(fixture, "whats_new")[0];

    assert.equal(line.cancelled, true);
    assert.equal(line.placeMoved, false);

    // The call that comes after is still the first look.
    const client = await fixture.connectPath(`/c/${key}/mcp`);

    assert.match(
      (await fixture.call(client, "whats_new", { reader: "claude" })).text,
      /first look/
    );
  });
});

test("Through the Gateway: a bridge that is down moves no place and is logged", async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "friend-a");
    const bridge = fixture.network.bridges["friend-a"];

    bridge.mode = "down";

    const failed = await fixture.call(
      await fixture.connectPath(`/c/${key}/mcp`),
      "whats_new"
    );

    assert.equal(failed.isError, true);
    assert.match(failed.text, /could not be read\. Call again\./);

    const failure = logged(fixture, "mcp_tool_execution_failed");

    assert.equal(failure.length, 1);
    assert.equal(failure[0].tool, "whats_new");
    assert.equal(failure[0].instance, "friend-a");
    assert.equal(typeof failure[0].error, "string");

    bridge.mode = "ok";

    const client = await fixture.connectPath(`/c/${key}/mcp`);
    const outcome = await fixture.call(client, "whats_new");

    assert.equal(outcome.isError, false);
    assert.match(outcome.text, /first look/);
  });
});

test("Through the Gateway: a bridge not logged in is told to the assistant", async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "friend-a");
    const bridge = fixture.network.bridges["friend-a"];

    bridge.results.set("connection_status", () => ({
      content: [{ type: "text", text: "{}" }],
      structuredContent: {
        connected: true,
        logged_in: false,
        pairing: true
      }
    }));

    const client = await fixture.connectPath(`/c/${key}/mcp`);
    const outcome = await fixture.call(client, "whats_new");

    assert.equal(outcome.isError, true);
    assert.match(outcome.text, /WhatsApp is not connected now/);
    assert.deepEqual(sinces(fixture, "friend-a"), []);

    const refusal = logged(fixture, "whats_new_refused");

    assert.equal(refusal.length, 1);
    assert.equal(refusal[0].reason, "not_connected");
    assert.equal(refusal[0].instance, "friend-a");
  });
});

test("Offered only when the bridge has both tools it needs, and the log says which is lacking", async () => {
  for (const hidden of ["recent_messages", "connection_status"]) {
    await withFixture(async fixture => {
      const key = give(fixture, "friend-a");

      fixture.network.bridges["friend-a"].hiddenTools.add(hidden);

      const client = await fixture.connectPath(`/c/${key}/mcp`);
      const names = (await client.listTools()).tools.map(t => t.name);

      assert.ok(!names.includes("whats_new"), hidden);
      // The rest of the list is there.
      assert.ok(names.includes("list_chats"));

      const line = logged(fixture, "whats_new_not_offered");

      assert.equal(line.length, 1);
      assert.deepEqual(line[0].lacking, [hidden]);
      assert.equal(line[0].instance, "friend-a");
    });
  }
});

test("No Gateway tool name is a bridge tool name of any level", () => {
  // The Gateway lists a bridge tool only when a permission level
  // names it. While its own tool names are in no level, a bridge
  // cannot put a tool of its own under one of them.
  const bridgeNames = [
    ...CORE_READ_TOOLS,
    ...EXTENDED_READ_TOOLS,
    ...FULL_ACCESS_TOOLS
  ] as readonly string[];

  assert.ok(bridgeNames.length > 0);

  for (const own of ["whats_new", "connect_whatsapp"]) {
    assert.ok(!bridgeNames.includes(own), own);
    assert.equal(isToolAllowed(own, "full"), false, own);
  }
});

test("A bridge tool named whats_new is never listed or called", async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "friend-a");
    const bridge = fixture.network.bridges["friend-a"];

    bridge.extraTools.add("whats_new");

    const client = await fixture.connectPath(`/c/${key}/mcp`);
    const own = (await client.listTools()).tools
      .filter(tool => tool.name === "whats_new");

    assert.equal(own.length, 1);
    assert.equal(own[0]?.description, WHATS_NEW_TOOL.description);

    await fixture.call(client, "whats_new");

    assert.ok(
      !bridge.toolCalls().some(call => call.toolName === "whats_new")
    );
  });
});

// -------------------------------------------------------- named links

// The scope of the link "claude" of the account "friend-a".
const LINK = "friend-a_claude";

test("On a named link the reader left out is the link's name, and naming it is the same place", async () => {
  const w = world();

  w.state.archive = [message("A", T0 - 900)];

  const first = await w.look({}, LINK);

  assert.equal(first.structured?.reader, "claude");
  assert.deepEqual(w.store.readers(LINK), ["claude"]);

  w.state.archive.push(message("B", T0 + 600));
  w.state.seconds = T0 + HOUR;

  const named = await w.look({ reader: "Claude" }, LINK);

  assert.equal(named.structured?.first_look, false);
  assert.deepEqual(ids(named.structured), ["B"]);
  assert.deepEqual(w.store.readers(LINK), ["claude"]);
  // Nothing was written into the first link's scope.
  assert.deepEqual(w.store.readers("friend-a"), []);
});

test("A new sub-reader starts at the link's own place, not at 24 hours ago", async () => {
  const w = world();

  w.state.archive = [message("A", T0 - 900)];
  await w.look({}, LINK);

  const own = w.place("claude", LINK)!;

  w.state.seconds = T0 + 3 * 86400;
  w.state.archive.push(message("B", T0 + HOUR));

  const task = await w.look({ reader: "digest" }, LINK);

  assert.equal(task.structured?.first_look, true);
  assert.equal(task.structured?.since, iso(own.place));
  assert.ok(ids(task.structured).includes("B"));
  assert.match(
    task.text,
    /first look of this reader: from where the reader "claude" of this link stands/
  );
  assert.match(task.text, /Readers of the link "claude" with a place: claude, digest\./);

  // The link's own place was not moved by it.
  assert.deepEqual(w.place("claude", LINK), own);
});

test("A sub-reader of a link that has no place of its own covers 24 hours", async () => {
  const w = world();
  const task = await w.look({ reader: "digest" }, LINK);

  assert.equal(task.structured?.since, iso(T0 - FIRST_LOOK_SECONDS));
  assert.match(task.text, /first look: the last 24 hours/);
  assert.match(task.text, /Readers of the link "claude" with a place: digest\./);
});

test("A named link has at most 4 readers: its own and 3 more", async () => {
  assert.equal(MAX_LINK_READERS, 4);

  const w = world();

  // Three sub-readers before the link's own reader looked: the own
  // place is still kept for it.
  for (const reader of ["a", "b", "c"]) {
    const made = await w.look({ reader }, LINK);

    assert.equal(made.structured?.place_moved, true, reader);
  }

  const calls = w.state.calls.length;
  const { value: refused, events } =
    await captureLogs(() => w.look({ reader: "d" }, LINK));

  assert.equal(refused.result.isError, true);
  assert.match(refused.text, /already has 4 readers/);
  assert.match(refused.text, /: claude, a, b, c\./);
  assert.equal(w.state.calls.length, calls, "no bridge call");
  assert.equal(events[0]?.reason, "too_many_readers");

  const own = await w.look({}, LINK);

  assert.equal(own.structured?.place_moved, true);
  assert.equal(w.store.readers(LINK).length, 4);
  assert.equal((await w.look({ reader: "d" }, LINK)).result.isError, true);

  // A peek keeps no place; other links and the first link are not
  // affected.
  assert.notEqual(
    (await w.look({ reader: "d", peek: true }, LINK)).result.isError, true
  );
  assert.notEqual(
    (await w.look({ reader: "d" }, "friend-a_muse")).result.isError, true
  );
  assert.notEqual(
    (await w.look({ reader: "d" })).result.isError, true
  );
});

test("Sub-readers that come at once do not pass the limit of a link", async () => {
  const w = world();

  await w.look({ reader: "a" }, LINK);
  await w.look({ reader: "b" }, LINK);
  w.state.archive = [message("A", T0 - 900)];

  let second: Awaited<ReturnType<typeof w.look>> | null = null;

  w.state.duringRead = async () => {
    second = await w.look({ reader: "d" }, LINK);
  };

  const first = await w.look({ reader: "c" }, LINK);

  assert.equal(second!.structured?.place_moved, true);
  assert.equal(first.structured?.place_moved, false);
  assert.match(
    first.text, /Your place was not kept: this link already has 4 readers/
  );
  assert.deepEqual(w.store.readers(LINK), ["a", "b", "d"]);
});

test("An idle sub-reader gives up its place; the link's own reader never does", async () => {
  const w = world();

  await w.look({}, LINK);

  w.state.seconds = T0 + 86400;

  for (const reader of ["a", "b", "c"]) {
    await w.look({ reader }, LINK);
  }

  // The own reader is the only one that is idle long enough.
  w.state.seconds = T0 + READER_IDLE_SECONDS + 1;

  assert.equal((await w.look({ reader: "d" }, LINK)).result.isError, true);
  assert.notEqual(w.place("claude", LINK), null);

  w.state.seconds = T0 + 86400 + READER_IDLE_SECONDS + 1;

  const taken = await w.look({ reader: "d" }, LINK);

  assert.equal(taken.structured?.place_moved, true);
  assert.match(taken.text, /had not looked for 30 days/);
  assert.notEqual(w.place("claude", LINK), null);
  assert.equal(w.store.readers(LINK).length, 4);
});

// The key of the first link and of two named links of an instance.
function giveLinks(fixture: MultiAccountFixture, instance: InstanceName) {
  const first = give(fixture, instance);
  const keys = {
    claude: randomBytes(32).toString("base64url"),
    muse: randomBytes(32).toString("base64url")
  };

  fixture.links.set(instance, Object.entries(keys).map(([name, key]) =>
    `${name} full ${createHash("sha256").update(key).digest("hex")} ` +
    `${Math.floor(Date.now() / 1000)} ${SUBJECTS[instance]}\n`
  ).join(""));

  return { first, ...keys };
}

test("Through the Gateway: each link has its own place, and a reader name moves no other link's", async () => {
  await withFixture(async fixture => {
    const keys = giveLinks(fixture, "friend-a");
    const claude = await fixture.connectPath(`/c/${keys.claude}/mcp`);
    const muse = await fixture.connectPath(`/c/${keys.muse}/mcp`);
    const first = await fixture.connectPath(`/c/${keys.first}/mcp`);

    assert.match(
      (await fixture.call(claude, "whats_new")).text,
      /reader "claude".*first look: the last 24 hours/
    );
    assert.match(
      (await fixture.call(muse, "whats_new")).text,
      /reader "muse".*first look: the last 24 hours/
    );
    assert.match(
      (await fixture.call(first, "whats_new")).text,
      /reader "default".*first look: the last 24 hours/
    );

    // On the link claude the name "muse" is a place inside claude.
    assert.match(
      (await fixture.call(claude, "whats_new", { reader: "muse" })).text,
      /reader "muse".*first look of this reader/
    );

    // A new sub-reader of muse still finds muse's own list only.
    assert.match(
      (await fixture.call(muse, "whats_new", { reader: "other" })).text,
      /Readers of the link "muse" with a place: muse, other\./
    );

    for (const client of [claude, muse, first]) {
      assert.doesNotMatch(
        (await fixture.call(client, "whats_new")).text, /first look/
      );
    }
  });
});

test("A state file of the version before loads without a word, and the first link keeps its places", async t => {
  const directory = mkdtempSync(join(tmpdir(), "whats-new-links-"));

  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const scope = `friend-a-${createHash("sha256")
    .update(SUBJECTS["friend-a"]).digest("hex").slice(0, 12)}`;
  const entry = { place: T0, previous: T0, at: T0, seen: [], times: [] };

  writeFileSync(join(directory, STATE_FILE), JSON.stringify({
    version: 1,
    marks: { [scope]: { default: entry, claude: entry } }
  }) + "\n");

  const { value: store, lines } =
    await captureLogs(async () => new FileWhatsNewStore(directory));

  assert.deepEqual(lines, []);

  await withFixture(async fixture => {
    const keys = giveLinks(fixture, "friend-a");
    const first = await fixture.connectPath(`/c/${keys.first}/mcp`);

    for (const args of [{}, { reader: "claude" }]) {
      assert.doesNotMatch(
        (await fixture.call(first, "whats_new", args)).text, /first look/
      );
    }

    assert.deepEqual(
      sinces(fixture, "friend-a"), [iso(T0), iso(T0)]
    );

    const muse = await fixture.connectPath(`/c/${keys.muse}/mcp`);

    await fixture.call(muse, "whats_new");
  }, undefined, { whatsNewStore: store });

  // The place of a named link stands under the account's scope and
  // the link's name, in a form that this and the version before load.
  const state = stored(directory) as
    { version: number; marks: Record<string, unknown> };

  assert.equal(state.version, 1);
  assert.deepEqual(
    Object.keys(state.marks).sort(), [scope, `${scope}_muse`]
  );
  assert.match(`${scope}_muse`, /^[a-z0-9][a-z0-9_-]{0,63}$/);

  const again =
    await captureLogs(async () => new FileWhatsNewStore(directory));

  assert.deepEqual(again.lines, []);
  assert.deepEqual(again.value.readers(`${scope}_muse`), ["muse"]);
});

test("A reader new on a named link starts where the same name stood on the first link", async () => {
  const w = world();

  w.state.archive = [message("A", T0 - 900)];
  await w.look({ reader: "claude" });
  await w.look({ reader: "digest" });

  const before = w.place("claude")!;

  w.state.seconds = T0 + 3 * 86400;
  w.state.archive.push(message("B", T0 + HOUR));

  const own = await w.look({}, LINK);

  assert.equal(own.structured?.first_look, true);
  assert.equal(own.structured?.since, iso(before.place));
  assert.ok(ids(own.structured).includes("B"));
  assert.match(
    own.text,
    /from where the reader "claude" of your first link stood/
  );
  // The first link's place is where it was.
  assert.deepEqual(w.place("claude"), before);

  // A sub-reader too. The link's own place is now later than the
  // old reader's: the earlier one is taken, so nothing is missed.
  const task = await w.look({ reader: "digest" }, LINK);

  assert.equal(task.structured?.since, iso(w.place("digest")!.place));
  assert.ok(w.place("claude", LINK)!.place > w.place("digest")!.place);
  assert.match(task.text, /of your first link stood/);
});

test("The link's own place is taken when it is the earlier one", async () => {
  const w = world();

  await w.look({}, LINK);

  const own = w.place("claude", LINK)!;

  w.state.seconds = T0 + 86400;
  w.state.archive = [message("A", T0 + 86000)];
  await w.look({ reader: "digest" });

  assert.ok(w.place("digest")!.place > own.place);

  const task = await w.look({ reader: "digest" }, LINK);

  assert.equal(task.structured?.since, iso(own.place));
  assert.match(task.text, /of this link stands/);
});

test("Only the own account's first link is looked at, and the first link still starts at 24 hours", async () => {
  const w = world();

  await w.look({ reader: "claude" }, "friend-b");
  w.state.seconds = T0 + 2 * 86400;

  const link = await w.look({}, LINK);

  assert.equal(link.structured?.since, iso(T0 + 86400));
  assert.match(link.text, /first look: the last 24 hours/);

  await w.look({ reader: "muse" }, LINK);

  const first = await w.look({ reader: "muse" });

  assert.equal(first.structured?.since, iso(T0 + 86400));
  assert.match(first.text, /first look: the last 24 hours/);
});

// The tool as it was before named links (commit ed68bb2), word for
// word, but for what it says about repeat (which now goes further
// back) and about when a call moves the place (not while settling). The first link and the sign-in see exactly this: an assistant
// there that passed its name goes on passing it, and keeps its place.
const TOOL_WITHOUT_LINK = {
  "name": "whats_new",
  "title": "What's new",
  "description": "Messages that arrived since you last called this tool, across all chats, for questions like \"anything new?\" or \"what did I miss?\". The server remembers where you stopped, so you give no time. Pass your own assistant name as reader (for example \"claude\"): each reader has its own place, so two assistants on the same account do not take each other's news. The first call of a reader covers the last 24 hours. A call moves your place unless peek is true or the answer says otherwise. If the answer of your last call did not reach you, call again with repeat true: it goes back over at least your last look that showed new messages (a peek never counts), and shows again what was shown, as far as one answer holds; the answer says how far back it went. No message is marked as read in WhatsApp. For a fixed time window use recent_messages.",
  "inputSchema": {
    "type": "object",
    "properties": {
      "reader": {
        "type": "string",
        "description": "Your assistant name, the same in every call: 1 to 32 letters, digits, hyphens or underscores (default: \"default\")"
      },
      "peek": {
        "type": "boolean",
        "description": "true: look without moving your place (default false)"
      },
      "repeat": {
        "type": "boolean",
        "description": "true: go back over at least your last look that showed new messages (a peek never counts), for an answer that did not reach you, as far as one answer holds; the answer says how far back it went (default false)"
      },
      "include_from_me": {
        "type": "boolean",
        "description": "also return messages the user sent (default false)"
      },
      "limit": {
        "type": "integer",
        "minimum": 1,
        "maximum": 500,
        "description": "maximum messages in total (default 200)"
      }
    },
    "additionalProperties": false
  },
  "annotations": {
    "readOnlyHint": true,
    "destructiveHint": false,
    "idempotentHint": false,
    "openWorldHint": false
  }
};

test("The first link and the sign-in see the tool word for word as before; a named link sees its own words", async () => {
  await withFixture(async fixture => {
    const keys = giveLinks(fixture, "friend-a");
    const listed = async (client: Awaited<ReturnType<
      MultiAccountFixture["connectPath"]
    >>) => {
      const tool = (await client.listTools()).tools
        .find(entry => entry.name === "whats_new")!;

      return {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations
      };
    };
    const { name: _name, ...before } = TOOL_WITHOUT_LINK;

    // The same Gateway, one request after another: a named link in
    // between changes nothing for the others.
    const first = await fixture.connectPath(`/c/${keys.first}/mcp`);
    const named = await fixture.connectPath(`/c/${keys.claude}/mcp`);
    const signedIn =
      await fixture.connect(await sign(SUBJECTS["friend-a"]));

    assert.deepEqual(await listed(first), before);

    const words = await listed(named);

    assert.match(words.description!, /Leave reader out/);
    assert.match(words.description!, /scheduled task/);
    assert.doesNotMatch(words.description!, /your own assistant name/);
    assert.match(
      (words.inputSchema.properties!.reader as { description: string })
        .description,
      /^Leave out\. Only for a separate place that the user named/
    );
    assert.deepEqual(words.annotations, before.annotations);

    assert.deepEqual(await listed(signedIn), before);
    assert.deepEqual(await listed(first), before);
  });
});

// The two sentences the settling of 2026-12-24 adds to answers.
const FIRST_LOOK_WORDS =
  "If WhatsApp was linked a short time ago, older chats may still be " +
  "loading: recent_messages with a time finds them later.";
const MORE_CAN_COME =
  ": older messages can still arrive, and your next call shows what has " +
  "arrived by then.";
const SETTLING_WORDS =
  "This server was started a short time ago" + MORE_CAN_COME;
const NOT_CONNECTED_WORDS =
  "An earlier look found WhatsApp not connected" + MORE_CAN_COME;
const NOT_ASKED_WORDS =
  "An earlier look could not get an answer from the WhatsApp bridge" +
  MORE_CAN_COME;

test("The answers of the first link are word for word as before", async () => {
  const w = world();

  w.state.archive = [message("A", T0 - 900)];

  const first = await w.look({ reader: "claude" });

  assert.equal(
    first.result.content[0]!.type === "text" && first.result.content[0]!.text,
    "New messages for reader \"claude\", from 2026-12-18T00:00:00Z to " +
    "2026-12-19T00:00:00Z (first look: the last 24 hours). 1 message. " +
    "Your place is now 2026-12-18T23:43:00Z. " + FIRST_LOOK_WORDS
  );

  w.state.seconds = T0 + HOUR;

  const second = await w.look();

  assert.equal(
    second.result.content[0]!.type === "text" &&
      second.result.content[0]!.text,
    "New messages for reader \"default\", from 2026-12-18T01:00:00Z to " +
    "2026-12-19T01:00:00Z (first look: the last 24 hours). 1 message. " +
    "Your place is now 2026-12-18T23:43:00Z. " + FIRST_LOOK_WORDS
  );

  for (let i = 0; i < MAX_READERS - 2; i++) {
    await w.look({ reader: `agent-${i}` });
  }

  const refused = await w.look({ reader: "one-more" });

  assert.equal(
    refused.text,
    "This account already has 16 readers. Use one of them: agent-0, " +
    "agent-1, agent-10, agent-11, agent-12, agent-13, agent-2, agent-3, " +
    "agent-4, agent-5, agent-6, agent-7, agent-8, agent-9, claude, default."
  );
});

// ------------------------------- a reader of a link that comes back

const GIVEN_UP = /had not looked for more than 30 days and its place was given up/;

// The link's own reader and three more; "digest" then stays away until
// "newcomer" takes its place.
async function evicted(store: WhatsNewStore = new MemoryWhatsNewStore()) {
  const w = world(store);

  await w.look({}, LINK);
  await w.look({ reader: "digest" }, LINK);
  w.state.seconds = T0 + 86400;

  for (const reader of ["b", "c"]) await w.look({ reader }, LINK);

  w.state.seconds = T0 + READER_IDLE_SECONDS + 1;

  const newcomer = await w.look({ reader: "newcomer" }, LINK);

  assert.match(newcomer.text, /The reader "digest" had not looked for 30 days/);
  assert.equal(w.place("digest", LINK), null);

  // The link's own reader looks on; later another place is free.
  w.state.archive = [message("M", T0 + 40 * 86400)];
  w.state.seconds = T0 + 40 * 86400 + 60;
  await w.look({}, LINK);

  return w;
}

test("A reader of a link that comes back is told that its place was given up", async () => {
  const w = await evicted();
  const peek = await w.look({ reader: "digest", peek: true }, LINK);

  assert.match(peek.text, GIVEN_UP);

  const back = await w.look({ reader: "digest" }, LINK);
  const own = w.place("claude", LINK)!;

  assert.match(back.text, GIVEN_UP);
  assert.match(back.text, /from where the reader "claude" of this link stands/);
  assert.match(back.text, /messages in between are not shown here/);
  assert.match(back.text, /recent_messages/);
  assert.ok(own.place > T0 + 39 * 86400);
  assert.equal(back.structured?.since, iso(own.place));

  // Said once: it has a place again.
  assert.doesNotMatch(
    (await w.look({ reader: "digest" }, LINK)).text, GIVEN_UP
  );
});

test("A new reader of a link, and a reader of the first link that comes back, are not told that", async () => {
  const w = await evicted();

  assert.doesNotMatch(
    (await w.look({ reader: "fresh" }, "friend-a_muse")).text, GIVEN_UP
  );

  const first = world();

  await first.look({ reader: "agent-0" });
  first.state.seconds = T0 + 86400;

  for (let i = 1; i < MAX_READERS; i++) {
    await first.look({ reader: `agent-${i}` });
  }

  first.state.seconds = T0 + READER_IDLE_SECONDS + 1;
  await first.look({ reader: "newcomer" });
  first.state.seconds = T0 + 40 * 86400;

  assert.doesNotMatch(
    (await first.look({ reader: "agent-0" })).text, GIVEN_UP
  );
});

test("That a place was given up is kept over a restart, in a file of version 1", async t => {
  const directory = mkdtempSync(join(tmpdir(), "whats-new-given-up-"));

  t.after(() => rmSync(directory, { recursive: true, force: true }));

  await evicted(new FileWhatsNewStore(directory));

  const state = stored(directory) as Record<string, unknown>;

  assert.equal(state.version, 1);
  assert.deepEqual(state.givenUp, { [LINK]: ["digest"] });

  const { value: store, lines } =
    await captureLogs(async () => new FileWhatsNewStore(directory));

  assert.deepEqual(lines, []);

  const w = world(store);

  w.state.seconds = T0 + 41 * 86400;

  assert.match((await w.look({ reader: "digest" }, LINK)).text, GIVEN_UP);
  // "digest" has a place again. It took the place of "b", which was
  // idle: that one is noted now.
  assert.deepEqual(
    (stored(directory) as Record<string, unknown>).givenUp, { [LINK]: ["b"] }
  );
});

test("The list of a link's readers holds those that have a place", async () => {
  const w = world();
  const peek = await w.look({ reader: "peeky", peek: true }, LINK);

  assert.match(peek.text, /No reader of the link "claude" has a place yet\./);
  assert.doesNotMatch(peek.text, /Readers of the link/);

  await w.look({ reader: "x" }, LINK);

  const second = await w.look({ reader: "peeky", peek: true }, LINK);

  assert.match(second.text, /Readers of the link "claude" with a place: x\./);
});

// ------------------------------------------- where a reader starts

test("The first link's reader of the same name is followed only until the link has a place", async () => {
  const w = world();

  await w.look({ reader: "claude" });
  w.state.seconds = T0 + 3 * 86400;

  await w.look({}, LINK);
  assert.equal(w.asked().at(-1), iso(w.place("claude")!.place));

  w.state.archive = [message("A", T0 + 2 * 86400)];
  await w.look({}, LINK);

  const own = w.place("claude", LINK)!;

  assert.ok(own.place > w.place("claude")!.place);

  for (const move of [false, true]) {
    if (move) {
      w.state.archive.push(message("B", T0 + 5 * 86400));
      w.state.seconds = T0 + 6 * 86400;
      await w.look({ reader: "claude" });
    }

    const since = w.place("claude", LINK)!.place;

    await w.look({}, LINK);
    assert.equal(w.asked().at(-1), iso(since), `moved: ${move}`);
  }
});

test("A new reader of the first link starts 24 hours back, whatever the others have", async () => {
  const w = world();

  w.state.archive = [message("A", T0 - 900)];
  await w.look();
  await w.look({ reader: "claude" });
  w.state.seconds = T0 + 10 * 86400;

  const fresh = await w.look({ reader: "kim" });

  assert.equal(fresh.structured?.since, iso(T0 + 9 * 86400));
});

// ------------------------- repeat goes two answers back ("before")

const DAY = 86400;

// What the answer of a repeat says it did: it started at "before", or
// (with none) at "previous".
const REPEAT_FURTHER =
  "(a repeat: it covers your last look that showed new messages and at " +
  "least one look before it).";
const REPEAT_ONE =
  "(a repeat: it covers your last look that showed new messages, but " +
  "maybe none before it: recent_messages with a time has anything " +
  "older).";

// Three looks of one reader, each with one new message: the first at
// T0 (from 24 hours before), then one an hour, then two hours later.
async function threeLooks(store?: WhatsNewStore, scope = "friend-a",
  args: Record<string, unknown> = {}) {
  const w = world(store);
  const starts: number[] = [];

  for (const [index, id] of ["a", "b", "c"].entries()) {
    w.state.seconds = T0 + index * HOUR;
    w.state.archive.push(message(id, w.state.seconds - 10));

    const looked = await w.look(args, scope);

    assert.deepEqual(ids(looked.structured), [id]);
    starts.push(Date.parse(String(looked.structured?.since)) / 1000);
  }

  w.state.seconds = T0 + 3 * HOUR;

  return { ...w, starts };
}

test("A retry that shows new messages does not put repeat past the lost answer", async () => {
  const w = await lostAnswer();

  w.state.archive.push(message("d", T0 + 30));
  assert.deepEqual(ids((await w.look()).structured), ["d"]);

  assert.deepEqual(
    ids((await w.look({ repeat: true })).structured),
    ["a", "b", "c", "d"]
  );
});

test("before: what each kind of look does to previous and before", async () => {
  const w = world();

  // A first look: no before.
  w.state.archive = [message("a", T0 - 10)];
  await w.look();
  assert.equal(w.place()?.previous, T0 - FIRST_LOOK_SECONDS);
  assert.equal(w.place()?.before, undefined);

  // New messages: previous is where this look started, before is what
  // previous was.
  w.state.seconds = T0 + HOUR;
  w.state.archive.push(message("b", T0 + HOUR - 10));
  await w.look();
  assert.equal(w.place()?.previous, T0 - 10 - OVERLAP_SECONDS);
  assert.equal(w.place()?.before, T0 - FIRST_LOOK_SECONDS);

  const kept = w.place()!;

  // Nothing new, also a day later: both kept.
  w.state.seconds = T0 + DAY + HOUR;
  await w.look();
  assert.equal(w.place()?.previous, kept.previous);
  assert.equal(w.place()?.before, kept.before);

  // A repeat, with something new in it: both kept.
  w.state.archive.push(message("c", w.state.seconds - 10));

  const again = await w.look({ repeat: true });

  assert.equal(again.structured?.since, iso(kept.before!));
  assert.equal(w.place()?.previous, kept.previous);
  assert.equal(w.place()?.before, kept.before);

  // A peek and a cancelled look write nothing.
  const written = w.place();

  w.state.seconds += HOUR;
  w.state.archive.push(message("d", w.state.seconds - 10));

  for (const [args, cancelled] of [
    [{ peek: true }, false],
    [{ peek: true, repeat: true }, false],
    [{}, true],
    [{ repeat: true }, true]
  ] as const) {
    w.state.cancelled = cancelled;
    await w.look(args);
    w.state.cancelled = false;
    assert.deepEqual(w.place(), written);
  }

  // The next plain look with something new moves both on by one.
  await w.look();
  assert.equal(w.place()?.before, written!.previous);
  assert.ok(w.place()!.previous > written!.previous);
});

test("repeat starts two answers back, and asked twice starts there twice", async () => {
  const w = await threeLooks();

  for (const time of [1, 2]) {
    const again = await w.look({ repeat: true });

    assert.equal(again.structured?.since, iso(w.starts[1]!), String(time));
    assert.deepEqual(ids(again.structured), ["a", "b", "c"], String(time));
    assert.ok(again.text.includes(REPEAT_FURTHER), String(time));
  }
});

test("A lost answer, an empty retry, repeat: one answer further back", async () => {
  const w = await threeLooks();

  assert.deepEqual(ids((await w.look()).structured), []);

  const again = await w.look({ repeat: true });

  // Before the change it started at the last answer; now at the one
  // before: all of that, and more.
  assert.equal(again.structured?.since, iso(w.starts[1]!));
  // "a" is in the 120 seconds before that start.
  assert.deepEqual(ids(again.structured), ["a", "b", "c"]);
});

test("Two looks with the same start leave before where it was", async () => {
  const w = world();

  // The place stands 120 seconds before a: b and c are within that
  // margin, so the looks that show them start at the same place.
  w.state.archive = [message("a", T0 - 10)];
  await w.look();

  for (const [index, id] of ["b", "c"].entries()) {
    w.state.seconds = T0 + index + 1;
    w.state.archive.push(message(id, T0 - 100 + index));
    assert.deepEqual(ids((await w.look()).structured), [id]);
    assert.equal(w.place()?.previous, T0 - 10 - OVERLAP_SECONDS);
    assert.equal(w.place()?.before, T0 - FIRST_LOOK_SECONDS);
  }

  assert.deepEqual(
    ids((await w.look({ repeat: true })).structured), ["a", "b", "c"]
  );
});

test("A look that ends after two quicker ones leaves before no later than previous", async () => {
  const w = world();

  w.state.archive = [message("a", T0 - 900)];
  await w.look();
  w.state.seconds = T0 + HOUR;

  // While the slow look waits, two looks of the same reader end.
  w.state.duringRead = async () => {
    for (const [id, at] of [["b", 2000], ["c", 3000]] as const) {
      w.state.archive.push(message(id, T0 + at));
      await w.look();
    }
  };
  // The slow look shows something: what it asked for was read before.
  w.state.archive.push(message("x", T0 + 100));
  await w.look();

  const place = w.place()!;

  // "before" was where the slow look started: not earlier, so dropped.
  assert.equal(place.before, undefined);
});

test("A state file without before loads, repeats as before and gets one", async t => {
  const directory = temporaryDirectory();

  t.after(() => rmSync(directory, { recursive: true, force: true }));

  writeFileSync(join(directory, STATE_FILE), JSON.stringify({
    version: 1,
    marks: { "friend-a": { default: {
      place: T0 - 100, previous: T0 - 500, at: T0 - 50, seen: [], times: []
    } } }
  }) + "\n");

  const { value: store, lines } =
    await captureLogs(async () => new FileWhatsNewStore(directory));

  assert.deepEqual(lines, []);

  const w = world(store);
  const again = await w.look({ repeat: true });

  assert.equal(again.structured?.since, iso(T0 - 500));
  assert.ok(again.text.includes(REPEAT_ONE));
  assert.ok(!again.text.includes(REPEAT_FURTHER));

  w.state.seconds = T0 + HOUR;
  w.state.archive = [message("n", T0 + HOUR - 10)];
  await w.look();

  const state = stored(directory) as {
    version: number;
    marks: Record<string, Record<string, Place>>;
  };

  assert.equal(state.version, 1);
  assert.equal(state.marks["friend-a"]!.default!.before, T0 - 500);
  assert.equal(
    new FileWhatsNewStore(directory).get("friend-a", "default")?.before,
    T0 - 500
  );
  assert.ok((await w.look({ repeat: true })).text.includes(REPEAT_FURTHER));
});

test("A before that is not a time, or later than previous, is not used and loses no place", async t => {
  const directory = temporaryDirectory();

  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const entry = { place: 100, previous: 50, at: 110, seen: [] };

  writeFileSync(join(directory, STATE_FILE), JSON.stringify({
    version: 1,
    marks: { "friend-a": {
      text: { ...entry, before: "soon" },
      later: { ...entry, before: 60 },
      equal: { ...entry, before: 50 },
      good: { ...entry, before: 40 }
    } }
  }) + "\n");

  const { value: store, lines } =
    await captureLogs(async () => new FileWhatsNewStore(directory));

  assert.deepEqual(lines, []);
  assert.deepEqual(store.get("friend-a", "text"), entry);
  assert.deepEqual(store.get("friend-a", "later"), entry);
  assert.deepEqual(store.get("friend-a", "equal"), entry);
  assert.ok((await world(store).look({ reader: "equal", repeat: true }))
    .text.includes(REPEAT_ONE));
  assert.deepEqual(store.get("friend-a", "good"), { ...entry, before: 40 });
});

test("repeat goes two answers back on a named link and its sub-readers too", async () => {
  for (const args of [{}, { reader: "digest" }]) {
    const w = await threeLooks(undefined, LINK, args);
    const again = await w.look({ ...args, repeat: true }, LINK);

    assert.equal(again.structured?.since, iso(w.starts[1]!));
    assert.deepEqual(ids(again.structured), ["a", "b", "c"]);
  }

  for (const words of [
    /goes back over at least your last look that showed new messages/,
    /unless peek is true or the answer says otherwise/
  ]) {
    assert.match(WHATS_NEW_LINK_TOOL.description, words);
  }
});

// ---------------------------------------------- settling after trouble

function said(looked: { result: ToolResult }): string {
  const first = looked.result.content[0]!;

  return first.type === "text" ? first.text : "";
}

// Past the 10 minutes after the start.
const CALM = T0 + SETTLE_SECONDS;

test("While settling, a message that arrives late with an old stamp is shown by the next look", async () => {
  const w = world(undefined, true);

  // After a sleep the bridge gets the newest message first.
  w.state.archive = [message("NEWEST", T0 - 10)];
  assert.deepEqual(ids((await w.look()).structured), ["NEWEST"]);

  w.state.archive.push(message("LATE", T0 - HOUR));
  w.state.seconds = T0 + 60;

  const next = await w.look();

  assert.deepEqual(ids(next.structured), ["LATE"]);
  assert.equal(w.place()?.place, T0 - FIRST_LOOK_SECONDS);

  // Nothing twice.
  w.state.seconds = T0 + 120;
  assert.deepEqual(ids((await w.look()).structured), []);
});

test("While settling the place is held, and the answer says so in words and as a field", async () => {
  const w = world(undefined, true);

  w.state.seconds = CALM;
  await w.look();
  w.restart();
  w.state.archive = [message("A", CALM + 50)];
  w.state.seconds = CALM + 60;

  const held = w.place()!.place;
  const { value: looked, events } = await captureLogs(() => w.look());

  assert.equal(looked.structured?.settling, true);
  assert.equal(looked.structured?.place_moved, false);
  assert.equal(looked.structured?.place, iso(held));
  assert.equal(w.place()?.place, held);
  assert.deepEqual(w.place()?.seen, [hash("A")]);
  assert.equal(events[0]?.settling, true);
  assert.equal(events[0]?.placeMoved, false);
  assert.equal(
    said(looked),
    `New messages for reader "default", from ${iso(held)} to ` +
    `${iso(CALM + 60)}. 1 message. ${SETTLING_WORDS} Your place stays ` +
    `at ${iso(held)} for now: what you were shown is left out next time.`
  );
});

test("Not settling: no field, no sentence, the place moves", async () => {
  const w = world(undefined, true);

  w.state.seconds = CALM;
  w.state.archive = [message("A", CALM - 10)];

  const { value: looked, events } = await captureLogs(() => w.look());

  assert.ok(!("settling" in looked.structured!));
  assert.ok(!("settling" in events[0]!));
  assert.equal(looked.structured?.place_moved, true);
  assert.equal(w.place()?.place, CALM - 10 - OVERLAP_SECONDS);
  assert.ok(!said(looked).includes(MORE_CAN_COME));
});

test("The first look after settling moves the place, shows nothing twice and what came late", async () => {
  const w = world(undefined, true);

  w.state.archive = [message("A", T0 - 10)];
  await w.look();
  w.state.seconds = T0 + SETTLE_SECONDS - 1;
  w.state.archive.push(message("B", T0 + 300));
  assert.equal((await w.look()).structured?.settling, true);

  w.state.archive.push(message("LATE", T0 - HOUR));
  w.state.seconds = T0 + SETTLE_SECONDS;

  const after = await w.look();

  assert.ok(!("settling" in after.structured!));
  assert.equal(after.structured?.place_moved, true);
  assert.deepEqual(ids(after.structured), ["LATE"]);
  assert.equal(w.place()?.place, T0 + 300 - OVERLAP_SECONDS);

  w.state.seconds += 60;
  assert.deepEqual(ids((await w.look()).structured), []);
});

test("After trouble, the first good look starts 10 minutes of its own", async () => {
  const failures: [string, (state: ReturnType<typeof world>["state"]) => void][] = [
    ["not connected", state => {
      state.status = text({ connected: false, logged_in: true });
    }],
    ["not logged in", state => {
      state.status = text({ connected: true, logged_in: false });
    }],
    ["status refused", state => {
      state.status = { isError: true, content: [] };
    }],
    ["status unreadable", state => { state.status = text({}); }],
    ["bridge error", state => {
      state.recent = { isError: true, content: [] };
    }],
    ["bridge call failed", state => { state.recent = new Error("down"); }]
  ];

  for (const [label, fail] of failures) {
    const w = world(undefined, true);
    const good = w.state.status;

    w.state.seconds = CALM;
    assert.ok(!("settling" in (await w.look()).structured!), label);

    w.state.seconds = CALM + HOUR;
    fail(w.state);
    await captureLogs(async () => w.look().catch(() => null));
    w.state.status = good;
    w.state.recent = null;

    // Long after the trouble was seen: the 10 minutes start here.
    const back = CALM + 3 * HOUR;

    for (const [after, held] of [
      [0, true], [SETTLE_SECONDS - 1, true], [SETTLE_SECONDS, false]
    ] as const) {
      w.state.seconds = back + after;
      assert.equal(
        (await w.look()).structured?.settling === true, held,
        `${label}: ${after}`
      );
    }
  }
});

test("A look in a long outage, the next one much later: the late message is not passed", async () => {
  const w = world(undefined, true);
  const good = w.state.status;

  w.state.seconds = CALM;
  await w.look();

  const held = w.place()!.place;

  w.state.status = text({ connected: false, logged_in: true });
  w.state.seconds = CALM + 60;
  await captureLogs(() => w.look());

  // Back, and the newest of the backlog is there first.
  w.state.status = good;
  w.state.seconds = CALM + 5 * HOUR;
  w.state.archive = [message("NEWEST", w.state.seconds - 10)];
  assert.deepEqual(ids((await w.look()).structured), ["NEWEST"]);
  assert.equal(w.place()?.place, held);

  w.state.archive.push(message("LATE", CALM + HOUR));
  w.state.seconds += 60;
  assert.deepEqual(ids((await w.look()).structured), ["LATE"]);
});

test("Trouble seen again while settling: the next good look starts 10 minutes anew", async () => {
  const w = world(undefined, true);
  const good = w.state.status;
  const trouble = async (at: number) => {
    w.state.seconds = at;
    w.state.status = text({ connected: false, logged_in: true });
    await captureLogs(() => w.look());
    w.state.status = good;
  };
  const heldAt = async (at: number) => {
    w.state.seconds = at;

    return (await w.look()).structured?.settling === true;
  };

  await trouble(CALM);
  assert.equal(await heldAt(CALM + 100), true);
  await trouble(CALM + 200);
  assert.equal(await heldAt(CALM + 400), true);
  assert.equal(await heldAt(CALM + 400 + SETTLE_SECONDS - 1), true);
  assert.equal(await heldAt(CALM + 400 + SETTLE_SECONDS), false);
});

test("A peek or a cancelled look that found the bridge working starts the 10 minutes", async () => {
  for (const kind of ["peek", "cancelled"]) {
    const w = world(undefined, true);
    const good = w.state.status;

    w.state.seconds = CALM;
    await w.look();
    w.state.status = text({ connected: false, logged_in: true });
    await captureLogs(() => w.look());
    w.state.status = good;

    const before = w.place();

    w.state.seconds = CALM + HOUR;
    w.state.cancelled = kind === "cancelled";
    w.state.archive = [message("A", w.state.seconds - 10)];
    await w.look({ peek: kind === "peek" });
    w.state.cancelled = false;
    assert.deepEqual(w.place(), before, kind);

    w.state.seconds = CALM + HOUR + SETTLE_SECONDS;
    assert.ok(!("settling" in (await w.look()).structured!), kind);
  }
});

test("A look that got no usable answer does not end the trouble", async () => {
  const failures: [string, (state: ReturnType<typeof world>["state"]) => void][] = [
    ["answer unreadable", state => { state.recent = text({}); }],
    ["invalid arguments", () => {}]
  ];

  for (const [label, fail] of failures) {
    const w = world(undefined, true);
    const good = w.state.status;

    w.state.seconds = CALM;
    await w.look();
    w.state.status = text({ connected: false, logged_in: true });
    await captureLogs(() => w.look());
    w.state.status = good;

    w.state.seconds = CALM + HOUR;
    fail(w.state);
    await captureLogs(
      () => w.look(label === "invalid arguments" ? { limit: 0 } : {})
    );
    w.state.recent = null;

    w.state.seconds = CALM + 2 * HOUR;
    assert.equal((await w.look()).structured?.settling, true, label);
  }
});

test("A start is not trouble: a first look long after it does not settle", async () => {
  const w = world(undefined, true);

  w.state.seconds = T0 + HOUR;
  assert.ok(!("settling" in (await w.look()).structured!));
});

test("The mark of trouble is in memory only: a start has its own 10 minutes", async () => {
  const w = world(undefined, true);
  const good = w.state.status;

  w.state.seconds = CALM;
  w.state.status = text({ connected: false, logged_in: true });
  await captureLogs(() => w.look());
  w.state.status = good;
  w.restart();

  w.state.seconds = CALM + SETTLE_SECONDS;
  assert.ok(!("settling" in (await w.look()).structured!));
});

test("Trouble while a look reads holds its place; a look begun while settling holds too", async () => {
  const w = world(undefined, true);

  w.state.seconds = CALM;
  await w.look();
  w.state.seconds = CALM + HOUR;
  w.state.archive = [message("A", CALM + HOUR - 10)];

  const held = w.place()!.place;

  w.state.duringRead = async () => {
    const good = w.state.status;

    w.state.status = text({ connected: false, logged_in: true });
    await w.look();
    w.state.status = good;
  };
  assert.equal((await w.look()).structured?.settling, true);
  assert.equal(w.place()?.place, held);

  // The look that was reading had asked before the trouble: it did
  // not end it. The next good look starts the 10 minutes.
  w.state.seconds = CALM + 2 * HOUR;
  assert.equal((await w.look()).structured?.settling, true);

  // Begun inside the 10 minutes, ended after them: what it read was
  // read while settling.
  w.state.seconds = CALM + 2 * HOUR + SETTLE_SECONDS - 1;
  w.state.readTakes = 5;
  w.state.archive.push(message("B", w.state.seconds));
  assert.equal((await w.look()).structured?.settling, true);
  assert.equal(w.place()?.place, held);
});

test("Each instance settles by itself", async () => {
  const w = world(undefined, true);
  const good = w.state.status;

  w.state.seconds = CALM;
  w.state.status = text({ connected: false, logged_in: true });
  await captureLogs(() => w.look({}, "friend-b"));
  w.state.status = good;

  // A good look of one instance does not end the trouble of another.
  assert.ok(!("settling" in (await w.look()).structured!));
  w.state.seconds = CALM + HOUR;
  assert.equal((await w.look({}, "friend-b")).structured?.settling, true);
  assert.ok(!("settling" in (await w.look()).structured!));
});

test("The clock of the host, set back or forward, moves no end of the settling", async () => {
  for (const jump of [-86400, -3600, 3600, 86400]) {
    const w = world(undefined, true);
    const set = (by: number) => {
      w.state.seconds += by;
      w.state.jumped += by;
    };

    await w.look();
    w.state.seconds = T0 + 100;
    set(jump);
    assert.equal((await w.look()).structured?.settling, true, `${jump}`);
    set(-jump);
    assert.equal((await w.look()).structured?.settling, true, `${jump}`);

    // It ends when 10 minutes have gone by, whatever the clock says.
    set(jump);
    w.state.seconds += SETTLE_SECONDS - 101;
    assert.equal((await w.look()).structured?.settling, true, `${jump}`);
    w.state.seconds += 1;
    assert.ok(!("settling" in (await w.look()).structured!), `${jump}`);
  }
});

test("Restarts every few minutes hold the place, show each message once, and end", async () => {
  const w = world(undefined, true);
  const shown: string[] = [];

  await w.look();

  for (let round = 1; round <= 12; round++) {
    w.state.seconds = T0 + round * 300;
    w.restart();
    w.state.archive.push(message(`m${round}`, w.state.seconds - 10));
    shown.push(...ids((await w.look()).structured));
    assert.equal(w.place()?.place, T0 - FIRST_LOOK_SECONDS);
  }

  assert.deepEqual(shown.sort(), w.state.archive.map(m => m.id).sort());

  w.state.seconds += SETTLE_SECONDS;
  assert.deepEqual(ids((await w.look()).structured), []);
  assert.equal(w.place()?.place, T0 + 12 * 300 - 10 - OVERLAP_SECONDS);
});

test("Lost answers while settling come back with repeat, also after the end", async () => {
  const w = world(undefined, true);

  w.state.seconds = CALM;
  w.state.archive = [message("a", CALM - 10)];
  await w.look();
  w.restart();

  for (const [index, id] of ["b", "c", "d"].entries()) {
    w.state.seconds = CALM + 100 * (index + 1);
    w.state.archive.push(message(id, w.state.seconds - 10));
    assert.deepEqual(ids((await w.look()).structured), [id]);
  }

  // Three answers from one start: previous moved there once.
  assert.equal(w.place()?.previous, CALM - 10 - OVERLAP_SECONDS);
  assert.equal(w.place()?.before, CALM - FIRST_LOOK_SECONDS);

  const again = await w.look({ repeat: true });

  assert.deepEqual(ids(again.structured), ["a", "b", "c", "d"]);
  // Held places: b, c and d started where one look did.
  assert.ok(again.text.includes(REPEAT_FURTHER));
  assert.equal(again.structured?.settling, true);
  assert.equal(again.structured?.place_moved, false);
  assert.equal(w.place()?.place, CALM - 10 - OVERLAP_SECONDS);

  // The look that ends the settling shows e; repeat still reaches all.
  w.state.seconds = CALM + 100 + SETTLE_SECONDS;
  w.state.archive.push(message("e", w.state.seconds - 10));
  assert.deepEqual(ids((await w.look()).structured), ["e"]);
  assert.deepEqual(
    ids((await w.look({ repeat: true })).structured),
    ["a", "b", "c", "d", "e"]
  );
});

test("A peek while settling writes nothing and says both things", async () => {
  const w = world(undefined, true);

  w.state.seconds = CALM;
  await w.look();
  w.restart();
  w.state.archive = [message("A", CALM)];
  w.state.seconds = CALM + 60;

  const before = w.place();
  const peeked = await w.look({ peek: true });

  assert.deepEqual(w.place(), before);
  assert.equal(peeked.structured?.settling, true);
  assert.ok(said(peeked).includes(SETTLING_WORDS));
  assert.match(said(peeked), /Your place was not moved \(peek\)\./);
});

test("The limit and the older call while settling: what was left out comes next", async () => {
  const w = world(undefined, true);

  w.state.archive = [
    message("a", T0 - 30), message("b", T0 - 20), message("c", T0 - 10)
  ];

  const first = await w.look({ limit: 1 });

  assert.deepEqual(ids(first.structured), ["c"]);
  assert.equal(first.structured?.truncated, true);
  assert.deepEqual(first.structured?.older, {
    since: iso(T0 - FIRST_LOOK_SECONDS),
    until: iso(T0 - 9),
    limit: MAX_LIMIT
  });

  w.state.seconds = T0 + 60;
  assert.deepEqual(ids((await w.look()).structured), ["a", "b"]);
});

test("Held past the bridge's 500 and 1000 hashes: every answer with more says truncated", async () => {
  const w = world(undefined, true);
  const have = new Set<string>();
  let silent = 0;

  await w.look();

  for (let round = 0; round < 5; round++) {
    w.state.seconds = T0 + 100 * (round + 1);
    w.restart();

    for (let n = 0; n < 250; n++) {
      w.state.archive.push(
        message(`r${round}-${n}`, w.state.seconds - 250 + n)
      );
    }

    const looked = await w.look({ limit: MAX_LIMIT });

    for (const id of ids(looked.structured)) have.add(id);

    const older = looked.structured?.older;

    if (w.state.archive.length > MAX_LIMIT && older === null) silent++;
  }

  assert.equal(silent, 0);
  assert.ok(w.place()!.seen.length <= 1000);
  assert.equal(w.place()?.place, T0 - FIRST_LOOK_SECONDS);
  // Every new message was in an answer.
  assert.equal(have.size, w.state.archive.length);

  // A message with an old stamp among more than 500 is not in the
  // answer, and the answer says truncated and names the call.
  w.state.archive.push(message("OLD-LATE", T0 - HOUR));

  const looked = await w.look();

  assert.equal(looked.structured?.truncated, true);
  assert.ok(follow(
    w.state.archive, looked.structured, said(looked)
  ).includes("OLD-LATE"));
});

test("Every first look carries the sentence about a fresh link, and no other look", async () => {
  const w = world();

  for (const [args, scope, first] of [
    [{ peek: true }, "friend-a", true],
    [{}, "friend-a", true],
    [{}, "friend-a", false],
    [{ repeat: true }, "friend-a", false],
    [{}, LINK, true],
    [{}, LINK, false],
    [{ reader: "task" }, LINK, true]
  ] as const) {
    assert.equal(
      said(await w.look(args, scope)).includes(FIRST_LOOK_WORDS), first
    );
  }
});

test("Through the Gateway: a start holds places for 10 minutes, then they move", async () => {
  await withFixture(async fixture => {
    const key = give(fixture, "friend-a");
    const client = await fixture.connectPath(`/c/${key}/mcp`);
    const bridge = fixture.network.bridges["friend-a"];

    const first = await fixture.call(client, "whats_new");

    assert.ok(first.text.includes(SETTLING_WORDS));
    assert.ok(first.text.includes(FIRST_LOOK_WORDS));

    fixture.clock.now += SETTLE_SECONDS * 1000;
    assert.ok(
      !(await fixture.call(client, "whats_new")).text.includes(SETTLING_WORDS)
    );

    bridge.mode = "down";
    await fixture.call(client, "whats_new");
    bridge.mode = "ok";

    assert.ok(
      (await fixture.call(client, "whats_new")).text.includes(NOT_ASKED_WORDS)
    );
  });
});

// ------------------------------------- what the answer says, by cause

test("The settling is 10 minutes", () => {
  assert.equal(SETTLE_SECONDS, 600);
});

test("The answer says why the place is held", async () => {
  type State = ReturnType<typeof world>["state"];
  const cases: [string, (state: State) => void, string][] = [
    ["not connected", state => {
      state.status = text({ connected: false, logged_in: true });
    }, NOT_CONNECTED_WORDS],
    ["not logged in", state => {
      state.status = text({ connected: true, logged_in: false });
    }, NOT_CONNECTED_WORDS],
    ["status refused", state => {
      state.status = { isError: true, content: [] };
    }, NOT_ASKED_WORDS],
    ["status unreadable", state => { state.status = text({}); },
      NOT_ASKED_WORDS],
    ["bridge error", state => {
      state.recent = { isError: true, content: [] };
    }, NOT_ASKED_WORDS],
    ["bridge call failed", state => { state.recent = new Error("down"); },
      NOT_ASKED_WORDS]
  ];

  for (const [label, fail, words] of cases) {
    const w = world(undefined, true);
    const good = w.state.status;

    // Also inside the 10 minutes of the start: the later cause counts.
    assert.ok(said(await w.look()).includes(SETTLING_WORDS), label);
    w.state.seconds = T0 + 60;
    fail(w.state);
    await captureLogs(async () => w.look().catch(() => null));
    w.state.status = good;
    w.state.recent = null;
    w.state.seconds = T0 + HOUR;

    const answer = said(await w.look());

    assert.ok(answer.includes(words), `${label}: ${answer}`);
    assert.equal(answer.split(MORE_CAN_COME).length, 2, label);
  }
});

// 700 messages stamped before the start, three to a second.
test("While the place is held, a cut answer does not call older messages the newest", async () => {
  const w = world(undefined, true);

  w.state.archive = crowd(700);

  const first = await w.look();

  assert.match(first.text, /only the newest are here\./);

  w.state.seconds = T0 + 60;

  const second = await w.look();

  assert.equal(second.structured?.truncated, true);
  assert.match(
    second.text,
    /More arrived than fit in one answer: only the newest of those you were not shown yet are here\./
  );
  assert.doesNotMatch(second.text, /only the newest are here/);
});

test("A repeat that is cut says so, and claims nothing it did not deliver", async () => {
  const w = world(undefined, true);

  w.state.seconds = CALM;
  w.state.archive = [message("first", CALM - 10)];
  await w.look();
  w.restart();

  for (let i = 0; i < 200; i++) {
    w.state.archive.push(message(`new${i}`, CALM + 300 + i));
  }

  w.state.seconds = CALM + 500;
  assert.equal((await w.look()).structured?.total, 200);

  // A backlog with older stamps: shown by this look, which is lost.
  for (let i = 0; i < 30; i++) {
    w.state.archive.push(message(`back${i}`, CALM + 100 + i));
  }

  w.state.seconds += 60;
  assert.equal((await w.look()).structured?.total, 30);

  const again = await w.look({ repeat: true });

  assert.equal(again.structured?.truncated, true);
  assert.ok(!ids(again.structured).some(id => id.startsWith("back")));
  assert.ok(again.text.includes(
    "(a repeat, cut: not all of it fits in this answer, so it may not " +
    "hold your last look)."
  ));
  assert.doesNotMatch(again.text, /it covers|shown to you before/);
  assert.match(
    again.text,
    /only the newest are here\. For the older ones call recent_messages with since /
  );
});

test("After the place moved on, the notes of what is behind it are dropped", async () => {
  const w = world(undefined, true);

  w.state.archive = [message("a", T0 - 1000), message("b", T0 - 900)];
  await w.look();
  assert.deepEqual(w.place()?.times, [T0 - 1000, T0 - 900]);

  w.state.seconds = CALM + HOUR;
  w.state.archive.push(message("c", CALM + HOUR - 10));
  await w.look();
  assert.deepEqual(w.place()?.seen, [hash("c")]);
});

test("Through the Gateway: trouble of one account holds no other account's place", async () => {
  await withFixture(async fixture => {
    const clients = [];

    for (const instance of ["friend-a", "friend-b"] as const) {
      clients.push(await fixture.connectPath(
        `/c/${give(fixture, instance)}/mcp`
      ));
    }

    const [a, b] = clients as [typeof clients[0], typeof clients[0]];
    const bridge = fixture.network.bridges["friend-a"];

    fixture.clock.now += SETTLE_SECONDS * 1000;
    bridge.mode = "down";
    await fixture.call(a!, "whats_new");
    bridge.mode = "ok";

    assert.ok(
      !(await fixture.call(b!, "whats_new")).text.includes(MORE_CAN_COME)
    );
    assert.ok(
      (await fixture.call(a!, "whats_new")).text.includes(NOT_ASKED_WORDS)
    );
  });
});

test("Through the Gateway: a clock set back and forward again ends no settling", async () => {
  await withFixture(async fixture => {
    const client = await fixture.connectPath(
      `/c/${give(fixture, "friend-a")}/mcp`
    );
    const set = (seconds: number) => {
      fixture.clock.now += seconds * 1000;
      fixture.clock.jumped += seconds * 1000;
    };
    const held = async () =>
      (await fixture.call(client, "whats_new")).text.includes(MORE_CAN_COME);

    assert.equal(await held(), true);
    set(-3600);
    assert.equal(await held(), true);
    set(3600);
    assert.equal(await held(), true);
    set(SETTLE_SECONDS + 60);
    assert.equal(await held(), true);

    // Time that went by ends it.
    fixture.clock.now += SETTLE_SECONDS * 1000;
    assert.equal(await held(), false);
  });
});
