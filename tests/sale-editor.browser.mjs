import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

// The real editor against an in-memory /api/db. Whatever was typed is kept; only the other figure is worked out.
const origin = 'http://meraki.test', index = fileURLToPath(new URL('../index.html', import.meta.url));
const tables = { sales: [], sale_collections: [], sale_products: [] };
const pieces = ['typed percent', 'typed price', 'sale default'].map(name => ({ id: randomUUID(), name, price: 50, is_archived: false }));
let writes = 0;

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] });
try {
  const page = await browser.newPage();
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/') return route.fulfill({ path: index, contentType: 'text/html' });
    if (url.pathname !== '/api/db') return route.fulfill({ json: { data: [] } });
    const { action, table, id, data, reads } = route.request().postDataJSON(), rows = tables[table];
    if (reads) return route.fulfill({ json: { results: reads.map(r => ({ data: tables[r.table] || [] })) } });
    if (!rows) return route.fulfill({ json: { data: [] } });
    if (action === 'select') return route.fulfill({ json: { data: rows } });
    writes++;
    if (action === 'insert') { const added = [data].flat().map(d => ({ id: randomUUID(), ...d })); rows.push(...added); return route.fulfill({ json: { data: added } }); }
    if (action === 'upsert') { for (const d of data) Object.assign(rows.find(r => r.id === d.id), d); return route.fulfill({ json: { data } }); }
    if (action === 'delete') { tables[table] = rows.filter(r => ![id].flat().includes(r.id)); return route.fulfill({ json: { data: [] } }); }
    const row = rows.find(r => r.id === id); Object.assign(row, data);
    return route.fulfill({ json: { data: [row] } });
  });

  const load = async () => {
    await page.goto(origin);
    await page.evaluate(async list => { window._getStoredPin = () => 'test-only-pin'; inventory = list; await loadSales(); }, pieces);
  };
  const shown = () => page.evaluate(list => list.map(p => { const r = _saleDraftRow(p); return [r.mode, r.percent, r.salePrice]; }), pieces);
  // What is on screen in a piece's row, not only what the draft holds.
  const inputs = id => page.evaluate(i => ['saleSetPercent', 'saleSetSalePrice'].map(f =>
    Number(document.querySelector(`#saleEditorScreen input[onchange^="${f}('${i}'"]`).value)), id);
  const type = async (fn, id, value) => {
    const box = page.locator(`#saleEditorScreen input[onchange^="${fn}('${id}'"]`);
    await box.evaluate((el, v) => { el.value = v; el.dispatchEvent(new Event('change')); }, String(value));
  };
  const save = () => page.evaluate(() => saveSale());
  const stored = () => pieces.map(p => { const r = tables.sale_products.find(x => x.product_id === p.id); return [r.pricing_mode, r.discount_percent, r.sale_price]; });
  const expected = [['percent', 57, 21], ['sale_price', 58, 21], ['default', 57, 21]];
  const [percent, price] = pieces;

  await load();
  await page.evaluate(ids => {
    openSaleEditor(null);
    saleDraftSet('name', 'Test sale'); saleDraftSet('default_discount_percent', 57);
    ids.forEach(saleTogglePickProduct);
  }, pieces.map(p => p.id));
  await type('saleSetPercent', percent.id, 57);
  await type('saleSetSalePrice', price.id, 21);
  assert.deepEqual(await shown(), expected);
  assert.deepEqual([await inputs(percent.id), await inputs(price.id)], [[57, 21], [58, 21]]);
  await save();
  assert.deepEqual(stored(), expected);

  await load();
  await page.evaluate(() => openSaleEditor(sales[0].id));
  assert.deepEqual(await shown(), expected);
  assert.deepEqual([await inputs(percent.id), await inputs(price.id)], [[57, 21], [58, 21]]);
  const live = await page.evaluate(list => list.map(p => { const r = productPricing(p); return [r.discountPercent, r.salePrice]; }), pieces);
  assert.deepEqual(live, [[57, 21], [58, 21], [57, 21]]);
  const before = structuredClone(tables.sale_products);
  await save();
  assert.deepEqual(tables.sale_products, before, 'opening and saving changes no row');

  // To "sale price" and back: the typed 57 returns.
  await page.evaluate(id => { openSaleEditor(sales[0].id); saleSetMode(id, 'sale_price'); }, percent.id);
  assert.deepEqual(await inputs(percent.id), [58, 21]);
  await page.evaluate(id => saleSetMode(id, 'percent'), percent.id);
  assert.deepEqual(await inputs(percent.id), [57, 21]);
  await save();
  assert.deepEqual(tables.sale_products, before);
  assert.deepEqual(errors, []);
  assert.ok(writes > 0);
  console.log('Sale editor passed: typed percent, typed price, sale default, reopen, mode switch');
} finally { await browser.close(); }
