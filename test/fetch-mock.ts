import { afterAll, beforeEach, vi } from "vitest";

type Route = (request: Request) => Response | Promise<Response>;

const routes = new Map<string, Route>();

/**
 * Outbound fetches are answered from per-test routes; anything unrouted gets a 404, so
 * background queue deliveries never reach the network.
 */
export const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
  const request = new Request(input, init);
  const route = routes.get(request.url);
  return route ? route(request) : new Response("not found", { status: 404 });
});

export function mockRoutes(entries: Record<string, Route>): void {
  for (const [url, route] of Object.entries(entries)) routes.set(url, route);
}

beforeEach(() => {
  routes.clear();
  fetchMock.mockClear();
});

afterAll(() => {
  fetchMock.mockRestore();
});
