// The set-up script of the single installation (quickstart/setup.sh).
//
// What it writes must be what the Gateway reads. So the files are read
// back with the Gateway's own parsers, and the key it prints is used
// against a Gateway that is given those files.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createApp } from "../src/app.js";
import {
  CONNECTOR_KEY_PATTERN,
  parseConnectorFile,
  resolveConnectorKey
} from "../src/connectors.js";
import { parseInternalToken } from "../src/credentials.js";
import type { InstanceName } from "../src/instances.js";
import { FileAccountRegistry } from "../src/registry.js";
import { loadConfig } from "../src/settings.js";

const SCRIPT = join(import.meta.dirname, "..", "quickstart", "setup.sh");
const COMPOSE = join(import.meta.dirname, "..", "quickstart", "compose.yaml");

const IGNORE = join(import.meta.dirname, "..", "quickstart", ".gitignore");

const PATH = process.env.PATH ?? "";

// The programs the script says it needs, and the two that can make a
// SHA-256 (one of them is enough).
const TOOLS = [
  "dirname", "dd", "od", "base64", "grep", "tr", "cut", "sed", "date",
  "id", "mv", "mkdir", "cat", "rm"
];
const HASHERS = ["sha256sum", "shasum"];

function where(tool: string): string | null {
  const found = spawnSync(
    "/bin/sh",
    ["-c", `command -v ${tool}`],
    { encoding: "utf8", env: { PATH } }
  );

  return found.status === 0 ? found.stdout.trim() : null;
}

const HASHER = HASHERS.find(tool => where(tool) !== null)!;

// A directory to use as the PATH of the script: the named programs of
// this machine, and small scripts in place of others.
function toolbox(
  names: string[],
  scripts: Record<string, string> = {}
): string {
  const directory = mkdtempSync(join(tmpdir(), "whatthebridge-quickstart-bin-"));

  for (const name of names) {
    // Never a link where a script is written: writing would go
    // through the link, to the program of this machine.
    if (name in scripts) {
      continue;
    }

    const at = where(name);

    assert.ok(at, `this machine has no ${name}`);
    symlinkSync(at, join(directory, name));
  }

  for (const [name, body] of Object.entries(scripts)) {
    writeFileSync(
      join(directory, name),
      `#!/bin/sh\n${body}\n`,
      { mode: 0o755 }
    );
  }

  return directory;
}

// The script refuses to run as root. Where the tests themselves run as
// root (the build of the image), it is told that it is user 1000.
const ROOT = process.getuid?.() === 0;
const USER_ID = ROOT ? "1000" : String(process.getuid?.());
const GROUP_ID = ROOT ? "1000" : String(process.getgid?.());
const AS_USER: Record<string, string> = ROOT ? { id: "echo 1000" } : {};
const NOT_ROOT = ROOT ? toolbox([], AS_USER) : null;
const USUAL_PATH = NOT_ROOT === null ? PATH : `${NOT_ROOT}:${PATH}`;

test.after(() => {
  if (NOT_ROOT !== null) {
    rmSync(NOT_ROOT, { recursive: true, force: true });
  }
});

// A copy of the script and of its Compose file in a directory of its
// own: the script writes beside itself.
function installation() {
  const directory = mkdtempSync(join(tmpdir(), "whatthebridge-quickstart-"));

  copyFileSync(SCRIPT, join(directory, "setup.sh"));
  copyFileSync(COMPOSE, join(directory, "compose.yaml"));

  const runWith = (path: string, ...args: string[]) => spawnSync(
    "/bin/sh",
    [join(directory, "setup.sh"), ...args],
    { encoding: "utf8", env: { PATH: path }, timeout: 30_000 }
  );

  const run = (...args: string[]) => runWith(USUAL_PATH, ...args);

  const read = (path: string) =>
    readFileSync(join(directory, path), "utf8");

  const mode = (path: string) =>
    statSync(join(directory, path)).mode & 0o777;

  return {
    directory,
    run,
    runWith,
    read,
    mode,
    entries: () => readdirSync(directory).sort(),
    remove: () => rmSync(directory, { recursive: true, force: true })
  };
}

// What the directory holds before a set-up, and after one that was
// refused.
const UNTOUCHED = ["compose.yaml", "setup.sh"];

// And after a set-up.
const SET_UP = [".env", "compose.yaml", "data", "setup.sh"];

const WRITTEN = [
  ".env",
  "data/config/accounts.json",
  "data/secrets/friend-a.env",
  "data/secrets/friend-a.connector"
];

// The key in the link the script printed.
function keyOf(output: string, origin: string): string {
  const escaped = origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const link = output.match(new RegExp(`${escaped}/c/([^/\\s]+)/mcp`));

  assert.ok(link, "the script prints the connector link");

  return link[1]!;
}

function settings(env: string): Record<string, string> {
  return Object.fromEntries(
    env
      .split("\n")
      .filter(line => line !== "" && !line.startsWith("#"))
      .map(line => {
        const at = line.indexOf("=");

        return [line.slice(0, at), line.slice(at + 1)];
      })
  );
}

test("init writes what the Gateway reads, and prints the key once", () => {
  const home = installation();

  try {
    const origin = "https://wa.example.org";
    const result = home.run("init", origin);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");

    const key = keyOf(result.stdout, origin);

    assert.match(key, CONNECTOR_KEY_PATTERN);
    assert.ok(result.stdout.includes(`${origin}/c/${key}/setup`));

    // The connector file: the Gateway's parser accepts it, and the
    // key the script printed is the key of that file.
    const connector = home.read("data/secrets/friend-a.connector");
    const record = parseConnectorFile("friend-a", connector);
    const files = (instance: InstanceName) =>
      instance === "friend-a" ? connector : null;

    assert.deepEqual(resolveConnectorKey(key, files), record);
    assert.ok(Math.abs(record.issuedAt - Date.now() / 1000) < 60);

    // The key itself is in no file.
    for (const path of [
      ".env",
      "data/config/accounts.json",
      "data/secrets/friend-a.env",
      "data/secrets/friend-a.connector"
    ]) {
      assert.ok(!home.read(path).includes(key), path);
    }

    // The bridge token: in the form the Gateway's health check asks.
    const token = parseInternalToken(home.read("data/secrets/friend-a.env"));

    assert.match(token, /^[a-f0-9]{64}$/);
    // Not one sign again and again, and not a short run of them.
    assert.ok(new Set(token).size >= 8);

    // The registry: one account, the subject of the connector file,
    // full access, and it resolves to the first slot.
    const registry = new FileAccountRegistry(
      join(home.directory, "data/config/accounts.json")
    );

    assert.equal(registry.size, 1);

    const account = registry.resolve(record.subject, record.issuedAt);

    assert.equal(account?.instance, "friend-a");
    assert.equal(account?.permissionLevel, "full");

    // The settings for Compose.
    const env = settings(home.read(".env"));

    assert.deepEqual(Object.keys(env).sort(), [
      "GATEWAY_GID",
      "GATEWAY_LISTEN",
      "GATEWAY_PUBLIC_ORIGIN",
      "GATEWAY_UID"
    ]);
    assert.equal(env.GATEWAY_PUBLIC_ORIGIN, origin);
    assert.equal(env.GATEWAY_LISTEN, "127.0.0.1:18080");
    assert.equal(env.GATEWAY_UID, USER_ID);
    assert.equal(env.GATEWAY_GID, GROUP_ID);

    // Nobody else on the machine reads any of it.
    for (const path of ["data", "data/config", "data/secrets",
      "data/state", "data/bridge"]) {
      assert.equal(home.mode(path), 0o700, path);
    }

    for (const path of [
      ".env",
      "data/config/accounts.json",
      "data/secrets/friend-a.env",
      "data/secrets/friend-a.connector"
    ]) {
      assert.equal(home.mode(path), 0o600, path);
    }

    // No temporary file and no work directory is left.
    assert.deepEqual(
      readdirSync(join(home.directory, "data/secrets")).sort(),
      ["friend-a.connector", "friend-a.env"]
    );
    assert.deepEqual(
      readdirSync(join(home.directory, "data/config")),
      ["accounts.json"]
    );
    assert.deepEqual(home.entries(), SET_UP);
  } finally {
    home.remove();
  }
});

test("The printed key opens a Gateway that is given the written files", async () => {
  const home = installation();

  try {
    const origin = "http://localhost:18080";
    const key = keyOf(home.run("init", origin).stdout, origin);

    const gateway = createApp({
      registry: new FileAccountRegistry(
        join(home.directory, "data/config/accounts.json")
      ),
      oauthEnabled: false,
      connectorFile: instance => {
        const path = `data/secrets/${instance}.connector`;

        return existsSync(join(home.directory, path))
          ? home.read(path)
          : null;
      },
      internalToken: instance =>
        parseInternalToken(home.read(`data/secrets/${instance}.env`)),
      healthFetcher: async () => new Response("ok\n")
    });

    try {
      const page = await gateway.app.request(`/c/${key}/setup`);

      assert.equal(page.status, 200);

      // Another key of the same form opens nothing.
      const other = key.slice(0, -1) + (key.endsWith("A") ? "B" : "A");

      assert.equal(
        (await gateway.app.request(`/c/${other}/setup`)).status,
        404
      );

      // With OAuth off this account counts as usable only because its
      // connector file is there and names its subject.
      const health = await gateway.app.request("/healthz");
      const body = await health.json();

      assert.equal(health.status, 200);
      assert.deepEqual(body.usableInstances, ["friend-a"]);
      assert.equal(body.instances[0].connector, "ok");
    } finally {
      await gateway.close();
    }
  } finally {
    home.remove();
  }
});

test("Each installation gets its own key, subject and token", () => {
  const seen = new Set<string>();

  for (let round = 0; round < 3; round++) {
    const home = installation();

    try {
      const origin = "https://wa.example.org";
      const key = keyOf(home.run("init", origin).stdout, origin);
      const record = parseConnectorFile(
        "friend-a",
        home.read("data/secrets/friend-a.connector")
      );
      const token = parseInternalToken(
        home.read("data/secrets/friend-a.env")
      );

      // A version 4 identifier, as the registry asks.
      assert.match(
        record.subject,
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      );

      for (const value of [key, record.subject, token]) {
        assert.ok(!seen.has(value), "a value came twice");
        seen.add(value);
      }
    } finally {
      home.remove();
    }
  }
});

test("The level of access can be chosen at init", () => {
  for (const level of ["core", "extended", "full"] as const) {
    const home = installation();

    try {
      assert.equal(home.run("init", "https://wa.example.org", level).status, 0);

      const record = parseConnectorFile(
        "friend-a",
        home.read("data/secrets/friend-a.connector")
      );

      assert.equal(
        new FileAccountRegistry(
          join(home.directory, "data/config/accounts.json")
        ).resolve(record.subject, record.issuedAt)?.permissionLevel,
        level
      );
    } finally {
      home.remove();
    }
  }
});

test("init refuses what it cannot use, and writes nothing then", () => {
  const refused: string[][] = [
    ["init"],
    ["init", "wa.example.org"],
    ["init", "ftp://wa.example.org"],
    ["init", "https://"],
    ["init", "https://wa.example.org/"],
    ["init", "https://wa.example.org/path"],
    ["init", "https://wa.example.org?x=1"],
    ["init", "https://wa example.org"],
    ["init", "https://wa.example.org\nhttps://b.example.org"],
    ["init", "https://wa.example.org\nhttps://b.example.org:8443"],
    ["init", "https://wa.example.org\n"],
    ["init", "https://wa.example.org\r"],
    ["init", "https://WA.example.org"],
    ["init", "https://-wa.example.org"],
    ["init", "https://wa.example.org."],
    ["init", "https://user@wa.example.org"],
    ["init", "https://wa.example.org:"],
    ["init", "https://wa.example.org:443"],
    ["init", "http://wa.example.org:80"],
    ["init", "http://wa.example.org:0"],
    ["init", "http://wa.example.org:080"],
    ["init", "http://wa.example.org:65536"],
    ["init", "http://wa.example.org:99999"],
    ["init", "http://192.168.1"],
    ["init", "http://192.168.1.256"],
    ["init", "http://192.168.01.2"],
    ["init", "http://2130706433"],
    ["init", "http://wa.0x10"],
    ["init", "https://wa.example.org", "admin"],
    ["init", "https://wa.example.org", "Full"],
    ["init", "https://wa.example.org", "full", "more"],
    ["start"],
    []
  ];

  for (const args of refused) {
    const home = installation();

    try {
      const result = home.run(...args);

      assert.notEqual(result.status, 0, args.join(" "));
      assert.notEqual(result.status, null, args.join(" "));
      assert.ok(!result.stdout.includes("/c/"), args.join(" "));
      assert.deepEqual(home.entries(), UNTOUCHED, args.join(" "));
    } finally {
      home.remove();
    }
  }
});

test("An address that init accepts is one the Gateway accepts", () => {
  // The Gateway's rule: the address is exactly what a browser sends
  // as an origin. The script's rule is narrower. So: what the script
  // takes, the Gateway takes; and what the Gateway refuses, the
  // script refuses first, before anything is written.
  const gatewayTakes = (origin: string): boolean => {
    try {
      return loadConfig({
        WHATTHEBRIDGE_PUBLIC_ORIGIN: origin,
        WHATTHEBRIDGE_OAUTH: "off"
      }).connectorOrigin === origin;
    } catch (error) {
      assert.match(String(error), /^ConfigError: WHATTHEBRIDGE_PUBLIC_ORIGIN: /);

      return false;
    }
  };

  const scriptTakes = (origin: string): boolean => {
    const home = installation();

    try {
      const result = home.run("init", origin);

      if (result.status === 0) {
        assert.equal(settings(home.read(".env")).GATEWAY_PUBLIC_ORIGIN, origin);
      }

      return result.status === 0;
    } finally {
      home.remove();
    }
  };

  // Both take these.
  for (const origin of [
    "https://wa.example.org",
    "http://localhost:18080",
    "http://192.168.1.20:18080",
    "http://10.0.0.5",
    "https://a-b.example.org:8443",
    "http://wa.example.org:443",
    "https://wa.example.org:80",
    "https://wa.example.org:65535",
    "https://xn--bcher-kva.example",
    "http://mac-mini.local:18080"
  ]) {
    assert.ok(gatewayTakes(origin), `Gateway: ${origin}`);
    assert.ok(scriptTakes(origin), `script: ${origin}`);
  }

  // The Gateway refuses these (it would stop at its start), so the
  // script must not let them through.
  for (const origin of [
    "https://WA.example.org",
    "https://wa.example.org:443",
    "http://wa.example.org:80",
    "http://wa.example.org:080",
    "http://wa.example.org:65536",
    "http://192.168.1",
    "http://192.168.01.2",
    "http://2130706433",
    "http://wa.0x10",
    "https://wa.example.org/",
    "https://user@wa.example.org"
  ]) {
    assert.ok(!gatewayTakes(origin), `Gateway: ${origin}`);
    assert.ok(!scriptTakes(origin), `script: ${origin}`);
  }
});

test("A second init changes nothing", () => {
  const home = installation();

  try {
    const origin = "https://wa.example.org";

    home.run("init", origin);

    const before = WRITTEN.map(path => home.read(path));

    const again = home.run("init", "https://other.example.org");

    assert.notEqual(again.status, 0);
    assert.match(again.stderr, /set up already/);
    assert.match(again.stderr, /new-key/);
    assert.ok(!again.stdout.includes("/c/"));

    assert.deepEqual(WRITTEN.map(path => home.read(path)), before);
    assert.deepEqual(home.entries(), SET_UP);
  } finally {
    home.remove();
  }
});

test("new-key replaces the key and nothing else", () => {
  const home = installation();

  try {
    const origin = "https://wa.example.org";
    const first = keyOf(home.run("init", origin).stdout, origin);
    const connector = () => home.read("data/secrets/friend-a.connector");
    const files = (instance: InstanceName) =>
      instance === "friend-a" ? connector() : null;

    const old = parseConnectorFile("friend-a", connector());
    const others = [
      ".env",
      "data/config/accounts.json",
      "data/secrets/friend-a.env"
    ].map(path => home.read(path));

    const result = home.run("new-key");

    assert.equal(result.status, 0, result.stderr);

    const second = keyOf(result.stdout, origin);

    assert.match(second, CONNECTOR_KEY_PATTERN);
    assert.notEqual(second, first);
    assert.match(result.stdout, /old key no longer works/);

    // The old key opens nothing; the new one opens the same account.
    assert.equal(resolveConnectorKey(first, files), null);

    const record = resolveConnectorKey(second, files);

    assert.equal(record?.subject, old.subject);
    assert.ok(record!.issuedAt >= old.issuedAt);

    assert.deepEqual(
      [
        ".env",
        "data/config/accounts.json",
        "data/secrets/friend-a.env"
      ].map(path => home.read(path)),
      others
    );
    assert.equal(home.mode("data/secrets/friend-a.connector"), 0o600);
    assert.deepEqual(
      readdirSync(join(home.directory, "data/secrets")).sort(),
      ["friend-a.connector", "friend-a.env"]
    );
  } finally {
    home.remove();
  }
});

test("new-key, level, address and pair before init say what to do", () => {
  for (const args of [
    ["new-key"],
    ["level", "core"],
    ["address", "https://wa.example.org"],
    ["pair"]
  ]) {
    const home = installation();

    try {
      const result = home.run(...args);

      assert.equal(result.status, 1, args.join(" "));
      assert.match(result.stderr, /not set up yet: \.\/setup\.sh init/);
      assert.deepEqual(home.entries(), UNTOUCHED);
    } finally {
      home.remove();
    }
  }
});

test("address changes the public address and nothing else", () => {
  const home = installation();

  try {
    const first = "http://localhost:18080";
    const key = keyOf(home.run("init", first).stdout, first);
    const others = WRITTEN.filter(path => path !== ".env");
    const before = others.map(path => home.read(path));
    const env = () => settings(home.read(".env"));
    const comments = () =>
      home.read(".env").split("\n").filter(line => line.startsWith("#"));
    const kept = { ...env() };
    const notes = comments();

    assert.ok(notes.length > 5);

    for (const next of [
      "https://mac-mini.tail1234.example",
      "https://wa.example.org",
      // The same once more: nothing to do is no error.
      "https://wa.example.org",
      // A funnel can also be on another port.
      "https://mac-mini.tail1234.example:8443",
      "http://192.168.1.20:18080"
    ]) {
      const result = home.run("address", next);

      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");

      // The one line changed; the others are as they were, and so is
      // every comment of the file.
      assert.deepEqual(env(), { ...kept, GATEWAY_PUBLIC_ORIGIN: next });
      assert.deepEqual(comments(), notes);
      assert.equal(home.mode(".env"), 0o600);

      // It says how to start, shows the form of the link, and does
      // not show the key (it does not have it).
      assert.ok(result.stdout.includes("docker compose up -d"));
      assert.ok(result.stdout.includes(`${next}/c/<your key>/mcp`));
      assert.ok(!result.stdout.includes(key));

      // The Gateway takes what was written.
      assert.equal(
        loadConfig({
          WHATTHEBRIDGE_PUBLIC_ORIGIN: env().GATEWAY_PUBLIC_ORIGIN,
          WHATTHEBRIDGE_OAUTH: "off"
        }).connectorOrigin,
        next
      );
    }

    // The key is the key as before: nothing of the account changed.
    assert.deepEqual(others.map(path => home.read(path)), before);
    assert.deepEqual(home.entries(), SET_UP);

    const connector = home.read("data/secrets/friend-a.connector");

    assert.notEqual(
      resolveConnectorKey(key, instance =>
        instance === "friend-a" ? connector : null),
      null
    );

    // new-key then prints the links with the new address.
    assert.ok(
      home.run("new-key").stdout.includes("http://192.168.1.20:18080/c/")
    );
  } finally {
    home.remove();
  }
});

test("address refuses what the Gateway would refuse, and changes nothing", () => {
  const home = installation();

  try {
    home.run("init", "https://wa.example.org");

    const before = WRITTEN.map(path => home.read(path));

    for (const args of [
      ["address"],
      ["address", "wa.example.org"],
      ["address", "https://WA.example.org"],
      ["address", "https://wa.example.org/"],
      ["address", "https://wa.example.org:443"],
      ["address", "https://wa.example.org\nGATEWAY_UID=0"],
      ["address", "https://wa.example.org#x"],
      ["address", "https://wa.example.org&x"],
      ["address", "https://a.example.org", "https://b.example.org"]
    ]) {
      const result = home.run(...args);

      assert.notEqual(result.status, 0, args.join(" "));
      assert.deepEqual(
        WRITTEN.map(path => home.read(path)), before, args.join(" ")
      );
    }
  } finally {
    home.remove();
  }
});

test("address leaves a file .env that it cannot change as it is", () => {
  // The line is not there, is there twice, or the program that reads
  // the file fails.
  const broken: [string, (text: string) => string, RegExp][] = [
    ["no line",
      text => text.replace(/^GATEWAY_PUBLIC_ORIGIN=.*\n/m, ""),
      /must have the line GATEWAY_PUBLIC_ORIGIN= once/],
    ["two lines",
      text => `${text}GATEWAY_PUBLIC_ORIGIN=https://b.example.org\n`,
      /must have the line GATEWAY_PUBLIC_ORIGIN= once/]
  ];

  for (const [name, change, message] of broken) {
    const home = installation();

    try {
      home.run("init", "https://wa.example.org");
      writeFileSync(join(home.directory, ".env"), change(home.read(".env")));

      const before = home.read(".env");
      const result = home.run("address", "https://new.example.org");

      assert.equal(result.status, 1, name);
      assert.match(result.stderr, message, name);
      assert.equal(home.read(".env"), before, name);
    } finally {
      home.remove();
    }
  }

  for (const sed of ["exit 1", "exit 0"]) {
    const home = installation();
    const bin = toolbox(
      [...TOOLS, HASHER].filter(tool => tool !== "sed"),
      { ...AS_USER, sed }
    );

    try {
      home.run("init", "https://wa.example.org");

      const before = home.read(".env");
      const result = home.runWith(bin, "address", "https://new.example.org");

      assert.equal(result.status, 1, sed);
      assert.equal(home.read(".env"), before, sed);
      assert.deepEqual(home.entries(), SET_UP, sed);
    } finally {
      home.remove();
      rmSync(bin, { recursive: true, force: true });
    }
  }
});

test("Commands refuse words they do not know, and change nothing", () => {
  const home = installation();

  try {
    home.run("init", "https://wa.example.org");

    const before = WRITTEN.map(path => home.read(path));

    for (const args of [
      ["new-key", "more"],
      ["pair", "more"],
      ["level", "core", "more"],
      ["init", "https://wa.example.org", "full", "more"],
      ["remove"]
    ]) {
      const result = home.run(...args);

      assert.equal(result.status, 2, args.join(" "));
      assert.match(result.stdout, /^usage: /);
      assert.ok(!result.stdout.includes("/c/"));
      assert.deepEqual(WRITTEN.map(path => home.read(path)), before);
    }
  } finally {
    home.remove();
  }
});

test("level changes the level and nothing else", () => {
  const home = installation();

  try {
    home.run("init", "https://wa.example.org");

    const record = parseConnectorFile(
      "friend-a",
      home.read("data/secrets/friend-a.connector")
    );
    const level = () => new FileAccountRegistry(
      join(home.directory, "data/config/accounts.json")
    ).resolve(record.subject, record.issuedAt)?.permissionLevel;
    const others = WRITTEN
      .filter(path => path !== "data/config/accounts.json");
    const before = others.map(path => home.read(path));

    assert.equal(level(), "full");

    for (const wanted of ["core", "extended", "full", "core"]) {
      const result = home.run("level", wanted);

      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      assert.ok(result.stdout.includes(`now ${wanted}`));
      assert.equal(level(), wanted);
    }

    // What is not a level changes nothing.
    for (const args of [
      ["level"],
      ["level", "Core"],
      ["level", "admin"],
      ["level", ""],
      ["level", "full", "more"]
    ]) {
      assert.notEqual(home.run(...args).status, 0, args.join(" "));
      assert.equal(level(), "core", args.join(" "));
    }

    assert.deepEqual(others.map(path => home.read(path)), before);
    assert.equal(home.mode("data/config/accounts.json"), 0o600);
    assert.deepEqual(
      readdirSync(join(home.directory, "data/config")),
      ["accounts.json"]
    );
  } finally {
    home.remove();
  }
});

test("new-key reads the address first: a bad .env costs no key", () => {
  for (const line of [
    "GATEWAY_PUBLIC_ORIGIN=https://WA.example.org",
    "GATEWAY_PUBLIC_ORIGIN=https://wa.example.org/",
    "GATEWAY_PUBLIC_ORIGIN=\"https://wa.example.org\"",
    "GATEWAY_PUBLIC_ORIGIN=https://wa.example.org\r",
    "GATEWAY_PUBLIC_ORIGIN=",
    "# no address"
  ]) {
    const home = installation();

    try {
      const origin = "https://wa.example.org";
      const key = keyOf(home.run("init", origin).stdout, origin);
      const connector = home.read("data/secrets/friend-a.connector");

      writeFileSync(
        join(home.directory, ".env"),
        home.read(".env").replace(/^GATEWAY_PUBLIC_ORIGIN=.*$/m, line)
      );

      const result = home.run("new-key");

      assert.equal(result.status, 1, line);
      assert.ok(!result.stdout.includes("/c/"), line);

      // The old key is still the key.
      assert.equal(home.read("data/secrets/friend-a.connector"), connector);
      assert.notEqual(
        resolveConnectorKey(key, instance =>
          instance === "friend-a" ? connector : null),
        null
      );
    } finally {
      home.remove();
    }
  }
});

test("An installation that is not whole is named, and left as it is", () => {
  const missing = [...WRITTEN, "data"];

  for (const gone of missing) {
    const home = installation();

    try {
      home.run("init", "https://wa.example.org");
      rmSync(join(home.directory, gone), { recursive: true });

      const left = home.entries();

      for (const args of [
        ["init", "https://wa.example.org"],
        ["new-key"],
        ["level", "core"],
        ["address", "https://other.example.org"],
        ["pair"]
      ]) {
        const result = home.run(...args);

        assert.equal(result.status, 1, `${gone}: ${args.join(" ")}`);
        assert.match(
          result.stderr,
          /not whole.*delete the directory data\/ and the file \.env/,
          `${gone}: ${args.join(" ")}`
        );
        assert.ok(!result.stdout.includes("/c/"));
        assert.deepEqual(home.entries(), left);
      }
    } finally {
      home.remove();
    }
  }
});

test("A missing program is named before anything is written", () => {
  // The control: with every program and one that makes a SHA-256, the
  // set-up works on this PATH.
  const whole = toolbox([...TOOLS, HASHER], AS_USER);
  const home = installation();

  try {
    assert.equal(
      home.runWith(whole, "init", "https://wa.example.org").status,
      0
    );
  } finally {
    home.remove();
    rmSync(whole, { recursive: true, force: true });
  }

  const cases: [string[], RegExp][] = [
    [TOOLS, /'sha256sum' or 'shasum' is needed/],
    [[...TOOLS.filter(tool => tool !== "od"), HASHER], /'od' is needed/],
    [[...TOOLS.filter(tool => tool !== "base64"), HASHER], /'base64' is needed/]
  ];

  for (const [names, message] of cases) {
    const bin = toolbox(names, AS_USER);
    const home = installation();

    try {
      const result = home.runWith(bin, "init", "https://wa.example.org");

      assert.equal(result.status, 1);
      assert.match(result.stderr, message);
      assert.ok(!result.stdout.includes("/c/"));
      assert.deepEqual(home.entries(), UNTOUCHED);
    } finally {
      home.remove();
      rmSync(bin, { recursive: true, force: true });
    }
  }
});

test("A program that fails leaves no half set-up and prints no key", () => {
  // A SHA-256 program that prints nothing, one that fails, and a
  // source of random bytes that gives none.
  const cases: [Record<string, string>, RegExp | null][] = [
    [{ sha256sum: "exit 0", shasum: "exit 0" }, /could not make the SHA-256/],
    [{ sha256sum: "exit 1", shasum: "exit 1" }, /could not make the SHA-256/],
    [{ dd: "exit 0" }, /could not make a key/],
    [{ od: "exit 0" }, /could not make a token/],
    // A file that cannot be moved into place: the shell stops there.
    [{ mv: "exit 1" }, null]
  ];

  for (const [scripts, message] of cases) {
    const names = [...TOOLS, HASHER].filter(tool => !(tool in scripts));
    const bin = toolbox(names, { ...AS_USER, ...scripts });
    const home = installation();

    try {
      const result = home.runWith(bin, "init", "https://wa.example.org");
      const what = Object.keys(scripts).join(",");

      assert.notEqual(result.status, 0, what);
      assert.notEqual(result.status, null, what);

      if (message !== null) {
        assert.match(result.stderr, message, what);
      }

      assert.ok(!result.stdout.includes("/c/"), what);
      assert.deepEqual(home.entries(), UNTOUCHED, what);
    } finally {
      home.remove();
      rmSync(bin, { recursive: true, force: true });
    }
  }
});

test("new-key with a program that fails keeps the old key", () => {
  const home = installation();
  const bin = toolbox(
    [...TOOLS, HASHER].filter(tool => !HASHERS.includes(tool)),
    { ...AS_USER, sha256sum: "exit 0", shasum: "exit 0" }
  );

  try {
    home.run("init", "https://wa.example.org");

    const connector = home.read("data/secrets/friend-a.connector");
    const result = home.runWith(bin, "new-key");

    assert.equal(result.status, 1);
    assert.match(result.stderr, /could not make the SHA-256/);
    assert.ok(!result.stdout.includes("/c/"));
    assert.equal(home.read("data/secrets/friend-a.connector"), connector);
  } finally {
    home.remove();
    rmSync(bin, { recursive: true, force: true });
  }
});

test("init refuses to run as root", () => {
  const bin = toolbox(
    [...TOOLS.filter(tool => tool !== "id"), HASHER],
    { id: "echo 0" }
  );
  const home = installation();

  try {
    const result = home.runWith(bin, "init", "https://wa.example.org");

    assert.equal(result.status, 1);
    assert.match(result.stderr, /do not run this as root or with sudo/);
    assert.deepEqual(home.entries(), UNTOUCHED);
  } finally {
    home.remove();
    rmSync(bin, { recursive: true, force: true });
  }
});

test("The script must stand beside its Compose file", () => {
  const home = installation();

  try {
    rmSync(join(home.directory, "compose.yaml"));

    for (const args of [["init", "https://wa.example.org"], ["new-key"], ["pair"]]) {
      const result = home.run(...args);

      assert.equal(result.status, 1);
      assert.match(result.stderr, /compose\.yaml is not beside this script/);
      assert.deepEqual(home.entries(), ["setup.sh"]);
    }
  } finally {
    home.remove();
  }
});

test("pair asks first whether WhatsApp is linked, and then makes the bridge anew", () => {
  // A program in place of docker: it writes down how it was called and
  // where, and answers the question "is it linked?" as it is told.
  const docker = (linked: boolean, record: string) => [
    `printf '%s|' "$PWD" "$@" | tr '\\n' ' ' >> '${record}'`,
    `printf '\\n' >> '${record}'`,
    `[ "$2" = exec ] || exit 0`,
    `exit ${linked ? 0 : 1}`
  ].join("\n");

  for (const linked of [true, false]) {
    const home = installation();
    const record = join(home.directory, "docker.calls");
    const bin = toolbox([...TOOLS, HASHER], {
      ...AS_USER,
      docker: docker(linked, record)
    });

    try {
      home.run("init", "https://wa.example.org");

      const result = home.runWith(bin, "pair");
      const calls = readFileSync(record, "utf8")
        .trim()
        .split("\n")
        .map(line => line.split("|").slice(0, -1));

      assert.equal(result.status, 0, result.stderr);

      // Every call is made in the directory of the installation, where
      // Compose finds compose.yaml and .env.
      for (const call of calls) {
        assert.equal(
          statSync(call[0]!).ino,
          statSync(home.directory).ino
        );
      }

      const words = calls.map(call => call.slice(1));

      assert.deepEqual(words[0]!.slice(0, 5), [
        "compose", "exec", "-T", "gateway", "node"
      ]);
      assert.ok(words[0]!.join(" ").includes("usableInstances"));

      if (linked) {
        assert.equal(words.length, 1);
        assert.match(result.stdout, /linked already/);
        assert.ok(!result.stdout.includes("scan"));
      } else {
        assert.deepEqual(words.slice(1), [
          ["compose", "up", "-d", "--force-recreate", "bridge"],
          ["compose", "logs", "--follow", "bridge"]
        ]);
        assert.match(result.stdout, /Link a\s+device/);
        assert.ok(!result.stdout.includes("linked already"));
      }
    } finally {
      home.remove();
      rmSync(bin, { recursive: true, force: true });
    }
  }
});

test("pair without docker says so", () => {
  const home = installation();
  const bin = toolbox([...TOOLS, HASHER], AS_USER);

  try {
    home.run("init", "https://wa.example.org");

    const result = home.runWith(bin, "pair");

    assert.equal(result.status, 1);
    assert.match(result.stderr, /'docker' is needed/);
  } finally {
    home.remove();
    rmSync(bin, { recursive: true, force: true });
  }
});

test("The Compose file uses what the script writes and the Gateway knows", () => {
  const compose = readFileSync(COMPOSE, "utf8");

  // Every variable the file takes from .env is one the script writes
  // (or has a default in the file).
  const written = new Set([
    "GATEWAY_PUBLIC_ORIGIN",
    "GATEWAY_LISTEN",
    "GATEWAY_UID",
    "GATEWAY_GID"
  ]);

  const used = [...compose.matchAll(/\$\{([A-Z_]+)(:[-?][^}]*)?\}/g)];

  assert.ok(used.length >= 4);

  for (const [, name, fallback] of used) {
    assert.ok(
      written.has(name!) || (fallback ?? "").startsWith(":-"),
      `${name} is not written by setup.sh and has no default`
    );
  }

  // The paths the script writes are the paths the file mounts.
  for (const path of [
    "./data/secrets/friend-a.env",
    "./data/config:/config:ro",
    "./data/secrets:/opt/whatthebridge/secrets:ro",
    "./data/state:/state",
    "./data/bridge:/data"
  ]) {
    assert.ok(compose.includes(path), path);
  }

  // The Gateway's own settings in the file pass the Gateway's checks.
  const gateway = Object.fromEntries(
    [...compose.matchAll(/^\s+(WHATTHEBRIDGE_[A-Z_]+): "?([^"\n]+?)"?$/gm)]
      .map(([, name, value]) => [name!, value!])
  );

  assert.deepEqual(Object.keys(gateway).sort(), [
    "WHATTHEBRIDGE_BRIDGE_HOST",
    "WHATTHEBRIDGE_LISTEN_HOST",
    "WHATTHEBRIDGE_OAUTH",
    "WHATTHEBRIDGE_PAIRING_HELPER",
    "WHATTHEBRIDGE_PUBLIC_ORIGIN",
    "WHATTHEBRIDGE_REGISTRY_PATH",
    "WHATTHEBRIDGE_STATE_DIR"
  ]);

  const loaded = loadConfig({
    ...gateway,
    WHATTHEBRIDGE_PUBLIC_ORIGIN: "https://wa.example.org"
  });

  assert.equal(loaded.oauthEnabled, false);
  // Nothing in this installation starts the bridge anew.
  assert.equal(loaded.pairingHelper, false);
  assert.equal(loaded.bridgeHost, "bridge");
  assert.equal(loaded.host, "0.0.0.0");
  assert.equal(loaded.stateDirectory, "/state");

  // The bridge listens where the Gateway looks for its first slot,
  // and that port is not published.
  assert.ok(compose.includes('WHATSAPP_MCP_ADDR: "0.0.0.0:18101"'));
  assert.equal([...compose.matchAll(/^\s+ports:/gm)].length, 1);
  assert.ok(!/18101:/.test(compose));

  // The bridge is built from a commit, not from a branch.
  assert.match(
    compose,
    /^\s+context: https:\/\/github\.com\/[A-Za-z0-9-]+\/whatsapp-mcp\.git#[0-9a-f]{40}$/m
  );

  // The project has a name of its own, whatever its directory is.
  assert.match(compose, /^name: [a-z]+-quickstart$/m);

  // The images have names of their own. A machine that also runs the
  // installation with many accounts keeps its images.
  const images = [...compose.matchAll(/^\s+image: (\S+)$/gm)]
    .map(([, name]) => name!);

  assert.equal(images.length, 2);

  for (const image of images) {
    assert.match(image, /^local\/[a-z-]+:quickstart(-[0-9a-f]{7})?$/);
  }

  // Both containers run as the user of the set-up, with no extra
  // rights, and with limits.
  for (const line of [
    /^\s+user: "\$\{GATEWAY_UID:\?[^}]+\}:\$\{GATEWAY_GID:\?[^}]+\}"$/gm,
    /^\s+read_only: true$/gm,
    /^\s+- no-new-privileges:true$/gm,
    /^\s+- ALL$/gm,
    /^\s+cpus: /gm,
    /^\s+mem_limit: /gm,
    /^\s+pids_limit: /gm
  ]) {
    assert.equal([...compose.matchAll(line)].length, 2, String(line));
  }
});

test("Git leaves the installation out", () => {
  const git = readFileSync(IGNORE, "utf8").split("\n");

  for (const line of [".env", "data/", ".setup.*"]) {
    assert.ok(git.includes(line), `quickstart/.gitignore: ${line}`);
  }
});

const DOCKER_IGNORE = join(import.meta.dirname, "..", ".dockerignore");

// The file is not in the image in which the build runs these tests.
test("A build leaves the installation out", {
  skip: existsSync(DOCKER_IGNORE)
    ? false
    : "no .dockerignore here (inside the build of the image)"
}, () => {
  const docker = readFileSync(DOCKER_IGNORE, "utf8").split("\n");

  for (const line of ["**/.env*", "**/data", "**/.setup.*"]) {
    assert.ok(docker.includes(line), `.dockerignore: ${line}`);
  }
});
