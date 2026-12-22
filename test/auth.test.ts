import { Jwt } from "hono/utils/jwt";
import type { HonoJsonWebKey } from "hono/utils/jwt/jws";
import type { JWTPayload } from "hono/utils/jwt/types";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mockRoutes } from "./fetch-mock";
import { api, clearStorage } from "./helpers";

const ISSUER = "https://test.cloudflareaccess.com";
const CERTS_URL = `${ISSUER}/cdn-cgi/access/certs`;

let privateJwk: HonoJsonWebKey;
let publicJwk: HonoJsonWebKey;

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  publicJwk = {
    ...((await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey),
    kid: "test-kid",
    alg: "RS256",
  };
  privateJwk = {
    ...((await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey),
    kid: "test-kid",
    alg: "RS256",
  };
});

beforeEach(async () => {
  mockRoutes({ [CERTS_URL]: () => Response.json({ keys: [publicJwk] }) });
  await clearStorage();
});

function accessJwt(overrides: Partial<JWTPayload> = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return Jwt.sign(
    { iss: ISSUER, aud: ["test-aud"], sub: "u", iat: now, exp: now + 300, ...overrides },
    privateJwk,
  );
}

async function expectUnauthorized(res: Response): Promise<void> {
  expect(res.status).toBe(401);
  expect(await res.json()).toEqual({ error: "unauthorized" });
}

describe("bearer token", () => {
  it("rejects requests without credentials", async () => {
    await expectUnauthorized(await api("/api/items"));
  });

  it("rejects a wrong token", async () => {
    await expectUnauthorized(await api("/api/items", { headers: { Authorization: "Bearer wrong" } }));
  });

  it("accepts the configured token", async () => {
    const res = await api("/api/items", { headers: { Authorization: "Bearer test-token" } });
    expect(res.status).toBe(200);
  });
});

describe("Cloudflare Access JWT", () => {
  it("accepts a valid JWT in the Cf-Access-Jwt-Assertion header", async () => {
    const res = await api("/api/items", { headers: { "Cf-Access-Jwt-Assertion": await accessJwt() } });
    expect(res.status).toBe(200);
  });

  it("accepts a valid JWT in the CF_Authorization cookie", async () => {
    const res = await api("/api/items", { headers: { Cookie: `CF_Authorization=${await accessJwt()}` } });
    expect(res.status).toBe(200);
  });

  it("rejects a JWT for another audience", async () => {
    const jwt = await accessJwt({ aud: ["other"] });
    await expectUnauthorized(await api("/api/items", { headers: { "Cf-Access-Jwt-Assertion": jwt } }));
  });

  it("rejects an expired JWT", async () => {
    const jwt = await accessJwt({ exp: Math.floor(Date.now() / 1000) - 10 });
    await expectUnauthorized(await api("/api/items", { headers: { "Cf-Access-Jwt-Assertion": jwt } }));
  });

  it("rejects a JWT from another issuer", async () => {
    const jwt = await accessJwt({ iss: "https://evil.cloudflareaccess.com" });
    await expectUnauthorized(await api("/api/items", { headers: { "Cf-Access-Jwt-Assertion": jwt } }));
  });
});

it("returns JSON 404 for unknown routes without auth", async () => {
  const res = await api("/nope");
  expect(res.status).toBe(404);
  expect(await res.json()).toEqual({ error: "not_found" });
});
