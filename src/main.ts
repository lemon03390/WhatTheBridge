import { serve } from "@hono/node-server";

import { config } from "./config.js";
import { createApp } from "./app.js";
import {
  AccountRegistry,
  FileAccountRegistry
} from "./registry.js";
import { GATEWAY_VERSION } from "./version.js";
import {
  FileWhatsNewStore,
  MemoryWhatsNewStore,
  errorCode
} from "./whats-new.js";

import { refuseStart } from "./start.js";

const registryPath =
  process.env.WHATTHEBRIDGE_REGISTRY_PATH;

const registry = registryPath
  ? new FileAccountRegistry(registryPath)
  : new AccountRegistry([]);

// With a state directory the places of whats_new survive a restart.
// With none they live in memory: after a restart each reader gets a
// first look again.
let whatsNewStore: MemoryWhatsNewStore;

if (config.stateDirectory === null) {
  whatsNewStore = new MemoryWhatsNewStore();
} else {
  const store = new FileWhatsNewStore(config.stateDirectory);

  try {
    store.probe();
  } catch (error) {
    refuseStart("state_directory_unusable", {
      variable: "WHATTHEBRIDGE_STATE_DIR",
      code: errorCode(error)
    });
  }

  whatsNewStore = store;
}

const gateway = createApp({
  registry,
  whatsNewStore
});

const server = serve(
  {
    fetch: gateway.app.fetch,
    hostname: config.host,
    port: config.port
  },
  () => {
    // Written when the Gateway listens, not before. The addresses
    // are the ones in effect: set, default or derived.
    console.log(JSON.stringify({
      event: "gateway_started",
      version: GATEWAY_VERSION,
      protocolMode: "dual-stateless",
      registeredAccounts: registry.size,
      host: config.host,
      port: config.port,
      publicOrigin: config.publicOrigin,
      connectorOrigin: config.connectorOrigin,
      bridgeHost: config.bridgeHost,
      oauth: config.oauthEnabled ? "on" : "off",
      ...(config.oauthEnabled ? { issuer: config.issuer } : {}),
      state: config.stateDirectory === null ? "memory" : "directory",
      pairingHelper: config.pairingHelper ? "on" : "off"
    }));
  }
);

let shuttingDown = false;

async function shutdown() {
  if (shuttingDown) return;

  shuttingDown = true;

  server.close();

  try {
    await gateway.close();
  } catch {
    process.exitCode = 1;
  }
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
