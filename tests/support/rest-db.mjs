import { PGlite } from '@electric-sql/pglite';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';
import { readFile, readdir } from 'node:fs/promises';
import { ROLES } from './meraki.mjs';

// The database as both the App's and the Website's server code see it: Supabase's REST
// interface, answered from embedded PostgreSQL built by the real migrations. Nothing leaves
// this process. Rows are written with json_populate_record, as PostgREST does, because
// that is what decides how a null or a stringified array is stored.
export const REST_ORIGIN = 'http://db.test';

const ident = v => { if (!/^[a-z_][a-z_0-9]*$/.test(v)) throw new Error('Unexpected name: ' + v); return `"${v}"`; };

function columns(raw) {
  if (!raw || raw === '*') return '*';
  return raw.match(/[^,(]+(\([^)]*\))?/g).map(c => {
    const joined = c.match(/^([a-z_]+)!inner\((.*)\)$/);
    if (!joined) return ident(c.trim());
    const one = ident(joined[1]);
    return `(SELECT to_jsonb(j) FROM (SELECT ${columns(joined[2])} FROM ${one} WHERE id = t.${ident(joined[1].replace(/s$/, '_id'))}) j) AS ${one}`;
  }).join(',');
}

export async function restDatabase() {
  const pg = new PGlite({ extensions: { uuid_ossp } });
  await pg.exec(ROLES);
  const dir = new URL('../../migrations/', import.meta.url);
  for (const file of (await readdir(dir)).filter(f => f.endsWith('.sql')).sort()) await pg.exec(await readFile(new URL(file, dir), 'utf8'));

  async function rest(url, { method = 'GET', body, headers } = {}) {
    const { pathname, searchParams } = new URL(url), table = ident(pathname.split('/').pop());
    const args = [], where = [];
    for (const [key, value] of searchParams) {
      if (['select', 'order', 'limit', 'columns', 'on_conflict'].includes(key)) continue;
      const [, op, operand] = value.match(/^(eq|neq|is|not\.is|in|gte|lte|like|not\.like)\.(.*)$/s) || [];
      if (!op) throw new Error('Unexpected filter: ' + key + '=' + value);
      const compare = { gte: '>=', lte: '<=', like: 'LIKE', 'not.like': 'NOT LIKE' }[op];
      if (compare) { args.push(operand); where.push(`${ident(key)} ${compare} $${args.length}`); continue; }
      if (op.endsWith('is')) { where.push(`${ident(key)} IS ${op === 'is' ? '' : 'NOT '}${ident(operand).slice(1, -1)}`); continue; }
      args.push(op === 'in' ? operand.slice(1, -1).split(',') : operand);
      where.push(op === 'in' ? `${ident(key)}::text = ANY($${args.length})` : `${ident(key)}::text ${op === 'eq' ? '=' : '<>'} $${args.length}`);
    }
    const filter = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const json = body ? JSON.parse(body) : null, names = json ? Object.keys(json).map(ident).join(',') : '';
    const values = () => { args.push(JSON.stringify(json)); return `SELECT ${names} FROM json_populate_record(null::${table}, $${args.length}::json)`; };
    if (method === 'PATCH' && !names) return Response.json([]);   // nothing to change, and PostgREST says so
    let sql;
    if (method === 'GET') {
      const order = (searchParams.get('order') || '').split(',').filter(Boolean)
        .map(o => { const [c, way] = o.split('.'); return ident(c) + (way === 'desc' ? ' DESC' : ' ASC'); }).join(',');
      sql = `SELECT ${columns(searchParams.get('select'))} FROM ${table} t${filter}${order ? ' ORDER BY ' + order : ''}${searchParams.get('limit') ? ' LIMIT ' + Number(searchParams.get('limit')) : ''}`;
    } else if (method === 'POST') {
      const key = searchParams.get('on_conflict');
      sql = `INSERT INTO ${table} (${names}) ${values()}${key ? ` ON CONFLICT (${ident(key)}) DO UPDATE SET ${Object.keys(json).map(k => `${ident(k)} = EXCLUDED.${ident(k)}`).join(',')}` : ''} RETURNING *`;
    } else if (method === 'PATCH') sql = `UPDATE ${table} SET (${names}) = ROW(${names.split(',').map(n => `v.${n}`).join(',')}) FROM (${values()}) v${filter.replace(/"id"/, `${table}."id"`)} RETURNING ${table}.*`;
    else sql = `DELETE FROM ${table}${filter} RETURNING *`;
    // Postgres writes the JSON, as it does for PostgREST: read into JavaScript first, an
    // open-ended sale date ('infinity') would come out as null.
    try { return Response.json((await pg.query(`WITH q AS (${sql}) SELECT to_jsonb(q) AS row FROM q`, args)).rows.map(r => r.row)); }
    catch (e) { return Response.json({ message: e.message, code: e.code || null }, { status: e.code === '23505' ? 409 : 400 }); }
  }
  return { pg, rest };
}
