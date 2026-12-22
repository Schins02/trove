import { Hono } from "hono";
import { enqueueEnrichment } from "./enrich";
import { fail } from "./errors";
import { mediaType } from "./http";

export type ItemType = "link" | "image" | "note" | "quote" | "pdf";
type ItemStatus = "pending" | "enriched" | "failed";

export type ItemRow = {
  id: string;
  type: ItemType;
  url: string | null;
  title: string | null;
  summary: string | null;
  site_name: string | null;
  body: string | null;
  user_note: string | null;
  image_key: string | null;
  colors: string | null;
  status: ItemStatus;
  created_at: number;
  updated_at: number;
};

export type Item = {
  id: string;
  type: ItemType;
  url: string | null;
  title: string | null;
  summary: string | null;
  siteName: string | null;
  body: string | null;
  userNote: string | null;
  imageKey: string | null;
  colors: string[];
  status: ItemStatus;
  createdAt: number;
  updatedAt: number;
};

const MAX_FILE_BYTES = 25 * 1024 * 1024;
const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 100;

function toItem(row: ItemRow): Item {
  return {
    id: row.id,
    type: row.type,
    url: row.url,
    title: row.title,
    summary: row.summary,
    siteName: row.site_name,
    body: row.body,
    userNote: row.user_note,
    imageKey: row.image_key,
    colors: row.colors === null ? [] : (JSON.parse(row.colors) as string[]),
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function insertItem(db: D1Database, item: Item): Promise<void> {
  await db
    .prepare(
      `INSERT INTO items (id, type, url, title, summary, site_name, body, user_note, image_key, colors, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      item.id,
      item.type,
      item.url,
      item.title,
      item.summary,
      item.siteName,
      item.body,
      item.userNote,
      item.imageKey,
      item.colors.length ? JSON.stringify(item.colors) : null,
      item.status,
      item.createdAt,
      item.updatedAt,
    )
    .run();
}

function parseHttpUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    fail(400, "invalid_url");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") fail(400, "invalid_url");
  return url.toString();
}

/** Validates an optional string field; returns the trimmed value, or undefined when absent/blank. */
function optionalText(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") fail(400, "invalid_field");
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function optionalUrl(value: unknown): string | undefined {
  const raw = optionalText(value);
  return raw === undefined ? undefined : parseHttpUrl(raw);
}

function newItem(fields: Pick<Item, "type" | "url" | "title" | "body" | "userNote" | "imageKey">, id = crypto.randomUUID()): Item {
  const now = Date.now();
  return {
    id,
    ...fields,
    summary: null,
    siteName: null,
    colors: [],
    status: "pending",
    createdAt: now,
    updatedAt: now,
  };
}

export const items = new Hono<{ Bindings: Env }>();

items.post("/", async (c) => {
  const contentType = mediaType(c.req.header("Content-Type"));

  if (contentType === "application/json") {
    let input: unknown;
    try {
      input = await c.req.json();
    } catch {
      fail(400, "invalid_json");
    }
    if (typeof input !== "object" || input === null || Array.isArray(input)) fail(400, "invalid_json");
    const fields = input as Record<string, unknown>;

    const url = optionalUrl(fields.url);
    const text = optionalText(fields.text);
    const title = optionalText(fields.title);
    const note = optionalText(fields.note);
    if (fields.type !== undefined && typeof fields.type !== "string") fail(400, "invalid_field");
    const requested = fields.type as string | undefined;
    if (requested !== undefined && requested !== "note" && requested !== "quote") fail(400, "invalid_type");

    let type: ItemType;
    if (text === undefined) {
      if (url === undefined) fail(400, "empty_item");
      if (requested !== undefined) fail(400, "invalid_type");
      type = "link";
    } else {
      type = requested ?? (url === undefined ? "note" : "quote");
    }

    const item = newItem({
      type,
      url: url ?? null,
      title: title ?? null,
      body: text ?? null,
      userNote: note ?? null,
      imageKey: null,
    });
    await insertItem(c.env.DB, item);
    await enqueueEnrichment(c.env, item.id);
    return c.json(item, 201);
  }

  if (contentType === "multipart/form-data") {
    let form: FormData;
    try {
      form = await c.req.raw.formData();
    } catch {
      fail(400, "invalid_form");
    }

    const file = form.get("file");
    if (!(file instanceof File)) fail(400, "missing_file");
    if (file.size === 0) fail(400, "empty_file");
    if (file.size > MAX_FILE_BYTES) fail(413, "file_too_large");

    let type: ItemType;
    if (file.type.startsWith("image/")) type = "image";
    else if (file.type === "application/pdf") type = "pdf";
    else fail(415, "unsupported_media_type");

    const textField = (name: string) => {
      const value = form.get(name);
      if (value !== null && typeof value !== "string") fail(400, "invalid_field");
      return value ?? undefined;
    };
    const url = optionalUrl(textField("url"));
    const title = optionalText(textField("title")) ?? (file.name || undefined);
    const note = optionalText(textField("note"));

    const id = crypto.randomUUID();
    const key = `items/${id}`;
    const item = newItem(
      {
        type,
        url: url ?? null,
        title: title ?? null,
        body: null,
        userNote: note ?? null,
        imageKey: key,
      },
      id,
    );

    await c.env.FILES.put(key, file, {
      httpMetadata: { contentType: file.type },
      customMetadata: { filename: file.name },
    });
    try {
      await insertItem(c.env.DB, item);
    } catch (err) {
      await c.env.FILES.delete(key);
      throw err;
    }
    await enqueueEnrichment(c.env, item.id);
    return c.json(item, 201);
  }

  fail(415, "unsupported_media_type");
});

/** Re-runs enrichment for an item (e.g. after it failed). */
items.post("/:id/enrich", async (c) => {
  const row = await c.env.DB.prepare(
    "UPDATE items SET status = 'pending', updated_at = ? WHERE id = ? RETURNING *",
  )
    .bind(Date.now(), c.req.param("id"))
    .first<ItemRow>();
  if (!row) fail(404, "not_found");
  await enqueueEnrichment(c.env, row.id);
  return c.json(toItem(row), 202);
});

items.get("/", async (c) => {
  const limitParam = c.req.query("limit");
  let limit = DEFAULT_LIMIT;
  if (limitParam !== undefined) {
    if (!/^\d+$/.test(limitParam)) fail(400, "invalid_limit");
    limit = Number(limitParam);
    if (limit < 1 || limit > MAX_LIMIT) fail(400, "invalid_limit");
  }

  const cursor = c.req.query("cursor");
  let stmt: D1PreparedStatement;
  if (cursor === undefined) {
    stmt = c.env.DB.prepare("SELECT * FROM items ORDER BY created_at DESC, id DESC LIMIT ?").bind(limit + 1);
  } else {
    const dot = cursor.indexOf(".");
    const createdAt = dot === -1 ? "" : cursor.slice(0, dot);
    const id = dot === -1 ? "" : cursor.slice(dot + 1);
    if (!/^\d+$/.test(createdAt) || id === "") fail(400, "invalid_cursor");
    stmt = c.env.DB.prepare(
      `SELECT * FROM items
       WHERE created_at < ?1 OR (created_at = ?1 AND id < ?2)
       ORDER BY created_at DESC, id DESC LIMIT ?3`,
    ).bind(Number(createdAt), id, limit + 1);
  }

  const { results } = await stmt.all<ItemRow>();
  const hasMore = results.length > limit;
  const page = (hasMore ? results.slice(0, limit) : results).map(toItem);
  const last = page[page.length - 1];
  return c.json({
    items: page,
    nextCursor: hasMore ? `${last.createdAt}.${last.id}` : null,
  });
});
