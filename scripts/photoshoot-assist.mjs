import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { assistedStep, LOOK_OPTIONS } from '../lib/photoshoot-core.mjs';
import { imageSet } from '../lib/photoshoot-images.mjs';
import { createStore, postHook, shotOf, UUID } from './shoot-store.mjs';
import { acceptedVersions, assertFinished, checkStock, findProduct, saveStock, setDetails } from './shoot-stock.mjs';

const IMAGES = () => process.env.MERAKI_IMAGES_DIR || path.join(os.homedir(), 'Meraki/images');
const exists = file => access(file).then(() => true, () => false);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// Only save-stock, create --product and finish talk to the App.
export function createAppClient(env = process.env) {
  const base = new URL(env.MERAKI_APP_URL);
  if (base.protocol !== 'https:' && !['localhost','127.0.0.1'].includes(base.hostname)) throw new Error('Use HTTPS for Meraki.');
  const key = env.MERAKI_AGENT_KEY;
  const pin = env.MERAKI_ADMIN_PIN;
  if (!key && !pin) throw new Error('Set MERAKI_AGENT_KEY or MERAKI_ADMIN_PIN in the private assistant environment file.');
  const auth = key ? { 'x-meraki-agent-key':key } : { 'x-meraki-pin':pin };
  return async (route, payload) => {
    let response;
    if (env.MERAKI_USE_VERCEL_CLI === '1') {
      // The CLI rejects curl config files. A private header file keeps credentials out of argv.
      const [header, value] = Object.entries(auth)[0];
      if (/[\r\n]/.test(value)) throw new Error('Invalid Meraki credential.');
      const temp = await mkdtemp(path.join(os.tmpdir(), 'meraki-headers-'));
      const headers = path.join(temp, 'headers');
      let body;
      try {
        await writeFile(headers, `${header}: ${value}\nContent-Type: application/json\n`, { mode:0o600 });
        body = await new Promise((resolve, reject) => {
          const child = spawn(env.MERAKI_VERCEL_BIN || 'vercel', ['curl', new URL(route, base).href, '--scope', env.MERAKI_VERCEL_SCOPE || 'meraki-by-sam', '--', '--silent', '--request', 'POST', '--header', `@${headers}`, '--data-binary', '@-'], { stdio: ['pipe','pipe','pipe'], timeout:90_000 });
          let text = '';
          child.stdout.on('data', c => { text += c; });
          child.stderr.resume();
          child.on('error', () => reject(new Error('Could not start the authenticated Vercel CLI.')));
          child.on('close', code => code ? reject(new Error('Vercel request failed. Check CLI sign-in.')) : resolve(text));
          child.stdin.on('error', () => {});
          child.stdin.end(JSON.stringify(payload));
        });
      } finally { await rm(temp, { recursive:true, force:true }); }
      try { response = JSON.parse(body); } catch { throw new Error('Meraki returned a non-JSON response. Check deployment access.'); }
    } else {
      const r = await fetch(new URL(route, base), { method:'POST', redirect:'error', headers:{'Content-Type':'application/json',...auth}, body:JSON.stringify(payload), signal:AbortSignal.timeout(60_000) });
      try { response = await r.json(); } catch { throw new Error('Meraki returned a non-JSON response. Check deployment access.'); }
      if (!r.ok) throw new Error(response.error || `Meraki request failed (${r.status}).`);
    }
    if (response.error) throw new Error(response.error);
    return response;
  };
}

// Puts everything the next photo needs in one folder: the references, the prompt and all feedback.
export async function prepareStep(job, store) {
  const shootDir = store.dir(job.id);
  const feedback = job.state.shots.filter(shot => shot.feedback.length);
  let feedbackFile;
  if (feedback.length) {
    feedbackFile = path.join(shootDir, 'FEEDBACK.md');
    const history = feedback.map(shot => `## ${shot.label}\n\n${shot.feedback.map(note => `- ${note.at} · ${note.category}: ${note.text}`).join('\n')}`).join('\n\n');
    await writeFile(feedbackFile, `# Saved owner feedback\n\nNotes are oldest first. When two notes disagree, the newest one wins.\nCategory \"Sharim\" is the owner's own decision: it is final and overrides any earlier note from Mama.\n\n${history}\n`, { mode:0o600 });
  }
  const step = assistedStep({ ...job, t3Enabled:true });
  if (step.type !== 'generate') return { id:job.id, next:step.type };
  const dir = path.join(shootDir, `${step.shot}-r${job.revision}`);
  await mkdir(dir, { recursive:true, mode:0o700 });
  for (const a of step.attachments) await copyFile(store.file(job.id, a.file), path.join(dir, a.name));
  const manifest = { job_id:job.id, revision:job.revision, shot:step.shot, attachments:step.attachments.map(a => a.name), prompt:step.prompt };
  await writeFile(path.join(dir, 'task.json'), JSON.stringify(manifest, null, 2), { mode:0o600 });
  return { id:job.id, revision:job.revision, shot:step.shot, task:path.join(dir, 'task.json'), feedbackFile };
}

export async function currentJob(manifest, store) {
  const job = await store.get(manifest.job_id), step = assistedStep(job);
  if (job.revision !== manifest.revision || step.type !== 'generate' || step.shot !== manifest.shot) throw new Error('This task is stale. Prepare the current shoot again.');
  return job;
}

export async function returnImage(manifest, filename, store, stockDescription = '') {
  await currentJob(manifest, store);
  const bytes = await readFile(filename);
  const meta = await sharp(bytes, { limitInputPixels:40_000_000 }).metadata();
  if (!meta.width || meta.width * 16 !== meta.height * 9) throw new Error('Return an exact 9:16 image. Nothing was saved; no cropping or stretching was applied.');
  const { job } = await store.addVersion(manifest.job_id, { shot:manifest.shot, files:await imageSet(bytes), prompt:manifest.prompt, stockDescription }, manifest.revision);
  return { id:job.id, revision:job.revision, status:job.status, message:'Saved for review. No photo was approved or published.' };
}

const MINUTE = 60_000;
export const STUCK_RETRY_AFTER = 20 * MINUTE, STUCK_ALERT_AFTER = 45 * MINUTE;
// A generate step that sits unchanged means the T3 generator never ran or failed quietly (for
// example a Codex usage limit). Retry the webhook once, then tell Sharim once. Shoots untouched
// for a day are ignored so abandoned drafts never alert.
export function stuckChecks(jobs, memory, now) {
  const next = {}, retry = [], alert = [];
  for (const job of jobs) {
    if (now - Date.parse(job.updated_at) > 24 * 60 * MINUTE) continue;
    const step = assistedStep(job);
    if (step.type !== 'generate') continue;
    const shot = job.state.shots.find(s => s.key === step.shot);
    const signature = `${step.shot}:${shot.round ?? 0}:${shot.versions.length}`;
    const seen = memory[job.id]?.signature === signature ? memory[job.id] : { signature, since:Date.parse(job.updated_at) };
    const entry = next[job.id] = { ...seen };
    if (now - entry.since >= STUCK_RETRY_AFTER && !entry.retried) { retry.push(job.id); entry.retried = true; }
    if (now - entry.since >= STUCK_ALERT_AFTER && !entry.alerted) {
      alert.push({ id:job.id, outfit:job.name, shot:step.shot, minutes:Math.round((now - entry.since) / MINUTE) });
      entry.alerted = true;
    }
  }
  return { memory:next, retry, alert };
}

// Run by the local timer. It reads only this computer's files.
export async function checkStuck(store, now = Date.now()) {
  await mkdir(store.root, { recursive:true, mode:0o700 });
  const file = path.join(store.root, '.stuck-state.json');
  const memory = JSON.parse(await readFile(file, 'utf8').catch(() => '{}'));
  const result = stuckChecks(await store.list(), memory, now);
  for (const id of result.retry) {
    try { console.error(new Date().toISOString(), 'generator retried', id, (await store.retry(id)).generator); }
    catch (error) { console.error('Generator retry failed:', id, error.message); }
  }
  for (const a of result.alert) {
    spawn('notify-send', ['Meraki photos', `${a.outfit}: the ${a.shot} photo has waited ${a.minutes} min. The generator may be out of Codex usage.`], {stdio:'ignore'}).on('error', () => {});
    try { await postHook(path.join(os.homedir(), '.config/meraki-photo-studio/no-reply-webhook.url'), { event:'photoshoot.stuck', key:`${a.id}:${result.memory[a.id].signature}`, ...a }); }
    catch (error) { console.error('Stuck alert failed:', error.message); }
  }
  await writeFile(file, JSON.stringify(result.memory), { mode:0o600 });
  return { retried:result.retry.length, alerted:result.alert.length };
}

// Owner default: a slim model, rotating complexion (brown, white) and hair (black, red-brown)
// from one outfit to the next so every combination appears.
export const MODEL_ROTATION = [
  { complexion:'Medium', hair:'Black' },
  { complexion:'Fair', hair:'Red-brown' },
  { complexion:'Medium', hair:'Red-brown' },
  { complexion:'Fair', hair:'Black' },
];
export function nextModelLook(previous = {}) {
  const i = MODEL_ROTATION.findIndex(m => m.complexion === previous.complexion && m.hair === previous.hair);
  return MODEL_ROTATION[(i + 1) % MODEL_ROTATION.length];
}

const PHOTO = /\.(jpe?g|png|webp)$/i;
async function readReferences(files) {
  const references = [];
  for (const file of files) references.push({ name:path.basename(file), bytes:await sharp(await readFile(file)).rotate().resize(2400, 2400, { fit:'inside', withoutEnlargement:true }).webp({ quality:94 }).toBuffer() });
  return references;
}

const outfitDir = name => {
  if (!name || /[\/\\]|^\./.test(name) || name.length > 80) throw new Error('Use a plain outfit name.');
  return path.join(IMAGES(), name);
};

// Background and mood are Mama's answer to the intake question, so they are required.
export async function createShoot(name, dir, store, { background, mood, complexion, hair, notes = '', product = null } = {}) {
  outfitDir(name);
  for (const [key, value] of Object.entries({ complexion, hair })) if (value && !LOOK_OPTIONS[key].includes(value)) throw new Error(`Unknown ${key} "${value}". Use ${LOOK_OPTIONS[key].join(' | ')}.`);
  if (!LOOK_OPTIONS.background.includes(background) || !LOOK_OPTIONS.mood.includes(mood)) throw new Error(`Ask Mama first, then pass --background (${LOOK_OPTIONS.background.join(' | ')}) and --mood (${LOOK_OPTIONS.mood.join(' | ')}).`);
  const open = (await store.list()).find(j => j.name.toLowerCase() === name.toLowerCase());
  if (open) throw new Error(`"${name}" already has a shoot in progress (${open.id}). Continue it, or cancel it first.`);
  const files = (await readdir(dir)).filter(f => PHOTO.test(f)).sort();
  if (!files.length || files.length > 12) throw new Error('Put 1–12 garment photos (JPEG, PNG or WebP) in the folder.');
  const settings = { age:LOOK_OPTIONS.age[0], build:'Slim', ...nextModelLook(await store.lastSettings()), ...(complexion && { complexion }), ...(hair && { hair }), background, mood };
  const { job, generator } = await store.create({ name, notes, settings, product, references:await readReferences(files.map(f => path.join(dir, f))) });
  return { id:job.id, name, revision:job.revision, references:files.length, settings, sku:job.sku || 'assigned at save-stock', generator };
}

export const FEEDBACK_CATEGORIES = { mama:'Mama (WhatsApp)', sharim:'Sharim' };

export async function addFeedback(id, key, text, store, category = FEEDBACK_CATEGORIES.mama) {
  if (!Object.values(FEEDBACK_CATEGORIES).includes(category)) throw new Error(`Unknown feedback category "${category}". Use Sharim, or leave it out for Mama.`);
  const { job, generator } = await store.feedback(id, key, category, text);
  return { id, shot:key, category, revision:job.revision, generator };
}

// Approves only the newest version, so a late reply can't approve a photo that was already replaced.
export async function approveVersion(id, key, versionId, store) {
  const shot = shotOf(await store.get(id), key);
  if (shot.accepted_id === versionId && shot.versions.at(-1)?.id === versionId) return { id, shot:key, alreadyApproved:true };
  const { job, generator } = await store.approve(id, key, versionId);
  return { id, shot:key, versionId, revision:job.revision, generator };
}

export async function status(id, store) {
  const job = await store.get(id);
  return { id:job.id, name:job.name, revision:job.revision, status:job.status, sku:job.sku, shots:job.state.shots.map(s => {
    const newest = s.versions.at(-1);
    return { shot:s.key, status:s.status, versions:s.versions.length, newest:newest?.id || '', approved:s.accepted_id, file:newest ? store.file(id, newest.image.files.master) : '' };
  }) };
}

const shotFile = (index, key) => `${String(index + 1).padStart(2, '0')}-${key}.jpg`;

export async function finalizeLocal(id, store) {
  const job = await store.get(id);
  assertFinished(job);
  if (!job.product_id) throw new Error('Save the photos to Stock first, so Stock and the local folder stay in sync.');
  const dir = outfitDir(job.name);
  await mkdir(dir, { recursive:true });
  const previous = JSON.parse(await readFile(path.join(dir, 'versions.json'), 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; return '{"files":[]}'; }));
  // This shoot's earlier picks are drafts and get overwritten. Anything else with the same name was
  // finished work from before this shoot, so it is moved aside.
  const ours = previous.shoot_id === id ? previous.files : [];
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const backup = path.join(path.dirname(IMAGES()), 'backups', `${job.name}-${stamp}`);
  const names = new Set(job.state.shots.map((s, i) => shotFile(i, s.key)));
  const files = [], changed = [];
  let backedUp = false;
  for (const [i, shot] of job.state.shots.entries()) {
    const file = shotFile(i, shot.key), dest = path.join(dir, file), old = ours.find(f => f.file === file);
    const version = shot.versions.find(v => v.id === shot.accepted_id), present = await exists(dest);
    if (present && version && old?.version_id === version.id && old.sha256 === sha256(await readFile(dest))) { files.push(old); continue; }
    if (present && !old) { await mkdir(backup, { recursive:true }); await rename(dest, path.join(backup, file)); backedUp = true; }
    if (!version) { await rm(dest, { force:true }); continue; }
    const jpeg = await sharp(await readFile(store.file(id, version.image.files.master))).jpeg({ quality:92 }).toBuffer();
    await writeFile(dest, jpeg);
    files.push({ file, shot:shot.key, version_id:version.id, sha256:sha256(jpeg) });
    changed.push(file);
  }
  // Photos added by hand, such as a picture Mama made herself, stay listed.
  files.push(...ours.filter(f => !names.has(f.file)));
  await writeFile(path.join(dir, 'versions.json'), JSON.stringify({ shoot_id:id, shoot_revision:job.revision, stock_product_id:job.product_id, stock_sku:job.sku, finalized_on:new Date().toISOString().slice(0, 10), files }, null, 2) + '\n');
  return { dir, changed, unchanged:files.length - changed.length, backup:backedUp ? backup : '' };
}

// Owner rule: when a shoot is over, his folder keeps only the garment photos, the finished photos and
// the videos. Everything else goes, including every draft. This can't be undone, so nothing is deleted
// until the finished files and Stock have both been checked.
export async function finishShoot(id, store, api, { dryRun = false, noVideos = false, noPrice = false } = {}) {
  const job = await store.get(id), dir = outfitDir(job.name), videos = path.join(dir, 'videos');
  assertFinished(job);
  if (!job.product_id) throw new Error('This shoot is not in Stock yet. Run save-stock and finalize-local first.');
  const manifest = JSON.parse(await readFile(path.join(dir, 'versions.json'), 'utf8').catch(() => '{"files":[]}'));
  for (const { shot, version } of acceptedVersions(job)) {
    const f = manifest.shoot_id === id && manifest.files.find(x => x.shot === shot.key && x.version_id === version.id);
    const bytes = f && await readFile(path.join(dir, f.file)).catch(() => null);
    if (!bytes || sha256(bytes) !== f.sha256) throw new Error(`The finished ${shot.key} photo is missing or out of date in ${dir}. Run finalize-local. Nothing was deleted.`);
  }
  if (!(await readdir(path.join(dir, 'originals')).catch(() => [])).some(f => PHOTO.test(f))) throw new Error(`There are no garment photos in ${path.join(dir, 'originals')}. Nothing was deleted.`);
  const clips = (await readdir(videos).catch(() => [])).filter(f => f.endsWith('.mp4'));
  const listed = JSON.parse(await readFile(path.join(videos, 'videos.json'), 'utf8').catch(() => '{"videos":[]}')).videos.map(v => v.file);
  const lost = listed.filter(f => !clips.includes(f));
  if (lost.length) throw new Error(`These videos are missing: ${lost.join(', ')}. Nothing was deleted.`);
  if (!clips.length && !noVideos) throw new Error('There are no videos yet. If this outfit is not getting any, add --no-videos. Nothing was deleted.');
  const stock = await checkStock(job, api);
  if (!stock.verified) throw new Error(`Stock is not complete: ${stock.problems.join(', ')}. Nothing was deleted.`);

  // Owner rule: Mama is asked for the price before a shoot is over, and finishing deletes her answer.
  const { data:[product] } = await api('/api/db', { table:'products', action:'select', columns:'id,price', filter:JSON.stringify({ id:job.product_id }) });
  if (!(product?.price > 0) && !noPrice) throw new Error('This outfit has no price in Stock yet. Ask Mama with whatsapp-review.mjs ask-price, then save her answer with set-details. If Sharim says to finish without one, add --no-price. Nothing was deleted.');

  const remove = [];
  const add = async file => { if (await exists(file)) remove.push(file); };
  for (const f of ['versions.json', 'shoot-notes.txt', 'intake-question.txt', 'originals/source.json', 'videos/garment.txt', 'videos/back-reference.jpg', 'videos/videos.json']) await add(path.join(dir, f));
  for (const f of await readdir(videos).catch(() => [])) if (f.endsWith('.prompt.txt')) remove.push(path.join(videos, f));
  // The email folder only holds copies. Anything in it that isn't a copy is kept and reported.
  const kept = new Set();
  for (const folder of [dir, videos]) for (const f of await readdir(folder, { withFileTypes:true }).catch(() => [])) if (f.isFile()) kept.add(sha256(await readFile(path.join(folder, f.name))));
  const email = path.join(dir, 'email-to-mama');
  for (const f of await readdir(email).catch(() => [])) if ((await stat(path.join(email, f))).isFile() && kept.has(sha256(await readFile(path.join(email, f))))) remove.push(path.join(email, f));
  // Drafts, feedback and the WhatsApp log. This must match intakeId in whatsapp-review.mjs.
  await add(path.join(store.root, `intake-${job.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60)}`));
  await add(store.dir(id));
  if (dryRun) return { outfit:job.name, wouldDelete:remove };

  await store.remember({ id, name:job.name, sku:job.sku, product_id:job.product_id, settings:job.state.settings, created_at:job.created_at, finished_at:new Date().toISOString() });
  for (const target of remove) await rm(target, { recursive:true, force:true });
  if (!(await readdir(email).catch(() => ['none'])).length) await rm(email, { recursive:true });
  const left = [];
  for (const f of await readdir(dir, { withFileTypes:true })) {
    if (f.isDirectory() ? !['originals', 'videos'].includes(f.name) : !PHOTO.test(f.name) && !/\.mp4$/i.test(f.name)) left.push(f.name);
  }
  return { outfit:job.name, sku:job.sku, folder:dir, deleted:remove.length, keptButUnrecognised:left };
}

const HELP = `Meraki photo shoots. The record is kept on this computer; the App is used only for Stock.
create <Outfit name> <photo-folder> --background <B> --mood <M> [--complexion <C>] [--hair <H>] [--notes-file f] [--product <SKU>]: start a shoot with Mama's background and mood; the model look rotates automatically unless Sharim chose one. --product adds the photos to an existing Stock item
list: shoots in progress
status <shoot>: shots, versions, approvals and the newest photo's file
pending-t3: shoots with a photo to make
prepare-shoot <shoot>: put the next photo's references and prompt in one folder
return <task.json> <image> [description.txt]: save a made photo for review; the description is for the Stock draft
feedback <shoot> <shot> <text-file> [--category Sharim]: record Mama's correction, or Sharim's final decision (triggers a redo)
approve <shoot> <shot> <newest-version-id>
skip <shoot> <shot>: leave a photo out of this shoot
add-references <shoot> <photo> ...: add garment photos, for example a back view Mama sent later
retry <shoot>: ask the generator again
cancel <shoot>: stop a shoot. Its files stay until deleted by hand
save-stock <shoot>: save the approved photos to Stock as a draft and check them
set-details <shoot> [--price <dollars>] [--fabric "Velvet, Chiffon"]: save Mama's price and the fabric you were told to the unpublished Stock draft
finalize-local <shoot>: put the approved photos in ~/Meraki/images/<Outfit>/
finish <shoot> [--dry-run] [--no-videos] [--no-price]: the shoot is over. Keeps the garment photos, finished photos and videos, and deletes the rest for good
watch: retry or report a stuck photo (run by the local timer)
Workflow: PHOTO_WORKFLOW.md`;

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const store = createStore(), id = args[0], shoot = UUID.test(id || '');
  const print = value => console.log(JSON.stringify(value));
  const flag = name => { const i = args.indexOf(`--${name}`); return i > 0 ? args[i + 1] : undefined; };
  if (!command || command === '--help') return console.log(HELP);
  if (command === 'list') return print((await store.list()).map(j => ({ id:j.id, name:j.name, status:j.status, updated_at:j.updated_at })));
  if (command === 'pending-t3') return print((await store.list()).filter(j => assistedStep(j).type === 'generate').map(({ id, revision }) => ({ id, revision })));
  if (command === 'watch') { const r = await checkStuck(store); if (r.retried || r.alerted) print(r); return; }
  if (command === 'create' && args.length >= 6) {
    const notesFile = flag('notes-file'), sku = flag('product');
    const notes = notesFile ? (await readFile(notesFile, 'utf8')).trim().slice(0, 2000) : '';
    return print(await createShoot(args[0], args[1], store, { background:flag('background'), mood:flag('mood'), complexion:flag('complexion'), hair:flag('hair'), notes, product:sku ? await findProduct(createAppClient(), sku) : null }));
  }
  if (command === 'return' && (args.length === 2 || args.length === 3)) return print(await returnImage(JSON.parse(await readFile(args[0], 'utf8')), args[1], store, args[2] ? await readFile(args[2], 'utf8') : ''));
  if (shoot && command === 'status') return print(await status(id, store));
  if (shoot && command === 'prepare-shoot') return print(await prepareStep(await store.get(id), store));
  if (shoot && command === 'feedback' && (args.length === 3 || (args.length === 5 && args[3] === '--category'))) return print(await addFeedback(id, args[1], await readFile(args[2], 'utf8'), store, args[4] ? FEEDBACK_CATEGORIES[args[4].toLowerCase()] || args[4] : undefined));
  if (shoot && command === 'approve' && args.length === 3 && UUID.test(args[2])) return print(await approveVersion(id, args[1], args[2], store));
  if (shoot && command === 'skip' && args.length === 2) { const { job, generator } = await store.skip(id, args[1]); return print({ id, skipped:args[1], revision:job.revision, generator }); }
  if (shoot && command === 'add-references' && args.length >= 2) { const { job, generator } = await store.addReferences(id, await readReferences(args.slice(1))); return print({ id, references:job.state.references.length, revision:job.revision, generator }); }
  if (shoot && command === 'retry') { const { job, generator } = await store.retry(id); return print({ id, revision:job.revision, generator }); }
  if (shoot && command === 'cancel') { await store.cancel(id); return print({ id, cancelled:true }); }
  if (shoot && command === 'save-stock') return print(await saveStock(id, store, createAppClient()));
  if (shoot && command === 'set-details') return print(await setDetails(id, store, createAppClient(), { price:flag('price'), fabric:flag('fabric') }));
  if (shoot && command === 'finalize-local') return print(await finalizeLocal(id, store));
  if (shoot && command === 'finish') return print(await finishShoot(id, store, createAppClient(), { dryRun:args.includes('--dry-run'), noVideos:args.includes('--no-videos'), noPrice:args.includes('--no-price') }));
  throw new Error('Unknown command. Use --help.');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(e => { console.error(e.message); process.exitCode = 1; });
