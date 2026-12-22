import { getCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import { Jwt } from "hono/utils/jwt";
import type { HonoJsonWebKey } from "hono/utils/jwt/jws";
import { fail } from "./errors";

const KEYS_TTL_MS = 60 * 60 * 1000;

let keyCache: { domain: string; keys: HonoJsonWebKey[]; fetchedAt: number } | undefined;

const encoder = new TextEncoder();

async function tokenMatches(given: string, expected: string | undefined): Promise<boolean> {
  if (!expected) return false;
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(given)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

async function getAccessKeys(domain: string, force = false): Promise<HonoJsonWebKey[]> {
  if (
    !force &&
    keyCache &&
    keyCache.domain === domain &&
    Date.now() - keyCache.fetchedAt < KEYS_TTL_MS
  ) {
    return keyCache.keys;
  }
  const res = await fetch(`${domain}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`Access certs fetch failed: ${res.status}`);
  const body = (await res.json()) as { keys?: unknown };
  if (!Array.isArray(body.keys)) throw new Error("Access certs response has no keys");
  const keys = body.keys as HonoJsonWebKey[];
  keyCache = { domain, keys, fetchedAt: Date.now() };
  return keys;
}

async function verifyAccessJwt(token: string, domain: string, aud: string): Promise<void> {
  const { kid } = Jwt.decode(token).header;
  let keys = await getAccessKeys(domain);
  if (!keys.some((k) => k.kid === kid)) keys = await getAccessKeys(domain, true);
  await Jwt.verifyWithJwks(token, {
    keys,
    allowedAlgorithms: ["RS256"],
    verification: { iss: domain, aud },
  });
}

/** Accepts a bearer API token, or a Cloudflare Access JWT (header or cookie). */
export const requireAuth = createMiddleware<{ Bindings: Env }>(async (c, next) => {
  const bearer = c.req.header("Authorization")?.match(/^Bearer\s+(.+)$/i);
  if (bearer) {
    if (!(await tokenMatches(bearer[1], c.env.API_TOKEN))) fail(401, "unauthorized");
    return next();
  }

  const jwt = c.req.header("Cf-Access-Jwt-Assertion") ?? getCookie(c, "CF_Authorization");
  const domain = c.env.ACCESS_TEAM_DOMAIN?.replace(/\/$/, "");
  const aud = c.env.ACCESS_AUD;
  if (jwt && domain && aud) {
    try {
      await verifyAccessJwt(jwt, domain, aud);
    } catch (err) {
      console.warn("Access JWT rejected:", err instanceof Error ? err.message : String(err));
      fail(401, "unauthorized");
    }
    return next();
  }

  fail(401, "unauthorized");
});
