import { test } from "node:test";
import assert from "node:assert/strict";

import {
  generateKeyPair,
  exportJWK,
  createLocalJWKSet,
  SignJWT,
  type JWTPayload
} from "jose";

import {
  createAuthenticator,
  AuthenticationError,
  AuthorizationError
} from "../src/auth.js";

import { config } from "../src/config.js";

const SUBJECT = "11111111-1111-4111-8111-111111111111";

const trusted = await generateKeyPair("RS256");
const untrusted = await generateKeyPair("RS256");
const ec = await generateKeyPair("ES256");

const publicJwk = await exportJWK(trusted.publicKey);

const authenticate = createAuthenticator(
  createLocalJWKSet({
    keys: [
      {
        ...publicJwk,
        kid: "trusted-test-key",
        alg: "RS256",
        use: "sig"
      }
    ]
  })
);

function validClaims(): JWTPayload {
  const now = Math.floor(Date.now() / 1000);

  return {
    iss: config.issuer,
    aud: config.resource,
    sub: SUBJECT,
    azp: config.clientId,
    typ: "Bearer",
    scope: "openid whatsapp:full",
    iat: now,
    exp: now + 300
  };
}

async function sign(
  overrides: Partial<JWTPayload> = {},
  omitted: string[] = []
): Promise<string> {
  const claims = {
    ...validClaims(),
    ...overrides
  };

  for (const claim of omitted) {
    delete claims[claim];
  }

  return new SignJWT(claims)
    .setProtectedHeader({
      alg: "RS256",
      kid: "trusted-test-key",
      typ: "JWT"
    })
    .sign(trusted.privateKey);
}

async function rejectClaims(
  overrides: Partial<JWTPayload> = {},
  omitted: string[] = []
) {
  const token = await sign(overrides, omitted);

  await assert.rejects(
    authenticate(`Bearer ${token}`),
    AuthenticationError
  );
}

test("JWT accepts valid RS256 access token", async () => {
  const token = await sign();
  const user = await authenticate(`Bearer ${token}`);

  assert.equal(user.subject, SUBJECT);
  assert.equal(user.clientId, config.clientId);
  assert.ok(user.scopes.includes("whatsapp:full"));
});

test("JWT accepts core read scope", async () => {
  const token = await sign({ scope: "whatsapp:read" });
  const user = await authenticate(`Bearer ${token}`);

  assert.deepEqual(user.scopes, ["whatsapp:read"]);
});

test("JWT accepts extended scope", async () => {
  const token = await sign({ scope: "whatsapp:extended" });
  const user = await authenticate(`Bearer ${token}`);

  assert.deepEqual(user.scopes, ["whatsapp:extended"]);
});

test("JWT accepts audience array containing resource", async () => {
  const token = await sign({
    aud: ["another-resource", config.resource]
  });

  const user = await authenticate(`Bearer ${token}`);
  assert.equal(user.subject, SUBJECT);
});

test("JWT rejects expired token", async () => {
  const now = Math.floor(Date.now() / 1000);
  await rejectClaims({ iat: now - 300, exp: now - 30 });
});

test("JWT rejects incorrect issuer", async () => {
  await rejectClaims({ iss: "https://invalid.example" });
});

test("JWT rejects incorrect audience", async () => {
  await rejectClaims({ aud: "incorrect-resource" });
});

test("JWT rejects incorrect authorized party", async () => {
  await rejectClaims({ azp: "incorrect-client" });
});

test("JWT rejects non-Bearer payload type", async () => {
  await rejectClaims({ typ: "ID" });
});

test("JWT rejects empty subject", async () => {
  await rejectClaims({ sub: "" });
});

test("JWT rejects future issued-at timestamp", async () => {
  const now = Math.floor(Date.now() / 1000);
  await rejectClaims({ iat: now + 60, exp: now + 300 });
});

test("JWT rejects excessive lifetime", async () => {
  const now = Math.floor(Date.now() / 1000);
  await rejectClaims({ iat: now, exp: now + 301 });
});

test("JWT rejects expiration before issuance", async () => {
  const now = Math.floor(Date.now() / 1000);
  await rejectClaims({ iat: now, exp: now - 1 });
});

test("JWT rejects fractional issued-at timestamp", async () => {
  const now = Math.floor(Date.now() / 1000);
  await rejectClaims({ iat: now + 0.5, exp: now + 300 });
});

test("JWT rejects fractional expiration timestamp", async () => {
  const now = Math.floor(Date.now() / 1000);
  await rejectClaims({ iat: now, exp: now + 299.5 });
});

test("JWT rejects excessively old token", async () => {
  const now = Math.floor(Date.now() / 1000);
  await rejectClaims({ iat: now - 600, exp: now + 60 });
});

test("JWT rejects missing required claims", async () => {
  for (const claim of [
    "iss", "aud", "sub", "exp", "iat", "azp", "typ"
  ]) {
    await rejectClaims({}, [claim]);
  }
});

test("JWT rejects missing WhatsApp scope", async () => {
  const token = await sign({ scope: "openid profile" });

  await assert.rejects(
    authenticate(`Bearer ${token}`),
    AuthorizationError
  );
});

test("JWT rejects absent scope claim", async () => {
  const token = await sign({}, ["scope"]);

  await assert.rejects(
    authenticate(`Bearer ${token}`),
    AuthorizationError
  );
});

test("JWT rejects non-string scope", async () => {
  const token = await sign({
    scope: ["whatsapp:full"]
  });

  await assert.rejects(
    authenticate(`Bearer ${token}`),
    AuthorizationError
  );
});

test("JWT rejects forged RSA signature", async () => {
  const token = await new SignJWT(validClaims())
    .setProtectedHeader({
      alg: "RS256",
      kid: "trusted-test-key"
    })
    .sign(untrusted.privateKey);

  await assert.rejects(
    authenticate(`Bearer ${token}`),
    AuthenticationError
  );
});

test("JWT rejects unsupported ES256 algorithm", async () => {
  const token = await new SignJWT(validClaims())
    .setProtectedHeader({
      alg: "ES256",
      kid: "trusted-test-key"
    })
    .sign(ec.privateKey);

  await assert.rejects(
    authenticate(`Bearer ${token}`),
    AuthenticationError
  );
});

test("JWT rejects unknown key identifier", async () => {
  const token = await new SignJWT(validClaims())
    .setProtectedHeader({
      alg: "RS256",
      kid: "unknown-key"
    })
    .sign(trusted.privateKey);

  await assert.rejects(
    authenticate(`Bearer ${token}`),
    AuthenticationError
  );
});

test("JWT rejects unsigned token", async () => {
  const header = Buffer.from(
    JSON.stringify({ alg: "none" })
  ).toString("base64url");

  const payload = Buffer.from(
    JSON.stringify(validClaims())
  ).toString("base64url");

  await assert.rejects(
    authenticate(`Bearer ${header}.${payload}.`),
    AuthenticationError
  );
});

test("JWT rejects malformed authorization headers", async () => {
  for (const header of [
    undefined,
    "",
    "Basic abc",
    "Bearer",
    "Bearer ",
    "Bearer token-a token-b",
    "Bearer token-a,token-b"
  ]) {
    await assert.rejects(
      authenticate(header),
      AuthenticationError
    );
  }
});

test("JWT rejects oversized token", async () => {
  await assert.rejects(
    authenticate(`Bearer ${"a".repeat(16385)}`),
    AuthenticationError
  );
});

test("JWT rejects malformed compact serialization", async () => {
  await assert.rejects(
    authenticate("Bearer malformed.jwt"),
    AuthenticationError
  );
});

test("JWT accepts case-insensitive Bearer scheme", async () => {
  const token = await sign();
  const user = await authenticate(`bearer ${token}`);

  assert.equal(user.subject, SUBJECT);
});
