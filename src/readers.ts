// The list and the reset of the reading places of whats_new.
//
// "list" reads the state file and writes nothing: it can run beside the
// Gateway, which replaces that file whole.
//
// "forget" writes it. A running Gateway holds the places in memory and
// would write them back at its next save, so the Gateway must be
// stopped. This process cannot see a Gateway in another container. It
// refuses when a Gateway answers at the listen address of its own
// settings, as it does when the command is run inside the Gateway's
// container; for the rest, whoever runs it stops the Gateway first
// (./setup.sh readers forget does).
//
// A link is named "default" (the first link of an account, and its
// OAuth sign-in) or by its own name. The state file can hold the places
// of several accounts; then the account stands in front, as the
// instance and six signs made from the scope
// ("friend-a.3f9a1c:default"). A name depends on its own scope only,
// never on what else the file holds. Nothing printed holds the hash of
// the account that the scope has.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { errorFields } from "./error-fields.js";
import { ENVIRONMENT, hostForUrl, loadConfig } from "./settings.js";
import {
  FileWhatsNewStore,
  STATE_FILE,
  parseState,
  type Place,
  type StateContent
} from "./whats-new.js";

export interface ReadersOutput {
  out(line: string): void;
  err(line: string): void;
}

const USAGE = [
  "usage: readers-cli list",
  "       readers-cli forget <link> [<reader>]",
  "",
  "list    the reading places of whats_new: link, reader, place and last",
  "        look. It changes nothing and can run beside the Gateway.",
  "forget  takes away the place of one reader of a link, or of all its",
  "        readers. Their next look covers the last 24 hours.",
  "        The Gateway must be stopped: a running one writes its places",
  "        back. This command sees only a Gateway at its own listen",
  "        address, not one in another container.",
  "",
  "<link> and <reader> are as list prints them. default is the first link."
];

// The words "forget" takes: ./setup.sh takes the same
// (tests/support/reader-words.ts).
const LINK_WORD = /^[a-z0-9][a-z0-9.:-]*$/;
const READER_WORD = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

type Loaded = Extract<StateContent, { ok: true }>;

interface Named {
  scope: string;
  reader: string;
  // As list prints it.
  link: string;
  // With the account in front, which "forget" takes too.
  full: string;
  // Null: only a note that the place was given up, or that the reader
  // was forgotten.
  place: Place | null;
  forgotten: boolean;
}

// The scope of app.ts: instance, "-", 12 signs of a hash of the account
// subject, and for a named link "_" and its name.
function partsOf(scope: string): { account: string; link: string } {
  const at = scope.indexOf("_");

  return at === -1
    ? { account: scope, link: "default" }
    : { account: scope.slice(0, at), link: scope.slice(at + 1) };
}

function namesOf(state: Loaded): Named[] {
  const found = [
    ...state.marks.map(([scope, reader, place]) =>
      ({ scope, reader, place: place as Place | null, forgotten: false })),
    ...state.givenUp
      .filter(([scope, reader]) => !state.marks.some(
        ([other, name]) => other === scope && name === reader
      ))
      .map(([scope, reader]) =>
        ({ scope, reader, place: null, forgotten: false })),
    ...state.reset.map(([scope, reader]) =>
      ({ scope, reader, place: null, forgotten: true }))
  ];

  const several =
    new Set(found.map(item => partsOf(item.scope).account)).size > 1;

  return found.map(item => {
    const { account, link } = partsOf(item.scope);
    const full = `${labelOf(account)}:${link}`;

    return { ...item, link: several ? full : link, full };
  });
}

// The account without its hash, and the same for as long as it has a
// scope: an instance that was given to another person has the places of
// both.
function labelOf(account: string): string {
  const tag = createHash("sha256").update(account).digest("hex").slice(0, 6);

  return `${account.replace(/-[0-9a-f]{12}$/, "")}.${tag}`;
}

function iso(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace(".000Z", "Z");
}

function byName(a: Named, b: Named): number {
  const key = (item: Named) => [
    item.full.endsWith(":default") ? "0" : "1", item.full, item.reader
  ].join(" ");

  return key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;
}

function table(rows: string[][], output: ReadersOutput): void {
  const widths = rows[0]!.map(
    (_, column) => Math.max(...rows.map(row => row[column]!.length))
  );

  for (const row of rows) {
    output.out(row
      .map((cell, column) => cell.padEnd(widths[column]!))
      .join("  ")
      .trimEnd());
  }
}

function list(state: Loaded, output: ReadersOutput): number {
  const readers = namesOf(state)
    .filter((item): item is Named & { place: Place } => item.place !== null)
    .sort(byName);

  if (readers.length === 0) {
    output.out("No reading places yet.");
  } else {
    table([
      ["link", "reader", "place", "last look"],
      ...readers.map(item => [
        item.link,
        item.reader,
        iso(item.place.place),
        iso(item.place.at)
      ])
    ], output);
    output.out("");
    output.out(
      "Times are UTC. The place is where the next look starts. A look that"
    );
    output.out(
      "changes nothing is noted as the last look at most once a day."
    );
  }

  if (state.dropped === 0) return 0;

  output.err(
    `readers: ${state.dropped} entr${state.dropped === 1 ? "y" : "ies"} ` +
    "of the state file cannot be read and is not listed. The Gateway " +
    "leaves such an entry out at its next start and keeps a copy of the " +
    "file. Nothing was changed."
  );

  return 1;
}

// Whether a Gateway answers where the settings of this process say one
// listens. False says only that none answers there.
async function gatewayHere(
  host: string,
  port: number,
  output: ReadersOutput
): Promise<boolean> {
  const near = host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host;

  try {
    const answer = await fetch(`http://${hostForUrl(near)}:${port}/livez`, {
      signal: AbortSignal.timeout(2000)
    });
    const body = await answer.json() as { service?: unknown } | null;

    return body?.service === "whatthebridge-gateway";
  } catch (error) {
    const fields = errorFields(error);

    // "Nothing listens" is the usual answer. Anything else is said:
    // the check could not be made.
    if (fields.cause !== "ECONNREFUSED") {
      output.err(
        "readers: could not check for a Gateway at its address " +
        `(${fields.cause ?? fields.error}). Make sure it is stopped.`
      );
    }

    return false;
  }
}

function forget(
  directory: string,
  state: Loaded,
  link: string,
  reader: string | null,
  output: ReadersOutput
): number {
  const all = namesOf(state).filter(item => !item.forgotten);
  const ofLink = all.filter(item => item.link === link || item.full === link);
  const chosen = ofLink.filter(
    item => reader === null || item.reader === reader
  );

  if (chosen.length === 0) {
    // A name with no account, where there are several.
    const meant = [...new Set(all
      .filter(item => item.full.endsWith(`:${link}`))
      .map(item => item.link))];

    output.err(
      meant.length > 0
        ? "readers: there are places of several accounts. Say which: " +
          `${meant.join(", ")}. Nothing was changed.`
        : "readers: there is no such reading place (see list). Nothing " +
          "was changed."
    );

    return 1;
  }

  // Two scopes with one name would be two accounts with the same six
  // signs.
  if (new Set(ofLink.map(item => item.scope)).size > 1) {
    output.err(
      "readers: this name stands for two accounts. Nothing was changed."
    );

    return 1;
  }

  new FileWhatsNewStore(directory).forget(
    chosen.map(item => [item.scope, item.reader]),
    Math.floor(Date.now() / 1000)
  );

  for (const item of chosen) {
    output.out(`Forgotten: ${item.link} ${item.reader}`);
  }

  output.out("The next look of each is a first look: the last 24 hours.");

  return 0;
}

export async function runReaders(
  args: string[],
  env: Readonly<Record<string, string | undefined>>,
  output: ReadersOutput
): Promise<number> {
  const [command, link, reader, ...rest] = args;

  if (command === "help" || command === "--help" || command === "-h") {
    for (const line of USAGE) output.out(line);

    return 0;
  }

  if (!(
    (command === "list" && args.length === 1) ||
    (command === "forget" && link !== undefined && rest.length === 0 &&
      LINK_WORD.test(link) &&
      (reader === undefined || READER_WORD.test(reader)))
  )) {
    for (const line of USAGE) output.err(line);

    return 2;
  }

  try {
    const settings = loadConfig(env);
    const directory = settings.stateDirectory;

    if (directory === null) {
      output.err(
        `readers: ${ENVIRONMENT.stateDirectory} is not set: the places ` +
        "are in the memory of the Gateway only."
      );

      return 1;
    }

    if (
      command === "forget" &&
      await gatewayHere(settings.host, settings.port, output)
    ) {
      output.err(
        "readers: a Gateway is running here and would write the places " +
        "back. Stop it first. Nothing was changed."
      );

      return 1;
    }

    let content: string | null = null;

    try {
      content = readFileSync(join(directory, STATE_FILE), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    const state: StateContent = content === null
      ? {
          ok: true, marks: [], givenUp: [], reset: [], dropped: 0,
          droppedGivenUp: 0
        }
      : parseState(content);

    if (!state.ok) {
      output.err(
        "readers: the state file is not valid. Nothing was changed. The " +
        "Gateway moves such a file aside at its next start."
      );

      return 1;
    }

    if (command === "list") return list(state, output);

    // A save writes the good entries only: that would lose the others.
    if (state.dropped > 0) {
      output.err(
        "readers: the state file has entries that cannot be read. Nothing " +
        "was changed. Start the Gateway once: it keeps a copy of the file."
      );

      return 1;
    }

    return forget(
      directory, state, link!, reader?.toLowerCase() ?? null, output
    );
  } catch (error) {
    const fields = errorFields(error);
    const what = command === "list" ? "read" : "read or written";

    // The code of a file fault, or the kind of the error. A message
    // can hold a path or a value.
    output.err(
      `readers: the state file cannot be ${what} ` +
      `(${fields.cause ?? fields.error}). Nothing was changed.`
    );

    return 1;
  }
}
