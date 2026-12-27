import http from 'node:http';
import { readdir, readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { ROLES } from './meraki.mjs';

// The whole app on localhost: index.html and the real api/*.js handlers, talking to every real
// migration in an embedded Postgres through a small stand-in for Supabase's REST and Storage APIs.
// Rows go through json_populate_recordset as in PostgREST, so types and defaults behave the same.
console.log = () => {}; // the handlers log every request
const PIN = 'test-only-pin', root = new URL('../../', import.meta.url);
const BUCKET = 'product-images', PUBLIC = `/storage/v1/object/public/${BUCKET}/`, SIGN = `/storage/v1/object/upload/sign/${BUCKET}/`;
const ident = v => { if (!/^[a-z_][a-z0-9_]*$/.test(v)) throw new Error('bad identifier ' + v); return `"${v}"`; };

export async function startApp() {
  const pg = new PGlite();
  await pg.exec(ROLES);
  for (const file of (await readdir(new URL('migrations/', root))).filter(f => f.endsWith('.sql')).sort()) {
    let sql = await readFile(new URL('migrations/' + file, root), 'utf8');
    // PGlite has no uuid-ossp. gen_random_uuid() is built in and gives the same kind of id.
    sql = sql.replace(/CREATE EXTENSION[^;]*;/i, '').replaceAll('uuid_generate_v4()', 'gen_random_uuid()');
    try { await pg.exec(sql); } catch (e) { throw new Error(`${file}: ${e.message}`); }
  }
  // Owned by the Website (WEBSITE_CONTRACT.md section 6); only the columns the App reads.
  await pg.exec(`CREATE TABLE IF NOT EXISTS inquiries (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz DEFAULT now(),
      updated_at timestamptz DEFAULT now(), source text, customer_name text, phone text, email text, state text, preferred_size text, note text, status text DEFAULT 'new');
    CREATE TABLE IF NOT EXISTS inquiry_items (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), inquiry_id uuid REFERENCES inquiries(id), product_id uuid, product_slug text,
      product_sku text, product_name text, requested_size text, price_snapshot integer, regular_price_snapshot integer, discount_percent_snapshot integer,
      sale_id_snapshot uuid, sale_name_snapshot text, sort_order integer, created_at timestamptz DEFAULT now());`);

  const files = new Map(), calls = [];
  // intercept: ({ api, method, table, body }) => message to fail that request with, { lost: message } to do the work
  // but lose the reply, a promise to hold it, or nothing.
  const app = { pg, files, calls, pin: PIN, intercept: null };

  async function rest(req, res, url, raw) {
    const table = url.pathname.slice('/rest/v1/'.length), body = raw.length ? JSON.parse(raw) : null;
    const send = (code, value) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    const failure = await app.intercept?.({ method: req.method, table, body });
    if (failure) return send(500, { message: failure, code: 'XX000' });
    const params = [], where = [], bind = v => { params.push(v); return '$' + params.length; };
    let order = '', limit = '';
    for (const [k, v] of url.searchParams) {
      if (['select', 'columns', 'on_conflict'].includes(k)) continue;
      if (k === 'limit') { limit = ' LIMIT ' + Number(v); continue; }
      if (k === 'order') { order = ' ORDER BY ' + v.split(',').map(o => { const [c, d] = o.split('.'); return ident(c) + (d === 'desc' ? ' DESC' : ' ASC'); }).join(','); continue; }
      const [, op, value] = v.match(/^(eq|neq|in|is|gte|lte|like)\.(.*)$/s) || [];
      if (op === 'in') where.push(`${ident(k)}::text = ANY(${bind(value.slice(1, -1).split(',').map(s => s.replace(/^"|"$/g, '')))})`);
      else if (op === 'is') where.push(`${ident(k)} IS ${value === 'null' ? 'NULL' : value === 'true' ? 'TRUE' : 'FALSE'}`);
      else if (op) where.push(`${ident(k)} ${{ eq: '=', neq: '<>', gte: '>=', lte: '<=', like: 'LIKE' }[op]} ${bind(value)}`);
      else throw new Error(`Unsupported filter ${k}=${v}`);
    }
    const cond = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const sel = url.searchParams.get('select') || '*', cols = sel === '*' ? '*' : sel.split(',').map(ident).join(',');
    try {
      const known = new Set((await pg.query('SELECT column_name FROM information_schema.columns WHERE table_name = $1', [table])).rows.map(r => r.column_name));
      if (!known.size) return send(404, { code: 'PGRST205', message: `Could not find the table 'public.${table}' in the schema cache` });
      const list = body == null ? [] : [].concat(body), keys = [...new Set(list.flatMap(Object.keys))], unknown = keys.find(k => !known.has(k));
      if (unknown) return send(400, { code: 'PGRST204', message: `Could not find the '${unknown}' column of '${table}' in the schema cache` });
      const t = ident(table), names = keys.map(ident).join(',');
      const clash = url.searchParams.get('on_conflict');
      const upsert = clash ? ` ON CONFLICT (${ident(clash)}) DO UPDATE SET ${keys.map(k => `${ident(k)} = excluded.${ident(k)}`).join(',')}` : '';
      let rows;
      if (req.method === 'GET') rows = await pg.query(`SELECT ${cols} FROM ${t}${cond}${order}${limit}`, params);
      else if (req.method === 'POST') rows = await pg.query(`INSERT INTO ${t} (${names}) SELECT ${names} FROM json_populate_recordset(null::${t}, ${bind(JSON.stringify(list))}::json)${upsert} RETURNING ${cols}`, params);
      else if (req.method === 'PATCH') rows = keys.length
        ? await pg.query(`UPDATE ${t} SET ${keys.map(k => `${ident(k)} = b.${ident(k)}`).join(',')} FROM (SELECT * FROM json_populate_record(null::${t}, ${bind(JSON.stringify(body))}::json)) b${cond.replace(/"(\w+)"/g, `${t}."$1"`)} RETURNING ${cols === '*' ? t + '.*' : cols.split(',').map(c => `${t}.${c}`).join(',')}`, params)
        : { rows: [] };
      else if (req.method === 'DELETE') rows = await pg.query(`DELETE FROM ${t}${cond} RETURNING ${cols}`, params);
      if (/vnd\.pgrst\.object/.test(req.headers.accept || '')) return rows.rows.length === 1 ? send(200, rows.rows[0]) : send(406, { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' });
      send(200, rows.rows);
    } catch (e) { send(e.code === '23505' ? 409 : 400, { message: e.message, code: e.code }); }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost'), chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks);
      if (url.pathname.startsWith('/rest/v1/')) return await rest(req, res, url, raw);
      const json = (v, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(v)); };
      if (url.pathname.startsWith(SIGN)) {
        const key = url.pathname.slice(SIGN.length);
        if (req.method === 'POST') return json({ url: `/object/upload/sign/${BUCKET}/${key}?token=t` });
        files.set(key, { type: req.headers['content-type'], bytes: raw }); return json({});
      }
      if (url.pathname.startsWith(PUBLIC)) {
        const f = files.get(url.pathname.slice(PUBLIC.length));
        if (!f) return json({ error: 'missing' }, 400);
        res.writeHead(200, { 'Content-Type': f.type }); return res.end(f.bytes);
      }
      if (url.pathname === `/storage/v1/object/${BUCKET}`) { JSON.parse(raw).prefixes.forEach(k => files.delete(k)); return json([]); }
      if (url.pathname.startsWith('/api/')) {
        const name = url.pathname.slice(5);
        // Fetching a picture is the App's own work; making one is a paid call.
        if (['claude', 'fashn', 'migrate'].includes(name) || (name === 'ideogram' && req.method !== 'GET')) return json({ error: 'Not available in tests' }, 503);
        req.query = Object.fromEntries(url.searchParams); req.body = raw.length ? JSON.parse(raw) : undefined;
        calls.push({ name, method: req.method, body: req.body });
        const failure = await app.intercept?.({ api: name, method: req.method, body: req.body });
        if (failure && !failure.lost) return json({ error: failure }, 500);
        const { default: handler } = await import(new URL(`api/${name}.js`, root));
        res.status = c => { res.statusCode = c; return res; }; res.send = b => res.end(b);
        if (failure?.lost) { res.json = () => json({ error: failure.lost }, 500); return await handler(req, res); }
        res.json = v => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(v)); return res; };
        return await handler(req, res);
      }
      if (url.pathname === '/lib/sku.mjs') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(await readFile(new URL('lib/sku.mjs', root))); }
      const page = { '/': 'index.html', '/index.html': 'index.html', '/signup.html': 'signup.html' }[url.pathname];
      if (!page) return json({}, 404);
      res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(await readFile(new URL(page, root)));
    } catch (e) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ message: e.message, error: e.message })); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  app.origin = `http://127.0.0.1:${server.address().port}`;
  Object.assign(process.env, { SUPABASE_URL: app.origin, SUPABASE_SERVICE_KEY: 'test-only', MERAKI_ADMIN_PIN: PIN });
  app.sql = async (q, p) => (await pg.query(q, p)).rows;
  app.db = async body => { const r = await fetch(app.origin + '/api/db', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-meraki-pin': PIN }, body: JSON.stringify(body) }); return r.json(); };
  app.stop = async () => { server.closeAllConnections(); server.close(); await pg.close(); };
  return app;
}

// A phone-sized page, already unlocked. Fonts and other outside requests are refused.
export async function openApp(browser, app, path = '/') {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await context.addInitScript(pin => { localStorage.setItem('meraki_admin_pin', pin); localStorage.setItem('meraki_admin_unlocked', 'true'); }, app.pin);
  await context.route(u => u.origin !== app.origin && u.protocol.startsWith('http'), r => r.abort());
  const page = await context.newPage();
  page.errors = []; page.on('pageerror', e => page.errors.push(e.message));
  await page.goto(app.origin + path);
  if (path === '/') {
    await page.waitForFunction(() => window._appBootState?.loaded);
    await page.waitForLoadState('networkidle');
  }
  return page;
}
