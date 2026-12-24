// Named links: more connector keys for one account, one for each
// assistant, each with its own level of access and its own reading
// place in whats_new.
//
// They stand in <instance>.links, beside the connector file of the
// instance (see connectors.ts), which stays the account's first link.
// "#" lines and blank lines are skipped. Every other line is exactly,
// with one space between:
//
//   <name> <core|extended|full> <sha256 of the key> <issued_at> <subject>
//
// The parser is strict: one bad line, one name or key twice, too many
// links, too large a file or a NUL byte refuses the whole file. The
// instance then has no named links. A blank line holds spaces, tabs
// and carriage returns only: a line that looks empty and holds another
// sign (a no-break space, a byte order mark) is a fault, as it is for
// the script.
//
// ./setup.sh link writes the file and checks the same rules
// (quickstart/setup.sh).

import type { PermissionLevel } from "./permissions.js";

// No underscore: it separates the account and the link in the scope of
// whats_new.
export const LINK_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,23}$/;

// "default" is the first link; the others would read as a level or as
// "every link".
export const RESERVED_LINK_NAMES: readonly string[] = Object.freeze([
  "default", "core", "extended", "full", "all"
]);

export const MAX_LINKS = 8;
export const MAX_LINKS_BYTES = 8 * 1024;

export interface LinkEntry {
  name: string;
  level: PermissionLevel;
  keySha256: string;
  subject: string;
  issuedAt: number;
}

export type LinksFileReason =
  | "too_large"
  | "nul_byte"
  | "too_many_links"
  | "bad_line"
  | "bad_name"
  | "reserved_name"
  | "bad_level"
  | "bad_hash"
  | "bad_issued_at"
  | "bad_subject"
  | "duplicate_name"
  | "duplicate_hash";

// Says why and on which line, and holds nothing of the file.
export class LinksFileError extends Error {
  constructor(
    readonly reason: LinksFileReason,
    readonly line: number | null = null
  ) {
    super("Invalid links file");
    this.name = "LinksFileError";
  }
}

const SUBJECT_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function isLevel(value: string): value is PermissionLevel {
  return value === "core" || value === "extended" || value === "full";
}

export function parseLinksFile(content: string): LinkEntry[] {
  if (Buffer.byteLength(content, "utf8") > MAX_LINKS_BYTES) {
    throw new LinksFileError("too_large");
  }

  // A damaged file. The shell script cannot even read such a byte.
  if (content.includes("\0")) {
    throw new LinksFileError("nul_byte");
  }

  const links: LinkEntry[] = [];
  const names = new Set<string>();
  const hashes = new Set<string>();

  content.split(/\r?\n/).forEach((text, index) => {
    if (/^[ \t\v\f\r]*$/.test(text) || text.startsWith("#")) return;

    const refuse = (reason: LinksFileReason): never => {
      throw new LinksFileError(reason, index + 1);
    };

    const fields = text.split(" ");

    if (fields.length !== 5 || fields.includes("")) refuse("bad_line");

    const [name, level, keySha256, issuedAt, subject] =
      fields as [string, string, string, string, string];

    if (!LINK_NAME_PATTERN.test(name)) refuse("bad_name");
    if (RESERVED_LINK_NAMES.includes(name)) refuse("reserved_name");
    if (!isLevel(level)) return refuse("bad_level");
    if (!/^[a-f0-9]{64}$/.test(keySha256)) refuse("bad_hash");
    if (!/^[0-9]{1,15}$/.test(issuedAt)) refuse("bad_issued_at");
    if (!SUBJECT_PATTERN.test(subject)) refuse("bad_subject");
    if (names.has(name)) refuse("duplicate_name");
    if (hashes.has(keySha256)) refuse("duplicate_hash");
    if (links.length >= MAX_LINKS) refuse("too_many_links");

    names.add(name);
    hashes.add(keySha256);
    links.push({
      name,
      level,
      keySha256,
      subject,
      // Not checked against the clock: a time far ahead is after any
      // cut-off of the account (revokedBefore). The script writes the
      // time of now; writing another needs write access to the secrets
      // directory, which already gives everything this would give.
      issuedAt: Number(issuedAt)
    });
  });

  return links;
}
