import { readFileSync } from "node:fs";

import {
  credentialFileName,
  isInstanceName
} from "./instances.js";

// Inside the container. The host directory that is mounted here holds
// one read-only token file for each instance.
export const TOKEN_DIRECTORY =
  "/opt/whatthebridge/secrets";

export function parseInternalToken(
  content: string
): string {
  const matches = content
    .split(/\r?\n/)
    .filter(
      line => line.startsWith(
        "WHATSAPP_MCP_TOKEN="
      )
    );

  if (matches.length !== 1) {
    throw new Error(
      "Invalid internal credential configuration"
    );
  }

  const token = matches[0]!.slice(
    "WHATSAPP_MCP_TOKEN=".length
  );

  if (!/^[a-f0-9]{64}$/.test(token)) {
    throw new Error(
      "Invalid internal credential format"
    );
  }

  return token;
}

export function getInternalToken(
  instance: string
): string {
  if (!isInstanceName(instance)) {
    throw new Error("Unknown instance");
  }

  const content = readFileSync(
    `${TOKEN_DIRECTORY}/${credentialFileName(instance)}`,
    "utf8"
  );

  return parseInternalToken(content);
}
