// The complete list of WhatsApp bridge instances and their loopback
// ports. This table is the only place where an instance name becomes
// a network address or a file name.
//
// The account registry selects one of these names. It cannot supply a
// host, a port, a URL or a path, so a changed registry cannot make the
// Gateway connect to a different address.
//
// The host tools of an installation with several accounts (not
// published) mirror the ports of this table and always use the
// loopback address.
//
// The host of the bridges is one setting of the whole process
// (WHATTHEBRIDGE_BRIDGE_HOST, default the loopback address). It is a host
// only, so it cannot move an instance to another port.
import { config, hostForUrl } from "./config.js";

const INSTANCE_PORTS = Object.freeze({
  personal: 18081,
  "friend-a": 18101,
  "friend-b": 18102,
  "friend-c": 18103,
  "friend-d": 18104,
  "friend-e": 18105,
} as const);

export type InstanceName = keyof typeof INSTANCE_PORTS;

export const INSTANCE_NAMES = Object.freeze(
  Object.keys(INSTANCE_PORTS) as InstanceName[]
) as readonly [InstanceName, ...InstanceName[]];

export function isInstanceName(
  value: unknown
): value is InstanceName {
  return (
    typeof value === "string" &&
    Object.hasOwn(INSTANCE_PORTS, value)
  );
}

function bridgeBase(instance: InstanceName): string {
  return `http://${hostForUrl(config.bridgeHost)}:${port(instance)}`;
}

function port(instance: InstanceName): number {
  if (!isInstanceName(instance)) {
    throw new Error("Unknown instance");
  }

  return INSTANCE_PORTS[instance];
}

export function instancePort(
  instance: InstanceName
): number {
  return port(instance);
}

export function upstreamUrl(
  instance: InstanceName
): string {
  return `${bridgeBase(instance)}/mcp`;
}

export function bridgeHealthUrl(
  instance: InstanceName
): string {
  return `${bridgeBase(instance)}/healthz`;
}

export function bridgePairUrl(
  instance: InstanceName
): string {
  return `${bridgeBase(instance)}/pair`;
}

// The connector file of an instance: the SHA-256 of its connector
// key, the account subject and the time the key was issued. Written
// by whatthebridge-instancectl next to the credential file. Never the key.
export function connectorFileName(
  instance: InstanceName
): string {
  port(instance);

  return `${instance}.connector`;
}

// The named links of an instance (see links.ts). Written by
// ./setup.sh link; an instance without the file has none.
export function linksFileName(
  instance: InstanceName
): string {
  port(instance);

  return `${instance}.links`;
}

export function credentialFileName(
  instance: InstanceName
): string {
  // Checks the allowlist before a name is used in a path.
  port(instance);

  return `${instance}.env`;
}
