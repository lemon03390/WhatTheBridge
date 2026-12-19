import { requestLogFields } from "../request-context.js";
import {
  Client,
  StreamableHTTPClientTransport
} from "@modelcontextprotocol/client";

import {
  filterTools,
  isToolAllowed,
  type PermissionLevel
} from "../permissions.js";
import { GATEWAY_VERSION } from "../version.js";

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

const CONNECT_TIMEOUT_MS = 10000;
const REQUEST_TIMEOUT_MS = 120000;
const CLEANUP_TIMEOUT_MS = 5000;

export interface UpstreamOptions {
  upstream: string;
  token: string;
  permission: PermissionLevel;
  fetcher?: typeof fetch;
}

export class UpstreamError extends Error {
  constructor(
    public readonly code: string
  ) {
    super(code);
    this.name = "UpstreamError";
  }
}

const MAX_CLEANUP_ATTEMPTS = 3;

const RETRYABLE_CLEANUP_STATUSES = new Set([
  408, 429, 500, 502, 503, 504
]);

export async function terminateWithRecovery(
  request: Request,
  fetcher: typeof fetch
): Promise<Response> {
  for (
    let attempt = 1;
    attempt <= MAX_CLEANUP_ATTEMPTS;
    attempt++
  ) {
    request.signal.throwIfAborted();

    let response: Response;

    try {
      response = await fetcher(request.clone(), {
        redirect: "error",
        signal: AbortSignal.any([
          request.signal,
          AbortSignal.timeout(CLEANUP_TIMEOUT_MS)
        ])
      });
    } catch (error) {
      console.warn(JSON.stringify({
        event: "upstream_cleanup_network_failure",
        ...requestLogFields(),
        attempt
      }));

      if (
        request.signal.aborted ||
        attempt === MAX_CLEANUP_ATTEMPTS
      ) {
        throw error;
      }

      await new Promise(resolve =>
        setTimeout(resolve, attempt * 100)
      );

      continue;
    }

    console.log(JSON.stringify({
      event: "upstream_cleanup_attempt",
        ...requestLogFields(),
      attempt,
      status: response.status
    }));

    if (response.ok) {
      return response;
    }

    if (response.status === 404) {
      await response.body?.cancel();

      // Known MCP endpoint: session presumed absent.
      return new Response(null, { status: 204 });
    }

    if (response.status === 405) {
      await response.body?.cancel();

      throw new UpstreamError(
        "session_termination_unsupported"
      );
    }

    const retryable =
      RETRYABLE_CLEANUP_STATUSES.has(response.status);

    if (
      !retryable ||
      attempt === MAX_CLEANUP_ATTEMPTS
    ) {
      return response;
    }

    await response.body?.cancel();

    await new Promise(resolve =>
      setTimeout(resolve, attempt * 100)
    );
  }

  throw new UpstreamError(
    "session_cleanup_exhausted"
  );
}

export function createBoundedFetch(
  upstream: string,
  fetcher: typeof fetch = fetch
): typeof fetch {
  const expected = new URL(upstream).href;
  let toolCallDispatched = false;

  return async (input, init) => {
    const request = new Request(input, init);

    if (request.url !== expected) {
      throw new UpstreamError(
        "unexpected_upstream_url"
      );
    }

    // Prevent a second tools/call POST within
    // the same upstream operation.
    if (request.method === "POST") {
      const body = await request.clone().json();

      if (body?.method === "tools/call") {
        if (toolCallDispatched) {
          throw new UpstreamError(
            "duplicate_tool_dispatch"
          );
        }

        toolCallDispatched = true;
      }
    }

    const response = request.method === "DELETE"
      ? await terminateWithRecovery(request, fetcher)
      : await fetcher(request, {
          redirect: "error",
          signal: AbortSignal.any([
            request.signal,
            AbortSignal.timeout(REQUEST_TIMEOUT_MS)
          ])
        });

    const length = Number(
      response.headers.get("Content-Length") ?? 0
    );

    if (length > MAX_RESPONSE_BYTES) {
      await response.body?.cancel();

      throw new UpstreamError(
        "response_too_large"
      );
    }

    if (!response.body) return response;

    let received = 0;

    const limiter = new TransformStream<
      Uint8Array,
      Uint8Array
    >({
      transform(chunk, controller) {
        received += chunk.byteLength;

        if (received > MAX_RESPONSE_BYTES) {
          throw new UpstreamError(
            "response_too_large"
          );
        }

        controller.enqueue(chunk);
      }
    });

    return new Response(
      response.body.pipeThrough(limiter),
      {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers
      }
    );
  };
}

export async function withUpstream<T>(
  options: UpstreamOptions,
  operation: (client: Client) => Promise<T>
): Promise<T> {
  const started = Date.now();

  const client = new Client(
    {
      name: "whatthebridge-gateway",
      version: GATEWAY_VERSION
    },
    {
      versionNegotiation: {
        mode: "legacy"
      }
    }
  );

  const transport =
    new StreamableHTTPClientTransport(
      new URL(options.upstream),
      {
        requestInit: {
          headers: {
            Authorization:
              `Bearer ${options.token}`
          },
          redirect: "error"
        },
        fetch: createBoundedFetch(
          options.upstream,
          options.fetcher
        ),
        onInsufficientScope: "throw"
      }
    );

  try {
    await client.connect(transport, {
      timeout: CONNECT_TIMEOUT_MS
    });

    return await operation(client);

  } finally {
    let terminationFailed = false;
    let closeFailed = false;

    try {
      await transport.terminateSession();
    } catch {
      terminationFailed = true;
    }

    try {
      await client.close();
    } catch {
      closeFailed = true;
    }

    console.log(JSON.stringify({
      event: "upstream_lifecycle",
        ...requestLogFields(),
      terminationFailed,
      closeFailed,
      durationMs: Date.now() - started
    }));
  }
}

export async function collectUpstreamTools(
  client: Pick<Client, "listTools">,
  permission: PermissionLevel
) {
  const tools = new Map<string, Awaited<
    ReturnType<Client["listTools"]>
  >["tools"][number]>();

  const seenCursors = new Set<string>();

  let cursor: string | undefined;

  for (let page = 0; page < 32; page++) {
    const result = await client.listTools(
      cursor ? { cursor } : undefined,
      { timeout: REQUEST_TIMEOUT_MS }
    );

    for (const tool of result.tools) {
      if (tools.has(tool.name)) {
        throw new UpstreamError(
          "duplicate_upstream_tool"
        );
      }

      tools.set(tool.name, tool);
    }

    if (!result.nextCursor) {
      return {
        tools: filterTools(
          [...tools.values()],
          permission
        )
      };
    }

    if (seenCursors.has(result.nextCursor)) {
      throw new UpstreamError(
        "pagination_cursor_loop"
      );
    }

    seenCursors.add(result.nextCursor);
    cursor = result.nextCursor;
  }

  throw new UpstreamError(
    "pagination_limit_exceeded"
  );
}

export async function listUpstreamTools(
  options: UpstreamOptions
) {
  return withUpstream(options, client =>
    collectUpstreamTools(
      client,
      options.permission
    )
  );
}

export async function callUpstreamTool(
  options: UpstreamOptions,
  name: string,
  args: Record<string, unknown> = {}
) {
  if (!isToolAllowed(name, options.permission)) {
    throw new UpstreamError(
      "tool_access_denied"
    );
  }

  return withUpstream(options, client =>
    client.callTool(
      {
        name,
        arguments: args
      },
      {
        timeout: REQUEST_TIMEOUT_MS
      }
    )
  );
}
