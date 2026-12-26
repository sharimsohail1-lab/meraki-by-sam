import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { nextSku, skuPrefix } from '../lib/sku.mjs';

// The only step that writes to the App: the approved photos become an unpublished Stock draft.
// Safe to run again. Rows and files are keyed by the shoot and version IDs, so nothing is duplicated.
// Every outfit so far has been a full suit with no season, the only prefix Saima's Stock uses.
const GARMENT_TYPE = 'full-suit';
const VARIANTS = ['560', '960', '1400'];
const IMAGE_COLUMNS = 'id,product_id,is_primary,sort_order,show_on_website,public_url';

const select = async (api, table, columns, filter) =>
  (await api('/api/db', { table, action:'select', columns, ...(filter ? { filter:JSON.stringify(filter) } : {}) })).data;
const update = (api, table, id, data) => api('/api/db', { table, action:'update', id, data });

export const acceptedVersions = job => job.state.shots.map((shot, index) => ({ shot, index, version:shot.versions.find(v => v.id === shot.accepted_id) })).filter(a => a.version);

export function assertFinished(job) {
  const missing = job.state.shots.filter(s => s.status !== 'skipped' && !s.accepted_id).map(s => s.key);
  if (missing.length) throw new Error(`Not every photo is approved yet: ${missing.join(', ')}.`);
}

export async function findProduct(api, sku) {
  const [product] = await select(api, 'products', 'id,sku,name', { sku });
  if (!product) throw new Error(`Stock has no item with SKU ${sku}.`);
  return product;
}

async function createDraft(api, job) {
  const prefix = skuPrefix({ garmentType:GARMENT_TYPE, year:Number(new Intl.DateTimeFormat('en-US', { timeZone:'America/New_York', year:'numeric' }).format(new Date())) });
  for (let attempt = 1; ; attempt++) {
    const products = await select(api, 'products', 'id,sku,name');
    const mine = products.find(p => p.id === job.id);
    if (mine) return mine;
    const same = products.filter(p => (p.name || '').trim().toLowerCase() === job.name.trim().toLowerCase());
    if (same.length) throw new Error(`Stock already has "${job.name}" (${same.map(p => p.sku).join(', ')}). Ask the owner whether to add these photos to it instead of creating a duplicate.`);
    const { sku } = nextSku(products.map(p => p.sku), prefix);
    try {
      await api('/api/db', { table:'products', action:'insert', data:{ id:job.id, sku, name:job.name, garment_type:GARMENT_TYPE, description_en:job.state.stockDescription || '', price:0, website_status:'draft', status:'available' } });
    } catch (error) {
      // Either the answer was lost after the row was saved, or another item took this SKU. Look again.
      if (attempt >= 3) throw error;
    }
  }
}

async function upload(api, key, bytes) {
  let signed;
  try { signed = await api('/api/storage', { action:'signUpload', key, contentType:'image/webp' }); }
  catch (error) {
    // Left by an interrupted run. The key holds the version ID, so the bytes are the same.
    if (!/already exists|duplicate/i.test(error.message)) throw error;
    return (await api('/api/storage', { action:'publicUrl', key })).publicUrl;
  }
  const r = await fetch(signed.signedUrl, { method:'PUT', headers:{ 'Content-Type':'image/webp' }, body:bytes, signal:AbortSignal.timeout(90_000) });
  if (!r.ok) throw new Error('Photo upload failed. Run save-stock again.');
  return signed.publicUrl;
}

export async function saveStock(id, store, api) {
  const job = await store.get(id);
  assertFinished(job);
  const [current] = job.product_id ? await select(api, 'products', 'id,sku,website_status', { id:job.product_id }) : [];
  if (job.product_id && !current) throw new Error('The linked Stock item no longer exists.');
  const product = current || await createDraft(api, job);
  if (!job.product_id) await store.setProduct(id, product);
  // An item that already existed, or is already published, keeps its hero and gets the new photos hidden.
  const ownDraft = !job.existing_product && (!current || current.website_status === 'draft');
  const accepted = acceptedVersions(job);
  const before = await select(api, 'product_images', IMAGE_COLUMNS, { product_id:product.id });
  for (const { shot, index, version } of accepted) {
    if (before.some(i => i.id === version.id)) continue;
    const base = `products/${product.id}/${version.id}`, variants = {};
    const url = await upload(api, `${base}/master.webp`, await readFile(store.file(id, version.image.files.master)));
    for (const size of VARIANTS) {
      const bytes = await readFile(store.file(id, version.image.files[size])), key = `${base}/${size}.webp`;
      const { width, height } = await sharp(bytes).metadata();
      variants[size] = { storage_key:key, public_url:await upload(api, key, bytes), width, height };
    }
    await api('/api/db', { table:'product_images', action:'insert', data:{ id:version.id, product_id:product.id, storage_provider:'supabase', storage_key:`${base}/master.webp`, public_url:url, variants,
      image_role:shot.key === 'front' ? 'model' : 'gallery', sort_order:100 + index, is_primary:false, show_on_website:ownDraft, alt_text:`${job.name} — ${shot.label}`,
      width:1080, height:1920, bytes:version.image.bytes, mime_type:'image/webp' } });
  }
  if (ownDraft) {
    const now = await select(api, 'product_images', IMAGE_COLUMNS, { product_id:product.id });
    const front = job.state.shots[0], primary = now.find(i => i.is_primary);
    // A hero the owner chose by hand stays; only this shoot's older front is replaced.
    const oldFront = primary && primary.id !== front.accepted_id && front.versions.some(v => v.id === primary.id);
    if (oldFront) await update(api, 'product_images', primary.id, { is_primary:false });
    if (!primary || oldFront) await update(api, 'product_images', front.accepted_id, { is_primary:true });
    const keep = new Set(accepted.map(a => a.version.id)), made = new Set(job.state.shots.flatMap(s => s.versions.map(v => v.id)));
    for (const image of now) {
      if (keep.has(image.id) && !image.show_on_website) await update(api, 'product_images', image.id, { show_on_website:true });
      if (!keep.has(image.id) && made.has(image.id) && image.show_on_website) await update(api, 'product_images', image.id, { show_on_website:false });
    }
  }
  const check = await checkStock(await store.get(id), api);
  return { id, productId:product.id, sku:product.sku, ...check, note:job.existing_product
    ? `Added to ${product.sku}, hidden from the website. The owner chooses which to show.`
    : `Unpublished draft ${product.sku}. The SKU is assigned automatically. The owner sets the price before publishing.` };
}

// Reads Stock back: every approved photo is there and loads.
export async function checkStock(job, api) {
  const images = await select(api, 'product_images', IMAGE_COLUMNS, { product_id:job.product_id });
  const problems = [];
  for (const { shot, version } of acceptedVersions(job)) {
    const image = images.find(i => i.id === version.id);
    if (!image) { problems.push(`${shot.key} is not in Stock`); continue; }
    const loads = await fetch(image.public_url, { method:'HEAD', signal:AbortSignal.timeout(30_000) }).then(r => r.ok, () => false);
    if (!loads) problems.push(`${shot.key} does not load`);
  }
  return { images:images.length, heroIsFront:images.some(i => i.is_primary && i.id === job.state.shots[0].accepted_id), problems, verified:!problems.length };
}
