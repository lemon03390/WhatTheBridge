// The set-up script of the single installation (quickstart/setup.sh).
//
// What it writes must be what the Gateway reads. So the files are read
// back with the Gateway's own parsers, and the key it prints is used
// against a Gateway that is given those files.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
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
  resolveConnectorKey,
  resolveLink
} from "../src/connectors.js";
import { parseLinksFile } from "../src/links.js";
import { createBridgeNetwork } from "./support/mock-bridge.js";
import { parseInternalToken } from "../src/credentials.js";
import type { InstanceName } from "../src/instances.js";
import { FileAccountRegistry } from "../src/registry.js";
import { loadConfig } from "../src/settings.js";
import { WORDS } from "./support/reader-words.js";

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
// A docker that answers and has no container. The set-up asks Docker
// questions; a test must not put them to the Docker of this machine.
const USUAL = toolbox([], { ...AS_USER, docker: "exit 0" });
const USUAL_PATH = `${USUAL}:${PATH}`;

test.after(() => {
  rmSync(USUAL, { recursive: true, force: true });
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
    // reading only, and it resolves to the first slot.
    const registry = new FileAccountRegistry(
      join(home.directory, "data/config/accounts.json")
    );

    assert.equal(registry.size, 1);

    const account = registry.resolve(record.subject, record.issuedAt);

    assert.equal(account?.instance, "friend-a");
    assert.equal(account?.permissionLevel, "core");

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

test("With no level, init allows reading only and says how to allow more", () => {
  const home = installation();

  try {
    const result = home.run("init", "https://wa.example.org");

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /level core: read only, nothing is sent or changed/);
    assert.ok(result.stdout.includes("./setup.sh level extended"));
    assert.ok(result.stdout.includes("./setup.sh level full"));
  } finally {
    home.remove();
  }
});

test("An installation that is set up keeps its level", () => {
  const home = installation();

  try {
    const origin = "https://wa.example.org";

    assert.equal(home.run("init", origin, "full").status, 0);

    const registry = home.read("data/config/accounts.json");

    assert.match(registry, /"permissionLevel":"full"/);
    assert.equal(home.run("new-key").status, 0);
    assert.equal(home.run("address", "https://other.example.org").status, 0);
    assert.equal(home.run("init", origin).status, 1);
    assert.equal(home.read("data/config/accounts.json"), registry);
  } finally {
    home.remove();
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

    assert.equal(level(), "core");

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
    `case "$*" in *"--status running"*) echo 0f0f ;; esac`,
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

      // Before the question: that Compose is there, that the project is
      // not another directory's, and that the Gateway runs.
      const asked = calls.map(call => call.slice(1));

      assert.deepEqual(
        asked.slice(0, 3).map(call => call.slice(0, 2).join(" ")),
        ["compose version", "ps -a", "compose ps"]
      );

      const words = asked.slice(3);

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

test("init listens on the port of a local address, so that the link works", () => {
  for (const [origin, listen] of [
    ["http://localhost:18090", "127.0.0.1:18090"],
    ["http://127.0.0.1:19000", "127.0.0.1:19000"],
    // Another machine or a name in front: that port is not ours.
    ["http://192.168.1.10:9000", "127.0.0.1:18080"],
    ["https://wa.example.org:8443", "127.0.0.1:18080"],
    ["http://localhost", "127.0.0.1:18080"]
  ]) {
    const home = installation();

    try {
      const result = home.run("init", origin!);

      assert.equal(result.status, 0, result.stderr);
      assert.equal(settings(home.read(".env")).GATEWAY_LISTEN, listen, origin);
    } finally {
      home.remove();
    }
  }
});

test("address moves the listening port to that of a new local address", () => {
  const home = installation();
  const listen = () => settings(home.read(".env")).GATEWAY_LISTEN;

  try {
    done(home, "init", "http://localhost:18080");

    // The way out when the port is taken: one command.
    assert.match(
      done(home, "address", "http://localhost:18090"),
      /listens on 127\.0\.0\.1:18090/
    );
    assert.equal(listen(), "127.0.0.1:18090");

    // A public name in front: the Gateway stays where it is.
    done(home, "address", "https://wa.example.org");
    assert.equal(listen(), "127.0.0.1:18090");

    // Opened to the network by hand: not changed, and said.
    writeFileSync(
      join(home.directory, ".env"),
      home.read(".env").replace(/^GATEWAY_LISTEN=.*$/m,
        "GATEWAY_LISTEN=0.0.0.0:18080")
    );
    assert.match(
      done(home, "address", "http://localhost:19000"),
      /GATEWAY_LISTEN[\s\S]*19000/
    );
    assert.equal(listen(), "0.0.0.0:18080");
  } finally {
    home.remove();
  }
});

// A docker for the questions about the machine. Whatever it is not
// told to fail at, it answers; "containers" are the directories from
// which the containers of the project were made.
function machine(
  given: {
    compose?: number;
    daemon?: number;
    listing?: number;
    containers?: string[];
    running?: boolean;
  },
  record: string
): string {
  return toolbox([...TOOLS, HASHER], {
    ...AS_USER,
    sleep: "exit 0",
    docker: [
      `printf '%s ' "$@" >> '${record}'`,
      `printf '\\n' >> '${record}'`,
      `case "$1 $2" in`,
      `    "compose version") exit ${given.compose ?? 0} ;;`,
      `    info*) exit ${given.daemon ?? 0} ;;`,
      `    "ps -a")`,
      ...(given.containers ?? []).map(at => `        echo '${at}'`),
      `        exit ${given.listing ?? 0} ;;`,
      `    "compose ps") ${given.running === false ? ":" : "echo 0f0f"} ;;`,
      `esac`,
      `exit 0`
    ].join("\n")
  });
}

test("init says when Docker cannot be used, and sets up all the same", () => {
  const cases: [Parameters<typeof machine>[0] | null, RegExp][] = [
    [null, /'docker' was not found/],
    [{ compose: 1 }, /Compose/],
    [{ daemon: 1 }, /does not answer/]
  ];

  for (const [given, said] of cases) {
    const home = installation();
    const bin = given === null
      ? toolbox([...TOOLS, HASHER], AS_USER)
      : machine(given, join(home.directory, "docker.calls"));

    try {
      const result = home.runWith(bin, "init", "https://wa.example.org");

      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr, /warning/);
      assert.match(result.stderr, said);
      keyOf(result.stdout, "https://wa.example.org");
      assert.ok(existsSync(join(home.directory, ".env")));
    } finally {
      home.remove();
      rmSync(bin, { recursive: true, force: true });
    }
  }
});

test("A second directory cannot take over the containers of an installation", () => {
  const elsewhere = mkdtempSync(join(tmpdir(), "whatthebridge-quickstart-other-"));

  try {
    // Containers of the project from another directory, also from one
    // that is gone: nothing is written, and no key is printed.
    for (const at of [elsewhere, join(elsewhere, "gone")]) {
      const home = installation();
      const bin = machine(
        { containers: [at] }, join(home.directory, "docker.calls")
      );

      try {
        const result = home.runWith(bin, "init", "https://wa.example.org");

        assert.equal(result.status, 1);
        assert.ok(result.stderr.includes(at), result.stderr);
        assert.match(result.stderr, /docker compose down/);
        assert.ok(!result.stdout.includes("/c/"));
        assert.ok(!existsSync(join(home.directory, ".env")));
        assert.ok(!existsSync(join(home.directory, "data")));
      } finally {
        home.remove();
        rmSync(bin, { recursive: true, force: true });
      }
    }

    // Its own containers are no hindrance: asked by the name in the
    // Compose file, or the one the environment or .env gives.
    const home = installation();
    const record = join(home.directory, "docker.calls");
    const own = machine({ containers: [home.directory] }, record);
    const other = machine({ containers: [elsewhere] }, record);

    try {
      assert.equal(
        home.runWith(own, "init", "https://wa.example.org").status, 0
      );
      assert.match(
        readFileSync(record, "utf8"),
        /label=com\.docker\.compose\.project=whatthebridge-quickstart /
      );

      // pair makes the bridge anew, and forget stops the Gateway: not
      // those of another directory.
      writeFileSync(record, "");
      writeFileSync(
        join(home.directory, ".env"),
        home.read(".env") + "COMPOSE_PROJECT_NAME=mine\n"
      );

      for (const args of [["pair"], ["readers", "forget", "claude"]]) {
        const result = home.runWith(other, ...args);

        assert.equal(result.status, 1, args.join(" "));
        assert.ok(result.stderr.includes(elsewhere), result.stderr);
      }

      const calls = readFileSync(record, "utf8");

      assert.match(calls, /compose\.project=mine /);
      assert.doesNotMatch(calls, / up | stop | run /);
      assert.ok(!existsSync(join(home.directory, ".setup.lock")));
    } finally {
      home.remove();
      rmSync(own, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
    }
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test("pair says what is missing, and leaves the bridge as it is", () => {
  const cases: [Parameters<typeof machine>[0], RegExp][] = [
    [{ compose: 1 }, /Compose v2/],
    [{ listing: 1 }, /could not ask Docker/],
    [{ running: false }, /Gateway is not running[\s\S]*docker compose up -d/]
  ];

  for (const [given, said] of cases) {
    const home = installation();
    const record = join(home.directory, "docker.calls");
    const bin = machine(given, record);

    try {
      done(home, "init", "https://wa.example.org");

      const result = home.runWith(bin, "pair");

      assert.equal(result.status, 1);
      assert.match(result.stderr, said);
      assert.doesNotMatch(readFileSync(record, "utf8"), / up | exec /);
    } finally {
      home.remove();
      rmSync(bin, { recursive: true, force: true });
    }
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

test("The bridge is built from the reviewed commit and gets time to stop", () => {
  const compose = readFileSync(COMPOSE, "utf8");

  // The commit whose source was read (tool names, settings, database).
  // A change here is a change of the bridge: read it again first.
  assert.match(
    compose,
    /whatsapp-mcp\.git#76c55b163a9edc5903a48a90c9ea5f96068ee95b$/m
  );
  assert.match(compose, /^ {4}image: local\/whatsapp-mcp:quickstart-76c55b1$/m);

  // At a stop this bridge waits for the messages that it still writes,
  // which can take 30 seconds. Docker's usual 10 would kill it.
  assert.match(compose, /^ {4}stop_grace_period: 60s$/m);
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

// ---------------------------------------------- a link for each assistant

const LINKS = "data/secrets/friend-a.links";
const CONNECTOR = "data/secrets/friend-a.connector";
const ORIGIN = "https://wa.example.org";

type Home = ReturnType<typeof installation>;

// A set-up installation and the key of its first link.
function setUp(level = "core"): { home: Home; first: string } {
  const home = installation();
  const result = home.run("init", ORIGIN, level);

  assert.equal(result.status, 0, result.stderr);

  return { home, first: keyOf(result.stdout, ORIGIN) };
}

// Runs a command that must succeed; its output.
function done(home: Home, ...args: string[]): string {
  const result = home.run(...args);

  assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
  assert.equal(result.stderr, "", args.join(" "));

  return result.stdout;
}

function lookUp(home: Home, key: string) {
  const file = (path: string) =>
    existsSync(join(home.directory, path)) ? home.read(path) : null;

  return resolveLink(
    key,
    instance => file(`data/secrets/${instance}.connector`),
    instance => file(`data/secrets/${instance}.links`)
  );
}

function sha(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

// Everything in data/ and .env, to see that nothing was written.
function snapshot(home: Home): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (path: string) => {
    const full = join(home.directory, path);

    if (statSync(full).isDirectory()) {
      for (const name of readdirSync(full).sort()) walk(`${path}/${name}`);
    } else {
      files[path] = readFileSync(full, "latin1");
    }
  };

  walk(".env");
  walk("data");

  return files;
}

function account(home: Home) {
  return parseConnectorFile("friend-a", home.read(CONNECTOR)).subject;
}

test("link add writes what the Gateway reads, prints the key once and keeps no key", () => {
  const { home, first } = setUp();

  try {
    const before = snapshot(home);
    const out = done(home, "link", "add", "claude");
    const key = keyOf(out, ORIGIN);

    assert.match(key, CONNECTOR_KEY_PATTERN);
    assert.notEqual(key, first);
    assert.equal(out.split(`${ORIGIN}/c/${key}/mcp`).length, 2);
    assert.ok(out.includes(`${ORIGIN}/c/${key}/setup`));
    assert.ok(out.includes(
      "The link 'claude' is made. Level core: read only, nothing is sent or changed."
    ));
    assert.ok(out.includes("./setup.sh link new-key claude"));
    assert.ok(!out.includes("./setup.sh new-key"));
    assert.ok(!out.includes("account's level"));

    const [link, ...more] = parseLinksFile(home.read(LINKS));

    assert.deepEqual(more, []);
    assert.equal(link!.name, "claude");
    assert.equal(link!.level, "core");
    assert.equal(link!.keySha256, sha(key));
    assert.equal(link!.subject, account(home));
    assert.ok(Math.abs(link!.issuedAt - Date.now() / 1000) < 60);
    assert.equal(lookUp(home, key)?.link, "claude");
    assert.equal(lookUp(home, first)?.link, "default");

    assert.equal(home.mode(LINKS), 0o600);

    const after = snapshot(home);

    assert.ok(Object.values(after).every(text => !text.includes(key)));

    delete after[LINKS];
    assert.deepEqual(after, before);

    // A second link: the first one's line stays as it was.
    const one = home.read(LINKS);
    const second = keyOf(done(home, "link", "add", "muse", "full"), ORIGIN);

    assert.ok(home.read(LINKS).startsWith(one));
    assert.equal(parseLinksFile(home.read(LINKS)).length, 2);
    assert.equal(lookUp(home, key)?.link, "claude");
    assert.equal(lookUp(home, second)?.level, "full");
    assert.deepEqual(
      readdirSync(join(home.directory, "data/secrets")).sort(),
      ["friend-a.connector", "friend-a.env", "friend-a.links"]
    );
  } finally {
    home.remove();
  }
});

test("The key of a named link opens a Gateway at the lower of the two levels", async () => {
  for (const [accountLevel, linkLevel, sends] of [
    ["full", "core", false],
    ["core", "full", false],
    ["full", "full", true]
  ] as const) {
    const { home } = setUp(accountLevel);
    const what = `account ${accountLevel}, link ${linkLevel}`;

    try {
      const out = done(home, "link", "add", "claude", linkLevel);
      const key = keyOf(out, ORIGIN);

      assert.equal(
        out.includes("The account's level is core, which is lower"),
        accountLevel === "core",
        what
      );

      const network = createBridgeNetwork();
      const gateway = createApp({
        registry: new FileAccountRegistry(
          join(home.directory, "data/config/accounts.json")
        ),
        oauthEnabled: false,
        connectorFile: instance =>
          instance === "friend-a" ? home.read(CONNECTOR) : null,
        linksFile: instance =>
          instance === "friend-a" ? home.read(LINKS) : null,
        internalToken: () => network.bridges["friend-a"].token,
        upstreamFetch: network.fetch,
        healthFetcher: network.healthFetch
      });
      const original = console.log;

      console.log = () => {};

      try {
        const reply = await gateway.app.request(`/c/${key}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream"
          },
          body: JSON.stringify(
            { jsonrpc: "2.0", id: 1, method: "tools/list" }
          )
        });
        const text = await reply.text();

        assert.equal(reply.status, 200, what);
        assert.ok(text.includes("list_messages"), what);
        assert.equal(text.includes("send_message"), sends, what);
      } finally {
        console.log = original;
        await gateway.close();
      }
    } finally {
      home.remove();
    }
  }
});

// A links file with what a person can add by hand.
function handMade(home: Home): { keys: string[]; lines: string[] } {
  const keys = ["a", "b", "c"].map(
    name => keyOf(done(home, "link", "add", name), ORIGIN)
  );
  const [a, b, c] = home.read(LINKS).split("\n") as [string, string, string];
  const lines = [
    "# mine: \\n \\t * $(x) `y` and spaces   ",
    a,
    "",
    "   ",
    `${b}\r`,
    "#  claude is not here\r",
    `${c}\r`,
    "",
    ""
  ];

  writeFileSync(join(home.directory, LINKS), lines.map(l => `${l}\n`).join(""));

  return { keys, lines };
}

const asFile = (lines: string[]) => lines.map(line => `${line}\n`).join("");

const HEADER = /^name +level +can do now +key made$/m;

test("link revoke, new-key and level change one line and leave the others byte for byte", () => {
  const { home, first } = setUp("full");

  try {
    const { keys: [a, b, c], lines } = handMade(home);
    const connector = home.read(CONNECTOR);
    const lineOfB = lines[4]!;

    // level: the hash, the date and the account of the line stay.
    done(home, "link", "level", "b", "extended");

    const changed = [...lines];

    changed[4] = lineOfB.replace(" core ", " extended ").replace("\r", "");
    assert.equal(home.read(LINKS), asFile(changed));
    assert.equal(lookUp(home, b!)?.level, "extended");

    const out = done(home, "link", "new-key", "b");
    const fresh = keyOf(out, ORIGIN);
    const [, , , , after] = home.read(LINKS).split("\n");

    assert.equal(
      home.read(LINKS),
      asFile(changed.map((line, i) => i === 4 ? after! : line))
    );
    assert.match(
      after!,
      new RegExp(`^b extended ${sha(fresh)} [0-9]+ ${account(home)}$`)
    );
    assert.equal(lookUp(home, b!), null);
    assert.equal(lookUp(home, fresh)?.link, "b");
    assert.ok(out.includes("./setup.sh link new-key b"));

    const revoked = done(home, "link", "revoke", "b");

    assert.match(revoked, /no longer works/);
    assert.match(revoked, /place in whats_new stays/);
    assert.equal(
      home.read(LINKS),
      asFile(changed.filter((_, i) => i !== 4))
    );
    assert.equal(lookUp(home, fresh), null);
    assert.equal(lookUp(home, a!)?.link, "a");
    assert.equal(lookUp(home, c!)?.link, "c");
    assert.equal(lookUp(home, first)?.link, "default");
    assert.equal(home.read(CONNECTOR), connector);
    assert.equal(home.mode(LINKS), 0o600);

    // The last links can go too.
    done(home, "link", "revoke", "a");
    done(home, "link", "revoke", "c");
    assert.deepEqual(parseLinksFile(home.read(LINKS)), []);
  } finally {
    home.remove();
  }
});

test("A link command that is refused writes nothing and prints no key", () => {
  const { home } = setUp();

  try {
    for (let i = 0; i < 7; i++) done(home, "link", "add", `agent-${i}`);

    done(home, "link", "add", "x".repeat(24));

    const before = snapshot(home);
    const refused: [string[], RegExp | null][] = [
      [["link", "add", "ninth"], /8 links already/],
      [["link", "add", "agent-0"], /there is a link 'agent-0' already/],
      [["link", "add", "default"], /reserved/],
      [["link", "add", "core"], /reserved/],
      [["link", "add", "extended"], /reserved/],
      [["link", "add", "full"], /reserved/],
      [["link", "add", "all"], /reserved/],
      [["link", "add", "Claude"], /name of a link/],
      [["link", "add", "a_b"], /name of a link/],
      [["link", "add", "-a"], /name of a link/],
      [["link", "add", "a b"], /name of a link/],
      [["link", "add", "a*"], /name of a link/],
      [["link", "add", ""], /name of a link/],
      [["link", "add", "a\nb"], /name of a link/],
      [["link", "add", "y".repeat(25)], /name of a link/],
      [["link", "add", "ok", "admin"], /level must be/],
      [["link", "revoke", "nobody"], /there is no link 'nobody'/],
      [["link", "new-key", "nobody"], /there is no link 'nobody'/],
      [["link", "level", "nobody", "core"], /there is no link 'nobody'/],
      [["link", "level", "agent-0", "root"], /level must be/],
      [["link", "new-key", "default"], /\.\/setup\.sh new-key/],
      [["link", "level", "default", "core"], /\.\/setup\.sh level/],
      [["link", "revoke", "agent"], /there is no link 'agent'/],
      // Words that are no command: the usage.
      [["link"], null],
      [["link", "add"], null],
      [["link", "add", "ok", "core", "more"], null],
      [["link", "list", "more"], null],
      [["link", "revoke"], null],
      [["link", "revoke", "a", "b"], null],
      [["link", "new-key"], null],
      [["link", "level", "agent-0"], null],
      [["link", "remove", "agent-0"], null]
    ];

    for (const [args, message] of refused) {
      const result = home.run(...args);
      const what = JSON.stringify(args);

      assert.equal(result.status, message === null ? 2 : 1, what);

      if (message !== null) assert.match(result.stderr, message, what);
      else assert.match(result.stdout, /^usage: /, what);

      assert.ok(!result.stdout.includes("/c/"), what);
      assert.deepEqual(snapshot(home), before, what);
    }
  } finally {
    home.remove();
  }
});

test("Link commands before the set-up say what to do", () => {
  for (const args of [
    ["link", "add", "claude"], ["link", "list"], ["link", "revoke", "claude"],
    ["link", "revoke", "default"], ["link", "new-key", "claude"],
    ["link", "level", "claude", "core"]
  ]) {
    const home = installation();

    try {
      const result = home.run(...args);

      assert.equal(result.status, 1, args.join(" "));
      assert.match(result.stderr, /not set up yet/);
      assert.deepEqual(home.entries(), UNTOUCHED);
    } finally {
      home.remove();
    }
  }
});

test("The script takes a links file exactly when the Gateway takes it", () => {
  const { home } = setUp();

  try {
    const subject = account(home);
    const good = (name: string, hash = sha(name)) =>
      `${name} core ${hash} 1797638400 ${subject}`;
    const many = (count: number) =>
      Array.from({ length: count }, (_, i) => `${good(`n${i}`)}\n`).join("");
    const filled = (bytes: number) => {
      const start = `${good("claude")}\n`;

      return `${start}#${"x".repeat(bytes - start.length - 2)}\n`;
    };
    const contents = [
      "",
      "\n",
      "# only a comment\n",
      good("claude"),
      `${good("claude")}\n`,
      `${good("claude")}\r\n${good("muse")}\r\n`,
      `${good("claude")}\r`,
      `\n  \n\t\n${good("claude")}\n\n\n`,
      `${good("claude")} \n`,
      ` ${good("claude")}\n`,
      `${good("claude").replace(" ", "  ")}\n`,
      `${good("claude").replaceAll(" ", "\t")}\n`,
      `${good("claude")} more\n`,
      "claude core\n",
      " # not a comment\n",
      `${good("Claude")}\n`,
      `${good("cl_aude")}\n`,
      `${good("a".repeat(25))}\n`,
      `${good("default")}\n`,
      `${good("all")}\n`,
      `${good("claude").replace(" core ", " admin ")}\n`,
      `${good("claude", "abc")}\n`,
      `${good("claude", sha("x").toUpperCase())}\n`,
      `${good("claude").replace("1797638400", "-1")}\n`,
      `${good("claude").replace("1797638400", "1".repeat(16))}\n`,
      `${good("claude").replace(subject, "not-a-uuid")}\n`,
      `${good("claude")}\n${good("claude", sha("y"))}\n`,
      `${good("claude")}\n${good("muse", sha("claude"))}\n`,
      `${good("claude")}\nbad\n`,
      many(8),
      many(9),
      filled(8192),
      filled(8193),
      `#${"é".repeat(4096)}\n`,
      // Blank for some readers and not for others: refused by both.
      `${good("claude")}\n\u00a0\n`,
      `${good("claude")}\n\u3000\n`,
      `${good("claude")}\n\ufeff\n`,
      `${good("claude")}\n\u2028\n`,
      `\ufeff# a comment\n`,
      // NUL bytes, also in a comment: a damaged file.
      `# a\u0000b\n${good("claude")}\n`,
      `${good("claude")}\n\u0000\u0000\u0000`,
      `${good("cla\u0000ude")}\n`,
      // Carriage returns and other blanks.
      "\r",
      `${good("claude")}\n\r`,
      "# x\r",
      " \t\v\f\r\n",
      `${good("claude")}\n  \r`
    ];
    let taken = 0;

    for (const content of contents) {
      writeFileSync(join(home.directory, LINKS), content);

      let gateway = true;

      try {
        parseLinksFile(content);
      } catch {
        gateway = false;
      }

      const result = home.run("link", "list");
      const what = JSON.stringify(content.slice(0, 200));

      assert.equal(result.status === 0, gateway, `${what}: ${result.stderr}`);

      if (!gateway) {
        assert.match(result.stderr, /is not one the Gateway accepts/, what);
        assert.ok(!/[a-f0-9]{64}/.test(result.stderr + result.stdout), what);

        const add = home.run("link", "add", "new-one");

        assert.equal(add.status, 1, what);
        assert.equal(home.read(LINKS), content, what);
      } else {
        taken++;
      }
    }

    // Both kinds were among them.
    assert.ok(taken >= 8 && contents.length - taken >= 20);
  } finally {
    home.remove();
  }
});

test("link add does not pass 8 KiB", () => {
  const { home } = setUp();

  try {
    const content = `#${"x".repeat(8100)}\n`;

    writeFileSync(join(home.directory, LINKS), content);

    const result = home.run("link", "add", "claude");

    assert.equal(result.status, 1);
    assert.match(result.stderr, /larger than 8 KiB/);
    assert.equal(home.read(LINKS), content);
  } finally {
    home.remove();
  }
});

test("link list shows name, level, what it can do now and the date, and no hash", () => {
  const { home, first } = setUp();

  try {
    const empty = done(home, "link", "list");

    assert.match(empty, /^default +account +core +\d{4}-\d\d-\d\d$/m);

    const key = keyOf(done(home, "link", "add", "claude", "full"), ORIGIN);

    // A date in the past, to see that it is the date of the line.
    writeFileSync(
      join(home.directory, LINKS),
      home.read(LINKS).replace(/ [0-9]{9,} /, " 86400 ")
    );

    const list = done(home, "link", "list");

    assert.match(list, HEADER);
    assert.match(list, /^claude +full +core +(1970-01-02)$/m);
    assert.ok(!/[a-f0-9]{64}/.test(list));
    assert.ok(!list.includes(key) && !list.includes(first));
    assert.ok(!list.includes(account(home)));

    done(home, "level", "extended");

    assert.match(done(home, "link", "list"), /^claude +full +extended /m);
    assert.match(done(home, "link", "list"), /^default +account +extended /m);
  } finally {
    home.remove();
  }
});

test("link revoke default closes the first key and keeps the installation whole", async () => {
  const { home, first } = setUp();

  try {
    const key = keyOf(done(home, "link", "add", "claude"), ORIGIN);
    const links = home.read(LINKS);
    const subject = account(home);
    const out = done(home, "link", "revoke", "default");

    assert.match(out, /first link is closed/);
    assert.ok(!out.includes("/c/"));
    assert.ok(!/[A-Za-z0-9_-]{43}/.test(out));
    assert.equal(lookUp(home, first), null);
    assert.equal(lookUp(home, key)?.link, "claude");
    assert.equal(home.read(LINKS), links);
    assert.equal(account(home), subject);
    assert.equal(home.mode(CONNECTOR), 0o600);
    assert.match(done(home, "link", "list"), /^default +account +nothing \(revoked\) /m);

    const gateway = createApp({
      registry: new FileAccountRegistry(
        join(home.directory, "data/config/accounts.json")
      ),
      oauthEnabled: false,
      connectorFile: instance =>
        instance === "friend-a" ? home.read(CONNECTOR) : null,
      internalToken: () => "a".repeat(64),
      healthFetcher: async () => new Response("ok\n")
    });

    try {
      const health = await (await gateway.app.request("/healthz")).json();

      assert.deepEqual(health.usableInstances, ["friend-a"]);
      assert.equal(health.instances[0].connector, "ok");
    } finally {
      await gateway.close();
    }

    // The other commands still work, and new-key opens it again.
    done(home, "level", "core");

    const fresh = keyOf(done(home, "new-key"), ORIGIN);

    assert.equal(lookUp(home, fresh)?.link, "default");
    assert.match(done(home, "link", "list"), /^default +account +core /m);
  } finally {
    home.remove();
  }
});

test("new-key and level of the first link leave the named links alone", () => {
  const { home } = setUp();

  try {
    done(home, "link", "add", "claude");

    const links = home.read(LINKS);

    done(home, "new-key");
    done(home, "level", "full");
    assert.equal(home.read(LINKS), links);
  } finally {
    home.remove();
  }
});

test("A link command with a program that fails changes nothing", () => {
  const { home } = setUp();

  try {
    done(home, "link", "add", "claude");

    const before = snapshot(home);
    const cases: Record<string, string>[] = [
      { sha256sum: "exit 0", shasum: "exit 0" },
      { sha256sum: "exit 1", shasum: "exit 1" },
      { dd: "exit 0" },
      { date: "exit 1" },
      { cat: "exit 1" },
      { sed: "exit 1" },
      { grep: "exit 2" }
    ];

    for (const scripts of cases) {
      const names = [...TOOLS, HASHER].filter(tool => !(tool in scripts));
      const bin = toolbox(names, { ...AS_USER, ...scripts });

      try {
        for (const args of [
          ["link", "add", "muse"],
          ["link", "new-key", "claude"],
          ["link", "revoke", "default"]
        ]) {
          const result = home.runWith(bin, ...args);
          const what = `${Object.keys(scripts)}: ${args.join(" ")}`;
          const after = snapshot(home);

          // revoke default needs no grep.
          if (result.status === 0 && args[1] === "revoke" &&
              ("grep" in scripts)) {
            writeFileSync(join(home.directory, CONNECTOR), before[CONNECTOR]!);
            continue;
          }

          assert.notEqual(result.status, 0, what);
          assert.ok(!result.stdout.includes("/c/"), what);
          assert.deepEqual(after, before, what);
        }
      } finally {
        rmSync(bin, { recursive: true, force: true });
      }
    }

    // The control: with every program the script needs, no other one.
    const whole = toolbox([...TOOLS, HASHER], AS_USER);

    try {
      for (const args of [
        ["link", "add", "muse"], ["link", "list"],
        ["link", "level", "muse", "full"], ["link", "new-key", "muse"],
        ["link", "revoke", "muse"], ["link", "revoke", "default"]
      ]) {
        const result = home.runWith(whole, ...args);

        assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
      }
    } finally {
      rmSync(whole, { recursive: true, force: true });
    }
  } finally {
    home.remove();
  }
});

test("init names link add", () => {
  const home = installation();

  try {
    assert.ok(
      done(home, "init", ORIGIN).includes("./setup.sh link add <name>")
    );
  } finally {
    home.remove();
  }
});

// ---------------------------------------------- one writer at a time

const LOCK = ".setup.lock";

// Starts a command and holds it at the point where it makes the key,
// after it has read the files it is going to write.
function hold(home: Home, ...args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "whatthebridge-quickstart-hold-"));
  const waiting = join(dir, "waiting");
  const go = join(dir, "go");
  const bin = toolbox(
    [...TOOLS.filter(tool => tool !== "dd"), HASHER],
    {
      ...AS_USER,
      dd: `: > '${waiting}'\n` +
        // Ends also when the test has gone: nothing is left running.
        `while [ -d '${dir}' ] && [ ! -e '${go}' ]; do /bin/sleep 0.05; done\n` +
        `exec '${where("dd")}' "$@"`
    }
  );
  const child = spawn(
    "/bin/sh", [join(home.directory, "setup.sh"), ...args],
    { env: { PATH: bin }, stdio: "ignore" }
  );
  const done = new Promise<number | null>(
    resolve => child.on("exit", code => resolve(code))
  );

  return {
    child,
    done,
    async ready() {
      const deadline = Date.now() + 10_000;

      while (!existsSync(waiting)) {
        assert.ok(Date.now() < deadline, "the command did not get there");
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    },
    release: () => writeFileSync(go, ""),
    remove() {
      writeFileSync(go, "");
      child.kill("SIGKILL");
      rmSync(dir, { recursive: true, force: true });
      rmSync(bin, { recursive: true, force: true });
    }
  };
}

test("A revoke beside a new-key does not come undone: the second command is refused", async () => {
  const { home, first } = setUp();
  const victim = keyOf(done(home, "link", "add", "victim"), ORIGIN);

  done(home, "link", "add", "other");

  const held = hold(home, "link", "new-key", "other");

  try {
    await held.ready();

    const second = home.run("link", "revoke", "victim");
    const before = snapshot(home);
    const writing = [
      ["new-key"], ["level", "full"], ["link", "add", "third"],
      ["link", "revoke", "victim"], ["link", "revoke", "default"],
      ["link", "new-key", "victim"], ["link", "level", "victim", "full"]
    ];

    for (const args of writing) {
      const refused = home.run(...args);

      assert.equal(refused.status, 1, args.join(" "));
      assert.match(refused.stderr, /another \.\/setup\.sh is at work/);
      assert.match(refused.stderr, /Nothing was changed/);
      assert.ok(!refused.stdout.includes("/c/"));
    }

    assert.deepEqual(snapshot(home), before);
    // Reading needs no lock.
    done(home, "link", "list");

    held.release();
    assert.equal(await held.done, 0);

    // What the second command said holds.
    assert.ok(second.status !== 0 || lookUp(home, victim) === null);
    assert.equal(second.status, 1);
    assert.ok(!existsSync(join(home.directory, LOCK)));

    done(home, "link", "revoke", "victim");
    assert.equal(lookUp(home, victim), null);
    assert.equal(lookUp(home, first)?.link, "default");
    assert.deepEqual(home.entries(), SET_UP);
  } finally {
    held.remove();
    home.remove();
  }
});

test("Many revokes beside new-keys: a revoke that says it is done stays done", async () => {
  const { home } = setUp();

  try {
    done(home, "link", "add", "other");

    const run = (...args: string[]) => new Promise<number | null>(
      resolve => spawn(
        "/bin/sh", [join(home.directory, "setup.sh"), ...args],
        { env: { PATH: USUAL_PATH }, stdio: "ignore" }
      ).on("exit", code => resolve(code))
    );

    for (let round = 0; round < 8; round++) {
      const key = keyOf(done(home, "link", "add", `v${round % 4}`), ORIGIN);
      const [revoked] = await Promise.all([
        run("link", "revoke", `v${round % 4}`),
        run("link", "new-key", "other")
      ]);

      if (revoked !== 0) {
        assert.equal(revoked, 1);
        done(home, "link", "revoke", `v${round % 4}`);
      }

      assert.equal(lookUp(home, key), null, `round ${round}`);
    }
  } finally {
    home.remove();
  }
});

test("A second init beside a running one is refused and prints no key", async () => {
  const home = installation();
  const held = hold(home, "init", ORIGIN);

  try {
    await held.ready();

    const second = home.run("init", ORIGIN);

    held.release();
    assert.equal(await held.done, 0);
    assert.equal(second.status, 1);
    assert.match(second.stderr, /another \.\/setup\.sh is at work/);
    assert.ok(!second.stdout.includes("/c/"));
    assert.deepEqual(home.entries(), SET_UP);
  } finally {
    held.remove();
    home.remove();
  }
});

test("A command stopped by a signal leaves no lock; a lock left by force names the way out", async () => {
  const { home } = setUp();
  // Every command held here, to be ended also when a check fails.
  const holds: ReturnType<typeof hold>[] = [];
  const held2 = (...args: string[]) => {
    holds.push(hold(home, ...args));

    return holds.at(-1)!;
  };

  try {
    done(home, "link", "add", "claude");

    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
      const held = held2("link", "new-key", "claude");

      await held.ready();
      held.child.kill(signal);
      held.release();
      assert.notEqual(await held.done, 0, signal);
      assert.ok(!existsSync(join(home.directory, LOCK)), signal);
    }

    const held = held2("link", "new-key", "claude");

    await held.ready();
    held.child.kill("SIGKILL");
    await held.done;

    assert.ok(existsSync(join(home.directory, LOCK)));

    const before = snapshot(home);
    const refused = home.run("link", "revoke", "claude");

    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /no longer runs/);
    assert.match(refused.stderr, /rm -r '[^']*\/\.setup\.lock'/);
    assert.deepEqual(snapshot(home), before);

    rmSync(join(home.directory, LOCK), { recursive: true });
    done(home, "link", "revoke", "claude");
  } finally {
    for (const held of holds) held.remove();

    home.remove();
  }
});

// A links file of exactly the given size with one link, "x".
function filledFile(home: Home, bytes: number): string {
  const line = `x core ${sha("x")} 1797638400 ${account(home)}\n`;
  const content = `${line}#${"c".repeat(bytes - line.length - 2)}\n`;

  assert.equal(Buffer.byteLength(content), bytes);
  writeFileSync(join(home.directory, LINKS), content);

  return content;
}

test("No link command writes a file that the Gateway would refuse for its size", () => {
  const { home } = setUp();

  try {
    const content = filledFile(home, 8192);
    const result = home.run("link", "level", "x", "extended");

    assert.equal(result.status, 1);
    assert.match(result.stderr, /larger than 8 KiB/);
    assert.equal(home.read(LINKS), content);

    // The same length is written, and a revoke makes the file shorter.
    done(home, "link", "new-key", "x");
    assert.equal(Buffer.byteLength(home.read(LINKS)), 8192);
    assert.equal(parseLinksFile(home.read(LINKS)).length, 1);
    done(home, "link", "revoke", "x");
  } finally {
    home.remove();
  }
});

test("A file with a NUL byte is refused, and the script says how to get out", () => {
  const { home } = setUp();

  try {
    const key = keyOf(done(home, "link", "add", "claude"), ORIGIN);

    writeFileSync(
      join(home.directory, LINKS), `${home.read(LINKS)}\u0000\u0000`
    );

    const content = home.read(LINKS);

    assert.equal(lookUp(home, key), null);

    for (const args of [
      ["list"], ["add", "muse"], ["revoke", "claude"],
      ["new-key", "claude"], ["level", "claude", "full"]
    ]) {
      const result = home.run("link", ...args);

      assert.equal(result.status, 1, args.join(" "));
      assert.match(result.stderr, /NUL byte/);
      assert.match(result.stderr, /no named link works/);
      assert.match(result.stderr, /[Dd]elete the file/);
      assert.match(result.stderr, /\.\/setup\.sh link add/);
      assert.equal(home.read(LINKS), content);
    }
  } finally {
    home.remove();
  }
});

test("The size is counted in bytes, whatever the language of the terminal is", () => {
  const { home } = setUp();

  try {
    // 4096 letters of two bytes each: more than 8 KiB.
    const content = `#${"é".repeat(4096)}\n`;

    writeFileSync(join(home.directory, LINKS), content);

    for (const locale of ["en_US.UTF-8", "zh_HK.UTF-8"]) {
      const result = spawnSync(
        "/bin/sh",
        [join(home.directory, "setup.sh"), "link", "list"],
        {
          encoding: "utf8",
          env: { PATH: USUAL_PATH, LANG: locale, LC_ALL: locale },
          timeout: 30_000
        }
      );

      assert.equal(result.status, 1, locale);
      assert.match(result.stderr, /larger than 8 KiB/, locale);
    }
  } finally {
    home.remove();
  }
});

test("The time of a link's key is set by add and new-key and by nothing else", () => {
  const { home } = setUp("full");

  try {
    const near = () => Math.floor(Date.now() / 1000);
    const issued = () => parseLinksFile(home.read(LINKS))[0]!.issuedAt;
    const age = (seconds: number) => writeFileSync(
      join(home.directory, LINKS),
      home.read(LINKS).replace(/ [0-9]{9,} /, ` ${seconds} `)
    );

    const key = keyOf(done(home, "link", "add", "claude"), ORIGIN);

    assert.ok(Math.abs(issued() - near()) <= 5);

    // A cut-off of the account, after the time of the link's key.
    const cutOff = near() - 100;

    age(cutOff - 100);
    writeFileSync(
      join(home.directory, "data/config/accounts.json"),
      JSON.stringify([{
        subject: account(home), instance: "friend-a", enabled: true,
        permissionLevel: "full", revokedBefore: cutOff
      }])
    );

    const registry = () => new FileAccountRegistry(
      join(home.directory, "data/config/accounts.json")
    );
    const opens = (of: string) => {
      const record = lookUp(home, of)!;

      return registry().resolve(record.subject, record.issuedAt) !== null;
    };

    assert.equal(opens(key), false);

    // Another level does not renew the key: it stays cut off.
    done(home, "link", "level", "claude", "extended");
    assert.equal(issued(), cutOff - 100);
    assert.equal(opens(key), false);

    const fresh = keyOf(done(home, "link", "new-key", "claude"), ORIGIN);

    assert.ok(Math.abs(issued() - near()) <= 5);
    assert.equal(opens(fresh), true);
  } finally {
    home.remove();
  }
});

test("link level says when the account allows less, and link add that a used name goes on", () => {
  const { home } = setUp("core");

  try {
    const added = done(home, "link", "add", "claude");

    assert.match(added, /name that was used before/);
    assert.match(added, /goes on from where that name stopped/);
    assert.match(added, /To start fresh,\s+delete the old places first/);
    assert.match(added, /\.\/setup\.sh readers forget/);

    assert.match(
      done(home, "link", "level", "claude", "full"),
      /The account's level is core, which is lower/
    );
    assert.doesNotMatch(
      done(home, "link", "level", "claude", "core"), /which is lower/
    );
  } finally {
    home.remove();
  }
});

// ---------------------------------------------- the reading places

const STATE = "data/state/whats-new.json";

interface FakeDocker {
  // The state of the Gateway's container, "none" for no container.
  state?: "running" | "paused" | "restarting" | "exited" | "created" |
    "dead" | "none";
  // Exit status of "ps" when it asks for this state.
  psFails?: "paused" | "restarting" | "running";
  // Exit status of "stop", "start" and "run".
  stop?: number;
  start?: number;
  run?: number;
  // Exit status of the question to the started Gateway.
  exec?: number;
  // Shell lines in place of "run" and before the end of "start".
  runs?: string;
  starts?: string;
}

// A program in place of docker: it writes down each call, and whether
// the lock of setup.sh was held then. "sleep" is one that waits for
// nothing.
function fakeDocker(home: Home, given: FakeDocker = {}) {
  const record = join(home.directory, "docker.calls");
  const lock = join(home.directory, LOCK);
  const bin = toolbox([...TOOLS, HASHER], {
    ...AS_USER,
    sleep: "exit 0",
    docker: [
      // "Which containers has the project": none, and not written down.
      `[ "$1" != ps ] || exit 0`,
      `held=free; [ -d '${lock}' ] && held=locked`,
      `printf '%s ' "$held" "$@" >> '${record}'`,
      `printf '\\n' >> '${record}'`,
      `case $2 in`,
      `    ps)`,
      ...(given.psFails
        ? [`        case "$*" in *"--status ${given.psFails} "*) exit 1 ;; esac`]
        : []),
      `        case "$*" in *"--status ${given.state ?? "running"} "*) echo 0f0f ;; esac`,
      `        exit 0 ;;`,
      `    stop) exit ${given.stop ?? 0} ;;`,
      `    start) ${given.starts ?? ":"}`,
      `        exit ${given.start ?? 0} ;;`,
      `    run) ${given.runs ?? `exit ${given.run ?? 0}`} ;;`,
      `    exec) exit ${given.exec ?? 0} ;;`,
      `esac`,
      `exit 64`
    ].join("\n")
  });

  return {
    bin,
    path: `${bin}:/bin:/usr/bin`,
    record,
    // Each call as "locked compose stop gateway". The question to the
    // started Gateway is told as "locked asks".
    calls: () => existsSync(record)
      ? readFileSync(record, "utf8").trim().split("\n")
        .map(line => line.trim())
        .filter(line => line.startsWith("locked") || line.startsWith("free"))
        .map(line => line.replace(/compose exec -T gateway node .*/, "asks"))
      : [],
    remove: () => rmSync(bin, { recursive: true, force: true })
  };
}

const RUN = "compose run --rm --no-deps -T gateway dist/readers-cli.js";
const PS = ["paused", "restarting", "running"]
  .map(state => `locked compose ps -q --status ${state} gateway`);

function withDocker(
  given: FakeDocker,
  body: (home: Home, docker: ReturnType<typeof fakeDocker>) => void
) {
  const { home } = setUp();
  const docker = fakeDocker(home, given);

  try {
    body(home, docker);
  } finally {
    docker.remove();
    home.remove();
  }
}

test("readers lists in a one-off container and leaves the Gateway running", () => {
  withDocker({}, (home, docker) => {
    const result = home.runWith(docker.bin, "readers");

    assert.equal(result.status, 0, result.stderr);
    // No lock, no stop: it only reads.
    assert.deepEqual(docker.calls(), [`free ${RUN} list`]);
    assert.ok(!existsSync(join(home.directory, LOCK)));
  });
});

test("readers says so when the list cannot be had", () => {
  withDocker({ run: 1 }, (home, docker) => {
    const result = home.runWith(docker.bin, "readers");

    assert.equal(result.status, 1);
    assert.match(result.stderr, /list of reading places is not complete/);
    assert.match(result.stderr, /docker compose up -d --build/);
  });
});

test("readers forget stops the Gateway, runs the command and starts it again", () => {
  withDocker({}, (home, docker) => {
    const result = home.runWith(
      docker.bin, "readers", "forget", "claude", "digest"
    );

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(docker.calls(), [
      ...PS,
      "locked compose stop gateway",
      `locked ${RUN} forget claude digest`,
      "locked compose start gateway",
      "locked asks"
    ]);
    assert.match(result.stdout, /The Gateway is started again/);
    assert.match(result.stdout, /holds every reading place for 10 minutes/);
    assert.ok(!existsSync(join(home.directory, LOCK)));
  });
});

test("readers forget: a container that does not run is left as it is", () => {
  for (const state of ["exited", "created", "dead", "none"] as const) {
    withDocker({ state }, (home, docker) => {
      const result = home.runWith(docker.bin, "readers", "forget", "claude");

      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(docker.calls(), [
        ...PS, `locked ${RUN} forget claude`
      ], state);
      assert.match(result.stdout, /was not running/);
      assert.doesNotMatch(result.stdout, /10 minutes/);
    });
  }
});

test("readers forget refuses a paused or restarting Gateway and says what to do", () => {
  const cases = [
    ["paused", /is paused[\s\S]*docker compose unpause gateway/],
    ["restarting", /restarting again and again[\s\S]*docker compose stop gateway/]
  ] as const;

  for (const [state, said] of cases) {
    withDocker({ state }, (home, docker) => {
      const result = home.runWith(docker.bin, "readers", "forget", "claude");

      assert.equal(result.status, 1, state);
      assert.match(result.stderr, said);
      assert.match(result.stderr, /No reading place was removed/);
      assert.ok(
        docker.calls().every(call => call.includes(" compose ps ")), state
      );
      assert.ok(!existsSync(join(home.directory, LOCK)));
    });
  }
});

test("readers forget: a state that Docker cannot tell is not \"not running\"", () => {
  for (const psFails of ["paused", "restarting", "running"] as const) {
    withDocker({ psFails, state: "none" }, (home, docker) => {
      const result = home.runWith(docker.bin, "readers", "forget", "claude");

      assert.equal(result.status, 1, psFails);
      assert.match(result.stderr, /could not ask Docker/);
      assert.ok(
        docker.calls().every(call => call.includes(" compose ps ")), psFails
      );
    });
  }
});

test("readers forget: whatever fails, the Gateway is started again and the outcome is said", () => {
  const nothing = /No reading place was removed/;
  const unknown = /not known whether/;
  const cases: [FakeDocker, RegExp, RegExp | null][] = [
    // The command refused, or did not take the words: nothing changed.
    [{ run: 1 }, nothing, unknown],
    [{ run: 2 }, nothing, unknown],
    // The container did not run, or was killed: it cannot be told.
    [{ run: 125 }, unknown, nothing],
    [{ run: 137 }, unknown, nothing],
    // It would not stop: the command is not run.
    [{ stop: 1 }, /could not be stopped\. No reading place was removed/, null]
  ];

  for (const [given, said, unsaid] of cases) {
    withDocker(given, (home, docker) => {
      const result = home.runWith(docker.bin, "readers", "forget", "claude");
      const label = JSON.stringify(given);

      assert.equal(result.status, 1, label);
      assert.match(result.stderr, said, label);
      if (unsaid) assert.doesNotMatch(result.stderr, unsaid, label);
      assert.equal(
        docker.calls().filter(c => c === "locked compose start gateway")
          .length, 1, label
      );
      assert.equal(
        docker.calls().some(c => c.includes(" run ")),
        given.stop === undefined,
        label
      );
      assert.ok(!existsSync(join(home.directory, LOCK)), label);
    });
  }
});

test("readers forget says when the Gateway could not be started, or does not answer", () => {
  const cases: [FakeDocker, RegExp, number][] = [
    [{ start: 1 }, /Gateway is NOT running[\s\S]*docker compose up -d/, 0],
    // Started, and it stops again: asked a number of times, then said.
    [{ exec: 1 }, /does not answer[\s\S]*docker compose logs/, 15]
  ];

  for (const [given, said, asked] of cases) {
    for (const run of [0, 1]) {
      withDocker({ ...given, run }, (home, docker) => {
        const result = home.runWith(docker.bin, "readers", "forget", "claude");

        assert.equal(result.status, 1);
        assert.match(result.stderr, said);
        assert.match(
          result.stderr,
          run === 0 ? /The place was removed/ : /No reading place was removed/
        );
        assert.ok(!result.stdout.includes("is started again"));
        assert.equal(
          docker.calls().filter(c => c === "locked asks").length, asked
        );
        // Said once.
        assert.equal(
          docker.calls().filter(c => c === "locked compose start gateway")
            .length, 1
        );
        assert.ok(!existsSync(join(home.directory, LOCK)));
      });
    }
  }
});

// The script in a process group of its own, so that a signal reaches it
// and the program it waits for, as Ctrl-C and a closed terminal do.
async function signalled(
  shell: string,
  signal: NodeJS.Signals,
  // The signal is sent when the fake docker has been called so.
  moments: string[]
) {
  const { home } = setUp();
  // Long enough for the signal; "sleep" of the toolbox does not wait.
  const wait = "/bin/sleep 2";
  const docker = fakeDocker(home, {
    runs: `${wait}; exit 0`, starts: wait
  });
  const child = spawn(
    shell, [join(home.directory, "setup.sh"), "readers", "forget", "claude"],
    { env: { PATH: docker.bin }, detached: true }
  );
  let out = "";
  let err = "";

  child.stdout.on("data", part => { out += part; });
  child.stderr.on("data", part => { err += part; });

  const done = new Promise<number | null>(
    resolve => child.on("close", code => resolve(code))
  );

  try {
    let seen = 0;

    for (const moment of moments) {
      const deadline = Date.now() + 10_000;

      for (;;) {
        const calls = docker.calls();
        const at = calls.findIndex(
          (call, index) => index >= seen && call.includes(moment)
        );

        if (at >= 0) {
          seen = at + 1;
          break;
        }

        assert.ok(Date.now() < deadline, `no call "${moment}"`);
        await new Promise(resolve => setTimeout(resolve, 20));
      }

      await new Promise(resolve => setTimeout(resolve, 200));
      process.kill(-child.pid!, signal);
    }

    const status = await done;

    return {
      status, out, err, calls: docker.calls(),
      locked: existsSync(join(home.directory, LOCK))
    };
  } finally {
    if (child.exitCode === null) {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        // It has ended.
      }
    }

    docker.remove();
    home.remove();
  }
}

const SHELLS = ["/bin/sh", ...(where("dash") ? [where("dash")!] : [])];

test("readers forget, stopped by a signal, starts the Gateway again, says so and frees the lock", async () => {
  const cases: [NodeJS.Signals, string[]][] = [
    ["SIGINT", [" run "]],
    ["SIGHUP", [" run "]],
    ["SIGTERM", [" run "]],
    // During the start of the Gateway, once and twice.
    ["SIGINT", ["compose start"]],
    ["SIGHUP", ["compose start"]],
    ["SIGINT", [" run ", "compose start"]],
    ["SIGINT", ["compose start", "compose start"]]
  ];

  for (const shell of SHELLS) {
    for (const [signal, moments] of cases) {
      const result = await signalled(shell, signal, moments);
      const label = `${shell} ${signal} ${moments.join(",")}`;

      assert.equal(result.status, 130, `${label}\n${result.err}`);
      assert.match(result.out, /The Gateway is started again/, label);
      assert.equal(result.calls.at(-1), "locked asks", label);
      assert.equal(result.locked, false, label);
      if (moments[0] === " run ") {
        assert.match(result.err, /not known whether the place/, label);
      }
    }
  }
});

test("The lock message of a cut-off forget names the command that starts the Gateway", () => {
  for (const stopped of [true, false]) {
    withDocker({}, (home, docker) => {
      mkdirSync(join(home.directory, LOCK));
      if (stopped) {
        writeFileSync(join(home.directory, LOCK, "gateway-stopped"), "");
      }

      const result = home.runWith(docker.bin, "readers", "forget", "claude");

      assert.equal(result.status, 1);
      assert.match(result.stderr, /rm -r '[^']*\.setup\.lock'/);
      assert.equal(
        /may still be stopped[\s\S]*docker compose up -d/.test(result.stderr),
        stopped
      );
    });
  }
});

test("The mark that the Gateway was stopped is in the lock from before the stop", () => {
  withDocker({
    runs: `[ -e '.setup.lock/gateway-stopped' ] && exit 0; exit 1`
  }, (home, docker) => {
    const result = home.runWith(docker.bin, "readers", "forget", "claude");

    assert.equal(result.status, 0, result.stderr);
  });
});

test("readers forget takes the words the command takes, and no other", () => {
  withDocker({}, (home, docker) => {
    for (const args of WORDS.taken) {
      const before = docker.calls().length;
      const result = home.runWith(docker.bin, "readers", "forget", ...args);

      assert.equal(result.status, 0, `${JSON.stringify(args)}${result.stderr}`);
      assert.ok(docker.calls().slice(before)
        .includes(`locked ${RUN} forget ${args.join(" ")}`));
    }

    const before = docker.calls().length;

    for (const args of WORDS.refused) {
      const result = home.runWith(docker.bin, "readers", "forget", ...args);

      assert.equal(result.status, 1, JSON.stringify(args));
      assert.match(result.stderr, /names are those/, JSON.stringify(args));
    }

    assert.equal(docker.calls().length, before);
  });
});

test("readers refuses wrong words and a lock before it touches anything", () => {
  withDocker({}, (home, docker) => {
    for (const args of [
      ["forget"], ["forget", "a", "b", "c"], ["list"], ["claude"]
    ]) {
      const result = home.runWith(docker.bin, "readers", ...args);

      assert.notEqual(result.status, 0, args.join("|"));
    }

    mkdirSync(join(home.directory, LOCK));
    assert.match(
      home.runWith(docker.bin, "readers", "forget", "claude").stderr,
      /another \.\/setup\.sh/
    );
    assert.deepEqual(docker.calls(), []);
  });

  const empty = installation();
  const docker = fakeDocker(empty);

  try {
    for (const args of [[], ["forget", "claude"]]) {
      assert.match(
        empty.runWith(docker.bin, "readers", ...args).stderr,
        /not set up yet/
      );
    }

    assert.deepEqual(docker.calls(), []);
  } finally {
    docker.remove();
    empty.remove();
  }
});

test("readers through the command of the image: the printed names are the ones forget takes", () => {
  const { home } = setUp();
  const root = join(import.meta.dirname, "..");
  const place = { place: 1797638400, previous: 1797638300,
    at: 1797638460, seen: [] };
  const scope = "friend-a-0123456789ab";

  writeFileSync(join(home.directory, STATE), JSON.stringify({
    version: 1,
    marks: {
      [scope]: { default: place, claude: place },
      [`${scope}_claude`]: { claude: place }
    }
  }));

  // "run … dist/readers-cli.js <words>": the words go to the source.
  const docker = fakeDocker(home, {
    runs: `shift 7; cd '${root}' && ` +
      `WHATTHEBRIDGE_STATE_DIR='${join(home.directory, "data", "state")}' ` +
      `WHATTHEBRIDGE_LISTEN_PORT=1 ` +
      `exec '${process.execPath}' --import tsx src/readers-cli.ts "$@"`
  });

  try {
    const listed = home.runWith(docker.path, "readers");

    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, /^default +claude /m);
    assert.match(listed.stdout, /^claude +claude /m);

    const forgot = home.runWith(
      docker.path, "readers", "forget", "default", "claude"
    );

    assert.equal(forgot.status, 0, forgot.stderr);
    assert.deepEqual(
      Object.keys(JSON.parse(home.read(STATE)).marks[scope]), ["default"]
    );

    const none = home.runWith(docker.path, "readers", "forget", "nobody");

    assert.equal(none.status, 1);
    assert.match(none.stderr, /No reading place was removed/);
  } finally {
    docker.remove();
    home.remove();
  }
});
