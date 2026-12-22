import { mediaType } from "./http";
import type { ItemRow, ItemType } from "./items";

export type EnrichMessage = { itemId: string };

export const ENRICH_DLQ = "my-mind-enrich-dlq";

const FETCH_TIMEOUT_MS = 10_000;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 10 * 1024 * 1024;
const MAX_BODY_CHARS = 100_000;
const MAX_TAGS = 8;
const MAX_TAG_LENGTH = 40;
const MIN_EXCERPT_CHARS = 80;
const MAX_EXCERPT_CHARS = 300;

const FETCH_HEADERS = {
  "User-Agent": "Mozilla/5.0 (compatible; my-mind/1.0)",
  Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
};

/** Queues enrichment for an item. A failed send leaves the item pending; it can be re-queued via POST /api/items/:id/enrich. */
export async function enqueueEnrichment(env: Env, itemId: string): Promise<void> {
  try {
    await env.ENRICH_QUEUE.send({ itemId } satisfies EnrichMessage);
  } catch (err) {
    console.error(`enqueue failed for item ${itemId}:`, err);
  }
}

export async function handleQueue(batch: MessageBatch<EnrichMessage>, env: Env): Promise<void> {
  if (batch.queue === ENRICH_DLQ) {
    const now = Date.now();
    await env.DB.batch(
      batch.messages.map((msg) =>
        env.DB.prepare("UPDATE items SET status = 'failed', updated_at = ? WHERE id = ? AND status = 'pending'").bind(
          now,
          msg.body.itemId,
        ),
      ),
    );
    batch.ackAll();
    return;
  }

  for (const msg of batch.messages) {
    try {
      await enrichItem(env, msg.body.itemId);
      msg.ack();
    } catch (err) {
      console.warn(`enrichment attempt ${msg.attempts} failed for item ${msg.body.itemId}:`, err);
      msg.retry({ delaySeconds: 30 * msg.attempts });
    }
  }
}

/** Throws on transient failures (network, 5xx, 429) so the message is retried. */
async function enrichItem(env: Env, id: string): Promise<void> {
  const row = await env.DB.prepare("SELECT * FROM items WHERE id = ?").bind(id).first<ItemRow>();
  if (!row || row.status !== "pending") return;
  if (!row.url || (row.type !== "link" && row.type !== "quote")) {
    await setStatus(env, id, "enriched");
    return;
  }

  const res = await fetch(row.url, {
    headers: FETCH_HEADERS,
    redirect: "follow",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (res.status >= 500 || res.status === 429) {
    await res.body?.cancel();
    throw new Error(`fetch ${row.url}: HTTP ${res.status}`);
  }
  if (!res.ok) {
    await res.body?.cancel();
    await setStatus(env, id, "failed");
    return;
  }

  const contentType = mediaType(res.headers.get("Content-Type"));
  const finalUrl = res.url || row.url; // url after redirects; empty for synthetic responses
  const key = `items/${id}`;
  const update: EnrichedFields = { type: row.type, title: null, summary: null, siteName: null, body: null, imageKey: null, tags: [] };

  if (contentType === "text/html" || contentType === "application/xhtml+xml") {
    const page = await parsePage(res, finalUrl);
    Object.assign(update, page.fields);
    if (page.imageUrl && (await storePreview(env, key, page.imageUrl))) update.imageKey = key;
  } else if (row.type === "link" && (contentType.startsWith("image/") || contentType === "application/pdf")) {
    const bytes = await readCapped(res, MAX_FILE_BYTES);
    if (!bytes) {
      await setStatus(env, id, "failed");
      return;
    }
    await env.FILES.put(key, bytes, { httpMetadata: { contentType }, customMetadata: { source: finalUrl } });
    update.type = contentType === "application/pdf" ? "pdf" : "image";
    update.title = fileNameOf(finalUrl);
    update.imageKey = key;
  } else {
    await res.body?.cancel();
  }

  await saveEnrichment(env, id, update);
}

type EnrichedFields = {
  type: ItemType;
  title: string | null;
  summary: string | null;
  siteName: string | null;
  body: string | null;
  imageKey: string | null;
  tags: string[];
};

async function saveEnrichment(env: Env, id: string, f: EnrichedFields): Promise<void> {
  // UPDATE expressions see the old row: the user's title and a quote's text are never overwritten.
  const update = env.DB.prepare(
    `UPDATE items SET
       type = ?1,
       title = COALESCE(title, ?2),
       summary = COALESCE(?3, summary),
       site_name = COALESCE(?4, site_name),
       body = CASE WHEN type = 'link' THEN ?5 ELSE body END,
       image_key = COALESCE(?6, image_key),
       status = 'enriched',
       updated_at = ?7
     WHERE id = ?8`,
  ).bind(f.type, f.title, f.summary, f.siteName, f.body, f.imageKey, Date.now(), id);
  const tag = env.DB.prepare("INSERT OR IGNORE INTO tags (item_id, tag, source) VALUES (?, ?, 'page')");
  await env.DB.batch([update, ...f.tags.map((t) => tag.bind(id, t))]);
}

async function setStatus(env: Env, id: string, status: "enriched" | "failed"): Promise<void> {
  await env.DB.prepare("UPDATE items SET status = ?, updated_at = ? WHERE id = ?").bind(status, Date.now(), id).run();
}

/** Copies a page's preview image into R2. Failures are logged and ignored. */
async function storePreview(env: Env, key: string, url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { headers: FETCH_HEADERS, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    const contentType = mediaType(res.headers.get("Content-Type"));
    if (!res.ok || !contentType.startsWith("image/")) {
      await res.body?.cancel();
      return false;
    }
    const bytes = await readCapped(res, MAX_PREVIEW_BYTES);
    if (!bytes) return false;
    await env.FILES.put(key, bytes, { httpMetadata: { contentType }, customMetadata: { source: url } });
    return true;
  } catch (err) {
    console.warn(`preview image ${url} not stored:`, err);
    return false;
  }
}

/** Reads a response body, or returns null (and cancels it) when it exceeds `max` bytes. */
async function readCapped(res: Response, max: number): Promise<Uint8Array | null> {
  if (Number(res.headers.get("Content-Length")) > max || !res.body) {
    await res.body?.cancel();
    return null;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function fileNameOf(url: string): string | null {
  const segment = new URL(url).pathname.split("/").pop() ?? "";
  try {
    return decodeURIComponent(segment) || null;
  } catch {
    return segment || null;
  }
}

// ---------------------------------------------------------------------------
// HTML extraction

const SKIP_SELECTOR = "script, style, noscript, template, svg, nav, header, footer, aside, form";
const BLOCK_SELECTOR = "p, h1, h2, h3, h4, h5, h6, li, blockquote, pre";
const MAIN_SELECTOR = "article, main";

type ParsedPage = {
  fields: Pick<EnrichedFields, "title" | "summary" | "siteName" | "body" | "tags">;
  imageUrl: string | null;
};

/** Streams the page through HTMLRewriter: metadata from <title>/<meta>, readable text from block elements. */
async function parsePage(res: Response, pageUrl: string): Promise<ParsedPage> {
  const meta = new Map<string, string>();
  const tagCandidates: string[] = [];
  let docTitle = "";
  let inTitle = false;
  let titleDone = false;

  let skipDepth = 0;
  let blockDepth = 0;
  let pOpen = false;
  let mainDepth = 0;
  let current = "";
  let currentInMain = false;
  let totalChars = 0;
  const blocks: { text: string; inMain: boolean }[] = [];

  const flush = () => {
    const text = collapse(decodeEntities(current));
    if (text && totalChars < MAX_BODY_CHARS) {
      blocks.push({ text, inMain: currentInMain });
      totalChars += text.length;
    }
    current = "";
  };

  const rewriter = new HTMLRewriter()
    .on("meta", {
      element(el) {
        const name = (el.getAttribute("property") ?? el.getAttribute("name"))?.trim().toLowerCase();
        const content = el.getAttribute("content");
        if (!name || content === null) return;
        const value = collapse(decodeEntities(content));
        if (!value) return;
        if (name === "article:tag") tagCandidates.push(value);
        else if (name === "keywords") tagCandidates.push(...value.split(","));
        else if (!meta.has(name)) meta.set(name, value);
      },
    })
    .on("title", {
      element(el) {
        if (titleDone || skipDepth > 0) return;
        inTitle = true;
        el.onEndTag(() => {
          inTitle = false;
          titleDone = true;
        });
      },
    })
    .on(SKIP_SELECTOR, {
      element(el) {
        skipDepth++;
        el.onEndTag(() => {
          skipDepth--;
        });
      },
    })
    .on(MAIN_SELECTOR, {
      element(el) {
        mainDepth++;
        el.onEndTag(() => {
          mainDepth--;
        });
      },
    })
    .on(BLOCK_SELECTOR, {
      element(el) {
        // Each block boundary ends the previous chunk, so nested blocks (li > p) never duplicate text.
        flush();
        const isP = el.tagName === "p";
        // <p> can't nest, and HTMLRewriter fires no end-tag event for an implicitly closed one:
        // the next <p> closes it.
        if (isP) {
          if (pOpen) blockDepth--;
          pOpen = true;
        }
        currentInMain = mainDepth > 0;
        blockDepth++;
        el.onEndTag(() => {
          flush();
          if (isP) pOpen = false;
          blockDepth--;
        });
      },
    })
    .onDocument({
      text(chunk) {
        if (inTitle) docTitle += chunk.text;
        else if (skipDepth === 0 && blockDepth > 0 && totalChars < MAX_BODY_CHARS) current += chunk.text;
      },
    });

  await rewriter.transform(res).body?.pipeTo(new WritableStream());
  flush();

  const mainBlocks = blocks.filter((b) => b.inMain);
  const readable = (mainBlocks.length ? mainBlocks : blocks).map((b) => b.text);
  const body = readable.join("\n\n").slice(0, MAX_BODY_CHARS);

  const pick = (...names: string[]) => names.map((n) => meta.get(n)).find((v) => v !== undefined) ?? null;
  const imageRef = pick("og:image", "og:image:url", "twitter:image", "twitter:image:src");

  return {
    fields: {
      title: pick("og:title", "twitter:title") ?? (collapse(decodeEntities(docTitle)) || null),
      summary: pick("og:description", "twitter:description", "description") ?? excerpt(readable),
      siteName: pick("og:site_name") ?? new URL(pageUrl).hostname.replace(/^www\./, ""),
      body: body || null,
      tags: normalizeTags(tagCandidates),
    },
    imageUrl: imageRef ? resolveHttpUrl(imageRef, pageUrl) : null,
  };
}

/** First paragraph long enough to be prose (skips headings, captions, list fragments), cut at a word boundary. */
function excerpt(blocks: string[]): string | null {
  const text = blocks.find((b) => b.length >= MIN_EXCERPT_CHARS);
  if (!text || text.length <= MAX_EXCERPT_CHARS) return text ?? null;
  const cut = text.slice(0, MAX_EXCERPT_CHARS);
  return `${cut.slice(0, cut.lastIndexOf(" ")).replace(/[\s,;:.]+$/, "")}…`;
}

function normalizeTags(candidates: string[]): string[] {
  const tags = new Set<string>();
  for (const raw of candidates) {
    const tag = collapse(raw).toLowerCase();
    if (tag && tag.length <= MAX_TAG_LENGTH) tags.add(tag);
    if (tags.size === MAX_TAGS) break;
  }
  return [...tags];
}

function resolveHttpUrl(ref: string, base: string): string | null {
  try {
    const url = new URL(ref, base);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
};

/** HTMLRewriter yields raw HTML text; decode numeric and common named character references. */
export function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, ref: string) => {
    if (ref[0] === "#") {
      const code = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[ref.toLowerCase()] ?? match;
  });
}
