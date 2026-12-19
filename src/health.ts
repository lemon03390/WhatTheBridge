import { config } from "./config.js";

import {
  bridgeHealthUrl,
  type InstanceName
} from "./instances.js";

import { type RegistryProvider } from "./registry.js";

import { getInternalToken } from "./credentials.js";
import {
  parseConnectorFile,
  readConnectorFile
} from "./connectors.js";

const KEYCLOAK_DISCOVERY =
  `${config.issuerInternalUrl}/.well-known/openid-configuration`;

const PROBE_TIMEOUT_MS = 2000;

// Where a failed check has its effect:
//   none      all checks pass
//   instance  the Gateway, the registry and Keycloak are in order;
//             one or more instances are not. Other accounts work.
//   global    the registry or Keycloak is unavailable. No account works.
//
// With OAuth switched off there is no Keycloak to ask: its check is
// reported as "disabled" and counts as passed. A connector key is
// then the only way into an account, so an instance counts as usable
// only with a connector file that can be read.
export type OutageScope = "none" | "instance" | "global";

export type CredentialState =
  | "ok"
  | "unavailable"
  | "duplicate";

interface HealthDependencies {
  registry: RegistryProvider;
  internalToken?: typeof getInternalToken;
  fetcher?: typeof fetch;
  // Tests only: replaces the setting.
  oauthEnabled?: boolean;
  // Tests only: the content of a connector file, or null.
  connectorFile?: (instance: InstanceName) => string | null;
}

export function createHealthChecks(
  deps: HealthDependencies
) {
  const internalToken =
    deps.internalToken ?? getInternalToken;

  const fetcher = deps.fetcher ?? fetch;

  const oauthEnabled = deps.oauthEnabled ?? config.oauthEnabled;

  const connectorFile = deps.connectorFile ?? readConnectorFile;

  // True when the instance has a connector file whose key opens it:
  // the file can be read, and the registry gives its subject this
  // instance (the check a key request passes, see app.ts).
  function hasConnector(instance: InstanceName): boolean {
    try {
      const content = connectorFile(instance);

      if (content === null) return false;

      const record = parseConnectorFile(instance, content);

      return deps.registry.resolve(
        record.subject,
        record.issuedAt
      )?.instance === instance;
    } catch {
      return false;
    }
  }

  function readiness() {
    let snapshot;

    try {
      snapshot = deps.registry.healthSnapshot();
    } catch {
      return {
        ready: false,
        scope: "global" as OutageScope,
        registry: "unavailable" as const,
        credentials: "not_checked" as const,
        registeredAccounts: null,
        enabledInstances: [] as InstanceName[],
        disabledInstances: [] as InstanceName[],
        unavailableCredentials: [] as InstanceName[],
        duplicateCredentials: [] as InstanceName[]
      };
    }

    const unavailableCredentials: InstanceName[] = [];
    const tokens = new Map<string, InstanceName[]>();

    for (const instance of snapshot.enabledInstances) {
      try {
        const token = internalToken(instance);

        if (!/^[a-f0-9]{64}$/.test(token)) {
          unavailableCredentials.push(instance);
          continue;
        }

        tokens.set(
          token,
          [...(tokens.get(token) ?? []), instance]
        );
      } catch {
        unavailableCredentials.push(instance);
      }
    }

    // Each bridge must have its own token. Two enabled instances
    // with the same token are a provisioning error: both are
    // reported as unusable. The token itself is never reported.
    const duplicateCredentials = [...tokens.values()]
      .filter(instances => instances.length > 1)
      .flat();

    const ready =
      unavailableCredentials.length === 0 &&
      duplicateCredentials.length === 0;

    return {
      ready,
      scope: (ready ? "none" : "instance") as OutageScope,
      registry: "ok" as const,
      credentials: ready
        ? "ok" as const
        : "unavailable" as const,
      registeredAccounts: snapshot.registered,
      enabledInstances: snapshot.enabledInstances,
      disabledInstances: snapshot.disabledInstances,
      unavailableCredentials,
      duplicateCredentials
    };
  }

  async function checkKeycloak(): Promise<boolean> {
    try {
      const response = await fetcher(
        KEYCLOAK_DISCOVERY,
        {
          redirect: "error",
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
        }
      );

      if (!response.ok) {
        await response.body?.cancel();
        return false;
      }

      const body = await response.json();

      return (
        body !== null &&
        typeof body === "object" &&
        body.issuer === config.issuer &&
        body.jwks_uri ===
          config.issuer + "/protocol/openid-connect/certs"
      );
    } catch {
      return false;
    }
  }

  async function checkBridge(
    instance: InstanceName
  ): Promise<boolean> {
    try {
      const response = await fetcher(
        bridgeHealthUrl(instance),
        {
          redirect: "error",
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
        }
      );

      if (!response.ok) {
        await response.body?.cancel();
        return false;
      }

      return (await response.text()).trim() === "ok";
    } catch {
      return false;
    }
  }

  async function diagnostics() {
    const local = readiness();

    const [issuerReachable, bridges] = await Promise.all([
      oauthEnabled ? checkKeycloak() : Promise.resolve(false),
      Promise.all(
        local.enabledInstances.map(async instance => ({
          instance,
          reachable: await checkBridge(instance)
        }))
      )
    ]);

    // One record for each enabled instance. A bridge that answers
    // /healthz can still wait for pairing: "reachable" is not
    // "paired". Pairing is checked by whatthebridge-instancectl.
    const instances = bridges.map(bridge => {
      const credentials: CredentialState =
        local.duplicateCredentials.includes(bridge.instance)
          ? "duplicate"
          : local.unavailableCredentials.includes(bridge.instance)
            ? "unavailable"
            : "ok";

      // With OAuth on, the way in is the sign-in, and the connector
      // file is not looked at here (as before).
      const connector = oauthEnabled
        ? null
        : hasConnector(bridge.instance);

      return {
        instance: bridge.instance,
        credentials,
        bridge: bridge.reachable
          ? "reachable" as const
          : "unreachable" as const,
        ...(connector === null
          ? {}
          : {
              connector: connector
                ? "ok" as const
                : "missing" as const
            }),
        usable:
          credentials === "ok" &&
          bridge.reachable &&
          connector !== false
      };
    });

    // What the other checks need of the issuer: reachable, or not
    // in use.
    const keycloak = !oauthEnabled || issuerReachable;

    const globalOk =
      local.registry === "ok" && keycloak;

    const usableInstances = globalOk
      ? instances
          .filter(instance => instance.usable)
          .map(instance => instance.instance)
      : [];

    const degradedInstances = instances
      .filter(instance => !instance.usable)
      .map(instance => instance.instance);

    const healthy =
      local.ready &&
      keycloak &&
      instances.every(instance => instance.usable);

    const scope: OutageScope = !globalOk
      ? "global"
      : degradedInstances.length > 0
        ? "instance"
        : "none";

    return {
      healthy,
      ...local,
      scope,
      keycloak: !oauthEnabled
        ? "disabled" as const
        : issuerReachable
          ? "ok" as const
          : "unavailable" as const,
      bridges,
      instances,
      usableInstances,
      degradedInstances
    };
  }

  return {
    readiness,
    diagnostics
  };
}
