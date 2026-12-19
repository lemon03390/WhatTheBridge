import { BlockList, isIP, isIPv6 } from "node:net";

// The settings of one Gateway process. Each value has the default of
// the first deployment, and each can be set with an environment
// variable (see ENVIRONMENT below). A value that does not pass its
// check stops the start: the Gateway never runs with a setting it
// could not read.
//
// This file reads nothing by itself. config.ts reads the environment
// of the process once; index.ts checks it before anything else.

export interface GatewayConfig {
  // Where the Gateway listens.
  host: string;
  port: number;

  // The public address of the OAuth-protected MCP endpoint. A browser
  // request with another Origin is refused, except on key addresses.
  publicOrigin: string;

  resource: string;

  // False: no OAuth sign-in exists. /mcp and the metadata addresses
  // answer as unknown paths; only connector keys open an account.
  oauthEnabled: boolean;

  // The issuer as the tokens name it (its public address).
  issuer: string;

  // The same issuer as the Gateway reaches it for keys and discovery.
  issuerInternalUrl: string;

  clientId: string;

  // The public name of the connector links and the QR pages.
  connectorOrigin: string;

  scope: string;

  metadataUrl: string;

  // The host of the WhatsApp bridges: this machine or its private
  // network (the bridge token travels there without TLS). The port of
  // each instance comes from the table in instances.ts and cannot be
  // set.
  bridgeHost: string;

  // A directory the Gateway may write small state files to, or null:
  // then such state lives in memory and ends with the process.
  stateDirectory: string | null;

  // True: a helper on the host reads the Gateway's log and starts a
  // bridge anew when a QR code is asked for and the bridge offers
  // none. False: nothing does that, as in
  // the single installation of quickstart/. The tool and the QR page
  // then tell the person to start the bridge anew themselves.
  pairingHelper: boolean;
}

export const ENVIRONMENT = Object.freeze({
  host: "WHATTHEBRIDGE_LISTEN_HOST",
  port: "WHATTHEBRIDGE_LISTEN_PORT",
  publicOrigin: "WHATTHEBRIDGE_PUBLIC_ORIGIN",
  connectorOrigin: "WHATTHEBRIDGE_CONNECTOR_ORIGIN",
  oauth: "WHATTHEBRIDGE_OAUTH",
  issuer: "WHATTHEBRIDGE_OAUTH_ISSUER",
  issuerInternalUrl: "WHATTHEBRIDGE_OAUTH_INTERNAL_URL",
  clientId: "WHATTHEBRIDGE_OAUTH_CLIENT_ID",
  bridgeHost: "WHATTHEBRIDGE_BRIDGE_HOST",
  stateDirectory: "WHATTHEBRIDGE_STATE_DIR",
  pairingHelper: "WHATTHEBRIDGE_PAIRING_HELPER"
} as const);

const DEFAULTS = Object.freeze({
  host: "127.0.0.1",
  port: 18080,
  publicOrigin: "https://mcp.gateway.example",
  connectorOrigin: "https://join.gateway.example",
  issuer: "https://auth.gateway.example/realms/whatthebridge",
  issuerInternalUrl: "http://127.0.0.1:18082/realms/whatthebridge",
  clientId: "whatthebridge-mcp",
  bridgeHost: "127.0.0.1"
});

// Names the variable and the rule. Never the value: a mistyped
// variable can hold anything.
export class ConfigError extends Error {
  constructor(variable: string, rule: string) {
    super(`${variable}: ${rule}`);
    this.name = "ConfigError";
  }
}

type Environment = Readonly<Record<string, string | undefined>>;

// An unset variable and an empty one are the same: a compose file
// passes an empty value for a variable its user did not set.
function read(env: Environment, variable: string): string | null {
  const value = env[variable];

  return value === undefined || value === "" ? null : value;
}

function parseHost(variable: string, value: string): string {
  // An IPv6 zone ("%eth0") cannot stand in an address.
  if (isIP(value) === 0 || value.includes("%")) {
    throw new ConfigError(
      variable,
      "must be an IP address with no zone, for example 127.0.0.1 " +
      "or 0.0.0.0"
    );
  }

  return value;
}

function parsePort(variable: string, value: string): number {
  const port = /^[0-9]{1,5}$/.test(value) ? Number(value) : 0;

  if (port < 1 || port > 65535) {
    throw new ConfigError(
      variable,
      "must be a port number from 1 to 65535"
    );
  }

  return port;
}

// An origin exactly as a browser sends it: scheme, host and optional
// port; lower case; no path and no final slash. The Gateway compares
// it with the Origin header character by character.
function parseOrigin(variable: string, value: string): string {
  let url: URL;

  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(variable, "must be an address");
  }

  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.origin !== value
  ) {
    throw new ConfigError(
      variable,
      "must be https://name or http://name with an optional port, " +
      "in lower case, with no path and no final slash"
    );
  }

  return value;
}

// The address of an OAuth issuer: as an origin, with an optional path
// and no final slash, query or fragment.
function parseIssuer(variable: string, value: string): string {
  let url: URL;

  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(variable, "must be an address");
  }

  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    value.endsWith("/") ||
    url.href.replace(/\/$/, "") !== value
  ) {
    throw new ConfigError(
      variable,
      "must be an http or https address with no final slash, " +
      "no query and no user name"
    );
  }

  return value;
}

function parseClientId(variable: string, value: string): string {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(value)) {
    throw new ConfigError(
      variable,
      "must be 1 to 128 letters, digits, dots, hyphens or underscores"
    );
  }

  return value;
}

// A name with no dot: a container or service name on the same Docker
// network, or localhost. The resolver of the container looks it up.
const LOCAL_NAME = /^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/;

// The names container runtimes give to the host machine.
const HOST_MACHINE_NAMES = new Set([
  "host.docker.internal",
  "gateway.docker.internal",
  "host.containers.internal"
]);

// Loopback, the private ranges, and the range of overlay networks
// such as Tailscale (100.64.0.0/10). Not the link-local ranges: they
// hold the metadata service of cloud hosts.
const PRIVATE_ADDRESSES = new BlockList();

PRIVATE_ADDRESSES.addSubnet("127.0.0.0", 8, "ipv4");
PRIVATE_ADDRESSES.addSubnet("10.0.0.0", 8, "ipv4");
PRIVATE_ADDRESSES.addSubnet("172.16.0.0", 12, "ipv4");
PRIVATE_ADDRESSES.addSubnet("192.168.0.0", 16, "ipv4");
PRIVATE_ADDRESSES.addSubnet("100.64.0.0", 10, "ipv4");
PRIVATE_ADDRESSES.addAddress("::1", "ipv6");
PRIVATE_ADDRESSES.addSubnet("fc00::", 7, "ipv6");

// A host only: no scheme, port or path, so this setting cannot point
// an instance at another port. And a near host only: the Gateway
// sends the bridge token there over plain HTTP, so the bridge must be
// on this machine or on its private network.
function parseBridgeHost(variable: string, value: string): string {
  const family = isIP(value);

  const near = family === 0
    ? LOCAL_NAME.test(value) || HOST_MACHINE_NAMES.has(value)
    : PRIVATE_ADDRESSES.check(value, family === 4 ? "ipv4" : "ipv6");

  // The address must mean in a URL what it says here. This refuses
  // the forms a URL reads differently (an IPv6 zone, an IPv4 address
  // inside an IPv6 one).
  let same = false;

  if (near) {
    try {
      same =
        new URL(`http://${hostForUrl(value)}:1/`).hostname ===
        hostForUrl(value);
    } catch {
      same = false;
    }
  }

  if (!same) {
    throw new ConfigError(
      variable,
      "must be a loopback or private IP address (no brackets), a " +
      "host name in lower case with no dot, or host.docker.internal; " +
      "no scheme, port or path"
    );
  }

  return value;
}

function parseDirectory(variable: string, value: string): string {
  if (
    !value.startsWith("/") ||
    value.includes("\0") ||
    value !== value.trim() ||
    value.split("/").includes("..")
  ) {
    throw new ConfigError(
      variable,
      "must be an absolute path with no '..' part and no space at " +
      "its start or end"
    );
  }

  return value;
}

function parseSwitch(variable: string, value: string): boolean {
  if (value === "on") return true;
  if (value === "off") return false;

  throw new ConfigError(variable, "must be on or off");
}

export function loadConfig(env: Environment): Readonly<GatewayConfig> {
  const given = <T>(
    variable: string,
    parse: (variable: string, value: string) => T
  ): T | null => {
    const value = read(env, variable);

    return value === null ? null : parse(variable, value);
  };

  const publicOrigin = given(ENVIRONMENT.publicOrigin, parseOrigin);
  const ownConnector = given(ENVIRONMENT.connectorOrigin, parseOrigin);
  const oauthEnabled = given(ENVIRONMENT.oauth, parseSwitch) ?? true;
  const issuer = given(ENVIRONMENT.issuer, parseIssuer);

  const issuerInternalUrl =
    given(ENVIRONMENT.issuerInternalUrl, parseIssuer);

  // The settings are also checked together. The defaults are the
  // names of the first deployment: an installation with its own
  // public name must not be left half on those.
  if (ownConnector !== null && publicOrigin === null) {
    throw new ConfigError(
      ENVIRONMENT.connectorOrigin,
      `needs ${ENVIRONMENT.publicOrigin} as well`
    );
  }

  if ((issuer === null) !== (issuerInternalUrl === null)) {
    throw new ConfigError(
      issuer === null
        ? ENVIRONMENT.issuer
        : ENVIRONMENT.issuerInternalUrl,
      `must be set when ${issuer === null
        ? ENVIRONMENT.issuerInternalUrl
        : ENVIRONMENT.issuer} is set: they are two addresses of ` +
      "one issuer"
    );
  }

  if (publicOrigin !== null && oauthEnabled && issuer === null) {
    throw new ConfigError(
      ENVIRONMENT.oauth,
      `with ${ENVIRONMENT.publicOrigin} set, set this to off, or set ` +
      `${ENVIRONMENT.issuer} and ${ENVIRONMENT.issuerInternalUrl}`
    );
  }

  // One public name is enough for a single installation: when only
  // the public origin is set, the connector links use it too. With
  // neither set, both keep the defaults of the first deployment.
  const connectorOrigin =
    ownConnector ?? publicOrigin ?? DEFAULTS.connectorOrigin;

  const origin = publicOrigin ?? DEFAULTS.publicOrigin;

  return Object.freeze({
    host: given(ENVIRONMENT.host, parseHost) ?? DEFAULTS.host,
    port: given(ENVIRONMENT.port, parsePort) ?? DEFAULTS.port,

    publicOrigin: origin,

    resource: `${origin}/mcp`,

    oauthEnabled,

    issuer: issuer ?? DEFAULTS.issuer,

    issuerInternalUrl: issuerInternalUrl ?? DEFAULTS.issuerInternalUrl,

    clientId:
      given(ENVIRONMENT.clientId, parseClientId) ?? DEFAULTS.clientId,

    connectorOrigin,

    scope: "whatsapp:full",

    metadataUrl:
      `${origin}/.well-known/oauth-protected-resource/mcp`,

    bridgeHost:
      given(ENVIRONMENT.bridgeHost, parseBridgeHost) ??
      DEFAULTS.bridgeHost,

    stateDirectory: given(ENVIRONMENT.stateDirectory, parseDirectory),

    pairingHelper:
      given(ENVIRONMENT.pairingHelper, parseSwitch) ?? true
  });
}

// The names of this process's own variables: the settings above and
// the path of the account registry (read in index.ts).
const KNOWN_VARIABLES = new Set<string>([
  ...Object.values(ENVIRONMENT),
  "WHATTHEBRIDGE_REGISTRY_PATH"
]);

// Docker links and Kubernetes put variables about other services
// into every container. For a service named "whatthebridge…" their names
// start as ours do. They are told by their form (and, for a bare
// "…_PORT", by a value that is an address), and are not ours to judge.
function isInjected(name: string, value: string | undefined): boolean {
  return (
    /_SERVICE_HOST$/.test(name) ||
    /_SERVICE_PORT(?:_[A-Z0-9_]+)?$/.test(name) ||
    /_PORT_[0-9]+_(?:TCP|UDP|SCTP)(?:_(?:PROTO|PORT|ADDR))?$/.test(name) ||
    (/_PORT$/.test(name) &&
      /^(?:tcp|udp|sctp):\/\//.test(value ?? "")) ||
    // Docker's older links: the name of the linked container (a path)
    // and a copy of its environment.
    (/_NAME$/.test(name) && (value ?? "").startsWith("/")) ||
    /_ENV_[A-Z0-9_]+$/.test(name)
  );
}

// How many letters must be put in, taken out or changed to make one
// name of the other.
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);

  for (let i = 1; i <= a.length; i++) {
    const next = [i];

    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(
        row[j]! + 1,
        next[j - 1]! + 1,
        row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }

    row = next;
  }

  return row[b.length]!;
}

// Variables that look like settings of the Gateway and are none. A
// mistyped name would otherwise leave its setting at the default
// without a word. The start refuses them (index.ts).
export function unknownVariables(env: Environment): string[] {
  return Object.keys(env)
    .filter(name => {
      if (KNOWN_VARIABLES.has(name)) return false;

      // In any case of letters: "whatthebridge_state_dir" is a setting
      // that was meant and is not read.
      const upper = name.toUpperCase();

      if (upper.startsWith("WHATTHEBRIDGE_")) {
        return !isInjected(upper, env[name]);
      }

      // The start of the name mistyped: one or two letters from a
      // setting.
      return [...KNOWN_VARIABLES].some(
        known => distance(upper, known) <= 2
      );
    })
    .sort();
}

// The bridge host in the form an address needs: an IPv6 address
// stands in brackets.
export function hostForUrl(host: string): string {
  return isIPv6(host) ? `[${host}]` : host;
}
