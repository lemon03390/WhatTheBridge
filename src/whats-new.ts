// whats_new: "what arrived since I last looked?" without the assistant
// having to remember a time.
//
// The bridge already answers "what arrived since <time>?"
// (recent_messages). This tool keeps the time: one place for each
// reader of each account. A reader is an assistant: when the same
// connector is added to two assistants, each gives its own name and
// keeps its own place.
//
// The place is the Gateway's own note. Nothing in WhatsApp changes:
// no message is marked as read.
//
// The rule behind every choice here: a message shown twice is a small
// fault, a message never shown is a large one.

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
    "unless peek is true. If the answer of your last call did not " +
    "reach you, call again with repeat true: it starts where that " +
    "call started and shows everything again. No message is marked " +
    "as read in WhatsApp. For a fixed time window use " +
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
          "true: start where your last call started, for an answer " +
          "that did not reach you (default false)"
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
    // The tool reads WhatsApp and changes nothing there. What it
    // writes is its own note of where the reader stopped. A caller
    // that gives up before the answer is ready moves no place, and
    // two calls at once get the same answer.
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false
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

const READER = /^[a-z0-9][a-z0-9_-]{0,31}$/;

// The form of an instance name. A state file with another kind of
// scope is not ours.
const SCOPE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

// ---------------------------------------------------------------- store

// All times are Unix seconds.
export interface Place {
  // Where the next look starts.
  place: number;
  // Where the last look started.
  previous: number;
  // When the last look ended, by the clock of this host. Used only
  // to find a reader that has not looked for a long time.
  at: number;
  // Hashes of the messages at or after `place` that a look has shown.
  seen: string[];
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
  remove(scope: string, reader: string): void;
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

function copy(place: Place): Place {
  return { ...place, seen: [...place.seen] };
}

export class MemoryWhatsNewStore implements WhatsNewStore {
  protected readonly marks: Marks = new Map();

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
  }

  remove(scope: string, reader: string): void {
    this.marks.get(scope)?.delete(reader);
  }
}

export const STATE_FILE = "whats-new.json";

// One small JSON file:
//   { "version": 1,
//     "marks": { scope: { reader: { place, previous, at, seen } } } }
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

    let data: unknown;

    try {
      data = JSON.parse(content);
    } catch {
      data = null;
    }

    if (
      !isRecord(data) ||
      data.version !== 1 ||
      !isRecord(data.marks)
    ) {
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
          super.set(scope, reader, {
            place: entry.place,
            previous: entry.previous,
            at: entry.at,
            seen: entry.seen
          });
        } else {
          dropped++;
        }
      }
    }

    if (dropped > 0) {
      this.lostAt = Date.now() / 1000;

      // The file as it was is copied aside: the first save writes
      // the good entries only.
      console.warn(JSON.stringify({
        event: "whats_new_state_unreadable",
        reason: "invalid_entries",
        dropped,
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

  override remove(scope: string, reader: string): void {
    super.remove(scope, reader);
    this.save();
  }

  private save(): void {
    const marks: Record<string, Record<string, Place>> = {};

    for (const [name, ofScope] of this.marks) {
      if (ofScope.size > 0) {
        marks[name] = Object.fromEntries(ofScope);
      }
    }

    const content = JSON.stringify({ version: 1, marks }) + "\n";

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

export interface WhatsNewContext {
  store: WhatsNewStore;
  // The account the places belong to: the instance and the subject
  // of the registry entry of the verified caller. Never request input.
  scope: string;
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

function parseInput(given: Record<string, unknown>): Input | string {
  for (const name of Object.keys(given)) {
    if (!ARGUMENTS.includes(name)) {
      return `Unknown argument. Arguments: ${ARGUMENTS.join(", ")}.`;
    }
  }

  // Some assistants send null for an argument they leave out.
  const args = Object.fromEntries(
    Object.entries(given).filter(([, value]) => value !== null)
  );

  const reader = args.reader ?? "default";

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

// The reader of the account that looked longest ago, when that is
// long enough ago to give up its slot.
function idleReader(
  store: WhatsNewStore,
  scope: string,
  now: number
): string | null {
  let idle: { reader: string; at: number } | null = null;

  for (const reader of store.readers(scope)) {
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
// idle reader gives up its slot for it.
function slotFor(
  store: WhatsNewStore,
  scope: string,
  now: number
): { free: boolean; giveUp: string | null } {
  if (store.readers(scope).length < MAX_READERS) {
    return { free: true, giveUp: null };
  }

  const giveUp = idleReader(store, scope, now);

  return { free: giveUp !== null, giveUp };
}

export async function whatsNew(
  context: WhatsNewContext,
  args: Record<string, unknown>,
  callBridge: CallBridge
): Promise<ToolResult> {
  const input = parseInput(args);

  if (typeof input === "string") {
    return refuse("invalid_arguments", input);
  }

  const { store, scope } = context;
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
    !slotFor(store, scope, now).free
  ) {
    return refuse(
      "too_many_readers",
      `This account already has ${MAX_READERS} readers. Use one ` +
      `of them: ${store.readers(scope).join(", ")}.`
    );
  }

  // A bridge that is not connected to WhatsApp has an archive that
  // stands still. Its answer would be "nothing new", and what
  // WhatsApp delivers after the bridge is back would look as if it
  // had been there. So: no look, no move.
  const status = await callBridge("connection_status", {});

  if (status.isError === true) {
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
    return refuse(
      "status_unreadable",
      "The WhatsApp connection could not be checked, so nothing was " +
      "read and your place was not moved. Try again later."
    );
  }

  if (!state.connected || !state.logged_in) {
    return refuse(
      "not_connected",
      "WhatsApp is not connected now, so new messages cannot be " +
      "read. Your place was not moved. Call connection_status for " +
      "the details."
    );
  }

  const firstLook = last === null;
  const repeated = last !== null && input.repeat;

  // The clock of this host is used for the first look only. After
  // it, a place is a time of WhatsApp (see below), so a clock that is
  // wrong, or was wrong once, hides nothing.
  const since = last === null
    ? now - FIRST_LOOK_SECONDS
    : repeated ? last.previous : last.place;

  // What this reader was shown is left out below; a repeated look
  // shows everything again.
  const already = new Set(repeated || last === null ? [] : last.seen);

  // The bridge returns the newest when more match than the limit, and
  // what was shown before is among them. So it is asked for that many
  // more, and the answer is cut to the limit after the shown ones are
  // left out.
  const wanted = input.limit ?? DEFAULT_LIMIT;
  const asked = Math.min(MAX_LIMIT, wanted + already.size);

  const result = await callBridge("recent_messages", {
    since: iso(since),
    ...(input.includeFromMe ? { include_from_me: true } : {}),
    ...(input.limit !== null || asked !== DEFAULT_LIMIT
      ? { limit: asked }
      : {})
  });

  if (result.isError === true) {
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

  // From here to the end nothing waits: what is read from the store
  // now is what is written.
  const ended = seconds();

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

  const target = newest === null
    ? base
    : Math.max(base, newest - OVERLAP_SECONDS);

  // What the next look must leave out: what this reader was shown
  // before and now. A message with no time could be after the place.
  const noted = returned
    .filter(entry => entry.time === null || entry.time >= target)
    .map(entry => entry.hash);

  const seen = [...new Set([...(written?.seen ?? []), ...noted])]
    .slice(-MAX_SEEN);

  const kept: unknown[] = [];
  let shown = 0;

  chats.forEach((chat, index) => {
    const messages = returned
      .filter(entry => entry.chat === index && entry.fresh)
      .map(entry => entry.item);

    shown += messages.length;

    if (messages.length > 0) kept.push({ ...chat.record, messages });
  });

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
    ? slotFor(store, scope, ended)
    : { free: true, giveUp: null };

  const move = !input.peek && !cancelled && slot.free;
  const next = move ? target : null;

  const window =
    `from ${iso(since)} to ${iso(now)}` +
    (firstLook
      ? store.placesLost
        ? " (the saved places could not be read when the server " +
          "started, so this is a first look again: the last 24 hours)."
        : " (first look: the last 24 hours)."
      : repeated
        ? " (the same start as your last call)."
        : ".");

  const older = truncated
    ? (shown === 0
        ? "The newest messages were shown to you before, and more " +
          "arrived than fit in one answer. "
        : "More arrived than fit in one answer: only the newest " +
          "are here. ") +
      "For the older ones call recent_messages with since " +
      iso(since) +
      (oldest === null
        ? " and until set to the time of the oldest message below."
        : ` and until ${iso(oldest)}.`)
    : null;

  const structured = {
    reader,
    since: iso(since),
    until: iso(now),
    first_look: firstLook,
    places_lost: firstLook && store.placesLost,
    repeated,
    place_moved: next !== null,
    place: next !== null
      ? iso(next)
      : last === null ? null : iso(last.place),
    truncated,
    older: truncated
      ? {
          since: iso(since),
          until: oldest === null ? null : iso(oldest)
        }
      : null,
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
      written.previous === since &&
      ended - written.at < AT_REFRESH_SECONDS &&
      ended >= written.at &&
      written.seen.length === seen.length &&
      written.seen.every((hash, index) => hash === seen[index]);

    // The place first: it is kept in memory even when the write to
    // disk fails. Then the slot that was given up.
    try {
      if (!same) {
        store.set(scope, reader, {
          place: next,
          // For a repeated look this is the start of the look it
          // repeats, so repeat can be asked again.
          previous: since,
          at: ended,
          seen
        });
      }
    } catch (error) {
      failures++;
      logFailure(error);
    }

    if (slot.giveUp !== null) {
      try {
        store.remove(scope, slot.giveUp);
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
    placeMoved: next !== null,
    truncated,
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

    next !== null
      ? `Your place is now ${iso(next)}.`
      : input.peek
        ? "Your place was not moved (peek)."
        : !slot.free
          ? `Your place was not kept: this account already has ` +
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
