# Photo Studio

The Admin App owns the photoshoot queue and feedback. A separate worker makes
paid image calls outside Vercel's request limits. No new Vercel function is used.
Every generated image is 9:16, exported at 1080 × 1920, with 560 / 960 / 1400 px
WebP renditions. Product publication remains the existing manual workflow.

## Operator flow

Open **Photo Studio** from Home, or **Create a complete photoshoot** on a product.
Upload 1–12 images of one outfit. Optional view labels help when a back or sleeve
reference is hard to identify. Select complexion, adult age range, build,
background and mood. The look can be remembered on that device.

The worker studies all references and asks about unclear construction. Clarify
the detail, upload missing photos, or skip an unsupported non-front shot. Approve
the first front image before the remaining shots run. Automatic checking can miss
details, so owner approval is always required to save an image as accepted.

Use **Needs fixing** to describe a correction to one shot or the whole shoot.
Changing the front resets dependent shots so they use the new identity anchor.
Previous versions remain available. Review findings require an explicit owner
acknowledgement before a flagged image can be accepted.

**Save accepted photos to Stock** adds immutable product image rows hidden from
the website. Existing product images are never replaced. A standalone shoot
creates a draft product with price 0, which the operator sets before publication.
Saving again is idempotent. The public Website needs no changes for these stills.

## Deployment

1. Deploy the branch and verify the preview UI. Preview uses the production DB.
2. Merge only with owner authorization and wait for the production deployment.
3. Request fresh approval for `036_photoshoot_jobs.sql` against the exact
   production endpoint, then run `/api/migrate` once using the protected header.
   This migration creates the queue table and index only. No product backfill.
4. Verify the table and columns directly, not just migration tracking logs.
5. Configure and start the worker below. No worker service is installed by this PR.

Never run the production migration from the worker, tests, cron, or preview.
The UI displays a setup error until the migration is available.

## Worker configuration

Use Node 22+ and `npm ci`. On systems where global libvips causes sharp to build
from source, install with `SHARP_IGNORE_GLOBAL_LIBVIPS=1 npm ci` to use prebuilt
binaries. Keep worker configuration outside the repository, with owner-only file
permissions. Example variable names (no credential values):

```text
MERAKI_APP_URL
MERAKI_AGENT_KEY
OPENAI_API_KEY
MERAKI_VISION_MODEL
MERAKI_IMAGE_MODEL
MERAKI_SHOOT_OUTPUT
```

The existing `MERAKI_AGENT_KEY` is preferred over sharing Saima's PIN with a
worker. `MERAKI_ADMIN_PIN` is supported as an alternative. Credentials remain on
the worker machine and server, never in the browser or a downloaded shoot brief.
The worker defaults to `gpt-6.1-terra` for understanding/review and `gpt-image-2`
for images. Confirm account access and pricing before starting a paid trial.
Generation uses OpenAI image edits with original references and the accepted
front; it does not claim to reproduce this chat's built-in tool exactly.

```sh
node --env-file=/absolute/private/path/worker.env scripts/photoshoot-worker.mjs --once
node --env-file=/absolute/private/path/worker.env scripts/photoshoot-worker.mjs
```

`--once` processes one job through the next owner review point. The continuous
worker polls every 15 seconds and renews a ten-minute lease every minute. It can
run on the laptop or an always-on machine. Sleeping laptops stop processing.
Each shot has at most three automatic attempts per feedback round. Paid provider
requests are not blindly retried after a network error. Interrupted generation
requires explicit operator retry. Successful image files and raw provider output
are retained under `output/photoshoots/<job-id>/` by default.

The API claims jobs with revision compare-and-swap. Owner changes revoke the
worker lease. A stale result cannot replace newer feedback or owner approvals.
Review failures retain the generated candidate for manual review. A worker that
loses its lease stops rather than silently restarting the job.

## Prompting logic

`lib/photoshoot-core.mjs` is the shared source of format, six-shot planning,
analysis, generation, review, garment truth, model continuity, and feedback rules.
Original photos override generated references for garment construction. Accepted
front controls model identity and styling. Shot-specific composition varies the
camera position within the same setting. Missing rear evidence blocks a back
generation. Uncertain visual checks require owner review rather than claiming
that embroidery is exact.

## Chotay / other generators

**Download Chotay brief** exports references, analysis prompt, saved corrections,
next task, and six individual prompts. No credentials are included. This is a
handoff artifact, not an automatic ChatGPT Dot connection: no inbound Dot trigger
or image-generation tools have been verified in this environment.

A bot with the existing Meraki agent credential can use `/api/db` with
`table: "photoshoot_jobs"` and the same `claim`, `heartbeat`, `checkpoint`
protocol as `scripts/photoshoot-worker.mjs`. It must upload actual image files
through `/api/storage`, include display renditions, and pass owner review.
Alternatively, import an exact 9:16 output into its individual shot in the UI.
Imported images are explicitly marked unverified and require owner confirmation.

## Verification

```sh
npm run test:photoshoots
CHROMIUM_PATH=/usr/bin/chromium npm run test:photoshoots:browser
```

Tests use embedded PostgreSQL and local storage/provider fixtures, with no
production database, provider credentials or paid generation. The migration is
executed statement-by-statement twice to match the deployed runner's splitting
and verify idempotency. Chromium exercises mobile upload, persistence across
reload, worker execution, feedback, version history, approval and draft save.
Live provider quality, actual account/tool access, deployed metrics, and the
production schema still require deployment verification.

Server metrics: `photoshoot.operations`, `photoshoot.duration_ms`. They use the
existing Vercel metric helper and are a no-op where custom metrics are unsupported.
