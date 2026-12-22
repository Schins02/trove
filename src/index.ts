import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { requireAuth } from "./auth";
import { type EnrichMessage, handleQueue } from "./enrich";
import { items } from "./items";

const app = new Hono<{ Bindings: Env }>();

app.use("/api/*", requireAuth);
app.route("/api/items", items);

app.notFound((c) => c.json({ error: "not_found" }, 404));

app.onError((err, c) => {
  if (err instanceof HTTPException) {
    return c.json({ error: err.message }, err.status);
  }
  console.error(err);
  return c.json({ error: "internal_error" }, 500);
});

export default {
  fetch: app.fetch,
  queue: handleQueue,
} satisfies ExportedHandler<Env, EnrichMessage>;
