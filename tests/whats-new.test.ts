// whats_new: the Gateway remembers where each reader of an account
// stopped, and asks the bridge for what arrived since.
//
// The rule under test: a message shown twice is a small fault, a
// message never shown is a large one. So a place is a time of
// WhatsApp, not of this host; it moves only after the bridge really
// answered while connected; and it moves for nobody who has gone.
//
// The bridge of these tests keeps an archive and answers as the real
// one: messages at or after "since", the newest when more than the
// limit match.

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
  MAX_READERS,
  MemoryWhatsNewStore,
  OVERLAP_SECONDS,
  READER_IDLE_SECONDS,
  STATE_FILE,
  WHATS_NEW_TOOL,
  whatsNew,
  type Place,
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
  const limit = typeof args.limit === "number" ? args.limit : 200;

  const matching = archive
    .filter(item => stamp(item) >= since)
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

// A bridge with an archive, and a clock.
function world(store: WhatsNewStore = new MemoryWhatsNewStore()) {
  const state = {
    seconds: T0,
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

  async function look(
    args: Record<string, unknown> = {},
    scope = "friend-a"
  ) {
    const result = await whatsNew(
      {
        store,
        scope,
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

  return { state, store, look, asked, place };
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
    seen: [hash("NEWEST")]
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
  assert.doesNotMatch(second.text, /first look|same start/);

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
  assert.equal(
    repeated.structured?.since,
    iso(T0 - 5000 - OVERLAP_SECONDS)
  );
  // Everything from that start, also what was shown.
  assert.deepEqual(ids(repeated.structured), ["MID", "NEW", "OLD"]);
  assert.match(repeated.text, /\(the same start as your last call\)/);
  assert.equal(repeated.structured?.place_moved, true);
  assert.equal(w.place()?.place, T0 + 4000 - OVERLAP_SECONDS);
  // The start of the look it repeats is kept: repeat can be asked
  // again.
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
  const until = iso(T0 - 4000);

  assert.ok(said.includes(
    `call recent_messages with since ${since} and until ${until}.`
  ));
  assert.deepEqual(structured?.older, { since, until });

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
    until: iso(T0 + 110)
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
    until: iso(T0 - 10)
  });
  assert.ok(second.text.includes(
    `call recent_messages with since ${iso(T0 - 10 - OVERLAP_SECONDS)} ` +
    `and until ${iso(T0 - 10)}.`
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
    until: iso(T0 + 110)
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
      seen: [hash("SECRET-ID")]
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
