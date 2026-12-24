import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

import type { MiddlewareHandler } from "hono";

import {
  withRequestContext,
  getRequestInstance,
  getRequestLink,
  getRequestPermission
} from "./request-context.js";

const KNOWN_PATHS = new Set([
  "/mcp",
  "/c/mcp",
  "/healthz",
  "/livez",
  "/readyz",
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp"
]);

const KNOWN_METHODS = new Set([
  "GET", "POST", "DELETE", "PUT",
  "PATCH", "OPTIONS", "HEAD"
]);

const KNOWN_PROTOCOLS = new Set([
  "2025-03-26",
  "2025-06-18",
  "2025-11-25",
  "2026-07-28"
]);

export const httpLogging: MiddlewareHandler =
  async (c, next) => {

    const requestId = randomUUID();
    const started = performance.now();

    // A connector key or a pairing token is in the path. Only the
    // shape of the path is logged.
    const path = KNOWN_PATHS.has(c.req.path)
      ? c.req.path
      : /^\/c\/[^/]+\/mcp$/.test(c.req.path)
        ? "/c/{key}/mcp"
        : /^\/c\/[^/]+\/setup$/.test(c.req.path)
          ? "/c/{key}/setup"
        : /^\/qr\/[^/]+$/.test(c.req.path)
          ? "/qr/{token}"
          : "other";

    const method = KNOWN_METHODS.has(c.req.method)
      ? c.req.method
      : "other";

    const rawProtocol =
      c.req.header("MCP-Protocol-Version");

    const protocolVersion = rawProtocol
      ? KNOWN_PROTOCOLS.has(rawProtocol)
        ? rawProtocol
        : "other"
      : null;


    let failed = false;
    let permission: ReturnType<typeof getRequestPermission> = null;
    let instance: ReturnType<typeof getRequestInstance> = null;
    let link: ReturnType<typeof getRequestLink> = null;

    try {
      await withRequestContext(requestId, async () => {
        try {
          await next();
        } finally {
          permission = getRequestPermission();
          instance = getRequestInstance();
          link = getRequestLink();
        }
      });
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      c.header("X-Request-ID", requestId);

      const status = failed ? 500 : c.res.status;

      const event = {
        timestamp: new Date().toISOString(),
        event: "http_request",
        requestId,
        method,
        path,
        status,
        protocolVersion,
        permission,
        // The instance name, never the account subject.
        instance,
        ...(link ? { link } : {}),
        durationMs: Math.round(
          performance.now() - started
        )
      };

      // Suppress routine successful health probes.
      if (
        !["/healthz", "/livez", "/readyz"].includes(path) ||
        status >= 400
      ) {
        const line = JSON.stringify(event);

        if (status >= 500) {
          console.error(line);
        } else if (status >= 400) {
          console.warn(line);
        } else {
          console.log(line);
        }
      }
    }
  };
