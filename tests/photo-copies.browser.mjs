import { strict as assert } from 'node:assert';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import sharp from 'sharp';
import storageHandler from '../api/storage.js';
import { deviceToken } from '../lib/require-admin.js';
import { plan, write } from '../scripts/backfill-image-copies.mjs';

// index.html and the real /api/storage handler, against a bucket and a table held in memory.
const files = new Map(), rows = [];
const PUBLIC = '/storage/v1/object/public/product-images/', SIGN = '/storage/v1/object/upload/sign/product-images/';
const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  const json = (value, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
  const chunks = []; for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks);
  if (pathname.startsWith(SIGN)) {
    const key = pathname.slice(SIGN.length);
    if (req.method === 'POST') return json({ url: `/object/upload/sign/product-images/${key}?token=t` });
    if (files.has(key)) return json({ error: 'exists' }, 409);
    files.set(key, { type: req.headers['content-type'], bytes: raw }); return json({});
  }
  if (pathname.startsWith(PUBLIC)) {
    const f = files.get(pathname.slice(PUBLIC.length));
    if (!f) return json({ error: 'missing' }, 400);
    res.writeHead(200, { 'Content-Type': f.type }); return res.end(f.bytes);
  }
  if (pathname === '/api/storage') {
    req.body = JSON.parse(raw);
    return storageHandler(req, { setHeader() {}, status(c) { this.code = c; return this; }, json(v) { json(v, this.code); }, end() { res.end(); } });
  }
  if (pathname === '/api/db') {
    const body = JSON.parse(raw);
    if (body.table === 'products') return json({ data: [{ id: product, name: 'Test Bloom' }] });
    if (body.table !== 'product_images') return json({ data: [] });
    if (body.action === 'update') Object.assign(rows.find(r => r.id === body.id), body.data);
    return json({ data: structuredClone(rows.filter(r => !body.id || r.id === body.id)) });
  }
  if (pathname.startsWith('/api/')) return json({ data: [] });
  if (pathname !== '/') return json({}, 404);
  res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(await readFile(new URL('../index.html', import.meta.url)));
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;
Object.assign(process.env, { SUPABASE_URL: origin, SUPABASE_SERVICE_KEY: 'test-only', MERAKI_ADMIN_PIN: 'test-only-pin' });
const product = crypto.randomUUID();
const picture = (width, height) => sharp({ create: { width, height, channels: 3, background: '#7a2340' } }).png().toBuffer();

async function checkStored(variants, format, expected) {
  assert.deepEqual(Object.fromEntries(Object.entries(variants).map(([k, v]) => [k, [v.width, v.height]])), expected);
  for (const v of Object.values(variants)) {
    const f = files.get(v.public_url.split(PUBLIC)[1]), meta = await sharp(f.bytes).metadata();
    assert.deepEqual([meta.format, meta.width, meta.height, f.type], [format, v.width, v.height, `image/${format}`]);
    assert.ok(v.public_url.endsWith(format === 'jpeg' ? '.jpg' : '.webp'));
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] });
try {
  for (const format of ['webp', 'jpeg']) {
    const page = await browser.newPage();
    await page.route(u => u.origin !== origin && u.protocol.startsWith('http'), r => r.abort());
    // Safari answers a request for WebP with a PNG.
    if (format === 'jpeg') await page.addInitScript(() => {
      for (const [name, at] of [['toBlob', 1], ['toDataURL', 0]]) {
        const original = HTMLCanvasElement.prototype[name];
        HTMLCanvasElement.prototype[name] = function (...a) { if (a[at] === 'image/webp') a[at] = 'image/png'; return original.apply(this, a); };
      }
    });
    await page.goto(origin);
    await page.evaluate(token => { window._getStoredPin = () => token; }, deviceToken());

    const upload = async (w, h) => page.evaluate(async ([id, b64]) => {
      const blob = await (await fetch('data:image/png;base64,' + b64)).blob();
      const set = await prepareAndUploadImageSet(id, blob);
      return { ...set.fields, missing: set.missing, keys: imageObjectKeys(set.fields) };
    }, [product, (await picture(w, h)).toString('base64')]);

    const portrait = await upload(1200, 1600);
    assert.deepEqual([portrait.width, portrait.height, portrait.mime_type, portrait.missing], [1200, 1600, `image/${format}`, []]);
    await checkStored(portrait.variants, format, { 560: [420, 560], 960: [720, 960], 1400: [1050, 1400] });
    // Every copy can also be deleted again.
    for (const key of portrait.keys) await page.evaluate(k => _storageCall('signUpload', { key: k }), key);
    // Never enlarged.
    await checkStored((await upload(960, 700)).variants, format, { 560: [560, 408] });

    const input = { mimeType: 'image/png', name: 'banner.png', buffer: await picture(2000, 1000) };
    const home = await page.evaluate(async b64 => {
      const blob = await (await fetch('data:image/png;base64,' + b64)).blob();
      const file = new File([blob], 'banner.png', { type: 'image/png' });
      const pick = role => handleCampaignImage({ files: [file], value: '' }, role);
      websiteSettings = { homepage_config: {} };
      window.readWebsiteSettings = async () => {};
      window._persistWebsiteSettings = async patch => { websiteSettings = JSON.parse(JSON.stringify({ ...websiteSettings, ...patch })); };
      _homeEditKind = 'campaign'; _homeDraft = _blankCampaign(); await pick();
      const draft = { ..._homeDraft };
      const { id } = await addCampaign({ ...draft, heading: 'Test', show: true });
      await saveCampaignById(id, { heading: 'Renamed' });
      await saveSaleCampaign(draft);
      await saveHomepageConfig('new_arrivals', { heading: 'Unrelated save' });
      const saved = websiteSettings.homepage_config;
      campaignClearMedia(); const cleared = { ..._homeDraft };
      await pick(); await handleCampaignVideo({ files: [new File(['x'], 'a.mp4', { type: 'video/mp4' })], value: '' });
      await pick('poster');
      return { draft, saved, cleared, video: { ..._homeDraft }, old: _normalizeCampaign({ media_url: 'https://x.test/a.webp', media_type: 'image' }) };
    }, input.buffer.toString('base64'));
    const size = c => ({ media_width: c.media_width, media_height: c.media_height, media_variants: c.media_variants });
    const none = { media_width: null, media_height: null, media_variants: {} };
    assert.deepEqual([home.draft.media_width, home.draft.media_height], [2000, 1000]);
    await checkStored(home.draft.media_variants, format, { 560: [560, 280], 960: [960, 480], 1400: [1400, 700] });
    assert.deepEqual(Object.keys(home.draft.media_variants[560]).sort(), ['height', 'public_url', 'width']);
    for (const c of [home.saved.campaigns[0], home.saved.campaign, home.saved.sale_campaign]) assert.deepEqual(size(c), size(home.draft));
    for (const c of [home.cleared, home.video, home.old]) assert.deepEqual(size(c), none);
    assert.ok(home.video.media_poster_url);
    await page.close();
  }

  for (const [key, ok] of [[`homepage/${product}/560.jpg`, true], [`products/${product}/${product}/1400.jpg`, true],
    [`products/${product}/${product}/master.jpg`, false], [`homepage/${product}/700.jpg`, false], [`homepage/../${product}/560.jpg`, false]]) {
    const r = await fetch(origin + '/api/storage', { method: 'POST', headers: { 'x-meraki-pin': deviceToken() }, body: JSON.stringify({ action: 'publicUrl', key }) });
    assert.equal(r.ok, ok, key);
  }

  // Backfill: the plan writes nothing, the write fills only what was planned, a repeat does nothing.
  const api = async (route, payload) => {
    const r = await (await fetch(origin + route, { method: 'POST', headers: { 'x-meraki-pin': deviceToken() }, body: JSON.stringify(payload) })).json();
    if (r.error) throw new Error(r.error);
    return r;
  };
  for (let i = 0; i < 3; i++) {
    const key = `products/${product}/${crypto.randomUUID()}/master.webp`;
    files.set(key, { type: 'image/jpeg', bytes: await sharp(await picture(1024, 1536)).jpeg().toBuffer() });
    rows.push({ id: crypto.randomUUID(), product_id: product, storage_key: key, public_url: origin + PUBLIC + key, width: 1024, height: 1536, variants: i === 2 ? { 560: { public_url: 'kept' } } : {} });
  }
  const before = files.size, original = files.get(rows[0].storage_key).bytes;
  const planned = await plan(api);
  assert.deepEqual([planned.length, files.size], [2, before]);
  const changed = planned[1].id; rows.find(r => r.id === changed).storage_key += 'x';
  assert.deepEqual((await write(api, planned)).map(r => r[1]), ['written', 'skipped: changed since the plan']);
  await checkStored(rows.find(r => r.id === planned[0].id).variants, 'webp', { 560: [373, 560], 960: [640, 960], 1400: [933, 1400] });
  assert.deepEqual([files.size, files.get(rows[0].storage_key.replace(/x$/, '')).bytes, rows[2].variants], [before + 3, original, { 560: { public_url: 'kept' } }]);
  assert.match((await write(api, planned))[0][1], /^skipped/);
  // An interrupted run left the files but not the row.
  rows.find(r => r.id === planned[0].id).variants = {};
  assert.equal((await write(api, planned))[0][1], 'written');
  console.log('Photo copies passed: WebP, Safari JPEG, campaigns, storage keys, backfill');
} finally { await browser.close(); server.close(); }
