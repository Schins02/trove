# trove: a personal save-anything app

A private, single-user "save anything, find it later" app. No folders. AI tags and summarizes everything on save. Search works by meaning, not just exact keywords.

**Goal:** replace the mymind subscription for well under its monthly price, without losing the one-tap iPhone save flow.

---

## 1. Features

### v1 (must have)

| Feature | Details |
|---|---|
| Save anything | Links, images, text notes, quotes/highlights, PDFs |
| Metadata on save (no AI) | Title, description, og:image, site name from page metadata; readable text via Readability; dominant colors via color quantization; type from URL/MIME |
| AI enrichment (optional, `AI_ENRICH` flag) | Claude-generated summary, 5-10 tags, smarter content type. Off = app still fully works |
| Search | Keyword (FTS5) always; semantic (embeddings) when `AI_SEARCH` flag is on. Filters: type, tag, color, date |
| Smart Spaces | Saved searches that auto-populate ("design inspo", "recipes", "gift ideas") |
| Grid view | Masonry layout of cards, newest first; card shows image/screenshot + title |
| Detail view | Full content, source link, editable tags, personal note, delete |
| iPhone save | One tap from the share sheet (see section 3) |
| Desktop save | Browser extension: save page, right-click image, save selected text as quote |
| Import | Import mymind export so existing library comes along |

### Later (nice to have)
- "Serendipity" view: random resurfacing of old saves
- Duplicate detection on save
- Video transcript extraction (YouTube)
- Offline cache in the PWA

### Out of scope
- Multi-user, sharing, collaboration
- Android

---

## 2. Architecture

```
iPhone share sheet / Browser extension / Web app (PWA)
        │  POST /api/items   (auth: Cloudflare Access or API token)
        ▼
Cloudflare Worker (API + serves frontend)
   ├─ Ingest: fetch URL → extract text (Readability), og:image, or screenshot
   ├─ Queue → enrichment job (so saves return instantly)
   │     ├─ Claude Haiku 5.5 → { title, summary, tags[], type, colors[] } (structured output)
   │     └─ Workers AI → text embedding
   ├─ D1 (SQLite)  → items, tags, spaces, FTS5 keyword index
   ├─ Vectorize    → embeddings for semantic search
   └─ R2           → images, screenshots, PDFs
```

### Data model (D1)

```sql
items(
  id TEXT PRIMARY KEY,
  type TEXT,              -- link | image | note | quote | pdf
  url TEXT,
  title TEXT,
  summary TEXT,
  body TEXT,              -- extracted text / note / quote
  user_note TEXT,
  image_key TEXT,         -- R2 key
  colors TEXT,            -- JSON array of hex
  status TEXT,            -- pending | enriched | failed
  created_at INTEGER,
  updated_at INTEGER
)
tags(item_id TEXT, tag TEXT, source TEXT)   -- source: ai | user
spaces(id TEXT, name TEXT, query TEXT, filters TEXT)
items_fts  -- FTS5 virtual table over title, summary, body, user_note, tags
```

### API

| Method | Path | Purpose |
|---|---|---|
| POST | /api/items | Save (url, text, or multipart image/file) |
| GET | /api/items | List / paginate |
| GET | /api/items/:id | Detail |
| PATCH | /api/items/:id | Edit tags, note, title |
| DELETE | /api/items/:id | Delete |
| GET | /api/search?q=&type=&tag=&color= | Hybrid search |
| CRUD | /api/spaces | Smart Spaces |
| POST | /api/import | mymind export import |

### AI is a pluggable layer

The core app (save, extract, store, keyword search, manual tags) has no AI dependency. AI is two independent pipeline steps behind flags:

| Flag | What it adds | Cost |
|---|---|---|
| `AI_SEARCH` | Embeddings (Workers AI) + Vectorize; "find it by meaning" search | $0 (free tiers) |
| `AI_ENRICH` | Claude Haiku 5.5 summary + auto-tags (structured output) | ~$0.30/mo at 500 saves |

Enrichment results are stored with `source = 'ai'` so they can be wiped and regenerated, and a backfill job can enrich old items when a flag is turned on.

### Search ranking
1. Embed query, get top 50 from Vectorize.
2. FTS5 keyword match, top 50.
3. Merge with reciprocal rank fusion, apply filters, return top 30.

---

## 3. iPhone save flow (the hard part)

mymind's native app shows up in the **top row of app icons** in the iOS share sheet. That row is only for native apps with a Share Extension. A web app (PWA) cannot appear there; iOS Safari does not support the Web Share Target API.

### Option A: Apple Shortcut (recommended to start)

- A Shortcut with "Show in Share Sheet" enabled, accepting URLs, images, text, PDFs.
- It POSTs to `/api/items` with a long-lived API token.
- It shows up in the share sheet's **action list** (the rows below the app icons), with a custom icon and color. Use "Edit Actions" to favorite it so it sits at the top of that list.
- **Cost:** $0. **Effort:** ~1 hour.
- **Tradeoff:** one row lower than the mymind icon, and a brief "running shortcut" indicator. Still one tap.

### Option B: Native share extension (if A feels clunky)

- Minimal SwiftUI app: a WKWebView wrapping the PWA + a Share Extension that POSTs to the API. Maybe 200-400 lines of Swift.
- Gets the real icon in the top row, exactly like mymind.
- **Install paths:**
  - **Apple Developer Program, $99/yr:** install directly via Xcode (lasts a year) or TestFlight. Adds ~$8.25/mo, which may eat most of the savings depending on what mymind costs you.
  - **Free Apple ID:** works, but the app expires every 7 days and must be re-installed from Xcode. AltStore/SideStore can auto-refresh it over wifi, but it's fiddly.

**Decision:** ship Option A first and live with it for two weeks. Only build Option B if the share-sheet position actually bothers you in daily use.

---

## 4. Other clients

- **Web app (PWA):** add to home screen on iPhone for browsing and search. Feels native enough for reading.
- **Browser extension (Chrome, Manifest V3):** toolbar button saves the current tab; context menu for "save image" and "save selection as quote".

---

## 5. Cost (single user, ~500 saves/month, ~10k items stored)

| Piece | Cost/month |
|---|---|
| Workers, D1, R2 (<10 GB), Workers AI embeddings, Cloudflare Access | $0 (free tiers) |
| Vectorize | $0, or $5 if storage exceeds free tier (Workers Paid plan) |
| Claude Haiku 5.5 enrichment, only if `AI_ENRICH` on (~$0.0006/save) | ~$0.30 |
| Domain (optional, ~$10/yr) | ~$0.85 |
| **Total, no AI** | **$0** |
| **Total, all AI on (Option A on iPhone)** | **~$0.30-6** |
| Apple Developer Program (only if Option B) | +$8.25 |

Verify Cloudflare free-tier limits against their current pricing pages before committing.

---

## 6. Build plan

1. **Backend skeleton:** Worker, D1 schema, R2 bucket, save + list endpoints, Cloudflare Access.
2. **Enrichment:** queue consumer, page extraction, Haiku structured output, embeddings.
3. **Search:** FTS5 + Vectorize hybrid, filters.
4. **Frontend:** masonry grid, detail view, search bar, Spaces.
5. **iPhone Shortcut** (Option A) with API token auth.
6. **Browser extension.**
7. **mymind import.** Confirm what their export includes (original images?) before cancelling.
8. Run both side by side for two weeks, then cancel mymind.

---

## 7. Open questions

- What exactly does the mymind export contain? (Determines whether images must be re-fetched from source URLs.)
- Is the Shortcut's share-sheet position good enough, or is Option B needed?
- Screenshot fallback for pages with no og:image: Cloudflare Browser Rendering (limited free minutes) vs. a placeholder card.
