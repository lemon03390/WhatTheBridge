// whats_new: "what arrived since I last looked?" without the assistant
// having to remember a time.
//
// The bridge already answers "what arrived since <time>?"
// (recent_messages). This tool keeps the time: one place for each
// reader of each account. A reader is an assistant. Each assistant can
// have a link of its own (links.ts): its places are then in a scope of
// their own, and its reader needs no name. On the first link of an
// account, a name tells two readers apart.
//
// The place is the Gateway's own note. Nothing in WhatsApp changes:
// no message is marked as read.
//
// The rule behind every choice here: a message shown twice is a small
// fault, a message never shown is a large one.
//
// For a while after a start or after trouble with the bridge the place
// is held ("settling", below).

import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync
} from "node:fs";
import { dirname, join } from "node:path";

import { requestLogFields } from "./request-context.js";
import type { callUpstreamTool } from "./upstream/client.js";

export const WHATS_NEW_TOOL = Object.freeze({
  name: "whats_new",
  title: "What's new",
  description:
    "Messages that arrived since you last called this tool, across " +
    "all chats, for questions like \"anything new?\" or \"what did I " +
    "miss?\". The server remembers where you stopped, so you give no " +
    "time. Pass your own assistant name as reader (for example " +
    "\"claude\"): each reader has its own place, so two assistants on " +
    "the same account do not take each other's news. The first call " +
    "of a reader covers the last 24 hours. A call moves your place " +
    "unless peek is true or the answer says otherwise. If the answer of your last call did not " +
    "reach you, call again with repeat true: it goes back over at " +
    "least your last look that showed new messages (a peek never " +
    "counts), and shows again what was shown, as far as one answer " +
    "holds; the answer says how far back it went. " +
    "No message is marked as read in WhatsApp. For a fixed time " +
    "window use " +
    "recent_messages.",
  inputSchema: {
    type: "object" as const,
    properties: {
      reader: {
        type: "string",
        description:
          "Your assistant name, the same in every call: 1 to 32 " +
          "letters, digits, hyphens or underscores (default: " +
          "\"default\")"
      },
      peek: {
        type: "boolean",
        description:
          "true: look without moving your place (default false)"
      },
      repeat: {
        type: "boolean",
        description:
          "true: go back over at least your last look that showed new " +
          "messages (a peek never counts), for an answer that did not " +
          "reach you, as far as one answer holds; the answer says how " +
          "far back it went (default false)"
      },
      include_from_me: {
        type: "boolean",
        description:
          "also return messages the user sent (default false)"
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 500,
        description: "maximum messages in total (default 200)"
      }
    },
    additionalProperties: false
  },
  annotations: {
    // Marked as reading, on purpose: the tool changes nothing in
    // WhatsApp. What it writes is the Gateway's own note of where the
    // reader stopped, and a client that asked the person to confirm
    // every "what is new?" would defeat the tool.
    //
    // A client that trusts the hint may send the call again by
    // itself. A retry after the first call moved the place gets only
    // what came since; "repeat" brings back the rest, also when the
    // retry showed new messages if the reader has a "before" (below).
    // Else, and after two such retries, recent_messages with a time is
    // what is left. A caller that closes its request before the
    // answer is ready moves no place; a notifications/cancelled sent
    // as a request of its own is not noticed. Two calls at once get
    // the same answer.
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false
  }
});

// What a request by a named link sees. The link is the assistant, so
// no name is asked for. The first link and the sign-in keep the words
// above: an assistant there that passes its own name goes on doing so,
// and keeps its place.
export const WHATS_NEW_LINK_TOOL = Object.freeze({
  ...WHATS_NEW_TOOL,
  description: WHATS_NEW_TOOL.description.replace(
    "Pass your own assistant name as reader (for example " +
    "\"claude\"): each reader has its own place, so two assistants on " +
    "the same account do not take each other's news. The first call " +
    "of a reader covers the last 24 hours.",
    "Leave reader out. Pass it only when the user gave a name for a " +
    "separate place, for example a scheduled task: each reader has " +
    "its own place. A first look covers the last 24 hours, unless " +
    "the answer says that it starts elsewhere."
  ),
  inputSchema: {
    ...WHATS_NEW_TOOL.inputSchema,
    properties: {
      ...WHATS_NEW_TOOL.inputSchema.properties,
      reader: {
        type: "string",
        description:
          "Leave out. Only for a separate place that the user named " +
          "(for example a scheduled task), the same name in every " +
          "call: 1 to 32 letters, digits, hyphens or underscores"
      }
    }
  }
});

// The first look of a reader.
export const FIRST_LOOK_SECONDS = 24 * 60 * 60;

// The place is set this long before the newest message the bridge
// had. A message that WhatsApp stamped earlier can reach the bridge
// later: by a moment in normal use, by longer when the bridge has
// just come back and WhatsApp is still handing over what waited. With
// this margin the next look still finds it. The messages at or after
// the place that a look has shown are remembered (as hashes) and not
// shown again.
export const OVERLAP_SECONDS = 120;

// The bridge's own default and maximum for one answer
// (internal/mcpserver/recent.go).
export const DEFAULT_LIMIT = 200;
export const MAX_LIMIT = 500;

// A look that changes nothing but the time of the look is written
// only when the stored time is this old. The time is used to find a
// reader that has been idle for 30 days.
export const AT_REFRESH_SECONDS = 24 * 60 * 60;

// The latest time a state file may hold (the year 9999). A larger
// number is not a time.
const MAX_TIME = 253402300799;

// One account has a few assistants. The limit keeps a caller from
// growing the state without end.
export const MAX_READERS = 16;

// A reader that did not look for this long gives up its slot when a
// new reader needs one.
export const READER_IDLE_SECONDS = 30 * 24 * 60 * 60;

// A named link is one assistant: its own reader, whose name is the
// link's, and a few more, for example for a scheduled task.
export const MAX_LINK_READERS = 4;

const READER = /^[a-z0-9][a-z0-9_-]{0,31}$/;

// The form of an instance name. A state file with another kind of
// scope is not ours.
const SCOPE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

// ---------------------------------------------------------------- store

// All times are Unix seconds.
export interface Place {
  // Where the next look starts.
  place: number;
  // Where the last look that was noted and showed new messages
  // started (the first look, when none has).
  previous: number;
  // What `previous` was before it last moved on: where repeat starts,
  // so that a retry which shows new messages does not put repeat past
  // the answer that was lost. Absent after a first look and in a state
  // file of an earlier version (repeat then starts at `previous`).
  // Never later than `previous`.
  before?: number;
  // When the last look ended, by the clock of this host. Used only
  // to find a reader that has not looked for a long time.
  at: number;
  // Hashes of the messages at or after `place` that a look has shown.
  seen: string[];
  // The time of the message of each hash in `seen`, in the same
  // order, or null for a message with no time. It tells which hashes
  // can still match. A state file of an earlier version has none.
  times?: (number | null)[];
}

export interface WhatsNewStore {
  // True when places are written to disk.
  readonly persistent: boolean;
  // True when saved places could not be read at a recent start: a
  // reader without a place may have had one.
  readonly placesLost: boolean;
  get(scope: string, reader: string): Place | null;
  readers(scope: string): string[];
  // set and remove throw when the change could not be written to
  // disk. The change is kept in memory in that case too.
  set(scope: string, reader: string, place: Place): void;
  // note: remember that this reader's place was given up, so that it
  // is told when it comes back (readers of named links only).
  remove(scope: string, reader: string, note?: boolean): void;
  // True from such a removal until the reader has a place again.
  gaveUp(scope: string, reader: string): boolean;
  // True for a reader of a named link that "forget" took away
  // (readers.ts), until it has a place again.
  wasReset(scope: string, reader: string): boolean;
}

type Marks = Map<string, Map<string, Place>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value)
  );
}

function isTime(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_TIME
  );
}

const SEEN = /^[a-f0-9]{16}$/;

// More than one look can show: 500 messages.
const MAX_SEEN = 1000;

function isSeen(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_SEEN &&
    value.every(item => typeof item === "string" && SEEN.test(item))
  );
}

// Times that do not fit their hashes are not used: the hashes are
// then read as those of an earlier version, and stay.
function isTimes(
  value: unknown,
  count: number
): value is (number | null)[] {
  return (
    Array.isArray(value) &&
    value.length === count &&
    value.every(item => item === null || isTime(item))
  );
}

function copy(place: Place): Place {
  return {
    ...place,
    seen: [...place.seen],
    ...(place.times ? { times: [...place.times] } : {})
  };
}

export class MemoryWhatsNewStore implements WhatsNewStore {
  protected readonly marks: Marks = new Map();
  // scope -> readers whose place was given up, the oldest first.
  protected readonly givenUp = new Map<string, Set<string>>();
  // scope -> the forgotten readers of a named link, the oldest first,
  // each with the place an older Gateway reads for it.
  protected readonly resets = new Map<string, Map<string, Place>>();

  get persistent(): boolean {
    return false;
  }

  get placesLost(): boolean {
    return false;
  }

  get(scope: string, reader: string): Place | null {
    const found = this.marks.get(scope)?.get(reader);

    return found ? copy(found) : null;
  }

  readers(scope: string): string[] {
    return [...(this.marks.get(scope)?.keys() ?? [])].sort();
  }

  set(scope: string, reader: string, place: Place): void {
    const ofScope = this.marks.get(scope) ?? new Map<string, Place>();

    ofScope.set(reader, copy(place));
    this.marks.set(scope, ofScope);
    this.givenUp.get(scope)?.delete(reader);
    this.resets.get(scope)?.delete(reader);
  }

  remove(scope: string, reader: string, note = false): void {
    this.marks.get(scope)?.delete(reader);

    if (note) this.noteGivenUp(scope, reader);
  }

  gaveUp(scope: string, reader: string): boolean {
    return this.givenUp.get(scope)?.has(reader) === true;
  }

  wasReset(scope: string, reader: string): boolean {
    return this.resets.get(scope)?.has(reader) === true;
  }

  // At most as many as an account has readers: the oldest is dropped.
  protected noteReset(scope: string, reader: string, place: Place): void {
    const ofScope = this.resets.get(scope) ?? new Map<string, Place>();

    ofScope.delete(reader);
    ofScope.set(reader, place);

    for (const oldest of ofScope.keys()) {
      if (ofScope.size <= MAX_READERS) break;

      ofScope.delete(oldest);
    }

    this.resets.set(scope, ofScope);
  }

  // At most as many as an account has readers: the oldest is dropped.
  protected noteGivenUp(scope: string, reader: string): void {
    const names = this.givenUp.get(scope) ?? new Set<string>();

    names.add(reader);

    for (const oldest of names) {
      if (names.size <= MAX_READERS) break;

      names.delete(oldest);
    }

    this.givenUp.set(scope, names);
  }
}

// What a state file holds. "ok: false": not a state file of this
// version. An entry or a note that is not ours is left out and counted.
export type StateContent =
  | { ok: false }
  | {
      ok: true;
      marks: [scope: string, reader: string, place: Place][];
      givenUp: [scope: string, reader: string][];
      // Entries with "reset": true: forgotten readers of named links.
      reset: [scope: string, reader: string, place: Place][];
      dropped: number;
      droppedGivenUp: number;
    };

// Reads the text of a state file. It touches no file: the store and the
// reader list (readers.ts) both use it.
export function parseState(content: string): StateContent {
  let data: unknown;

  try {
    data = JSON.parse(content);
  } catch {
    // Not JSON is one way not to be a state file: the caller says so.
    data = null;
  }

  if (!isRecord(data) || data.version !== 1 || !isRecord(data.marks)) {
    return { ok: false };
  }

  const marks: [string, string, Place][] = [];
  const reset: [string, string, Place][] = [];
  let dropped = 0;

  for (const [scope, ofScope] of Object.entries(data.marks)) {
    if (!SCOPE.test(scope) || !isRecord(ofScope)) {
      dropped++;
      continue;
    }

    for (const [reader, entry] of Object.entries(ofScope)) {
      if (
        READER.test(reader) &&
        isRecord(entry) &&
        isTime(entry.place) &&
        isTime(entry.previous) &&
        isTime(entry.at) &&
        isSeen(entry.seen)
      ) {
        (entry.reset === true ? reset : marks).push([scope, reader, {
          place: entry.place,
          previous: entry.previous,
          at: entry.at,
          seen: entry.seen,
          ...(isTimes(entry.times, entry.seen.length)
            ? { times: entry.times }
            : {}),
          // One that does not fit is not used: repeat then starts
          // at previous.
          ...(isTime(entry.before) && entry.before < entry.previous
            ? { before: entry.before }
            : {})
        }]);
      } else {
        dropped++;
      }
    }
  }

  return {
    ok: true, marks, reset, dropped, ...parseGivenUp(data.givenUp)
  };
}

function parseGivenUp(givenUp: unknown) {
  const found: [string, string][] = [];
  let droppedGivenUp =
    givenUp === undefined || isRecord(givenUp) ? 0 : 1;

  for (const [scope, names] of Object.entries(
    isRecord(givenUp) ? givenUp : {}
  )) {
    if (!SCOPE.test(scope) || !Array.isArray(names)) {
      droppedGivenUp++;
      continue;
    }

    for (const name of names) {
      if (typeof name === "string" && READER.test(name)) {
        found.push([scope, name]);
      } else {
        droppedGivenUp++;
      }
    }
  }

  return { givenUp: found, droppedGivenUp };
}

export const STATE_FILE = "whats-new.json";

// One small JSON file:
//   { "version": 1,
//     "marks": { scope: { reader:
//       { place, previous, at, seen, times, before } } } }
// "times" and "before" may be missing: the files of an earlier version
// have none, and an earlier version reads a file that has them (and
// leaves them out when it writes). So does "givenUp": { scope: [reader] }, which a
// file has only when a reader of a named link gave up its place.
//
// An entry can have "reset": true: "forget" (readers.ts) took away
// that reader of a named link. This version reads it as no place, and
// the reader's next look covers 24 hours. An earlier version does not
// know the field: it reads a place 24 hours before the forget, so it
// shows more, never less, and leaves the field out when it writes.
//
// It holds names, times and hashes only: no message content, no
// phone number.
//
// The directory must exist and be writable by the Gateway. The
// Gateway does not make it: a mistyped path must not become a new,
// empty directory beside the mounted one.
//
// One Gateway process for one directory. Two would each write what
// they hold and undo each other's places.
export class FileWhatsNewStore extends MemoryWhatsNewStore {
  readonly path: string;

  // When this process found saved places it could not read (Unix
  // seconds), or null.
  private lostAt: number | null = null;

  // The cause, when the state file is there and could not be opened.
  private readError: unknown = null;

  // What the state file holds, as far as this process knows.
  private onDisk: string | null = null;

  override get persistent(): boolean {
    return true;
  }

  // Said to readers for as long as a reader keeps its slot: one that
  // had a place and comes back later than that would have lost it
  // anyway.
  override get placesLost(): boolean {
    return (
      this.lostAt !== null &&
      Date.now() / 1000 - this.lostAt < READER_IDLE_SECONDS
    );
  }

  // A copy of a state file this process will not use as it is, kept
  // beside it under a name with the time. Returns the name, or null
  // when it could not be kept.
  private setAside(move: boolean): string | null {
    const name =
      `${STATE_FILE}.unreadable-${Math.floor(Date.now() / 1000)}`;

    try {
      const target = join(dirname(this.path), name);

      if (move) {
        renameSync(this.path, target);
      } else {
        copyFileSync(this.path, target);
      }

      return name;
    } catch {
      return null;
    }
  }

  constructor(directory: string) {
    super();

    this.path = join(directory, STATE_FILE);

    let content: string;

    try {
      content = readFileSync(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }

      // The file is there and cannot be opened. It is left as it
      // is, and the start check refuses to go on (probe): a first
      // save would otherwise write over places that are only out of
      // reach for a moment.
      this.lostAt = Date.now() / 1000;
      this.readError = error;

      console.warn(JSON.stringify({
        event: "whats_new_state_unreadable",
        reason: "read_failed",
        code: errorCode(error)
      }));

      return;
    }

    const state = parseState(content);

    if (!state.ok) {
      this.lostAt = Date.now() / 1000;

      // Not ours, or of another release. It is moved aside, so the
      // first save does not destroy it.
      console.warn(JSON.stringify({
        event: "whats_new_state_unreadable",
        reason: "invalid_content",
        keptAs: this.setAside(true)
      }));

      return;
    }

    // An entry that is not ours is left out; the others are kept.
    for (const [scope, reader, place] of state.marks) {
      super.set(scope, reader, place);
    }

    for (const [scope, reader, place] of state.reset) {
      this.noteReset(scope, reader, place);
    }

    // A note that is not ours is left out: no place depends on it.
    for (const [scope, reader] of state.givenUp) {
      if (!this.get(scope, reader)) this.noteGivenUp(scope, reader);
    }

    if (state.droppedGivenUp > 0) {
      console.warn(JSON.stringify({
        event: "whats_new_state_unreadable",
        reason: "invalid_given_up",
        dropped: state.droppedGivenUp
      }));
    }

    if (state.dropped > 0) {
      this.lostAt = Date.now() / 1000;

      // The file as it was is copied aside: the first save writes
      // the good entries only.
      console.warn(JSON.stringify({
        event: "whats_new_state_unreadable",
        reason: "invalid_entries",
        dropped: state.dropped,
        keptAs: this.setAside(false)
      }));
    } else {
      this.onDisk = content;
    }
  }

  // Throws when the directory is missing or cannot be written now.
  // Called once at the start, so a wrong mount stops the start and
  // does not show only at the first look.
  probe(): void {
    if (this.readError !== null) throw this.readError;

    // A file is made in the directory and taken away again. The
    // state file itself is not touched. It fails with the cause: no
    // such directory, not a directory, no permission, no space.
    const trial = join(
      dirname(this.path),
      `${STATE_FILE}.${randomBytes(8).toString("hex")}.probe`
    );

    try {
      const file = openSync(trial, "wx", 0o600);

      try {
        writeSync(file, "\n");
        fsyncSync(file);
      } finally {
        closeSync(file);
      }
    } finally {
      rmSync(trial, { force: true });
    }
  }

  override set(scope: string, reader: string, place: Place): void {
    super.set(scope, reader, place);
    this.save();
  }

  override remove(scope: string, reader: string, note = false): void {
    super.remove(scope, reader, note);
    this.save();
  }

  // Takes these places, and the notes of them, away with one write
  // (readers.ts, with no Gateway running). A reader of a named link is
  // marked, so that its next look does not start where a reader of the
  // first link stood. "now" is in Unix seconds. Throws when the file
  // could not be written; it is then as it was.
  forget(
    readers: readonly [scope: string, reader: string][],
    now: number
  ): void {
    for (const [scope, reader] of readers) {
      this.marks.get(scope)?.delete(reader);
      this.givenUp.get(scope)?.delete(reader);

      // "_" stands in the scope of a named link only.
      if (scope.includes("_")) {
        const place = now - FIRST_LOOK_SECONDS;

        this.noteReset(
          scope, reader, { place, previous: place, at: now, seen: [] }
        );
      }
    }

    this.save();
  }

  private save(): void {
    const marks: Record<string, Record<string, unknown>> = {};

    for (const [name, ofScope] of this.marks) {
      if (ofScope.size > 0) {
        marks[name] = Object.fromEntries(ofScope);
      }
    }

    for (const [name, ofScope] of this.resets) {
      for (const [reader, place] of ofScope) {
        (marks[name] ??= {})[reader] = { ...place, reset: true };
      }
    }

    const givenUp: Record<string, string[]> = {};

    for (const [name, names] of this.givenUp) {
      if (names.size > 0) givenUp[name] = [...names];
    }

    const content = JSON.stringify({
      version: 1,
      marks,
      ...(Object.keys(givenUp).length > 0 ? { givenUp } : {})
    }) + "\n";

    // Nothing to write when the file holds this already.
    if (content === this.onDisk) return;

    // Written beside the file under a name of its own, flushed, and
    // moved over it: a reader of the file sees the old content or the
    // new, never a part.
    const temporary =
      `${this.path}.${randomBytes(8).toString("hex")}.tmp`;

    try {
      const file = openSync(temporary, "wx", 0o600);

      try {
        writeSync(file, content);
        fsyncSync(file);
      } finally {
        closeSync(file);
      }

      renameSync(temporary, this.path);
    } catch (error) {
      rmSync(temporary, { force: true });

      throw error;
    }

    this.onDisk = content;

    // The new name is on disk only when the directory is flushed
    // too. Not every file system allows that; the file itself is
    // flushed in any case.
    try {
      const directory = openSync(dirname(this.path), "r");

      try {
        fsyncSync(directory);
      } finally {
        closeSync(directory);
      }
    } catch {
      // See above.
    }
  }
}

export function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;

  return typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code)
    ? code
    : "unknown";
}

// ----------------------------------------------------------------- tool

// What a bridge tool returns, and so what this tool returns.
export type ToolResult = Awaited<ReturnType<typeof callUpstreamTool>>;

// After a sleep of the machine, a restart of the bridge or a new link,
// WhatsApp hands over what waited, and the newest can come first. A
// place that moved then would pass messages that are not there yet. So
// for a while a look answers as usual and notes what it showed, and
// does not move the place: what comes late is found by the next look.
// Nothing is shown twice for it, up to the bounds of MAX_SEEN and of
// one answer.
//
// That while is:
// - 10 minutes from the start of the Gateway. A start is not trouble a
//   look saw: the backlog has these minutes whether anybody looks or
//   not;
// - after a look saw trouble (not connected, status unreadable, a
//   bridge error, a failed call): until a good look, and 10 minutes
//   from that one. The trouble can last far longer than 10 minutes, and
//   the backlog starts when it ends.
// A good look is one that got the bridge's list, also a peek or a
// cancelled one: it saw a working bridge.
//
// The bridge says no time of its connection, so this is what the
// Gateway saw itself. It does not cover trouble no look saw, or a
// backlog that takes longer.
//
// The 10 minutes are measured on a clock that only goes forward, not on
// the clock of the host: that one can be set, and would then end them
// early or stretch them. Such a clock can stand still while the machine
// sleeps: the place is then held longer, which skips nothing.
export const SETTLE_SECONDS = 10 * 60;

// Why the place is held.
export type SettlingCause = "start" | "not_connected" | "not_asked";

export interface Settling {
  // Why the place is held now, or null when it is not.
  active(): SettlingCause | null;
  // A look saw trouble.
  note(cause: Exclude<SettlingCause, "start">): void;
  // Called before the bridge is asked. The function it gives is called
  // when the bridge gave a usable answer: it starts the 10 minutes
  // after trouble. It does nothing when trouble was seen in between:
  // the answer is older than that trouble.
  watch(): () => void;
}

// The settling of each instance, for one run of the Gateway. In memory
// only: a start settles by itself. "elapsed" is in milliseconds and
// never goes back.
export function createSettling(
  elapsed: () => number
): (instance: string) => Settling {
  const length = SETTLE_SECONDS * 1000;
  const atStart = elapsed() + length;
  const states = new Map<string, {
    troubled: boolean;
    seen: number;
    until: number;
    cause: SettlingCause;
  }>();

  return instance => {
    const state = states.get(instance) ??
      { troubled: false, seen: 0, until: atStart, cause: "start" as const };

    states.set(instance, state);

    return {
      active() {
        return state.troubled || elapsed() < state.until
          ? state.cause
          : null;
      },
      note(cause) {
        state.troubled = true;
        state.cause = cause;
        state.seen++;
      },
      watch() {
        const seen = state.seen;

        return () => {
          if (state.troubled && state.seen === seen) {
            state.troubled = false;
            state.until = elapsed() + length;
          }
        };
      }
    };
  };
}

// What the answer says first while the place is held.
const SETTLING_WORDS: Record<SettlingCause, string> = {
  start: "This server was started a short time ago",
  not_connected: "An earlier look found WhatsApp not connected",
  not_asked:
    "An earlier look could not get an answer from the WhatsApp bridge"
};

export interface WhatsNewContext {
  // Absent: no look settles. app.ts always gives it.
  settling?: Settling;
  store: WhatsNewStore;
  // The account the places belong to: the instance and the subject
  // of the registry entry of the verified caller. Never request input.
  // For a named link: that of the account, "_" and the link's name.
  scope: string;
  // Set for a named link: its name, and the scope of the account's
  // first link.
  link?: { name: string; firstScope: string };
  // Milliseconds, as Date.now().
  now: () => number;
  // True when the caller has gone (the request was cancelled). Then
  // the answer reaches nobody and the place must not move.
  cancelled?: () => boolean;
}

type CallBridge = (
  name: string,
  args: Record<string, unknown>
) => Promise<ToolResult>;

type Reason =
  | "invalid_arguments"
  | "too_many_readers"
  | "status_unreadable"
  | "not_connected"
  | "bridge_error"
  | "answer_unreadable";

// Every look that reads nothing says why, to the assistant and in
// the log.
function refuse(
  reason: Reason,
  text: string,
  bridgeWords: ToolResult["content"] = []
): ToolResult {
  console.warn(JSON.stringify({
    event: "whats_new_refused",
    ...requestLogFields(),
    reason
  }));

  return {
    isError: true,
    content: [{ type: "text" as const, text }, ...bridgeWords]
  };
}

// What a bridge tool returned, as an object: the structured content
// when the bridge sends it, else the JSON of its text.
function payloadOf(result: ToolResult): Record<string, unknown> | null {
  if (isRecord(result.structuredContent)) {
    return result.structuredContent;
  }

  if (!Array.isArray(result.content)) return null;

  for (const item of result.content) {
    if (item.type !== "text") continue;

    try {
      const parsed: unknown = JSON.parse(item.text);

      if (isRecord(parsed)) return parsed;
    } catch {
      // Not JSON: look at the next item.
    }
  }

  return null;
}

function iso(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace(".000Z", "Z");
}

// The time of a message of the bridge, or null.
function timeOf(message: unknown): number | null {
  const stamp = isRecord(message) ? message.timestamp : null;

  if (typeof stamp !== "string") return null;

  const seconds = Math.floor(Date.parse(stamp) / 1000);

  return isTime(seconds) ? seconds : null;
}

// A short hash that stands for one message of one chat. The state
// file holds these and never a chat or a message id.
function hashOf(chat: string, message: unknown): string {
  const id = isRecord(message) ? message.id : null;

  // The bridge gives every message an id. One without it is told by
  // all it holds.
  const key = typeof id === "string" && id !== ""
    ? id
    : `\n${JSON.stringify(message)}`;

  return createHash("sha256")
    .update(`${chat}\n${key}`)
    .digest("hex")
    .slice(0, 16);
}

interface Chat {
  jid: string;
  record: Record<string, unknown>;
  messages: unknown[];
}

// The chats of an answer of recent_messages, or null when one of
// them is not a chat with a list of messages (then the answer is not
// the bridge's list as this code knows it).
function chatsOf(list: unknown[]): Chat[] | null {
  const chats: Chat[] = [];

  for (const item of list) {
    if (!isRecord(item) || !Array.isArray(item.messages)) return null;

    chats.push({
      jid: typeof item.jid === "string" ? item.jid : "",
      record: item,
      messages: item.messages
    });
  }

  return chats;
}

interface Input {
  reader: string;
  peek: boolean;
  repeat: boolean;
  includeFromMe: boolean;
  limit: number | null;
}

const ARGUMENTS = ["reader", "peek", "repeat", "include_from_me", "limit"];

// unnamed: the reader of a call that names none.
function parseInput(
  given: Record<string, unknown>,
  unnamed: string
): Input | string {
  for (const name of Object.keys(given)) {
    if (!ARGUMENTS.includes(name)) {
      return `Unknown argument. Arguments: ${ARGUMENTS.join(", ")}.`;
    }
  }

  // Some assistants send null for an argument they leave out.
  const args = Object.fromEntries(
    Object.entries(given).filter(([, value]) => value !== null)
  );

  const reader = args.reader ?? unnamed;

  if (typeof reader !== "string" || !READER.test(reader.toLowerCase())) {
    return "reader must be 1 to 32 letters, digits, hyphens or " +
      "underscores, starting with a letter or a digit.";
  }

  for (const name of ["peek", "repeat", "include_from_me"] as const) {
    if (args[name] !== undefined && typeof args[name] !== "boolean") {
      return `${name} must be true or false.`;
    }
  }

  const limit = args.limit;

  if (
    limit !== undefined &&
    (typeof limit !== "number" ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 500)
  ) {
    return "limit must be a whole number from 1 to 500.";
  }

  return {
    reader: reader.toLowerCase(),
    peek: args.peek === true,
    repeat: args.repeat === true,
    includeFromMe: args.include_from_me === true,
    limit: limit === undefined ? null : limit as number
  };
}

// The reader of these that looked longest ago, when that is long
// enough ago to give up its slot.
function idleReader(
  store: WhatsNewStore,
  scope: string,
  readers: string[],
  now: number
): string | null {
  let idle: { reader: string; at: number } | null = null;

  for (const reader of readers) {
    const at = store.get(scope, reader)?.at;

    if (at !== undefined && (idle === null || at < idle.at)) {
      idle = { reader, at };
    }
  }

  return idle !== null && now - idle.at > READER_IDLE_SECONDS
    ? idle.reader
    : null;
}

// Whether a reader that has no place may take one now, and which
// idle reader gives up its slot for it. The own reader of a named link
// always has its place: it is not one of those counted, and it gives
// up its place to nobody.
function slotFor(
  context: WhatsNewContext,
  reader: string,
  now: number
): { free: boolean; giveUp: string | null } {
  const { store, scope, link } = context;

  if (reader === link?.name) {
    return { free: true, giveUp: null };
  }

  const others = store.readers(scope).filter(name => name !== link?.name);
  const most = link ? MAX_LINK_READERS - 1 : MAX_READERS;

  if (others.length < most) {
    return { free: true, giveUp: null };
  }

  const giveUp = idleReader(store, scope, others, now);

  return { free: giveUp !== null, giveUp };
}

// The readers of a named link, its own first, whether it has looked
// or not.
function linkReaders(context: WhatsNewContext, name: string): string[] {
  return [
    name,
    ...context.store.readers(context.scope).filter(other => other !== name)
  ];
}

// Where a reader of a named link that has no place starts, when
// something says more than "24 hours ago": where the reader of the
// same name stood on the first link (a link named for an assistant
// goes on where that assistant stopped), or the link's own place. With
// both, the earlier one: a message shown twice is the smaller fault.
function startOf(
  context: WhatsNewContext,
  reader: string
): { since: number; from: string } | null {
  const { store, scope, link } = context;

  // A forgotten reader starts 24 hours back.
  if (!link || store.wasReset(scope, reader)) return null;

  const own = reader === link.name ? null : store.get(scope, link.name);
  const old = store.get(link.firstScope, reader);

  if (old && (!own || old.place <= own.place)) {
    return {
      since: old.place,
      from: `from where the reader "${reader}" of your first link stood`
    };
  }

  return own
    ? {
        since: own.place,
        from: `from where the reader "${link.name}" of this link stands`
      }
    : null;
}

export async function whatsNew(
  context: WhatsNewContext,
  args: Record<string, unknown>,
  callBridge: CallBridge
): Promise<ToolResult> {
  const input = parseInput(args, context.link?.name ?? "default");

  if (typeof input === "string") {
    return refuse("invalid_arguments", input);
  }

  const { store, scope, link } = context;
  const { reader } = input;

  const seconds = () => Math.floor(context.now() / 1000);

  const now = seconds();
  const last = store.get(scope, reader);

  // A new reader needs a slot. A look that keeps no place (peek)
  // needs none. Asked here to refuse before the bridge is called, and
  // again when the place is written.
  if (
    last === null &&
    !input.peek &&
    !slotFor(context, reader, now).free
  ) {
    return refuse(
      "too_many_readers",
      link
        ? `This link already has ${MAX_LINK_READERS} readers (its own ` +
          `and ${MAX_LINK_READERS - 1} more). Leave reader out, or use ` +
          `one of them: ${linkReaders(context, link.name).join(", ")}.`
        : `This account already has ${MAX_READERS} readers. Use one ` +
          `of them: ${store.readers(scope).join(", ")}.`
    );
  }

  // Asked before the bridge is read, and again after it: what was read
  // while settling stays so.
  const settlingAtStart = context.settling?.active() ?? null;
  const worked = context.settling?.watch();

  // A call that fails is trouble too. It is not handled here: the
  // caller of whatsNew logs it.
  const ask: CallBridge = async (name, toolArgs) => {
    try {
      return await callBridge(name, toolArgs);
    } catch (error) {
      context.settling?.note("not_asked");
      throw error;
    }
  };

  // A bridge that is not connected to WhatsApp has an archive that
  // stands still. Its answer would be "nothing new", and what
  // WhatsApp delivers after the bridge is back would look as if it
  // had been there. So: no look, no move.
  const status = await ask("connection_status", {});

  if (status.isError === true) {
    context.settling?.note("not_asked");

    return refuse(
      "status_unreadable",
      "The WhatsApp connection could not be checked, so nothing was " +
      "read and your place was not moved. Try again later.",
      Array.isArray(status.content) ? status.content : []
    );
  }

  const state = payloadOf(status);

  // "Not connected" is said only on the bridge's own word. An answer
  // without these two fields says nothing about WhatsApp.
  if (
    !state ||
    typeof state.connected !== "boolean" ||
    typeof state.logged_in !== "boolean"
  ) {
    context.settling?.note("not_asked");

    return refuse(
      "status_unreadable",
      "The WhatsApp connection could not be checked, so nothing was " +
      "read and your place was not moved. Try again later."
    );
  }

  if (!state.connected || !state.logged_in) {
    context.settling?.note("not_connected");

    return refuse(
      "not_connected",
      "WhatsApp is not connected now, so new messages cannot be " +
      "read. Your place was not moved. Call connection_status for " +
      "the details."
    );
  }

  const firstLook = last === null;
  // Asked before anything is written: a new place clears the note.
  const cameBack = firstLook && link !== undefined &&
    store.gaveUp(scope, reader);
  const repeated = last !== null && input.repeat;

  // The clock of this host is used for the first look only. After
  // it, a place is a time of WhatsApp (see below), so a clock that is
  // wrong, or was wrong once, hides nothing.
  const start = firstLook ? startOf(context, reader) : null;
  const since = last === null
    ? start?.since ?? now - FIRST_LOOK_SECONDS
    : repeated ? last.before ?? last.previous : last.place;

  // What this reader was shown is left out below; a repeated look
  // shows everything again.
  const already = new Set(repeated || last === null ? [] : last.seen);

  // The bridge returns the newest when more match than the limit, and
  // what was shown before is among them. So it is asked for that many
  // more, and the answer is cut to the limit after the shown ones are
  // left out.
  const wanted = input.limit ?? DEFAULT_LIMIT;
  const asked = Math.min(MAX_LIMIT, wanted + already.size);

  const result = await ask("recent_messages", {
    since: iso(since),
    ...(input.includeFromMe ? { include_from_me: true } : {}),
    ...(input.limit !== null || asked !== DEFAULT_LIMIT
      ? { limit: asked }
      : {})
  });

  if (result.isError === true) {
    context.settling?.note("not_asked");

    // The bridge's own words go to the assistant unchanged.
    return refuse(
      "bridge_error",
      "The new messages could not be read. Your place was not moved.",
      Array.isArray(result.content) ? result.content : []
    );
  }

  const payload = payloadOf(result);

  const chats =
    payload && Array.isArray(payload.chats)
      ? chatsOf(payload.chats)
      : null;

  // An answer that is not the bridge's list of chats (another bridge
  // version, a page of a proxy, an empty answer) is no ground to
  // move the place.
  if (
    !payload ||
    chats === null ||
    typeof payload.truncated !== "boolean"
  ) {
    return refuse(
      "answer_unreadable",
      "The bridge's answer could not be read, so your place was not " +
      "moved. Use recent_messages with a time."
    );
  }

  // The bridge gave its list: after trouble, the 10 minutes start now.
  worked?.();

  // From here to the end nothing waits: what is read from the store
  // now is what is written.
  const ended = seconds();
  const held = context.settling?.active() ?? settlingAtStart;
  const settling = held !== null;

  // Every message of the answer, with what is needed to sort it.
  interface Entry {
    chat: number;
    item: unknown;
    time: number | null;
    hash: string;
    fresh: boolean;
  }

  const entries: Entry[] = [];

  chats.forEach((chat, index) => {
    for (const item of chat.messages) {
      const hash = hashOf(chat.jid, item);

      entries.push({
        chat: index,
        item,
        time: timeOf(item),
        hash,
        fresh: !already.has(hash)
      });
    }
  });

  // More fresh messages than were asked for: the oldest are left out
  // of this answer. They are not noted as shown, so a later look
  // that reaches them shows them.
  const fresh = entries.filter(entry => entry.fresh);

  const left = new Set(
    fresh.length > wanted
      ? [...fresh]
          // A message with no time counts as new.
          .sort((a, b) => (a.time ?? Infinity) - (b.time ?? Infinity))
          .slice(0, fresh.length - wanted)
      : []
  );

  const returned = entries.filter(entry => !left.has(entry));
  const truncated = payload.truncated || left.size > 0;

  // The times of what is shown. A stamp later than the clock of this
  // host counts as now: a place ahead of the clock would hide what
  // WhatsApp stamps before it.
  let oldestShown: number | null = null;
  let oldestReturned: number | null = null;
  let newest: number | null = null;

  for (const entry of returned) {
    if (entry.time === null) continue;

    if (oldestReturned === null || entry.time < oldestReturned) {
      oldestReturned = entry.time;
    }

    if (entry.fresh &&
        (oldestShown === null || entry.time < oldestShown)) {
      oldestShown = entry.time;
    }

    const counted = Math.min(entry.time, ended);

    if (newest === null || counted > newest) newest = counted;
  }

  // Where the messages that are not in this answer end. Those this
  // code left out are older than the oldest it shows. Those the
  // bridge cut off are older than everything it returned.
  const oldest = left.size > 0 ? oldestShown : oldestReturned;

  // The place is a time of WhatsApp: a margin before the newest
  // message the bridge had. A message that WhatsApp stamped earlier
  // and hands over later, within the margin, is found by the next
  // look. With no message the place stays. It never goes back, and a
  // slower look does not put it behind the one a quicker look wrote.
  const written = store.get(scope, reader);
  const base = written?.place ?? last?.place ?? since;

  // While settling the place stays: what was shown is noted below, and
  // a late message is found from the same place.
  const target = newest === null || settling
    ? base
    : Math.max(base, newest - OVERLAP_SECONDS);

  // What the next look must leave out: what this reader was shown
  // before and now, as far as it can still come back. The next looks
  // ask from the place or later, so a message before the place cannot.
  // Each hash is kept with the time of its message.
  const times = new Map<string, number | null>();

  if (written) {
    // A state file of an earlier version has no times. A hash of it
    // was noted by a look whose newest message was at most this late:
    // that look set the place no earlier than 120 seconds before it.
    // (A message stamped ahead of the clock can be later. When the
    // answer holds it, its own time is taken below.)
    const latest = Math.min(
      MAX_TIME,
      Math.max(written.place + OVERLAP_SECONDS, written.at)
    );

    written.seen.forEach((hash, index) => {
      const time = written.times?.[index];

      times.set(hash, time === undefined ? latest : time);
    });
  }

  for (const entry of returned) {
    // A message with no time could be after the place.
    if (
      times.has(entry.hash) ||
      entry.time === null ||
      entry.time >= target
    ) {
      times.set(entry.hash, entry.time);
    }
  }

  const remembered = [...times]
    .filter(([, time]) => time === null || time >= target)
    .slice(-MAX_SEEN);

  const seen = remembered.map(([hash]) => hash);

  const kept: unknown[] = [];
  let shown = 0;

  chats.forEach((chat, index) => {
    const messages = returned
      .filter(entry => entry.chat === index && entry.fresh)
      .map(entry => entry.item);

    shown += messages.length;

    if (messages.length > 0) kept.push({ ...chat.record, messages });
  });

  // Where repeat will start, two answers back. A look with nothing new
  // leaves both alone (it may be the retry of a caller whose last
  // answer was lost), and so does a repeat.
  const unchanged = written !== null && (shown === 0 || repeated);
  const previous = unchanged ? written.previous : since;
  // `before` takes the old `previous` only when `previous` moves on.
  // Two looks from one start leave it, and so does a slow look that
  // started earlier than a quicker one noted: repeat then goes further
  // back, never less far.
  const earlier = written !== null && written.previous < previous
    ? written.previous
    : written?.before;
  const before = earlier !== undefined && earlier < previous
    ? earlier
    : undefined;

  const list = {
    ...payload,
    chats: kept,
    truncated,
    ...(typeof payload.total === "number" ? { total: shown } : {})
  };

  const total = typeof payload.total === "number" ? shown : null;

  // A new reader needs its slot now; another look may have taken the
  // last one meanwhile.
  const cancelled = context.cancelled?.() === true;
  const slot = written === null
    ? slotFor(context, reader, ended)
    : { free: true, giveUp: null };

  const move = !input.peek && !cancelled && slot.free;
  const next = move ? target : null;

  const window =
    `from ${iso(since)} to ${iso(now)}` +
    (start
      ? ` (first look of this reader: ${start.from}).` +
        (store.placesLost
          ? " The saved places could not be read when the server " +
            "started, so this reader may have had a place of its own."
          : "")
      : firstLook
      ? store.placesLost
        ? " (the saved places could not be read when the server " +
          "started, so this is a first look again: the last 24 hours)."
        : " (first look: the last 24 hours)."
      : repeated && truncated
        // Nothing is claimed for a repeat that does not fit: the look
        // it was asked for can be among what was left out.
        ? " (a repeat, cut: not all of it fits in this answer, so it " +
          "may not hold your last look)."
      : repeated
        // With "before" the start is earlier than that of the last
        // look with new messages. Without it (a state file of an
        // earlier version, or no later start yet) nothing tells
        // whether a look before that one is in the window.
        ? last.before !== undefined
          ? " (a repeat: it covers your last look that showed new " +
            "messages and at least one look before it)."
          : " (a repeat: it covers your last look that showed new " +
            "messages, but maybe none before it: recent_messages with " +
            "a time has anything older)."
        : ".");

  // The call for the messages that are not here. The bridge's until
  // is exclusive and a stamp is a whole second: one second is added,
  // so that the others of the second of the cut are in the window.
  const olderCall = truncated
    ? {
        since: iso(since),
        until: oldest === null
          ? null
          : iso(Math.max(oldest, since) + 1),
        // What the bridge gives at most. With its default of 200 the
        // older ones would be cut again sooner.
        limit: MAX_LIMIT,
        // The bridge leaves the user's own messages out by default.
        ...(input.includeFromMe ? { include_from_me: true } : {})
      }
    : null;

  // A message shown before and not here is newer than one that is
  // here: "the newest" would then be false (above all while the place
  // is held).
  const passed = oldestShown !== null && returned.some(entry =>
    !entry.fresh && entry.time !== null && entry.time > oldestShown!
  );

  const older = olderCall !== null
    ? (shown === 0
        ? "The newest messages were shown to you before, and more " +
          "arrived than fit in one answer. "
        : passed
          ? "More arrived than fit in one answer: only the newest of " +
            "those you were not shown yet are here. "
          : "More arrived than fit in one answer: only the newest " +
            "are here. ") +
      "For the older ones call recent_messages with since " +
      olderCall.since +
      ", until " +
      (olderCall.until ??
        "set to one second after the time of the oldest message below") +
      (input.includeFromMe
        ? `, limit ${MAX_LIMIT} and include_from_me true.`
        : ` and limit ${MAX_LIMIT}.`) +
      // That call can be cut too: the bridge returns the newest, so
      // only an earlier until reaches the rest.
      " While that answer says truncated is true, call again with the " +
      "same arguments, but until set to one second after the oldest " +
      "message in that answer, in any chat. If that would not change " +
      `until, more than ${MAX_LIMIT} messages share one second: take ` +
      "one second off until instead, and tell the user that " +
      "list_messages has the rest of that second. Stop when until is " +
      "not after since. A few messages you already have may come again."
    : null;

  const structured = {
    reader,
    since: iso(since),
    until: iso(now),
    first_look: firstLook,
    places_lost: firstLook && store.placesLost,
    repeated,
    place_moved: next !== null && !settling,
    place: next !== null
      ? iso(next)
      : last === null ? null : iso(last.place),
    truncated,
    ...(settling ? { settling: true } : {}),
    older: olderCall,
    total,
    messages: list
  };

  const body = JSON.stringify(list);

  // Everything above is ready. The place is the last thing that can
  // fail, and its failure is part of the answer.
  // true: on disk. false: the write failed. null: nothing was
  // written to disk (no move, or no state directory).
  let saved: boolean | null = null;

  if (next !== null) {
    const logFailure = (error: unknown) => {
      console.warn(JSON.stringify({
        event: "whats_new_state_write_failed",
        ...requestLogFields(),
        code: errorCode(error)
      }));
    };

    let failures = 0;

    // Nothing to write when the look changed nothing but its time,
    // and the stored time is recent enough for finding idle readers.
    const same =
      written !== null &&
      written.place === next &&
      written.previous === previous &&
      written.before === before &&
      ended - written.at < AT_REFRESH_SECONDS &&
      ended >= written.at &&
      written.seen.length === seen.length &&
      written.seen.every((hash, index) => hash === seen[index]) &&
      written.times !== undefined &&
      written.times.every(
        (time, index) => time === remembered[index]?.[1]
      );

    // The place first: it is kept in memory even when the write to
    // disk fails. Then the slot that was given up.
    try {
      if (!same) {
        store.set(scope, reader, {
          place: next,
          previous,
          ...(before === undefined ? {} : { before }),
          at: ended,
          seen,
          times: remembered.map(([, time]) => time)
        });
      }
    } catch (error) {
      failures++;
      logFailure(error);
    }

    if (slot.giveUp !== null) {
      try {
        store.remove(scope, slot.giveUp, link !== undefined);
      } catch (error) {
        failures++;
        logFailure(error);
      }
    }

    saved = failures > 0 ? false : store.persistent ? true : null;
  }

  console.log(JSON.stringify({
    event: "whats_new",
    ...requestLogFields(),
    reader,
    firstLook,
    repeated,
    placeMoved: next !== null && !settling,
    truncated,
    ...(settling ? { settling: true } : {}),
    ...(cancelled ? { cancelled: true } : {})
  }));

  const lines = [
    `New messages for reader "${reader}", ${window}`,

    total === null || (truncated && shown === 0)
      ? null
      : total === 0
        ? "Nothing new."
        : `${total} message${total === 1 ? "" : "s"}.`,

    older,

    held !== null
      ? `${SETTLING_WORDS[held]}: older messages can still arrive, and ` +
        "your next call shows what has arrived by then."
      : null,

    next !== null
      ? settling
        ? `Your place stays at ${iso(next)} for now: what you were ` +
          "shown is left out next time."
        : `Your place is now ${iso(next)}.`
      : input.peek
        ? "Your place was not moved (peek)."
        : !slot.free
          ? link
            ? `Your place was not kept: this link already has ` +
              `${MAX_LINK_READERS} readers.`
            : `Your place was not kept: this account already has ` +
              `${MAX_READERS} readers.`
          : "Your place was not moved.",

    saved === false
      ? "The place could not be saved to disk: after a restart of " +
        "the server this reader goes back to its last saved place, " +
        "or to a first look."
      : null,

    slot.giveUp !== null && next !== null
      ? `The reader "${slot.giveUp}" had not looked for 30 days and ` +
        "gave up its place for this one."
      : null,

    cameBack
      ? `The reader "${reader}" had not looked for more than 30 days ` +
        "and its place was given up. So this look starts at " +
        `${iso(since)}, not where the reader stopped: messages in ` +
        "between are not shown here, and recent_messages with a time " +
        "has them."
      : null,

    link && firstLook && reader !== link.name
      ? store.readers(scope).length > 0
        ? `Readers of the link "${link.name}" with a place: ` +
          `${store.readers(scope).join(", ")}.`
        : `No reader of the link "${link.name}" has a place yet.`
      : null,

    // The first history of a new link can still be on its way.
    firstLook
      ? "If WhatsApp was linked a short time ago, older chats may still " +
        "be loading: recent_messages with a time finds them later."
      : null
  ];

  return {
    content: [
      {
        type: "text" as const,
        text: lines.filter(line => line !== null).join(" ")
      },
      { type: "text" as const, text: body }
    ],
    structuredContent: { ...structured, place_saved: saved }
  };
}
