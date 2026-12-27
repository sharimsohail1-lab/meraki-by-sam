import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { restDatabase, REST_ORIGIN } from './support/rest-db.mjs';
import { deviceToken } from '../lib/require-admin.js';

// What the App says it saved is what the Website reads. The real page saves through the real
// api/db.js into embedded PostgreSQL. With WEBSITE_REPO set to a Website checkout, that repo's
// own functions then read the same database, so the two are tested against each other.
process.env.SUPABASE_URL = REST_ORIGIN;
process.env.SUPABASE_SERVICE_KEY = 'test-only';
process.env.MERAKI_ADMIN_PIN = 'test-only-pin';
const { pg, rest } = await restDatabase();
const realFetch = globalThis.fetch;
let failSettings = false;
globalThis.fetch = async (url, init) => {
  const to = String(url?.url || url);
  if (!to.startsWith(REST_ORIGIN)) return realFetch(url, init);
  if (failSettings && /\/website_settings\?/.test(to) && (init?.method || 'GET') === 'GET') {
    return Response.json({ message: 'canceling statement due to statement timeout', code: '57014' }, { status: 500 });
  }
  return rest(to, init);
};
console.log = (log => (...a) => /^\[db\]/.test(a[0]) || log(...a))(console.log);

const { default: appDb } = await import('../api/db.js');
const call = (handler, req) => new Promise((resolve, reject) => {
  let code = 200;
  const res = { setHeader() {}, status(c) { code = c; return res; }, json(body) { resolve({ code, body }); return res; }, end() { resolve({ code }); return res; } };
  Promise.resolve(handler({ headers: {}, query: {}, ...req }, res)).catch(reject);
});
const site = process.env.WEBSITE_REPO && createRequire(pathToFileURL(process.env.WEBSITE_REPO + '/'));
const siteReads = async name => { const read = site(`./api/${name}.js`); read.forget?.(); return (await call(read, { method: 'GET' })).body; };
const row = async (sql, ...args) => (await pg.query(sql, args)).rows[0];

const piece = async (name, extra = {}) => (await row(
  `INSERT INTO products (name, sku, slug, price, photo, garment_type, website_status, website_availability, website_published_at, collection_name, collection_names, fulfillment_note, size_inventory)
   VALUES ($1, $1, $1, 100, 'x', 'Dress', 'published', $2, now(), $3, $4::jsonb, $5, $6::jsonb) RETURNING id`,
  name, extra.availability || 'made_to_order', extra.collections?.[0] || null, JSON.stringify(extra.collections || []), extra.note || null, JSON.stringify(extra.sizes || {}))).id;
const noted = await piece('noted', { note: 'Ready in two weeks' });
const leaver = await piece('leaver', { collections: ['Eid'] });
const member = await piece('member', { collections: ['Winter'] });
const both = await piece('both', { availability: 'both' });
for (const [name, id] of [['Eid', leaver], ['Winter', member]]) await pg.query(
  'WITH c AS (INSERT INTO collections (name) VALUES ($1) RETURNING id) INSERT INTO product_collections (product_id, collection_id) SELECT $2, id FROM c', [name, id]);
const home = { new_arrivals: { show: true, heading: 'New Arrivals' }, campaigns: [{ id: '11111111-1111-4111-8111-111111111111', show: true, heading: 'Live campaign' }] };
await pg.query(`INSERT INTO website_settings (id, whatsapp, contact_email, homepage_config) VALUES ('00000000-0000-4000-8000-000000000001', '923001234567', 'shop@example.com', $1)`, [JSON.stringify(home)]);

const failures = [];
const check = async (name, fn) => { try { await fn(); console.log('ok  ', name); } catch (e) { failures.push(name); console.log('FAIL', name, '\n     ', e.message.split('\n').slice(0, 8).join('\n      ')); } };

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] });
try {
  const origin = 'http://meraki.test', page = await browser.newPage();
  let failMembershipDelete = false;
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/') return route.fulfill({ path: fileURLToPath(new URL('../index.html', import.meta.url)), contentType: 'text/html' });
    if (url.pathname !== '/api/db') return route.fulfill({ json: { data: [] } });
    const body = route.request().postDataJSON();
    if (failMembershipDelete && body.table === 'product_collections' && body.action === 'delete') return route.fulfill({ status: 500, json: { error: 'Network' } });
    const { code, body: json } = await call(appDb, { method: 'POST', body, headers: { 'x-meraki-pin': deviceToken() } });
    return route.fulfill({ status: code, json });
  });
  // A fresh start each time: what counts is what is left after the App is closed and opened again.
  const open = async () => {
    await page.goto(origin);
    await page.evaluate(async () => { window._getStoredPin = () => 'test-only-pin'; window.confirm = () => true; await _bootLoadData(); });
  };
  const toast = () => page.evaluate(() => document.getElementById('toast').textContent);
  const settings = () => row('SELECT * FROM website_settings');

  await check('a failed settings read at start-up leaves the homepage alone', async () => {
    failSettings = true;
    await open();
    failSettings = false;
    assert.equal((await settings()).homepage_config.campaigns?.[0]?.heading, 'Live campaign');
  });
  await check('nothing can be saved over settings that never loaded', async () => {
    failSettings = true;
    await page.evaluate(async () => { await openWebsiteSettings(); await saveWebsiteSettings(); });
    failSettings = false;
    assert.equal((await settings()).whatsapp, '923001234567');
    assert.match(await page.evaluate(() => document.getElementById('wsStatus').textContent), /Could not save/);
  });
  await check('Website Home says so and can try again', async () => {
    const body = () => page.evaluate(() => document.getElementById('storefrontBody').textContent);
    await page.evaluate(() => { closeSheet('websiteSettingsSheet'); document.getElementById('adminPinGate').style.display = 'none'; showScreen('storefront'); });
    assert.match(await body(), /Could not load the website settings/);
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
    await page.click('#storefrontBody button');
    await page.waitForFunction(() => /A campaign is live/.test(document.getElementById('storefrontBody').textContent), null, { timeout: 5000 });
  });
  await pg.query('UPDATE website_settings SET homepage_config = $1', [JSON.stringify(home)]);
  await open();
  await check('Website Home opens normally', async () => {
    await page.evaluate(() => showScreen('storefront'));
    assert.match(await page.evaluate(() => document.getElementById('storefrontBody').textContent), /A campaign is live/);
  });

  await check('a phone left open does not undo changes made on another one', async () => {
    await pg.query(`UPDATE website_settings SET instagram_url = 'https://instagram.com/new', homepage_config = jsonb_set(homepage_config, '{campaigns,0,heading}', '"Newer campaign"')`);
    await page.evaluate(async id => { await noteProductPublished(id); await openWebsiteSettings(); await saveWebsiteSettings(); }, both);
    const now = await settings();
    assert.equal(now.homepage_config.campaigns[0].heading, 'Newer campaign');
    assert.equal(now.instagram_url, 'https://instagram.com/new');
  });
  await check('a piece removed from New Arrivals is recorded as removed', async () => {
    await page.evaluate(id => excludeNewArrival(id), both);
    const n = (await settings()).homepage_config.new_arrivals_selection;
    assert.deepEqual([n.included_ids.includes(both), n.excluded_ids.includes(both)], [false, true]);
  });

  await check('a cleared contact detail is gone', async () => {
    await page.evaluate(async () => { await openWebsiteSettings(); document.getElementById('wsWhatsapp').value = ''; await saveWebsiteSettings(); });
    assert.deepEqual([(await settings()).whatsapp, (await settings()).contact_email], [null, 'shop@example.com']);
    if (site) assert.equal(JSON.stringify(await siteReads('site-settings')).includes('923001234567'), false);
  });
  await check('a removed delivery note is gone', async () => {
    await page.evaluate(async id => { currentProduct = inventory.find(p => p.id === id); await _saveWebsiteFields({ fulfillment_note: null }, { busyMsg: '', doneMsg: '' }); }, noted);
    assert.equal((await row('SELECT fulfillment_note FROM products WHERE id = $1', noted)).fulfillment_note, null);
  });

  const namesInApp = id => page.evaluate(i => getProductCollections(inventory.find(p => p.id === i)), id);
  const namesOnSite = async id => (await siteReads('products')).products.find(p => p.id === id).collection_names;
  await check('a removal the Website did not get is reported, and saving again finishes it', async () => {
    failMembershipDelete = true;
    await page.evaluate(async id => { currentCollection = 'Eid'; await removeFromCollection(id, null); }, leaver);
    failMembershipDelete = false;
    assert.match(await toast(), /still has the old collections/);
    await page.evaluate(async id => { const p = inventory.find(x => x.id === id); await saveProductCollections(p, getProductCollections(p)); }, leaver);
    assert.equal((await row('SELECT count(*)::int AS n FROM product_collections WHERE product_id = $1', leaver)).n, 0);
  });
  await check('a piece taken out of its only collection stays out', async () => {
    await open();
    assert.deepEqual(await namesInApp(leaver), []);
    if (site) assert.deepEqual(await namesOnSite(leaver), []);
  });
  await check('a piece left behind by the old behaviour is out too', async () => {
    await pg.query(`UPDATE products SET collection_name = 'Eid' WHERE id = $1`, [leaver]);
    await open();
    assert.deepEqual(await namesInApp(leaver), []);
    if (site) assert.deepEqual(await namesOnSite(leaver), []);
  });
  const rename = to => page.evaluate(async n => { currentCollection = 'Winter'; document.getElementById('collRenameInput').value = n; await renameCollection(); }, to);
  await check('renaming onto another collection is refused', async () => {
    await rename('eid');
    assert.match(await toast(), /already/);
    await open();
    assert.deepEqual(await namesInApp(member), ['Winter']);
  });
  await check('an ordinary rename reaches both', async () => {
    await rename('Winter 2026');
    await open();
    assert.deepEqual(await namesInApp(member), ['Winter 2026']);
    if (site) assert.deepEqual(await namesOnSite(member), ['Winter 2026']);
  });
  await check('a deleted collection is gone', async () => {
    await page.evaluate(async () => { currentCollection = 'Winter 2026'; await deleteCollection(); });
    await open();
    assert.deepEqual(await namesInApp(member), []);
    if (site) assert.deepEqual(await namesOnSite(member), []);
  });
  await check('selling the last size reads as sold out in both, and with no sizes recorded the status decides', async () => {
    const seen = async (availability, sizes, status = 'available') => {
      await pg.query('UPDATE products SET website_availability = $2, size_inventory = $3::jsonb, status = $4 WHERE id = $1', [noted, availability, sizes, status]);
      await open();
      const inApp = await page.evaluate(id => buildPublicProductPayload(inventory.find(p => p.id === id)).availability, noted);
      if (site) assert.equal((await siteReads('products')).products.find(p => p.id === noted).availability, inApp);
      return inApp;
    };
    const text = JSON.stringify(JSON.stringify({ 38: 0, 40: 0 }));   // the App stores sizes as text
    for (const [availability, sizes, expected, status] of [['ready_now', '{"38":0,"40":0}', 'sold_out'], ['ready_now', text, 'sold_out'],
      ['ready_now', '{"38":0,"40":1}', 'ready_now'], ['ready_now', '{}', 'ready_now'], ['ready_now', null, 'ready_now'],
      ['ready_now', '{"38":null}', 'ready_now'], ['both', '{"38":0}', 'made_to_order'], ['made_to_order', '{"38":0}', 'made_to_order'],
      ['ready_now', null, 'sold_out', 'sold'], ['ready_now', '{"38":1}', 'ready_now', 'sold'], ['both', null, 'made_to_order', 'sold'], ['ready_now', null, 'ready_now', 'reserved']]) {
      assert.equal(await seen(availability, sizes, status), expected, `${availability} ${sizes} ${status}`);
    }
  });

  // Archiving. One live collection holding one piece, with whatever points at it.
  const shelf = (await row(`INSERT INTO collections (name) VALUES ('Shelf') RETURNING id`)).id;
  const shelved = await piece('shelved', { collections: ['Shelf'] });
  await pg.query('INSERT INTO product_collections (product_id, collection_id) VALUES ($1, $2)', [shelved, shelf]);
  const shelfShown = async () => (await row('SELECT show_on_website FROM collections WHERE id = $1', shelf)).show_on_website;
  const useHome = config => pg.query('UPDATE website_settings SET homepage_config = $1', [JSON.stringify(config)]);
  const press = fn => page.evaluate(async f => {
    window._asked = []; window.confirm = m => { window._asked.push(m); return true; };
    openCollectionDetail('Shelf'); await window[f](null); return window._asked[0] || '';
  }, fn);

  await check('a collection the live campaign opens is not archived', async () => {
    await open();
    await useHome({ campaigns: [{ ...home.campaigns[0], show_cta: true, cta_label: 'See it', cta_destination_type: 'collection', cta_destination_ref: shelf }] });
    assert.equal(await press('archiveCollection'), '');
    assert.match(await toast(), /Not archived.*homepage campaign/);
    assert.equal(await shelfShown(), true);
  });
  await check('archiving hides the collection, keeps its piece and its sale, and says so', async () => {
    await useHome({ featured_edit: { show: true, source_type: 'collection', source_ref: shelf } });
    await pg.query(`WITH s AS (INSERT INTO sales (name, enabled, scope_type, default_discount_percent) VALUES ('Shelf sale', true, 'collections', 20) RETURNING id) INSERT INTO sale_collections (sale_id, collection_id) SELECT id, $1 FROM s`, [shelf]);
    await open();
    const asked = await press('archiveCollection');
    assert.match(asked, /comes off the website[^]*Featured section[^]*disappear[^]*“Shelf sale” carries on/);
    assert.equal(await shelfShown(), false);
    if (site) {
      const seen = (await siteReads('products')).products.find(p => p.id === shelved);
      assert.deepEqual([seen.collection_names, seen.pricing.salePrice], [[], 80]);
    }
  });
  await check('restoring does not publish it', async () => {
    await press('restoreCollection');
    assert.match(await toast(), /restored\. Still hidden from the website/);
    assert.equal(await shelfShown(), false);
    assert.equal(await page.evaluate(() => archivedCollectionNames.has('Shelf')), false);
  });
  await check('an archived collection that is still public is marked', async () => {
    await pg.query('UPDATE collections SET show_on_website = true WHERE id = $1', [shelf]);
    await open();
    assert.match(await page.evaluate(() => {
      archivedCollectionNames.add('Shelf'); collFilter = 'archived'; renderCollections();
      return document.getElementById('collectionsGrid').textContent;
    }), /Archived, still on the website/);
  });

  if (site) await check('with no size in stock, "both" reads as made to order', async () => {
    const seen = async () => (await siteReads('products')).products.find(p => p.id === both).availability;
    assert.equal(await seen(), 'made_to_order');
    await pg.query(`UPDATE products SET size_inventory = '{"38": 1}' WHERE id = $1`, [both]);
    assert.equal(await seen(), 'both');
  });
} finally { await browser.close(); }
if (failures.length) { console.log(`${failures.length} failed`); process.exit(1); }
console.log(`App data passed${site ? ', read back by the Website' : ''}`);
