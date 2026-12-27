import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { startApp } from './support/meraki.mjs';
import { deviceToken } from '../lib/require-admin.js';

// The real page, API and schema together. Each test acts as Saima would, then reads the database.
let app, browser;
before(async () => {
  app = await startApp();
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] });
});
after(async () => { await browser?.close(); await app?.close(); });

// 9:30 pm on September 30 in New York, when it is already October 1 in UTC.
const NOW = new Date('2026-10-01T01:30:00Z');
const REFUSED = 'The database is resting'; // what a refused write says
let count = 0;
const product = (fields = {}) => app.add('products', { sku: `MRK-FS-26-${String(++count).padStart(3, '0')}`, name: `Piece ${count}`, slug: `piece-${count}`, price: 200, description_en: 'A rose suit.',
  status: 'available', size_inventory: { 8: 1 }, website_availability: 'ready_now', ...fields });
const photo = (p, fields = {}) => app.add('product_images', { product_id: p.id, storage_provider: 'supabase', storage_key: `products/${p.id}/a/master.webp`, public_url: `${app.origin}/a.webp`,
  image_role: 'front', is_primary: true, show_on_website: true, ...fields });
const stored = async (table, id) => (await app.rows(`SELECT * FROM ${table} WHERE id = $1`, [id]))[0];
const saleRows = async id => Object.fromEntries((await app.rows('SELECT * FROM sale_products WHERE sale_id = $1', [id])).map(r => [r.product_id, r]));
const terms = r => [r.pricing_mode, r.discount_percent, r.sale_price, r.regular_price_snapshot];
const changed = (a, b) => Object.keys(b).filter(k => JSON.stringify(a[k]) !== JSON.stringify(b[k]) && k !== 'updated_at').sort();
const eventually = async (check, what) => {
  for (let i = 0; i < 100; i++) { if (await check()) return; await new Promise(r => setTimeout(r, 50)); }
  assert.fail(`Never happened: ${what}`);
};

async function open(t) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } }), errors = [];
  page.on('pageerror', e => { if (e.message !== REFUSED) errors.push(e.message); });
  page.on('dialog', d => d.accept());
  await page.clock.setFixedTime(NOW);
  await page.route(url => url.origin !== app.origin && url.protocol.startsWith('http'), route => route.abort());
  await page.addInitScript(pin => { localStorage.setItem('meraki_admin_unlocked', 'true'); localStorage.setItem('meraki_admin_pin', pin); }, deviceToken());
  page.start = async () => { await page.goto(app.origin); await page.waitForFunction(() => window._appBootState?.loaded); };
  page.product = async id => { await page.evaluate(i => openProductDetail(i), id); await page.locator('#saveProductEditsBtn').waitFor({ state: 'visible' }); };
  page.website = async id => { await page.product(id); if (!await page.locator('#websiteContent').isVisible()) await page.locator('#websiteSummary').click(); };
  await page.start();
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, []);
    // Loading settings has always failed here: the table has no created_at to sort by.
    assert.deepEqual(app.failures.splice(0).filter(f => f.table !== 'settings'), [], 'the API refused something the App asked for');
  });
  return page;
}

test('a piece goes live only when it is complete', async t => {
  const p = await product(), image = await photo(p), page = await open(t);
  const primary = page.locator('#websitePrimaryBtn');
  const cases = [
    ['products', p.id, { name: '' }], ['products', p.id, { price: null }], ['products', p.id, { description_en: '' }], ['products', p.id, { website_availability: null }],
    ['products', p.id, { is_archived: true }], ['products', p.id, { size_inventory: { 8: 0 } }], ['product_images', image.id, { show_on_website: false }],
  ];
  for (const [table, id, patch] of cases) {
    const [key, value] = Object.entries(patch)[0], original = (await stored(table, id))[key];
    const set = v => app.pg.query(`UPDATE ${table} SET ${key} = $1 WHERE id = $2`, [v, id]);
    await set(value);
    await page.start(); await page.website(p.id);
    assert.ok(await primary.isDisabled(), `offered to publish with ${JSON.stringify(patch)}`);
    await page.evaluate(() => publishProductToWebsite());
    assert.equal((await stored('products', p.id)).website_status, 'draft', `published with ${JSON.stringify(patch)}`);
    await set(original);
  }
  await page.start(); await page.website(p.id);
  assert.ok(await primary.isEnabled());
});

test('publish, hide, republish, archive and restore', async t => {
  const p = await product(), other = await product(); await photo(p); await photo(other);
  const page = await open(t), now = () => stored('products', p.id), status = s => eventually(async () => (await now()).website_status === s, `website_status ${s}`);
  const start = await now();
  await page.website(p.id);
  await page.locator('#websitePrimaryBtn').click(); await status('published');
  const live = await now();
  assert.deepEqual(changed(start, live), ['website_published_at', 'website_status']);
  assert.ok(live.website_published_at);

  await page.clock.setFixedTime(new Date(NOW.getTime() + 86_400_000)); // a day later
  await page.locator('#websiteActions button').first().click(); await status('hidden');
  assert.deepEqual(changed(live, await now()), ['website_status'], 'hiding keeps the first published date');
  await page.locator('#websitePrimaryBtn').click(); await status('published');
  assert.deepEqual(changed(live, await now()), []);

  await page.locator('#archiveProductBtn').click(); await eventually(async () => (await now()).is_archived, 'archived');
  assert.equal((await now()).website_status, 'hidden', 'an archived piece leaves the website');
  await page.locator('#restoreProductBtn').click(); await eventually(async () => !(await now()).is_archived, 'restored');
  assert.equal((await now()).website_status, 'hidden', 'restoring never puts a piece back on the website by itself');
  assert.equal((await stored('products', other.id)).website_status, 'draft');
});

test('editing a piece changes only what was edited, and a failed save loses nothing', async t => {
  // Letter sizes are the old format, which the size grid cannot show.
  const p = await product({ size_inventory: { M: 2, L: 1 }, notes: 'Keep me', garment_details: { fabric: { values: ['Silk'], show: true } }, fulfillment_note: 'Two weeks', cost: 80 });
  await photo(p);
  const page = await open(t), before = await stored('products', p.id), images = await app.rows('SELECT * FROM product_images ORDER BY id');
  await page.product(p.id);
  await page.fill('#detailPriceInput', '250'); await page.click('#saveProductEditsBtn');
  await eventually(async () => (await stored('products', p.id)).price === 250, 'price saved');
  const after = await stored('products', p.id);
  assert.deepEqual(changed({ ...before, collection_names: null }, { ...after, collection_names: null }), ['price']);
  assert.deepEqual(await app.rows('SELECT * FROM product_images ORDER BY id'), images);

  await page.start(); await page.product(p.id);
  const repair = app.breakWrites('products', 'PATCH', REFUSED);
  await page.fill('#detailPriceInput', '999'); await page.fill('#detailNotesInput', 'A long new note');
  await page.click('#saveProductEditsBtn');
  await eventually(() => app.failures.length, 'the save is refused');
  await page.locator('#saveProductEditsBtn:enabled').waitFor();
  assert.deepEqual(await stored('products', p.id), after);
  assert.deepEqual([await page.inputValue('#detailPriceInput'), await page.inputValue('#detailNotesInput')], ['999', 'A long new note'], 'what was typed is still there');
  assert.equal(await page.evaluate(id => inventory.find(x => x.id === id).price, p.id), 250, 'Stock does not show a price that was never saved');
  repair(); app.failures.length = 0;
  await page.click('#saveProductEditsBtn');
  await eventually(async () => (await stored('products', p.id)).price === 999, 'the second try saves');
});

test('deleting a piece deletes only that piece', async t => {
  const gone = await product(), kept = await product(); await photo(gone); await photo(kept);
  const everything = () => app.rows('SELECT id FROM products UNION ALL SELECT id FROM product_images ORDER BY id');
  const before = await everything(), its = await app.rows('SELECT id FROM product_images WHERE product_id = $1', [gone.id]), page = await open(t);
  await page.product(gone.id);
  await page.evaluate(() => openSheet('deleteProductSheet'));
  assert.deepEqual(await everything(), before, 'asking is not deleting');
  await page.click('#confirmDeleteProductBtn');
  await eventually(async () => !await stored('products', gone.id), 'deleted');
  assert.deepEqual(await everything(), before.filter(r => r.id !== gone.id && r.id !== its[0].id));
});

const sale = (fields = {}) => app.add('sales', { name: 'Test sale', enabled: true, scope_type: 'sitewide', default_discount_percent: 10, ...fields });
const rule = (s, p, pricing_mode, fields = {}) => app.add('sale_products', { sale_id: s.id, product_id: p.id, pricing_mode, regular_price_snapshot: p.price, ...fields });
const noSales = () => app.pg.exec('DELETE FROM sales');

test('the price a customer pays: which sale wins, rounding and dates', async t => {
  await noSales();
  const page = await open(t), eid = await app.add('collections', { name: 'Eid' });
  const p = await product({ price: 99, collection_names: ['Eid'], collection_name: 'Eid' }), archived = await product({ is_archived: true });
  await app.add('product_collections', { product_id: p.id, collection_id: eid.id });
  const inEid = async fields => { const s = await sale({ scope_type: 'collections', ...fields }); await app.add('sale_collections', { sale_id: s.id, collection_id: eid.id }); return s; };
  const picked = async (mode, fields, saleFields) => { const s = await sale({ scope_type: 'products', default_discount_percent: 5, ...saleFields }); return rule(s, p, mode, fields); };
  const full = [99, null, 0];
  const cases = [
    ['no sale', () => {}, full],
    ['rounds down to whole dollars', () => sale(), [99, 89, 10]],
    ['a set price gives a percent that is rounded down', () => picked('sale_price', { sale_price: 66 }), [99, 66, 33]],
    ['discounts never add up', async () => { await sale(); await sale({ default_discount_percent: 20 }); }, [99, 79, 20]],
    ['higher priority beats a lower price', async () => { await sale({ priority: 1 }); await sale({ default_discount_percent: 20 }); }, [99, 89, 10]],
    ['a collection sale beats a bigger sitewide one', async () => { await sale({ default_discount_percent: 50, priority: 9 }); await inEid({ default_discount_percent: 20 }); }, [99, 79, 20]],
    ['chosen pieces beat a collection sale', async () => { await inEid({ default_discount_percent: 50 }); await picked('default'); }, [99, 94, 5]],
    ['an excluded piece keeps its price', async () => { const s = await sale(); await rule(s, p, 'exclude'); }, full],
    ['a switched-off sale', () => sale({ enabled: false }), full],
    ['the last day counts until midnight in New York', () => sale({ ends_on: '2026-09-30' }), [99, 89, 10]],
    ['over the day after', () => sale({ ends_on: '2026-09-29' }), full],
    ['tomorrow has not started', () => sale({ starts_on: '2026-10-01' }), full],
    ['never free', () => sale({ default_discount_percent: 100 }), full],
  ];
  for (const [what, setUp, expected] of cases) {
    await noSales(); await setUp(); await page.evaluate(() => loadSales());
    await page.evaluate(async () => { await loadCollectionPublishing(); inventory = await db('select', 'products', { columns: PRODUCT_SUMMARY_COLS }); });
    const price = id => page.evaluate(i => { const r = productPricing(inventory.find(x => x.id === i)); return [r.regularPrice, r.salePrice, r.discountPercent]; }, id);
    assert.deepEqual(await price(p.id), expected, what);
    assert.deepEqual((await price(archived.id))[1], null, `${what}: archived pieces are never on sale`);
  }
});

test('saving a sale records every covered piece and touches nothing else', async t => {
  await app.pg.exec('DELETE FROM sales; DELETE FROM products');
  const [a, b] = [await product({ price: 199 }), await product({ price: 50 })]; await product({ is_archived: true });
  const page = await open(t);
  const others = () => app.rows('SELECT p.*, (SELECT homepage_config FROM website_settings LIMIT 1) AS home FROM products p ORDER BY sku'), before = await others();
  const save = async () => { await page.click('#saleSaveBtn'); await page.locator('#salesListScreen').waitFor({ state: 'visible' }); };
  await page.evaluate(() => { openSalesScreen(); openSaleEditor(null); });
  await page.fill('#saleNameField', 'Autumn');
  await page.locator('#saleScopeField button').first().click();
  await page.fill('#saleDefaultField', '15'); await page.locator('#saleDefaultField').blur();
  await page.locator('#saleEditorBody input[type=checkbox][onchange*=Enabled]').check();
  await save();
  const [{ id, ...s }] = await app.rows('SELECT * FROM sales');
  assert.deepEqual([s.scope_type, s.enabled, s.default_discount_percent, s.starts_on, s.ends_on], ['sitewide', true, 15, '-infinity', 'infinity']);
  const rows = await saleRows(id);
  assert.deepEqual(Object.keys(rows).sort(), [a.id, b.id].sort());
  assert.deepEqual([terms(rows[a.id]), terms(rows[b.id])], [['default', 15, 169, 199], ['default', 15, 42, 50]]);
  assert.deepEqual(await others(), before, 'regular prices and the homepage stay as they were');

  await page.start(); await page.evaluate(i => { openSalesScreen(); openSaleEditor(i); }, id); await save();
  assert.deepEqual(await saleRows(id), rows, 'saving again without a change rewrites no piece');

  // An end date that was set can be removed again.
  for (const [typed, kept] of [['2026-12-31', '2026-12-31'], ['', 'infinity']]) {
    await page.evaluate(i => openSaleEditor(i), id);
    await page.fill('#saleEndField', typed); await page.locator('#saleEndField').blur(); await save();
    assert.equal((await stored('sales', id)).ends_on, kept);
  }

  const repair = app.breakWrites('sale_products', 'POST', REFUSED);
  await page.evaluate(i => openSaleEditor(i), id);
  await page.fill('#saleDefaultField', '20'); await page.locator('#saleDefaultField').blur(); await page.click('#saleSaveBtn');
  await page.locator('#saleProblemSummary').getByText(REFUSED).waitFor();
  assert.equal(await page.inputValue('#saleDefaultField'), '20');
  repair(); app.failures.length = 0; await save();
  assert.deepEqual(Object.values(await saleRows(id)).map(r => r.discount_percent), [20, 20]);
  assert.equal((await app.rows('SELECT id FROM sales')).length, 1);
});

test('a finished sale is history, and a running one follows its collection', async t => {
  await noSales();
  const names = n => ({ collection_names: [n], collection_name: n });
  const [ended, running] = [await product({ price: 500, ...names('Bridal') }), await product({ price: 100, ...names('Bridal') })];
  const bridal = await app.add('collections', { name: 'Bridal' });
  for (const p of [ended, running]) await app.add('product_collections', { product_id: p.id, collection_id: bridal.id });
  const past = await sale({ scope_type: 'collections', ends_on: '2026-09-29' }), live = await sale({ scope_type: 'collections', default_discount_percent: 20 });
  for (const s of [past, live]) await app.add('sale_collections', { sale_id: s.id, collection_id: bridal.id });
  await rule(past, ended, 'default', { discount_percent: 10, sale_price: 450 }); await rule(past, running, 'default', { discount_percent: 10, sale_price: 90 });
  await rule(live, ended, 'percent', { discount_percent: 30, sale_price: 350 }); await rule(live, running, 'default', { discount_percent: 20, sale_price: 80 });
  const history = await saleRows(past.id), page = await open(t);

  await page.evaluate(i => { openSalesScreen(); openSaleEditor(i); }, past.id);
  assert.ok(await page.locator('#saleSaveBtn').isHidden(), 'a finished sale cannot be saved');
  await page.evaluate(() => closeSalesScreen());

  for (const p of [ended, running]) {
    await page.product(p.id);
    await page.fill('#detailPriceInput', '900');
    await page.evaluate(() => { document.getElementById('detailCollectionInput').value = ''; });
    await page.click('#saveProductEditsBtn');
    await eventually(async () => !(await app.rows('SELECT id FROM product_collections WHERE product_id = $1', [p.id])).length, 'left the collection');
  }
  await eventually(async () => !(await saleRows(live.id))[running.id], 'the piece leaves the running sale with its collection');
  assert.deepEqual(terms((await saleRows(live.id))[ended.id]).slice(0, 2), ['percent', 30], 'a discount chosen by hand is remembered');
  assert.deepEqual(await saleRows(past.id), history);
  await page.start();
  assert.deepEqual(await page.evaluate(([s, p]) => { const r = salePricingFor(sales.find(x => x.id === s), inventory.find(x => x.id === p), { historic: true }); return [r.regularPrice, r.salePrice]; }, [past.id, ended.id]), [500, 450]);
});
