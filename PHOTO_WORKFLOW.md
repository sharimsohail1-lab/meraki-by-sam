# Photo workflow: WhatsApp review → shoot record → Stock → local folder

This is the standard for every outfit. Apply any changes recorded at intake to that
shoot only. Photo rules (garment fidelity, neckline, poses, shoes, corrections)
are in `PHOTO_GENERATION.md`. The record, webhook and generation setup is in `PHOTOSHOOTS.md`.

**The shoot record is on this computer, not in the App.** `scripts/photoshoot-assist.mjs` keeps every photo
version, note and approval in `~/.local/share/meraki-photo-studio/<shoot>/`. Only `save-stock`,
`create --product` and `finish` contact the App. The App's old Photo Studio page doesn't see these shoots: don't use it.

## Starting a chat (Sharim)

Open a new T3 chat in this project and send one of these. New chats here start on Claude Opus 5.6, the
project default. Keep it: don't switch an outfit chat to Codex, because Codex's limit is saved for photos.


- `New outfit from Mama: <Outfit name>`. The chat finds her newest photos in WhatsApp.
- `New outfit from Mama: <Outfit name>` with the photos attached. The chat uses the attached photos.

That one message is the only one Sharim needs to send. After it, everything runs on its own:

- Mama is asked about the background and mood.
- The photos are made and sent to her.
- Her replies are picked up automatically.

- When every photo is approved, the Stock draft, the local folder, both videos and the ready-to-send
  email folder are done automatically, and Mama is asked for the price, which goes into Stock when she answers.

Sharim only steps in to send the email and publish. Save to Stock assigns the SKU automatically (the app's `MRK-FS-<yy>-NNN` numbering).

No new chats are created after that. Each later step posts in a chat that already exists:

- Photos being made and sent: "Meraki Photo Studio — generator" (the front-photo task's own chat).
- Mama's replies: "Meraki Photo Studio — Mama replied".
- "No reply in 8 hours": the chat where Sharim set up this workflow.

Each of these runs starts with a fresh memory. Archive the outfit chat once its question is sent
or the continuation is recorded and handed off.

## Default order

| # | Step | Who / what runs it |
|---|---|---|
| 1 | Intake: save Mama's original photos | Outfit chat |
| 2 | Ask Mama for the background and mood | Outfit chat |
| 3 | Her answer → create the shoot (the model look rotates) | "Mama replied" task |
| 4 | Front photo → Mama, with redos until she approves it | Codex "front photo" task (makes and sends it) + "Mama replied" task |
| 5 | Front check: "Are the design, shoes and length right? Anything else?" | "Mama replied" task |
| 6 | The other five photos → Mama, with redos until she approves them | Codex task + "Mama replied" task |
| 7 | Finalize: Stock draft + `~/Meraki/images/<Outfit>/` | "Mama replied" task |
| 8 | Two videos in Gemini → Mama (no choice asked) | "Mama replied" task, with `scripts/gemini-video.mjs` |
| 9 | Email folder for Saima: final photos and distinct videos | "Mama replied" task prepares it, Sharim sends it |
| 10 | Ask Mama the price and save her answer in Stock | "Mama replied" task, or the chat that made the videos |
| 11 | Publish | Sharim |
| 12 | Finish: delete everything except the garment photos, finished photos and videos | "Mama replied" task, after the email is sent and the price is set |

## Who does what

| Who | Role |
|---|---|
| **Mama** (WhatsApp contact "Mama US") | Sends the garment photos, chooses the background and mood, and reviews every photo. **Her explicit approval counts as owner approval** of that exact version. |
| **Sharim** | Starts one chat per new outfit. Publishes. Can step in at any point in the "Mama replied" chat (see "Sharim steps in"). His decision is final. |
| **Outfit T3 chat** (any provider) | Steps 1–2. It cannot generate images. |
| **Reply watcher** (`meraki-whatsapp-watch` user service) | Local and free. While something is waiting on Mama, it checks her chat **every 2 minutes for the first 20 minutes** after our last message, then **every 5 minutes until 8 hours** after that message. It wakes the "Mama replied" task when she writes. If she hasn't replied after 8 hours, it stops checking that outfit and the "no reply from Mama" task tells Sharim in his chat. Each new message restarts both windows. To restart the 8-hour cutoff by hand, run `node scripts/whatsapp-review.mjs resume <id>`. It never sends anything. |
| **T3 task "Meraki Photo Studio — Mama replied"** | Woken by the watcher, and by Sharim typing in its chat. Reads her new messages and applies steps 3–10. Runs on Claude Opus 5.6, medium effort, never on Codex (see "Models and usage"). |
| **T3 task "Meraki Photo Studio front photo"** (the generator) | Woken by the shoot commands' webhook. Generates each photo with Codex's built-in image generation, then sends it to Mama itself with `whatsapp-review.mjs send <shoot>`, its only WhatsApp command. Runs in its own chat on GPT-6.2 Sol, low effort, with a fresh session each run. This is the only step that uses Codex. |
| **T3 task "no reply / stuck photo"** | Tells Sharim when Mama has been silent for 8 hours or a photo is stuck. Claude Haiku, low effort. |
| **Stuck-photo timer** (`meraki-photo-studio.timer`) | Runs locally every 2 minutes and reads only this computer's files. If a photo has waited 20 minutes it wakes the generator once more; at 45 minutes it alerts Sharim (desktop notice plus the "no reply" chat). |
| **Gemini browser** (`scripts/gemini-video.mjs`) | Local Chromium with its own profile (`~/.local/share/meraki-gemini-chromium`, port 9335), signed in to Sharim's Google account. The script drives it with fixed steps, so no AI model spends tokens on clicking. |
| **Shoot record** (`photoshoot-assist.mjs`) | Every version, Mama's and Sharim's notes, approvals and the generation queue. `list` shows shoots in progress. `status <shoot>` gives each newest photo's file, so a chat can show it to Sharim. |

## Hard rules

- **Sharim's word is final.** If he decides something in the "Mama replied" chat, it overrides Mama's earlier
  notes, and Mama is never asked about it again (see "Sharim steps in").

- **WhatsApp goes to Mama US and no one else. This is a strict owner rule.**
  - The only allowed recipient is in the root-owned allowlist `/etc/meraki-photo-studio/whatsapp-recipient.json`.
  - `whatsapp-review.mjs` opens that number's chat directly and checks the contact's number before every action. It refuses to run if the allowlist is missing or not root-owned.
  - Changing or adding a recipient requires **Sharim's sudo password**. Never ask for it to get around this rule, and never edit the allowlist unless he explicitly asks for that exact change.
- Never write other WhatsApp automation. Never use another browser or profile to message anyone. Never search or open any other chat, group or tab, and never forward anything.
- Silence, emoji-only replies, or messages about other topics are **not** approval.
- Approve only the newest version of a shot (`approve` refuses older ones).
- Never publish, or send anything outside Mama's chat. Stock saves are unpublished drafts. The only price to save is the one Mama or Sharim gave (step 10): never estimate one.
- Don't use Gemini for photos. Its weekly limits are for video.
- **Once every photo is approved, never ask Mama to approve again.** Videos and the email follow on their own.
- **Never ask Mama to choose between videos.** Every finished video is kept, sent and emailed.
- **Always ask Mama the price before a shoot is finished** (step 10). `finish` refuses while the Stock price is 0.
- Use the fixed message templates in `whatsapp-review.mjs` (`ask-look`, `confirm-front`, `ask-price`, the photo captions).
  Don't write your own version of a templated question. Free-text `ask` is only for a clarification.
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
- For videos, `node scripts/gemini-video.mjs browser` must report `signedIn: true` (see step 8).
- `~/.config/meraki-photo-studio/delivery-email` holds the address for step 9.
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
- If Sharim chooses the model, pass it to `create` with `--complexion` and `--hair`. The rotation continues from there.
- Mama isn't asked about the model unless she brings it up. If she does, record it as feedback.

## 1. Intake (outfit chat)

1. Get the photos into `~/Meraki/images/<Outfit name>/originals/` in one of two ways:
   - **Photos attached to the chat.** Copy them there as `01-original.jpg`, `02-original.jpg`, and so on, and write `source.json` (`{"from":"T3 chat attachments", ...}`).
   - **No photos attached.** Run `node scripts/whatsapp-review.mjs images 20`. Choose this outfit's photos: normally the newest consecutive batch from Mama. If where the batch starts or ends is unclear, ask Sharim. Don't guess. Then run `node scripts/whatsapp-review.mjs download "<Outfit name>" <msgId> …`.
2. Before asking a question or starting generation, review the opening request, attached photos,
   existing shoot versions and approvals for the outfit (`list`, `status`), and any relevant messages in Mama's
   verified chat. Separate confirmed decisions from details still open. A reference photo can establish
   the look without establishing approval of a different version.
3. If the opening context affects this shoot, write a short `shoot-notes.txt` in
   `~/Meraki/images/<Outfit name>/`. Record the source of the context, exact approved photos or versions,
   chosen model and setting, which shots to make, any steps to skip, and what Mama has already been told.
   Record what is still awaiting approval. When the context supplies no changes, continue with step 2.
4. If Sharim asks to continue the outfit, check for its existing shoot and resume from its verified
   stage. A new `create` dispatches a front immediately. Before calling it, resolve how existing
   approvals will be represented in the shoot record. Get Sharim's decision if the existing photos cannot
   be carried forward without regenerating a front. Record any authorized approval against the exact
   current version. If fewer companion shots are requested, run `photoshoot-assist.mjs skip <shoot> <shot>` for the unused slots
   before approving the front, so the generator queues only the requested shots.

   **Which kind of start is it?** Check before anything else, and ask Sharim if it isn't clear:

   | Mama sends | What to do |
   |---|---|
   | Photos of the outfit, on a model or not (**the usual case**) | Follow the default order: ask for the background and mood, new model from the rotation, six photos. |
   | A finished picture she generated herself (**the exception**, as with the Black and Gold Embroidered Suit) | Match her model and room, and skip the background and mood question. Make only the extra poses Sharim asks for. Her picture can join the final set. Ask for a real photo of the outfit too: a generated picture can have garment details wrong. If there isn't one, Sharim decides whether her picture is the garment reference. |

   What changes for the exception applies to that shoot only.
5. Before `create`, compare the planned shots with what the source photos show, and settle every gap now:
   - **Back:** if no photo shows it, ask Mama once for one. A note such as "the back is plain" isn't enough,
     because the back shot needs a rear photo. If she has none, run `skip <shoot> back` before the
     front is approved. Otherwise it stops the queue partway through.
   - **Neckline and embroidery:** if the neckline is small in the source photo, ask Mama for a close photo of
     it in the same message.
   - **A picture Mama generated herself:** decide whether it joins the final set (see step 7), and save every one she
     sent. If WhatsApp won't download one, ask Sharim to attach it at intake, not at the end.
   - Write the resulting shot list in `shoot-notes.txt`, with a different pose, camera position and part of
     the room for each shot.

The outfit chat and reply task read these notes before acting on that outfit. For a new shoot, pass the
notes to `create` through `--notes-file` so the generator receives the relevant references and directions.
Once the shoot exists, add its ID to the notes. The reply task uses the name and ID from
`status` to find and verify the handoff. Carry it through generation, review, and video for that shoot
only. A later outfit starts with its own context.

## 2. Ask Mama for the background and mood (outfit chat)

If Mama has already chosen the look, or Sharim has confirmed the look to match for this shoot, use
that decision and continue from the verified stage. Use the question below when the look still needs
her input.

`node scripts/whatsapp-review.mjs ask-look "<Outfit name>"` sends this once:

> السلام علیکم امی! <Outfit> کی تصویروں کے لیے کون سا بیک گراؤنڈ اور ماحول چاہیے؟
> بیک گراؤنڈ: ۱۔ اسٹوڈیو  ۲۔ خوبصورت گھر  ۳۔ صحن  ۴۔ باغ
> ماحول: ۵۔ گہرا اور نفیس  ۶۔ گرم اور دلکش  ۷۔ ہلکا اور روشن
> مثلاً «۲ اور ۶» لکھ دیں، یا اپنے الفاظ میں بتا دیں۔

Tell Sharim the question was sent. **Don't create the shoot yet.** Creating it starts the first photo immediately.
The watcher picks up her answer and hands it to step 3.

- Always send it with `ask-look`. Never retype or renumber it.
- If Mama asks to see example backgrounds instead of choosing, don't generate samples (each one costs
  Codex image usage). Tell Sharim in one line and wait for him.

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

   If intake already established the look and a new shoot is appropriate, use that look and the saved
   notes here. The outfit chat can start it from this step.

4. If a background question was logged, run
   `node scripts/whatsapp-review.mjs intake-done "<Outfit name>" <shoot>`, then `ack intake-<slug> <msgId>`.

`create` wakes the Codex task, which makes the front and sends it to Mama. Its answer includes `"generator"`: `sent`
means the task was woken. If it says `failed`, tell Sharim; the timer tries once more after 20 minutes.

If the outfit is **already in Stock**, add `--product <SKU>`. The new photos are added to that item hidden, and its
description, price, hero and publication don't change.

If Mama sends another garment photo later, run `add-references <shoot> <photo>`.

## 4. Front review

The Codex task sends the front with the approved Urdu message. That send is recorded in
`~/.local/share/meraki-photo-studio/<shoot>/whatsapp-log.json`, and running `send` again
never resends a photo.

**Handling a reply** (the "Mama replied" task):

For a continuation, read `shoot-notes.txt` if present and check the current versions (`status`)
against what was sent in WhatsApp. An answer to an earlier photo belongs to that version. Carry
forward applicable feedback to pending shots and preserve Sharim's recorded approvals. If Mama asks
what to review, briefly explain in Urdu which new photos are pending or ready, using `ask` for the
clarification. Her approval applies to the new photos she has received and clearly approved.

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

   **How Mama writes (these were misread before, read them this way):**

   | She writes | It means |
   |---|---|
   | "Perfect", «ٹھیک ہے», "bohat acha" **followed by** a suggestion ("Ab …", "agli mein …") | Approve the photo she's answering. The suggestion is for the **next** photos: run `feedback` on each shot that hasn't been made yet. Don't redo the approved one, and never use front feedback for this (it resets every shot). |
   | "Ab …" ("now …") | Refers to what comes next, not to the photo just sent. |
   | "… bhi banao", «یہ بھی بنائیں» ("make this too") | An **additional** photo. Nothing is rejected. If all six slots are used, tell Sharim. |
   | "sahi nahi", «ٹھیک نہیں» quoting one photo | Rejects only the quoted photo. |
   | A change with no quote or number, when several photos are out | Ask once which photo she means, with the numbers 1–6. Don't apply it to several shots on a guess. |
   | A later message that contradicts an earlier note (for example heels, then flats) | The newest message wins. Write the feedback so it says it replaces the earlier note. |
   | Sharim or Mama: "chhor do", "leave it", "bas videos bana do" | Approve the newest version of every remaining shot and go to step 7. Don't ask her again. |
   | Mama asks again about something Sharim already decided | Sharim's decision stands. Don't change it, and tell Sharim in one line. |

   `FEEDBACK.md` lists notes oldest first and says the newest wins. Notes in the category "Sharim" are
   the owner's and override Mama's earlier notes. The generator follows that.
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
   - A finished photo from an earlier shoot is moved to `~/Meraki/backups/<Outfit>-<timestamp>/` first. This shoot's own earlier picks are drafts and are overwritten.
   - The originals are already in `originals/`.
3. Only if Mama generated a picture herself and it is part of the set, add it to Stock and save it locally as
   `07-mama-original-logo-free.png`. Retouch only the area under the logo and keep every other pixel of her
   photo. Add it to `versions.json` with its Stock image ID. `finalize-local` keeps the entry on later runs.
4. `node scripts/whatsapp-review.mjs close <shoot>`. The watcher stops checking for this outfit. Do this even
   when another chat finished the shoot, or the watcher keeps waiting on Mama.
5. **Fabric.** If Mama or Sharim said what the outfit is made of, at intake or later, save it:
   `node $ENV scripts/photoshoot-assist.mjs set-details <shoot> --fabric "Velvet"`. Separate several with commas. It fills
   Fabric in the App's Garment Details. Save only what you were told. Never guess the fabric from a photo, and
   don't ask Mama just for this.
   Then tell Sharim the draft `<SKU>` (printed by `save-stock`) is ready.
6. Go straight on to step 8. Don't ask Mama anything.

**If Sharim doesn't want an approved photo shown** (for example a plain back customers may not like), run
`photoshoot-assist.mjs skip <shoot> <shot>` before `save-stock`, so it stays out of Stock, the local folder and the
email. For a back, also copy it to `videos/back-reference.jpg`, so Gemini knows what the back looks like (step 8).

**If a finalized photo changes before step 12**, approve the new version, then run `save-stock` and `finalize-local` again.
**After step 12** the drafts are gone, so start a new shoot from `originals/` with `--product <SKU>`.
Stock and the local folder must always match (see `PHOTO_GENERATION.md` → "Finalized photos").

## 8. Videos (Gemini), right after finalize

Gemini makes two 10-second 9:16 videos from the finalized photos. `scripts/gemini-video.mjs` drives the
Gemini web app with fixed steps, so the agent doesn't click through it.

With no style named, `make` picks two: a cuts video and `continuous-take`. The cuts video is `editorial-cuts` when
`04-back.jpg` is in the folder, and `editorial-cuts-no-back` when it isn't. For any other reduced photo set, pass
only the style names with all three references. If none has its full set, report the missing references to
Sharim. Carry any video direction recorded for this shoot into its brief.

| Style | References, in order | What it is |
|---|---|---|
| `editorial-cuts` | `02-side`, `03-neckline`, `04-back` | Three clean cuts between those compositions |
| `editorial-cuts-no-back` | `02-side`, `03-neckline`, `05-bottom` | Three clean cuts, never showing the back |
| `continuous-take` | `01-front`, `05-bottom`, `06-sleeves` | One uninterrupted shot from the front pose, down to the hem and back up |
| `continuous-floor` | `02-side`, `05-bottom`, `01-front` | An extra, for some locations only (see below). One uninterrupted shot: she turns to the camera and walks slowly across the floor |

**When `continuous-floor` applies.** It exists for locations with two different levels or areas, such as a grand
staircase with a hall below it. There `continuous-take` happens on the stairs, because it starts from the front
photo, so this adds the same outfit moving on the floor. In an ordinary one-level location (studio, room, garden,
courtyard), `continuous-take` is already on the floor and this would only repeat it: don't make it or offer it. Even with
stairs it isn't one of the two default videos. Make it only when Sharim asks. `02-side` must be a full-length photo taken on the
floor, not on the stairs, because the video starts from it.

**A back that must not be shown.** Without `04-back.jpg`, every prompt forbids showing her from behind. If
`videos/back-reference.jpg` exists, Gemini also gets it as a private fourth photo so it doesn't invent a design.
It is never sent, emailed or saved to Stock, and `finish` deletes it.

The prompt templates are `video-prompts/<style>.txt`. Change them there, not in a chat.

**Before every submission.** Gemini's video allowance is limited, and a submitted render can't be cancelled.

- The allowance is on `https://gemini.google.com/usage`, with its reset time. On Dec 28, after three videos it showed
  70% used and Gemini had greyed out "Create video". Plan on about three videos per reset, so a remake or an extra
  video may have to wait.
- Look at the open Gemini tabs for a render of the same outfit and style. Stopping the script or the chat
  doesn't stop Gemini. If one is there, wait for it and download it. Don't submit again. The script doesn't
  check this itself: it only knows about videos that finished downloading.
- The same scenes in a different order are the same video. Don't make both.
- When Sharim is directing the videos, reply with the style and the scene order in one line, and submit only
  after he confirms. If he changes the order after that, tell him the first render is already running and ask
  whether to keep it.
- Report the number of distinct videos by looking at the files, not by counting runs.

1. Look at the finalized photos and write `~/Meraki/images/<Outfit>/videos/garment.txt`: 2–4 plain
   sentences on the garment as the approved photos show it (colour, embroidery and where it sits, neckline
   details, trousers, footwear). This is the only part an agent writes.
2. `node scripts/gemini-video.mjs make "<Outfit>"`. It:
   - starts the Gemini browser if needed and stops with a clear message if Google is signed out
   - sets Create video, Portrait (9:16) and Video format, uploads the three references and fills the prompt
   - makes the styles one after the other, waiting up to 20 minutes for each. On Dec 28 two sent together both
     failed. Sent one at a time, each finished in a few minutes
   - downloads each into `videos/<outfit-slug>-<style>.mp4` (a remake becomes `-v2`, never an overwrite)
   - checks with `ffprobe` that each is 9:16 and at least 5 seconds long
   - records everything in `videos/videos.json`, including the Gemini chat link and source photo versions

   If a style fails, the script goes on to the other one, unless Gemini reached its limit. It never resends.

   **After a failure, open that Gemini chat and read what it says before doing anything else.**
   - It is still generating, or shows a video: wait and download it. Never resend.
   - It shows a temporary error ("I encountered an error", "I'm getting a lot of requests right now"): nothing
     was rendered. Wait a few minutes, then send that one style again, once and by itself. If it was the
     first of the two, let the other style go first. If it fails again, stop and report Gemini's exact words.
   - It reached a limit, isn't offering "Create video", or is signed out: report it with the reset time and don't resend.

   Never tell Sharim a video is on its way until its chat says Gemini is generating it.
3. **Watch every video before it is sent.** Extract frames across the whole clip (`ffmpeg -i <video> -vf
   "fps=3,scale=250:-1,tile=8x4" -frames:v 1 <sheet.jpg>`) and compare them with the finalized photos: the garment,
   slit and trim, no morphing, neckline modest, and no back view if the back is hidden. Gemini adds sound even
   though the prompt says silent, so tell Sharim to play it with the sound on. If a video is wrong, show
   Sharim and don't send it.
4. `node scripts/gemini-video.mjs send "<Outfit>"` sends every unsent video to Mama with a one-line
   description of each. It never asks her to choose, and `videos.json` stops a resend.
5. Go to step 9.

If Gemini is signed out: `node scripts/gemini-video.mjs browser` opens the window. Sharim signs in there by
hand (Google blocks sign-in in automated browsers). The profile keeps the session after that.

To test the Gemini steps without using a generation: `MERAKI_GEMINI_DRY_RUN=1 node scripts/gemini-video.mjs make "<Outfit>"`
stages everything and stops before Send. Close the staged tabs afterwards.

## 9. Email Saima

The package is **one** email with every finalized photo and every distinct video. A usual shoot sends all six
photos, `01-front.jpg … 06-sleeves.jpg`, then the videos.

The Black and Gold Embroidered Suit (Dec 21) was an exception, because Mama had generated a picture herself.
It is the example for a reduced set:

| Order | File | Shows |
|---|---|---|
| 1 | `01-front.jpg` | Full length, front |
| 2 | `02-side.jpg` | A different pose and part of the room (seated, reading) |
| 3 | `03-neckline.jpg` | Neckline and embroidery, close |
| 4 | `05-bottom.jpg` | Full length from another angle, both shoes visible |
| 5 | `07-mama-original-logo-free.png` | The picture Mama generated, without the logo |
| 6 | the videos | One continuous take, one with cuts |

Always keep the photos in number order. Leave out skipped shots, older
versions, drafts and repeated videos.

1. Copy the files into `~/Meraki/images/<Outfit>/email-to-mama/`. Copy them, don't move them. Clear out
   anything left from an earlier package first, and keep the total under 25 MB (Gmail's limit).
2. Check that each photo is identical to the finalized file beside it, and that each video plays.
3. Give Sharim the folder link and the draft below. He sends it.
4. Go on to step 10. Don't send the same videos again on WhatsApp
   unless he asks: `videos.json` tracks WhatsApp only and will still list them as unsent.

If Sharim said he wants to approve the videos first, prepare nothing for Mama, by email or WhatsApp, until he does.

- To: the address in `~/.config/meraki-photo-studio/delivery-email` (private, never print it in a chat or commit it).
- Subject: `<Outfit> photos and videos`. A short, warm body naming the outfit and the two video styles. Sign it "Sharim".
- Some Claude chats in T3 have a Gmail connector and some don't. Without one, Sharim sends it himself. With one, send
  it only when Sharim asks. Check the address against the last email he sent Saima, attach the files from
  `email-to-mama/`, then read the sent message back and confirm every attachment is there.

## 10. Ask Mama the price

Always do this before a shoot is finished. Sharim's rule, Dec 28.

1. `node scripts/whatsapp-review.mjs ask-price <shoot>` sends this once, and the watcher starts checking for her answer:

   > امی، <Outfit> کی تصویریں اور ویڈیوز مکمل ہو گئی ہیں۔ اس سوٹ کی قیمت کتنے ڈالر رکھنی ہے؟

   Skip it only if Sharim has already given the price or set it in Stock.
2. When she answers, save it: `node $ENV scripts/photoshoot-assist.mjs set-details <shoot> --price <dollars>`. Whole US
   dollars only. It refuses once the item is on the website.
   - If the amount or currency is unclear (a range, rupees, "same as last time"), `ask` her once. Never pick a number.
   - If Sharim gave a different price, his is final.
3. `ack` her message, `close <shoot>`, and tell Sharim the outfit, SKU and the price saved. Her answer is about the price
   only: don't repeat steps 7–9.

## 11. Publish (Sharim)

Sharim checks the Stock draft and publishes it. Never publish it for him.

## 12. Finish: keep only what Sharim wants

Sharim's rule: when a shoot is over, `~/Meraki/images/<Outfit>/` keeps only `originals/`, the finished photos and
`videos/`. Run this only after the email is sent and the price is set, or when he tells you to finish. It can't be undone.

1. `node $ENV scripts/photoshoot-assist.mjs finish <shoot> --dry-run` lists what would be deleted.
2. `node $ENV scripts/photoshoot-assist.mjs finish <shoot>` checks the finished photos, videos and Stock first, and
   deletes nothing if any check fails. Then it deletes the drafts, notes, prompts, email copies and WhatsApp log.
   Add `--no-videos` only if Sharim said this outfit gets none, and `--no-price` only if he said to finish without a price.
3. If it reports `keptButUnrecognised`, tell Sharim what those are. Never delete them, or anything else, by hand.

Do the final check below before running it.

### Final check before saying a shoot is done

- [ ] Every final photo is in the local folder, and `versions.json` lists the same version IDs as Stock.
- [ ] The Stock draft has the front as hero, and every image loads.
- [ ] Every distinct video is in `videos/`, plays, and is listed in `videos.json`.
- [ ] The outfit is closed in WhatsApp review (`waiting` no longer lists it).
- [ ] Mama's price is in Stock, and so is the fabric if anyone told us.
- [ ] Sharim has been told what is still open: publish, anything skipped.

**Stock holds photos only.** There is no place for product videos in the App or the shared database yet, so
videos live in the local folder. Never add a video to `product_images`: the Website reads that table as
photos. Say this plainly instead of reporting that videos are in the App.

## Sharim steps in

Sharim steps in **only in the "Meraki Photo Studio — Mama replied" chat**. Not in the generator's chat or
an outfit chat, and not by messaging Mama himself about photos.

- Start the message with the outfit name, so it makes sense on its own. Each run starts with a fresh
  memory. For example:
  - `Golden Rose: approve all and finish`
  - `Golden Rose side: flats, not heels`
  - `Golden Rose: leave it, make the videos`
- The task treats his message as final, overriding Mama's earlier notes:
  - **Approval:** `approve` the newest version of each shot he names (or every remaining one).
  - **A change:** write it in precise English and run
    `node $ENV scripts/photoshoot-assist.mjs feedback <shoot> <shot> <file> --category Sharim`.
    The same front rule applies: front feedback resets every shot.
  - Record it **at once**, then carry on with the normal steps. If everything is now approved, that means
    step 7, then 8 to 10, in the same run.
- The newest decision wins, whoever made it. **Never ask Mama about something Sharim decided.**
- If the message doesn't name an outfit and more than one is waiting, the task asks him which one.
  It doesn't guess.

## Stuck or failed generation

- The local timer re-sends the generator webhook once after 20 minutes, and alerts Sharim after 45.
- Most stalls are the Codex usage limit. The generator must report it in its thread rather than stop silently.
  When the limit resets, run `node $ENV scripts/photoshoot-assist.mjs status <shoot>` and run
  `photoshoot-assist.mjs retry <shoot>` (or the timer does it).
- **The generator can also stop with a good photo it never sent**, over a tiny difference it wasn't sure about. Before
  telling Sharim a photo is still coming, check that the generator's chat is running. If it stopped, look at its last
  image in `~/.codex/generated_images/` against the garment photos. If it's right, import it with `prepare-shoot` and
  `return`, then `send`. If it isn't, run `retry`.
- Several webhooks for one shoot are merged into one generator run, so an empty run ("nothing pending") is
  harmless and should end in one line.

## Models and usage

Image generation is the scarce part: it can only run on the Codex (ChatGPT) plan, so nothing else should
spend that plan's limit. Each image costs about 2 points of the weekly Codex limit. One evening on Dec 15
used 174% of the 5-hour limit, and most of it wasn't images: a long build chat re-reading 400k tokens,
medium effort it inherited, and Terra (which shares the Codex limit) for replies.

| Work | Runs on |
|---|---|
| Generating photos and sending them to Mama (`send`) | Codex GPT-6.2 Sol, low effort, own chat, fresh session each run (required) |
| Mama's replies (Urdu and Roman Urdu), Sharim's decisions, feedback, finalize, video garment text, email | Claude Opus 5.6, medium effort ("Mama replied") |
| Outfit intake (steps 1–2) | Claude Opus 5.6, medium effort, the project's default for new chats |
| "No reply / stuck photo" notice | Claude Haiku 5.5, low effort |
| Watching WhatsApp, the stuck-photo timer, driving Gemini, sending files | Local scripts, no model |

- **Never do build or troubleshooting work in a long-running Codex chat.** Every return re-reads the
  whole history, all of it against the limit photos need. Use Claude Code or a fresh chat, and keep
  the generator's chat for the generator.
- The generator's chat must stay on GPT-6.2 Sol, low effort. Its model comes from that chat's own
  settings, so don't change them by hand or bind the task to another chat.
- The generator sends photos itself, so delivery no longer needs a second Codex/Terra turn. Its prompt
  allows only `whatsapp-review.mjs send <shoot>`, and that script checks the recipient and never resends.
- **Check the model at the start of each outfit chat and "Mama replied" run.** On Dec 21 the outfit chat ran on
  Codex and hit the usage limit partway through a video. A chat keeps the model it was opened with, so changing the
  project default doesn't change "Mama replied": set that chat's model too.
- **Optional future test (not done):** run one shoot with the generator on GPT-6.1 Terra, low effort, and
  compare photo quality and usage with Sol. Switch back if the garment detail is worse.

Free DeepSeek models were too slow and misread Mama's Urdu, so don't use them for her replies.
