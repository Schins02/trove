import { env, exports } from "cloudflare:workers";

export const AUTH = { Authorization: "Bearer test-token" };

export function api(path: string, init?: RequestInit): Promise<Response> {
  return exports.default.fetch(`https://example.com${path}`, init);
}

/** Storage is isolated per test file, not per test: clear rows and objects between tests. */
export async function clearStorage(): Promise<void> {
  await env.DB.batch([env.DB.prepare("DELETE FROM tags"), env.DB.prepare("DELETE FROM items")]);
  const { objects } = await env.FILES.list();
  if (objects.length) await env.FILES.delete(objects.map((o) => o.key));
}
