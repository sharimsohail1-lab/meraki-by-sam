import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';

// Supabase's fluent query surface backed by real embedded PostgreSQL. No remote
// database or credentials are used in these tests.
export async function testDatabase() {
  const pg = new PGlite();
  await pg.exec(`CREATE TABLE products (id uuid PRIMARY KEY, sku text UNIQUE, name text, garment_type text, description_en text, price integer, website_status text, status text, garment_details jsonb NOT NULL DEFAULT '{}', fabric text, pieces text, color text, made text, care text);
    CREATE TABLE product_images (id uuid PRIMARY KEY, product_id uuid REFERENCES products(id), storage_provider text, storage_key text, public_url text, variants jsonb, image_role text, sort_order integer, is_primary boolean, show_on_website boolean, alt_text text, width integer, height integer, bytes integer, mime_type text);
    CREATE UNIQUE INDEX product_images_one_primary_idx ON product_images(product_id) WHERE is_primary;`);
  const sql = await readFile(new URL('../../migrations/036_photoshoot_jobs.sql', import.meta.url), 'utf8');
  for (const statement of sql.split(';').map(s => s.trim()).filter(Boolean)) await pg.exec(statement);
  // The deployed runner may retry statements after an interrupted migration.
  for (const statement of sql.split(';').map(s => s.trim()).filter(Boolean)) await pg.exec(statement);
  function name(value) { if (!/^[a-z_][a-z_0-9]*$/.test(value)) throw new Error('Invalid test identifier'); return `"${value}"`; }
  class Query {
    constructor(table) { this.table = name(table); this.filters = []; this.kind = 'select'; this.cols = '*'; this.values = []; }
    select(cols = '*', { count } = {}) { this.counted = count === 'exact'; this.cols = cols === '*' ? '*' : cols.split(',').map(name).join(','); return this; }
    insert(data) { this.kind = 'insert'; this.payload = data; return this; }
    update(data) { this.kind = 'update'; this.payload = data; return this; }
    eq(key, value) { this.filters.push([key, value, '=']); return this; }
    lt(key, value) { this.filters.push([key, value, '<']); return this; }
    like(key, value) { this.filters.push([key, value, ' LIKE ']); return this; }
    order(key, { ascending = true } = {}) { this.orderBy = `${name(key)} ${ascending ? 'ASC' : 'DESC'}`; return this; }
    limit(n) { this.max = Number(n); return this; }
    or(expr) {
      if (expr === 'state->>cancelled.is.null,state->>cancelled.eq.false') this.excludeCancelled = true;
      else {
        this.queueTime = expr.match(/lease_until\.lt\.(.+)\)$/)?.[1];
        if (!this.queueTime) throw new Error('Unexpected queue filter');
      }
      return this;
    }
    single() { this.one = true; return this; }
    maybeSingle() { this.one = true; return this; }
    then(resolve, reject) { return this.execute().then(resolve, reject); }
    async execute() {
      const params = [];
      const bind = value => { params.push(typeof value === 'object' && value !== null ? JSON.stringify(value) : value); return `$${params.length}`; };
      try {
        let sql;
        if (this.kind === 'insert') {
          sql = `INSERT INTO ${this.table} (${Object.keys(this.payload).map(name).join(',')}) VALUES (${Object.values(this.payload).map(bind).join(',')}) RETURNING ${this.cols}`;
        } else {
          const set = this.kind === 'update' ? Object.entries(this.payload).map(([k,v]) => `${name(k)}=${bind(v)}`).join(',') : '';
          const where = this.filters.map(([k,v,operator]) => {
            const column = /^state->>(t3Requested|workflow)$/.test(k) ? `state->>'${k.slice(8)}'` : name(k);
            return `${column}${operator}${bind(v)}`;
          });
          if (this.queueTime) where.push(`(status='queued' OR (status='processing' AND lease_until < ${bind(this.queueTime)}))`);
          if (this.excludeCancelled) where.push(`(state->>'cancelled' IS NULL OR state->>'cancelled' = 'false')`);
          const suffix = `${where.length ? ` WHERE ${where.join(' AND ')}` : ''}${this.orderBy ? ` ORDER BY ${this.orderBy}` : ''}${this.max ? ` LIMIT ${this.max}` : ''}`;
          sql = this.kind === 'update' ? `UPDATE ${this.table} SET ${set}${suffix} RETURNING ${this.cols}` : `SELECT ${this.cols} FROM ${this.table}${suffix}`;
        }
        const result = await pg.query(sql, params);
        if (this.counted && this.filters.length) throw new Error('Filtered counts are not supported by the test database');
        const count = this.counted ? (await pg.query(`SELECT count(*)::int AS n FROM ${this.table}`)).rows[0].n : null;
        return { data: this.one ? result.rows[0] || null : result.rows, count, error: null };
      } catch (error) { return { data: null, error: { message: error.message, code: error.code } }; }
    }
  }
  return { pg, from: table => new Query(table), storage: { from: () => ({ copy: async () => ({ error:null }) }) } };
}
