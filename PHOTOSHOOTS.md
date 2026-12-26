# Photo shoots

The shoot record is kept on the owner's computer. `scripts/photoshoot-assist.mjs` is the only way to change it
(`--help` lists the commands). Every photo is 9:16 at 1080 × 1920, with 560 / 960 / 1400 px WebP copies.
The procedure from intake to email is in `PHOTO_WORKFLOW.md`.

## Where things are

| Path | What |
|---|---|
| `~/.local/share/meraki-photo-studio/<shoot>/shoot.json` | The record: settings, versions, feedback, approvals |
| `…/<shoot>/references/`, `photos/<version>/` | Garment photos and every made photo |
| `…/<shoot>/<shot>-r<revision>/` | What the generator needs for one photo (`task.json`, references) |
| `…/history.json` | One line per finished shoot: SKU and model look. Keeps the model rotation going |
| `~/Meraki/images/<Outfit>/` | The owner's folder. After `finish`: `originals/`, finished photos, `videos/` |
| `~/.config/meraki-photo-studio/generate-webhook.url` | Private (0600). Wakes the generator |
| `~/.config/meraki-photo-studio/assistant.env` | Private (0600). App access for `save-stock`, `create --product`, `finish` |

There is no copy of a shoot in progress anywhere else. Finished photos are also in Stock.

## Generation

1. `create`, `approve`, `feedback`, `skip`, `add-references` and `retry` save the change, then POST `photoshoot.ready` with
   `shootId` and `revision` to the generator's webhook if a photo is waiting to be made. A failed POST never
   undoes the change.
2. That wakes the T3 task **"Meraki Photo Studio front photo"**: Codex GPT-6.2 Sol, low effort, in its own chat,
   with a fresh session each time. Never bind it to a working chat: it takes that chat's model, effort and history.
3. It reads `pending-t3` and ends in one line if nothing is waiting. Otherwise it runs `prepare-shoot`, makes the photo with
   Codex's built-in image generation and saves it with `return`. A task prepared before the shoot changed is refused.
4. It runs `whatsapp-review.mjs send <shoot>` once. That is its only WhatsApp command.
5. T3 merges webhooks for one shoot within a minute and ignores a repeated `shootId` + `revision`, so `retry`
   always makes a new revision.
6. `meraki-photo-studio.timer` runs `watch` every two minutes. It reads local files only, wakes a stalled generator once
   after 20 minutes and alerts Sharim after 45.

No image-generation API is used and no API key is configured. Every image counts against the owner's **Codex
subscription limits**, and so does the agent work around it, so keep that task on image generation and its one
`send`. Don't add an API provider. Videos are made in Gemini by `scripts/gemini-video.mjs`; Gemini never makes photos.

## Stock

`save-stock` needs every photo approved or skipped. A new outfit becomes an unpublished draft at price 0 with the next SKU
(`lib/sku.mjs`), the front as hero and the other photos in order. With `--product`, photos are added to that item
hidden and nothing else on it changes. Running it again adds nothing twice, and replaces a changed photo.

## Setup on a computer

```sh
node scripts/install-photoshoot-assistant.mjs
systemctl --user daemon-reload
systemctl --user enable --now meraki-photo-studio.timer
```

Then create the two private files above. Never put their contents in chat, arguments or source.

## Tests

```sh
npm run test:shoots
npm run test:whatsapp
```

They use a temporary folder, embedded PostgreSQL and stubbed uploads. Nothing reaches the App, WhatsApp or T3.

## The old Photo Studio page (unused)

`photoshoots.html`, `lib/photoshoot-service.mjs`, the API worker and the Hermes/ChatGPT helpers still exist but don't see local
shoots. They are removed once a real outfit has gone through the new record. The `photoshoot_jobs` table
and its photos stay. Their documentation is in this file's git history.
