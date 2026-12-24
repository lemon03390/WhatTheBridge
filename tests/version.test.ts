import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { createApp } from "../src/app.js";
import { AccountRegistry } from "../src/registry.js";
import { GATEWAY_VERSION } from "../src/version.js";

const root = join(import.meta.dirname, "..");

test("GATEWAY_VERSION matches package.json and package-lock.json", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));

  assert.equal(GATEWAY_VERSION, "0.8.0");
  assert.equal(pkg.version, GATEWAY_VERSION);
  assert.equal(lock.version, GATEWAY_VERSION);
  assert.equal(lock.packages[""].version, GATEWAY_VERSION);
});

test("no other hardcoded Gateway version in src/", () => {
  const offenders: string[] = [];

  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);

      if (statSync(path).isDirectory()) {
        walk(path);
      } else if (path.endsWith(".ts") && !path.endsWith("version.ts")) {
        if (/["']0\.\d+\.\d+["']/.test(readFileSync(path, "utf8"))) {
          offenders.push(path);
        }
      }
    }
  };

  walk(join(root, "src"));
  assert.deepEqual(offenders, []);
});

test("/livez and /healthz report the release version", async () => {
  const gateway = createApp({
    registry: new AccountRegistry([]),
    healthFetcher: (async () => new Response("down", { status: 503 })) as typeof fetch
  });

  try {
    const live = await gateway.app.request("/livez");
    assert.equal(live.status, 200);
    assert.equal((await live.json()).version, GATEWAY_VERSION);

    const health = await gateway.app.request("/healthz");
    assert.equal((await health.json()).version, GATEWAY_VERSION);
  } finally {
    await gateway.close();
  }
});
