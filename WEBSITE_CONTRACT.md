# WEBSITE_CONTRACT.md — Admin App ↔ Public Website

The Admin App (this repo) and the public Website (a separate repo) share one Supabase database.
This file lists every interface where one side writes and the other reads.

A change to an interface or semantic contract documented here may require coordinated work in the
Website repo. Report any required Website-side change; never make it from this repo.

Ownership: **App** means this repo writes or defines it. **Website** means the Website repo owns it.

## 1. Product publication — App writes, Website reads
- `products.website_status`: `draft` | `published` | `hidden`. `products.website_availability` and
  `products.website_published_at` sit alongside it.
- `products.website_availability`: `ready_now` | `made_to_order` | `both`. The Website shows `both` as
  `made_to_order` while no size is in stock, which is what the App tells Saima when she publishes it.
  - `ready_now` is published as `sold_out` when sizes are recorded and every one is 0, or when no sizes are
    recorded and `products.status` is `sold`. It is worked out, never stored. Recorded sizes always decide over
    the status. The Website reads `status` for this only and never publishes it.
  - A sold-out piece stays public, can still be asked about, is left out of the Ready now list and shows no
    delivery note. App: `websiteShownAvailability()`. Website: `publicAvailability()`.
    Both test against the same `availability-cases.json`. Change both copies together.
- Optional text such as `products.fulfillment_note` and the contact fields on `website_settings` is null when
  removed. The App can only write that null for columns listed in `CLEARABLE_COLUMNS` in `api/db.js`.
- `products.is_archived = true` means never public.
- `products.price` (INTEGER, whole dollars) is the canonical regular price. The name is stable.
- `products.sku` (`MRK-<type>-[<season>]<yy>-NNN`) is the product's identity for the Website's Meta pixel,
  the AI shopping feed (`content_ids`) and `inquiry_items.product_sku`. The App allocates it and never
  changes it after first publish. Photo Studio upgrades only never-published drafts' old `AI-…` placeholders.
- Images: `product_images` (bucket `product-images`) with `show_on_website`, `is_primary`,
  `sort_order`, and `variants` keyed by longest side (`"560"`, `"960"`, `"1400"` →
  `{ storage_key, public_url, width, height }`). `width`/`height` are the copy's real pixels, and are absent on
  copies made before they were recorded, including older photo shoots. A copy is WebP or JPEG, so read the URL, never
  assume an extension. A size is absent when the master was no larger than it.
- **Rule:** Sale status or any other feature must never make a non-public product visible.
  Apply public eligibility first.

## 2. Collections, edits and slugs — App writes, Website reads
- `collections.show_on_website` and `product_collections.show_on_website` govern public exposure.
  `product_collections` is the relational truth. `products.collection_names` is a legacy mirror.
  - The Website uses the mirror only for a piece with no `product_collections` rows. `products.collection_name`
    is older still and counts only when no `collection_names` array is stored: beside an empty array it can name
    a collection the piece has left. The App's `getProductCollections()` applies the same rule.
  - Archiving a collection in the App also turns its `show_on_website` off. Its pieces stay public and a sale on it
    carries on. Restoring leaves it hidden. Collections archived before this change were left as they were.
  - Collections have no slug column. The Website derives the address from `collections.name`, so **renaming a
    collection changes its address and old links to it stop working.** Settings refer to it by id and survive.
- `products.slug` is the canonical product URL segment.
  - `product_slug_aliases` holds retired slugs, which the Website resolves to the canonical product.
  - Slugs, once published, must keep resolving.
- `curated_edits` (`title`, unique `slug`, `subtitle`, `show_on_website`) plus
  `curated_edit_products`. Titles may repeat; slugs are unique.

## 3. Sales — App writes, both resolve
Tables (App-owned, migrations 034/035):

`sales`
- `id`, `name` (**internal only — never shown to customers, not unique, not identity**)
- `public_heading`, `public_subheading` (customer-facing, may be `''`)
- `enabled`, `scope_type` (`sitewide` | `collections` | `products`)
- `default_discount_percent`, `priority`
- `starts_on` / `ends_on` (`DATE`, inclusive, sentinels `'-infinity'` / `'infinity'`)

`sale_collections`
- `sale_id`, `collection_id`

`sale_products`
- `sale_id`, `product_id`, `pricing_mode` (`default` | `percent` | `sale_price` | `exclude`)
- `discount_percent`, `sale_price`, `regular_price_snapshot`

No column is nullable.

**Active:** `enabled` AND `starts_on <= today <= ends_on`, where today is the America/New_York
calendar date and the sentinels mean unbounded. Nothing else affects activation.

**Coverage**
- sitewide = every non-archived product
- collections = products in any linked collection
- products = products with a row

A row in a sitewide or collections sale is an override, not membership. A row alone never means
"on sale", so check scope.

**Price for an active sale:** `regular = products.price`.
- percent / default → `salePrice = floor(regular × (100 − pct) / 100)`
- sale_price → `pct = floor((regular − salePrice) × 100 / regular)`. Multiply before dividing: the other
  order loses a point to floating point on some exact percents ($50 → $21 is 58%, not 57%).

The offer is valid only if `0 < pct < 100` and `1 ≤ salePrice < regular`.

**Precedence:** specificity (products > collections > sitewide), then `priority` DESC, then the lowest
`salePrice`, then the lowest sale `id` (not a rule, only so both sides pick the same one). Exactly one winner. **Never stack.**

**Ended sales** are history only.
- Read `discount_percent` / `sale_price` as stored, with `regular = regular_price_snapshot`
  (falling back to `products.price` if 0).
- `regular_price_snapshot` is never a current price.

**Deletion** is a hard cascade with no tombstone. Deleted sales must not surface anywhere.

**Resolved shape** (per product, computed server-side by the Website):

  `{ regularPrice, salePrice, discountPercent, isOnSale, saleId, salePublicHeading, salePublicSubheading }`

- Both repos implement these rules (App: `productPricing()` / `resolveProductSale()`).
  **A rule change in one requires the same change in the other.**
- Both repos test their own code against one shared file of cases: `tests/fixtures/sale-price-cases.json` here,
  `test/fixtures/sale-price-cases.json` there. The two copies are identical. Change them together.
- Use one resolver everywhere on the Website. Don't build a second pricing path.

## 4. Sale presentation — Website owns, App supplies creative
- `#/sale` (Website) lists every publicly visible product whose resolved `isOnSale === true`.
  It isn't per-sale.
- The **SALE** nav item shows only while at least one public product is on sale. The App has no
  configuration for it.
- The discount line is derived by the Website from the final resolved `discountPercent` values:
  all equal → `X% OFF`; varied → `UP TO {max}% OFF`. **It is never stored.**

## 5. homepage_config — App writes, Website reads
Location: `website_settings.homepage_config` (JSONB, single row). It is saved whole, so the App reads it again
just before every save, and never saves when it could not be read.

- `campaigns[]`: canonical list of campaigns.
  - Fields: `id`, `show`, `heading`, `subheading`, media fields, `media_crop_mobile`,
    `media_crop_desktop`, `theme`, `show_cta`, `cta_label`, `cta_destination_type`
    (`none` | `collection` | `curated_edit` | `view_all`), `cta_destination_ref` (UUID for
    `collection` / `curated_edit`).
  - `media_width`, `media_height` (the picture's real pixels) and `media_variants`, keyed by longest side
    (`"560"`, `"960"`, `"1400"` → `{ public_url, width, height }`, WebP or JPEG). Pictures only. Null and `{}`
    for a video and for a picture added before copies were made. A size the picture was no larger than is absent.
- `campaign`: **compatibility mirror** of `campaigns[0]` (or `{ show: false }`), rewritten on every save.
  - The Website reads `campaigns[]` and uses this key only when that list is empty or missing.
  - Removing it needs the Website's fallback removed first.
  - Adding a new destination type is a coordinated change.
- `sale_campaign`: one reusable Sale Edit creative.
  - Fields: `show`, `heading`, `subheading`, `media_type`, `media_url`, `media_poster_url`,
    `media_width`, `media_height`, `media_variants` (as for campaigns),
    `media_crop_mobile`, `media_crop_desktop`, `theme`, `show_cta`, `cta_label`.
  - No destination (always `#/sale`), no sale reference, no discount copy.
  - Render only when `show === true` AND at least one public product is on sale.
  - Heading falls back to "The Sale Edit" and the button label to "Shop Sale".
  - An absent key means `show: false`.
- `featured_edit`, `new_arrivals`: existing sections.
- `new_arrivals_selection` decides which pieces New Arrivals shows: `included_ids` minus `excluded_ids`, published
  pieces only. The order of the ids means nothing; both sides show newest `website_published_at` first.
  - `new_arrivals.exclude_featured` leaves out pieces the Featured Edit is showing.
  - `new_arrivals.count` applies only when there is no selection, so the App no longer offers it.
- `website_settings.featured_product_id` is not shown by the Website and no App screen sets it.
- `section_order`: array drawn from `campaign`, `sale_campaign`, `featured_edit`, `new_arrivals`.
  Render in order, skipping sections whose conditions aren't met.
  Unknown keys must be ignored safely.

## 6. Inquiries — Website owns schema and writes, App reads
- Tables `inquiries` and `inquiry_items` are defined and written by the Website
  (submission via its `create_website_inquiry` RPC).
- The App reads them through `/api/inquiries` (newest 300, PIN-gated) and writes only
  `inquiries.status` (`new` | `contacted` | `closed`).
- `inquiry_items` snapshots, immutable per item and written at submission:

| row type | `price_snapshot` | `regular_price_snapshot` | `discount_percent_snapshot` | `sale_id_snapshot` | `sale_name_snapshot` |
|---|---|---|---|---|---|
| legacy | quoted price | NULL | NULL | NULL | NULL |
| full price | regular | = regular | 0 | NULL | NULL |
| sale | effective sale price | regular at submission | resolver discount shown | winning sale UUID (no FK) | internal sale name |

- Legacy rows (both regular and discount NULL) must never be presented as discounted.
- There is no FK between inquiries and sales. Deleting a sale never affects inquiries.
- Adding an item column the App should display is a two-step change:
  1. the Website migrates and writes the column
  2. then the App adds it to `ITEM_COLS`

  Adding it to `ITEM_COLS` first breaks the App's inbox.

## 7. Leads
- `signup.html` (served from this repo) posts to `/api/leads`.
  It updates the earlier signup with the same number (however it is typed) and `source_event`, else adds one.
  Without the PIN the reply repeats only what was sent, plus the `id`. Notes, `source` and `exhibition_id` are
  taken only with the PIN, and a name or email that a public signup replaces is kept in the notes.
