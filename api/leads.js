import { createClient } from '@supabase/supabase-js';
import { denyAdmin, ADMIN_ALLOW_HEADERS } from '../lib/require-admin.js';

function getSupabase() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_KEY;
  if (!url || !key) throw new Error('Supabase not configured');
  return createClient(url, key);
}

// One form for the ways a number gets typed. Ten digits without a + is a US number, as in
// _waDigits() in index.html. Too few digits to be a number are compared as text only.
function phoneKey(phone) {
  const d = String(phone || '').replace(/\D/g, '').replace(/^00/, '');
  if (d.length < 7) return null;
  return d.length === 10 && !String(phone).trim().startsWith('+') ? '1' + d : d;
}

const firstName = name => String(name || '').trim().split(/\s+/)[0].toLowerCase();

// This person's earlier signup, whatever way the number was typed. A QR signup belongs to
// its event. Adding someone by hand is how Saima updates them, so that finds them at any
// event, by first name too: families share a number.
async function findLead(supabase, { name, phone, source_event }, anyEvent) {
  const key = phoneKey(phone);
  let query = supabase.from('customer_leads').select('id,name,phone,source_event');
  if (!anyEvent) query = query.eq('source_event', source_event);
  // The digits in order with anything between them; phoneKey() then decides.
  query = key ? query.like('phone', `%${(key.length === 11 ? key.replace(/^1/, '') : key).split('').join('%')}%`) : query.eq('phone', phone);
  const { data, error } = await query.order('created_at', { ascending: false });
  if (error) throw new Error(error.message);
  const same = (data || []).filter(l => l.phone === phone || (key && phoneKey(l.phone) === key));
  const here = same.filter(l => l.source_event === source_event);
  return here.find(l => l.phone === phone) || here[0] || same.find(l => firstName(l.name) === firstName(name)) || null;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', ADMIN_ALLOW_HEADERS);
  if (req.method === 'OPTIONS') return res.status(200).end();

  const supabase = getSupabase();

  // GET — admin list (requires PIN header)
  if (req.method === 'GET') {
    const denied = denyAdmin(req);
    if (denied) return res.status(denied.code).json({ error: denied.error });
    const { data, error } = await supabase
      .from('customer_leads')
      .select('*')
      .order('created_at', { ascending: false });
    if (error) return res.status(400).json({ error: error.message });
    return res.status(200).json({ data });
  }

  // POST — signup, public or from the App
  if (req.method === 'POST') {
    const { name, phone, state, email, preferred_sizes, preferred_contact, interests, has_purchased, notes, source, source_event, exhibition_id } = req.body || {};

    if (!name || !name.trim()) return res.status(400).json({ error: 'Name is required' });

    const payload = {
      name: name.trim(),
      phone: phone?.trim() || null,
      state: state?.trim() || null,
      email: email?.trim() || null,
      preferred_sizes: Array.isArray(preferred_sizes) ? preferred_sizes : [],
      preferred_contact: preferred_contact || null,
      interests: Array.isArray(interests) ? interests : [],
      has_purchased: typeof has_purchased === 'boolean' ? has_purchased : null,
      notes: notes?.trim() || null,
      source: source || 'qr',
      source_event: source_event || "APPNA'26",
      exhibition_id: exhibition_id || null,
      updated_at: new Date().toISOString(),
    };

    // The saved record goes back only to the App. The public form needs no more than its own answers.
    const fromApp = !denyAdmin(req);
    const saved = (row, updated) => res.status(200).json(!fromApp ? { data: { ...payload, id: row.id } } : { data: row, updated });

    if (payload.phone) {
      let existing;
      try { existing = await findLead(supabase, payload, fromApp && payload.source === 'manual'); }
      catch (e) { return res.status(400).json({ error: e.message }); }

      if (existing) {
        // Only what was filled in this time: an answer left blank on a second
        // signup must not erase the one given on the first. Where they signed up,
        // and the number as it was first typed, stay.
        const { phone: _phone, source: _source, source_event: _event, exhibition_id: _exhibition, ...answers } = payload;
        const given = Object.fromEntries(Object.entries(answers)
          .filter(([, v]) => v !== null && !(Array.isArray(v) && !v.length)));
        const { data, error } = await supabase
          .from('customer_leads')
          .update(given)
          .eq('id', existing.id)
          .select()
          .single();
        if (error) return res.status(400).json({ error: error.message });
        return saved(data, true);
      }
    }

    const { data, error } = await supabase
      .from('customer_leads')
      .insert(payload)
      .select()
      .single();
    if (error) return res.status(400).json({ error: error.message });
    return saved(data, false);
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
