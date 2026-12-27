import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { deviceToken, PIN_TRIES } from '../lib/require-admin.js';
import { PIN, startApp } from './support/meraki.mjs';

// Who may ask the App's server for what, with the real handlers and database.
let app;
before(async () => { app = await startApp(); });
after(async () => { await app?.close(); });
beforeEach(async () => { process.env.MERAKI_ADMIN_PIN = PIN; await app.pg.exec('DELETE FROM settings; DELETE FROM customer_leads'); });

const from = (ip, headers = {}) => ({ 'x-forwarded-for': ip, ...headers });
const logIn = (pin, ip = '192.0.2.1') => app.call('admin-auth', { pin }, from(ip));
const list = (pin, ip = '192.0.2.1') => fetch(`${app.origin}/api/leads`, { headers: from(ip, { 'x-meraki-pin': pin }) }).then(r => r.status);
const tally = codes => codes.reduce((n, c) => ({ ...n, [c]: (n[c] || 0) + 1 }), {});
const tries = async () => (await app.rows(`SELECT key FROM settings WHERE key LIKE '${PIN_TRIES}%'`)).length;

test('the PIN gives a device a token, and a new PIN makes it useless', async () => {
  const { status, token } = await logIn(` ${PIN} `);
  assert.equal(status, 200);
  assert.ok(token.startsWith('device.') && token.length > 40 && !token.includes(PIN));
  assert.deepEqual([await list(token), await list(token + 'x'), await list('device.'), await list('')], [200, 401, 401, 401]);
  assert.equal(await tries(), 0, 'a token is never counted as a try');
  process.env.MERAKI_ADMIN_PIN = 'another-test-pin';
  assert.equal(await list(token), 401);
  delete process.env.MERAKI_ADMIN_PIN;
  assert.deepEqual([(await logIn(PIN)).status, await list(token)], [500, 500]);
});

test('wrong PINs run out, wherever they are tried, and a remembered phone keeps working', async () => {
  const token = deviceToken();
  for (let i = 0; i < 5; i++) assert.equal((await logIn(`000${i}`)).status, 401);
  for (let i = 5; i < 10; i++) assert.equal(await list(`000${i}`), 401);
  assert.deepEqual([(await logIn('0010')).status, await list('0011')], [429, 429]);
  assert.deepEqual([(await logIn(PIN)).status, await list(PIN)], [429, 429], 'the right PIN is not given away either');
  assert.equal(await list(token), 200);
  assert.equal((await logIn(PIN, '192.0.2.2')).status, 200, 'another connection can still log in');
  await app.pg.exec("UPDATE settings SET updated_at = now() - interval '61 minutes'");
  assert.equal((await logIn(PIN)).status, 200);
  assert.equal(await tries(), 0);
});

test('guessing all at once gets no more answers than one by one', async () => {
  const codes = await Promise.all(Array.from({ length: 60 }, (_, i) => i === 45 ? logIn(PIN) : logIn(String(1000 + i))));
  const { 401: wrong = 0, 200: right = 0, 429: refused = 0 } = tally(codes.map(c => c.status));
  assert.ok(wrong + right <= 10, `${wrong + right} answers`);
  assert.equal(wrong + right + refused, 60);
});

test('changing connection helps little, and one IPv6 household is one connection', async () => {
  const answers = async (n, ip) => { let wrong = 0; for (let i = 0; i < n; i++) if ((await logIn('0000', ip(i))).status === 401) wrong++; return wrong; };
  assert.equal(await answers(15, i => `2001:db8:1:2:${i.toString(16)}::1`), 10);
  assert.equal(await answers(1, () => '2001:db8:1:3::1'), 1);
  await app.pg.exec('DELETE FROM settings');
  process.env.MERAKI_ADMIN_PIN = '4821';
  assert.equal(await answers(60, i => `198.51.100.${i}`), 50);
  assert.equal((await logIn('4821', '203.0.113.9')).status, 429);
  // A long PIN cannot be guessed that way, so a stranger cannot use up everyone's tries either.
  process.env.MERAKI_ADMIN_PIN = '482113579024';
  assert.equal((await logIn('482113579024', '203.0.113.9')).status, 200);
});

test('a PIN that cannot be counted is not accepted', async () => {
  const repair = app.breakWrites('settings', 'POST', 'resting');
  try { assert.deepEqual([(await logIn(PIN)).status, await list(PIN), await list(deviceToken())], [503, 503, 200]); } finally { repair(); }
});

test('the App never sees the record of tries, and cannot be asked from another website', async () => {
  await app.db('upsert', 'settings', { data: { key: 'archived_collections', value: '[]' } });
  await logIn('0000');
  assert.deepEqual((await app.db('select', 'settings')).data.map(r => r.key), ['archived_collections']);
  for (const name of ['admin-auth', 'claude', 'db', 'inquiries', 'leads', 'migrate', 'storage', 'exhibition-sell-product', 'exhibition-log-sale']) {
    const { default: handler } = await import(`../api/${name}.js`);
    const seen = [], res = { setHeader: k => seen.push(k.toLowerCase()), status() { return this; }, json() {}, end() {} };
    await handler({ method: 'OPTIONS', headers: {}, query: {} }, res);
    assert.ok(!seen.some(k => k.startsWith('access-control')), name);
  }
});

test('the general data route reaches its own tables and nothing else', async () => {
  await app.pg.exec("INSERT INTO inquiries (customer_name) VALUES ('Private')");
  await app.add('customer_leads', { name: 'Sana' });
  app.dbRequests.length = 0;
  for (const table of ['inquiries', 'inquiry_items', 'customer_leads', 'migrations', 'rpc/run_sql', '../v1/inquiries', '../../auth/v1/admin/users', 'photoshoot%5Fjobs', 'products?x=1', '', null, ['inquiries'], undefined]) {
    for (const action of ['select', 'insert', 'update', 'upsert', 'delete']) {
      if (table === 'customer_leads' && action === 'delete') continue;
      const r = await app.db(action, table, { id: '00000000-0000-4000-8000-000000000000', data: { query: 'DELETE FROM customer_leads' } });
      assert.deepEqual([r.status, r.data], [400, undefined], `${action} ${table}`);
    }
    const { results } = await app.db('select', undefined, { reads: [{ table: table || 'none' }] }).then(r => r.results ? r : { results: [r] });
    assert.ok(results[0].error && !results[0].data, `reads ${table}`);
  }
  assert.deepEqual(app.dbRequests, []);
  const [lead] = await app.rows('SELECT id FROM customer_leads');
  assert.equal((await app.db('delete', 'customer_leads', { id: lead.id })).status, 200);
  for (const table of ['customers', 'settings', 'benchmark_garments', 'benchmark_results']) assert.equal((await app.db('select', table)).status, 200, table);
});

test('an AI request can only be one the App makes', async () => {
  const real = globalThis.fetch, sent = [];
  process.env.ANTHROPIC_API_KEY = 'test-only';
  globalThis.fetch = (url, o) => String(url).includes('api.anthropic.com') ? (sent.push(JSON.parse(o.body)), Promise.resolve(Response.json({ content: [{ text: 'ok' }] }))) : real(url, o);
  try {
    const ask = { model: 'claude-sonnet-4-6', max_tokens: 2400, system: 'x', messages: [{ role: 'user', content: 'hi' }] };
    assert.equal((await app.call('claude', { ...ask, tools: [{}], stream: true })).status, 200);
    for (const bad of [{ model: 'dearer' }, { max_tokens: 60000 }, { max_tokens: '9' }, { messages: 'x' }]) assert.equal((await app.call('claude', { ...ask, ...bad })).status, 400);
    assert.equal((await app.call('claude', ask, {})).status, 401);
    assert.deepEqual(sent, [ask]);
  } finally { globalThis.fetch = real; delete process.env.ANTHROPIC_API_KEY; }
});

const signUp = (body, ip = '192.0.2.50') => app.call('leads', body, from(ip));
const leads = () => app.rows('SELECT * FROM customer_leads ORDER BY created_at');

test('a signup can hold only short answers to the form', async () => {
  for (const name of [undefined, ' ', { trim: 1 }, 7, ['x']]) assert.equal((await signUp({ name, phone: '7325550134' })).status, 400);
  const { status, data } = await signUp({ name: 'A'.repeat(50000), phone: '7325550134', email: { toString: 1 }, preferred_sizes: [{ toString: 1 }, '40', 'x'.repeat(5000)], interests: Array(500).fill('Eid'),
    notes: 'x', source: 'manual', exhibition_id: 'x', status: 'x' });
  assert.equal(status, 200);
  assert.equal('notes' in data && data.notes, null);
  const [lead] = await leads();
  assert.deepEqual([lead.name.length, lead.email, lead.preferred_sizes.map(s => s.length), lead.interests.length, lead.notes, lead.source, lead.exhibition_id], [120, null, [2, 60], 30, null, 'qr', null]);
});

test('someone else typing a customer\'s number cannot erase who she is', async () => {
  await app.add('customer_leads', { name: 'Sana', phone: '(732) 555-0134', email: 's@example.com', notes: 'Likes green', source_event: "APPNA'26" });
  await signUp({ name: 'Not Sana', phone: '7325550134', email: 'other@example.com', notes: 'gone' });
  const [lead] = await leads();
  assert.deepEqual([lead.name, lead.email, lead.notes], ['Not Sana', 'other@example.com', 'Likes green · Signed up again. Before: Sana, s@example.com']);
  for (let i = 0; i < 30; i++) await signUp({ name: `${i}`.padEnd(120, 'x'), phone: '7325550134' });
  const [after] = await leads();
  assert.ok(after.notes.length <= 2000 && after.notes.startsWith(lead.notes));
  assert.ok(after.notes.includes('Not Sana'));
});

test('a wrong credential is refused, not taken for a visitor, and a flood of signups stops', async () => {
  assert.equal((await app.call('leads', { name: 'Sana', phone: '1' }, { 'x-meraki-pin': 'device.old' })).status, 401);
  const codes = [];
  for (let i = 0; i < 45; i++) codes.push((await signUp({ name: 'x', phone: `732555${1000 + i}` }, '192.0.2.77')).status);
  assert.deepEqual(tally(codes), { 200: 40, 429: 5 });
  assert.equal((await signUp({ name: 'x', phone: '7325550000' }, '192.0.2.78')).status, 200);
  assert.equal((await app.call('leads', { name: 'x', phone: '7325550001' }, from('192.0.2.77', { 'x-meraki-pin': deviceToken() }))).status, 200);
});

test('a key that is not the server\'s reads and changes nothing', async () => {
  const names = (await app.rows("SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' AND tablename NOT LIKE 'inquir%'")).map(r => r.t);
  assert.ok(names.length > 20);
  const as = (role, sql) => app.pg.transaction(async tx => { await tx.exec(`SET LOCAL ROLE ${role}`); await tx.query(sql); }).then(() => 'ran', e => e.message);
  await app.pg.exec('CREATE TABLE made_later (id int)');
  for (const t of [...names, 'made_later']) for (const role of ['anon', 'authenticated'])
    for (const sql of [`SELECT * FROM ${t}`, `DELETE FROM ${t}`, `TRUNCATE ${t}`]) assert.match(await as(role, sql), /permission denied/, `${role}: ${sql}`);
  const open = await app.rows("SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND NOT relrowsecurity AND relname <> ALL(ARRAY['made_later','inquiries','inquiry_items'])");
  assert.deepEqual(open, [], 'add ENABLE ROW LEVEL SECURITY to the migration that makes the table');
  assert.equal(await as('service_role', 'SELECT * FROM products'), 'ran');
  await app.pg.exec('DROP TABLE made_later');
});
