import { randomUUID } from 'node:crypto';
import { metric } from '@vercel/functions';
import { cleanText, newState, nextTask, statusFor, SHOTS } from './photoshoot-core.mjs';
import { skuPrefix, nextSku } from './sku.mjs';

const TABLE = 'photoshoot_jobs';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COLS = 'id,name,product_id,status,state,revision,lease_token,lease_until,created_at,updated_at';
function requestedState(state) {
  const t3Requested = Boolean(process.env.MERAKI_T3_WEBHOOK_URL) && state.workflow === 'assisted' && nextTask(state).type === 'generate';
  return { ...state, t3Requested };
}
async function notifyT3(job) {
  const url = process.env.MERAKI_T3_WEBHOOK_URL;
  if (!url || job.state.workflow !== 'assisted' || nextTask(job.state).type !== 'generate') return;
  const start = performance.now();
  let outcome = 'error';
  try {
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'photoshoot.ready', shootId: job.id, revision: job.revision }),
    });
    if (!response.ok) return 'failed';
    outcome = 'success';
    return 'sent';
  } catch {
    return 'failed';
  } finally {
    metric('photoshoot.t3_delivery_ms', performance.now() - start, { outcome });
  }
}

function fail(message, status = 400) { throw Object.assign(new Error(message), { status }); }
function check(result) { if (result.error) fail(result.error.message); return result.data; }
function publicJob(job) {
  if (!job) return job;
  const { lease_token, ...rest } = job;
  return { ...rest, t3Enabled: job.state?.workflow === 'assisted' && Boolean(process.env.MERAKI_T3_WEBHOOK_URL) };
}
function imageUrl(key) { return `${process.env.SUPABASE_URL.replace(/\/+$/, '')}/storage/v1/object/public/product-images/${key}`; }
function referencesFor(refs, jobId) {
  if (!Array.isArray(refs) || !refs.length || refs.length > 12) fail('Upload between 1 and 12 garment photos.');
  return refs.map(r => {
    if (!UUID.test(r.id || '') || r.key !== `photoshoots/${jobId}/${r.id}/master.webp` || r.url !== imageUrl(r.key)) fail('Reference must be uploaded to this shoot in Meraki storage.');
    return { id: r.id, name: cleanText(r.name, 120), key: r.key, url: r.url, role: ['front','back','side','neckline','sleeves','bottom','detail'].includes(r.role) ? r.role : 'auto' };
  });
}
async function read(db, id) {
  if (!UUID.test(id || '')) fail('Invalid photoshoot reference.');
  const row = check(await db.from(TABLE).select(COLS).eq('id', id).maybeSingle());
  if (!row) fail('Photoshoot not found.', 404);
  return row;
}
async function write(db, job, patch) {
  const row = check(await db.from(TABLE).update({ ...patch, revision: job.revision + 1, updated_at: new Date().toISOString() })
    .eq('id', job.id).eq('revision', job.revision).select(COLS).maybeSingle());
  if (!row) fail('This shoot changed on another device. Refresh and try again.', 409);
  return row;
}
function validateImage(v, jobId) {
  if (!v || !UUID.test(v.id || '') || v.image?.width !== 1080 || v.image?.height !== 1920 || v.image?.key !== `photoshoots/${jobId}/${v.id}/master.webp` || v.image.url !== imageUrl(v.image.key)) fail('Images must be 1080 × 1920 and uploaded to this shoot.');
  for (const size of ['560','960','1400']) {
    const key = `photoshoots/${jobId}/${v.id}/${size}.webp`;
    if (v.image.variants?.[size]?.storage_key !== key || v.image.variants[size].public_url !== imageUrl(key)) fail('Image is missing its display renditions.');
  }
}
function validateState(state, job) {
  if (!state || JSON.stringify(state).length > 1_000_000 || state.format?.ratio !== '9:16' || state.format?.width !== 1080 || state.format?.height !== 1920) fail('Invalid worker state or format.');
  for (const field of ['references','settings','answers','corrections','notes','workflow']) if (JSON.stringify(state[field]) !== JSON.stringify(job.state[field])) fail('Worker cannot change owner instructions.');
  if (state.shots?.length !== SHOTS.length || SHOTS.some(([key], i) => state.shots[i]?.key !== key)) fail('Invalid shot list.');
  for (const shot of state.shots) {
    if (!Array.isArray(shot.versions) || shot.versions.length > 40 || !['pending','generating','needs_review','failed','skipped'].includes(shot.status)) fail('Invalid shot state.');
    const old = job.state.shots.find(s => s.key === shot.key);
    if (shot.accepted_id !== old.accepted_id || JSON.stringify(shot.feedback) !== JSON.stringify(old.feedback)) fail('Only the owner can approve images or change feedback.');
    if (old.versions.some(v => !shot.versions.some(n => JSON.stringify(v) === JSON.stringify(n)))) fail('Previous attempts must be preserved.');
    shot.versions.forEach(v => validateImage(v, job.id));
    if (shot.candidate) validateImage(shot.candidate, job.id);
  }
}
// Every Photo Studio outfit so far has been a full suit with no season, which
// is also the only prefix Saima's real Stock uses.
const SHOOT_GARMENT_TYPE = 'full-suit';
function businessYear() {
  return Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric' }).format(new Date()));
}
async function allocateSku(db) {
  const prefix = skuPrefix({ garmentType: SHOOT_GARMENT_TYPE, year: businessYear() });
  const skus = check(await db.from('products').select('sku').like('sku', `${prefix}-%`)).map(p => p.sku);
  return nextSku(skus, prefix).sku;
}
async function saveAccepted(db, job, description) {
  const accepted = job.state.shots.flatMap(s => s.versions.filter(v => v.id === s.accepted_id).map(v => ({ shot: s, version: v })));
  if (!accepted.length) fail('Accept at least one image first.');
  const productId = job.product_id || job.id;
  let product = check(await db.from('products').select('id,sku,website_status').eq('id', productId).maybeSingle());
  if (!product && job.product_id) fail('The linked product no longer exists.');
  if (!product) {
    for (let attempt = 0; !product; attempt++) {
      const created = await db.from('products').insert({ id: productId, sku: await allocateSku(db), name: job.name,
        garment_type: SHOOT_GARMENT_TYPE, description_en: description, price: 0, website_status: 'draft', status: 'available' });
      if (created.error && created.error.code !== '23505') fail(created.error.message);
      product = check(await db.from('products').select('id,sku,website_status').eq('id', productId).maybeSingle());
      // No row under our id after a unique violation means the SKU was taken by a concurrent save.
      if (!product && (!created.error || attempt >= 2)) fail('Could not create draft product.');
    }
  } else if (String(product.sku || '').startsWith('AI-') && product.website_status === 'draft') {
    // Drafts saved before SKUs were allocated here. Never published, so the
    // Website, Meta and inquiries have never seen the placeholder SKU.
    for (let attempt = 0; ; attempt++) {
      const updated = await db.from('products').update({ sku: await allocateSku(db) })
        .eq('id', productId).eq('sku', product.sku).eq('website_status', 'draft');
      if (!updated.error) break;
      if (updated.error.code !== '23505' || attempt >= 2) fail(updated.error.message);
    }
    product = check(await db.from('products').select('id,sku,website_status').eq('id', productId).maybeSingle());
  }
  const shootDraft = product.id === job.id && product.website_status === 'draft';
  for (const { shot, version } of accepted) {
    if (check(await db.from('product_images').select('id').eq('id', version.id).maybeSingle())) continue;
    validateImage(version, job.id);
    const variants = {};
    for (const size of ['master','560','960','1400']) {
      const source = size === 'master' ? version.image.key : version.image.variants[size].storage_key;
      const key = `products/${productId}/${version.id}/${size}.webp`;
      const copied = await db.storage.from('product-images').copy(source, key);
      if (copied.error && copied.error.code !== 'Duplicate' && !['409','Duplicate'].includes(String(copied.error.statusCode || copied.error.error))) fail(copied.error.message);
      if (size !== 'master') variants[size] = { storage_key: key, public_url: imageUrl(key) };
    }
    const key = `products/${productId}/${version.id}/master.webp`;
    const result = await db.from('product_images').insert({ id: version.id, product_id: productId,
      storage_provider: 'supabase', storage_key: key, public_url: imageUrl(key), variants,
      image_role: shot.key === 'front' ? 'model' : 'gallery', sort_order: 100 + SHOTS.findIndex(s => s[0] === shot.key),
      is_primary: false, show_on_website: shootDraft, alt_text: `${job.name} — ${shot.label}`,
      width: 1080, height: 1920, bytes: version.image.bytes, mime_type: 'image/webp' });
    if (result.error && (result.error.code !== '23505' || !check(await db.from('product_images').select('id').eq('id', version.id).eq('product_id', productId).maybeSingle()))) fail(result.error.message);
  }
  if (shootDraft) {
    const front = job.state.shots.find(s => s.key === 'front');
    const primary = check(await db.from('product_images').select('id').eq('product_id', productId).eq('is_primary', true).maybeSingle());
    const replacingFront = primary && front.versions.some(version => version.id === primary.id && version.id !== front.accepted_id);
    if (front.accepted_id && (!primary || replacingFront)) {
      if (replacingFront) check(await db.from('product_images').update({ is_primary:false }).eq('id', primary.id).eq('product_id', productId).eq('is_primary', true));
      check(await db.from('product_images').update({ is_primary:true }).eq('id', front.accepted_id).eq('product_id', productId));
    }
    for (const { shot, version } of accepted) {
      check(await db.from('product_images').update({ show_on_website:true }).eq('id', version.id).eq('product_id', productId).eq('show_on_website', false));
      for (const previous of shot.versions.filter(candidate => candidate.id !== version.id)) {
        check(await db.from('product_images').update({ show_on_website:false }).eq('id', previous.id).eq('product_id', productId).eq('show_on_website', true));
      }
    }
  }
  return { productId, sku: product.sku };
}
export async function handlePhotoshoot(req, res, db) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST for photoshoots.' });
  const start = performance.now();
  let outcome = 'error';
  const { action, id, data = {}, revision } = req.body || {};
  try {
    if (action === 'list') {
      const jobs = check(await db.from(TABLE).select('id,name,product_id,status,revision,created_at,updated_at')
        .or('state->>cancelled.is.null,state->>cancelled.eq.false').order('updated_at', { ascending: false }).limit(30));
      outcome = 'success'; return res.json({ data: jobs.map(publicJob) });
    }
    if (action === 'assisted_list') {
      const jobs = check(await db.from(TABLE).select(COLS).eq('state->>workflow', 'assisted')
        .or('state->>cancelled.is.null,state->>cancelled.eq.false').order('created_at', { ascending: false }).limit(301));
      if (jobs.length > 300) fail('More than 300 shoots exist. Open a specific shoot to prepare it instead of using the watcher.');
      outcome = 'success'; return res.json({ data: jobs.map(publicJob) });
    }
    // Lets the local watcher ask "did anything change?" without loading every shoot's state.
    if (action === 'pulse') {
      const result = await db.from(TABLE).select('updated_at', { count: 'exact' }).order('updated_at', { ascending: false }).limit(1);
      const [latest] = check(result);
      outcome = 'success'; return res.json({ data: { updated_at: latest?.updated_at || '', count: result.count } });
    }
    if (action === 't3_pending') {
      const jobs = check(await db.from(TABLE).select(COLS).eq('state->>t3Requested', 'true').eq('status', 'queued').order('updated_at'));
      const data = process.env.MERAKI_T3_WEBHOOK_URL ? jobs.filter(j => j.state.workflow === 'assisted' && nextTask(j.state).type === 'generate').map(({id, revision}) => ({id, revision})) : [];
      outcome = 'success'; return res.json({ data });
    }
    if (action === 'get') { const row = await read(db, id); outcome = 'success'; return res.json({ data: publicJob(row) }); }
    if (action === 'create') {
      if (!UUID.test(id || '')) fail('Invalid photoshoot reference.');
      const references = referencesFor(data.references, id);
      if (data.product_id && !UUID.test(data.product_id)) fail('Invalid product reference.');
      const previous = check(await db.from(TABLE).select(COLS).eq('id', id).maybeSingle());
      const row = previous || check(await db.from(TABLE).insert({ id, name: cleanText(data.name, 100) || 'New outfit', product_id: data.product_id || '', state: requestedState(newState({ ...data, references })) }).select(COLS).single());
      const t3 = !previous || row.revision === 0 ? await notifyT3(row) : undefined;
      outcome = 'success'; return res.json({ data: publicJob(row), t3 });
    }
    if (action === 'claim') {
      const now = new Date().toISOString();
      const jobs = check(await db.from(TABLE).select(COLS).or(`status.eq.queued,and(status.eq.processing,lease_until.lt.${now})`).order('created_at'));
      for (const job of jobs) {
        if (job.state.workflow === 'assisted') continue;
        let claim = db.from(TABLE).update({ status: 'processing', lease_token: randomUUID(), lease_until: new Date(Date.now() + 600_000).toISOString(), revision: job.revision + 1 }).eq('id', job.id).eq('revision', job.revision).eq('status', job.status);
        if (job.status === 'processing') claim = claim.lt('lease_until', now);
        const result = check(await claim.select(COLS).maybeSingle());
        if (result) { outcome = 'success'; return res.json({ data: result }); }
      }
      outcome = 'success'; return res.json({ data: null });
    }
    const job = await read(db, id);
    if (action === 'heartbeat') {
      if (!data.token || job.lease_token !== data.token || job.status !== 'processing') fail('Worker lease was revoked.', 409);
      const renewed = check(await db.from(TABLE).update({ lease_until: new Date(Date.now() + 600_000).toISOString() }).eq('id', id).eq('lease_token', data.token).eq('status', 'processing').select('id').maybeSingle());
      if (!renewed) fail('Worker lease was revoked.', 409);
      outcome = 'success'; return res.json({ data: { ok: true } });
    }
    if (revision !== job.revision) fail('This shoot changed. Refresh and try again.', 409);
    if (job.state.cancelled) fail('This shoot was cancelled.', 409);
    if (action === 'checkpoint') {
      if (!data.token || job.lease_token !== data.token || new Date(job.lease_until).getTime() < Date.now()) fail('Worker lease expired.', 409);
      validateState(data.state, job);
      const status = data.failed ? 'failed' : data.release ? statusFor(data.state) : 'processing';
      const row = await write(db, job, { state: data.state, status, ...(data.release || data.failed ? { lease_token: '', lease_until: '-infinity' } : {}), name: job.name === 'New outfit' ? cleanText(data.state.analysis?.name, 100) || job.name : job.name });
      outcome = 'success'; return res.json({ data: { ...publicJob(row), lease_token: data.release || data.failed ? '' : job.lease_token } });
    }
    const state = structuredClone(job.state);
    const shot = state.shots.find(s => s.key === data.shot);
    if (action === 'cancel') {
      state.cancelled = true;
    } else if (action === 'assist') {
      if (job.status === 'processing') fail('Wait for processing to finish before changing the workflow.', 409);
      state.workflow = 'assisted';
    } else if (action === 'approve') {
      const version = shot?.versions.find(v => v.id === data.version_id);
      if (!version) fail('Image not found.');
      if (shot.status === 'generating') fail('Wait for this image to finish processing.', 409);
      if (version.review?.verdict !== 'pass' && !data.confirm_issues) fail('Review the quality findings before accepting this image.');
      shot.accepted_id = version.id; shot.status = 'needs_review';
    } else if (action === 'feedback') {
      if (!shot) fail('Choose a photo to fix.');
      const text = cleanText(data.text), category = cleanText(data.category, 100);
      if (!text) fail('Describe what needs fixing.');
      const note = { category, text, at: new Date().toISOString() };
      const targets = data.scope === 'shoot' || shot.key === 'front' ? state.shots : [shot];
      if (data.scope === 'shoot') state.corrections.push(`${category}: ${text}`);
      for (const target of targets) {
        if (data.scope === 'shoot' || target === shot) target.feedback.push(note);
        target.status = 'pending'; target.accepted_id = ''; target.round += 1; target.attempts = 0; target.error = '';
      }
    } else if (action === 'skip') {
      if (!shot || shot.key === 'front') fail('The front image is required.');
      shot.status = 'skipped'; shot.accepted_id = '';
      state.questionsAcknowledged = true;
    } else if (action === 'answer') {
      const text = cleanText(data.text);
      if (!text) fail('Add your garment clarification first.');
      state.answers.push(text); state.questionsAcknowledged = true;
    } else if (action === 'add_references') {
      const refs = referencesFor(data.references, id);
      if (state.references.length + refs.length > 12) fail('A shoot can contain at most 12 references.');
      state.references.push(...refs); state.analysis = null; state.questionsAcknowledged = false;
    } else if (action === 'retry_t3') {
      if (!publicJob(job).t3Enabled || nextTask(state).type !== 'generate') fail('This shoot has no photos waiting to send to T3.');
    } else if (action === 'retry') {
      state.error = '';
      for (const target of state.shots.filter(s => s.status === 'generating' || s.status === 'failed')) { target.status = 'pending'; target.attempts = 0; target.round += 1; target.error = ''; }
    } else if (action === 'import') {
      if (!shot || (shot.key !== 'front' && !state.shots[0].accepted_id)) fail('Approve the front image before adding other shots.');
      validateImage(data.version, job.id);
      if (shot.versions.length >= 40) fail('This shot has reached its version limit. Start a new shoot.');
      shot.versions.push({ ...data.version, review: { verdict: 'uncertain', issues: ['Externally generated image — owner review required.'] } });
      shot.status = 'needs_review';
      if (shot.key === 'front' && !job.product_id && cleanText(data.stock_description, 1500)) state.stockDescription = cleanText(data.stock_description, 1500);
    } else if (action === 'stock_copy') {
      if (job.product_id || job.status !== 'review' || !state.shots[0].accepted_id || nextTask(state).type !== 'review') fail('Draft copy can only be added to a finished shoot without a Stock item.');
      state.stockDescription = cleanText(data.description, 1500);
      if (!state.stockDescription) fail('Add a product description.');
    } else if (action === 'save') {
      const description = cleanText(data.description ?? state.stockDescription ?? state.analysis?.summary, 1500);
      const { productId, sku } = await saveAccepted(db, job, description);
      const row = await write(db, job, { product_id: productId, state: requestedState(state) });
      const t3 = await notifyT3(row);
      outcome = 'success'; return res.json({ data: publicJob(row), saved: true, sku, t3 });
    } else fail('Unknown photoshoot action.');
    state.error = '';
    const nextState = action === 'import' && !state.t3Requested ? state : requestedState(state);
    const row = await write(db, job, { state: nextState, status: statusFor(nextState), lease_token: '', lease_until: '-infinity' });
    const t3 = action === 'import' ? undefined : await notifyT3(row);
    outcome = 'success'; return res.json({ data: publicJob(row), t3 });
  } catch (error) {
    return res.status(error.status || 500).json({ error: /photoshoot_jobs|schema cache/.test(error.message) ? 'Photoshoot database is not ready. The owner must deploy and run migration 036 before using this feature.' : error.message });
  } finally {
    metric('photoshoot.operations', 1, { outcome });
    metric('photoshoot.duration_ms', performance.now() - start, { outcome });
  }
}
