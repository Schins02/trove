import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";

/** Abort the request with a JSON `{ error: code }` response. */
export function fail(status: ContentfulStatusCode, code: string): never {
  throw new HTTPException(status, { message: code });
}
