// The real App on this computer only: index.html and the real api/ handlers, in front of the real
// schema (every file in migrations/) in an in-memory Postgres. Each call gets its own port and database.
import http from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';
import { deviceToken } from '../../lib/require-admin.js';

export const root = fileURLToPath(new URL('../../', import.meta.url));
export const PIN = 'test-only-pin';
// These shipped before the splitting rules and cannot go through the runner. AGENTS.md says to leave them alone.
export const LEGACY_MIGRATIONS = ['001_initial.sql', '009_size_inventory.sql', '011_share_blurb.sql'];
// Supabase creates these roles in every project and gives them each new function and table.
export const ROLES = `CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;`;
// Owned by the Website (WEBSITE_CONTRACT.md section 6); only the columns the App reads.
export const WEBSITE_TABLES = `CREATE TABLE inquiries (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz DEFAULT now(),
    updated_at timestamptz DEFAULT now(), source text, customer_name text, phone text, email text, state text, preferred_size text, note text, status text DEFAULT 'new');
  CREATE TABLE inquiry_items (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), inquiry_id uuid REFERENCES inquiries(id), product_id uuid, product_slug text,
    product_sku text, product_name text, requested_size text, price_snapshot integer, regular_price_snapshot integer, discount_percent_snapshot integer,
    sale_id_snapshot uuid, sale_name_snapshot text, sort_order integer, created_at timestamptz DEFAULT now());`;
const HANDLERS = ['admin-auth', 'claude', 'inquiries', 'storage', 'db', 'migrate', 'leads', 'exhibition-sell-product', 'exhibition-log-sale'];

const ident = name => { if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`Bad identifier ${name}`); return `"${name}"`; };
const literal = value => `'${String(value).replaceAll("'", "''")}'`;

const columns = new WeakMap(); // per database: table -> column names, forgotten when a migration runs
async function columnsOf(pg, table) {
  if (!columns.has(pg)) {
    const { rows } = await pg.query("SELECT table_name, array_agg(column_name::text) AS names FROM information_schema.columns WHERE table_schema = 'public' GROUP BY 1");
    columns.set(pg, new Map(rows.map(r => [r.table_name, r.names])));
  }
  return columns.get(pg).get(table) || [];
}

// The part of Supabase's REST interface that api/ uses, with its error codes.
async function rest(pg, req, url, body) {
  const table = url.pathname.split('/').pop(), params = url.searchParams;
  if (table === 'run_sql') { // the real function, called as the server's key is
    columns.delete(pg);
    await pg.transaction(async tx => { await tx.exec('SET LOCAL ROLE service_role'); await tx.query('SELECT run_sql($1)', [body.query]); });
    return { status: 204 };
  }
  const known = await columnsOf(pg, table);
  if (!known.length) return { status: 404, json: { code: 'PGRST205', message: `Could not find the table 'public.${table}' in the schema cache` } };
  const filters = [...params].filter(([k]) => !['select', 'order', 'limit', 'offset', 'columns', 'on_conflict'].includes(k));
  const where = filters.map(([k, v]) => {
    if (v.startsWith('in.(')) return `${ident(k)}::text IN (${v.slice(4, -1).split(',').map(x => literal(x.replace(/^"|"$/g, ''))).join(',')})`;
    if (v === 'is.null') return `${ident(k)} IS NULL`;
    const [, op, value] = v.match(/^(eq|gte|lte|like|not\.like)\.(.*)$/s) || [];
    if (!op) throw new Error(`The test database does not support the filter ${k}=${v}`);
    return `${ident(k)} ${{ eq: '=', gte: '>=', lte: '<=', like: 'LIKE', 'not.like': 'NOT LIKE' }[op]} ${literal(value)}`;
  });
  const clause = where.length ? ` WHERE ${where.join(' AND ')}` : '';
  const cols = params.get('select') && params.get('select') !== '*' ? params.get('select').split(',').map(ident).join(',') : '*';
  let sql;
  if (req.method === 'GET') {
    const order = params.get('order')?.split(',').map(o => { const [c, dir] = o.split('.'); return `${ident(c)} ${dir === 'desc' ? 'DESC' : 'ASC'}`; });
    sql = `SELECT ${cols} FROM ${ident(table)}${clause}${order ? ` ORDER BY ${order.join(',')}` : ''}${params.get('limit') ? ` LIMIT ${Number(params.get('limit'))}` : ''}`;
  } else if (req.method === 'DELETE') sql = `DELETE FROM ${ident(table)}${clause} RETURNING ${cols}`;
  else {
    const rows = [body].flat(), keys = [...new Set(rows.flatMap(Object.keys))];
    const missing = keys.find(k => !known.includes(k));
    if (missing) return { status: 400, json: { code: 'PGRST204', message: `Could not find the '${missing}' column of '${table}' in the schema cache` } };
    if (!keys.length) return { status: 200, json: [] };
    const list = keys.map(ident).join(','), source = `json_populate_recordset(null::${ident(table)}, ${literal(JSON.stringify(rows))})`;
    const conflict = params.get('on_conflict');
    sql = req.method === 'PATCH'
      ? `UPDATE ${ident(table)} SET (${list}) = (SELECT ${list} FROM ${source})${clause} RETURNING ${cols}`
      : `INSERT INTO ${ident(table)} (${list}) SELECT ${list} FROM ${source}${conflict ? ` ON CONFLICT (${conflict.split(',').map(ident).join(',')}) DO UPDATE SET ${keys.map(k => `${ident(k)} = EXCLUDED.${ident(k)}`).join(',')}` : ''} RETURNING ${cols}`;
  }
  const found = JSON.parse((await pg.query(`WITH _row AS (${sql}) SELECT coalesce(json_agg(_row), '[]')::text AS j FROM _row`)).rows[0].j);
  if (!String(req.headers.accept).includes('vnd.pgrst.object')) return { status: 200, json: found };
  return found.length === 1 ? { status: 200, json: found[0] } : { status: 406, json: { code: 'PGRST116', message: 'Cannot coerce the result to a single JSON object' } };
}

// The API logs every request, which would bury a failing test.
const log = console.log;
console.log = (...args) => { if (!String(args[0]).startsWith('[db]')) log(...args); };

export async function startApp() {
  process.chdir(root); // api/migrate.js reads migrations/ from the working folder
  const pg = new PGlite({ extensions: { uuid_ossp } });
  await pg.exec(ROLES + WEBSITE_TABLES);
  for (const file of LEGACY_MIGRATIONS) {
    await pg.exec(await readFile(`${root}migrations/${file}`, 'utf8'));
    await pg.query('INSERT INTO migrations (name) VALUES ($1)', [file]);
  }

  const handlers = {}, broken = [], failures = [], dbRequests = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const send = (status, json) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(json === undefined ? '' : JSON.stringify(json)); };
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
    if (url.pathname.startsWith('/rest/v1/')) {
      const table = url.pathname.split('/').pop();
      dbRequests.push(`${req.method} ${table}`);
      const forced = broken.find(b => b.table === table && b.method === req.method);
      if (forced) return send(500, { code: 'XX000', message: forced.message });
      try { const out = await rest(pg, req, url, body); return send(out.status, out.json); }
      catch (error) { return send(400, { code: error.code, message: error.message }); }
    }
    const name = url.pathname.match(/^\/api\/([a-z-]+)$/)?.[1];
    if (HANDLERS.includes(name)) {
      handlers[name] ??= (await import(`${root}api/${name}.js`)).default;
      const response = {
        code: 200, setHeader() {}, status(code) { this.code = code; return this; }, end() { res.writeHead(this.code); res.end(); },
        json(value) { if (this.code >= 400) failures.push({ name, table: body?.table, action: body?.action, error: value.error }); send(this.code, value); },
      };
      return handlers[name]({ method: req.method, headers: req.headers, query: Object.fromEntries(url.searchParams), body }, response);
    }
    if (url.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(await readFile(`${root}index.html`)); }
    send(404, { error: 'Not part of this test' });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  Object.assign(process.env, { SUPABASE_URL: origin, SUPABASE_SERVICE_KEY: 'test-only', MERAKI_ADMIN_PIN: PIN });
  delete process.env.MIGRATION_SECRET;

  const call = async (name, payload, headers = { 'x-meraki-pin': deviceToken() }) => {
    const r = await fetch(`${origin}/api/${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(payload) });
    return { status: r.status, ...await r.json() };
  };
  // Rows as plain JSON, so dates compare as text.
  const rows = async (sql, params) => JSON.parse((await pg.query(`SELECT coalesce(json_agg(_row), '[]')::text AS j FROM (${sql}) _row`, params)).rows[0].j);
  const add = async (table, row) => (await rest(pg, { method: 'POST', headers: {} }, new URL(`http://x/${table}`), row)).json[0];
  const migrated = await call('migrate', {});
  return {
    origin, pg, call, rows, add, migrated, failures, dbRequests,
    db: (action, table, rest = {}) => call('db', { action, table, ...rest }),
    // Make the database refuse one kind of write until the returned function is called.
    breakWrites(table, method, message) { const b = { table, method, message }; broken.push(b); return () => broken.splice(broken.indexOf(b), 1); },
    async close() { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await pg.close(); },
  };
}

export const migrationFiles = async () => (await readdir(`${root}migrations`)).filter(f => f.endsWith('.sql')).sort();
