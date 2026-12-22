import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { ENRICH_DLQ, type EnrichMessage, decodeEntities } from "../src/enrich";
import worker from "../src/index";
import type { ItemRow } from "../src/items";
import { fetchMock, mockRoutes } from "./fetch-mock";
import { clearStorage } from "./helpers";

beforeEach(clearStorage);

const PAGE_URL = "https://www.pets.example/articles/cats";
const IMAGE_URL = "https://www.pets.example/img/cover.png";
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

const ARTICLE_HTML = `<!doctype html>
<html><head>
<title>Fallback title</title>
<meta property="og:title" content="Cats &amp; Dogs">
<meta name="description" content="Plain description">
<meta property="og:description" content="All about &quot;pets&quot;">
<meta property="og:site_name" content="Pet Weekly">
<meta property="og:image" content="/img/cover.png">
<meta property="article:tag" content="Pets">
<meta property="article:tag" content="Animals">
<meta name="keywords" content="cats, dogs, PETS">
<script>var x = "<p>not text</p>";</script>
<style>p { color: red }</style>
</head><body>
<nav><ul><li>Home</li><li>About</li></ul></nav>
<header><h1>Site header</h1></header>
<p>Outside the article</p>
<article>
  <h1>Cats &amp; Dogs</h1>
  <p>First   paragraph
  here &#8212; really.</p>
  <blockquote><p>Quoted line</p></blockquote>
  <ul><li>Item one</li><li><p>Item two</p></li></ul>
  <svg><title>icon</title></svg>
</article>
<footer><p>Copyright</p></footer>
</body></html>`;

function html(body: string): Response {
  return new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

async function insertRow(row: Partial<ItemRow> & Pick<ItemRow, "id" | "type">): Promise<void> {
  const full = { url: null, title: null, body: null, status: "pending", ...row };
  await env.DB.prepare(
    "INSERT INTO items (id, type, url, title, body, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 1)",
  )
    .bind(full.id, full.type, full.url, full.title, full.body, full.status)
    .run();
}

async function getRow(id: string): Promise<ItemRow> {
  return (await env.DB.prepare("SELECT * FROM items WHERE id = ?").bind(id).first<ItemRow>())!;
}

async function getTags(id: string): Promise<{ tag: string; source: string }[]> {
  const { results } = await env.DB.prepare("SELECT tag, source FROM tags WHERE item_id = ? ORDER BY tag")
    .bind(id)
    .all<{ tag: string; source: string }>();
  return results;
}

async function runQueue(itemId: string, queue = "my-mind-enrich") {
  const batch = createMessageBatch<EnrichMessage>(queue, [
    { id: "msg-1", timestamp: new Date(), attempts: 1, body: { itemId } },
  ]);
  const ctx = createExecutionContext();
  await worker.queue(batch, env);
  return getQueueResult(batch, ctx);
}

describe("link pages", () => {
  it("extracts metadata, readable text, preview image and page tags", async () => {
    mockRoutes({
      [PAGE_URL]: () => html(ARTICLE_HTML),
      [IMAGE_URL]: () => new Response(PNG_BYTES, { headers: { "Content-Type": "image/png" } }),
    });
    await insertRow({ id: "a", type: "link", url: PAGE_URL });

    const result = await runQueue("a");

    expect(result.explicitAcks).toEqual(["msg-1"]);
    const row = await getRow("a");
    expect(row).toMatchObject({
      type: "link",
      status: "enriched",
      title: "Cats & Dogs",
      summary: 'All about "pets"',
      site_name: "Pet Weekly",
      image_key: "items/a",
    });
    expect(row.body).toBe(
      ["Cats & Dogs", "First paragraph here — really.", "Quoted line", "Item one", "Item two"].join("\n\n"),
    );
    const preview = await env.FILES.get("items/a");
    expect(preview?.httpMetadata?.contentType).toBe("image/png");
    expect(new Uint8Array(await preview!.arrayBuffer())).toEqual(PNG_BYTES);
    expect(await getTags("a")).toEqual([
      { tag: "animals", source: "page" },
      { tag: "cats", source: "page" },
      { tag: "dogs", source: "page" },
      { tag: "pets", source: "page" },
    ]);
  });

  it("falls back to <title>, meta description, hostname and all blocks without an article", async () => {
    mockRoutes({
      [PAGE_URL]: () =>
        html(`<title>Plain &amp; simple</title><meta name="description" content="Desc"><p>One<p>Two</p><div>loose</div>`),
    });
    await insertRow({ id: "a", type: "link", url: PAGE_URL });

    await runQueue("a");

    expect(await getRow("a")).toMatchObject({
      title: "Plain & simple",
      summary: "Desc",
      site_name: "pets.example",
      body: "One\n\nTwo",
      image_key: null,
    });
  });

  it("uses the first prose paragraph as the summary when the page has no description", async () => {
    const lead = `${"word ".repeat(70)}end`; // 353 chars
    mockRoutes({ [PAGE_URL]: () => html(`<article><h1>Short heading</h1><p>Too short.</p><p>${lead}</p></article>`) });
    await insertRow({ id: "a", type: "link", url: PAGE_URL });

    await runQueue("a");

    const { summary } = await getRow("a");
    expect(summary).toBe(`${"word ".repeat(59)}word…`);
  });

  it("keeps the user's title and a quote's text", async () => {
    mockRoutes({ [PAGE_URL]: () => html(ARTICLE_HTML) });
    await insertRow({ id: "q", type: "quote", url: PAGE_URL, title: "Mine", body: "the quote" });

    await runQueue("q");

    expect(await getRow("q")).toMatchObject({
      type: "quote",
      status: "enriched",
      title: "Mine",
      body: "the quote",
      summary: 'All about "pets"',
    });
  });

  it("still enriches when the preview image can't be fetched", async () => {
    mockRoutes({ [PAGE_URL]: () => html(ARTICLE_HTML) }); // IMAGE_URL → 404
    await insertRow({ id: "a", type: "link", url: PAGE_URL });

    await runQueue("a");

    expect(await getRow("a")).toMatchObject({ status: "enriched", image_key: null });
    expect((await env.FILES.list()).objects).toHaveLength(0);
  });
});

describe("links to files", () => {
  it.each([
    ["image/png", "image", "https://cdn.example/photos/cat%20pic.png", "cat pic.png"],
    ["application/pdf", "pdf", "https://cdn.example/docs/paper.pdf", "paper.pdf"],
  ])("stores a %s link as %s", async (contentType, type, url, title) => {
    mockRoutes({ [url]: () => new Response(PNG_BYTES, { headers: { "Content-Type": contentType } }) });
    await insertRow({ id: "f", type: "link", url });

    await runQueue("f");

    expect(await getRow("f")).toMatchObject({ type, title, status: "enriched", image_key: "items/f" });
    expect((await env.FILES.head("items/f"))?.httpMetadata?.contentType).toBe(contentType);
  });
});

describe("failures", () => {
  it("marks the item failed on a 404", async () => {
    await insertRow({ id: "a", type: "link", url: PAGE_URL });

    const result = await runQueue("a");

    expect(result.explicitAcks).toEqual(["msg-1"]);
    expect((await getRow("a")).status).toBe("failed");
  });

  it.each([
    ["a 503", () => new Response("busy", { status: 503 })],
    ["a network error", () => Promise.reject(new TypeError("network down"))],
  ])("retries on %s", async (_label, route) => {
    mockRoutes({ [PAGE_URL]: route });
    await insertRow({ id: "a", type: "link", url: PAGE_URL });

    const result = await runQueue("a");

    expect(result.retryMessages).toEqual([{ msgId: "msg-1" }]);
    expect(result.explicitAcks).toEqual([]);
    expect((await getRow("a")).status).toBe("pending");
  });

  it("marks items failed when their messages reach the dead-letter queue", async () => {
    await insertRow({ id: "a", type: "link", url: PAGE_URL });

    const result = await runQueue("a", ENRICH_DLQ);

    expect(result.ackAll).toBe(true);
    expect((await getRow("a")).status).toBe("failed");
  });
});

describe("items with nothing to fetch", () => {
  it("marks a note enriched without fetching", async () => {
    await insertRow({ id: "n", type: "note", body: "hello" });

    await runQueue("n");

    expect((await getRow("n")).status).toBe("enriched");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("acks a message for a deleted item", async () => {
    const result = await runQueue("gone");

    expect(result.explicitAcks).toEqual(["msg-1"]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("skips an item that is already enriched", async () => {
    await insertRow({ id: "a", type: "link", url: PAGE_URL, status: "enriched" });

    const result = await runQueue("a");

    expect(result.explicitAcks).toEqual(["msg-1"]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

it("decodes character references", () => {
  expect(decodeEntities("a &amp; b &lt;&#39;&#x41;&rsquo;&unknown; &#0;")).toBe("a & b <'A’&unknown; &#0;");
});
