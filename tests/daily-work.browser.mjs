import assert from 'node:assert/strict';
import http from 'node:http';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { deviceToken } from '../lib/require-admin.js';
import { openApp, startApp } from './support/app-server.mjs';

// Saima's daily tasks on a phone-sized page, with the real api/ code and database schema behind it.
// Run: node --test tests/daily-work.browser.mjs
let app, browser, page;
before(async () => {
  app = await startApp();
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] });
});
after(async () => { await browser?.close(); await app?.stop(); });
beforeEach(async () => {
  app.intercept = null; app.calls.length = 0; app.files.clear();
  await app.sql(`TRUNCATE products, product_images, product_slug_aliases, collections, product_collections, sales, sale_collections, sale_products,
    website_settings, settings, customers, customer_leads, exhibitions, exhibition_items, exh_items, exh_sales, inquiries, inquiry_items CASCADE`);
});
afterEach(async () => { const errors = page?.errors || []; await page?.context().close(); page = null; assert.deepEqual(errors, []); });

const one = async (q, p) => (await app.sql(q, p))[0];
let n = 0;
const piece = (name, more = {}) => {
  const row = { sku: `MRK-FS-26-${String(++n).padStart(3, '0')}`, name, price: 100, size_inventory: { 38: 2, 40: 3 }, status: 'available', ...more };
  return app.db({ action: 'insert', table: 'products', data: row }).then(r => r.data[0]);
};
const sizes = async id => { const v = (await one('SELECT size_inventory AS s FROM products WHERE id = $1', [id])).s; return typeof v === 'string' ? JSON.parse(v) : v; };
const picture = color => sharp({ create: { width: 700, height: 900, channels: 3, background: color } }).png().toBuffer();
const file = async (color = '#7a2340') => ({ name: 'photo.png', mimeType: 'image/png', buffer: await picture(color) });
const toast = text => page.waitForFunction(t => document.querySelector('.toast')?.textContent.includes(t) || document.getElementById('toast')?.textContent.includes(t), text, { timeout: 15000 });
// Holds the next request that matches until the returned function is called.
function hold(match) {
  let release, reached; const gate = new Promise(r => { release = r; }), seen = new Promise(r => { reached = r; }); let used = false;
  app.intercept = q => { if (!used && match(q)) { used = true; reached(); return gate; } };
  return { release, seen };
}
const onDb = (action, table) => q => q.api === 'db' && q.body.action === action && q.body.table === table;
const detail = id => page.evaluate(i => { openProductDetail(i); }, id);
const hydrated = id => page.waitForFunction(i => inventory.find(p => p.id === i)?._hydrated, id);
const openDetail = async id => { await detail(id); await hydrated(id); };

test('after adding a piece, the next one can be saved', async () => {
  page = await openApp(browser, app);
  for (const name of ['First piece', 'Second piece']) {
    await page.evaluate(async v => {
      showScreen('add'); goToStep(3);
      currentAnalysis = { name: v, sku: null, description: 'A suit', colors: 'red', occasion: 'Eid', category: 'Formal' };
      document.getElementById('analysisResult').style.display = 'block';
      document.getElementById('itemNameInput').value = v; document.getElementById('priceInput').value = '120';
    }, name);
    await page.locator('#saveProductBtn').click({ timeout: 4000 });
    await page.waitForFunction(v => inventory.some(p => p.name === v) && !_intakeSaveInProgress, name);
    await page.evaluate(() => closeProductDetail());
  }
  assert.equal((await one('SELECT count(*)::int AS c FROM products')).c, 2);
  assert.match(await page.locator('#saveProductBtn').textContent(), /Save to Inventory/);
});

test('archived collections stay archived, and archiving a second keeps the first', async () => {
  for (const c of ['Old one', 'Old two']) await piece(c + ' suit', { collection_name: c, collection_names: JSON.stringify([c]) });
  page = await openApp(browser, app);
  page.on('dialog', d => d.accept());
  const archive = async name => { await page.evaluate(v => { openCollectionDetail(v); archiveCollection(document.getElementById('archiveCollBtn')); }, name); await toast(`"${name}" archived`); };
  const reload = async () => { await page.reload(); await page.waitForFunction(() => window._appBootState?.loaded); await page.waitForLoadState('networkidle'); };
  await archive('Old one'); await reload();
  assert.deepEqual(await page.evaluate(() => [...archivedCollectionNames]), ['Old one']);
  await archive('Old two'); await reload();
  assert.deepEqual(await page.evaluate(() => [...archivedCollectionNames].sort()), ['Old one', 'Old two']);
});

test('a failed archive says so and does not claim success', async () => {
  await piece('Suit', { collection_name: 'Summer', collection_names: '["Summer"]' });
  page = await openApp(browser, app);
  page.on('dialog', d => d.accept());
  app.intercept = q => onDb('upsert', 'settings')(q) ? 'connection lost' : undefined;
  await page.evaluate(() => { openCollectionDetail('Summer'); archiveCollection(document.getElementById('archiveCollBtn')); });
  await toast('could not be archived: connection lost');
  assert.deepEqual(await page.evaluate(() => [...archivedCollectionNames]), []);
});

test('a photo goes on the piece it was added to, even if another piece is opened meanwhile', async () => {
  const a = await piece('Piece A'), b = await piece('Piece B');
  page = await openApp(browser, app);
  await openDetail(a.id);
  const h = hold(q => q.api === 'storage');
  await page.setInputFiles('#galleryFileInput', await file());
  await h.seen;
  await page.evaluate(() => closeProductDetail()); await openDetail(b.id);
  h.release(); await toast('Photo added');
  assert.deepEqual((await app.sql('SELECT product_id, is_primary FROM product_images')), [{ product_id: a.id, is_primary: true }]);
  assert.deepEqual(await page.evaluate(([x, y]) => [x, y].map(id => getProductImagesSync({ id }).length), [a.id, b.id]), [1, 0]);
});

test('an AI model photo is saved on the piece it was made for', async () => {
  const a = await piece('Piece A', { ideogram_prompt: 'a suit' }), b = await piece('Piece B');
  await app.sql(`INSERT INTO product_images (product_id, storage_provider, storage_key, public_url, image_role, sort_order, is_primary) VALUES ($1,'supabase','products/${b.id}/old.webp','${app.origin}/b.webp','model',0,true)`, [b.id]);
  page = await openApp(browser, app);
  await openDetail(a.id);
  const src = 'data:image/png;base64,' + (await picture('#224466')).toString('base64');
  await page.evaluate(s => {
    productTryOnProvider = 'test'; IMAGE_GEN_PROVIDERS.test = { id: 'test', label: 'Test', generate: () => new Promise(r => { window.finishPhoto = () => r(s); }) };
    window.photoRun = _runGenerateModelPhoto('detailModelImg', 'detailModelOutput', 'detailModelBtn');
  }, src);
  await page.waitForFunction(() => window.finishPhoto);
  await page.evaluate(() => closeProductDetail()); await openDetail(b.id);
  await page.evaluate(async () => { window.finishPhoto(); await window.photoRun; });
  const rows = await app.sql('SELECT product_id, storage_key FROM product_images ORDER BY created_at');
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { product_id: b.id, storage_key: `products/${b.id}/old.webp` });
  assert.equal(rows[1].product_id, a.id);
  // Piece A's picture must not be on screen with a "Save to product" button under piece B.
  assert.equal(await page.locator('#detailModelOutput').isVisible(), false);
});

test('Save Changes finishes on its own piece when another one is opened', async () => {
  const a = await piece('Piece A'), b = await piece('Piece B', { price: 40 });
  await app.sql(`INSERT INTO collections (name) VALUES ('Eid')`);
  page = await openApp(browser, app);
  await openDetail(b.id); await page.evaluate(() => closeProductDetail());
  await openDetail(a.id);
  await page.evaluate(() => { document.getElementById('detailPriceInput').value = '150'; document.getElementById('detailCollectionInput').value = 'Eid'; });
  const h = hold(onDb('update', 'products'));
  await page.evaluate(() => { saveProductEdits(); }); await h.seen;
  await page.evaluate(() => closeProductDetail()); await detail(b.id);
  h.release(); await toast('Changes saved');
  assert.deepEqual(await app.sql('SELECT product_id FROM product_collections'), [{ product_id: a.id }]);
  assert.deepEqual(await page.evaluate(() => [currentProduct.name, currentProduct.price, _detailOrigSnapshot.price]), ['Piece B', 40, '40']);
  assert.equal((await one('SELECT price FROM products WHERE id = $1', [a.id])).price, 150);
});

test('a slow save on one piece never makes the next edit land on it', async () => {
  const a = await piece('Piece A'), b = await piece('Piece B');
  page = await openApp(browser, app);
  await openDetail(b.id); await page.evaluate(() => closeProductDetail());
  await openDetail(a.id);
  const h = hold(onDb('update', 'products'));
  await page.evaluate(() => { openChangeNameSheet('detail'); document.getElementById('changeNameInput').value = 'Piece A renamed'; document.querySelector('#changeNameSheet .btn-primary').click(); });
  await h.seen;
  await page.evaluate(() => closeProductDetail()); await detail(b.id);
  h.release(); await toast('Name updated');
  assert.equal(await page.evaluate(() => currentProduct.name), 'Piece B');
  assert.equal(await page.locator('#detailName').textContent(), 'Piece B');
});

test('typing in a piece that is still loading is kept', async () => {
  const a = await piece('Piece A', { notes: 'old note' });
  page = await openApp(browser, app);
  const h = hold(q => onDb('select', 'products')(q) && !!q.body.filter);
  await detail(a.id); await h.seen;
  await page.fill('#detailNotesInput', 'typed early'); await page.fill('#detailPriceInput', '135');
  await page.evaluate(() => _sizeStep('detailSizeGrid', '38', 1));
  h.release(); await hydrated(a.id);
  assert.equal(await page.inputValue('#detailNotesInput'), 'typed early');
  await page.evaluate(() => saveProductEdits()); await toast('Changes saved');
  assert.deepEqual(await one('SELECT notes, price FROM products WHERE id = $1', [a.id]), { notes: 'typed early', price: 135 });
  assert.equal((await sizes(a.id))['38'], 3);
});

test('a piece closed while it is still loading stays closed', async () => {
  const a = await piece('Piece A');
  page = await openApp(browser, app);
  const h = hold(q => onDb('select', 'products')(q) && !!q.body.filter);
  await detail(a.id); await h.seen;
  await page.evaluate(() => closeProductDetail());
  h.release(); await hydrated(a.id);
  assert.equal(await page.evaluate(() => document.getElementById('productDetailSheet').classList.contains('open')), false);
});

test('the Reserved For name is saved', async () => {
  const a = await piece('Piece A');
  page = await openApp(browser, app);
  await openDetail(a.id);
  await page.click('#statusBtnRes'); await toast('Status updated');
  await page.fill('#reservedForInput', 'Ayesha'); await page.click('#saveProductEditsBtn'); await toast('Changes saved');
  assert.deepEqual(await one('SELECT reserved_for, status FROM products WHERE id = $1', [a.id]), { reserved_for: 'Ayesha', status: 'reserved' });
});

test('an empty price is refused instead of silently kept', async () => {
  const a = await piece('Piece A');
  page = await openApp(browser, app);
  await openDetail(a.id);
  await page.fill('#detailPriceInput', ''); await page.click('#saveProductEditsBtn');
  await toast('price');
  assert.equal(app.calls.filter(c => onDb('update', 'products')({ api: c.name, body: c.body }) && 'notes' in c.body.data).length, 0);
  assert.equal(await page.locator('#saveProductEditsBtn').isEnabled(), true);
});

test('a note-only edit leaves stock sold on another device alone', async () => {
  const a = await piece('Piece A', { size_inventory: { 38: 5 } });
  page = await openApp(browser, app);
  await openDetail(a.id);
  await app.sql(`UPDATE products SET size_inventory = '{"38":2}' WHERE id = $1`, [a.id]);
  await page.fill('#detailNotesInput', 'hem fixed'); await page.click('#saveProductEditsBtn'); await toast('Changes saved');
  assert.equal((await sizes(a.id))['38'], 2);
});

test('changing one size keeps what another device sold from the others, and refuses a clash', async () => {
  const a = await piece('Piece A', { size_inventory: { 38: 5, 40: 3 } });
  page = await openApp(browser, app);
  await openDetail(a.id);
  await app.sql(`UPDATE products SET size_inventory = '{"38":1,"40":3}' WHERE id = $1`, [a.id]);
  await page.evaluate(() => { _sizeStep('detailSizeGrid', '40', 1); return saveProductEdits(); }); await toast('Changes saved');
  assert.deepEqual([(await sizes(a.id))['38'], (await sizes(a.id))['40']], [1, 4]);
  await app.sql(`UPDATE products SET size_inventory = '{"38":0,"40":4}' WHERE id = $1`, [a.id]);
  await page.evaluate(() => { _sizeStep('detailSizeGrid', '38', 1); return saveProductEdits().catch(() => {}); });
  await toast('38 is now 0');
  assert.equal((await sizes(a.id))['38'], 0);
  // The real count is on screen now, so the same tap goes through.
  await page.evaluate(() => { _sizeStep('detailSizeGrid', '38', 1); return saveProductEdits(); });
  assert.equal((await sizes(a.id))['38'], 1);
});

test('a piece that did not load fully keeps its note, reserved name and collections', async () => {
  page = await openApp(browser, app);
  const a = await piece('New elsewhere', { notes: 'hem 2in', status: 'reserved', reserved_for: 'Ayesha', collection_name: 'Eid', collection_names: '["Eid"]' });
  const c = await one(`INSERT INTO collections (name) VALUES ('Eid') RETURNING id`);
  await app.sql('INSERT INTO product_collections (product_id, collection_id) VALUES ($1, $2)', [a.id, c.id]);
  await page.evaluate(async () => { _mergeExhProductRows(await db('select', 'products', { columns: EXH_PRODUCT_COLS })); await loadCollectionPublishing(); });
  app.intercept = q => onDb('select', 'products')(q) && q.body.filter ? 'connection lost' : undefined;
  await detail(a.id);
  await page.fill('#detailPriceInput', '180'); await page.evaluate(() => saveProductEdits()); await toast('Changes saved');
  assert.deepEqual(await one('SELECT price, notes, reserved_for, collection_names FROM products WHERE id = $1', [a.id]),
    { price: 180, notes: 'hem 2in', reserved_for: 'Ayesha', collection_names: (await one('SELECT collection_names AS c FROM products WHERE id = $1', [a.id])).c });
  assert.match(JSON.stringify((await one('SELECT collection_names AS c FROM products')).c), /Eid/);
  assert.equal((await one('SELECT count(*)::int AS c FROM product_collections')).c, 1);
});

test('a save whose reply was lost can be corrected, and reopening shows what is stored', async () => {
  const a = await piece('Piece A', { size_inventory: { 38: 2, 40: 3 } });
  page = await openApp(browser, app);
  await openDetail(a.id);
  const lost = () => { app.intercept = q => onDb('update', 'products')(q) ? { lost: 'connection lost' } : undefined; };
  const save = () => page.evaluate(() => saveProductEdits().catch(() => {}));
  const tap = by => page.evaluate(n => _sizeStep('detailSizeGrid', '38', n), by);
  lost(); await page.fill('#detailPriceInput', '10'); await tap(3); await save();
  app.intercept = null; await page.fill('#detailPriceInput', '100'); await tap(-3); await save();
  assert.deepEqual(await one('SELECT price FROM products'), { price: 100 });
  assert.equal((await sizes(a.id))['38'], 2);
  lost(); await tap(1); await save();
  app.intercept = null; await tap(1); await save();
  assert.equal((await sizes(a.id))['38'], 4);
  lost(); await page.fill('#detailPriceInput', '10'); await save(); app.intercept = null;
  await page.evaluate(() => closeProductDetail()); await openDetail(a.id);
  await page.waitForFunction(() => document.getElementById('detailPriceInput').value === '10');
});

test('taps and typing during a save, or after reopening the piece, are not lost or undone', async () => {
  const a = await piece('Piece A', { size_inventory: { 38: 2 } });
  page = await openApp(browser, app);
  await openDetail(a.id);
  let h = hold(onDb('update', 'products'));
  await page.evaluate(() => { _sizeStep('detailSizeGrid', '38', 1); window.run = saveProductEdits(); }); await h.seen;
  await page.evaluate(() => _sizeStep('detailSizeGrid', '42', 1));
  h.release(); await page.evaluate(() => window.run);
  assert.equal(await page.textContent('#sz-detailSizeGrid-42'), '1');
  await page.evaluate(() => saveProductEdits());
  assert.deepEqual([(await sizes(a.id))['38'], (await sizes(a.id))['42']], [3, 1]);

  h = hold(onDb('update', 'products'));
  await page.fill('#detailPriceInput', '150');
  await page.evaluate(() => { _sizeStep('detailSizeGrid', '38', 2); window.run = saveProductEdits(); }); await h.seen;
  await page.evaluate(() => closeProductDetail()); await detail(a.id);
  await page.fill('#detailNotesInput', 'typed after reopening');
  h.release(); await page.evaluate(() => window.run);
  assert.equal(await page.inputValue('#detailPriceInput'), '150');
  await page.evaluate(() => saveProductEdits());
  assert.deepEqual(await one('SELECT price, notes FROM products'), { price: 150, notes: 'typed after reopening' });
  assert.equal((await sizes(a.id))['38'], 5);
});

test('a size put back after a mistaken sale is kept when another size is sold', async () => {
  const a = await piece('Piece A', { size_inventory: { 38: 2, 40: 3 } });
  page = await openApp(browser, app);
  await openDetail(a.id);
  await page.evaluate(async () => {
    await _markSizeAsSold('38', 1); _sizeStep('detailSizeGrid', '38', 1);
    await markSoldWithSizePicker(); await _markSizeAsSold('40', 1);
  });
  assert.deepEqual([(await sizes(a.id))['38'], (await sizes(a.id))['40']], [2, 2]);
});

test('a note-only edit keeps a collection whose name has a comma', async () => {
  const a = await piece('Piece A', { collection_name: 'Eid, 2026', collection_names: '["Eid, 2026"]' });
  const c = await one(`INSERT INTO collections (name) VALUES ('Eid, 2026') RETURNING id`);
  await app.sql('INSERT INTO product_collections (product_id, collection_id) VALUES ($1, $2)', [a.id, c.id]);
  page = await openApp(browser, app);
  await openDetail(a.id);
  await page.fill('#detailNotesInput', 'x'); await page.evaluate(() => saveProductEdits());
  assert.deepEqual(await app.sql('SELECT name FROM collections'), [{ name: 'Eid, 2026' }]);
  assert.deepEqual(await page.evaluate(() => getProductCollections(currentProduct)), ['Eid, 2026']);
});

test('an exhibition item can be saved again after a clash or a lost reply', async () => {
  const e = await one(`INSERT INTO exhibitions (name) VALUES ('B') RETURNING id`);
  const it = await one(`INSERT INTO exh_items (exhibition_id, name, size_inventory) VALUES ($1, 'Lawn', '{"M":4,"L":2}') RETURNING id`, [e.id]);
  const stock = async () => (await one('SELECT size_inventory AS s FROM exh_items')).s;
  page = await openApp(browser, app);
  await page.evaluate(id => openExhTracker(id), e.id); await page.waitForFunction(() => exhItems.length === 1);
  await app.sql(`UPDATE exh_items SET size_inventory = '{"M":3,"L":2}'`);
  await page.evaluate(id => { openEditExhItem(id); exhAddSizeChange('M', 1); exhAddSizeChange('L', 1); return saveExhItem(); }, it.id);
  await toast('M is now 3');
  assert.deepEqual([(await stock()).M, (await stock()).L], [3, 2]);
  await page.evaluate(() => { exhAddSizeChange('M', 1); return saveExhItem(); });
  assert.deepEqual([(await stock()).M, (await stock()).L], [4, 3]);

  app.intercept = q => onDb('update', 'exh_items')(q) ? { lost: 'connection lost' } : undefined;
  await page.evaluate(id => { openEditExhItem(id); exhAddSizeChange('M', 2); return saveExhItem(); }, it.id);
  assert.equal((await stock()).M, 6);
  app.intercept = null;
  await page.evaluate(() => { exhAddSizeChange('M', -2); return saveExhItem(); });
  assert.equal((await stock()).M, 4);
});

test('a failed save shows the reason the server gave', async () => {
  const a = await piece('Piece A');
  page = await openApp(browser, app);
  await openDetail(a.id);
  app.intercept = q => onDb('update', 'products')(q) ? 'disk is full' : undefined;
  await page.fill('#detailNotesInput', 'x'); await page.evaluate(() => saveProductEdits().catch(() => {})); await toast('disk is full');
});

test('Mark All Sold and status changes act on the piece they were tapped on', async () => {
  const a = await piece('Piece A'), b = await piece('Piece B');
  page = await openApp(browser, app);
  await openDetail(b.id); await page.evaluate(() => closeProductDetail());
  await openDetail(a.id);
  await page.fill('#detailNotesInput', 'unsaved');
  let h = hold(onDb('update', 'products'));
  await page.evaluate(() => { window.run = openMarkAllSoldConfirm(); }); await h.seen;
  await page.evaluate(() => closeProductDetail()); await detail(b.id);
  h.release(); await page.evaluate(() => window.run);
  assert.equal(await page.evaluate(() => document.getElementById('markAllSoldSheet').classList.contains('open')), false);
  for (const [action, check] of [["updateProductStatus('sold')", "status = 'sold'"], ['archiveProduct(null)', 'is_archived']]) {
    await page.evaluate(() => closeProductDetail()); await detail(a.id);
    h = hold(onDb('update', 'products'));
    await page.evaluate(code => { window.confirm = () => true; window.run = eval(code); }, action); await h.seen;
    await page.evaluate(() => closeProductDetail()); await detail(b.id);
    h.release(); await page.evaluate(() => window.run);
    assert.deepEqual(await app.sql(`SELECT name FROM products WHERE ${check}`), [{ name: 'Piece A' }]);
    assert.deepEqual(await page.evaluate(() => [currentProduct.name, currentProduct.status, !!currentProduct.is_archived]), ['Piece B', 'available', false]);
  }
});

test("another piece's photos never appear in the open piece", async () => {
  const a = await piece('Piece A'), b = await piece('Piece B');
  await app.sql(`INSERT INTO product_images (product_id, storage_provider, storage_key, public_url, image_role, sort_order, is_primary) VALUES ($1,'supabase','products/${a.id}/a.webp','${app.origin}/a.webp','front',0,true)`, [a.id]);
  page = await openApp(browser, app);
  await openDetail(b.id); await page.evaluate(() => closeProductDetail()); await openDetail(a.id);
  const h = hold(onDb('select', 'product_images'));
  await page.evaluate(() => { window.run = _refreshPhotos(); }); await h.seen;
  await page.evaluate(() => closeProductDetail()); await detail(b.id);
  h.release(); await page.evaluate(() => window.run);
  assert.deepEqual(await page.evaluate(() => window._detailPhotos), []);
});

test('an AI photo for a piece in Stock is not made from the unfinished new piece', async () => {
  const a = await piece('Piece A', { ideogram_prompt: 'a suit' });
  page = await openApp(browser, app);
  await openDetail(a.id);
  const seen = await page.evaluate(async () => {
    uploadedPhotos = { front: { dataUrl: 'data:image/png;base64,NEW' } };
    const unfinished = currentAnalysis = { name: 'Unfinished', ideogramPrompt: 'new piece' };
    productTryOnProvider = 'test';
    let got; IMAGE_GEN_PROVIDERS.test = { id: 'test', generate: async (prompt, ref, w, photos) => { got = [prompt, ref, Object.keys(photos), currentAnalysis === unfinished]; throw new Error('stop'); } };
    await generateDetailModelPhoto();
    return got.concat(currentAnalysis === unfinished);
  });
  assert.deepEqual(seen.slice(0, 3), ['a suit', null, []]);
  assert.equal(seen[4], true);
});

test('selling a size counts down from the stock in the database', async () => {
  const a = await piece('Piece A', { size_inventory: { 38: 5 } });
  page = await openApp(browser, app);
  await openDetail(a.id);
  await app.sql(`UPDATE products SET size_inventory = '{"38":2}' WHERE id = $1`, [a.id]);
  await page.evaluate(() => _markSizeAsSold('38', 1));
  assert.equal((await sizes(a.id))['38'], 1);
  await app.sql(`UPDATE products SET size_inventory = '{"38":0}', status = 'sold' WHERE id = $1`, [a.id]);
  await page.evaluate(() => _markSizeAsSold('38', 1));
  await toast('Size 38 is sold out');
  assert.equal((await sizes(a.id))['38'], 0);
});

test('replacing a blurred customer photo clears the blurred mark and the parked original', async () => {
  const a = await piece('Piece A');
  const key = `products/${a.id}/${crypto.randomUUID()}/master.webp`, original = `products/${a.id}/${crypto.randomUUID()}/master.webp`;
  app.files.set(key, { type: 'image/webp', bytes: Buffer.from('x') }); app.files.set(original, { type: 'image/webp', bytes: Buffer.from('x') });
  const id = (await app.db({ action: 'insert', table: 'product_images', data: { product_id: a.id, storage_provider: 'supabase', storage_key: key, public_url: `${app.origin}/x.webp`, image_role: 'customer', sort_order: 0, is_primary: false,
    blur_meta: { blurred: true, original: { storage_provider: 'supabase', storage_key: original, public_url: `${app.origin}/o.webp`, variants: {} } } } })).data[0].id;
  page = await openApp(browser, app);
  await openDetail(a.id);
  await page.evaluate(i => { _replaceTargetId = i; }, id);
  await page.setInputFiles('#galleryReplaceInput', await file()); await toast('Replaced');
  assert.deepEqual((await one('SELECT blur_meta FROM product_images')).blur_meta, {});
  assert.equal(await page.getByText('FACE BLURRED').count(), 0);
  assert.equal(app.files.has(original), false);
});

test('a campaign cannot be saved while its picture is uploading, and the picture stays with it', async () => {
  page = await openApp(browser, app);
  await page.evaluate(async () => { await openStorefrontHome(); openCampaignEditor(null); campaignSet('heading', 'Royal'); });
  const h = hold(q => q.api === 'storage');
  await page.setInputFiles('#homeCampaignImageInput', await file()); await h.seen;
  await page.evaluate(() => saveCampaign()); await toast('still uploading');
  // Switching to the Sale Edit must not hand it the campaign's picture.
  await page.evaluate(() => { closeSheet('homeCampaignSheet'); openSaleCampaignEditor(); });
  h.release(); await page.waitForFunction(() => !_homeUploads.length);
  assert.equal(await page.evaluate(() => _homeDraft.media_url), null);
  await page.evaluate(() => { closeSheet('homeCampaignSheet'); openCampaignEditor(null); campaignSet('heading', 'Royal'); });
  await page.setInputFiles('#homeCampaignImageInput', await file());
  await page.waitForFunction(() => _homeDraft.media_url);
  await page.evaluate(() => saveCampaign()); await toast('Campaign saved');
  const cfg = (await one('SELECT homepage_config AS c FROM website_settings')).c;
  assert.match(cfg.campaigns[0].media_url, /homepage\//);
});

const newSale = (fields, ids = [], mode = 'default') => page.evaluate(([f, list, m]) => {
  openSaleEditor(null); Object.entries(f).forEach(([k, v]) => saleDraftSet(k, v)); list.forEach(id => { saleTogglePickProduct(id); if (m !== 'default') saleSetMode(id, m); });
}, [fields, ids, mode]);

test('a new sale that fails halfway is not live, and trying again finishes the same sale', async () => {
  const a = await piece('Piece A'); await piece('Piece B');
  page = await openApp(browser, app);
  await newSale({ name: 'Eid', scope_type: 'sitewide', default_discount_percent: 20 }, [a.id], 'exclude');
  app.intercept = q => onDb('insert', 'sale_products')(q) ? 'connection lost' : undefined;
  await page.evaluate(() => saveSale());
  assert.deepEqual(await app.sql('SELECT enabled FROM sales'), [{ enabled: false }]);
  app.intercept = null;
  await page.evaluate(() => saveSale()); await toast('Sale saved');
  assert.deepEqual(await app.sql('SELECT name, enabled FROM sales'), [{ name: 'Eid', enabled: true }]);
  assert.equal((await one(`SELECT pricing_mode AS m FROM sale_products WHERE product_id = $1`, [a.id])).m, 'exclude');
});

test('leaving the Sales screen while a sale is saving does not empty it', async () => {
  const a = await piece('Piece A'), b = await piece('Piece B');
  page = await openApp(browser, app);
  await page.evaluate(() => openSalesScreen());
  await newSale({ name: 'Picks', default_discount_percent: 10 }, [a.id, b.id]);
  await page.evaluate(() => saveSale()); await toast('Sale saved');
  await page.evaluate(() => { openSaleEditor(sales[0].id); saleDraftSet('default_discount_percent', 15); });
  const h = hold(onDb('update', 'sales'));
  await page.evaluate(() => { window.saving = saveSale(); }); await h.seen;
  await page.evaluate(() => closeSalesScreen()); h.release(); await page.evaluate(() => window.saving);
  assert.deepEqual(await app.sql('SELECT discount_percent AS d FROM sale_products'), [{ d: 15 }, { d: 15 }]);
});

test('a sale whose rows were stored but never confirmed can still be finished', async () => {
  const a = await piece('Piece A'), b = await piece('Piece B');
  await app.sql(`INSERT INTO collections (name) VALUES ('Eid'), ('Summer')`);
  page = await openApp(browser, app);
  await newSale({ name: 'Lost reply', scope_type: 'sitewide', default_discount_percent: 20 });
  app.intercept = q => onDb('insert', 'sale_products')(q) ? { lost: 'connection lost' } : undefined;
  await page.evaluate(() => saveSale());
  app.intercept = null;
  await page.evaluate(() => saveSale()); await toast('Sale saved');
  assert.deepEqual((await app.sql('SELECT product_id AS id FROM sale_products')).map(r => r.id).sort(), [a.id, b.id].sort());

  await newSale({ name: 'Two collections', scope_type: 'collections', default_discount_percent: 10 });
  await page.evaluate(() => { _saleDraft._collectionIds = collections.map(c => c.id); });
  let seen = 0;
  app.intercept = q => onDb('insert', 'sale_collections')(q) && ++seen === 2 ? 'connection lost' : undefined;
  await page.evaluate(() => saveSale());
  app.intercept = null;
  await page.evaluate(() => saveSale());
  assert.equal((await one('SELECT count(*)::int AS c FROM sale_collections')).c, 2);
  assert.deepEqual(await app.sql('SELECT name, enabled FROM sales ORDER BY name'), [{ name: 'Lost reply', enabled: true }, { name: 'Two collections', enabled: true }]);
});

test('reopening a sale while it is still saving does not leave a half-saved copy to save again', async () => {
  const a = await piece('Piece A'), b = await piece('Piece B');
  page = await openApp(browser, app);
  await page.evaluate(() => openSalesScreen());
  await newSale({ name: 'Picks', default_discount_percent: 10 }, [a.id, b.id]);
  const h = hold(onDb('insert', 'sale_products'));
  await page.evaluate(() => { window.saving = saveSale(); }); await h.seen;
  await page.evaluate(() => { backToSalesList(); openSaleEditor(sales[0].id); });
  h.release(); await page.evaluate(() => window.saving);
  assert.equal(await page.evaluate(() => _saleDraft), null);
  await page.evaluate(() => { openSaleEditor(sales[0].id); return saveSale(); });
  assert.deepEqual(await app.sql('SELECT enabled, (SELECT count(*)::int FROM sale_products) AS pieces FROM sales'), [{ enabled: true, pieces: 2 }]);
});

test('a sale opened again after a lost reply shows every piece it really holds', async () => {
  const a = await piece('Piece A'), b = await piece('Piece B');
  page = await openApp(browser, app);
  await page.evaluate(() => openSalesScreen());
  await newSale({ name: 'Picks', default_discount_percent: 10 }, [a.id]);
  await page.evaluate(() => saveSale());
  app.intercept = q => onDb('insert', 'sale_products')(q) ? { lost: 'connection lost' } : undefined;
  await page.evaluate(async id => { await openSaleEditor(sales[0].id); saleTogglePickProduct(id); await saveSale(); }, b.id);
  app.intercept = null;
  await page.evaluate(async () => { backToSalesList(); await openSaleEditor(sales[0].id); });
  assert.deepEqual(await page.evaluate(() => Object.keys(_saleRules).sort()), [a.id, b.id].sort());
  await page.evaluate(() => { saleDraftSet('default_discount_percent', 50); return saveSale(); });
  assert.deepEqual(await app.sql('SELECT discount_percent AS d FROM sale_products'), [{ d: 50 }, { d: 50 }]);
});

test('double taps make one exhibition and one customer', async () => {
  page = await openApp(browser, app);
  await page.evaluate(async () => {
    document.getElementById('exhNameInput').value = 'Eid Bazaar'; document.getElementById('custNameInput').value = 'Ayesha';
    await Promise.all([saveExhibition(), saveExhibition()]); await Promise.all([saveCustomer(), saveCustomer()]);
  });
  assert.equal((await one('SELECT count(*)::int AS c FROM exhibitions')).c, 1);
  assert.equal((await one('SELECT count(*)::int AS c FROM customers')).c, 1);
});

const exhibition = async () => {
  const e = await one(`INSERT INTO exhibitions (name) VALUES ('Bazaar') RETURNING id`);
  const item = await one(`INSERT INTO exh_items (exhibition_id, name, price_usd, size_inventory) VALUES ($1, 'Lawn suit', 80, '{"M":4}') RETURNING id`, [e.id]);
  return { e: e.id, item: item.id };
};
const stock = async id => (await one('SELECT size_inventory AS s FROM exh_items WHERE id = $1', [id])).s.M;

// The database itself says no, so nothing was written.
const refusedBy = table => q => q.method === 'PATCH' && q.table === table ? 'refused' : undefined;

test('a failed void changes nothing, and voiding again returns the stock once', async () => {
  const { e, item } = await exhibition();
  await app.sql(`INSERT INTO exh_sales (exhibition_id, item_id, size, quantity, sold_price_usd) VALUES ($1, $2, 'M', 1, 80)`, [e, item]);
  page = await openApp(browser, app);
  await page.evaluate(id => openExhTracker(id), e); await page.waitForFunction(() => exhSales.length === 1);
  const id = await page.evaluate(() => exhSales[0].id);
  for (const table of ['exh_items', 'exh_sales']) {
    app.intercept = refusedBy(table);
    await page.evaluate(i => _confirmVoidExhSale(i), id); await toast('Could not void: refused');
    app.intercept = null;
    assert.deepEqual([await stock(item), (await one('SELECT voided FROM exh_sales')).voided], [4, false], `after ${table} failed`);
  }
  await page.evaluate(i => _confirmVoidExhSale(i), id); await toast('Sale voided');
  assert.deepEqual([await stock(item), (await one('SELECT voided FROM exh_sales')).voided], [5, true]);
});

test('a sale voided twice at the same moment returns its pieces once', async () => {
  const { e, item } = await exhibition(), a = await piece('Piece A', { size_inventory: { 38: 1 } });
  page = await openApp(browser, app);
  const left = { item_id: async () => stock(item), product_id: async () => (await sizes(a.id))['38'] };
  for (const [column, id, size] of [['item_id', item, 'M'], ['product_id', a.id, '38']]) {
    await app.sql(`TRUNCATE exh_sales`);
    await app.sql(`INSERT INTO exh_sales (exhibition_id, ${column}, size, quantity, sold_price_usd) VALUES ($1, $2, $3, 1, 80)`, [e, id, size]);
    await page.evaluate(i => openExhTracker(i), e); await page.waitForFunction(c => exhSales.length === 1 && exhSales[0][c], column); await page.waitForLoadState('networkidle');
    const before = await left[column]();
    // A void whose pieces cannot be returned is taken back.
    app.intercept = refusedBy(column === 'item_id' ? 'exh_items' : 'products');
    await page.evaluate(() => _confirmVoidExhSale(exhSales[0].id)); await toast('Could not void: refused');
    app.intercept = null;
    assert.deepEqual([await left[column](), (await one('SELECT voided FROM exh_sales')).voided], [before, false], column);
    // Two taps, then another phone that still lists the sale.
    await page.evaluate(async () => { const sale = exhSales[0]; await Promise.all([_confirmVoidExhSale(sale.id), _confirmVoidExhSale(sale.id)]); exhSales = [sale]; await _confirmVoidExhSale(sale.id); });
    await toast('already voided');
    assert.deepEqual([await left[column](), (await one('SELECT voided FROM exh_sales')).voided, await page.evaluate(() => exhSales.length)], [before + 1, true, 0], column);
  }
});

test('a void whose reply was lost never returns its pieces twice, and says to check the count', async () => {
  const { e, item } = await exhibition();
  await app.sql(`INSERT INTO exh_sales (exhibition_id, item_id, size, quantity, sold_price_usd) VALUES ($1, $2, 'M', 1, 80)`, [e, item]);
  page = await openApp(browser, app);
  const open = async () => { await page.evaluate(id => openExhTracker(id), e); await page.waitForFunction(() => exhSales.length === 1); await page.waitForLoadState('networkidle'); };
  const tapVoid = () => page.evaluate(() => _confirmVoidExhSale(exhSales[0].id));
  const now = async () => [await stock(item), (await one('SELECT voided FROM exh_sales')).voided, await page.evaluate(() => exhSales.length)];
  await open();
  app.intercept = q => onDb('update', 'exh_items')(q) ? { lost: 'connection lost' } : undefined;
  await tapVoid(); await toast('Please check the count');
  assert.deepEqual(await now(), [5, true, 0]);
  // The reply to the mark itself is lost: she is asked to try again, and then to check.
  await app.sql('UPDATE exh_sales SET voided = false'); await open();
  app.intercept = q => onDb('update', 'exh_sales')(q) ? { lost: 'connection lost' } : undefined;
  await tapVoid(); await toast('Please void it again');
  assert.deepEqual(await now(), [5, true, 1]);
  app.intercept = null;
  await tapVoid(); await toast('check that its pieces are back');
  assert.deepEqual(await now(), [5, true, 0]);
});

test('editing an exhibition item without touching sizes keeps sales made on another device', async () => {
  const { e, item } = await exhibition();
  page = await openApp(browser, app);
  await page.evaluate(id => openExhTracker(id), e); await page.waitForFunction(() => exhItems.length === 1);
  await page.evaluate(id => openEditExhItem(id), item);
  await app.sql(`UPDATE exh_items SET size_inventory = '{"M":1}' WHERE id = $1`, [item]);
  await page.fill('#exhItemNotesInput', 'front rack'); await page.evaluate(() => saveExhItem()); await toast('Item updated');
  assert.equal(await stock(item), 1);
});

test('WhatsApp links to US customers carry the country code, and lead text shows as typed', async () => {
  await app.sql(`INSERT INTO customer_leads (name, phone, notes) VALUES ('Sana <3 Eid', '(732) 555-0134', 'size <M>'), ('Mina', '+92 300 5550134', null)`);
  page = await openApp(browser, app);
  await page.evaluate(() => renderLeads());
  assert.deepEqual((await page.locator('#leadsList a[href*="wa.me"]').evaluateAll(l => l.map(a => a.getAttribute('href')))).sort(), ['https://wa.me/17325550134', 'https://wa.me/923005550134']);
  const text = await page.locator('#leadsList').textContent();
  assert.ok(text.includes('Sana <3 Eid') && text.includes('size <M>'));
  assert.deepEqual(await page.evaluate(() => ['(732) 555-0134', '+65 8123 4567'].map(normalizeWhatsapp)), ['17325550134', '6581234567']);
});

test('a second signup does not erase what the first one said', async () => {
  const send = body => fetch(app.origin + '/api/leads', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
  await send({ name: 'Sana', phone: '7325550134', state: 'NJ', email: 's@example.com', preferred_sizes: ['40'], interests: ['Eid'], has_purchased: true });
  await send({ name: 'Sana K', phone: '7325550134', preferred_sizes: ['42'] });
  assert.deepEqual(await app.sql('SELECT name, state, email, preferred_sizes, interests, has_purchased FROM customer_leads'),
    [{ name: 'Sana K', state: 'NJ', email: 's@example.com', preferred_sizes: ['42'], interests: ['Eid'], has_purchased: true }]);
});

test('the same number typed differently is one person, and only the App gets their record back', async () => {
  const send = (body, headers = {}) => fetch(app.origin + '/api/leads', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }).then(r => r.json());
  const inApp = { 'x-meraki-pin': deviceToken() };
  await send({ name: 'Sana', phone: '(732) 555-0134', notes: 'private note' }, inApp);
  const again = await send({ name: 'Sana', phone: '+1 732.555.0134', state: 'NJ' });
  assert.equal(again.data.notes, null); assert.equal('updated' in again, false);
  await send({ name: 'Sana', phone: '17325550134', source_event: 'Diwali 2026' });       // another event is another signup
  await send({ name: 'Mina', phone: '+92 300 5550134' }); await send({ name: 'Mina', phone: '0092 3005550134', state: 'NY' });
  await send({ name: 'Zoya', phone: '9732555013' });
  await send({ name: 'Sana', phone: '7325550134', source: 'manual', source_event: 'Salon Rack 2026', notes: 'x' });   // no PIN: its own event only, and no notes
  assert.deepEqual(await app.sql('SELECT name, phone, state, notes, source_event AS at FROM customer_leads ORDER BY created_at'), [
    { name: 'Sana', phone: '(732) 555-0134', state: 'NJ', notes: 'private note', at: "APPNA'26" },
    { name: 'Sana', phone: '17325550134', state: null, notes: null, at: 'Diwali 2026' },
    { name: 'Mina', phone: '+92 300 5550134', state: 'NY', notes: null, at: "APPNA'26" },
    { name: 'Zoya', phone: '9732555013', state: null, notes: null, at: "APPNA'26" },
    { name: 'Sana', phone: '7325550134', state: null, notes: null, at: 'Salon Rack 2026' }]);
  const list = headers => fetch(app.origin + '/api/leads', { headers }).then(r => r.status);
  assert.deepEqual([await list({}), await list(inApp)], [401, 200]);
  delete process.env.MERAKI_ADMIN_PIN;
  try { assert.equal(await list({}), 500); assert.ok((await send({ name: 'Hina', phone: '7325550199' })).data.id); }
  finally { process.env.MERAKI_ADMIN_PIN = app.pin; }
});

test('a lead added in the App is registered where it was taken, and an earlier signup is updated', async () => {
  await app.sql(`INSERT INTO customer_leads (name, phone, source, source_event) VALUES ('Sana', '(732) 555-0134', 'qr', 'Salon Rack 2026')`);
  page = await openApp(browser, app);
  await page.evaluate(() => showScreen('people'));
  const add = async (name, phone) => {
    await page.evaluate(() => openAddLeadSheet());
    await page.fill('#leadNameInput', name); await page.fill('#leadPhoneInput', phone); await page.selectOption('#leadStateInput', 'NJ');
    await page.evaluate(() => saveLead());
    await page.waitForFunction(() => !document.getElementById('addLeadSheet').classList.contains('open'));
  };
  await add('Sana K', '7325550134');
  await add('Ali', '7325550134'); await add('Mina', '7325550135');
  await page.evaluate(() => _setLeadsFilter('diwali')); await add('Zoya', '7325550136');
  await page.evaluate(() => { _setLeadsFilter('all'); exhibitions = [{ id: 'x', name: 'Edison Mela', status: 'active' }]; }); await add('Hina', '7325550137');
  assert.deepEqual(await app.sql('SELECT name, source, source_event AS at FROM customer_leads ORDER BY created_at'), [
    { name: 'Sana K', source: 'qr', at: 'Salon Rack 2026' }, { name: 'Ali', source: 'manual', at: 'Added in the App' }, { name: 'Mina', source: 'manual', at: 'Added in the App' },
    { name: 'Zoya', source: 'manual', at: 'Diwali 2026' }, { name: 'Hina', source: 'manual', at: 'Edison Mela' }]);
});

test('lists that could not be loaded say so, and Try again loads them', async () => {
  await app.sql(`INSERT INTO customers (name) VALUES ('Sana')`); await app.sql(`INSERT INTO customer_leads (name, phone) VALUES ('Mina', '7325550134')`);
  await app.sql(`INSERT INTO exhibitions (name, status) VALUES ('Edison Mela', 'upcoming')`); await piece('Piece A');
  const lists = ['customers', 'customer_leads', 'exhibitions'];
  app.intercept = q => !q.api && lists.includes(q.table) ? 'connection lost' : undefined;
  page = await openApp(browser, app);
  assert.match(await page.locator('#smartRecommendations').textContent(), /Exhibitions could not be loaded/);
  const check = async (list, open, name) => {
    await page.evaluate(open);
    const text = await page.locator(list).textContent();
    assert.match(text, /connection lost/); assert.doesNotMatch(text, /yet/);
    app.intercept = null; await page.locator(list).getByText('Try again').click();
    await page.waitForFunction(([l, n]) => document.querySelector(l).textContent.includes(n), [list, name]);
    assert.doesNotMatch(await page.locator(list).textContent(), /Could not load/);
  };
  await check('#leadsList', () => { showScreen('people'); }, 'Mina');
  await check('#customerList', () => _setPeopleTab('contacts'), 'Sana');
  await check('#exhibitionList', () => { showScreen('show'); }, 'Edison Mela');
});

test('a collection name with a comma is refused', async () => {
  const a = await piece('Piece A', { collection_name: 'Eid', collection_names: '["Eid"]' });
  page = await openApp(browser, app);
  await page.evaluate(id => { openNewCollectionSheet(); toggleNewCollPiece(id); document.getElementById('newCollNameInput').value = 'Eid, 2027'; return saveNewCollection(); }, a.id);
  assert.match(await page.locator('#newCollNameError').textContent(), /comma/);
  await page.evaluate(() => { closeSheet('newCollectionSheet'); openCollectionDetail('Eid'); document.getElementById('collRenameInput').value = 'Eid, 2027'; return renameCollection(); });
  await toast('comma');
  assert.deepEqual(await page.evaluate(() => {
    openCollectionPicker({ context: 'detail', mode: 'multi', targetId: 'detailCollectionInput' });
    document.getElementById('collPickerNewInput').value = 'Eid, 2027'; applyCollPickerNew(); return [..._collPickerSelected];
  }), []);
  assert.equal((await one('SELECT collection_names AS c FROM products')).c, '["Eid"]');
});

test('pictures for canvas work load for the App only', async () => {
  const outside = http.createServer((q, r) => { r.writeHead(200, { 'Content-Type': 'text/plain' }); r.end('private'); });
  await new Promise(r => outside.listen(0, '127.0.0.1', r));
  const get = (url, headers) => fetch(`${app.origin}/api/ideogram?url=${encodeURIComponent(url)}`, { headers });
  const key = 'products/a/b/master.webp', photo = `${app.origin}/storage/v1/object/public/product-images/${key}`;
  app.files.set(key, { type: 'image/png', bytes: await picture('#123456') });
  try {
    for (const url of [`http://127.0.0.1:${outside.address().port}/`, `${app.origin}/rest/v1/customers`, `${app.origin}/storage/v1/object/public/../../../../rest/v1/customers`, 'https://example.com/a.png', photo, 'nonsense'])
      assert.equal((await get(url)).status, 401, url);
    const inApp = { 'x-meraki-pin': deviceToken() };
    assert.equal((await get('nonsense', inApp)).status, 400);
    assert.equal((await get(`http://127.0.0.1:${outside.address().port}/`, inApp)).status, 400);
    assert.equal((await get(photo, inApp)).headers.get('content-type'), 'image/png');
    assert.equal((await get(photo + 'x', inApp)).status, 502);
    app.files.set('drawing.svg', { type: 'image/svg+xml', bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>') });
    assert.equal((await get(photo.replace(key, 'drawing.svg'), inApp)).status, 502, 'a drawing can carry a script');
  } finally { outside.close(); }
  // This process is the server, so the outside picture host is answered here.
  const real = globalThis.fetch, made = await picture('#654321');
  globalThis.fetch = (u, o) => String(u) === 'https://pictures.example/made.png' ? Promise.resolve(new Response(made, { headers: { 'content-type': 'binary/octet-stream' } })) : real(u, o);
  try {
    page = await openApp(browser, app);
    assert.deepEqual(await page.evaluate(urls => Promise.all(urls.map(async src => {
      const i = await loadImg(await _canvasSafeImageSrc(src)), c = document.createElement('canvas'); c.width = c.height = 1;
      c.getContext('2d').drawImage(i, 0, 0); return [...c.getContext('2d').getImageData(0, 0, 1, 1).data];
    })), [photo, 'https://pictures.example/made.png']), [[18, 52, 86, 255], [101, 67, 33, 255]]);
  } finally { globalThis.fetch = real; }
});

test('a rewritten description that could not be saved is not reported as saved', async () => {
  const a = await piece('Piece A', { description_en: 'Original' });
  page = await openApp(browser, app);
  await openDetail(a.id);
  app.intercept = q => onDb('update', 'products')(q) ? 'connection lost' : undefined;
  await page.evaluate(async () => {
    callClaude = async () => JSON.stringify({ description_en: 'New words', catalog_blurb: 'x', share_blurb: 'y' });
    openBioEditor('detail'); await _openBioRegenerate('simple', true);
  });
  assert.equal(await page.evaluate(() => currentProduct.description_en), 'Original');
  assert.match(await page.locator('#bioEditContent').textContent(), /connection lost/);
});

// What was asked of the API since the last look, as `insert sale_products`, `select ×10`, `inquiries`.
const asked = () => app.calls.splice(0).map(c => c.name !== 'db' ? c.name : `${c.body.action} ${c.body.reads ? '×' + c.body.reads.length : c.body.table}`);

test('the App opens with a few requests, and says so when they fail', async () => {
  await piece('Piece A');
  page = await openApp(browser, app); // the first time ever also fills in New Arrivals and web addresses
  asked(); await page.reload(); await page.waitForFunction(() => window._appBootState?.loaded);
  assert.deepEqual(asked().sort(), ['inquiries', 'leads', 'select product_images', 'select ×13']);
  app.intercept = q => q.api === 'db' && q.body.reads ? 'connection lost' : undefined;
  await page.evaluate(() => _bootLoadData());
  assert.match(await page.locator('#screen-home').textContent(), /Could not load inventory/);
  app.intercept = null; await page.locator('#screen-home').getByText('Retry').click();
  await page.waitForFunction(() => window._appBootState.loaded && inventory.length === 1);

  // One slow list does not keep the message, or a retry, from her.
  let release; const slow = new Promise(r => { release = r; });
  app.intercept = q => q.api === 'leads' ? slow : q.table === 'products' ? 'connection lost' : undefined;
  await page.evaluate(() => { _bootLoadData(); });
  await page.waitForFunction(() => window._appBootState.error);
  app.intercept = null; await page.locator('#screen-home').getByText('Retry').click();
  await page.waitForFunction(() => window._appBootState.loaded);
  release(); await page.waitForLoadState('networkidle');
  assert.deepEqual(await page.evaluate(() => [window._appBootState.loaded, inventory.length]), [true, 1]);
});

test('a late answer to an old PIN does not undo the new one', async () => {
  await piece('Piece A'); await app.sql(`INSERT INTO sales (name, enabled, scope_type, default_discount_percent) VALUES ('Winter', true, 'sitewide', 10)`);
  page = await openApp(browser, app);
  for (const late of [q => q.api === 'leads', q => q.api === 'db' && q.body.reads]) {
    await page.evaluate(() => localStorage.setItem('meraki_admin_pin', 'old-pin'));
    const h = hold(late);
    await page.evaluate(() => { _bootLoadData(); }); await h.seen;
    await page.locator('#adminPinInput').evaluate((el, pin) => { el.value = pin; }, app.pin); // longer than a real one
    await page.locator('#adminPinBtn').click();
    await page.waitForFunction(() => window._appBootState.loaded && inventory.length === 1);
    h.release(); await page.waitForLoadState('networkidle');
    assert.equal(await page.locator('#adminPinGate').isVisible(), false);
    assert.deepEqual(await page.evaluate(() => [_getStoredPin(), sales.length, salesLoaded, inventory.length, Object.values(_listError)]), [deviceToken(), 1, true, 1, [null, null, null]]);
  }
});

test('a phone remembered earlier opens unasked, and only a changed PIN asks again', async () => {
  await piece('Piece A'); asked();
  page = await openApp(browser, app, '/', app.pin);
  assert.equal(await page.locator('#adminPinGate').isVisible(), false);
  assert.equal(await page.evaluate(() => _getStoredPin()), deviceToken());
  assert.equal(asked().filter(c => c === 'admin-auth').length, 1);
  await page.context().close();

  const typed = async pin => { await page.locator('#adminPinInput').fill(pin); await page.locator('#adminPinBtn').click(); };
  for (const remembered of ['1111', 'device.of-the-pin-before']) { // the old PIN itself, and a token for it
    page = await openApp(browser, app, '/signup.html', remembered); // the App itself would not finish loading
    await page.goto(app.origin); await page.locator('#adminPinGate').waitFor();
    await typed('2222'); await page.getByText('Incorrect PIN').waitFor();
    await typed(app.pin.slice(0, 8)); await page.getByText('Incorrect PIN').waitFor();
    await page.locator('#adminPinInput').evaluate((el, pin) => { el.value = pin; }, app.pin); // longer than a real one
    await page.locator('#adminPinBtn').click();
    await page.waitForFunction(() => window._appBootState?.loaded && inventory.length === 1);
    if (remembered === '1111') await page.context().close();
  }
});

test('a sale takes the same few requests however many pieces it has', async () => {
  const ids = []; for (let i = 0; i < 12; i++) ids.push((await piece('Piece ' + i)).id);
  page = await openApp(browser, app);
  await page.evaluate(() => openSalesScreen());
  const writes = () => asked().filter(c => !/^select/.test(c)), rows = () => app.sql('SELECT product_id AS id, discount_percent AS d, regular_price_snapshot AS was FROM sale_products ORDER BY product_id');
  await newSale({ name: 'Picks', default_discount_percent: 10 }, ids);
  asked(); await page.evaluate(() => saveSale()); await toast('Sale saved');
  const made = writes(); assert.equal(made.filter(c => c === 'insert sale_products').length, 1); assert.ok(made.length <= 4, made.join(', '));
  assert.deepEqual(await rows(), ids.toSorted().map(id => ({ id, d: 10, was: 100 })));

  await page.evaluate(async () => { await openSaleEditor(sales[0].id); saleDraftSet('default_discount_percent', 25); });
  asked(); await page.evaluate(() => saveSale());
  assert.deepEqual(writes(), ['update sales', 'upsert sale_products']);
  assert.deepEqual(await rows(), ids.toSorted().map(id => ({ id, d: 25, was: 100 })));

  await page.evaluate(async list => { await openSaleEditor(sales[0].id); list.forEach(id => saleTogglePickProduct(id)); }, ids.slice(0, 5));
  asked(); await page.evaluate(() => saveSale());
  assert.deepEqual(writes(), ['update sales', 'delete sale_products']);
  assert.deepEqual((await rows()).map(r => r.id), ids.slice(5).sort());

  asked(); await page.evaluate(() => duplicateSale(sales[0].id));
  assert.deepEqual(writes(), ['insert sales', 'insert sale_products']);
  assert.deepEqual((await app.sql('SELECT count(*)::int AS c FROM sale_products GROUP BY sale_id')).map(r => r.c), [7, 7]);
});

test('lists show the small copy of a photo, and a photo without one shows the original', async () => {
  const bytes = await picture('#7a2340'), url = k => `${app.origin}/storage/v1/object/public/product-images/${k}`;
  const photo = async (p, copies) => {
    for (const k of ['master', ...copies]) if (k !== 'lost') app.files.set(`${p.id}/${k}.png`, { type: 'image/png', bytes });
    const variants = Object.fromEntries(copies.map(k => [k === 'lost' ? 560 : k, { storage_key: `${p.id}/${k}.png`, public_url: url(`${p.id}/${k}.png`) }]));
    await app.db({ action: 'insert', table: 'product_images', data: { product_id: p.id, storage_provider: 'supabase', storage_key: `${p.id}/master.png`, public_url: url(`${p.id}/master.png`), image_role: 'front', is_primary: true, variants } });
  };
  const copies = await piece('With copies'), none = await piece('Without copies'), lost = await piece('Copy is gone');
  await photo(copies, ['560', '960', '1400']); await photo(none, []); await photo(lost, ['lost']);
  page = await openApp(browser, app);
  await page.evaluate(() => showScreen('stock'));
  await page.waitForFunction(() => { const all = [...document.querySelectorAll('#inventoryGrid img')]; return all.length === 3 && all.every(i => i.naturalWidth); });
  const shown = sel => page.evaluate(s => [...document.querySelectorAll(s)].map(i => i.src.split('/').slice(-2).join('/')).sort(), sel);
  assert.deepEqual(await shown('#inventoryGrid img'), [`${copies.id}/560.png`, `${none.id}/master.png`, `${lost.id}/master.png`].sort());
  for (const [p, large, small] of [[copies, '960', '560'], [none, 'master', 'master']]) {
    await openDetail(p.id); await page.waitForFunction(() => document.querySelector('#photosGrid img')?.naturalWidth);
    assert.deepEqual([await shown('#detailPhoto'), await shown('#photosGrid img')], [[`${p.id}/${large}.png`], [`${p.id}/${small}.png`]]);
    await page.evaluate(() => closeProductDetail());
  }
  await openDetail(lost.id); await page.locator('#photosGrid').scrollIntoViewIfNeeded();
  await page.waitForFunction(id => { const i = document.querySelector('#photosGrid img'); return i?.src.includes(id + '/master') && i.naturalWidth; }, lost.id);
});

test('opening an exhibition reads it in two requests and shows stock as it is now', async () => {
  const a = await piece('Piece A'), b = await piece('Piece B'), [{ id }] = await app.sql(`INSERT INTO exhibitions (name, status) VALUES ('Edison Mela', 'active') RETURNING id`);
  await app.sql('INSERT INTO exhibition_items (exhibition_id, product_id) VALUES ($1, $2)', [id, a.id]);
  page = await openApp(browser, app);
  await app.sql(`UPDATE products SET size_inventory = '{"38":1}' WHERE id = $1`, [a.id]); // sold on another phone
  asked(); await page.evaluate(i => openExhTracker(i), id); await page.waitForFunction(() => exhLinks.length === 1);
  assert.deepEqual(asked().sort(), ['select exh_items', 'select ×3']);
  assert.equal(await page.evaluate(i => _exhProductRemaining(inventory.find(p => p.id === i)), a.id), 1);
  assert.equal(await page.evaluate(i => _exhProductRemaining(inventory.find(p => p.id === i)), b.id), 5);

  // Photos can take a while. A price changed in the meantime must stay changed.
  await page.reload(); await page.waitForFunction(() => window._appBootState?.loaded);
  await app.sql(`UPDATE products SET size_inventory = '{"38":4}' WHERE id = $1`, [a.id]);
  const h = hold(onDb('select', 'exh_items'));
  await page.evaluate(i => { window.opening = openExhTracker(i); }, id); await h.seen;
  await page.waitForFunction(i => _exhProductRemaining(inventory.find(p => p.id === i)) === 4, a.id);
  await page.evaluate(i => { inventory.find(p => p.id === i).price = 250; }, a.id);
  h.release(); await page.evaluate(() => window.opening);
  assert.equal(await page.evaluate(i => inventory.find(p => p.id === i).price, a.id), 250);
});

test('the suggested exhibition price follows a sale that is running, and says why', async () => {
  const a = await piece('Piece A', { price: 150 }), b = await piece('Piece B', { price: 90 });
  const [{ id: show }] = await app.sql(`INSERT INTO exhibitions (name, status) VALUES ('Edison Mela', 'active') RETURNING id`);
  await app.sql('INSERT INTO exhibition_items (exhibition_id, product_id) VALUES ($1, $2), ($1, $3)', [show, a.id, b.id]);
  await app.sql(`INSERT INTO exh_items (exhibition_id, name, price_usd, size_inventory) VALUES ($1, 'Lawn suit', 80, '{"M":4}')`, [show]);
  await app.sql(`INSERT INTO sales (name, enabled, scope_type, default_discount_percent, starts_on, ends_on) VALUES
    ('Draft', false, 'sitewide', 50, '-infinity', 'infinity'), ('Ended', true, 'sitewide', 60, '-infinity', '2020-01-01'), ('Later', true, 'sitewide', 70, '2999-01-01', 'infinity')`);
  page = await openApp(browser, app);
  await page.evaluate(i => openExhTracker(i), show); await page.waitForFunction(() => exhLinks.length === 2);
  const open = async card => {
    asked(); await page.locator(card).getByText('Log Sale').click(); await page.waitForFunction(() => document.getElementById('logExhSaleSheet').classList.contains('open'));
    const seen = [await page.inputValue('#exhSalePriceInput'), await page.locator('#exhSaleWhy').innerText(), asked().length];
    return seen;
  };
  const cardA = `[data-exh-product-id="${a.id}"]`, cardB = `[data-exh-product-id="${b.id}"]`;
  const close = () => page.evaluate(() => closeSheet('logExhSaleSheet'));
  assert.deepEqual(await open(cardA), ['150', '', 1], 'draft, ended and future sales have no effect');
  await page.click('#exhSaleSize_38'); await page.locator('#logExhSaleSheet .btn-primary').click(); await toast('Sale logged');

  // Started on another phone while this one has the App open. The narrower sale wins, as everywhere else.
  await app.sql(`INSERT INTO sales (name, enabled, scope_type, default_discount_percent) VALUES ('Eid <b>', true, 'sitewide', 15)`);
  const [{ id: picks }] = await app.sql(`INSERT INTO sales (name, enabled, scope_type) VALUES ('Picks', true, 'products') RETURNING id`);
  await app.sql(`INSERT INTO sale_products (sale_id, product_id, pricing_mode, sale_price, discount_percent, regular_price_snapshot) VALUES ($1, $2, 'sale_price', 120, 20, 150)`, [picks, a.id]);
  assert.deepEqual(await open(cardB), ['76', 'On sale in Eid <b>: 15% off the regular $90', 1]); await close();
  assert.deepEqual(await open(cardA), ['120', 'On sale in Picks: 20% off the regular $150', 1]);
  await page.click('#exhSaleSize_40'); await page.fill('#exhSalePriceInput', '100');
  await page.locator('#logExhSaleSheet .btn-primary').click(); await toast('Sale logged');
  await page.waitForFunction(() => exhSales.length === 2);
  assert.deepEqual((await app.sql('SELECT sold_price_usd::float AS p FROM exh_sales ORDER BY created_at')).map(r => r.p), [150, 100]);

  // A price she set herself on an exhibition item, and one whose sale could not be read again.
  const own = await open('[data-exh-item-id]'); assert.deepEqual([Number(own[0]), own[1]], [80, '']); await close();
  await app.sql('DELETE FROM sales');
  assert.deepEqual(await open(cardB), ['90', '', 1]); await close();

  // A sale on a collection the piece was put in on another phone.
  const [{ id: eid }] = await app.sql(`INSERT INTO collections (name) VALUES ('Eid edit') RETURNING id`);
  await app.sql(`UPDATE products SET collection_name = 'Eid edit', collection_names = '["Eid edit"]' WHERE id = $1`, [b.id]);
  await app.sql('INSERT INTO product_collections (product_id, collection_id) VALUES ($1, $2)', [b.id, eid]);
  const [{ id: edit }] = await app.sql(`INSERT INTO sales (name, enabled, scope_type, default_discount_percent) VALUES ('Edit sale', true, 'collections', 10) RETURNING id`);
  await app.sql('INSERT INTO sale_collections (sale_id, collection_id) VALUES ($1, $2)', [edit, eid]);
  assert.deepEqual(await open(cardB), ['81', 'On sale in Edit sale: 10% off the regular $90', 1]); await close();
  assert.deepEqual((await open(cardA)).slice(0, 2), ['150', '']); await close();
  // Asking never changes the lists the Sales screen saves from, and without an answer those are used.
  assert.deepEqual(await page.evaluate(() => [sales.map(s => s.name).sort(), saleProducts.length, saleCollections.length, collections.length]), [['Draft', 'Ended', 'Later'], 0, 0, 0]);
  app.intercept = q => q.table === 'sales' ? 'connection lost' : undefined;
  assert.deepEqual((await open(cardB)).slice(0, 2), ['90', '']); await close();
  app.intercept = null; await app.sql('DELETE FROM sales');
  await app.sql(`INSERT INTO sales (name, enabled, scope_type, default_discount_percent) VALUES ('Eid', true, 'sitewide', 15)`);
  await page.evaluate(() => { lang = 'ur'; applyTranslations(); });
  assert.deepEqual((await open(cardB)).slice(0, 2), ['76', 'سیل: Eid۔ اصل قیمت $90 سے 15% کم']);
});

test('the sold price is for each piece, and several pieces show the total too', async () => {
  const { e } = await exhibition();
  page = await openApp(browser, app);
  await page.evaluate(id => openExhTracker(id), e); await page.waitForFunction(() => exhItems.length === 1);
  await page.locator('[data-exh-item-id]').getByText('Log Sale').click();
  const label = page.locator('#t-exhPriceEach'), total = page.locator('#exhSaleTotal'), more = page.locator('#logExhSaleSheet').getByText('+', { exact: true });
  await label.waitFor();
  assert.equal(await label.textContent(), 'Sold price for each piece (USD)');
  assert.equal(await total.isVisible(), false);
  await more.click(); assert.equal(await total.innerText(), '2 × $80 = $160');
  await page.fill('#exhSalePriceInput', '79.5'); await more.click(); assert.equal(await total.innerText(), '3 × $79.5 = $238.5');
  await page.fill('#exhSalePriceInput', ''); assert.equal(await total.isVisible(), false);
  await page.fill('#exhSalePriceInput', '75'); await page.locator('#logExhSaleSheet .btn-primary').click(); await toast('Sale logged');
  assert.deepEqual(await one('SELECT quantity, sold_price_usd::float AS p FROM exh_sales'), { quantity: 3, p: 75 });
  const tab = name => page.evaluate(t => { _exhTrackerTab = t; _renderExhContent(); return document.getElementById('exhTrackerContent').innerText; }, name);
  assert.match(await tab('sales'), /Size M\s+3 × \$75 = \$225/);
  assert.match(await tab('summary'), /\$225\.00/);
  await page.evaluate(() => { closeExhTracker(); lang = 'ur'; applyTranslations(); });
  assert.equal(await label.textContent(), 'ہر پیس کی قیمتِ فروخت (USD)');
});

test('a reserved piece with no stock left stays reserved', async () => {
  const a = await piece('Piece A', { size_inventory: { 38: 1 }, status: 'reserved', reserved_for: 'Ayesha' });
  page = await openApp(browser, app);
  await openDetail(a.id);
  await page.evaluate(() => _markSizeAsSold('38', 1));
  assert.equal((await sizes(a.id))['38'], 0);
  assert.deepEqual(await one('SELECT status, reserved_for FROM products WHERE id = $1', [a.id]), { status: 'reserved', reserved_for: 'Ayesha' });
  assert.equal(await page.evaluate(i => isProductSoldOut(inventory.find(p => p.id === i)), a.id), false);
});

test('marking a piece with no sizes sold says at once that the website shows it as sold out', async () => {
  const a = await piece('Piece A', { size_inventory: null, website_status: 'published', website_availability: 'ready_now' });
  page = await openApp(browser, app);
  await openDetail(a.id);
  const help = () => page.locator('#websiteAvailHelp').textContent();
  assert.doesNotMatch(await help(), /Sold out/);
  await page.evaluate(() => updateProductStatus('sold')); await toast('Status updated');
  assert.match(await help(), /the website says Sold out\. Customers can still ask/);
  await page.evaluate(() => updateProductStatus('available')); await page.waitForFunction(() => currentProduct.status === 'available');
  assert.doesNotMatch(await help(), /Sold out/);
});

// Another phone changes the stock after this one has read it and before it writes.
async function meanwhile(table, act, change) {
  const h = hold(onDb('update', table));
  const done = page.evaluate(act.fn, act.arg);
  await h.seen; await change(); h.release(); await done;
}

test('the last piece sold on another phone at the same moment is refused here', async () => {
  const a = await piece('Piece A', { size_inventory: { 38: 1, 40: 3 } });
  page = await openApp(browser, app);
  await openDetail(a.id);
  const sell = { fn: s => _markSizeAsSold(s, 1), arg: '38' };
  await meanwhile('products', sell, () => app.sql(`UPDATE products SET size_inventory = '{"38":0,"40":3}' WHERE id = $1`, [a.id]));
  await toast('Size 38 is sold out. Nothing was changed.');
  assert.deepEqual([(await sizes(a.id))['38'], (await sizes(a.id))['40']], [0, 3]);
  // A sale of another size at the same moment is counted as well.
  await meanwhile('products', { ...sell, arg: '40' }, () => app.sql(`UPDATE products SET size_inventory = '{"38":0,"40":2}' WHERE id = $1`, [a.id]));
  await toast('Sold. 1 left.');
  assert.equal((await sizes(a.id))['40'], 1);
});

test('a piece reserved on another phone at the same moment stays reserved, and a size added back is not left marked sold', async () => {
  const a = await piece('Piece A'), b = await piece('Piece B', { size_inventory: { 38: 1 } });
  page = await openApp(browser, app);
  await openDetail(a.id);
  await meanwhile('products', { fn: () => _markSizeAsSold('38', 1) }, () => app.sql(`UPDATE products SET status = 'reserved' WHERE id = $1`, [a.id]));
  await toast('Sold. 4 left.');
  assert.deepEqual([(await sizes(a.id))['38'], (await one('SELECT status FROM products WHERE id = $1', [a.id])).status], [1, 'reserved']);
  await page.evaluate(() => closeProductDetail());
  // The first try would have sold it out. By the second another size has arrived, so it is not sold.
  await openDetail(b.id);
  await page.evaluate(() => { _sizeStep('detailSizeGrid', '38', -1); });
  await meanwhile('products', { fn: () => saveProductEdits() }, () => app.sql(`UPDATE products SET size_inventory = '{"38":1,"40":2}' WHERE id = $1`, [b.id]));
  assert.deepEqual(await one('SELECT status, sold_at FROM products WHERE id = $1', [b.id]), { status: 'available', sold_at: null });
});

test('saving sizes, voiding or opening an exhibition never undoes a sale made at the same moment', async () => {
  const a = await piece('Piece A', { size_inventory: { 38: 5, 40: 5 } });
  const { e, item } = await exhibition();
  await app.sql(`INSERT INTO exh_sales (exhibition_id, item_id, size, quantity, sold_price_usd) VALUES ($1, $2, 'M', 1, 80)`, [e, item]);
  page = await openApp(browser, app);
  await openDetail(a.id);
  await page.evaluate(() => { _sizeStep('detailSizeGrid', '38', 1); });
  await meanwhile('products', { fn: () => saveProductEdits() }, () => app.sql(`UPDATE products SET size_inventory = '{"38":5,"40":4}' WHERE id = $1`, [a.id]));
  assert.deepEqual([(await sizes(a.id))['38'], (await sizes(a.id))['40']], [6, 4]);
  await page.evaluate(() => closeProductDetail());

  const soldElsewhere = n => () => app.sql(`UPDATE exh_items SET size_inventory = size_inventory || $2::jsonb WHERE id = $1`, [item, JSON.stringify({ M: n })]);
  await meanwhile('exh_items', { fn: id => openExhTracker(id), arg: e }, soldElsewhere(3)); // the missing sizes are filled in on opening
  await page.waitForLoadState('networkidle');
  assert.equal(await stock(item), 3);
  await page.evaluate(id => openExhTracker(id), e); await page.waitForFunction(() => exhSales.length === 1 && exhItems.length === 1); await page.waitForLoadState('networkidle');
  await meanwhile('exh_items', { fn: () => _confirmVoidExhSale(exhSales[0].id) }, soldElsewhere(2));
  await toast('Sale voided');
  assert.equal(await stock(item), 3);
  await page.evaluate(id => openEditExhItem(id), item);
  await page.evaluate(() => exhAddSizeChange('L', 1));
  await meanwhile('exh_items', { fn: () => saveExhItem() }, soldElsewhere(1));
  await toast('changed on another phone'); assert.equal(await stock(item), 1);
  await page.evaluate(() => saveExhItem()); await toast('Item updated');
  assert.deepEqual([await stock(item), (await one('SELECT size_inventory AS s FROM exh_items')).s.L], [1, 1]);

  await app.sql('INSERT INTO exh_sales (exhibition_id, product_id, size, quantity, sold_price_usd) VALUES ($1, $2, $3, 1, 80)', [e, a.id, '40']);
  await page.evaluate(id => openExhTracker(id), e); await page.waitForFunction(() => exhSales.length === 1 && exhSales[0].product_id);
  await meanwhile('products', { fn: () => _confirmVoidExhSale(exhSales[0].id) }, () => app.sql(`UPDATE products SET size_inventory = '{"38":2,"40":4}' WHERE id = $1`, [a.id]));
  await toast('Sale voided');
  assert.deepEqual([(await sizes(a.id))['38'], (await sizes(a.id))['40']], [2, 5]);
});

test('a price below zero is refused on every form', async () => {
  const a = await piece('Piece A', { price: null }), { e } = await exhibition();
  page = await openApp(browser, app);
  await openDetail(a.id);
  await page.fill('#detailPriceInput', '-20'); await page.click('#saveProductEditsBtn'); await toast('cannot be less than 0');
  assert.equal((await one('SELECT price FROM products')).price, null);
  await page.evaluate(() => closeProductDetail());
  await page.evaluate(() => {
    showScreen('add'); goToStep(3); document.getElementById('toast').textContent = '';
    currentAnalysis = { name: 'New', sku: null, description: 'A suit', colors: 'red', occasion: 'Eid', category: 'Formal' };
    document.getElementById('analysisResult').style.display = 'block';
    document.getElementById('itemNameInput').value = 'New'; document.getElementById('priceInput').value = '-120';
  });
  await page.locator('#saveProductBtn').click(); await toast('cannot be less than 0');
  assert.equal((await one('SELECT count(*)::int AS c FROM products')).c, 1);
  await page.evaluate(async id => { await openExhTracker(id); document.getElementById('toast').textContent = ''; openEditExhItem(exhItems[0].id); }, e);
  await page.fill('#exhItemPriceInput', '-1'); await page.evaluate(() => saveExhItem()); await toast('cannot be less than 0');
  assert.equal(Number((await one('SELECT price_usd AS p FROM exh_items')).p), 80);
});

test('the Website section says Sold out as soon as the last size sells', async () => {
  const live = { website_status: 'published', website_availability: 'ready_now' };
  const a = await piece('Piece A', { size_inventory: { 38: 1 }, ...live }), b = await piece('Piece B', live);
  page = await openApp(browser, app);
  const says = () => page.evaluate(() => [document.getElementById('websiteSummary').textContent, document.getElementById('websiteAvailHelp').textContent].map(t => /sold out/i.test(t)));
  for (const [p, sell] of [[a, () => _markSizeAsSold('38', 1)], [b, () => _confirmMarkAllSold(null)]]) {
    await openDetail(p.id);
    assert.deepEqual(await says(), [false, false]);
    // A note she has typed but not saved is still there afterwards.
    await page.evaluate(() => { document.getElementById('websiteFulfilInput').value = 'Ships Friday'; _onFulfilInput(); });
    await page.evaluate(sell);
    assert.deepEqual(await says(), [true, true], p.name);
    assert.deepEqual(await page.evaluate(() => [document.getElementById('websiteFulfilInput').value, document.getElementById('websiteFulfilSaveBtn').style.display]), ['Ships Friday', 'block']);
    await page.evaluate(() => closeProductDetail());
  }
  await openDetail(a.id);
  assert.equal(await page.inputValue('#websiteFulfilInput'), '');
  // Saving a size keeps the unsaved note as well.
  await page.evaluate(() => { document.getElementById('websiteFulfilInput').value = 'Ships Friday'; _onFulfilInput(); _sizeStep('detailSizeGrid', '38', 1); });
  await page.evaluate(() => saveProductEdits());
  assert.deepEqual(await says(), [false, false]);
  assert.equal(await page.inputValue('#websiteFulfilInput'), 'Ships Friday');
});

test('what the website will show has the price the website charges today', async () => {
  const live = { website_status: 'published', website_availability: 'ready_now' };
  const a = await piece('Piece A', { price: 185, ...live }), out = await piece('Piece B', { price: 185, size_inventory: { 38: 0 }, status: 'sold', ...live });
  const today = `(now() AT TIME ZONE 'America/New_York')::date`;
  const sale = (name, from, to) => app.sql(`INSERT INTO sales (name, enabled, scope_type, default_discount_percent, starts_on, ends_on) VALUES ('${name}', true, 'sitewide', 20, ${from}, ${to}) RETURNING id`).then(r => r[0].id);
  const shown = async p => {
    await openDetail(p.id);
    const text = (await page.locator('#websitePreviewPrice').textContent()).trim(), struck = await page.locator('#websitePreviewPrice s').allTextContents();
    await page.evaluate(() => closeProductDetail()); return [text, struck];
  };
  const fresh = async () => { await page?.context().close(); page = await openApp(browser, app); };
  const regular = ['$185', []], reduced = ['$185 $148 20% off', ['$185']];

  await fresh(); assert.deepEqual(await shown(a), regular, 'no sale');
  await sale('Ended', `'-infinity'`, `${today} - 1`); await sale('Later', `${today} + 1`, `'infinity'`);
  await fresh(); assert.deepEqual(await shown(a), regular, 'ended yesterday, or starts tomorrow');
  const id = await sale('Winter', today, today);
  await fresh(); assert.deepEqual(await shown(a), reduced, 'both dates count');
  assert.deepEqual(await shown(out), reduced, 'the website keeps the sale price on a sold out piece');

  // A new regular price, and a sale changed while the piece is open, show at once.
  await openDetail(a.id);
  await page.fill('#detailPriceInput', '99'); await page.evaluate(() => saveProductEdits());
  assert.equal(await page.locator('#websitePreviewPrice').textContent(), '$99 $79 20% off');
  await page.evaluate(i => { openSalesScreen(i); sales = sales.filter(s => s.id !== i); closeSalesScreen(); }, id);
  assert.equal(await page.locator('#websitePreviewPrice').textContent(), '$99');

  await app.sql('UPDATE products SET price = 185 WHERE id = $1', [a.id]);
  await app.sql(`INSERT INTO sale_products (sale_id, product_id, pricing_mode) VALUES ($1, $2, 'exclude')`, [id, a.id]);
  await fresh(); assert.deepEqual(await shown(a), regular, 'left out of the sale');

  app.intercept = q => q.table === 'sales' ? 'connection lost' : undefined;
  await fresh(); assert.match((await shown(out))[0], /^\$185Sales could not be loaded/);
});

test('Settings has no photo setup or API key, and a model photo is still made the same way', async () => {
  const p = await piece('Piece A', { ideogram_prompt: 'A woman in a suit' });
  const picture = 'data:image/png;base64,' + (await file()).buffer.toString('base64');
  await app.sql(`DELETE FROM model_templates`);
  await app.sql(`INSERT INTO model_templates (def_id, name, image, status) VALUES ('cfs-test', 'Test', $1, 'approved')`, [picture]);
  page = await openApp(browser, app);
  await page.evaluate(() => { localStorage.setItem('meraki_claude_key', 'old'); localStorage.setItem('meraki_ideogram_key', 'old'); localStorage.setItem('imageGenProvider', 'ideogram'); });
  await page.reload(); await page.waitForFunction(() => window._appBootState?.loaded); await page.waitForLoadState('networkidle');
  assert.deepEqual(await page.evaluate(() => [localStorage.getItem('meraki_claude_key'), localStorage.getItem('meraki_ideogram_key'), localStorage.getItem('imageGenProvider'), activeImageGenProvider, productTryOnProvider]), [null, null, 'ideogram', 'ideogram', 'fashn']);

  await page.locator('.settings-btn').click();
  const settings = await page.locator('#settingsModal').innerText();
  assert.doesNotMatch(settings, /API Key|Model Templates|Provider|Save/);
  for (const kept of ['Fill garment details', 'Website Settings', 'Lock this device']) assert.ok(settings.includes(kept), kept);
  await page.evaluate(() => closeModal('settingsModal'));

  // The try-on service itself is answered here, so nothing is generated or paid for.
  const sent = [];
  await page.route('**/api/fashn**', async r => {
    if (r.request().method() === 'POST') { sent.push(Object.keys(r.request().postDataJSON())); return r.fulfill({ json: { id: 'pred_test' } }); }
    return r.fulfill({ json: { status: 'completed', output_url: picture } });
  });
  await openDetail(p.id);
  await page.evaluate(async s => {
    selectFashnGarmentImage = () => ({ slot: 'front', src: s });
    generateDetailModelPhoto();
  }, picture);
  await page.locator('#fashnPickerGrid img').click();
  await page.locator('#fashnPickerConfirmBtn').click();
  await page.waitForFunction(() => document.getElementById('detailModelImg')?.src.startsWith('data:image/'), null, { timeout: 20000 });
  assert.equal(sent.length, 1); assert.ok(sent[0].includes('model_image') && sent[0].includes('garment_image'));
  await app.sql(`DELETE FROM model_templates`);
});

test('a piece can get a model photo on a new phone when none is approved', async () => {
  const p = await piece('Piece A', { ideogram_prompt: 'A woman in a suit' });
  const upload = await file(), picture = 'data:image/png;base64,' + upload.buffer.toString('base64');
  const template = (def, status) => app.sql(`INSERT INTO model_templates (def_id, name, image, status) VALUES ($1, 'Test', $2, $3)`, [def, picture, status]);
  await app.sql(`DELETE FROM model_templates`);
  page = await openApp(browser, app);
  assert.deepEqual(await page.evaluate(() => [localStorage.getItem('fashnModelPhoto'), activeImageGenProvider]), [null, 'fashn']);
  // The photo services are answered here, so nothing is generated or paid for.
  let sent = 0;
  await page.route(/\/api\/(fashn|ideogram)/, async r => {
    if (r.request().method() === 'POST') { sent++; return r.fulfill({ json: { id: 'pred_test' } }); }
    return r.fulfill({ json: { status: 'completed', output_url: picture } });
  });
  await openDetail(p.id);
  await page.evaluate(s => { selectFashnGarmentImage = () => ({ slot: 'front', src: s }); }, picture);
  const generate = () => page.evaluate(() => { generateDetailModelPhoto(); });
  const add = page.locator('#fashnPickerGrid').getByRole('button', { name: 'Add a model photo' }), sheet = page.locator('#modelTemplateSheet.open');
  const open = id => page.locator(`#${id}.open`).count();

  // None at all, then one that is not approved.
  for (const status of [null, 'needs_review']) {
    if (status) await template('cfs-01', status);
    await generate(); await add.waitFor();
    assert.equal(await page.locator('#fashnPickerConfirmBtn').isVisible(), false);
    await add.click(); await sheet.waitFor();
    assert.equal(await open('fashnPickerSheet'), 0);
    assert.equal(await page.locator('#detailModelBtn').isEnabled(), true);
    // FASHN cannot make a model photo, so only what works is offered. The click proves the sheet is above the piece.
    assert.equal(await sheet.getByRole('button', { name: /Generate|Replace/ }).count(), 0);
    if (!status) await sheet.getByRole('button', { name: 'Close' }).click();
  }
  await sheet.getByRole('button', { name: 'Reject' }).first().waitFor();

  await sheet.locator('input[type=file]').first().setInputFiles(upload);
  await page.waitForFunction(() => modelTemplates.some(t => t.status === 'approved'));
  await sheet.getByRole('button', { name: 'Close' }).click();
  assert.equal(sent, 0);
  await generate();
  await page.locator('#fashnPickerGrid img').last().click();
  await page.locator('#fashnPickerConfirmBtn').click();
  await page.waitForFunction(() => document.getElementById('detailModelImg')?.src.startsWith('data:image/'), null, { timeout: 20000 });
  assert.equal(sent, 1, 'got past "FASHN needs a model photo"');

  // Rotation was chosen before, and the last Classic Front Stand photo was rejected on another phone meanwhile.
  await page.evaluate(() => { activeModelTemplateId = 'cfs-auto'; });
  await page.waitForFunction(() => !document.getElementById('detailModelBtn').disabled);
  await generate(); await page.locator('#fashnPickerGrid img').first().waitFor();
  await page.evaluate(() => { _fashnPickerSelected = 'cfs-auto'; });
  await app.sql(`UPDATE model_templates SET status = 'rejected'`);
  await page.locator('#fashnPickerConfirmBtn').click();
  await add.waitFor(); await add.click(); await sheet.waitFor();
  assert.equal(sent, 1);
  await sheet.getByRole('button', { name: 'Close' }).click();

  // A failed load is not the same as having none.
  await page.evaluate(() => { modelTemplates = []; });
  app.intercept = q => q.table === 'model_templates' ? 'connection lost' : undefined;
  await generate();
  await page.waitForFunction(() => /Could not load the model photos/.test(document.querySelector('.toast')?.textContent || ''));
  assert.equal(await open('fashnPickerSheet'), 0);
  assert.equal(await page.locator('#detailModelBtn').isEnabled(), true);
  app.intercept = null;
  await app.sql(`DELETE FROM model_templates`);
});
