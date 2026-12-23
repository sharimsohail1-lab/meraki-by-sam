# Photo Studio

The Admin App owns the photoshoot queue and feedback. Deployments configured with
a T3 webhook send assisted shoots to Codex for generation and return each image
to Photo Studio for review. A manual handoff is available on deployments without
the webhook. The API worker remains available for older API-mode shoots.
Every generated image is 9:16, exported at 1080 × 1920, with 560 / 960 / 1400 px
WebP renditions. Product publication remains the existing manual workflow.

**Live setup:** generation runs only through the T3 webhook. No image-generation
API is used, no API key is configured, and the API worker is not part of the
live flow.

1. A saved Photo Studio change POSTs `photoshoot.ready` to `MERAKI_T3_WEBHOOK_URL`.
2. That wakes the T3 scheduled task **"Meraki Photo Studio front photo"**. It
   runs on Codex GPT-6.2 Sol, low effort, in its own chat ("Meraki Photo Studio —
   generator"), with a fresh session each time. Never bind it to a working chat:
   it takes that chat's model, effort and history.
3. The task reads `pending-t3` first and ends in one line if nothing is waiting.
   Otherwise it generates the image with Codex's built-in image generation and
   returns it through `photoshoot-assist.mjs return`.
4. It then runs `whatsapp-review.mjs send <shoot>` once to send the photo to Mama
   on WhatsApp. That is its only WhatsApp command, and the script enforces the
   recipient allowlist and never resends. Her replies are picked up by a local
   watcher and applied by the "Mama replied" T3 task (Claude Sonnet). The full
   intake → review → Stock → local folder → videos → email procedure is in
   `PHOTO_WORKFLOW.md`.
5. Webhooks for the same shoot within a few minutes are merged into one run
   (T3 coalesce key `shootId`). The local timer re-sends a stalled webhook once
   after 20 minutes and alerts Sharim after 45 (`stuckChecks` in
   `photoshoot-assist.mjs`).

Videos are made afterwards in the Gemini web app by `scripts/gemini-video.mjs`,
from the finalized photos. Gemini never makes photos.

Every generated image and correction counts against the owner's **Codex
subscription limits**, and so does the agent work around it (reading files and
inspecting references). Keep that task on image generation and its one `send`.
Reply handling, finalize, videos and email run in the "Mama replied" task on
Claude (see `PHOTO_WORKFLOW.md` → "Models and usage"). Never do build or
troubleshooting work in a long-running Codex chat.
To reduce usage further, cut down on correction rounds. Don't add an API
provider. Changing the task's provider needs a test of one front image first, to
confirm that only one dispatch runs per webhook.

## Operator flow

Open **Photo Studio** from Home, or **Create a complete photoshoot** on a product.
Upload 1–12 images of one outfit. Optional view labels help when a back or sleeve
reference is hard to identify. Select complexion, adult age range, build,
background and mood. The look can be remembered on that device.

Select **Create photoshoot** to save the references and start the first front
photo. Approve the first front image before the remaining shots run. Owner
approval is always required to accept an image.

Use **Needs fixing** to describe a correction to one shot or the whole shoot.
The generator follows [the generation guide](PHOTO_GENERATION.md), checks the
previous photo against the original garment photos, and verifies the requested
change before returning a replacement. Preparing a shoot exports its saved
correction history to a local `FEEDBACK.md`.
Changing the front resets dependent shots so they use the new identity anchor.
Previous versions remain available. Review findings require an explicit owner
acknowledgement before a flagged image can be accepted.

**Save accepted photos to Stock** uses the shoot name and lets the operator
review the draft product description. A standalone shoot creates an unpublished
Stock item with price 0 and the next SKU from the app's numbering (`lib/sku.mjs`,
full suit, for example `MRK-FS-26-031`). An older draft still carrying an `AI-…`
placeholder gets a real SKU the next time it is saved, if it was never published. The front becomes the model hero and the other
accepted photos are ordered gallery images, ready to appear after publication.
When adding to an existing product, its description, hero and publication
settings are preserved and imported photos start hidden. Individual uploads
remain available in Stock. Saving again does not duplicate photos.

## Deployment

1. Deploy the branch and verify the preview UI. Preview uses the production DB.
2. Merge only with owner authorization and wait for the production deployment.
3. Request fresh approval for `036_photoshoot_jobs.sql` against the exact
   production endpoint, then run `/api/migrate` once using the protected header.
   This migration creates the queue table and index only. No product backfill.
4. Verify the table and columns directly, not just migration tracking logs.
5. Set up the assisted watcher below. Do not start the optional API worker for assisted shoots.

Never run the production migration from the worker, tests, cron, or preview.
The UI displays a setup error until the migration is available.

## Safari uploads

Browsers that cannot encode WebP upload a JPEG/PNG staging object directly to
Storage. The existing authenticated `/api/storage` endpoint converts it to the
same canonical WebP master and, for returned photos, the 560/960/1400 renditions.
The staging object is removed only after all canonical files are saved. Browser
uploads still bypass Vercel's request-body ceiling. Conversion accepts only the
Photo Studio staging namespace, at most 15 MB and 2400 px per side; returned
photos must already be exactly 9:16. No image-generation provider is called.

## T3 webhook

Set the private deployment environment variable `MERAKI_T3_WEBHOOK_URL` to the T3
scheduled task's webhook URL. It receives `photoshoot.ready` with `shootId` and
`revision` after a saved change leaves an assisted photo ready to generate. Use
both fields as the replay key. The webhook wakes the scheduled task. The task
uses the local assistant credential and `pending-t3` to find saved requests
even when T3 omits the webhook body. It checks the revision before generating,
returns the front photo for approval, then generates the remaining shots one at
a time after approval. Returns made by the assistant do not dispatch a new run.
The browser refreshes the gallery while the shoot is open. If generation stops,
**Retry T3 generation** sends the current step with a new revision.

## Manual Hermes workflow (deployments without the webhook)

Create a shoot in Photo Studio. Open **Manual generation details** below the
gallery for the next prompt and attachment list. Copy the prompt into your own ChatGPT session,
upload the listed originals (plus the accepted front and previous attempt when
listed), submit it yourself, and download the result yourself. Return it with
**Return a photo you downloaded** in the shot card or tell Hermes the specific
local image path and task. Imported images require owner review. Approve the
front before preparing the next photo. No image-generation API is called.

### Filling the message in the ChatGPT desktop app

`photoshoot-assist.mjs open-chatgpt <task.json>` checks the task is still current,
opens a fresh chat in the signed-in ChatGPT desktop app, attaches only that task's
files, fills `PROMPT.txt`, and stops. The owner reviews and presses Enter. It never
sends, downloads, or reads ChatGPT output. A missing message box or attachment
control fails with a message and nothing is sent.

One-time setup: create `~/.config/codex-flags.conf` containing

```
--remote-debugging-port=9333 --remote-debugging-address=127.0.0.1
```

then fully quit and reopen the ChatGPT app (this closes open Codex sessions in it).
While enabled, any local program can control the signed-in app; delete the file and
restart the app to turn it off. `MERAKI_CHATGPT_CDP` overrides the address.

Older API-mode queued shoots offer **Use ChatGPT with my subscription instead**.
This is an explicit owner action; no existing shoots are converted on boot.

The Hermes skill is tracked at `scripts/hermes-photo-studio/SKILL.md`. Install
its local copy and the disabled systemd timer with:

```sh
node scripts/install-photoshoot-assistant.mjs
systemctl --user daemon-reload
```

Keep `~/.config/meraki-photo-studio/assistant.env` owner-readable only (0600).
The installer defaults `MERAKI_APP_URL` to `https://meraki-by-sam.vercel.app`
when it creates the configuration. If reinstalling with an existing file,
verify that its URL points to production. Supply the existing
`MERAKI_AGENT_KEY` or the owner’s `MERAKI_ADMIN_PIN`. For protected previews use `MERAKI_USE_VERCEL_CLI=1` and a
signed-in Vercel CLI. `MERAKI_VERCEL_BIN` may specify its absolute executable.
This is internal Meraki queue access, not an OpenAI API credential. Do not put
credential values into command arguments, source, downloads, or chat.

Verify access and then start watching:

```sh
node --env-file="$HOME/.config/meraki-photo-studio/assistant.env" scripts/photoshoot-assist.mjs watch
systemctl --user enable --now meraki-photo-studio.timer
```

The timer runs every two minutes. While a photo is being generated, each run asks the
App whether anything changed (`pulse`) and loads the shoots only if so. While every
shoot waits on a person, it asks only every 30 minutes, to save Vercel CPU; a change
made on the Photo Studio page can take that long to reach the local folder, though the
T3 webhook still starts generation at once. Delete `.watch-cache.json` in the folder
below to force a check on the next run. When something changed, it downloads original/anchor files
into `~/.local/share/meraki-photo-studio/<shoot>/<shot>-r<revision>/`, and notifies
locally when prepared tasks change. No paid provider call or agent inference is
needed for polling. Hermes uses the installed skill when asked to prepare or
return a photo; the timer does not start a Hermes generation agent. The machine
must be awake. Check `systemctl --user status meraki-photo-studio.timer` and
`journalctl --user -u meraki-photo-studio.service` for actual operation. An expired
Vercel sign-in requires normal sign-in again. Stop watching with
`systemctl --user disable --now meraki-photo-studio.timer`.

Each task contains `START-HERE.txt`, `PROMPT.txt`, and `task.json`. Return only the
file explicitly selected by the owner:

```sh
node --env-file="$HOME/.config/meraki-photo-studio/assistant.env" scripts/photoshoot-assist.mjs return /path/to/task.json /path/to/owner-downloaded.png
```

A stale task is rejected before uploading. A repeated successful return is stale
and cannot create another version. Wrong aspect ratios are rejected without
cropping or stretching. Upload failures leave the task unimported. A revision
conflict after uploading may leave unused storage files; refresh before any retry.
The assistant never approves a photo, saves to Stock, or publishes a product.
The watcher refuses incomplete coverage if more than 300 shoots exist.

A downloaded Hermes JSON brief can also be prepared offline with
`node scripts/photoshoot-assist.mjs prepare /path/to/meraki-shoot.json` without
app credentials. That route prepares files only; return still needs Meraki access.

## Optional API worker configuration (not used in the live setup)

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

**Download shoot brief** exports references, analysis prompt, saved corrections,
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
npm run test:photoshoots:assisted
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
