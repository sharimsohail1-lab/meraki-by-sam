# Photo workflow: WhatsApp review → Photo Studio → Stock → local folder

This is the standard for every outfit. Every T3 chat that works on photos follows it
step by step. Photo rules (garment fidelity, neckline, poses, shoes, corrections)
are in `PHOTO_GENERATION.md`. The webhook and generation setup is in `PHOTOSHOOTS.md`.

## Who does what

| Who | Role |
|---|---|
| **Mama** (WhatsApp contact "Mama US") | Sends the garment photos and reviews every photo. **Her explicit approval counts as owner approval** of that exact version. |
| **Sharim** | Starts a T3 chat for each event (new outfit, Mama replied). Sets SKU and price, and publishes. |
| **Outfit T3 chat** (any provider) | Runs the steps below: intake, applying Mama's replies, approvals, Stock save and local save. It cannot generate images itself. |
| **Codex scheduled task** "Meraki Photo Studio front photo" | Woken by the Photo Studio webhook. Generates each photo with Codex's built-in image generation, returns it, then runs `whatsapp-review.mjs send`. Runs on GPT-6.2 Sol, low effort. |
| **Photo Studio** | The record: every version, Mama's feedback as notes, approvals, the generation queue, and **Save to Stock**. Sharim can watch or step in there at any time. |

## Hard rules

- **WhatsApp goes to Mama US and no one else. This is a strict owner rule.** The only allowed recipient is in the
  root-owned allowlist `/etc/meraki-photo-studio/whatsapp-recipient.json`. `whatsapp-review.mjs` opens that
  number's chat directly and checks the contact's number before every action. It refuses to run if the allowlist is
  missing or not root-owned. Changing or adding a recipient requires **Sharim's sudo password**. Never ask for it
  to get around this rule, and never edit the allowlist without his explicit request for that exact change.
- Never write other WhatsApp automation, use another browser or profile to message anyone, search or open any other
  chat, group or tab, or forward anything. Sending to anyone other than Mama requires Sharim's sudo password.
- Silence, emoji-only replies, or messages about other topics are **not** approval.
- Approve only the newest version of a shot (`approve` refuses older ones).
- Never publish, set prices, or send anything outside Mama's chat. Stock saves are unpublished drafts.
- Don't use Gemini for photos. Its weekly limits are for video.
- Stop and tell Sharim if: the chat check fails, WhatsApp is unlinked, a send can't be confirmed, Mama says stop,
  or a reply can't be matched to a photo after one clarification.

## Setup each chat checks first

```bash
cd ~/Projects/meraki/admin-app
ENV=--env-file="$HOME/.config/meraki-photo-studio/assistant.env"
node scripts/whatsapp-review.mjs verify     # starts the Meraki WhatsApp browser if needed, checks Mama's chat
```

- The **Meraki WhatsApp** Chrome profile (`~/.config/meraki-whatsapp-chrome`) holds only WhatsApp. It accepts
  connections on `127.0.0.1:9334` without an Allow prompt. It is separate from Sharim's main Chrome.
- If `verify` says WhatsApp is not linked, ask Sharim for his number with T3's private secret prompt
  (file delivery). Then run `node scripts/whatsapp-review.mjs link <file>` and give him the code.
  On his phone he goes to WhatsApp → Settings → Linked devices → Link a device → Link with phone number instead.
- The laptop must be on and logged in to the desktop.

## 1. Intake — Sharim: "Mama sent a new outfit: <Outfit name>"

1. `node scripts/whatsapp-review.mjs images 20` lists Mama's recent photos with message IDs and times.
   Choose the photos of this outfit. They're normally the newest consecutive batch. If the batch boundary is unclear,
   ask Sharim which photos belong to it. Don't guess.
2. `node scripts/whatsapp-review.mjs download "<Outfit name>" <msgId> <msgId> …` saves full-size photos to
   `~/Meraki/images/<Outfit name>/originals/`, with `source.json`.
3. `node $ENV scripts/photoshoot-assist.mjs create "<Outfit name>" ~/Meraki/images/"<Outfit name>"/originals`
   creates the Photo Studio shoot. It reuses the previous shoot's look, so the same model carries over. Record the shoot ID in the chat.
   The webhook wakes the Codex task, which makes the front and sends it to Mama automatically.
4. Tell Sharim the shoot ID and that the front is being made.

## 2. Front review — automatic

The Codex task returns the front, then runs `node scripts/whatsapp-review.mjs send <shoot>`. That sends the
front with the approved Urdu message and records it in `~/.local/share/meraki-photo-studio/<shoot>/whatsapp-log.json`.
Running `send` again never resends a logged or already-visible photo.

## 3. Mama replied — Sharim: "Mama replied on <Outfit name>"

1. `node scripts/whatsapp-review.mjs replies <shoot>` returns her new messages after our last photo or question, plus which
   shot and version each of our photos was.
2. Read them (Urdu, Roman Urdu or English). Decide one of:
   - **Approval** of the photo(s) just sent, e.g. «منظور», «ٹھیک ہے», «بالکل ٹھیک», "theek hai", "ok approved", «سب منظور».
     Run `node $ENV scripts/photoshoot-assist.mjs approve <shoot> <shot> <newest-version-id>` for each approved shot.
   - **Changes.** Translate them into precise English garment or styling instructions in a private text file, quoting her words.
     Then run `node $ENV scripts/photoshoot-assist.mjs feedback <shoot> <shot> <file>`. This triggers a redo, and the
     Codex task sends the new version to her. Feedback on the **front** is saved to every shot, so the other five
     are made with it.
   - **Mixed** (some photos approved, some changed). Approve the approved ones, add feedback for the rest.
   - **Unclear** (which photo, or whether it's an approval). Write one short Urdu question in a private text file and
     run `node scripts/whatsapp-review.mjs ask <shoot> <file>`. Stop there.
3. `node scripts/whatsapp-review.mjs ack <shoot> <last-msgId-handled>` so the same reply is never applied twice.
4. Report to Sharim in two or three lines what Mama said and what happens next.

Companion photos are numbered 2–6 in their captions (2 side, 3 neckline, 4 back, 5 lower half, 6 sleeves).
Mama may answer by number or by quoting a photo. A quoted reply's `quote` field shows which caption she replied to.

## 4. Other five photos — automatic after the front is approved

Approving the front wakes the Codex task, which makes the remaining shots one at a time from the approved
front and every saved note. `send` waits until all five are ready, then sends a short intro and the five
numbered photos. Redone photos go back to her the same way. Continue with step 3 for each of her replies.

## 5. Finalize — when every photo is approved

1. `node $ENV scripts/photoshoot-assist.mjs save-stock <shoot>` saves an unpublished draft. It refuses if Stock already
   has a product with the same name (ask Sharim whether to replace those photos instead). It checks that the
   front is the hero and that every photo loads. If `verified` is false, stop and report.
2. `node $ENV scripts/photoshoot-assist.mjs finalize-local <shoot>` writes `~/Meraki/images/<Outfit>/01-front.jpg … 06-sleeves.jpg`
   and `versions.json`. Any replaced file is backed up first to `~/Meraki/backups/<Outfit>-<timestamp>/`. The originals
   are already in `originals/` from intake.
3. Tell Sharim the draft is ready and that he needs to set the SKU (currently `AI-…`) and price, then publish.

**If a finalized photo changes later**, approve the new version, then run `save-stock` and `finalize-local` again.
Stock and the local folder must always match (see `PHOTO_GENERATION.md` → "Finalized photos").

## 6. Video — separate phase, started by Sharim

After the photos are final, Sharim makes videos in the Gemini web app from the approved photos in
`~/Meraki/images/<Outfit>/`. Save each approved video in that same folder. Gemini is used for video only.

## Sharim's message templates

- `Mama sent a new outfit: <Outfit name>`
- `Mama replied on <Outfit name>`
- `Mama approved everything on <Outfit name>`. The chat still checks her actual message before finalizing.
