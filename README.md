# meraki-by-sam

Private Admin App for Meraki by Saima: a mobile-first PWA on Vercel with a Supabase database.
The public storefront is a separate repository that shares the same database.

Start with **`AGENTS.md`**. It's the instruction file for every agent and for people
(`CLAUDE.md` and `GEMINI.md` point to it).

| Document | What it covers |
|---|---|
| `AGENTS.md` | Stack, working agreement, migrations, field contracts, domain rules |
| `ACCOUNTS.md` | Which GitHub and Vercel accounts this project uses |
| `WEBSITE_CONTRACT.md` | Everything the storefront reads from this app's database |
| `PHOTO_WORKFLOW.md` | Every outfit, start to finish: WhatsApp with Mama, photos, Stock, local folder, videos, email |
| `PHOTO_GENERATION.md` | Rules for the photos themselves (garment fidelity, neckline, poses, shoes, corrections) |
| `PHOTOSHOOTS.md` | Photo shoot internals: local record, webhook, timer, Stock |
| `video-prompts/` | The two Gemini video prompt templates |

Local scripts (run from this folder):

- `scripts/whatsapp-review.mjs`: the only way to message Mama, plus the reply watcher
- `scripts/photoshoot-assist.mjs`: the local shoot record: queue, feedback, approvals, Stock, local folder and cleanup
- `scripts/gemini-video.mjs`: makes and sends the outfit videos in Gemini

Tests: `npm run test:whatsapp`, `npm run test:photoshoots`, `npm run test:shoots`.
