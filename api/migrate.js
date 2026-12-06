// Runs all pending SQL migrations in migrations/ in alphabetical order.
// Accepts any HTTP method (GET or POST both work).
// If MIGRATION_SECRET env var is set, the request must include header:
//   x-migration-secret: <value>   (do not expose the value in URLs or logs)
// If MIGRATION_SECRET is not set, the endpoint is open — fine for a private app.
// Always sends NOTIFY pgrst, 'reload schema' at the end to refresh PostgREST.
// After adding DB columns, run this endpoint once via Hoppscotch or browser fetch.
// POST { dryRun: true } lists pending files without writing anything.
// POST { file: '036_photoshoot_jobs.sql' } runs only that bundled file.
// If Product Detail detail photos show a schema cache error, this is the fix.
import { createClient } from '@supabase/supabase-js';
import { readdir, readFile } from 'fs/promises';
import { join } from 'path';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const secret = process.env.MIGRATION_SECRET;
  if (secret && req.headers['x-migration-secret'] !== secret) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SERVICE_KEY;
  if (!supabaseUrl || !supabaseKey) {
    return res.status(500).json({ error: 'Supabase credentials not configured' });
  }

  const supabase = createClient(supabaseUrl, supabaseKey);
  const log = [];

  try {
    const { dryRun = false, file: requestedFile } = req.body || {};
    const migrationsDir = join(process.cwd(), 'migrations');
    const files = (await readdir(migrationsDir)).filter(f => f.endsWith('.sql')).sort();
    if (requestedFile && !files.includes(requestedFile)) {
      return res.status(400).json({ error: 'Unknown migration filename' });
    }
    if (dryRun) {
      const { data: ran, error } = await supabase.from('migrations').select('name');
      if (error) return res.status(500).json({ error: 'Could not read migrations table: ' + error.message });
      const names = new Set((ran || []).map(r => r.name));
      const pending = files.filter(f => !names.has(f));
      if (requestedFile === '036_photoshoot_jobs.sql') {
        const { error: schemaError } = await supabase.from('photoshoot_jobs')
          .select('id,name,product_id,status,state,revision,lease_token,lease_until,created_at,updated_at').limit(0);
        return res.json({ pending, schema: { table: 'photoshoot_jobs', ready: !schemaError, ...(schemaError ? { error: schemaError.message } : {}) } });
      }
      return res.json({ pending });
    }
    // Bootstrap migrations table
    const { error: bootErr } = await supabase.rpc('run_sql', {
      query: `CREATE TABLE IF NOT EXISTS migrations (
        id SERIAL PRIMARY KEY,
        name TEXT UNIQUE NOT NULL,
        run_at TIMESTAMPTZ DEFAULT NOW()
      )`
    });
    if (bootErr) {
      return res.status(500).json({ error: 'Bootstrap failed: ' + bootErr.message, log });
    }

    // Get already-run migrations
    const { data: ran, error: ranErr } = await supabase.from('migrations').select('name');
    if (ranErr) {
      return res.status(500).json({ error: 'Could not read migrations table: ' + ranErr.message, log });
    }
    const ranNames = new Set((ran || []).map(r => r.name));

    // Read migration files in order
    for (const file of files) {
      if (requestedFile && file !== requestedFile) continue;
      if (ranNames.has(file)) {
        log.push({ file, status: 'skipped (already run)' });
        continue;
      }

      const sql = await readFile(join(migrationsDir, file), 'utf8');
      const statements = sql.split(';').map(s => s.trim()).filter(Boolean);
      let fileOk = true;

      for (const stmt of statements) {
        const { error: stmtErr } = await supabase.rpc('run_sql', { query: stmt });
        if (stmtErr) {
          log.push({ file, status: 'error', statement: stmt.slice(0, 120), error: stmtErr.message });
          fileOk = false;
          break;
        }
      }

      if (fileOk) {
        const { error: insertErr } = await supabase.from('migrations').insert({ name: file });
        if (insertErr) {
          log.push({ file, status: 'sql ok but tracking failed: ' + insertErr.message });
        } else {
          log.push({ file, status: 'applied' });
        }
      }
    }

    // Always attempt schema cache reload — failure here is non-fatal
    const { error: notifyErr } = await supabase.rpc('run_sql', { query: `NOTIFY pgrst, 'reload schema'` });
    if (notifyErr) {
      log.push({ file: 'schema reload', status: 'warning: ' + notifyErr.message });
    } else {
      log.push({ file: 'schema reload', status: 'sent' });
    }

    const hasErrors = log.some(l => l.status?.startsWith('error'));
    return res.status(hasErrors ? 500 : 200).json({ success: !hasErrors, log });

  } catch (err) {
    return res.status(500).json({ error: err.message, log });
  }
}
