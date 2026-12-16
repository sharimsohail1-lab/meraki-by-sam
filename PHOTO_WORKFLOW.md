# Photo workflow: WhatsApp review → Photo Studio → Stock → local folder

This is the standard for every outfit. Every T3 chat that works on photos follows it
step by step. Photo rules (garment fidelity, neckline, poses, shoes, corrections)
are in `PHOTO_GENERATION.md`. The webhook and generation setup is in `PHOTOSHOOTS.md`.

## Starting a chat (Sharim)

Open a new T3 chat in this project and send one of these:

- `New outfit from Mama: <Outfit name>`. The chat finds her newest photos in WhatsApp.
- `New outfit from Mama: <Outfit name>` with the photos attached. The chat uses the attached photos.

That one message is the only one Sharim needs to send. After it, everything runs on its own:

- Mama is asked about the background and mood.
- The photos are made and sent to her.
- Her replies are picked up automatically.

Sharim only steps in to set the SKU and price, and to publish.

No new chats are created after that. Each later step posts in a chat that already exists:

- Photos being made and sent: the chat bound to the front-photo task.
- Mama's replies: "Meraki Photo Studio — Mama replied".
- "No reply in 8 hours": the chat where Sharim set up this workflow.

Each of these runs starts with a fresh memory. Archive the outfit chat once its question is sent.

## Order (every outfit)

| # | Step | Who / what runs it |
|---|---|---|
| 1 | Intake: save Mama's original photos | Outfit chat |
| 2 | Ask Mama for the background and mood | Outfit chat |
| 3 | Her answer → create the shoot (the model look rotates) | "Mama replied" task |
| 4 | Front photo → Mama, with redos until she approves it | Codex "front photo" task + "Mama replied" task |
| 5 | Front check: "Are the design, shoes and length right? Anything else?" | "Mama replied" task |
| 6 | The other five photos → Mama, with redos until she approves them | Codex task + "Mama replied" task |
| 7 | Finalize: Stock draft + `~/Meraki/images/<Outfit>/` | "Mama replied" task |
| 8 | SKU, price, publish | Sharim |
| 9 | Video (Gemini), optional | Sharim |

## Who does what

| Who | Role |
|---|---|
| **Mama** (WhatsApp contact "Mama US") | Sends the garment photos, chooses the background and mood, and reviews every photo. **Her explicit approval counts as owner approval** of that exact version. |
| **Sharim** | Starts one chat per new outfit. Sets SKU and price, and publishes. |
| **Outfit T3 chat** (any provider) | Steps 1–2. It cannot generate images. |
| **Reply watcher** (`meraki-whatsapp-watch` user service) | Local and free. While something is waiting on Mama, it checks her chat **every 2 minutes for the first 20 minutes** after our last message, then **every 5 minutes until 8 hours** after that message. It wakes the "Mama replied" task when she writes. If she hasn't replied after 8 hours, it stops checking that outfit and the "no reply from Mama" task tells Sharim in his chat. Each new message restarts both windows. To restart the 8-hour cutoff by hand, run `node scripts/whatsapp-review.mjs resume <id>`. It never sends anything. |
| **T3 task "Meraki Photo Studio — Mama replied"** | Woken by the watcher. Reads her new messages and applies steps 3–7. Runs on GPT-6.2 Sol, low effort. |
| **T3 task "Meraki Photo Studio front photo"** | Woken by the Photo Studio webhook. Generates each photo with Codex's built-in image generation and sends it to Mama. Runs on GPT-6.2 Sol, low effort. |
| **Photo Studio** | The record: every version, Mama's feedback as notes, approvals, the generation queue, and **Save to Stock**. Sharim can watch or step in there at any time. |

## Hard rules

- **WhatsApp goes to Mama US and no one else. This is a strict owner rule.**
  - The only allowed recipient is in the root-owned allowlist `/etc/meraki-photo-studio/whatsapp-recipient.json`.
  - `whatsapp-review.mjs` opens that number's chat directly and checks the contact's number before every action. It refuses to run if the allowlist is missing or not root-owned.
  - Changing or adding a recipient requires **Sharim's sudo password**. Never ask for it to get around this rule, and never edit the allowlist unless he explicitly asks for that exact change.
- Never write other WhatsApp automation. Never use another browser or profile to message anyone. Never search or open any other chat, group or tab, and never forward anything.
- Silence, emoji-only replies, or messages about other topics are **not** approval.
- Approve only the newest version of a shot (`approve` refuses older ones).
- Never publish, set prices, or send anything outside Mama's chat. Stock saves are unpublished drafts.
- Don't use Gemini for photos. Its weekly limits are for video.
- Stop and tell Sharim if any of these happen:
  - the chat check fails
  - WhatsApp is unlinked
  - a send can't be confirmed
  - Mama says stop
  - a reply still can't be matched to a photo after one clarification

## Setup each chat checks first

```bash
cd ~/Projects/meraki/admin-app
ENV=--env-file="$HOME/.config/meraki-photo-studio/assistant.env"
node scripts/whatsapp-review.mjs verify     # starts the Meraki WhatsApp browser if needed, checks Mama's chat
systemctl --user is-active meraki-whatsapp-watch   # the reply watcher must be active
```

- The **Meraki WhatsApp** Chrome profile (`~/.config/meraki-whatsapp-chrome`) holds only WhatsApp. It is separate from Sharim's main Chrome, and it accepts connections on `127.0.0.1:9334` without an Allow prompt.
- If `verify` says WhatsApp is not linked:
  1. Ask Sharim for his number with T3's private secret prompt (file delivery).
  2. Run `node scripts/whatsapp-review.mjs link <file>` and give him the code.
  3. On his phone he goes to WhatsApp → Settings → Linked devices → Link a device → Link with phone number instead.
- If the watcher is not active, run `systemctl --user restart meraki-whatsapp-watch`. Logs: `journalctl --user -u meraki-whatsapp-watch`.
- The watcher's webhook URLs are in `~/.config/meraki-photo-studio/reply-webhook.url` (wakes "Mama replied") and `no-reply-webhook.url` (the 8-hour notice). Both files are private (mode 600). Never print them.
- The laptop must be on and logged in to the desktop.

## Model look (automatic)

- A slim adult model, age 25–35.
- Each new shoot takes the next complexion and hair combination in this rotation:

  | Shoot | Complexion | Hair |
  |---|---|---|
  | 1st | Brown (`Medium`) | Black |
  | 2nd | White (`Fair`) | Red-brown |
  | 3rd | Brown | Red-brown |
  | 4th | White | Black |

  After the 4th, it starts again from the 1st.
- `create` picks the next combination from the most recent shoot, so the rotation needs no bookkeeping. **Every outfit gets a different model:** a new face each time, never reused from an earlier shoot. Within one outfit, the same model appears in all six photos.
- Mama isn't asked about the model unless she brings it up. If she does, record it as feedback.

## 1. Intake (outfit chat)

1. Get the photos into `~/Meraki/images/<Outfit name>/originals/` in one of two ways:
   - **Photos attached to the chat.** Copy them there as `01-original.jpg`, `02-original.jpg`, and so on, and write `source.json` (`{"from":"T3 chat attachments", ...}`).
   - **No photos attached.** Run `node scripts/whatsapp-review.mjs images 20`. Choose this outfit's photos: normally the newest consecutive batch from Mama. If where the batch starts or ends is unclear, ask Sharim. Don't guess. Then run `node scripts/whatsapp-review.mjs download "<Outfit name>" <msgId> …`.
2. Continue with step 2 in the same chat.

## 2. Ask Mama for the background and mood (outfit chat)

`node scripts/whatsapp-review.mjs ask-look "<Outfit name>"` sends this once:

> السلام علیکم امی! <Outfit> کی تصویروں کے لیے کون سا بیک گراؤنڈ اور ماحول چاہیے؟
> بیک گراؤنڈ: ۱۔ اسٹوڈیو  ۲۔ خوبصورت گھر  ۳۔ صحن  ۴۔ باغ
> ماحول: ۵۔ گہرا اور نفیس  ۶۔ گرم اور دلکش  ۷۔ ہلکا اور روشن
> مثلاً «۲ اور ۶» لکھ دیں، یا اپنے الفاظ میں بتا دیں۔

Tell Sharim the question was sent. **Don't create the shoot yet.** Creating it starts the first photo immediately.
The watcher picks up her answer and hands it to step 3.

## 3. Her answer → create the shoot ("Mama replied" task)

1. `node scripts/whatsapp-review.mjs replies intake-<outfit-slug>`. The id is listed by `waiting`.
2. Map her answer to the options:

   | Number | Setting |
   |---|---|
   | 1 | Studio |
   | 2 | Elegant house |
   | 3 | Courtyard |
   | 4 | Garden |
   | 5 | Dark & sophisticated |
   | 6 | Warm & elegant |
   | 7 | Light & airy |

   - If she uses her own words, pick the closest option. Also put her words, translated into English and quoted, in a notes file.
   - If she gives only one of background or mood, use "Warm & elegant" for a missing mood, or "Studio" for a missing background.
   - If she answers "anything" or "same as before", use the previous shoot's background and mood.
   - If the answer is unclear, `ask` her once.
3. Create the shoot:

   ```bash
   node $ENV scripts/photoshoot-assist.mjs create "<Outfit name>" ~/Meraki/images/"<Outfit name>"/originals \
     --background "<…>" --mood "<…>" [--notes-file <file>]
   ```

4. `node scripts/whatsapp-review.mjs intake-done "<Outfit name>" <shoot>`, then `ack intake-<slug> <msgId>`.

The webhook wakes the Codex task, which makes the front and sends it to Mama.

## 4. Front review

The Codex task sends the front with the approved Urdu message. That send is recorded in
`~/.local/share/meraki-photo-studio/<shoot>/whatsapp-log.json`, and running `send` again
never resends a photo.

**Handling a reply** (the "Mama replied" task, or a chat Sharim opens):

1. `node scripts/whatsapp-review.mjs replies <shoot>` returns her new messages and which shot and version each of our photos was.
2. Read them (Urdu, Roman Urdu or English) and decide which kind of reply it is:
   - **Approval** of the photo(s) just sent, for example «منظور», «ٹھیک ہے», «بالکل ٹھیک», "theek hai", "ok approved", «سب منظور».
     - **Front:** go to step 5. Don't approve yet.
     - **Other shots:** `node $ENV scripts/photoshoot-assist.mjs approve <shoot> <shot> <newest-version-id>`.
   - **Changes.** Translate them into precise English garment or styling instructions in a private text file, quoting her words. Then run `node $ENV scripts/photoshoot-assist.mjs feedback <shoot> <shot> <file>`.
     - This triggers a redo, and the new version goes to her automatically.
     - Feedback on the **front** is saved to every shot.
   - **Mixed.** Approve the approved ones and add feedback for the rest.
   - **Unclear, or a voice note.** Write one short Urdu question in a private text file and run `node scripts/whatsapp-review.mjs ask <shoot> <file>`.
   - **Not about the photos.** Ignore it.
3. `node scripts/whatsapp-review.mjs ack <shoot> <last-msgId-handled>`, so the same reply is never applied twice.
4. Report to Sharim in two or three lines: what Mama said and what happens next.

## 5. Front check, before the other photos

When Mama approves the front, run `node $ENV scripts/whatsapp-review.mjs confirm-front <shoot>`. It sends:

> شکریہ امی! <Outfit> کی باقی تصویریں بنانے سے پہلے ایک بار دیکھ لیں: کیا ڈیزائن، جوتے اور لمبائی بالکل ٹھیک ہیں؟ کچھ اور بدلنا ہو تو بتا دیں، ورنہ «ٹھیک ہے» لکھ دیں۔

Then act on her answer:

- **She confirms:** approve the newest front. This starts the other five photos.
- **She adds anything:** record it as front feedback. A new front goes to her, then repeat steps 4–5.

This catches late feedback before five more photos are made.

## 6. Other five photos

1. Approving the front wakes the Codex task. It makes the remaining shots one at a time, using the approved front and every saved note.
2. `send` waits until all five are ready, then sends a short intro and the five numbered photos:
   - 2 side
   - 3 neckline
   - 4 back
   - 5 lower half
   - 6 sleeves
3. Mama may answer by number, or by quoting a photo. A quoted reply's `quote` field shows which caption she replied to.
4. Handle her replies as in step 4. Late feedback about the front at this stage is applied as feedback too.

## 7. Finalize: when every photo is approved

1. `node $ENV scripts/photoshoot-assist.mjs save-stock <shoot>` saves an unpublished draft.
   - It refuses if Stock already has a product with the same name. In that case, ask Sharim whether to replace those photos instead.
   - It checks that the front is the hero and that every photo loads. If `verified` is false, stop and report.
2. `node $ENV scripts/photoshoot-assist.mjs finalize-local <shoot>` writes `~/Meraki/images/<Outfit>/01-front.jpg … 06-sleeves.jpg` and `versions.json`.
   - Any replaced file is backed up first to `~/Meraki/backups/<Outfit>-<timestamp>/`.
   - The originals are already in `originals/`.
3. `node scripts/whatsapp-review.mjs close <shoot>`. The watcher stops checking for this outfit.
4. Tell Sharim the draft is ready, and that he needs to set the SKU (currently `AI-…`) and price, then publish.

**If a finalized photo changes later**, approve the new version, then run `save-stock` and `finalize-local` again.
Stock and the local folder must always match (see `PHOTO_GENERATION.md` → "Finalized photos").

## 8. Video: separate phase, started by Sharim

After the photos are final, Sharim makes videos in the Gemini web app from the approved photos in
`~/Meraki/images/<Outfit>/`. Save each approved video in that same folder. Gemini is used for video only.
To send a video to Mama, use `node scripts/whatsapp-review.mjs send-file <video> [caption]`.
