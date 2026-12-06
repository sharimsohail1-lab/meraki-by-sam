---
name: meraki-photo-studio
description: Prepare shoots, fill (never send) the ChatGPT message, and return user-selected image downloads.
version: 0.2.0
platforms: [linux]
---

# Meraki assisted Photo Studio

Use for preparing a queued Meraki shoot or returning an image the owner downloaded from ChatGPT. Work in the Admin App repository selected for this task. The private assistant environment is at `~/.config/meraki-photo-studio/assistant.env`; use it through Node's `--env-file`, never print its contents.

## Procedure

1. Use `terminal` to run `node --env-file="$HOME/.config/meraki-photo-studio/assistant.env" scripts/photoshoot-assist.mjs watch` in the Admin App repository. This reads Meraki jobs and prepares current tasks locally. It never claims a generation job or calls an image-generation provider.
2. For each returned `task` path, read its sibling `START-HERE.txt` and `PROMPT.txt`. Tell the owner the next photo and local folder to open. Include links to those local files. If `next` is `approval`, direct the owner to review the front photo in Photo Studio. If it is `review`, direct them to review their photos.
3. When the owner asks you to set up the photo in ChatGPT, run `node --env-file="$HOME/.config/meraki-photo-studio/assistant.env" scripts/photoshoot-assist.mjs open-chatgpt <task.json>`. It refuses a stale task, opens a fresh chat in the owner's ChatGPT desktop app, attaches only that task's files, fills PROMPT.txt, and stops. Tell the owner to check it and press Enter themselves. Never press Enter, click send, run it in a loop, or retry it more than once per request. Do not otherwise navigate, type, click, scrape, or download on ChatGPT; do not handle its credentials or attempt to evade its limits. If it reports the app is unreachable, the message box is missing, or the layout changed, stop and tell the owner to attach the files manually.
4. Return an image only when the owner names the specific downloaded file and shoot/task. If ambiguous, ask which file belongs to which task. Never choose the newest file from Downloads or infer that a file belongs to a shoot based on its name alone.
5. Use `terminal` to run `node --env-file="$HOME/.config/meraki-photo-studio/assistant.env" scripts/photoshoot-assist.mjs return <task.json> <explicit-image-path>`, passing paths as quoted arguments. This uploads to Meraki and marks the image unverified. It does not approve or publish it. On a stale-task or wrong-ratio error, stop and report the reason; do not crop, stretch, overwrite the task, or retry a database write blindly.
6. Tell the owner to inspect the result and accept it in Photo Studio. Prepare the next task only after that approval appears in the current shoot. Preserve versions and use the accepted front as the identity/setting reference.
7. When the owner finalizes photos or changes a finalized photo, keep Stock and `~/Meraki/images/<Shoot name>/` in sync as described in `PHOTO_GENERATION.md` → "Finalized photos: Stock and local folder". This is an owner-requested step, never a watcher tick.

## Watcher scope

Scheduled ticks may only read the queue and prepare local attachments/prompts. They must not import, approve, save to Stock, publish, run migrations, or alter repository history. Import requires the owner's specific file-return request. Existing repository approval rules still apply to unrelated work.

## Pitfalls and verification

- No app key or PIN: report that queue access is not configured. Do not ask for an OpenAI API key.
- ChatGPT app unreachable: the app must be started with `~/.config/codex-flags.conf` enabling the local control port. Do not edit that file or restart the app without the owner's go-ahead.
- Expired Vercel CLI sign-in: stop and ask the owner to sign in normally; do not disable protection.
- Missing garment evidence: tell the owner to supply it in Photo Studio and prepare a fresh task. Never invent unseen back embroidery.
- Import must return the shoot ID/status and an owner-review message. Refresh Photo Studio to confirm the image appears with no approval applied.
- The watcher needs the Omarchy machine awake and the Hermes scheduler running. Report actual service status rather than assuming scheduling is active.
