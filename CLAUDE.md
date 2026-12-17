# CLAUDE.md

A course site with a small API behind it. The two halves deploy separately:

| Half | Where | Ships by |
|---|---|---|
| Docusaurus site | repo root | `git push origin main` → Cloudflare Pages rebuilds `programming.chanmeng.org` |
| Worker `ai-chat-worker` | `worker/` | `cd worker && npx wrangler deploy` — manual. See `worker/CLAUDE.md` |

The Worker has offline regression tests and a type check in `.github/workflows/worker-tests.yml`. Pushing to `main` deploys only the site. For API changes, follow the deployment order in `worker/CLAUDE.md`.

The site build runs on Cloudflare (Pages project `ai-programming-teaching-project`, Git integration through the "Cloudflare Workers and Pages" GitHub App, build `npm run build` → `build/`). A push builds only if GitHub's webhook reaches Cloudflare: on 2026-11-09 a push landed during a GitHub "Webhooks and Actions" incident and nothing deployed. If a pushed commit gets no "Cloudflare Pages" check on GitHub, check githubstatus.com, then retry from the Pages dashboard (or `POST /accounts/<id>/pages/projects/ai-programming-teaching-project/deployments` with form field `branch=main`), which builds `main` from GitHub. `wrangler pages deploy build` works too, but only from a clean tree at the pushed commit.

Only what the code cannot tell you is written here. Routes, bindings, scripts, components and tokens are in the files that define them.

## Verify

- **Frontend:** `npm run build` builds both locales and is the only gate. Never run two builds at once (`build/` is wiped at the start). A transient `ENOENT … __server/server.bundle.js` is an SSG race: `npm run clear`, then rebuild.
- **Grep-zero in `src/`:** `data-theme='dark'`, `--space-`, `#0f7173`, `#1ab0b2`, `#f05d5e`, `#25c2a0`, `homepage-wrapper`, and any non-`none` `box-shadow` except the music-pulse ring keyframe in `src/css/animations.css`.
- **Worker:** see `worker/CLAUDE.md`.

## Edge configuration outside the repo

The `chanmeng.org` zone has Cloudflare Speed Brain on, which answers any `Sec-Purpose: prefetch` request for an uncached file with a 503. Docusaurus prefetches route chunks that way, so every deploy produced a burst of console 503s. A request header transform rule on the zone removes `Sec-Purpose` for `programming.chanmeng.org` only. If prefetch 503s come back, check that rule still exists before looking at the site.

## Single sources of truth

| Fact | Lives in |
|---|---|
| Course versions | `versions.json`. The chat widget and the Worker's namespace allow-list both import it |
| API base URL | `src/config/api.js` (site), `worker/scripts/config.mjs` (Worker scripts) |
| Capstone awards and credentials | `src/data/awards.json`, read through `src/data/awards.js` |
| Design tokens and rules | `src/css/tokens.css`, explained in `DESIGN.md` |
| Components available in every MDX file | `src/theme/MDXComponents.js` |
| Global mounts (chat widget, music player) | `src/theme/Layout/index.js` |

Adding a course version also needs: a label in `docusaurus.config.js`, a `DOCS_SOURCES` row in `worker/scripts/seed-vectors.ts`, a Worker deploy, and a re-seed.

## Content

- `versioned_docs/version-<slug>/` is what the site publishes. `2026-technest` is served at `/docs/`, the others at `/docs/<slug>/`.
- There is no unversioned course content (`includeCurrentVersion: false`). `docs/` holds only showcase media.
- English is the default locale. Chinese lives in `i18n/zh-Hans/`.
- English has no `/en/` prefix. Google still knew `/en/...` URLs from an earlier config; `static/_redirects` 301s them, and also the `/zh-Hans/demos/*` and `/zh-Hans/pdfs/*` copies Docusaurus makes of `static/` (untranslated duplicates). New untranslated static folders need the same redirect.
- The TechNest videos page plays its recording from `media.chanmeng.org`, the R2 bucket `chanmeng-media` owned by the portfolio repo (`2d-portfolio`). That domain must stay up for it. Since 2026-12-06 a WAF rule in the `chanmeng.org` zone (`media-host-technest-only`, documented in `2d-portfolio/docs/infrastructure.md` §3) blocks every path on that domain except `/technest/*`, and any URL with a query string: upload new recordings under `technest/`, and link them without `?…`, or change that rule first.
- The chat assistant only knows what has been seeded. After editing course content: `cd worker && npx tsx scripts/seed-vectors.ts`.

## Search

- Google Search Console and Bing Webmaster each hold the `chanmeng.org` property, which covers this site. Their reviews (Google 2026-11-10, Bing 2026-11-28) and dashboard state are in `2d-portfolio/docs/infrastructure.md` §8.
- **Snippet rules Bing enforces:** a `<title>` under 70 characters (70 itself is flagged) and a meta description of at least ~100 characters. A blog post's `<title>` is `title_meta` (or `title`) + " | AI Programming"; `title_meta` changes only the `<title>`, never the H1 or URL. Every new doc or post needs a `description` written from its content: English 110–155 characters, zh-Hans 60–85 Chinese characters. Without one, Docusaurus uses the page's first line ("Gantt Chart", "Video"). Bing may still call the zh-Hans lengths short; a re-read is due around 2026-12-12.
- **Tag descriptions** in `blog/tags.yml` and `i18n/zh-Hans/docusaurus-plugin-content-blog/tags.yml` name the posts under each tag. Update them when a post gains or loses a tag.
- Theme pages that set no description (blog authors, tags index, search) get `site.description.fallback` from `src/theme/Layout/index.js`. `i18n/en/code.json` exists only to override the English archive description (`theme.blog.archive.description`, which is also the archive's visible subtitle).
- No `<meta name="keywords">` (removed 2026-11-28: Google ignores it, Bing reads stuffing there as spam), and no FAQPage or HowTo structured data (Google retired both rich results in 2026-05). The BlogPosting JSON-LD `keywords` stays.
- The instructor mark on `/` (`chan_logo_without_brand_black.svg`, `aria-hidden`) keeps `alt=""` on purpose, though Bing reports it as missing.
- `static/robots.txt` lists both locales' sitemaps and allows every crawler, AI crawlers included.
- After a deploy that adds or changes pages: `npm run indexnow`, which pings both sitemaps (key `static/<32-hex>.txt`). Bing has no rescan button; this is how changed pages get re-read.

## Frontend rules

Read `DESIGN.md` before touching any styling. The rules that get broken most:

- Light theme only. Dark mode was removed on purpose.
- No shadows, no gradients. Elevation is a white surface on cream with a hairline border.
- Green (`#8ed462`) is structural only, never text. Coral buttons take ink text, never white.
- Accent colours never signal state.
- `.mm-*` class names in `src/css/pages.css` are consumed by exact name. So are `.header-music-link` and its modifiers, which `MusicPlayer` binds to.

## i18n

- New UI string: `translate({ id, message })`, then `npm run write-translations -- --locale zh-Hans`, then translate the new entry in `i18n/zh-Hans/` by hand.
- `write-translations` reports some IDs as unused (`homepage.hero.welcome`, `feeds.table.content`, `theme.NotFound.p1`/`p2`). They are kept on purpose.
- Brand and programme names stay English. Capstone ranks are 冠军 / 亚军 / 季军.
- `/certificate/*` is English-only and does not use `translate()`: the credentials are issued in English.

## Capstone certificates

Runbook: `CAPSTONE_SHOWCASE.md`.

- The TECHNEST 2026 awards were frozen on 2026-08-06. Never derive rank from the API, and never edit `rank`, `tier`, `votes` or `certId`: each backs a public credential page that students link from LinkedIn.
- Never delete `/certificate/*`, `src/data/awards.*` or `static/img/certificates/`, even when the showcase itself is retired.
- Playwright is deliberately not in `package.json` (its browser download would run on every Pages build). `scripts/render-certificates.mjs` resolves a global install.
- No image model writes a name, an ID or a QR code. Models draw only the decorative plate; every fact is DOM composited on top.

## Secrets

`OPENAI_API_KEY` goes in `.env.local` for the image scripts. Worker secrets are set with `wrangler secret put`; local copies live in `worker/.dev.vars`. Neither file is committed.
