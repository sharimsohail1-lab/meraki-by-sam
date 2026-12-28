# AGENTS.md — Meraki by Saima · Admin App

This file is the primary source of instructions for working on this repository, for every AI coding
agent (Claude Code, Codex, Cursor, Copilot, Gemini and others). `CLAUDE.md` and `GEMINI.md` are
symlinks to it, so there is one copy to maintain. Edit `AGENTS.md`, never the symlinks.

Where older documents (`ARCHITECTURE.md`, `MERAKI_PROJECT_BRIEF.md`, `PRODUCT.md`, `TASKS.md`,
pipeline notes) disagree with this file or with the current code, this file and the code win.
Those documents are history.

## What this is
This is the private **Admin App** (a mobile-first PWA) for Saima, who sells Pakistani clothing at
NJ/NY exhibitions and online. It has one non-technical operator. It is not a SaaS product.

The public storefront (merakibysaima.com) is a **separate Website repository** that shares this
project's Supabase database.
- **Never modify the Website repository from here.**
- If an App change needs a Website change, say so explicitly and describe the required Website-side
  change in terms of the contract. See `WEBSITE_CONTRACT.md`, and update it whenever a
  cross-repo interface changes.

## Stack
- `index.html` — the whole app. Vanilla JS, no build step, no framework, direct DOM manipulation.
- `signup.html` — the public lead-capture form (posts to `/api/leads`).
- `api/*.js` — Vercel serverless functions (ESM, `export default`). No CORS headers: only the App's own
  pages call them, and another website must not be able to.
  - **The Vercel Hobby plan allows 12 functions and 11 exist. Don't add one without explicit approval.**
- Supabase Postgres. Only the server's key may read or write: a migration that adds a table must also
  `ENABLE ROW LEVEL SECURITY` on it (a test fails until it does).
  - The service key is used server-side only; the browser never talks to Supabase directly.
  - Generic data goes through `/api/db`. Inquiries go through `/api/inquiries`, and AI calls
    through `/api/claude`, `/api/ideogram` and `/api/fashn`.
- Access control: `await denyAdmin(req)` (`lib/require-admin.js`) comes first in every function, and **fails closed**
  when the PIN (`MERAKI_ADMIN_PIN`) isn't configured. The public signup (`POST /api/leads`) needs no PIN.
  - `/api/admin-auth` swaps the PIN for a device token, which the phone keeps and sends as `x-meraki-pin`. Changing
    the PIN and redeploying signs every device out.
  - The PIN itself also works in that header, for scripts. Tries are counted in `settings` (`pin_try:` rows) and
    run out. Tokens are never counted, so nobody else's tries can lock Saima out.
- `.vercelignore` keeps documents, scripts and tests off the public site. Never add `lib/` or `migrations/` to it.
- Vercel auto-deploys `main`, and every branch gets a preview deployment.
  **Preview deployments use the production database.**
- Env var names: `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `ANTHROPIC_API_KEY`, `IDEOGRAM_API_KEY`,
  `FASHN_API_KEY`, `MIGRATION_SECRET`, `MERAKI_ADMIN_PIN`. Never put values in code or docs.

## Working agreement
- **Fresh-agent onboarding:** For the first several tasks in a new agent environment, do not implement
  immediately. First inspect all code, configuration, data contracts, and documentation relevant to the
  requested change; trace affected dependencies and cross-repository implications; then report findings,
  proposed implementation, risks, and anything not verified. Stop and wait for owner approval before
  editing. Keep the audit proportional to the task rather than re-reading the entire repository. This
  temporary approval gate can be removed once the owner is satisfied that the new agent reliably
  understands the project.
- **Audit first.** For non-trivial work, report findings and a recommendation before implementing.
  If asked for an audit or opinion only, don't change code.
- Branch fresh from the latest `main` for each task and open a PR.
  **Never merge unless the user explicitly says to.**
- **One PR per chat.** Follow-up work in the same chat (fixes, tweaks, things found while testing)
  goes onto that chat's open PR branch. Don't open another PR unless the user says to.
  - If the chat's PR is already merged, ask before opening a new one.
  - This rule overrides "One logical change per PR" below within a single chat.
- Include the Vercel preview URL with every PR (it's on the PR's Vercel status/comment).
- Number report sections to match the numbering of the request. State plainly what was not verified.
- One logical change per PR. No broad rewrites. No features that need Saima to maintain data by hand.
- Decision filter:
  1. Does it reduce Saima's work?
  2. Does it reduce thinking or typing?
  3. Does it fit an existing workflow?
  If not, redesign.
- Comments explain a non-obvious *why* only. Match the surrounding style.

## /api/db (generic CRUD proxy) — read `api/db.js` before using a new table
- `stripNulls()` runs on **insert and update**, so a null is dropped and the old value stays, with no error.
  A nullable column can be cleared on update only if it is listed in `CLEARABLE_COLUMNS`. New clearable fields
  should be `NOT NULL` with a meaningful sentinel (`''`, `0`, `'-infinity'`, `'infinity'`).
- `reads: [{ table, columns, filter }, …]` answers up to 20 selects in one request, each with its own data or error.
  In the App, wrap them in `dbTogether(() => [db('select', …), …])`. Keep a table with large rows out of it.
- insert takes one row or a list, and delete takes one id or a list. upsert matches on `id` (`key` in `settings`) and
  needs whole rows. Use these instead of a request per row.
- update and delete match on `id` **only** and ignore `filter`.
  - Join tables need a surrogate `id UUID PRIMARY KEY` plus a `UNIQUE INDEX` on the pair
    (see `product_collections`, `sale_products`).
  - Never use a composite primary key.
- **Never write `size_inventory` straight from what is on screen.** In the App use `changeStock()`, on the server
  `changeStock()` in `lib/stock.js`. Both write only if the stock is still what was read (`expect` on an update; 409
  `STOCK_CHANGED` otherwise), so two phones cannot sell the same piece. Void an exhibition sale only through
  `_voidAndReturn()`, which works once per sale.
- Prices, costs and stock counts below zero are refused here (`MONEY_COLUMNS`). List a new money column there.
- It reaches only the tables in `TABLES`. Add a new table there. Never add `inquiries` or `migrations`.
- `ALLOWED_COLUMNS_BY_TABLE` validates **select** columns only. Register every new table/column there,
  or selects naming it are rejected. Inserts aren't checked there; Postgres rejects bad columns instead.
- Errors carry the Postgres SQLSTATE in `e.code` (e.g. `23505`). Branch on the code, not the message text.

## Migrations — /api/migrate (the most frequent source of production incidents)
- The runner splits each file on `;`. **No DO blocks, no function bodies, and no semicolons inside
  comments.** Every statement must stand alone.
  - Three legacy migrations (001, 009, 011) violate this. They have run already; leave them alone.
- A filename is recorded once and **skipped forever**.
  - **Never edit a migration that may have run anywhere** — preview deploys hit the production database.
  - Fix a shipped migration with a new numbered follow-up (035 repairs an early build of 034).
- The runner reads SQL from the **deployed bundle**. Rollout order:
  1. merge
  2. wait for the production deploy
  3. `POST /api/migrate` with header `x-meraki-agent-key` or `x-meraki-pin` (or `x-migration-secret`, when
     `MIGRATION_SECRET` is set). Every other request is refused, dry runs included
  4. read the log
  5. hard-refresh the app
- Write idempotent migrations (`IF NOT EXISTS`, guarded `UPDATE`s, `DROP INDEX IF EXISTS` before
  recreating a renamed-column index). Validate against real Postgres where possible.
- A log line saying `skipped (already run)` does not prove the schema matches the code.
  The Sales screen's **Check database** diagnostic queries the live schema directly.
- Production migrations require a fresh, one-time owner approval for the exact rollout.
  After the change is merged and the production deploy is confirmed, show the owner the
  pending migration filenames, their purpose and risks, and the exact production target.
  Ask: "Run these production migrations now?" Treat an explicit "OK" or the one-time
  approval button for that request as authorization to run `/api/migrate` once. Do not
  treat earlier approval to edit, merge, or deploy as migration approval.
- If a credential for the endpoint or a trusted approval channel is unavailable, stop and ask the
  owner to run the migration. Never expose the credential in chat, logs, URLs, or code. After
  running, report the endpoint's per-file log and verify the live schema. Any retry
  requires a new approval. Never run production migrations from cron or unattended tasks.

## Field-name contracts
- Production columns and JSON keys read by the Website are contracts. **Don't rename them.**
  This includes `products.price`, ids, publication/archive fields, image fields, slugs, and
  `homepage_config` keys.
- Change additively. Only fields that exist solely on an unreleased branch may be renamed before
  their migration ships.

## Domain rules not obvious from the code

### Pricing
- `products.price` (INTEGER, whole dollars) is the **only** canonical regular price.
- Never introduce `regular_price` / `base_price` / `list_price`.

### Sales
Tables: `sales`, `sale_collections`, `sale_products`.
- Sales own pricing only.
  - `scope_type`: `sitewide` | `collections` | `products`.
  - Row `pricing_mode`: `default` | `percent` | `sale_price` | `exclude`.
- Precedence: scope specificity (products > collections > sitewide), then `priority` DESC,
  then the lowest final price, then the lowest sale id. **Discounts never stack.**
- The Website resolves prices with its own code. Both repos test against the same
  `sale-price-cases.json` (`npm run test:sales`). Change both copies together.
- **Floor always**: whole dollars and whole percents. Both the price and the percent are stored,
  because floor rounding is lossy.
- Scheduling is `DATE` (`starts_on`/`ends_on`, both inclusive, `'-infinity'`/`'infinity'` sentinels).
  "Today" is `businessToday()` (America/New_York). Never compare timestamps.
- Active = `enabled && starts_on <= today <= ends_on`. Nothing depends on the app being opened.
- **Saving a sale** materializes and restates its participant rows, including
  `regular_price_snapshot`. Only rows whose values changed are written.
- **Ended sales** are read-only and read from their own rows — never recomputed from the
  current `products.price`.
- Collection-membership edits reconcile scoped sales through `saveProductCollections()`,
  the single membership writer.
  - Auto-created `default` rows are removed.
  - Explicit overrides stay as dormant rows.
- Delete is a hard cascade. No schedulers, boot sweeps or freeze state.
- Saving a sale never touches `homepage_config`. The sale editor has no homepage controls.

### Collections
- `collections` + `product_collections` are the truth.
- `products.collection_names` (JSON) and `collection_name` are legacy mirrors, kept in sync by
  `saveProductCollections()`.
- Read membership with `getProductCollections()`, never from `collection_name` directly: it can be stale.
- Archiving a collection also turns off its `show_on_website`. Restoring never turns it back on.

### Images
- `product_images` rows live in Storage bucket `product-images`, with `variants` at
  560 / 960 / 1400 px (longest side), made in the browser at upload: WebP, or JPEG from Safari.
- Thumbnails use 560 (`smallImageSrc()`, `productImageSrc()`) and detail views 960 (`largeImageSrc()`). Both fall back
  to the original for a photo without copies. Never load masters for small renders.

### Photo shoots
- **The shoot record lives on the owner's computer**, not in the App: `scripts/shoot-store.mjs`, used through
  `photoshoot-assist.mjs`. The App is used only for `save-stock` (`scripts/shoot-stock.mjs`), `create --product` and
  `finish`. This was the owner's decision on 2026-12-25: he works in T3 and nobody opened the page.
- When a shoot is over, `finish` keeps only the garment photos, finished photos and videos (owner's rule).
- Generation runs through the **T3 webhook**, which wakes a scheduled T3 task that
  uses Codex's built-in image generation. Every image uses the owner's Codex
  subscription limits. There is no image-generation API or API key. Don't propose
  one. See the "Live setup" section of `PHOTOSHOOTS.md`. Photo rules are in
  `PHOTO_GENERATION.md`.
- Don't use Gemini for photos. The owner's Gemini weekly limits are reserved for video.
- **Every outfit follows `PHOTO_WORKFLOW.md`.** A chat that starts with "New outfit from Mama: <name>"
  (with or without attached photos) runs its steps 1–2 and then hands over. Mama chooses the
  background and mood before the first photo. Her replies are picked up by a local watcher and the
  "Mama replied" T3 task. Mama reviews on WhatsApp and her explicit approval
  counts. Use only the verified chat through `scripts/whatsapp-review.mjs`, then save to Stock and to
  the local folder.
- After every photo is approved, the "Mama replied" task makes two Gemini videos with `scripts/gemini-video.mjs`
  (prompts in `video-prompts/`), one at a time, watches them, sends them to Mama without asking her to choose, and
  prepares the email folder that Sharim sends to Saima (`PHOTO_WORKFLOW.md` steps 8–9). Check for a render already
  running before submitting a video, and read Gemini's own chat after any failure before sending again. Stock holds photos only, so videos stay in the local folder.
- **Always ask Mama the price before a shoot is finished** (`whatsapp-review.mjs ask-price`, step 10), then
  save her answer, and the fabric if you were told it, with `photoshoot-assist.mjs set-details`. Never guess either.
  Sharim publishes. `finish` refuses while the Stock price is 0.
- Only photo generation needs the Codex plan. Run everything else on a model with its own plan, or in a
  local script (`PHOTO_WORKFLOW.md` → "Models and usage"). The generator runs on Codex GPT-6.2 Sol, low
  effort, in its own thread, and sends its own photos to Mama. Outfit chats and "Mama replied" run
  on Claude Opus 5.6, and the "no reply / stuck photo" notice on Claude Haiku.
- **Never do build or troubleshooting work in a long-running Codex chat.** Each return re-reads the whole
  history against the Codex limit that image generation needs. Use Claude Code or a fresh chat.
- Sharim steps in only in the "Mama replied" thread. His message is final: record it at once with `approve`,
  or `feedback … --category Sharim`, and never ask Mama again about what he decided.
- The Photo Studio page (`photoshoots.html`), its API and the `photoshoot_jobs` table are unused. They stay only until one
  real outfit has gone through the local record, then the page and API are removed. Keep the table and old photos.
- **Strict rule: WhatsApp messages go only to Mama US.** The recipient allowlist is root-owned
  (`/etc/meraki-photo-studio/whatsapp-recipient.json`). Messaging anyone else needs the owner's sudo
  password. Never bypass this with other scripts, browsers or profiles.

### Inquiries
- The Website owns the `inquiries` / `inquiry_items` schema.
- The App reads them only through `/api/inquiries`, and changes only `status`.
  **Never add inquiries to `/api/db`.**
- The list returns only the newest 300 rows. Any count over a date range must prove coverage,
  or say it isn't available.
- Item snapshot columns are authoritative for display. Semantics are in `WEBSITE_CONTRACT.md`.

### Homepage
Stored in `website_settings.homepage_config` (JSONB).
- `campaigns[]` is canonical and **is what the live site reads**. Every save also mirrors `campaigns[0]` into the
  singular `campaign` key, the site's fallback. Anything placed in `campaigns[]` can become the live hero.
- It is one document, saved whole. Write it only through the existing savers, which read it again first
  (`freshHomepageConfig()`). `websiteSettings` is null when the read failed: never treat that as "nothing saved yet".
- `sale_campaign` is one reusable "Sale Edit" creative. It's a sibling key, never inside
  `campaigns[]`, and it stores creative only.
- Never store derived discount copy (for example "UP TO 40% OFF").

## UI pitfalls
- Icons come from `assets/icons.css`, which holds only the Tabler icons the App uses. After using a new one, run
  `npm run icons`. A test fails until you do.
- `.catalog-overlay` screens (Sales, catalog builder) sit at z-index 2000 and are opaque.
  - A sheet opened from one needs the `.over-fullscreen` class (2100).
  - `.toast` sits at 2600.
  - Anything lower renders invisibly behind the screen that opened it.
- Pass dynamic strings to inline `onclick` by index: `window._arr[i]`.
  Never `JSON.stringify` into the attribute.
- Destructive confirmations use the app's bottom-sheet pattern, not `confirm()`.
- Save failures must display the backend's reason on screen. Never fail silently.

## Environment
- Cloud sessions may be unable to reach Vercel, Supabase or the live site.
  If production can't be verified, say so and give the user exact steps to check.
- **Run `npm test` and `npm run test:browser` before every push** (about 25 and 90 seconds). GitHub runs both on
  every PR and on `main` (`.github/workflows/checks.yml`). They need no account, secret or live service.
  - `tests/support/meraki.mjs` starts the real page, `api/` handlers and migrations on an in-memory Postgres.
    Use it to check a change in a browser instead of a preview.
  - Every test takes a free port and its own temporary folder and database, so several agents can run them at once.
  - When a rule changes on purpose, change its test in the same PR. Never weaken one just to get a green check.
  - Not run on GitHub: `test:photoshoots:browser` (the unused Photo Studio page) and `test:photoshoots:chatgpt`.
- `npm run test:website-data` runs the real page and `api/db.js` over embedded Postgres. Set `WEBSITE_REPO` to a
  Website checkout to have that repo's own code read the result back.

## Deliberately not done — don't re-propose unless asked
- Per-sale homepage campaigns, `linked_sale_id`, or curated edits generated from a sale.
  There is one generic Sale Edit.
- Stored discount or promo copy in config.
- A foreign key from any historical/snapshot field to `sales` (sales are hard-deleted).
- Product-linked inquiry analytics (needs per-inquiry fetches or a wider endpoint).
- Backfilling historical prices from the current `products.price`.

## Accounts
Read `ACCOUNTS.md` before any GitHub, Vercel or other service command. It records which account this project uses.
