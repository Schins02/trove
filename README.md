# my-mind

Cloudflare Worker backend (D1 + R2). See `SPEC.md` for the product spec.

## Local dev

```sh
npm install
cp .dev.vars.example .dev.vars        # sets API_TOKEN for local requests
npm run db:migrate:local              # applies migrations/ to the local D1
npm run dev                           # http://localhost:8787
```

```sh
# Save a link
curl -s -X POST localhost:8787/api/items \
  -H 'Authorization: Bearer dev-token-change-me' \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com"}'

# Save text (a note; add "url" to make it a quote)
curl -s -X POST localhost:8787/api/items \
  -H 'Authorization: Bearer dev-token-change-me' \
  -H 'Content-Type: application/json' \
  -d '{"text":"hello","note":"why I saved it"}'

# Upload an image or PDF (max 25 MiB)
curl -s -X POST localhost:8787/api/items \
  -H 'Authorization: Bearer dev-token-change-me' \
  -F 'file=@cat.png;type=image/png' -F 'note=optional'

# List, newest first (limit 1–100, default 30; pass nextCursor back as ?cursor=)
curl -s 'localhost:8787/api/items?limit=30' -H 'Authorization: Bearer dev-token-change-me'
```

Errors are JSON: `{ "error": "<code>" }`.

### Enrichment

Every save is queued (`my-mind-enrich`). The consumer fetches links and quotes' source pages and fills in title, summary (the page's meta description), site name, readable text, a preview image copied into R2 (`items/<id>`), and tags the page publishes (`source = 'page'`). A link that points straight at an image or PDF is stored as that file. No AI is involved.

Items move from `pending` to `enriched` or `failed`. Network errors, 5xx and 429 are retried 3 times; after that the dead-letter queue (`my-mind-enrich-dlq`) marks the item `failed`. Re-run enrichment for any item:

```sh
curl -s -X POST localhost:8787/api/items/<id>/enrich -H 'Authorization: Bearer dev-token-change-me'
```

## Test

```sh
npm test            # Vitest inside workerd, with local D1/R2
npm run typecheck
```

After changing `wrangler.jsonc` bindings, run `npm run cf-typegen` to regenerate `worker-configuration.d.ts`.

## Deploy (later)

1. `npx wrangler login`
2. `npx wrangler d1 create my-mind` and paste the returned `database_id` into `wrangler.jsonc`.
3. `npx wrangler r2 bucket create my-mind-files`, `npx wrangler queues create my-mind-enrich`, and `npx wrangler queues create my-mind-enrich-dlq`
4. `npx wrangler d1 migrations apply my-mind --remote`
5. `npx wrangler secret put API_TOKEN` with a long random value (e.g. `openssl rand -hex 32`).
6. Set `ACCESS_TEAM_DOMAIN` (e.g. `https://myteam.cloudflareaccess.com`) and `ACCESS_AUD` (the Access application's audience tag) in `wrangler.jsonc` `vars`.
7. `npm run deploy`
8. In Cloudflare Zero Trust:
   - Create a self-hosted Access application for the Worker's hostname, allowing your email.
   - Create a second Access application for `<hostname>/api/*` with a **Bypass** policy, so Shortcut/extension requests with a bearer token reach the Worker.

The Worker itself enforces auth on `/api/*`: either `Authorization: Bearer <API_TOKEN>`, or a valid Access JWT (the `CF_Authorization` cookie from the browser, or the `Cf-Access-Jwt-Assertion` header).

After deploying, check the queue consumer's CPU time (Workers dashboard → my-mind → Metrics). The free plan allows 10 ms per invocation and local dev doesn't enforce it; if enrichment regularly gets close, items will fail and the fix is Workers Paid ($5/month).
