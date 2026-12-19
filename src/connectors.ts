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
import {
  INSTANCE_NAMES,
  connectorFileName,
  type InstanceName
} from "./instances.js";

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

export function readConnectorFile(
  instance: InstanceName
): string | null {
  try {
    return readFileSync(
      `${TOKEN_DIRECTORY}/${connectorFileName(instance)}`,
      "utf8"
    );
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") {
      return null;
    }

    throw error;
  }
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

// Returns the connector record whose key matches, or null. A file
// that cannot be read or parsed counts as "no connector" for that
// instance only; the caller logs nothing that could hold the key.
export function resolveConnectorKey(
  key: string,
  readFile: (instance: InstanceName) => string | null =
    readConnectorFile
): ConnectorRecord | null {
  if (!CONNECTOR_KEY_PATTERN.test(key)) {
    return null;
  }

  const presented = sha256(key);
  let found: ConnectorRecord | null = null;

  // Every file is read and compared, also after a match, so that
  // the time taken does not tell which instance matched.
  for (const instance of CONNECTOR_INSTANCES) {
    let record: ConnectorRecord;

    try {
      const content = readFile(instance);

      if (content === null) continue;

      record = parseConnectorFile(instance, content);
    } catch {
      continue;
    }

    if (
      timingSafeEqual(
        presented,
        Buffer.from(record.keySha256, "hex")
      ) &&
      found === null
    ) {
      found = record;
    }
  }

  return found;
}
