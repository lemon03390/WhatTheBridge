import { readFileSync } from "node:fs";
import { z } from "zod";

import {
  INSTANCE_NAMES,
  upstreamUrl,
  type InstanceName
} from "./instances.js";

export type { InstanceName } from "./instances.js";

// The registry format is the 0.3.3 format. Do not add a field: Gateway
// 0.3.3 rejects unknown fields, so a new field would make every
// account unavailable after a rollback.
const AccountSchema = z.object({
  subject: z.string().uuid(),
  instance: z.enum(INSTANCE_NAMES),
  enabled: z.boolean(),
  revokedBefore: z.number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER)
    .optional(),
  permissionLevel: z.enum(["core", "extended", "full"])
    .default("full"),
}).strict();

const RegistrySchema = z.array(AccountSchema)
  .max(INSTANCE_NAMES.length);

type Account = z.infer<typeof AccountSchema>;

export interface RegistryHealthSnapshot {
  registered: number;
  enabledInstances: InstanceName[];
  disabledInstances: InstanceName[];
}

export interface AccountRoute {
  subject: string;
  instance: InstanceName;
  upstream: string;
  permissionLevel: Account["permissionLevel"];
}

export class AccountRegistry {
  private readonly accounts = new Map<string, Account>();

  constructor(input: unknown) {
    const accounts = RegistrySchema.parse(input);
    const instances = new Set<string>();

    for (const account of accounts) {
      if (this.accounts.has(account.subject)) {
        throw new Error("Duplicate account subject");
      }

      if (instances.has(account.instance)) {
        throw new Error("Duplicate WhatsApp instance");
      }

      this.accounts.set(account.subject, account);
      instances.add(account.instance);
    }
  }

  static fromFile(path: string): AccountRegistry {
    const content = readFileSync(path, "utf8");
    return new AccountRegistry(JSON.parse(content));
  }

  resolve(
    subject: string,
    issuedAt?: number
  ): AccountRoute | null {
    const account = this.accounts.get(subject);

    if (!account || !account.enabled) {
      return null;
    }

    if (
      account.revokedBefore !== undefined &&
      (
        issuedAt === undefined ||
        !Number.isSafeInteger(issuedAt) ||
        issuedAt <= account.revokedBefore
      )
    ) {
      return null;
    }

    // The upstream address comes only from the instance allowlist.
    return Object.freeze({
      subject: account.subject,
      instance: account.instance,
      permissionLevel: account.permissionLevel,
      upstream: upstreamUrl(account.instance),
    });
  }

  healthSnapshot(): RegistryHealthSnapshot {
    const accounts = [...this.accounts.values()];

    return {
      registered: accounts.length,
      enabledInstances: accounts
        .filter(account => account.enabled)
        .map(account => account.instance),
      disabledInstances: accounts
        .filter(account => !account.enabled)
        .map(account => account.instance)
    };
  }

  get size(): number {
    return this.accounts.size;
  }
}


export interface RegistryProvider {
  resolve(
    subject: string,
    issuedAt?: number
  ): AccountRoute | null;

  readonly size: number;

  healthSnapshot(): RegistryHealthSnapshot;
}

export class RegistryUnavailableError extends Error {
  constructor() {
    super("Account registry unavailable");
    this.name = "RegistryUnavailableError";
  }
}

export class FileAccountRegistry
  implements RegistryProvider {

  constructor(private readonly path: string) {}

  private load(): AccountRegistry {
    try {
      return AccountRegistry.fromFile(this.path);
    } catch {
      throw new RegistryUnavailableError();
    }
  }

  resolve(
    subject: string,
    issuedAt?: number
  ): AccountRoute | null {
    return this.load().resolve(subject, issuedAt);
  }

  healthSnapshot(): RegistryHealthSnapshot {
    return this.load().healthSnapshot();
  }

  get size(): number {
    return this.load().size;
  }
}
