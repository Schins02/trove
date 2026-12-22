import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Item } from "../src/items";
import { mockRoutes } from "./fetch-mock";
import { AUTH, api, clearStorage } from "./helpers";

beforeEach(clearStorage);

function postJson(body: unknown): Promise<Response> {
  return api("/api/items", {
    method: "POST",
    headers: { ...AUTH, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function postForm(form: FormData): Promise<Response> {
  return api("/api/items", { method: "POST", headers: AUTH, body: form });
}

function fileForm(file: File): FormData {
  const form = new FormData();
  form.set("file", file);
  return form;
}

async function expectError(res: Response, status: number, error: string): Promise<void> {
  expect(res.status).toBe(status);
  expect(await res.json()).toEqual({ error });
}

async function countItems(): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM items").first<{ n: number }>();
  return row!.n;
}

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

describe("POST /api/items (JSON)", () => {
  it("saves a link", async () => {
    const res = await postJson({ url: "https://example.com/a" });
    expect(res.status).toBe(201);
    const item = await res.json<Item>();
    expect(item).toMatchObject({
      type: "link",
      url: "https://example.com/a",
      status: "pending",
      colors: [],
      body: null,
      imageKey: null,
    });
    expect(await countItems()).toBe(1);
  });

  it("saves text as a note", async () => {
    const item = await (await postJson({ text: "hello" })).json<Item>();
    expect(item).toMatchObject({ type: "note", body: "hello", url: null });
  });

  it("saves text with a url as a quote", async () => {
    const item = await (await postJson({ text: "q", url: "https://x.com" })).json<Item>();
    expect(item).toMatchObject({ type: "quote", body: "q", url: "https://x.com/" });
  });

  it("honours an explicit note type for text with a url", async () => {
    const item = await (await postJson({ text: "q", url: "https://x.com", type: "note" })).json<Item>();
    expect(item.type).toBe("note");
  });

  it("trims title and note", async () => {
    const item = await (await postJson({ text: "t", title: " T ", note: " n " })).json<Item>();
    expect(item).toMatchObject({ title: "T", userNote: "n" });
  });

  it.each([
    [{ url: "ftp://x" }, 400, "invalid_url"],
    [{ url: "not a url" }, 400, "invalid_url"],
    [{}, 400, "empty_item"],
    [{ text: "   " }, 400, "empty_item"],
    [{ text: "x", type: "pdf" }, 400, "invalid_type"],
    [{ url: "https://x.com", type: "note" }, 400, "invalid_type"],
    [{ url: 5 }, 400, "invalid_field"],
    [[], 400, "invalid_json"],
  ])("rejects %j", async (body, status, error) => {
    await expectError(await postJson(body), status, error);
    expect(await countItems()).toBe(0);
  });

  it("rejects malformed JSON", async () => {
    const res = await api("/api/items", {
      method: "POST",
      headers: { ...AUTH, "Content-Type": "application/json" },
      body: "{bad",
    });
    await expectError(res, 400, "invalid_json");
  });

  it("rejects unsupported content types", async () => {
    const res = await api("/api/items", {
      method: "POST",
      headers: { ...AUTH, "Content-Type": "text/plain" },
      body: "hello",
    });
    await expectError(res, 415, "unsupported_media_type");
  });
});

describe("POST /api/items (multipart)", () => {
  it("stores an image in R2", async () => {
    const res = await postForm(fileForm(new File([PNG_BYTES], "cat.png", { type: "image/png" })));
    expect(res.status).toBe(201);
    const item = await res.json<Item>();
    expect(item).toMatchObject({ type: "image", title: "cat.png", imageKey: `items/${item.id}` });
    const object = await env.FILES.head(item.imageKey!);
    expect(object?.httpMetadata?.contentType).toBe("image/png");
    expect(object?.customMetadata?.filename).toBe("cat.png");
    expect(await countItems()).toBe(1);
  });

  it("stores a PDF with text fields", async () => {
    const form = fileForm(new File(["%PDF-1.4"], "doc.pdf", { type: "application/pdf" }));
    form.set("title", " Paper ");
    form.set("url", "https://example.com/doc");
    form.set("note", "read later");
    const item = await (await postForm(form)).json<Item>();
    expect(item).toMatchObject({
      type: "pdf",
      title: "Paper",
      url: "https://example.com/doc",
      userNote: "read later",
    });
  });

  it("rejects unsupported file types without storing anything", async () => {
    const res = await postForm(fileForm(new File(["hi"], "a.txt", { type: "text/plain" })));
    await expectError(res, 415, "unsupported_media_type");
    expect(await countItems()).toBe(0);
    expect((await env.FILES.list()).objects).toHaveLength(0);
  });

  it("requires a file", async () => {
    const form = new FormData();
    form.set("title", "x");
    await expectError(await postForm(form), 400, "missing_file");
  });

  it("rejects files over 25 MiB", async () => {
    const big = new File([new Uint8Array(26_214_401)], "big.png", { type: "image/png" });
    await expectError(await postForm(fileForm(big)), 413, "file_too_large");
    expect((await env.FILES.list()).objects).toHaveLength(0);
  });
});

describe("GET /api/items", () => {
  beforeEach(async () => {
    const insert = env.DB.prepare(
      "INSERT INTO items (id, type, body, created_at, updated_at) VALUES (?, 'note', 'x', ?, ?)",
    );
    await env.DB.batch([
      insert.bind("a", 1000, 1000),
      insert.bind("b", 2000, 2000),
      insert.bind("c", 3000, 3000),
    ]);
  });

  async function list(query = ""): Promise<{ ids: string[]; nextCursor: string | null }> {
    const res = await api(`/api/items${query}`, { headers: AUTH });
    expect(res.status).toBe(200);
    const body = await res.json<{ items: Item[]; nextCursor: string | null }>();
    return { ids: body.items.map((i) => i.id), nextCursor: body.nextCursor };
  }

  it("returns all items newest first", async () => {
    expect(await list()).toEqual({ ids: ["c", "b", "a"], nextCursor: null });
  });

  it("paginates with a cursor", async () => {
    expect(await list("?limit=2")).toEqual({ ids: ["c", "b"], nextCursor: "2000.b" });
    expect(await list("?limit=2&cursor=2000.b")).toEqual({ ids: ["a"], nextCursor: null });
  });

  it("maps rows to items", async () => {
    const res = await api("/api/items?limit=1", { headers: AUTH });
    const { items } = await res.json<{ items: Item[] }>();
    expect(items[0]).toEqual({
      id: "c",
      type: "note",
      url: null,
      title: null,
      summary: null,
      siteName: null,
      body: "x",
      userNote: null,
      imageKey: null,
      colors: [],
      status: "pending",
      createdAt: 3000,
      updatedAt: 3000,
    });
  });

  it.each(["0", "101", "abc"])("rejects limit=%s", async (limit) => {
    await expectError(await api(`/api/items?limit=${limit}`, { headers: AUTH }), 400, "invalid_limit");
  });

  it("rejects a malformed cursor", async () => {
    await expectError(await api("/api/items?cursor=garbage", { headers: AUTH }), 400, "invalid_cursor");
  });
});

describe("enrichment via the queue", () => {
  const PAGE_URL = "https://blog.example/post";

  async function getItem(id: string): Promise<Item> {
    const { items } = await (await api("/api/items", { headers: AUTH })).json<{ items: Item[] }>();
    const item = items.find((i) => i.id === id);
    expect(item).toBeDefined();
    return item!;
  }

  async function waitForStatus(id: string, status: Item["status"]): Promise<Item> {
    return vi.waitFor(
      async () => {
        const item = await getItem(id);
        expect(item.status).toBe(status);
        return item;
      },
      { timeout: 5000, interval: 50 },
    );
  }

  it("enriches a saved link in the background", async () => {
    mockRoutes({
      [PAGE_URL]: () =>
        new Response('<html><head><meta property="og:title" content="A post"></head><body><p>Hi</p></body></html>', {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
    });
    const saved = await (await postJson({ url: PAGE_URL })).json<Item>();
    const item = await waitForStatus(saved.id, "enriched");
    expect(item).toMatchObject({ title: "A post", body: "Hi", siteName: "blog.example" });
  });

  it("re-enriches a failed item", async () => {
    await env.DB.prepare(
      "INSERT INTO items (id, type, url, status, created_at, updated_at) VALUES ('f', 'link', ?, 'failed', 1, 1)",
    )
      .bind(PAGE_URL)
      .run();
    mockRoutes({
      [PAGE_URL]: () => new Response("<title>Back</title>", { headers: { "Content-Type": "text/html" } }),
    });
    const res = await api("/api/items/f/enrich", { method: "POST", headers: AUTH });
    expect(res.status).toBe(202);
    expect(await res.json<Item>()).toMatchObject({ id: "f", status: "pending" });
    expect((await waitForStatus("f", "enriched")).title).toBe("Back");
  });

  it("returns 404 when re-enriching an unknown item", async () => {
    await expectError(await api("/api/items/missing/enrich", { method: "POST", headers: AUTH }), 404, "not_found");
  });
});
