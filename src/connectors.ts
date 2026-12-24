// Connector keys: one secret key for an account.
//
// A friend adds https://<public name>/c/<key>/mcp as a connector in
// ChatGPT or Claude. The key is the only credential: there is no
// Keycloak account for a friend.
//
// The owner's account keeps its OAuth sign-in and can have one key
// in addition ("the owner key"), for an AI client that cannot do the
// OAuth sign-in.
//
// A client gives the key in one of two ways:
//   - in the path:    /c/<key>/mcp
//   - in a header:    /c/mcp with "Authorization: Bearer <key>"
//
// People and AI clients write a key in several ways (the key alone,
// with "Bearer", the whole link, with spaces around it). All of them
// are read as the same key: see presentedConnectorKey.
//
// The Gateway never stores a key. whatthebridge-instancectl writes, for
// each instance, a connector file with the SHA-256 of the key, the
// account subject and the time the key was issued, into the same
// read-only directory as the bridge tokens. The key in a request is
// hashed and compared with each connector file in constant time.
//
// What a key gives is decided by the registry, as for every account:
// the subject in the connector file must be an enabled registry
// entry for the same instance, and a key issued at or before the
// entry's revokedBefore is refused. Disabling or revoking an account
// therefore closes its connector link at once.

import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";

import { config } from "./config.js";
import { TOKEN_DIRECTORY } from "./credentials.js";
import { errorFields } from "./error-fields.js";
import {
  INSTANCE_NAMES,
  connectorFileName,
  linksFileName,
  type InstanceName
} from "./instances.js";
import {
  LinksFileError,
  parseLinksFile,
  type LinkEntry
} from "./links.js";
import type { PermissionLevel } from "./permissions.js";
import { requestLogFields } from "./request-context.js";

export const CONNECTOR_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const SUBJECT_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Every instance can have a connector file. The owner's file exists
// only after the owner asked for a key
// (whatthebridge-instancectl owner-key); without the file there is no
// key for that account.
export const CONNECTOR_INSTANCES = INSTANCE_NAMES;

// The longest value that is looked at: a link with a few words of
// "Bearer" in front of it is far shorter.
const MAX_PRESENTED_LENGTH = 512;

const LINK_SHAPE = new RegExp(
  "^(?:" +
  config.connectorOrigin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") +
  ")?/c/([^/\\s]+)/mcp/?$",
  "i"
);

// The key in a value that a person or an AI client gave, or null.
//
// The same key is written in several ways: the key alone, "Bearer"
// and the key (some clients add the word to a value that has it
// already), or the whole connector link. Spaces around it do not
// count. What is left must be exactly one key: a value with anything
// else in it gives null, and so does an OAuth access token, which
// does not have the shape of a key.
//
// Reading more shapes makes no key easier to guess: every shape
// holds the same 256 bits.
export function presentedConnectorKey(
  value: string | undefined
): string | null {
  if (
    typeof value !== "string" ||
    value.length > MAX_PRESENTED_LENGTH
  ) {
    return null;
  }

  let text = value.trim();

  for (let i = 0; i < 3; i++) {
    const rest = text.replace(/^Bearer\s+/i, "");

    if (rest === text) break;

    text = rest;
  }

  const link = text.match(LINK_SHAPE);

  if (link?.[1]) {
    text = link[1];
  }

  return CONNECTOR_KEY_PATTERN.test(text) ? text : null;
}

// The headers in which a client can send a key. Claude offers these
// three names for an API key; other clients use the first.
export const CONNECTOR_KEY_HEADERS = Object.freeze([
  "Authorization",
  "X-API-Key",
  "X-Auth-Token"
] as const);

// The key from the request headers, or null: the first of the
// headers above that holds a key.
export function connectorKeyFromHeaders(
  header: (name: string) => string | undefined
): string | null {
  for (const name of CONNECTOR_KEY_HEADERS) {
    const key = presentedConnectorKey(header(name));

    if (key !== null) return key;
  }

  return null;
}

export interface ConnectorRecord {
  instance: InstanceName;
  keySha256: string;
  subject: string;
  issuedAt: number;
}

export function parseConnectorFile(
  instance: InstanceName,
  content: string
): ConnectorRecord {
  const values = new Map<string, string>();

  for (const line of content.split(/\r?\n/)) {
    if (line.trim() === "" || line.startsWith("#")) continue;

    const at = line.indexOf("=");

    if (at <= 0) {
      throw new Error("Invalid connector file");
    }

    const key = line.slice(0, at);

    if (values.has(key)) {
      throw new Error("Invalid connector file");
    }

    values.set(key, line.slice(at + 1));
  }

  const keySha256 = values.get("CONNECTOR_KEY_SHA256") ?? "";
  const subject = values.get("SUBJECT") ?? "";
  const issuedAtText = values.get("ISSUED_AT") ?? "";

  if (
    values.size !== 3 ||
    !/^[a-f0-9]{64}$/.test(keySha256) ||
    !SUBJECT_PATTERN.test(subject) ||
    !/^[0-9]{1,15}$/.test(issuedAtText)
  ) {
    throw new Error("Invalid connector file");
  }

  return {
    instance,
    keySha256,
    subject,
    issuedAt: Number(issuedAtText)
  };
}

// A file of the token directory, or null when it is not there.
//
// A FIFO in the place of a file would block this read. That is not
// guarded: putting one there needs write access to the secrets
// directory, which already gives everything that blocking would.
function readOptional(name: string): string | null {
  try {
    return readFileSync(`${TOKEN_DIRECTORY}/${name}`, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") {
      return null;
    }

    throw error;
  }
}

export function readConnectorFile(
  instance: InstanceName
): string | null {
  return readOptional(connectorFileName(instance));
}

export function readLinksFile(
  instance: InstanceName
): string | null {
  return readOptional(linksFileName(instance));
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

// The record of a key: the account, which of its links the key is
// ("default": the connector file) and the level of that link (null:
// none of its own, the account's level applies).
export interface LinkedRecord extends ConnectorRecord {
  link: string;
  level: PermissionLevel | null;
}

// Writes the log line of a file that is at fault. The files are read at
// every request, so also at every request without a key: a line each
// time would let anybody fill the log. So a fault of a file is written
// once, again when the file or the fault changes, and again when it
// comes back after the file was in order.
export function createFaultLog() {
  // What was last written for a file, by event and instance.
  const written = new Map<string, string>();

  return {
    // content: the file as read, or null when it could not be read.
    refused(
      event: string,
      instance: InstanceName,
      fault: Record<string, unknown>,
      content: string | null
    ): void {
      const file = `${event} ${instance}`;
      const state = JSON.stringify([
        fault,
        content === null ? null : sha256(content).toString("hex")
      ]);

      if (written.get(file) === state) return;

      written.set(file, state);
      console.warn(JSON.stringify({
        event,
        ...requestLogFields(),
        instance,
        ...fault
      }));
    },

    // The file is in order, or not there.
    inOrder(event: string, instance: InstanceName): void {
      written.delete(`${event} ${instance}`);
    }
  };
}

export type FaultLog = ReturnType<typeof createFaultLog>;

// The first link of an instance: its connector file. Null when there
// is no file, and when the file cannot be read or is refused: that is
// logged (createFaultLog), and the other instances are not affected.
export function firstLink(
  instance: InstanceName,
  readConnector: (instance: InstanceName) => string | null,
  faults: FaultLog
): ConnectorRecord | null {
  const event = "connector_file_refused";
  // Nothing of the file is logged: it holds the hash of a key.
  const refused = (
    fault: Record<string, unknown>,
    content: string | null
  ) => {
    faults.refused(event, instance, fault, content);

    return null;
  };

  let content: string | null;

  try {
    content = readConnector(instance);
  } catch (error) {
    return refused(
      { reason: "read_failed", ...errorFields(error) }, null
    );
  }

  if (content === null) {
    faults.inOrder(event, instance);

    return null;
  }

  try {
    const record = parseConnectorFile(instance, content);

    faults.inOrder(event, instance);

    return record;
  } catch {
    // The parser has one fault: the content is not a connector file.
    return refused({ reason: "invalid_content" }, content);
  }
}

// The named links of an instance. None when there is no file, and
// none when the file is refused: the first link is not affected.
function namedLinks(
  instance: InstanceName,
  readLinks: (instance: InstanceName) => string | null,
  faults: FaultLog
): LinkEntry[] {
  const event = "links_file_refused";
  let content: string | null = null;

  try {
    content = readLinks(instance);

    const links = content === null ? [] : parseLinksFile(content);

    faults.inOrder(event, instance);

    return links;
  } catch (error) {
    faults.refused(
      event,
      instance,
      error instanceof LinksFileError
        ? { reason: error.reason, line: error.line }
        : { reason: "read_failed", ...errorFields(error) },
      content
    );

    return [];
  }
}

// Returns the record whose key matches, or null. A connector file that
// cannot be read or parsed counts as "no connector" for that instance
// only (see firstLink).
//
// Every file of every instance is read, and every key in them is
// compared in constant time, also after a match, so that the time
// taken does not tell which instance or link matched. (It does grow
// with the number of files and links there are.)
export function resolveLink(
  key: string,
  readConnector: (instance: InstanceName) => string | null =
    readConnectorFile,
  readLinks: (instance: InstanceName) => string | null =
    readLinksFile,
  // Kept by the caller from one request to the next. Not given: every
  // fault of this call is written.
  faults: FaultLog = createFaultLog()
): LinkedRecord | null {
  if (!CONNECTOR_KEY_PATTERN.test(key)) {
    return null;
  }

  const presented = sha256(key);
  const matches = (keySha256: string) =>
    timingSafeEqual(presented, Buffer.from(keySha256, "hex"));

  let first: LinkedRecord | null = null;
  let named: LinkedRecord | null = null;

  for (const instance of CONNECTOR_INSTANCES) {
    const record = firstLink(instance, readConnector, faults);

    if (record !== null && matches(record.keySha256) && first === null) {
      first = { ...record, link: "default", level: null };
    }

    for (const entry of namedLinks(instance, readLinks, faults)) {
      if (matches(entry.keySha256) && named === null) {
        named = {
          instance,
          keySha256: entry.keySha256,
          subject: entry.subject,
          issuedAt: entry.issuedAt,
          link: entry.name,
          level: entry.level
        };
      }
    }
  }

  // A first link wins over a named one: a links file never changes
  // what a first link gives.
  return first ?? named;
}

// The first links only.
export function resolveConnectorKey(
  key: string,
  readFile: (instance: InstanceName) => string | null =
    readConnectorFile
): ConnectorRecord | null {
  const found = resolveLink(key, readFile, () => null);

  if (found === null) return null;

  const { link: _link, level: _level, ...record } = found;

  return record;
}
