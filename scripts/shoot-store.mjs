import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cleanText, newState, nextTask, statusFor } from '../lib/photoshoot-core.mjs';

// The shoot record, kept on this computer: <root>/<shoot id>/shoot.json, with its reference and
// generated photos beside it. Every change goes through change(), which locks the shoot, bumps the
// revision and wakes the generator when there is a photo to make. The App is not involved until
// save-stock (shoot-stock.mjs).
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOME = os.homedir();
const RECORD = 'shoot.json', HISTORY = 'history.json';
export const shootRoot = () => process.env.MERAKI_ASSIST_OUTPUT || path.join(HOME, '.local/share/meraki-photo-studio');
const generateHook = () => process.env.MERAKI_GENERATE_HOOK || path.join(HOME, '.config/meraki-photo-studio/generate-webhook.url');

export async function postHook(file, body) {
  const url = (await readFile(file, 'utf8').catch(() => '')).trim();
  if (!/^https:\/\//.test(url)) throw new Error(`Webhook is not set up (${file}).`);
  const r = await fetch(url, { method:'POST', redirect:'error', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify(body), signal:AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`Webhook answered ${r.status}.`);
}

// A failed wake-up never undoes the saved change: the stuck-photo timer sends it again.
async function wakeGenerator(job) {
  if (nextTask(job.state).type !== 'generate') return 'not needed';
  try { await postHook(generateHook(), { event:'photoshoot.ready', shootId:job.id, revision:job.revision }); return 'sent'; }
  catch (error) { return `failed: ${error.message}`; }
}

async function writeJson(file, value) {
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(value, null, 2), { mode:0o600 });
  await rename(temp, file);
}

export function createStore({ root = shootRoot(), wake = wakeGenerator } = {}) {
  const dir = id => { if (!UUID.test(id || '')) throw new Error('Invalid shoot ID.'); return path.join(root, id); };
  const file = (id, relative) => path.join(dir(id), relative);

  async function get(id) {
    try { return JSON.parse(await readFile(file(id, RECORD), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') throw new Error(`No shoot ${id} on this computer.`); throw error; }
  }
  async function list() {
    const entries = await readdir(root, { withFileTypes:true }).catch(() => []);
    const jobs = [];
    for (const e of entries) if (e.isDirectory() && UUID.test(e.name)) {
      // Folders from shoots kept in the App have no record of their own.
      const job = await get(e.name).catch(error => { if (/^No shoot/.test(error.message)) return null; throw error; });
      if (job && !job.state.cancelled) jobs.push(job);
    }
    return jobs.sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  async function locked(id, fn) {
    const lock = file(id, '.lock');
    for (let i = 0; ; i++) {
      try { await writeFile(lock, String(process.pid), { flag:'wx' }); break; }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      const pid = Number(await readFile(lock, 'utf8').catch(() => 0));
      let alive = true;
      if (pid) try { process.kill(pid, 0); } catch (error) { alive = error.code === 'EPERM'; }
      if (!alive) { await rm(lock, { force:true }); continue; }
      if (i >= 100) throw new Error('Another step is changing this shoot. Try again shortly.');
      await new Promise(r => setTimeout(r, 100));
    }
    try { return await fn(); } finally { await rm(lock, { force:true }); }
  }

  // expected: the revision the caller based its decision on, when a stale decision must be refused.
  async function change(id, fn, { expected, notify = true } = {}) {
    const job = await locked(id, async () => {
      const current = await get(id);
      if (expected !== undefined && current.revision !== expected) throw new Error('This shoot changed. Check its status and try again.');
      if (current.state.cancelled) throw new Error('This shoot was cancelled.');
      await fn(current);
      Object.assign(current, { revision:current.revision + 1, updated_at:new Date().toISOString(), status:statusFor(current.state) });
      await writeJson(file(id, RECORD), current);
      return current;
    });
    return { job, generator:notify ? await wake(job) : 'not needed' };
  }

  // references: [{ name, role, bytes }] with bytes already converted to WebP.
  async function create({ name, notes = '', settings, references, product = null }) {
    if (!references?.length || references.length > 12) throw new Error('Use between 1 and 12 garment photos.');
    const id = randomUUID(), saved = [];
    await mkdir(file(id, 'references'), { recursive:true, mode:0o700 });
    for (const { bytes, ...r } of references) {
      const refId = randomUUID(), relative = `references/${refId}.webp`;
      await writeFile(file(id, relative), bytes, { mode:0o600 });
      saved.push({ id:refId, role:'auto', ...r, file:relative });
    }
    const state = newState({ references:saved, settings, notes, workflow:'assisted' }), now = new Date().toISOString();
    const job = { id, name:cleanText(name, 100), revision:0, status:statusFor(state), product_id:product?.id || '', sku:product?.sku || '', existing_product:Boolean(product), created_at:now, updated_at:now, state };
    await writeJson(file(id, RECORD), job);
    return { job, generator:await wake(job) };
  }

  async function addVersion(id, { shot:key, files, prompt, stockDescription = '' }, expected) {
    const versionId = randomUUID(), folder = `photos/${versionId}`;
    await mkdir(file(id, folder), { recursive:true, mode:0o700 });
    const image = { width:1080, height:1920, bytes:files.master.length, files:{} };
    try {
      for (const [size, bytes] of Object.entries(files)) {
        image.files[size] = `${folder}/${size}.webp`;
        await writeFile(file(id, image.files[size]), bytes, { mode:0o600 });
      }
      // The generator that imports a photo continues by itself, so it is not woken again.
      return await change(id, job => {
        const shot = shotOf(job, key);
        if (key !== 'front' && !job.state.shots[0].accepted_id) throw new Error('Approve the front photo before adding others.');
        shot.versions.push({ id:versionId, image, prompt, created_at:new Date().toISOString() });
        shot.status = 'needs_review';
        if (key === 'front' && !job.existing_product && cleanText(stockDescription)) job.state.stockDescription = cleanText(stockDescription, 1500);
      }, { expected, notify:false });
    } catch (error) { await rm(file(id, folder), { recursive:true, force:true }); throw error; }
  }

  const approve = (id, key, versionId) => change(id, job => {
    const shot = shotOf(job, key);
    if (shot.versions.at(-1)?.id !== versionId) throw new Error(`Version ${versionId} is not the newest ${key} photo. Re-check which photo was approved.`);
    // Allowed while a redo is waiting: that is how "leave it as it is" is recorded.
    Object.assign(shot, { accepted_id:versionId, status:'needs_review' });
  });

  // The other photos copy the front, so a front change resets all of them.
  const feedback = (id, key, category, text) => change(id, job => {
    const shot = shotOf(job, key);
    if (!cleanText(text)) throw new Error('Describe what needs fixing.');
    shot.feedback.push({ category, text:cleanText(text), at:new Date().toISOString() });
    for (const target of key === 'front' ? job.state.shots : [shot]) {
      if (target.status === 'skipped' && target !== shot) continue;
      Object.assign(target, { status:'pending', accepted_id:'', round:target.round + 1 });
    }
  });

  const skip = (id, key) => change(id, job => {
    if (key === 'front') throw new Error('The front photo is required.');
    Object.assign(shotOf(job, key), { status:'skipped', accepted_id:'' });
  });

  async function addReferences(id, references) {
    const saved = [];
    for (const { bytes, ...r } of references) {
      const refId = randomUUID(), relative = `references/${refId}.webp`;
      await writeFile(file(id, relative), bytes, { mode:0o600 });
      saved.push({ id:refId, role:'auto', ...r, file:relative });
    }
    return change(id, job => {
      if (job.state.references.length + saved.length > 12) throw new Error('A shoot can have at most 12 garment photos.');
      job.state.references.push(...saved);
    });
  }

  // T3 drops a webhook it has already seen for the same shoot and revision, so a retry needs a new one.
  const retry = id => change(id, job => { if (nextTask(job.state).type !== 'generate') throw new Error('This shoot has no photo waiting to be made.'); });
  const cancel = id => change(id, job => { job.state.cancelled = true; }, { notify:false });
  const setProduct = (id, product) => change(id, job => { job.product_id = product.id; job.sku = product.sku; }, { notify:false });

  // Outlives the shoots: the model rotation and "which Stock item was that" both need it.
  const history = async () => {
    try { return JSON.parse(await readFile(path.join(root, HISTORY), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  };
  const remember = async entry => writeJson(path.join(root, HISTORY), [...(await history()).filter(h => h.id !== entry.id), entry]);
  async function lastSettings() {
    const live = (await list()).map(j => ({ at:j.created_at, settings:j.state.settings }));
    const past = (await history()).map(h => ({ at:h.created_at, settings:h.settings }));
    return [...live, ...past].sort((a, b) => a.at.localeCompare(b.at)).at(-1)?.settings || {};
  }

  return { root, dir, file, get, list, create, addVersion, approve, feedback, skip, addReferences, retry, cancel, setProduct, history, remember, lastSettings };
}

export function shotOf(job, key) {
  const shot = job.state.shots.find(s => s.key === key);
  if (!shot) throw new Error(`Unknown shot "${key}". Use one of: ${job.state.shots.map(s => s.key).join(', ')}.`);
  return shot;
}
