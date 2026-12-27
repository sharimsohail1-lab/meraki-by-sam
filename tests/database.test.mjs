import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { deviceToken } from '../lib/require-admin.js';
import { changeStock } from '../lib/stock.js';
import { LEGACY_MIGRATIONS, migrationFiles, startApp } from './support/meraki.mjs';

// The real api/ handlers against the real schema, in an in-memory Postgres.
let app, count = 0;
before(async () => { app = await startApp(); });
after(async () => { await app?.close(); });
const product = (fields = {}) => app.add('products', { sku: `MRK-FS-26-${String(++count).padStart(3, '0')}`, name: `Piece ${count}`, price: 200, status: 'available', ...fields });
const products = () => app.rows('SELECT * FROM products ORDER BY sku');

test('every migration runs through the real runner, and running it again does no harm', async () => {
  const files = (await migrationFiles()).filter(f => !LEGACY_MIGRATIONS.includes(f));
  const applied = ({ log }) => { assert.deepEqual(log.filter(l => l.status.startsWith('error')), []); return log.filter(l => l.status === 'applied').map(l => l.file); };
  assert.deepEqual(applied(app.migrated), files);
  const schema = () => app.rows("SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1, 2");
  const first = await schema();
  await app.pg.query('DELETE FROM migrations WHERE name <> ALL($1)', [LEGACY_MIGRATIONS]);
  assert.deepEqual(applied(await app.call('migrate', {})), files);
  assert.deepEqual(await schema(), first);
});

test('only the server can run SQL through run_sql, and later migrations still run', async () => {
  const as = role => app.pg.transaction(async tx => { await tx.exec(`SET LOCAL ROLE ${role}`); await tx.query("SELECT run_sql('SELECT 1')"); }).then(() => 'ran', e => e.message);
  const all = async () => ({ anon: await as('anon'), authenticated: await as('authenticated'), service_role: await as('service_role') });
  const refused = 'permission denied for function run_sql', limited = { anon: refused, authenticated: refused, service_role: 'ran' };
  assert.deepEqual(await all(), limited);
  // As it was before, then the file on its own.
  await app.pg.exec("GRANT EXECUTE ON FUNCTION run_sql(text) TO PUBLIC, anon, authenticated; REVOKE EXECUTE ON FUNCTION run_sql(text) FROM service_role");
  assert.deepEqual(await all(), { anon: 'ran', authenticated: 'ran', service_role: 'ran' });
  await app.pg.query("DELETE FROM migrations WHERE name IN ('036_photoshoot_jobs.sql', '037_run_sql_access.sql')");
  const run = async file => (await app.call('migrate', { file })).log.map(l => `${l.file} ${l.status}`);
  assert.deepEqual(await run('037_run_sql_access.sql'), ['037_run_sql_access.sql applied', 'schema reload sent']);
  assert.deepEqual(await all(), limited);
  await app.pg.query('DROP TABLE photoshoot_jobs');
  assert.deepEqual(await run('036_photoshoot_jobs.sql'), ['036_photoshoot_jobs.sql applied', 'schema reload sent']);
  assert.deepEqual(await app.rows('SELECT count(*)::int AS n FROM photoshoot_jobs'), [{ n: 0 }]);
});

test('migrations need a credential, and without one nothing is run or read', async () => {
  const send = async (headers, method = 'POST', body = {}) => (await fetch(`${app.origin}/api/migrate`, { method, headers: { 'Content-Type': 'application/json', ...headers }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) })).status;
  const pin = { 'x-meraki-pin': deviceToken() }, secret = { 'x-migration-secret': 'test-only-secret' };
  await app.pg.query("DELETE FROM migrations WHERE name = '034_sales.sql'");   // something is waiting to run
  app.dbRequests.length = 0;
  assert.deepEqual([await send({}), await send({}, 'POST', { dryRun: true }), await send({}, 'GET'), await send(pin, 'GET'), await send({ 'x-meraki-pin': 'device.wrong' }),
    await send(secret), await send({ 'x-migration-secret': 'undefined' }), await send({ 'x-migration-secret': '' })], [401, 401, 405, 405, 401, 401, 401, 401]);
  const { MERAKI_ADMIN_PIN, MERAKI_AGENT_KEY } = process.env;
  try {
    delete process.env.MERAKI_ADMIN_PIN; delete process.env.MERAKI_AGENT_KEY;
    assert.equal(await send(pin), 500);
    process.env.MIGRATION_SECRET = 'test-only-secret'; process.env.MERAKI_AGENT_KEY = 'test-only-key';
    assert.equal(await send({ 'x-migration-secret': 'wrong' }), 401);
    assert.deepEqual(app.dbRequests, []);
    assert.deepEqual([await send(secret, 'POST', { dryRun: true }), await send({ 'x-meraki-agent-key': 'test-only-key' }, 'POST', { dryRun: true })], [200, 200]);
  } finally {
    delete process.env.MIGRATION_SECRET; delete process.env.MERAKI_AGENT_KEY; process.env.MERAKI_ADMIN_PIN = MERAKI_ADMIN_PIN;
    if (MERAKI_AGENT_KEY) process.env.MERAKI_AGENT_KEY = MERAKI_AGENT_KEY;
  }
  assert.deepEqual((await app.call('migrate', { dryRun: true })).pending, ['034_sales.sql']);
  assert.deepEqual((await app.call('migrate', {})).log.filter(l => l.status === 'applied').map(l => l.file), ['034_sales.sql']);
});

test('the App can read every column it has, and only those', async () => {
  // Not read by column name today. Do not add to this list: register the column in api/db.js.
  const unregistered = { inquiries: '*', inquiry_items: '*', benchmark_garments: '*', benchmark_results: '*', customer_leads: '*', customers: '*', settings: '*', migrations: '*', photoshoot_jobs: '*', exh_sales: ['product_id'] };
  for (const { t, names } of await app.rows("SELECT table_name AS t, array_agg(column_name::text) AS names FROM information_schema.columns WHERE table_schema = 'public' GROUP BY 1")) {
    if (unregistered[t] === '*') continue;
    const columns = names.filter(n => !unregistered[t]?.includes(n));
    const { error } = await app.db('select', t, { columns: columns.join(',') });
    assert.equal(error, undefined, `${t}: add new columns to ALLOWED_COLUMNS_BY_TABLE in api/db.js`);
  }
  // A column that exists but was never registered is refused, and so is anything that is not a column.
  await product();
  await app.pg.exec("ALTER TABLE products ADD COLUMN unlisted TEXT DEFAULT 'private'");
  for (const columns of ['id,unlisted', 'id,(select 1)', 'sales(*)']) {
    const r = await app.db('select', 'products', { columns });
    assert.deepEqual([r.status, r.data], [400, undefined], columns);
  }
  await app.pg.exec('ALTER TABLE products DROP COLUMN unlisted');
});

test('null never erases a description, and a blank or sentinel does clear a field', async () => {
  const p = await product({ description_en: 'Keep', colors: 'Rose' });
  const r = await app.db('update', 'products', { id: p.id, data: { description_en: null, colors: '', price: 250 } });
  assert.equal(r.status, 200);
  assert.deepEqual((await products()).find(x => x.id === p.id), { ...p, colors: '', price: 250 });
  // A null must fall back to the column's default instead of failing the insert.
  const { data: [sale] } = await app.db('insert', 'sales', { data: { name: 'Autumn', ends_on: '2026-09-30', starts_on: null } });
  assert.deepEqual([sale.starts_on, sale.ends_on], ['-infinity', '2026-09-30']);
  assert.equal((await app.db('update', 'sales', { id: sale.id, data: { ends_on: 'infinity' } })).data[0].ends_on, 'infinity');
});

test('a change or a delete reaches one row, whatever filter is sent', async () => {
  const p = await product({ status: 'reserved' }), before = await products();
  const wide = { filter: JSON.stringify({ status: 'available' }) };
  await app.db('update', 'products', { id: p.id, data: { price: 1 }, ...wide });
  assert.deepEqual(await products(), before.map(x => x.id === p.id ? { ...x, price: 1 } : x));
  await app.db('delete', 'products', { id: p.id, ...wide });
  const left = before.filter(x => x.id !== p.id);
  assert.deepEqual(await products(), left);
  assert.ok(left.length);
  // Without an id nothing may change at all.
  for (const action of ['update', 'delete']) {
    assert.equal((await app.db(action, 'products', { data: { price: 1 }, ...wide })).status, 400);
    assert.deepEqual(await products(), left, `${action} without an id`);
  }
});

test('several reads travel in one request, and each has its own answer', async () => {
  const p = await product(), before = await products();
  const { status, results } = await app.db('select', undefined, { reads: [
    { table: 'products', columns: 'id,price', filter: JSON.stringify({ id: p.id }) }, { table: 'products', columns: 'id,(select 1)' }, { table: 'no_such_table' }, { table: 'products' }] });
  assert.equal(status, 200);
  assert.deepEqual(results[0], { data: [{ id: p.id, price: p.price }] });
  assert.ok(results[1].error && !results[1].data && results[2].error && !results[2].data, 'one bad read fails alone');
  assert.deepEqual(results[3].data.map(r => r.id).sort(), before.map(r => r.id).sort());
  for (const reads of [[{ table: 'products' }, { table: 'photoshoot_jobs' }], [null], Array(21).fill({ table: 'products' })]) {
    const r = await app.db('select', undefined, { reads });
    assert.deepEqual([r.status, r.results], [400, undefined]);
  }
  const locked = await app.call('db', { action: 'select', reads: [{ table: 'products' }] }, {});
  assert.deepEqual([locked.status, locked.results], [401, undefined]);
  assert.deepEqual(await products(), before);
});

test('a list of rows is added, changed or deleted together, or not at all', async () => {
  const [a, b, c] = [await product(), await product(), await product()], { data: [sale] } = await app.db('insert', 'sales', { data: { name: 'Winter' } });
  const row = (p, percent) => ({ sale_id: sale.id, product_id: p.id, pricing_mode: 'percent', discount_percent: percent, sale_price: 1, regular_price_snapshot: 2 });
  const now = async () => (await app.rows('SELECT product_id, discount_percent FROM sale_products WHERE sale_id = $1', [sale.id])).map(r => [r.product_id, r.discount_percent]).sort();
  const { data: added } = await app.db('insert', 'sale_products', { data: [row(a, 10), row(b, 10), row(c, 10)] });
  assert.equal(added.length, 3);
  assert.equal((await app.db('insert', 'sale_products', { data: [row(a, 99)] })).code, '23505');
  const of = p => added.find(r => r.product_id === p.id).id;
  await app.db('upsert', 'sale_products', { data: [{ id: of(a), ...row(a, 20) }, { id: of(b), ...row(b, 30) }] });
  const changed = [[a.id, 20], [b.id, 30], [c.id, 10]].sort();
  assert.deepEqual(await now(), changed);
  await app.db('upsert', 'sale_products', { data: [{ id: of(a), ...row(a, 50) }, { id: of(b), ...row(b, 'x') }] });
  await app.db('delete', 'sale_products', { id: [] });
  assert.deepEqual(await now(), changed);
  await app.db('delete', 'sale_products', { id: [of(a), of(c)] });
  assert.deepEqual(await now(), [[b.id, 30]]);
});

test('a duplicate is refused with the code the App looks for', async () => {
  const p = await product(), before = await products();
  const r = await app.db('insert', 'products', { data: { sku: p.sku, name: 'Copy' } });
  assert.deepEqual([r.status, r.code], [400, '23505']);
  assert.deepEqual(await products(), before);
});

test('selling at an exhibition never oversells or loses stock', async () => {
  const p = await product({ size_inventory: { 8: 2, 10: 1 } }), show = await app.add('exhibitions', { name: 'NJ' });
  const sell = (size, quantity) => app.call('exhibition-sell-product', { exhibitionId: show.id, productId: p.id, size, quantity, soldPriceUsd: 150 });
  const now = async () => {
    const x = (await products()).find(r => r.id === p.id), inv = x.size_inventory;
    return [typeof inv === 'string' ? JSON.parse(inv) : inv, x.status, (await app.rows('SELECT * FROM exh_sales')).length];
  };
  assert.equal((await sell('8', 3)).status, 409);
  assert.deepEqual(await now(), [{ 8: 2, 10: 1 }, 'available', 0]);
  const repair = app.breakWrites('exh_sales', 'POST', 'The database is resting');
  assert.equal((await sell('8', 1)).status, 500);
  assert.deepEqual(await now(), [{ 8: 2, 10: 1 }, 'available', 0], 'no sale was recorded, so the stock is put back');
  repair();
  assert.equal((await sell('8', 2)).status, 200);
  assert.deepEqual(await now(), [{ 8: 0, 10: 1 }, 'available', 1]);
  assert.equal((await sell('10', 1)).status, 200);
  assert.deepEqual(await now(), [{ 8: 0, 10: 0 }, 'sold', 2]);
  const held = await product({ size_inventory: { 8: 1 }, status: 'reserved' });
  assert.equal((await app.call('exhibition-sell-product', { exhibitionId: show.id, productId: held.id, size: '8', quantity: 1, soldPriceUsd: 150 })).status, 200);
  assert.equal((await products()).find(r => r.id === held.id).status, 'reserved', 'reserved stays reserved with no stock left');
});

test('the last piece sold from many phones at once is sold once', async () => {
  const show = await app.add('exhibitions', { name: 'NJ' }), sales = async () => (await app.rows('SELECT * FROM exh_sales')).length;
  const parsed = v => typeof v === 'string' ? JSON.parse(v) : v;
  const last = await product({ size_inventory: { 8: 1 } }), item = await app.add('exh_items', { exhibition_id: show.id, name: 'Lawn', size_inventory: { M: 1 } });
  const kinds = [
    ['exhibition-sell-product', { productId: last.id, size: '8' }, async () => parsed((await products()).find(r => r.id === last.id).size_inventory)['8']],
    ['exhibition-log-sale', { itemId: item.id, size: 'M' }, async () => (await app.rows('SELECT size_inventory AS s FROM exh_items'))[0].s.M],
  ];
  for (const [name, what, left] of kinds) {
    const before = await sales();
    const sell = quantity => app.call(name, { exhibitionId: show.id, quantity, soldPriceUsd: 150, ...what });
    const answers = await Promise.all([sell(1), sell(1), sell(1)]);
    assert.deepEqual(answers.map(a => a.status).sort(), [200, 409, 409], name);
    assert.match(answers.find(a => a.status === 409).error, /is sold out\. Nothing was recorded/);
    assert.deepEqual([await left(), await sales()], [0, before + 1], name);
  }
  // When a sale cannot be recorded, its pieces are added to what is left now, not set back to the old count.
  await app.pg.exec('ALTER TABLE exh_sales ADD CONSTRAINT no_nines CHECK (sold_price_usd <> 999)');
  for (const [name, what, left] of kinds) {
    await app.db('update', name === 'exhibition-log-sale' ? 'exh_items' : 'products', { id: what.itemId || what.productId, data: { size_inventory: { M: 4, 8: 4 }, status: 'available' } });
    const sell = soldPriceUsd => app.call(name, { exhibitionId: show.id, quantity: 1, soldPriceUsd, ...what });
    const answers = await Promise.all([sell(999), sell(90), sell(999), sell(90)]);
    assert.deepEqual([answers.map(a => a.status), await left()], [[500, 200, 500, 200], 2], name);
  }
  await app.pg.exec('ALTER TABLE exh_sales DROP CONSTRAINT no_nines');
  // With enough for everyone, nobody is refused and nothing is miscounted.
  await app.db('update', 'exh_items', { id: item.id, data: { size_inventory: { M: 5 } } });
  const all = await Promise.all([1, 1, 2].map(quantity => app.call('exhibition-log-sale', { exhibitionId: show.id, itemId: item.id, size: 'M', quantity, soldPriceUsd: 90 })));
  assert.deepEqual([all.map(a => a.status), await kinds[1][2]()], [[200, 200, 200], 1]);
});

test('a stock change is refused when the stock is no longer what was read', async () => {
  for (const stock of ['{"8":1}', { 8: 1 }, null]) {
    const p = await product({ size_inventory: stock });
    const seen = (await app.db('select', 'products', { columns: 'id,size_inventory', filter: JSON.stringify({ id: p.id }) })).data[0].size_inventory ?? null;
    const save = n => app.db('update', 'products', { id: p.id, data: { size_inventory: JSON.stringify({ 8: n }) }, expect: { size_inventory: seen } });
    assert.equal((await save(5)).status, 200);
    const late = await save(6);
    assert.deepEqual([late.status, late.code], [409, 'STOCK_CHANGED']);
    assert.equal((await products()).find(r => r.id === p.id).size_inventory, '{"8":5}');
    for (const expect of [{}, null, { price: 1 }, { size_inventory: '{"8":5}', price: 1 }]) assert.equal((await app.db('update', 'products', { id: p.id, data: { price: 1 }, expect })).status, 400);
  }
});

test('a piece reserved while it is being sold stays reserved', async () => {
  const p = await product({ size_inventory: { 8: 3 }, status: 'available' }), seen = [];
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  const sold = await changeStock(supabase, 'products', { where: { id: p.id }, columns: 'id, status, size_inventory' }, row => {
    // Reserved on another phone after the first read and before the write.
    if (seen.push(row.status) === 1) app.pg.query(`UPDATE products SET status = 'reserved' WHERE id = $1`, [p.id]);
    return { update: { size_inventory: { 8: 2 }, status: row.status } };
  });
  assert.deepEqual([seen, sold.row.status, sold.row.size_inventory], [['available', 'reserved'], 'reserved', { 8: 2 }]);
});

test('a sale can be marked void once', async () => {
  const show = await app.add('exhibitions', { name: 'NJ' }), sale = await app.add('exh_sales', { exhibition_id: show.id, size: 'M', quantity: 1, sold_price_usd: 80 });
  const mark = () => app.db('update', 'exh_sales', { id: sale.id, data: { voided: true }, expect: { voided: false } });
  assert.deepEqual((await Promise.all([mark(), mark(), mark()])).map(r => r.status).sort(), [200, 409, 409]);
});

test('a price, a cost or a stock count below zero is refused', async () => {
  const p = await product(), show = await app.add('exhibitions', { name: 'NJ' }), sale = await app.add('sales', { name: 'S' });
  const item = await app.add('exh_items', { exhibition_id: show.id, name: 'Lawn', size_inventory: { M: 2 } });
  const all = async () => [await products(), await app.rows('SELECT * FROM exh_items'), await app.rows('SELECT * FROM exh_sales'), await app.rows('SELECT * FROM sale_products')];
  const before = await all();
  const refused = async (...args) => { const r = await app.db(...args); assert.equal(r.status, 400, JSON.stringify(args)); assert.match(r.error, /cannot be less than 0/); };
  for (const bad of [{ price: -1 }, { price: '-5' }, { cost: -0.5 }, { size_inventory: '{"38":-1}' }, { size_inventory: { 38: -1 } }]) {
    await refused('update', 'products', { id: p.id, data: bad });
    await refused('insert', 'products', { data: [{ sku: 'OK-1', name: 'Fine' }, { sku: 'NEG-1', name: 'x', ...bad }] });
  }
  for (const bad of [{ price_usd: -1 }, { cost_pkr: -1 }]) await refused('update', 'exh_items', { id: item.id, data: bad });
  await refused('upsert', 'sale_products', { data: [{ sale_id: sale.id, product_id: p.id, pricing_mode: 'sale_price', sale_price: -1 }] });
  for (const soldPriceUsd of [-1, '150', 'free', null]) {
    for (const [name, what] of [['exhibition-sell-product', { productId: p.id, size: Object.keys(p.size_inventory || { 38: 1 })[0] }], ['exhibition-log-sale', { itemId: item.id, size: 'M' }]]) {
      assert.equal((await app.call(name, { exhibitionId: show.id, quantity: 1, soldPriceUsd, ...what })).status, 400, `${name} ${soldPriceUsd}`);
    }
  }
  assert.deepEqual(await all(), before);
  assert.equal((await app.db('update', 'products', { id: p.id, data: { price: 0 } })).status, 200);
});
