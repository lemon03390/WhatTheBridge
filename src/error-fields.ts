// What kind of error it was, for the log: names, codes and numbers
// only. The message of an error can hold what a caller sent, or what
// the bridge answered.

import { UpstreamError } from "./upstream/client.js";

function word(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9_]{1,64}$/.test(value)
    ? value
    : null;
}

export function errorFields(error: unknown) {
  let cause: string | null = null;
  // The HTTP status of an answer of the bridge. Told apart from the
  // code: the SDK gives a 401 and a 500 the same code.
  let status: number | null = null;
  let at: unknown = error;

  for (let depth = 0; depth < 4; depth++) {
    if (at === null || typeof at !== "object") break;

    const found = at as {
      name?: unknown;
      code?: unknown;
      status?: unknown;
      cause?: unknown;
    };

    cause ??= word(found.code);

    // The number of a JSON-RPC error. (Other errors have numbers as
    // codes too, with another meaning.)
    if (found.name === "ProtocolError" && Number.isInteger(found.code)) {
      cause ??= `rpc_${found.code}`;
    }

    if (status === null && Number.isInteger(found.status)) {
      status = found.status as number;
    }

    at = found.cause;
  }

  return {
    error: error instanceof UpstreamError
      ? error.code
      : (error instanceof Error ? word(error.name) : null) ?? "unknown",
    ...(cause === null ? {} : { cause }),
    ...(status === null ? {} : { status })
  };
}
