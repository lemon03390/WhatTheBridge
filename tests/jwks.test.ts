import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

import {
  generateKeyPair,
  exportJWK,
  createRemoteJWKSet,
  SignJWT,
  type JWK
} from "jose";

import {
  createAuthenticator,
  AuthenticationError
} from "../src/auth.js";

import { config } from "../src/config.js";

const keyA = await generateKeyPair("RS256");
const keyB = await generateKeyPair("RS256");

const jwkA: JWK = {
  ...await exportJWK(keyA.publicKey),
  kid: "key-a",
  alg: "RS256",
  use: "sig"
};

const jwkB: JWK = {
  ...await exportJWK(keyB.publicKey),
  kid: "key-b",
  alg: "RS256",
  use: "sig"
};

async function token(
  kid = "key-a",
  signingKey = keyA.privateKey
) {
  const now = Math.floor(Date.now() / 1000);

  return new SignJWT({
    iss: config.issuer,
    aud: config.resource,
    sub: "11111111-1111-4111-8111-111111111111",
    azp: config.clientId,
    typ: "Bearer",
    scope: "whatsapp:full",
    iat: now,
    exp: now + 300
  })
    .setProtectedHeader({ alg: "RS256", kid })
    .sign(signingKey);
}

async function fixture(options: {
  timeoutDuration?: number;
  cooldownDuration?: number;
  cacheMaxAge?: number;
} = {}) {
  const state = {
    keys: [jwkA] as JWK[],
    requests: 0,
    status: 200,
    body: undefined as string | undefined,
    latency: 0
  };

  const server = createServer(async (_req, res) => {
    state.requests++;

    if (state.latency > 0) {
      await delay(state.latency);
    }

    res.writeHead(state.status, {
      "Content-Type": "application/json"
    });

    res.end(
      state.body ??
      JSON.stringify({ keys: state.keys })
    );
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();

  assert.ok(address && typeof address !== "string");

  const resolver = createRemoteJWKSet(
    new URL(`http://127.0.0.1:${address.port}/jwks`),
    {
      timeoutDuration: 1000,
      cooldownDuration: 30000,
      cacheMaxAge: 600000,
      ...options
    }
  );

  const authenticate = createAuthenticator(resolver);

  return {
    state,
    resolver,

    async verify(jwt: string) {
      return authenticate(`Bearer ${jwt}`);
    },

    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close(error => {
          if (error) reject(error);
          else resolve();
        });

        server.closeAllConnections();
      });
    }
  };
}

test("Remote JWKS fetches trusted public key", async () => {
  const f = await fixture();

  try {
    await f.verify(await token());
    assert.equal(f.state.requests, 1);
  } finally {
    await f.close();
  }
});

test("Remote JWKS reuses cached public key", async () => {
  const f = await fixture();

  try {
    const jwt = await token();

    for (let i = 0; i < 5; i++) {
      await f.verify(jwt);
    }

    assert.equal(f.state.requests, 1);
  } finally {
    await f.close();
  }
});

test("Remote JWKS coalesces concurrent initial fetches", async () => {
  const f = await fixture();

  try {
    f.state.latency = 50;

    const jwt = await token();

    const results = await Promise.all(
      Array.from({ length: 10 }, () => f.verify(jwt))
    );

    assert.equal(results.length, 10);
    assert.equal(f.state.requests, 1);
  } finally {
    await f.close();
  }
});

test("Remote JWKS rejects unknown key during cooldown", async () => {
  const f = await fixture();

  try {
    await f.verify(await token());

    const unknown = await token(
      "unknown-key",
      keyB.privateKey
    );

    for (let i = 0; i < 5; i++) {
      await assert.rejects(
        f.verify(unknown),
        AuthenticationError
      );
    }

    assert.equal(f.state.requests, 1);
  } finally {
    await f.close();
  }
});

test("Remote JWKS accepts rotated signing key after cooldown", async () => {
  const f = await fixture({
    cooldownDuration: 0
  });

  try {
    await f.verify(await token());

    f.state.keys = [jwkA, jwkB];

    await f.verify(
      await token("key-b", keyB.privateKey)
    );

    assert.equal(f.state.requests, 2);
  } finally {
    await f.close();
  }
});

test("Remote JWKS rejects removed key after reload", async () => {
  const f = await fixture({
    cooldownDuration: 0
  });

  try {
    const old = await token();

    await f.verify(old);

    f.state.keys = [jwkB];

    await f.verify(
      await token("key-b", keyB.privateKey)
    );

    await assert.rejects(
      f.verify(old),
      AuthenticationError
    );
  } finally {
    await f.close();
  }
});

test("Remote JWKS fails closed on initial HTTP failure", async () => {
  const f = await fixture();

  try {
    f.state.status = 503;

    await assert.rejects(
      f.verify(await token()),
      AuthenticationError
    );

    assert.equal(f.state.requests, 1);
  } finally {
    await f.close();
  }
});

test("Remote JWKS fails closed on malformed response", async () => {
  const f = await fixture();

  try {
    f.state.body = "not-valid-json";

    await assert.rejects(
      f.verify(await token()),
      AuthenticationError
    );
  } finally {
    await f.close();
  }
});

test("Remote JWKS fails closed on timeout", async () => {
  const f = await fixture({
    timeoutDuration: 100
  });

  try {
    f.state.latency = 500;

    await assert.rejects(
      f.verify(await token()),
      AuthenticationError
    );
  } finally {
    await f.close();
  }
});

test("Remote JWKS keeps using fresh cache during outage", async () => {
  const f = await fixture();

  try {
    const jwt = await token();

    await f.verify(jwt);

    f.state.status = 503;

    await f.verify(jwt);

    assert.equal(f.state.requests, 1);
  } finally {
    await f.close();
  }
});

test("Remote JWKS fails closed when stale cache cannot refresh", async () => {
  const f = await fixture({
    cacheMaxAge: 100
  });

  try {
    const jwt = await token();

    await f.verify(jwt);

    f.state.status = 503;

    await delay(200);

    await assert.rejects(
      f.verify(jwt),
      AuthenticationError
    );

    assert.equal(f.state.requests, 2);
  } finally {
    await f.close();
  }
});

test("Remote JWKS recovers after endpoint becomes available", async () => {
  const f = await fixture();

  try {
    const jwt = await token();

    f.state.status = 503;

    await assert.rejects(
      f.verify(jwt),
      AuthenticationError
    );

    f.state.status = 200;

    await f.verify(jwt);

    assert.equal(f.state.requests, 2);
  } finally {
    await f.close();
  }
});

test("Remote JWKS rejects forged signature using known kid", async () => {
  const f = await fixture();

  try {
    await f.verify(await token());

    const forged = await token(
      "key-a",
      keyB.privateKey
    );

    await assert.rejects(
      f.verify(forged),
      AuthenticationError
    );

    assert.equal(f.state.requests, 1);
  } finally {
    await f.close();
  }
});
