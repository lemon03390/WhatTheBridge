import { config } from "./config.js";

export function protectedResourceMetadata() {
  return {
    resource: config.resource,
    authorization_servers: [config.issuer],
    bearer_methods_supported: ["header"],
    scopes_supported: [
      "whatsapp:read",
      "whatsapp:extended",
      "whatsapp:full",
    ],
    resource_name: "WhatTheBridge WhatsApp MCP",
  };
}

export function authenticationChallenge(): string {
  return (
    `Bearer resource_metadata="${config.metadataUrl}", ` +
    `scope="${config.scope}"`
  );
}
