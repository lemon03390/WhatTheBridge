import { requestLogFields } from "./request-context.js";
import {
  createRemoteJWKSet,
  jwtVerify,
  type JWTVerifyGetKey,
} from "jose";

import { config } from "./config.js";
import { permissionFromScopes } from "./permissions.js";

// The keys are fetched at the first token, not at the start: with
// OAuth switched off no request reaches this.
const jwks = createRemoteJWKSet(
  new URL(
    `${config.issuerInternalUrl}/protocol/openid-connect/certs`
  ),
  {
    timeoutDuration: 5000,
    cooldownDuration: 30000,
    cacheMaxAge: 600000,
  }
);

export interface AuthenticatedUser {
  subject: string;
  clientId: string;
  scopes: string[];
  expiresAt: number;
  issuedAt: number;
}

export class AuthenticationError extends Error {
  constructor() {
    super("Invalid or missing access token");
    this.name = "AuthenticationError";
  }
}

export class AuthorizationError extends Error {
  constructor() {
    super("Insufficient permissions");
    this.name = "AuthorizationError";
  }
}

export function createAuthenticator(
  keyResolver: JWTVerifyGetKey
) {
  return async function authenticate(
    authorization: string | undefined
  ): Promise<AuthenticatedUser> {
  const match = authorization?.match(
    /^Bearer ([^\s,]+)$/i
  );

  const token = match?.[1];

  if (!token || token.length > 16384) {
    throw new AuthenticationError();
  }

  let payload;

  try {
    const result = await jwtVerify(token, keyResolver, {
      issuer: config.issuer,
      audience: config.resource,
      algorithms: ["RS256"],
      requiredClaims: [
        "sub", "exp", "iat", "azp", "typ"
      ],
      clockTolerance: 5,
      maxTokenAge: 300,
    });

    payload = result.payload;
  } catch (error) {
    const diagnostic = error as {
      name?: string;
      code?: string;
      claim?: string;
    };

    console.warn(JSON.stringify({
      event: "jwt_verification_failed",
        ...requestLogFields(),
      errorName: diagnostic?.name ?? "Unknown",
      errorCode: diagnostic?.code ?? null,
      claim: diagnostic?.claim ?? null
    }));

    throw new AuthenticationError();
  }

  if (
    payload.typ !== "Bearer" ||
    payload.azp !== config.clientId ||
    typeof payload.sub !== "string" ||
    payload.sub.length === 0 ||
    typeof payload.exp !== "number" ||
    typeof payload.iat !== "number" ||
    !Number.isSafeInteger(payload.exp) ||
    !Number.isSafeInteger(payload.iat) ||
    payload.exp <= payload.iat ||
    payload.exp - payload.iat > 300
  ) {
    throw new AuthenticationError();
  }

  const scopes =
    typeof payload.scope === "string"
      ? payload.scope.split(/\s+/)
      : [];

  if (!permissionFromScopes(scopes)) {
    throw new AuthorizationError();
  }

  return {
    subject: payload.sub,
    clientId: config.clientId,
    scopes,
    expiresAt: payload.exp,
    issuedAt: payload.iat,
  };
};
}

export const authenticate = createAuthenticator(jwks);
