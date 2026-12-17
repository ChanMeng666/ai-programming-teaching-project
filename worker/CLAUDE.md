# worker/ — `ai-chat-worker`

The API behind the chat widget, the message board and the capstone showcase. Routes are the router in `src/index.ts`; bindings are in `wrangler.toml`.

## First release of the transactional Worker

1. Configure a dedicated `CURSOR_SIGNING_KEY` secret with at least 32 random bytes encoded as text. Keep it separate from Notion credentials. Without the key the board read route returns 503. Rotation invalidates outstanding cursors. The site reloads the first page on a stale cursor.
2. Verify the account's actual Durable Object migration history before release. The first migration in this checkout creates both SQLite classes in one step. If a class has already shipped, preserve its applied migration and give additions a new, unique tag.
3. Pause live reaction writes at the edge before cutover. Wait for in-flight writes and KV propagation, then record and securely back up the per-slug KV totals. Verify the snapshot is stable. Do not use the frozen awards as live totals.
4. Release the Worker before the site. The new Worker accepts both request shapes. The old Worker requires the removed browser ID. Avoid simultaneous KV and Durable Object writers. Each project's first read or change imports its historical total once. Compare every published count to the snapshot before resuming writes. Retain KV for hidden projects that may return later.
5. If verification fails, keep writes paused and investigate. After any new reactions, reverting to a KV writer would hide them. Recover with a compatible Worker using the same Durable Object namespace and cohort. Reconcile the two stores before any change of authority. Never delete or reset the object to retry an import.

## Deploy

```bash
cd worker && npx wrangler deploy
```

- Manual only. Pushing to `main` does not ship this directory.
- Always run wrangler from `worker/`. From the repo root it finds no config and publishes an empty Worker named `ai-programming-teaching-project`.
- The only entrypoint is `https://programming-api.chanmeng.org`. `workers_dev` stays `false`: Cloudflare never evaluates WAF rules for `*.workers.dev`, so turning it on would bypass the edge rate limit.

## Verify

Run `npm ci --ignore-scripts`, `npm run typecheck` and `npm test` from `worker/` with Node 24. The tests use local Miniflare storage, simulated AI and Notion, and no real credentials. They do not load `.dev.vars`.

The separate `node scripts/smoke-test.mjs` and `node scripts/namespace-test.mjs` use production and consume chat quota. Reserve them for post-release checks.

## Rate limiting

Two independent layers.

**Edge (WAF).** Rule `api-agent-flood-guard`: 20 POST per 10s per IP on `/api/chat`, block for 10s. The zone is on the Free plan, which allows one rate limiting rule, and that slot is shared with `archcanvas.chanmeng.org/api/agent` and, since 2026-12-06, the portfolio's `POST chanmeng.org/api/newsletter/{subscribe,unsubscribe}` (all clauses joined with `or`; the list is in `2d-portfolio/docs/infrastructure.md` §3). The threshold cannot be tuned for chat alone, and editing the rule must keep the other clauses. A blocked request returns `error code: 1015` as plain text with no CORS headers, so a browser reports it as a CORS failure.

**In-Worker.** Each quota uses the last hour of accepted work for a Cloudflare source address. Missing source attribution is rejected on protected requests.

- `RateLimiter` reserves capacity before calling AI (30 messages, 4,000 characters each) or submitting messages to Notion (5). Failed upstream calls still cost capacity.
- Message pages and published project lists have independent budgets of 60 cache misses each. Page hits are free. Identical in-flight queries can share results within one isolate. Provider errors are cached for 30 seconds. Only Worker-signed cursors from today or yesterday (UTC) are accepted for the same database and page size.
- `CapstoneVoteState` charges up to 30 actual changes across all projects in one transaction with the count and reaction. Repeated operations with the same outcome do not consume this budget.

CORS is a browser control, not abuse protection. `curl` ignores it; the rate limits are what stop abuse.

## Data

- Notion is the datastore for messages and capstone projects. A message is created as `待审核` and appears only after someone sets it to `已通过` in Notion.
- `CAPSTONE_VOTES` is a read-only archive of legacy totals. The SQLite-backed object owns live counts. See `../CAPSTONE_SHOWCASE.md` for the baseline and source identity rules.
- Use the Cache API for public response caching. Keep throttling and application writes out of the legacy KV namespace.
- Required secrets include `CURSOR_SIGNING_KEY`, `NOTION_TOKEN`, `NOTION_DATABASE_ID`, `NOTION_CAPSTONE_DATABASE_ID`, `CAPSTONE_ADMIN_TOKEN`, `SEED_TOKEN` and `SETUP_SECRET`. Seed routes take a token in the `X-Seed-Token` header. Setup and admin routes use the JSON body.

## Retrieval

- Embeddings are 768-dimensional (`@cf/baai/bge-base-en-v1.5`) and must match the `docs-index` Vectorize index.
- Namespaces are `blog` and one per entry in the repo's `versions.json`. `scripts/seed-vectors.ts` writes them from its own `DOCS_SOURCES` table, so a new course version needs a row there too.
- Seeding is incremental: chunk IDs are content hashes, tracked in `scripts/.seeded-ids.json` (gitignored, so it exists only on the machine that last seeded). Without it the script re-embeds everything and cannot delete what it no longer produces; clear leftovers with `wrangler vectorize list-vectors` / `delete-vectors docs-index`.
- `npx tsx scripts/seed-vectors.ts --dry-run` prints chunk counts per namespace and sends nothing. `SEED_TOKEN` is read from the environment; the local copy is in `.dev.vars`.

## When it breaks

- For chat errors, check model availability first. Cloudflare [retired the Llama 3.1 8B FP8 model on 2026-11-20](https://developers.cloudflare.com/changelog/post/2026-11-05-planned-model-deprecations/) with error 5028. Llama 3.3 70B FP8 Fast retains the SSE `response` field used by both the widget and session storage. Check live output and quota consumption when switching models. Local tests mock the provider.
- `error code: 1042`: something is calling the retired `workers.dev` URL.
- `npx wrangler tail` shows live logs. A request blocked by the WAF never appears there.
- Chat loses its history between turns: check that `Access-Control-Expose-Headers: X-Session-Id` is still sent. The smoke test cannot catch this, because Node does not filter CORS headers.
