// Makes the smaller copies missing from existing product photographs.
//
//   node --env-file=<assistant.env> scripts/backfill-image-copies.mjs plan <plan.json>
//   node --env-file=<assistant.env> scripts/backfill-image-copies.mjs write <plan.json>
//
// `plan` only reads, and saves exactly what `write` would do. `write` changes PRODUCTION and needs the
// owner's yes for that plan. It touches nothing outside the plan, fills only an empty `variants`, and never
// writes an original. The resizing runs on this computer, so it uses no Vercel processing time.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import sharp from 'sharp';
import { createAppClient } from './photoshoot-assist.mjs';

// The same sizes and qualities as RENDITIONS in index.html.
const SIZES = [[560, 78], [960, 82], [1400, 85]];
const MASTER = /^products\/[0-9a-f-]{36}\/[0-9a-f-]{36}\/master\.webp$/;
const COLUMNS = 'id,product_id,storage_key,public_url,width,height,variants';

const hasCopies = row => {
  const v = typeof row.variants === 'string' ? JSON.parse(row.variants) : row.variants;
  return Object.keys(v || {}).length > 0;
};

async function download(url) {
  const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60_000) });
  if (!r.ok) throw new Error(`Could not download the original (${r.status}).`);
  return Buffer.from(await r.arrayBuffer());
}

async function makeCopies(row) {
  if (!MASTER.test(row.storage_key || '')) throw new Error('Unexpected storage key.');
  const original = await download(row.public_url);
  const meta = await sharp(original).metadata();
  if (meta.width !== row.width || meta.height !== row.height) throw new Error('The file does not match its recorded size.');
  const longest = Math.max(meta.width, meta.height), folder = row.storage_key.slice(0, -'master.webp'.length);
  const files = [], variants = {};
  for (const [size, quality] of SIZES) {
    if (size >= longest) continue;
    const { data, info } = await sharp(original).rotate().resize({ width: size, height: size, fit: 'inside' })
      .webp({ quality }).toBuffer({ resolveWithObject: true });
    const key = `${folder}${size}.webp`;
    const url = row.public_url.slice(0, -'master.webp'.length) + `${size}.webp`;
    files.push({ key, url, data });
    variants[size] = { storage_key: key, public_url: url, width: info.width, height: info.height };
  }
  return { files, variants, sha256: createHash('sha256').update(original).digest('hex') };
}

export async function plan(api) {
  const select = async (table, columns) => (await api('/api/db', { action: 'select', table, columns })).data;
  const names = Object.fromEntries((await select('products', 'id,name')).map(p => [p.id, p.name]));
  const out = [];
  for (const row of (await select('product_images', COLUMNS)).filter(r => !hasCopies(r))) {
    const { files, variants, sha256 } = await makeCopies(row);
    if (files.length) out.push({ id: row.id, product: names[row.product_id], storage_key: row.storage_key, sha256,
      width: row.width, height: row.height, variants, bytes: files.map(f => f.data.length) });
  }
  return out.sort((a, b) => a.product.localeCompare(b.product) || a.id.localeCompare(b.id));
}

export async function write(api, planned) {
  const read = async id => (await api('/api/db', { action: 'select', table: 'product_images', columns: COLUMNS, id })).data?.[0];
  const unchanged = (row, item) => row && row.storage_key === item.storage_key && !hasCopies(row);
  const results = [];
  for (const item of planned) {
    try {
      const row = await read(item.id);
      if (!unchanged(row, item)) { results.push([item, 'skipped: changed since the plan']); continue; }
      const { files, variants, sha256 } = await makeCopies(row);
      if (sha256 !== item.sha256 || !isDeepStrictEqual(variants, item.variants)) throw new Error('Differs from the plan.');
      for (const f of files) {
        // An interrupted run may have left this copy behind. Keys are never overwritten, so reuse an identical one.
        const existing = await fetch(f.url, { signal: AbortSignal.timeout(60_000) });
        if (existing.ok) {
          if (!f.data.equals(Buffer.from(await existing.arrayBuffer()))) throw new Error('A different file already has that name.');
          continue;
        }
        const { signedUrl, publicUrl } = await api('/api/storage', { action: 'signUpload', key: f.key, contentType: 'image/webp' });
        if (publicUrl !== f.url) throw new Error('Storage returned an unexpected address.');
        const put = await fetch(signedUrl, { method: 'PUT', body: f.data, signal: AbortSignal.timeout(90_000),
          headers: { 'Content-Type': 'image/webp', 'x-upsert': 'false', 'Cache-Control': 'max-age=31536000' } });
        if (!put.ok) throw new Error(`Upload failed (${put.status}).`);
      }
      if (!unchanged(await read(item.id), item)) { results.push([item, 'skipped: changed during the run']); continue; }
      await api('/api/db', { action: 'update', table: 'product_images', id: item.id, data: { variants } });
      results.push([item, isDeepStrictEqual((await read(item.id)).variants, variants) ? 'written' : 'FAILED: not saved']);
    } catch (e) { results.push([item, `FAILED: ${e.message}`]); }
  }
  return results;
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file://').href) {
  const [mode, file] = process.argv.slice(2);
  if (!['plan', 'write'].includes(mode) || !file) throw new Error('Use: plan <plan.json> or write <plan.json>');
  const api = createAppClient();
  if (mode === 'plan') {
    const items = await plan(api);
    await writeFile(file, JSON.stringify(items, null, 2));
    for (const i of items) console.log(`${i.product} | ${i.id} | original ${i.width}x${i.height} | ` +
      Object.values(i.variants).map((v, n) => `${v.width}x${v.height} ${Math.round(i.bytes[n] / 1024)} KB`).join(', '));
    console.log(`Would add ${items.reduce((n, i) => n + i.bytes.length, 0)} files and update ${items.length} rows. Nothing was written.`);
  } else {
    const results = await write(api, JSON.parse(await readFile(file, 'utf8')));
    for (const [i, r] of results) console.log(`${i.product} | ${i.id} | ${r}`);
    if (results.some(([, r]) => r.startsWith('FAILED'))) process.exitCode = 1;
  }
}
