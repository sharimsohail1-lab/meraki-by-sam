import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile, access, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { assistedStep, LOOK_OPTIONS } from '../lib/photoshoot-core.mjs';
import { imageSet } from './photoshoot-provider.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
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

export async function prepareStep(job, root, download = async url => {
  const r = await fetch(url, { redirect:'error', signal:AbortSignal.timeout(60_000) });
  if (!r.ok) throw new Error('Could not download a shoot reference.');
  const bytes = Buffer.from(await r.arrayBuffer());
  if (bytes.length > 30_000_000) throw new Error('Shoot reference exceeds 30 MB.');
  await sharp(bytes).metadata();
  return bytes;
}) {
  if (!UUID.test(job.id) || !Number.isSafeInteger(job.revision) || job.revision < 0) throw new Error('Invalid shoot ID or revision.');
  const shootDir = path.join(root, job.id);
  const feedback = job.state.shots.filter(shot => shot.feedback.length);
  let feedbackFile;
  if (feedback.length) {
    await mkdir(shootDir, { recursive:true, mode:0o700 });
    feedbackFile = path.join(shootDir, 'FEEDBACK.md');
    const history = feedback.map(shot => `## ${shot.label}\n\n${shot.feedback.map(note => `- ${note.at} · ${note.category}: ${note.text}`).join('\n')}`).join('\n\n');
    await writeFile(feedbackFile, `# Saved owner feedback\n\nNotes are oldest first. When two notes disagree, the newest one wins.\nCategory \"Sharim\" is the owner's own decision: it is final and overrides any earlier note from Mama.\n\n${history}\n`, { mode:0o600 });
  }
  const step = assistedStep(job);
  if (step.type !== 'generate') return { id:job.id, next:step.type };
  const dir = path.join(shootDir, `${step.shot}-r${job.revision}`);
  await mkdir(dir, { recursive:true, mode:0o700 });
  for (const a of step.attachments) {
    const url = new URL(a.url);
    if (url.protocol !== 'https:' || url.username || url.password || !url.pathname.startsWith(`/storage/v1/object/public/product-images/photoshoots/${job.id}/`) || !/^[a-z0-9-]+\.webp$/.test(a.name)) throw new Error('Unexpected attachment location or filename.');
    const dest = path.join(dir, a.name);
    try { await access(dest); } catch { await writeFile(dest, await download(a.url), { mode:0o600 }); }
  }
  const manifest = { job_id:job.id, revision:job.revision, shot:step.shot, attachments:step.attachments.map(a => a.name), prompt:step.prompt };
  await writeFile(path.join(dir, 'task.json'), JSON.stringify(manifest, null, 2), { mode:0o600 });
  if (!job.t3Enabled) {
    await writeFile(path.join(dir, 'PROMPT.txt'), step.prompt, { mode:0o600 });
    await writeFile(path.join(dir, 'START-HERE.txt'), `Next photo: ${step.label}\n\n1. In your normal ChatGPT session, attach these files:\n${manifest.attachments.join('\n')}\n2. Paste PROMPT.txt and submit it yourself (or ask Hermes to fill it in the ChatGPT app; you still press Enter). Answer any garment questions.\n3. Download the image yourself. Tell Hermes its exact file path and this task.json path.\n4. Hermes returns that file to Meraki; review and accept it in Photo Studio.\n\nHermes may only fill the ChatGPT message with open-chatgpt; it never sends it. Hermes must not approve images, publish products, or choose an unrelated file from Downloads. A changed shoot requires a fresh task.\n`, { mode:0o600 });
  }
  return { id:job.id, revision:job.revision, shot:step.shot, task:path.join(dir, 'task.json'), feedbackFile };
}

export async function currentJob(manifest, api) {
  const { data:job } = await api('/api/db', { table:'photoshoot_jobs', action:'get', id:manifest.job_id });
  const step = assistedStep(job);
  if (job.state.workflow !== 'assisted' || job.revision !== manifest.revision || step.type !== 'generate' || step.shot !== manifest.shot) throw new Error('This task is stale. Prepare the current shoot again.');
  return job;
}

export async function returnImage(manifest, filename, api, stockDescription = '') {
  const job = await currentJob(manifest, api);
  const bytes = await readFile(filename);
  const meta = await sharp(bytes, { limitInputPixels:40_000_000 }).metadata();
  if (!meta.width || meta.width * 16 !== meta.height * 9) throw new Error('Return an exact 9:16 image. Nothing was uploaded; no cropping or stretching was applied.');
  const files = await imageSet(bytes), id = randomUUID(), variants = {};
  let master;
  for (const [size, blob] of Object.entries(files)) {
    const key = `photoshoots/${job.id}/${id}/${size}.webp`;
    const signed = await api('/api/storage', { action:'signUpload', key, contentType:'image/webp' });
    const r = await fetch(signed.signedUrl, { method:'PUT', headers:{'Content-Type':'image/webp'}, body:blob, signal:AbortSignal.timeout(90_000) });
    if (!r.ok) throw new Error('Image upload failed. The shoot has not been imported.');
    if (size === 'master') master = { key, url:signed.publicUrl };
    else variants[size] = { storage_key:key, public_url:signed.publicUrl };
  }
  const result = await api('/api/db', { table:'photoshoot_jobs', action:'import', id:job.id, revision:job.revision, data:{ shot:manifest.shot, stock_description:stockDescription, version:{id, image:{id,...master,variants,width:1080,height:1920,bytes:files.master.length},prompt:manifest.prompt,created_at:new Date().toISOString()} } });
  return { id:result.data.id, revision:result.data.revision, status:result.data.status, message:'Returned for owner review. No photo was approved or published.' };
}

const getJob = async (api, id) => (await api('/api/db', { table:'photoshoot_jobs', action:'get', id })).data;
const shotOf = (job, key) => {
  const shot = job.state.shots.find(s => s.key === key);
  if (!shot) throw new Error(`Unknown shot "${key}". Use one of: ${job.state.shots.map(s => s.key).join(', ')}.`);
  return shot;
};

// Owner default: a slim model, rotating complexion (brown, white) and hair (black, red-brown)
// from one outfit to the next so every combination appears.
const MINUTE = 60_000;
export const STUCK_RETRY_AFTER = 20 * MINUTE, STUCK_ALERT_AFTER = 45 * MINUTE;
// A generate step that sits unchanged means the T3 generator never ran or failed quietly (for
// example a Codex usage limit). Retry the webhook once, then tell Sharim once. Shoots untouched
// for a day are ignored so abandoned drafts never alert.
export function stuckChecks(jobs, memory, now) {
  const next = {}, retry = [], alert = [];
  for (const job of jobs) {
    if (!job.t3Enabled || now - Date.parse(job.updated_at) > 24 * 60 * MINUTE) continue;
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

async function postHook(file, body) {
  const url = (await readFile(file, 'utf8').catch(() => '')).trim();
  if (!/^https:\/\//.test(url)) throw new Error(`Webhook is not set up (${file}).`);
  const r = await fetch(url, { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify(body), signal:AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`Webhook answered ${r.status}.`);
}

async function checkStuck(jobs, api, root) {
  const file = path.join(root, '.stuck-state.json');
  const memory = JSON.parse(await readFile(file, 'utf8').catch(() => '{}'));
  const result = stuckChecks(jobs, memory, Date.now());
  for (const id of result.retry) {
    try { await api('/api/db', { table:'photoshoot_jobs', action:'retry_t3', id, revision:jobs.find(j => j.id === id).revision }); console.error(new Date().toISOString(), 'generator retried', id); }
    catch (error) { console.error('Generator retry failed:', id, error.message); }
  }
  for (const a of result.alert) {
    spawn('notify-send', ['Meraki Photo Studio', `${a.outfit}: the ${a.shot} photo has waited ${a.minutes} min. The generator may be out of Codex usage.`], {stdio:'ignore'}).on('error', () => {});
    try { await postHook(path.join(os.homedir(), '.config/meraki-photo-studio/no-reply-webhook.url'), { event:'photoshoot.stuck', key:`${a.id}:${result.memory[a.id].signature}`, ...a }); }
    catch (error) { console.error('Stuck alert failed:', error.message); }
  }
  await writeFile(file, JSON.stringify(result.memory), { mode:0o600 });
}

export const IDLE_CHECK_EVERY = 30 * MINUTE;
const CACHE = '.watch-cache.json', WAKE = '.watch-wake';

// Every check costs Vercel CPU, so the two-minute timer only reaches the App while a photo is being
// generated. Otherwise the shoot is waiting on a person and a slow check is enough. It never stops
// completely, because shoots can also be started or changed from the Photo Studio page.
export function checkDue(cache, wokenAt, now) {
  if (!cache || wokenAt >= cache.checkedAt || now < cache.checkedAt) return true;
  const generating = cache.jobs.some(job => now - Date.parse(job.updated_at) <= 24 * 60 * MINUTE && assistedStep(job).type === 'generate');
  return generating || now - cache.checkedAt >= IDLE_CHECK_EVERY;
}

// Commands that change a shoot call this, so the next timer run checks at once.
export async function wakeWatcher(root) {
  await mkdir(root, { recursive:true, mode:0o700 });
  await writeFile(path.join(root, WAKE), String(Date.now()), { mode:0o600 });
}

export async function watchChanges(api, root, now = Date.now()) {
  await mkdir(root, { recursive:true, mode:0o700 });
  let cache = null;
  try { cache = JSON.parse(await readFile(path.join(root, CACHE), 'utf8')); } catch { /* missing or damaged: do a full check */ }
  const wokenAt = Number(await readFile(path.join(root, WAKE), 'utf8').catch(() => 0));
  if (!checkDue(cache, wokenAt, now)) return;
  // Read before the list: a change landing in between then shows up as a new pulse next time.
  const { data:pulse } = await api('/api/db', { table:'photoshoot_jobs', action:'pulse' });
  const unchanged = cache && cache.pulse.updated_at === pulse.updated_at && cache.pulse.count === pulse.count;
  const jobs = unchanged ? cache.jobs : (await api('/api/db', { table:'photoshoot_jobs', action:'assisted_list' })).data;
  const tasks = [];
  for (const job of jobs) tasks.push(await prepareStep(job, root));
  await checkStuck(jobs, api, root);
  // Saved last, so a failed run is repeated in full by the next timer run.
  await writeFile(path.join(root, CACHE), JSON.stringify({ checkedAt:now, pulse, jobs }), { mode:0o600 });
  const text = JSON.stringify(tasks), snapshot = path.join(root, '.watch-state.json');
  let previous;
  try { previous = await readFile(snapshot, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (previous === text) return;
  await writeFile(snapshot, text, { mode:0o600 });
  const count = tasks.filter(t => t.task).length;
  if (count) spawn('notify-send', ['Meraki Photo Studio', `${count} photo task(s) ready. Open ${root} or ask Hermes to prepare your shoot.`], {stdio:'ignore'}).on('error', () => {});
  return text;
}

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

// Background and mood are Mama's answer to the intake question, so they are required.
export async function createShoot(name, dir, api, { background, mood, notes = '' } = {}) {
  const { readdir } = await import('node:fs/promises');
  if (!LOOK_OPTIONS.background.includes(background) || !LOOK_OPTIONS.mood.includes(mood)) throw new Error(`Ask Mama first, then pass --background (${LOOK_OPTIONS.background.join(' | ')}) and --mood (${LOOK_OPTIONS.mood.join(' | ')}).`);
  const files = (await readdir(dir)).filter(f => /\.(jpe?g|png|webp)$/i.test(f)).sort();
  if (!files.length || files.length > 12) throw new Error('Put 1–12 garment photos (JPEG, PNG or WebP) in the folder.');
  const previousId = (await api('/api/db', { table:'photoshoot_jobs', action:'list' })).data[0]?.id || '';
  const previous = previousId ? (await getJob(api, previousId)).state.settings : {};
  const settings = { age:LOOK_OPTIONS.age[0], build:'Slim', ...nextModelLook(previous), background, mood };
  const id = randomUUID(), references = [];
  for (const file of files) {
    const body = await sharp(await readFile(path.join(dir, file))).rotate().resize(2400, 2400, { fit:'inside', withoutEnlargement:true }).webp({ quality:94 }).toBuffer();
    const refId = randomUUID(), key = `photoshoots/${id}/${refId}/master.webp`;
    const signed = await api('/api/storage', { action:'signUpload', key, contentType:'image/webp' });
    const r = await fetch(signed.signedUrl, { method:'PUT', headers:{'Content-Type':'image/webp'}, body, signal:AbortSignal.timeout(90_000) });
    if (!r.ok) throw new Error(`Upload failed for ${file}. No shoot was created.`);
    references.push({ id:refId, key, url:signed.publicUrl, name:file, role:'auto' });
  }
  const result = await api('/api/db', { table:'photoshoot_jobs', action:'create', id, data:{ name, notes, settings, references, workflow:'assisted' } });
  return { id, name, revision:result.data.revision, references:references.length, settings, t3:result.t3 || 'not sent' };
}

export const FEEDBACK_CATEGORIES = { mama:'Mama (WhatsApp)', sharim:'Sharim' };

export async function addFeedback(id, key, text, api, category = FEEDBACK_CATEGORIES.mama) {
  if (!Object.values(FEEDBACK_CATEGORIES).includes(category)) throw new Error(`Unknown feedback category "${category}". Use Sharim, or leave it out for Mama.`);
  const job = await getJob(api, id); shotOf(job, key);
  if (!text.trim()) throw new Error('The feedback file is empty.');
  const result = await api('/api/db', { table:'photoshoot_jobs', action:'feedback', id, revision:job.revision, data:{ shot:key, category, text:text.trim() } });
  return { id, shot:key, category, revision:result.data.revision, t3:result.t3 || 'not sent' };
}

// Approves only the newest version, so a late reply can't approve a photo that was already replaced.
export async function approveVersion(id, key, versionId, api) {
  const job = await getJob(api, id), shot = shotOf(job, key);
  if (shot.versions.at(-1)?.id !== versionId) throw new Error(`Version ${versionId} is not the newest ${key} photo. Re-check which photo Mama approved.`);
  if (shot.accepted_id === versionId) return { id, shot:key, alreadyApproved:true };
  const result = await api('/api/db', { table:'photoshoot_jobs', action:'approve', id, revision:job.revision, data:{ shot:key, version_id:versionId, confirm_issues:true } });
  return { id, shot:key, versionId, revision:result.data.revision, t3:result.t3 || 'not sent' };
}

export async function saveToStock(id, api) {
  const job = await getJob(api, id);
  const missing = job.state.shots.filter(s => s.status !== 'skipped' && !s.accepted_id).map(s => s.key);
  if (missing.length) throw new Error(`Not every photo is approved yet: ${missing.join(', ')}.`);
  if (!job.product_id) {
    const { data:products } = await api('/api/db', { table:'products', action:'select', columns:'id,sku,name' });
    const same = products.filter(p => p.name.trim().toLowerCase() === job.name.trim().toLowerCase());
    if (same.length) throw new Error(`Stock already has "${job.name}" (${same.map(p => p.sku).join(', ')}). Ask the owner whether to replace those photos instead of creating a duplicate.`);
  }
  const result = await api('/api/db', { table:'photoshoot_jobs', action:'save', id, revision:job.revision, data:{ description:job.state.stockDescription || '' } });
  const productId = result.data.product_id;
  const { data:images } = await api('/api/db', { table:'product_images', action:'select', columns:'id,product_id,is_primary,sort_order,show_on_website,public_url' });
  const mine = images.filter(i => i.product_id === productId).sort((a, b) => a.sort_order - b.sort_order);
  const broken = [];
  for (const im of mine) if (!(await fetch(im.public_url, { method:'HEAD' })).ok) broken.push(im.id);
  const accepted = new Set(job.state.shots.map(s => s.accepted_id).filter(Boolean));
  const front = job.state.shots[0].accepted_id;
  const ok = !broken.length && [...accepted].every(v => mine.some(i => i.id === v && i.show_on_website)) && mine.some(i => i.id === front && i.is_primary);
  return { id, productId, sku:result.sku, images:mine.length, heroIsFront:mine.some(i => i.id === front && i.is_primary), broken, verified:ok, note:`Unpublished draft ${result.sku || ''}. The SKU is assigned automatically. The owner sets the price before publishing.` };
}

export async function finalizeLocal(id, api, imagesRoot = process.env.MERAKI_IMAGES_DIR || path.join(os.homedir(), 'Meraki/images')) {
  const { createHash } = await import('node:crypto');
  const job = await getJob(api, id);
  if (!job.product_id) throw new Error('Save the photos to Stock first, so Stock and the local folder stay in sync.');
  const { data:products } = await api('/api/db', { table:'products', action:'select', columns:'id,sku' });
  const product = products.find(p => p.id === job.product_id);
  if (!product) throw new Error('The linked Stock product no longer exists.');
  const dir = path.join(imagesRoot, job.name);
  await mkdir(dir, { recursive:true });
  let previous = { files:[] };
  try { previous = JSON.parse(await readFile(path.join(dir, 'versions.json'), 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const backup = path.join(path.dirname(imagesRoot), 'backups', `${job.name}-${stamp}`);
  const { rename: move } = await import('node:fs/promises');
  const files = [], changed = [];
  for (const [i, shot] of job.state.shots.entries()) {
    const file = `${String(i + 1).padStart(2, '0')}-${shot.key}.jpg`, dest = path.join(dir, file);
    const version = shot.versions.find(v => v.id === shot.accepted_id);
    const old = previous.files.find(f => f.file === file);
    let exists = true; try { await access(dest); } catch { exists = false; }
    if (old && version && old.version_id === version.id && exists) { files.push(old); continue; }
    if (exists) { await mkdir(backup, { recursive:true }); await move(dest, path.join(backup, file)); }
    if (!version) continue;
    const r = await fetch(version.image.url, { redirect:'error', signal:AbortSignal.timeout(60_000) });
    if (!r.ok) throw new Error(`Could not download the approved ${shot.key} photo.`);
    const jpeg = await sharp(Buffer.from(await r.arrayBuffer())).jpeg({ quality:92 }).toBuffer();
    await writeFile(dest, jpeg);
    files.push({ file, shot:shot.key, version_id:version.id, sha256:createHash('sha256').update(jpeg).digest('hex') });
    changed.push(file);
  }
  await writeFile(path.join(dir, 'versions.json'), JSON.stringify({ shoot_id:job.id, shoot_revision:job.revision, stock_product_id:product.id, stock_sku:product.sku, finalized_on:new Date().toISOString().slice(0, 10), files }, null, 2) + '\n');
  return { dir, changed, unchanged:files.length - changed.length, backup:changed.length && previous.files.length ? backup : '' };
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help') {
    console.log('Photo Studio assistant (no image-generation API)\nwatch: prepare current steps for assisted shoots\npending-t3: list saved T3 requests\nprepare-shoot <uuid>: prepare one saved assisted shoot\nprepare <brief.json>: prepare a downloaded Hermes brief without app credentials\nopen-chatgpt <task.json>: attach the files and fill the prompt in the ChatGPT desktop app without sending\nreturn <task.json> <image> [description.txt]: import an image and optionally suggest a Stock description for the front shot\ncreate <Outfit name> <photo-folder> --background <B> --mood <M> [--notes-file f]: start a shoot with Mama\'s background and mood; the model look rotates automatically\nstatus <shoot>: shots, versions and approvals\nfeedback <shoot> <shot> <text-file> [--category Sharim]: record Mama\'s correction, or Sharim\'s final decision (triggers a redo)\napprove <shoot> <shot> <newest-version-id>: approve the photo Mama approved\nsave-stock <shoot>: save all approved photos to Stock as a draft and verify it\nfinalize-local <shoot>: sync approved photos to ~/Meraki/images/<Outfit>/ with versions.json\nWorkflow: PHOTO_WORKFLOW.md\nEnvironment: MERAKI_APP_URL, MERAKI_AGENT_KEY (or MERAKI_ADMIN_PIN); MERAKI_USE_VERCEL_CLI=1 for protected previews; MERAKI_ASSIST_OUTPUT for local files.'); return;
  }
  const root = process.env.MERAKI_ASSIST_OUTPUT || path.join(os.homedir(), '.local/share/meraki-photo-studio');
  if (command === 'prepare') {
    const brief = JSON.parse(await readFile(args[0], 'utf8'));
    console.log(JSON.stringify(await prepareStep({id:brief.job_id,revision:brief.revision,state:brief.state},root))); return;
  }
  const api = createAppClient();
  if (command === 'pending-t3') {
    const { data } = await api('/api/db', { table:'photoshoot_jobs', action:'t3_pending' });
    console.log(JSON.stringify(data));
  } else if (command === 'prepare-shoot' && args.length === 1 && UUID.test(args[0])) {
    const { data: job } = await api('/api/db', { table:'photoshoot_jobs', action:'get', id:args[0] });
    if (job.state.workflow !== 'assisted') throw new Error('This shoot does not use the assisted workflow.');
    console.log(JSON.stringify(await prepareStep(job, root)));
  } else if (command === 'watch') {
    if (args.includes('--changes')) {
      const text = await watchChanges(api, root);
      if (text) console.log(text);
    } else {
      const { data } = await api('/api/db', { table:'photoshoot_jobs', action:'assisted_list' });
      const tasks = [];
      for (const job of data) tasks.push(await prepareStep(job, root));
      console.log(JSON.stringify(tasks));
    }
  } else if (command === 'open-chatgpt' && args.length === 1) {
    const { loadTask, stageInChatGPT } = await import('./photoshoot-chatgpt.mjs');
    const task = await loadTask(args[0]);
    await currentJob(task.manifest, api);
    console.log(JSON.stringify(await stageInChatGPT(task, { cdpUrl:process.env.MERAKI_CHATGPT_CDP || undefined })));
  } else if (command === 'create' && args.length >= 6) {
    const flag = name => { const i = args.indexOf(`--${name}`); return i > 1 ? args[i + 1] : undefined; };
    const notesFile = flag('notes-file');
    const notes = notesFile ? (await readFile(notesFile, 'utf8')).trim().slice(0, 2000) : '';
    console.log(JSON.stringify(await createShoot(args[0], args[1], api, { background:flag('background'), mood:flag('mood'), notes })));
  } else if (command === 'feedback' && (args.length === 3 || (args.length === 5 && args[3] === '--category')) && UUID.test(args[0])) {
    const category = args[4] ? FEEDBACK_CATEGORIES[args[4].toLowerCase()] || args[4] : undefined;
    console.log(JSON.stringify(await addFeedback(args[0], args[1], await readFile(args[2], 'utf8'), api, category)));
  } else if (command === 'approve' && args.length === 3 && UUID.test(args[0]) && UUID.test(args[2])) {
    console.log(JSON.stringify(await approveVersion(args[0], args[1], args[2], api)));
  } else if (command === 'save-stock' && args.length === 1 && UUID.test(args[0])) {
    console.log(JSON.stringify(await saveToStock(args[0], api)));
  } else if (command === 'finalize-local' && args.length === 1 && UUID.test(args[0])) {
    console.log(JSON.stringify(await finalizeLocal(args[0], api)));
  } else if (command === 'status' && args.length === 1 && UUID.test(args[0])) {
    const job = await getJob(api, args[0]);
    console.log(JSON.stringify({ id:job.id, name:job.name, revision:job.revision, status:job.status, product_id:job.product_id, shots:job.state.shots.map(s => ({ shot:s.key, status:s.status, versions:s.versions.length, newest:s.versions.at(-1)?.id || '', approved:s.accepted_id })) }));
  } else if (command === 'return' && (args.length === 2 || args.length === 3)) {
    const stockDescription = args[2] ? await readFile(args[2], 'utf8') : '';
    console.log(JSON.stringify(await returnImage(JSON.parse(await readFile(args[0], 'utf8')), args[1], api, stockDescription)));
  } else throw new Error('Unknown command. Use --help.');
  if (['create','feedback','approve','return','save-stock'].includes(command)) await wakeWatcher(root).catch(() => {});
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(e => { console.error(e.message); process.exitCode = 1; });
