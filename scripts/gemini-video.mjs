// Makes the two outfit videos in the Gemini web app, with no AI agent driving the browser.
// Gemini is for video only. Photos come from Codex (see PHOTO_WORKFLOW.md).
import { spawn, execFile } from 'node:child_process';
import { copyFile, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const HOME = os.homedir();
const IMAGES = process.env.MERAKI_IMAGES_DIR || path.join(HOME, 'Meraki/images');
const PROFILE = path.join(HOME, '.local/share/meraki-gemini-chromium');
const PORT = 9335;
const PROMPTS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'video-prompts');
const GEMINI = 'https://gemini.google.com/app';
const WAIT_FOR_VIDEO = 20 * 60_000;

// Each style uses three finalized photos from ~/Meraki/images/<Outfit>/, in prompt order.
// The cuts style depends on the set: without a finalized back photo, the back is never shown.
export const STYLES = {
  'editorial-cuts': { refs:['02-side.jpg', '03-neckline.jpg', '04-back.jpg'],
    caption:'cuts between the side view, the neckline and the back' },
  'editorial-cuts-no-back': { refs:['02-side.jpg', '03-neckline.jpg', '05-bottom.jpg'],
    caption:'cuts between the side view, the neckline and the lower half' },
  'continuous-take': { refs:['01-front.jpg', '05-bottom.jpg', '06-sleeves.jpg'],
    caption:'one continuous shot, moving from the full outfit down to the hem and back up' },
  // Only for a location with stairs or a second level, and only when Sharim asks. In a one-level room
  // continuous-take is already on the floor. See PHOTO_WORKFLOW.md step 8.
  'continuous-floor': { refs:['02-side.jpg', '05-bottom.jpg', '01-front.jpg'],
    caption:'one continuous shot, walking slowly across the floor' },
};
export const defaultStyles = hasBack => [hasBack ? 'editorial-cuts' : 'editorial-cuts-no-back', 'continuous-take'];
// An approved back photo Sharim doesn't want shown. Gemini may see it, customers never do.
const BACK_REFERENCE = 'back-reference.jpg';
const NO_BACK = 'Never show her from behind, and never turn her back to the camera.';
const BACK_NOTE = `The fourth attached image is a private reference for the back of the garment. It is not a scene, and its composition is never used. ${NO_BACK}`;

export const slug = outfit => outfit.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const outfitDir = outfit => {
  if (!outfit || /[\/\\]|^\./.test(outfit) || outfit.length > 80) throw new Error('Use a plain outfit name.');
  return path.join(IMAGES, outfit);
};

export function buildPrompt(template, outfit, garment, back = '') {
  const text = garment.replace(/\s+/g, ' ').trim();
  if (text.length < 40) throw new Error('Write a garment description of at least one full sentence in videos/garment.txt.');
  const note = { reference:BACK_NOTE, hidden:NO_BACK }[back];
  return template.replaceAll('{{OUTFIT}}', outfit).replaceAll('{{GARMENT}}', text).trimEnd() + (note ? `\n\n${note}\n` : '\n');
}

const NO_VIDEO = 'Gemini is not offering "Create video" right now, most likely because its usage limit is close. Nothing was sent. The reset time is on https://gemini.google.com/usage';
const outOfVideos = message => message === NO_VIDEO || /reached your .*limit/i.test(message);

// The line in Gemini's answer that says it failed, if there is one.
export function geminiProblem(text) {
  const failed = /couldn.t (create|generate|do that)|encountered an error|getting a lot of requests|reached your .*limit|try again later/i;
  return text.replace(/check back to see when your video is ready/gi, '').split('\n').find(line => failed.test(line))?.trim().slice(0, 200) || '';
}

// Next free name, so a remake never overwrites a video Mama has already seen.
export function videoName(outfit, style, existing) {
  const base = `${slug(outfit)}-${style}`;
  for (let n = 1; ; n++) { const name = n === 1 ? `${base}.mp4` : `${base}-v${n}.mp4`; if (!existing.includes(name)) return name; }
}

const portOpen = () => new Promise(resolve => {
  const s = net.connect(PORT, '127.0.0.1', () => { s.end(); resolve(true); });
  s.on('error', () => resolve(false));
});

export async function ensureBrowser() {
  if (await portOpen()) return;
  await mkdir(PROFILE, { recursive:true, mode:0o700 });
  // Google refuses sign-in inside automated browsers, so this is an ordinary Chromium with its own
  // profile. Sharim signs in by hand once and the profile keeps the session.
  const child = spawn(process.env.MERAKI_GEMINI_CHROMIUM || 'chromium', [`--user-data-dir=${PROFILE}`, '--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${PORT}`, '--no-first-run', '--no-default-browser-check', GEMINI], { detached:true, stdio:'ignore' });
  child.unref();
  for (let i = 0; i < 30; i++) { if (await portOpen()) return; await new Promise(r => setTimeout(r, 1000)); }
  throw new Error('The Meraki Gemini browser did not start. Is the laptop awake and logged in?');
}

async function connect() {
  await ensureBrowser();
  const { chromium } = await import('playwright');
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`, { timeout:15_000 });
  return { browser, context:browser.contexts()[0] };
}

async function signedOut(page) {
  return (await page.getByRole('button', { name:'Sign in', exact:true }).count()) > 0;
}

export async function status() {
  const { browser, context } = await connect();
  try {
    const page = context.pages().find(p => p.url().startsWith('https://gemini.google.com/')) ?? await context.newPage();
    if (!page.url().startsWith('https://gemini.google.com/')) await page.goto(GEMINI, { waitUntil:'domcontentloaded' });
    await page.getByRole('textbox', { name:'Enter a prompt for Gemini' }).or(page.getByRole('button', { name:'Sign in', exact:true })).first().waitFor({ timeout:20_000 });
    return { browser:'running', signedIn:!(await signedOut(page)) };
  } finally { await browser.close(); }
}

async function submit(context, prompt, files) {
  const page = await context.newPage();
  await page.goto(GEMINI, { waitUntil:'domcontentloaded' });
  await page.getByRole('button', { name:'Upload & tools' }).or(page.getByRole('button', { name:'Sign in', exact:true })).first().waitFor({ timeout:20_000 });
  if (await signedOut(page)) throw new Error('Gemini is signed out. Run `node scripts/gemini-video.mjs browser` and sign in by hand in that window.');
  await page.getByRole('button', { name:'Upload & tools' }).click({ timeout:15_000 });
  // Gemini greys this out when too little of the allowance is left, sometimes only after the page has loaded.
  const unavailable = () => { throw new Error(NO_VIDEO); };
  await page.getByRole('menuitemcheckbox', { name:'Create video' }).click({ timeout:10_000 }).catch(unavailable);
  const intro = page.getByRole('button', { name:'Try it', exact:true });
  if (await intro.isVisible().catch(() => false)) await intro.click();
  const portrait = page.getByRole('button', { name:'Aspect ratio, Portrait (9:16)', exact:true });
  await page.getByRole('button', { name:/^Aspect ratio/ }).waitFor({ timeout:10_000 }).catch(unavailable);
  if (!await portrait.isVisible()) {
    await page.getByRole('button', { name:/^Aspect ratio/ }).click();
    await page.getByRole('menuitemradio', { name:'Portrait (9:16)', exact:true }).click();
  }
  if (!await page.getByRole('button', { name:'Format, Video', exact:true }).isVisible().catch(() => false)) {
    await page.getByRole('button', { name:/^Format/ }).click();
    await page.getByRole('menuitemradio', { name:'Video', exact:true }).click();
  }
  await page.getByRole('button', { name:'Upload & tools' }).click({ timeout:8_000 });
  const chooser = page.waitForEvent('filechooser', { timeout:10_000 });
  await page.getByRole('menuitem', { name:/^Files/ }).click({ timeout:8_000 });
  await (await chooser).setFiles(files);
  await page.getByRole('textbox', { name:'Enter a prompt for Gemini' }).fill(prompt, { timeout:12_000 });
  // Gemini shows one "Remove attachment" button per staged file once the upload finishes.
  const staged = page.getByRole('button', { name:'Remove attachment', exact:true });
  for (let i = 0; (await staged.count()) !== files.length; i++) {
    if (i > 60) throw new Error(`Gemini staged ${await staged.count()} of ${files.length} reference photos.`);
    await page.waitForTimeout(1_000);
  }
  await portrait.waitFor({ timeout:5_000 });
  await page.getByRole('button', { name:'Format, Video', exact:true }).waitFor({ timeout:5_000 });
  if (process.env.MERAKI_GEMINI_DRY_RUN === '1') throw new Error('Dry run: everything is staged in Gemini, nothing was sent.');
  await page.getByRole('button', { name:'Send message', exact:true }).click({ timeout:10_000 });
  // Gemini can take minutes to open the chat's own page. The prompt is already sent, so a slow page is
  // not a failure: waitAndSave keeps watching this tab.
  await page.waitForURL(url => url.pathname !== '/app', { timeout:120_000, waitUntil:'commit' }).catch(() => {});
  return page;
}

async function waitAndSave(page, dest) {
  const download = page.getByRole('button', { name:'Download video', exact:true }).last();
  const deadline = Date.now() + WAIT_FOR_VIDEO;
  while (!(await download.isVisible().catch(() => false))) {
    const problem = geminiProblem(await page.locator('main').innerText().catch(() => ''));
    if (problem) throw new Error(`Gemini: ${problem}`);
    if (Date.now() > deadline) throw new Error(`Gemini did not finish within ${WAIT_FOR_VIDEO / 60_000} minutes. Its chat is ${page.url()}`);
    await page.waitForTimeout(10_000);
  }
  const clicked = Date.now();
  const event = page.waitForEvent('download', { timeout:120_000 });
  await download.click();
  const file = await event;
  try { await file.saveAs(dest); return; }
  catch {
    // Over CDP Playwright sometimes loses its temp copy. Chromium still writes to ~/Downloads.
    const dir = path.join(HOME, 'Downloads');
    for (let i = 0; i < 30; i++) {
      const recent = [];
      for (const name of await readdir(dir).catch(() => [])) {
        if (!/^gemini_generated_video.*\.mp4$/.test(name)) continue;
        const s = await stat(path.join(dir, name));
        if (s.mtimeMs >= clicked - 2_000) recent.push([s.mtimeMs, name]);
      }
      if (recent.length) { await copyFile(path.join(dir, recent.sort().at(-1)[1]), dest); return; }
      await new Promise(r => setTimeout(r, 2_000));
    }
    throw new Error('The video was ready but could not be downloaded. Download it from the Gemini chat: ' + page.url());
  }
}

export async function probe(file) {
  const { stdout } = await promisify(execFile)('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=duration', '-of', 'json', file]);
  const info = JSON.parse(stdout);
  const { width, height } = info.streams[0], duration = Number(info.format.duration);
  if (Math.abs(width / height - 9 / 16) > 0.02) throw new Error(`${path.basename(file)} is ${width}×${height}, not 9:16.`);
  if (!(duration >= 5)) throw new Error(`${path.basename(file)} is only ${duration.toFixed(1)} s long.`);
  return { width, height, seconds:Math.round(duration * 10) / 10 };
}

async function readManifest(dir) {
  try { return JSON.parse(await readFile(path.join(dir, 'videos.json'), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return { videos:[] }; }
}

export async function make(outfit, styles) {
  const dir = outfitDir(outfit), videos = path.join(dir, 'videos');
  await mkdir(videos, { recursive:true });
  const garment = await readFile(path.join(videos, 'garment.txt'), 'utf8').catch(() => {
    throw new Error(`Write the garment description first: ${path.join(videos, 'garment.txt')}`);
  });
  const has = file => stat(file).then(() => true, () => false);
  const hasBack = await has(path.join(dir, '04-back.jpg')), reference = path.join(videos, BACK_REFERENCE);
  const back = hasBack ? '' : await has(reference) ? 'reference' : 'hidden';
  const jobs = [];
  for (const style of styles ?? defaultStyles(hasBack)) {
    if (!STYLES[style]) throw new Error(`Unknown style ${style}. Use ${Object.keys(STYLES).join(' or ')}.`);
    const files = STYLES[style].refs.map(f => path.join(dir, f));
    for (const f of files) await stat(f).catch(() => { throw new Error(`Missing ${f}. Run finalize-local first.`); });
    if (back === 'reference') files.push(reference);
    jobs.push({ style, files, prompt:buildPrompt(await readFile(path.join(PROMPTS, `${style}.txt`), 'utf8'), outfit, garment, back) });
  }
  const sources = JSON.parse(await readFile(path.join(dir, 'versions.json'), 'utf8').catch(() => 'null'));
  const { browser, context } = await connect();
  const made = [], failed = [];
  try {
    // One at a time: Gemini refused both when they were sent together. A failed style is never resent
    // here, and the next one is a different video, so nothing is rendered twice.
    for (const job of jobs) {
      if (failed.some(f => outOfVideos(f.error))) { failed.push({ style:job.style, error:'Not sent: Gemini is out of videos for now.' }); continue; }
      const manifest = await readManifest(videos);
      const name = videoName(outfit, job.style, [...(await readdir(videos)), ...manifest.videos.map(v => v.file)]);
      try {
        const page = await submit(context, job.prompt, job.files);
        await waitAndSave(page, path.join(videos, name));
        const info = await probe(path.join(videos, name));
        await writeFile(path.join(videos, `${name.replace(/\.mp4$/, '')}.prompt.txt`), job.prompt);
        manifest.videos.push({ file:name, style:job.style, ...info, refs:job.files.map(f => path.basename(f)), sources, chat:page.url(), madeAt:new Date().toISOString(), sentAt:'' });
        await writeFile(path.join(videos, 'videos.json'), JSON.stringify(manifest, null, 2));
        made.push({ file:path.join(videos, name), ...info });
      } catch (error) { failed.push({ style:job.style, error:error.message }); }
    }
  } finally { await browser.close(); }
  if (failed.length) process.exitCode = 1;
  return { outfit, made, failed };
}

// Sends every unsent video with a short description. Mama is never asked to choose: all versions are kept.
export async function send(outfit) {
  const videos = path.join(outfitDir(outfit), 'videos');
  const manifest = await readManifest(videos);
  const pending = manifest.videos.filter(v => !v.sentAt);
  if (!pending.length) return { outfit, sent:0 };
  const { sendFile, releaseLock } = await import('./whatsapp-review.mjs');
  const sent = [];
  try {
    for (const v of pending) {
      const caption = `Mama, ${outfit} ki video: ${STYLES[v.style]?.caption ?? 'outfit video'}.`;
      await sendFile(path.join(videos, v.file), caption);
      v.sentAt = new Date().toISOString();
      await writeFile(path.join(videos, 'videos.json'), JSON.stringify(manifest, null, 2));
      sent.push(v.file);
    }
  } finally { releaseLock(); }
  return { outfit, sent:sent.length, files:sent };
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const usage = 'Gemini videos (video only, never photos)\n'
    + 'browser: start the Meraki Gemini Chromium (port 9335) and report whether it is signed in\n'
    + 'make <Outfit> [style ...]: make the videos from ~/Meraki/images/<Outfit>/ into its videos/ folder, one at a time\n'
    + `  styles: ${Object.keys(STYLES).join(', ')}\n`
    + '  needs videos/garment.txt: 2–4 sentences describing the garment as the approved photos show it\n'
    + 'send <Outfit>: send each unsent video to Mama with a short description (never asks her to choose)\n'
    + 'Prompts: video-prompts/*.txt. Workflow: PHOTO_WORKFLOW.md step 8.';
  if (command === 'browser') return status();
  if (command === 'make' && args.length >= 1) return make(args[0], args.length > 1 ? args.slice(1) : undefined);
  if (command === 'send' && args.length === 1) return send(args[0]);
  console.log(usage);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(r => { if (r) console.log(JSON.stringify(r, null, 2)); process.exit(); }).catch(error => { console.error(error.message); process.exit(1); });
}
