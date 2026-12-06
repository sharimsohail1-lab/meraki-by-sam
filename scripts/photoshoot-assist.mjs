import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile, access, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { assistedStep } from '../lib/photoshoot-core.mjs';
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
    await writeFile(feedbackFile, `# Saved owner feedback\n\n${history}\n`, { mode:0o600 });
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

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help') {
    console.log('Photo Studio assistant (no image-generation API)\nwatch: prepare current steps for assisted shoots\npending-t3: list saved T3 requests\nprepare-shoot <uuid>: prepare one saved assisted shoot\nprepare <brief.json>: prepare a downloaded Hermes brief without app credentials\nopen-chatgpt <task.json>: attach the files and fill the prompt in the ChatGPT desktop app without sending\nreturn <task.json> <image> [description.txt]: import an image and optionally suggest a Stock description for the front shot\nEnvironment: MERAKI_APP_URL, MERAKI_AGENT_KEY (or MERAKI_ADMIN_PIN); MERAKI_USE_VERCEL_CLI=1 for protected previews; MERAKI_ASSIST_OUTPUT for local files.'); return;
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
    const { data } = await api('/api/db', { table:'photoshoot_jobs', action:'assisted_list' });
    const tasks = [];
    for (const job of data) tasks.push(await prepareStep(job, root));
    const text = JSON.stringify(tasks);
    if (args.includes('--changes')) {
      await mkdir(root, { recursive:true, mode:0o700 });
      const snapshot = path.join(root, '.watch-state.json');
      let previous;
      try { previous = await readFile(snapshot, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (previous === text) return;
      await writeFile(snapshot, text, { mode:0o600 });
      const count = tasks.filter(t => t.task).length;
      if (count) {
        const notification = spawn('notify-send', ['Meraki Photo Studio', `${count} photo task(s) ready. Open ${root} or ask Hermes to prepare your shoot.`], {stdio:'ignore'});
        notification.on('error', () => {});
      }
    }
    console.log(text);
  } else if (command === 'open-chatgpt' && args.length === 1) {
    const { loadTask, stageInChatGPT } = await import('./photoshoot-chatgpt.mjs');
    const task = await loadTask(args[0]);
    await currentJob(task.manifest, api);
    console.log(JSON.stringify(await stageInChatGPT(task, { cdpUrl:process.env.MERAKI_CHATGPT_CDP || undefined })));
  } else if (command === 'return' && (args.length === 2 || args.length === 3)) {
    const stockDescription = args[2] ? await readFile(args[2], 'utf8') : '';
    console.log(JSON.stringify(await returnImage(JSON.parse(await readFile(args[0], 'utf8')), args[1], api, stockDescription)));
  } else throw new Error('Unknown command. Use --help.');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(e => { console.error(e.message); process.exitCode = 1; });
