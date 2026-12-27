import { createClient } from '@supabase/supabase-js';
import { denyAdmin, PIN_TRIES } from '../lib/require-admin.js';
import { ifStill, STOCK_BUSY } from '../lib/stock.js';

// Columns added in later migrations that may not exist if schema cache is stale
const OPTIONAL_COLS = ['size_inventory', 'detail_photos', 'share_blurb', 'is_archived', 'collection_names', 'description_source',
  'fabric', 'pieces', 'color', 'made', 'care',
  'website_status', 'website_availability', 'website_published_at', 'slug', 'variants',
  'fulfillment_note'];

// Table-aware column allowlists — prevents arbitrary SQL injection via columns param
const ALLOWED_COLUMNS_BY_TABLE = {
  products: new Set([
    'id','sku','name','name_ur','category','garment_type','season','colors','occasion','buyer_type',
    'description_en','description_ur','price','cost','status','reserved_for','customer_id',
    'photo','model_photo','ideogram_prompt','caption_en','caption_ur','hashtags','collection_name',
    'exhibition_id','notes','created_at','sold_at','updated_at','size_inventory','detail_photos',
    'share_blurb','is_archived','collection_names','neckline','has_placket','has_dupatta','motifs',
    'story_text','whatsapp_listing','price_card','sharing_angle','catalog_blurb',
    'description_source',
    'fabric','pieces','color','made','care',
    'website_status','website_availability','website_published_at','slug',
    'slug_aliases','slug_is_custom',
    'fulfillment_note','garment_details'
  ]),
  // Every route string any piece has ever owned, keyed by the route. See
  // migration 032: this table is the authority for route ownership, and
  // products.slug_aliases is the mirror the storefront reads.
  product_slug_aliases: new Set([
    'slug','product_id','created_at'
  ]),
  website_settings: new Set([
    'id','featured_product_id','whatsapp','contact_email','instagram_url',
    'location_label','made_to_order_lead_time','size_service_note',
    'inquiry_response_note','homepage_config','created_at','updated_at'
  ]),
  curated_edits: new Set([
    'id','title','slug','subtitle','show_on_website','created_at','updated_at'
  ]),
  curated_edit_products: new Set([
    'id','curated_edit_id','product_id','sort_order','created_at'
  ]),
  product_images: new Set([
    'id','product_id','storage_provider','storage_key','public_url','image_role',
    'sort_order','is_primary','show_on_website','alt_text',
    'width','height','bytes','mime_type','variants','blur_meta','created_at','updated_at'
  ]),
  exh_items: new Set([
    'id','exhibition_id','name','photo','price_usd','cost_pkr',
    'size_inventory','notes','status','created_at','updated_at'
  ]),
  exh_sales: new Set([
    'id','exhibition_id','item_id','size','quantity',
    'sold_price_usd','payment_method','notes','voided','created_at'
  ]),
  exhibition_items: new Set([
    'id','exhibition_id','product_id','created_at'
  ]),
  exhibitions: new Set([
    'id','name','location','date','status','notes','created_at','updated_at'
  ]),
  // Sale campaigns. See migration 034: every column is NOT NULL with a
  // sentinel, because stripNulls() above would silently drop a cleared date.
  sales: new Set([
    'id','name','public_heading','public_subheading','enabled','scope_type',
    'default_discount_percent','priority','starts_on','ends_on',
    'created_at','updated_at'
  ]),
  sale_collections: new Set([
    'id','sale_id','collection_id','created_at'
  ]),
  sale_products: new Set([
    'id','sale_id','product_id','pricing_mode','discount_percent','sale_price',
    'regular_price_snapshot','created_at','updated_at'
  ]),
  collections: new Set([
    'id','name','show_on_website','created_at','updated_at'
  ]),
  product_collections: new Set([
    'id','product_id','collection_id','show_on_website','created_at','updated_at'
  ]),
  model_templates: new Set([
    'id','def_id','name','category','group_name','subtype','pose_notes','prompt',
    'image','source_provider','is_default','status','created_at'
  ]),
  photoshoot_jobs: new Set(['id','name','product_id','status','state','revision','created_at','updated_at']),
};

// The only tables this route reaches. A name from the request becomes part of the database's
// address, where anything else could also name a function or a table with its own rules.
const TABLES = new Set([...Object.keys(ALLOWED_COLUMNS_BY_TABLE), 'customers', 'settings', 'benchmark_garments', 'benchmark_results']);
// Leads are read and saved through /api/leads. The App only deletes them here.
const allowed = (table, action) => TABLES.has(table) || (table === 'customer_leads' && action === 'delete');

// Backwards-compat alias — used by products boot
const KNOWN_PRODUCT_COLS = ALLOWED_COLUMNS_BY_TABLE.products;

function getSupabase() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_KEY;
  if (!url || !key) throw new Error('Supabase credentials not configured');
  return createClient(url, key);
}

function isSchemaError(msg) {
  return msg && (msg.includes('schema cache') || msg.includes('Could not find'));
}

// Columns the App empties on purpose. A null for anything else is still dropped, because
// callers send null for "not filled in" as well as for "remove this". Without this list a
// removed note or contact detail reported success and stayed on the Website.
const CLEARABLE_COLUMNS = {
  products: ['fulfillment_note', 'collection_name', 'notes', 'reserved_for', 'sold_at'],
  website_settings: ['featured_product_id', 'whatsapp', 'contact_email', 'instagram_url', 'location_label',
    'made_to_order_lead_time', 'size_service_note', 'inquiry_response_note'],
  exh_items: ['price_usd', 'cost_pkr', 'notes'],
};

// Amounts that can never be below zero, and the counts inside size_inventory.
const MONEY_COLUMNS = {
  products: ['price', 'cost'], exh_items: ['price_usd', 'cost_pkr'], exh_sales: ['sold_price_usd'],
  sale_products: ['sale_price', 'regular_price_snapshot'],
};

// What an update may be made conditional on (`expect`), as sorted column lists.
const EXPECTABLE = { products: ['size_inventory', 'size_inventory,status'], exh_items: ['size_inventory'], exh_sales: ['voided'] };

function belowZero(table, data) {
  for (const row of [].concat(data || [])) {
    if (MONEY_COLUMNS[table]?.some(c => Number(row?.[c]) < 0)) return 'A price or cost cannot be less than 0. Nothing was saved.';
    let stock = row?.size_inventory;
    if (typeof stock === 'string') { try { stock = JSON.parse(stock); } catch { stock = null; } }
    if (stock && Object.values(stock).some(n => Number(n) < 0)) return 'Stock cannot be less than 0. Nothing was saved.';
  }
  return null;
}

function stripNulls(data, clearable = []) {
  return Object.fromEntries(Object.entries(data).filter(([k, v]) => v !== undefined && (v !== null || clearable.includes(k))));
}

function stripOptionalCols(data) {
  return Object.fromEntries(Object.entries(data).filter(([k]) => !OPTIONAL_COLS.includes(k)));
}

// Returns the validated column string, or throws with a safe message listing only
// the invalid column names and table — never logs or exposes row contents.
// When no columns param is supplied (undefined / '*'), returns '*' to preserve
// legacy callers that rely on full-row selects.
function safeColumns(raw, table) {
  if (!raw || raw === '*') return '*';
  const allowlist = ALLOWED_COLUMNS_BY_TABLE[table] || KNOWN_PRODUCT_COLS;
  const requested = raw.split(',').map(c => c.trim()).filter(Boolean);
  const rejected = requested.filter(c => !allowlist.has(c));
  if (rejected.length) {
    // Reject the entire request — do not silently strip or fall back to *.
    throw new RangeError(`Invalid columns for table "${table}": ${rejected.join(', ')}`);
  }
  return requested.join(',');
}

// One read, answered as [status, body].
async function select(supabase, { table, columns, filter, id }) {
  if (!allowed(table, 'select')) return [400, { error: 'Unknown table' }];
  let cols;
  try { cols = safeColumns(columns, table); }
  catch(colErr) {
    console.warn('[db] column validation failed:', colErr.message);
    return [400, { error: colErr.message }];
  }
  // settings (migration 006) is the one table without created_at.
  let query = supabase.from(table).select(cols)
    .order(table === 'settings' ? 'key' : 'created_at', { ascending: false });
  if (table === 'settings') query = query.not('key', 'like', `${PIN_TRIES}%`);
  if (filter) {
    Object.entries(JSON.parse(filter)).forEach(([k, v]) => { query = query.eq(k, v); });
  }
  if (id) query = query.eq('id', id);
  return finish('select', table, await query);
}

function finish(action, table, { data, error }) {
  if (error) {
    console.error('[db] query error on', action, table, ':', error.message, '| code:', error.code);
    // PostgreSQL statement_timeout (57014) → 504 so client can retry with a useful message
    if (error.code === '57014') {
      return [504, { error: 'Query timed out — inventory is too large to load right now. Please retry.' }];
    }
    return [400, { error: error.message, code: error.code || null }];
  }
  console.log('[db] ok:', action, table, '| rows:', Array.isArray(data) ? data.length : 'n/a');
  return [200, { data }];
}

export default async function handler(req, res) {
  const denied = await denyAdmin(req);
  if (denied) return res.status(denied.code).json({ error: denied.error });

  try {
    // Inside try so a null/unparsed body is caught rather than crashing the handler
    const raw = req.method === 'GET' ? req.query : req.body;
    console.log('[db] method:', req.method, '| body type:', typeof raw, '| body null?:', raw == null,
      '| keys:', raw ? Object.keys(raw).join(',') : 'n/a');

    const { table, action, id, data, filter, columns, reads, expect } = raw || {};
    console.log('[db] action:', action, '| table:', table, '| id:', id ?? 'none',
      '| has data:', !!data, '| has filter:', !!filter, '| columns:', columns ? columns.slice(0, 80) : 'none');

    const supabase = getSupabase();

    // Photoshoots use explicit transitions and leases, never generic CRUD.
    if (typeof table === 'string' && /photoshoot_jobs/i.test(table)) {
      if (table !== 'photoshoot_jobs') return res.status(400).json({ error: 'Invalid photoshoot table' });
      // Vercel compiles this route to CommonJS, so load the ES module natively.
      const { handlePhotoshoot } = await import('../lib/photoshoot-service.mjs');
      return await handlePhotoshoot(req, res, supabase);
    }

    if (!(action === 'select' && Array.isArray(reads)) && !allowed(table, action)) return res.status(400).json({ error: 'Unknown table' });

    // Several reads in one request, each with its own answer.
    if (action === 'select' && Array.isArray(reads)) {
      if (reads.length > 20 || reads.some(r => typeof r?.table !== 'string' || /photoshoot_jobs/i.test(r.table))) {
        return res.status(400).json({ error: 'Invalid reads' });
      }
      const results = await Promise.all(reads.map(r => select(supabase, r).catch(e => [500, { error: e.message }])));
      return res.status(200).json({ results: results.map(([, body]) => body) });
    }

    if (['insert', 'update', 'upsert'].includes(action)) {
      const problem = belowZero(table, data);
      if (problem) return res.status(400).json({ error: problem });
    }

    if (action === 'insert') {
      const payload = Array.isArray(data) ? data.map(row => stripNulls(row)) : stripNulls(data);
      const { data: result, error } = await supabase.from(table).insert(payload).select();
      if (error && isSchemaError(error.message)) {
        console.warn('[db] Schema cache error on insert, retrying without optional cols:', error.message);
        const fallback = Array.isArray(payload) ? payload.map(stripOptionalCols) : stripOptionalCols(payload);
        const { data: r2, error: e2 } = await supabase.from(table).insert(fallback).select();
        if (e2) { console.error('[db] insert fallback error:', e2.message); return res.status(400).json({ error: e2.message, code: e2.code || null }); }
        return res.status(200).json({ data: r2, warning: 'Saved without ' + OPTIONAL_COLS.join('/') + ' — run /api/migrate to fix schema cache' });
      }
      // code is forwarded so the client can distinguish a unique-violation (23505)
      // from any other failure without parsing the message text.
      if (error) { console.error('[db] insert error:', error.message, '| code:', error.code); return res.status(400).json({ error: error.message, code: error.code || null }); }
      return res.status(200).json({ data: result });
    }

    if (action === 'update') {
      const payload = stripNulls(data, CLEARABLE_COLUMNS[table]);
      // Only if the row is still what the App read. Any other condition is refused, never ignored.
      if (expect !== undefined) {
        if (!EXPECTABLE[table]?.includes(Object.keys(expect || {}).sort().join())) {
          return res.status(400).json({ error: 'Invalid condition' });
        }
        const { data: rows, error } = await ifStill(supabase.from(table).update(payload).eq('id', id), expect).select();
        if (!error && !rows.length) return res.status(409).json({ error: STOCK_BUSY, code: 'STOCK_CHANGED' });
        const [status, body] = finish(action, table, { data: rows, error });
        return res.status(status).json(body);
      }
      const { data: result, error } = await supabase.from(table).update(payload).eq('id', id).select();
      if (error && isSchemaError(error.message)) {
        console.warn('[db] Schema cache error on update, retrying without optional cols:', error.message);
        const fallback = stripOptionalCols(payload);
        const { data: r2, error: e2 } = await supabase.from(table).update(fallback).eq('id', id).select();
        if (e2) { console.error('[db] update fallback error:', e2.message); return res.status(400).json({ error: e2.message, code: e2.code || null }); }
        return res.status(200).json({ data: r2, warning: 'Updated without ' + OPTIONAL_COLS.join('/') + ' — run /api/migrate to fix schema cache' });
      }
      // code is forwarded for the same reason as on insert: the client branches on
      // a unique violation (23505) rather than parsing message text.
      if (error) { console.error('[db] update error:', error.message, '| code:', error.code); return res.status(400).json({ error: error.message, code: error.code || null }); }
      return res.status(200).json({ data: result });
    }

    let query;
    switch (action) {
      case 'select': {
        const [status, body] = await select(supabase, { table, columns, filter, id });
        return res.status(status).json(body);
      }
      case 'upsert':
        // settings is keyed by name. Anywhere else, whole rows that already have an id.
        query = supabase.from(table).upsert(data, { onConflict: table === 'settings' ? 'key' : 'id' }).select();
        break;
      case 'delete':
        query = supabase.from(table).delete();
        query = Array.isArray(id) ? query.in('id', id) : query.eq('id', id);
        break;
      default:
        console.error('[db] invalid action received:', JSON.stringify(action), '| table:', JSON.stringify(table));
        return res.status(400).json({ error: 'Invalid action: ' + JSON.stringify(action) });
    }

    const [status, body] = finish(action, table, await query);
    return res.status(status).json(body);

  } catch (err) {
    console.error('[db] caught exception:', err.message, err.stack?.split('\n')[1] || '');
    return res.status(500).json({ error: err.message });
  }
}
