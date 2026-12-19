import type { PermissionLevel } from "./permissions.js";
import type { InstanceName } from "./instances.js";
import { AsyncLocalStorage } from "node:async_hooks";

// One context for each HTTP request. It holds only values that are
// safe to log: the request ID, the permission level and the instance
// name. It never holds a token, an account subject or WhatsApp data.
interface RequestContext {
  readonly requestId: string;
  permission: PermissionLevel | null;
  instance: InstanceName | null;
}

const storage =
  new AsyncLocalStorage<RequestContext>();

export function withRequestContext<T>(
  requestId: string,
  callback: () => T
): T {
  return storage.run(
    { requestId, permission: null, instance: null },
    callback
  );
}

export function getRequestId(): string | null {
  return storage.getStore()?.requestId ?? null;
}

export function requestLogFields() {
  const context = storage.getStore();
  const instance = context?.instance ?? null;

  return {
    requestId: context?.requestId ?? null,
    // Present only after the account is resolved, so events before
    // authentication keep their 0.3.3 shape.
    ...(instance ? { instance } : {})
  };
}


export function setRequestPermission(
  permission: PermissionLevel
): void {
  const context = storage.getStore();

  if (context) {
    context.permission = permission;
  }
}

export function getRequestPermission():
  PermissionLevel | null {
  return storage.getStore()?.permission ?? null;
}

export function setRequestInstance(
  instance: InstanceName
): void {
  const context = storage.getStore();

  if (context) {
    context.instance = instance;
  }
}

export function getRequestInstance():
  InstanceName | null {
  return storage.getStore()?.instance ?? null;
}
