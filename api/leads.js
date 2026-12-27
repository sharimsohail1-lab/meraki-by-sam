import { createClient } from '@supabase/supabase-js';
import { denyAdmin } from '../lib/require-admin.js';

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
  let query = supabase.from('customer_leads').select('id,name,phone,source_event,email,notes');
  if (!anyEvent) query = query.eq('source_event', source_event);
  // The digits in order with anything between them; phoneKey() then decides.
  query = key ? query.like('phone', `%${(key.length === 11 ? key.replace(/^1/, '') : key).split('').join('%')}%`) : query.eq('phone', phone);
  const { data, error } = await query.order('created_at', { ascending: false });
  if (error) throw new Error(error.message);
  const same = (data || []).filter(l => l.phone === phone || (key && phoneKey(l.phone) === key));
  const here = same.filter(l => l.source_event === source_event);
  return here.find(l => l.phone === phone) || here[0] || same.find(l => firstName(l.name) === firstName(name)) || null;
}

// Text up to a length, or null. Anything else that was sent is not an answer to the form.
const text = (v, max) => (typeof v === 'string' && v.trim().slice(0, max)) || null;
const list = v => (Array.isArray(v) ? v.map(x => text(x, 60)).filter(Boolean).slice(0, 30) : []);

// A booth's visitors can share one connection, so this only stops a flood. Each running copy of
// this function counts by itself: a real limit belongs in Vercel's firewall.
const SIGNUPS = 40, WINDOW_MS = 10 * 60 * 1000;
const recent = new Map();
function tooManySignups(req) {
  const who = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim(), now = Date.now();
  const times = (recent.get(who) || []).filter(t => now - t < WINDOW_MS);
  if (times.length >= SIGNUPS) return true;
  if (recent.size > 5000) recent.clear();
  recent.set(who, [...times, now]);
  return false;
}

// The form is public, and a phone number is no proof of who is typing. What a signup replaces
// is kept in the notes, and once there is no room for that it replaces nothing.
function keepReplaced(existing, given) {
  const was = ['name', 'email'].filter(k => given[k] && existing[k] && given[k] !== existing[k]).map(k => existing[k]);
  if (!was.length) return given;
  const notes = [existing.notes, `Signed up again. Before: ${was.join(', ')}`].filter(Boolean).join(' · ');
  return notes.length <= 2000 ? { ...given, notes } : {};
}

export default async function handler(req, res) {
  const supabase = getSupabase();

  // GET — admin list (requires PIN header)
  if (req.method === 'GET') {
    const denied = await denyAdmin(req);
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
    const denied = await denyAdmin(req);
    const fromApp = !denied;
    if (denied && (req.headers['x-meraki-pin'] || req.headers['x-meraki-agent-key'])) return res.status(denied.code).json({ error: denied.error });
    if (!fromApp && tooManySignups(req)) return res.status(429).json({ error: 'Too many signups right now. Please try again in a few minutes.' });

    const body = req.body || {};
    const payload = {
      name: text(body.name, 120),
      phone: text(body.phone, 40),
      state: text(body.state, 40),
      email: text(body.email, 254),
      preferred_sizes: list(body.preferred_sizes),
      preferred_contact: text(body.preferred_contact, 40),
      interests: list(body.interests),
      has_purchased: typeof body.has_purchased === 'boolean' ? body.has_purchased : null,
      notes: fromApp ? text(body.notes, 5000) : null,
      source: (fromApp && text(body.source, 40)) || 'qr',
      source_event: text(body.source_event, 120) || "APPNA'26",
      exhibition_id: (fromApp && text(body.exhibition_id, 40)) || null,
      updated_at: new Date().toISOString(),
    };
    if (!payload.name) return res.status(400).json({ error: 'Name is required' });
    const failed = error => {
      console.error('[leads] could not save:', error.message);
      return res.status(400).json({ error: fromApp ? error.message : 'We could not save that. Please try again.' });
    };

    // The saved record goes back only to the App. The public form needs no more than its own answers.
    const saved = (row, updated) => res.status(200).json(!fromApp ? { data: { ...payload, id: row.id } } : { data: row, updated });

    if (payload.phone) {
      let existing;
      try { existing = await findLead(supabase, payload, fromApp && payload.source === 'manual'); }
      catch (e) { return failed(e); }

      if (existing) {
        // Only what was filled in this time: an answer left blank on a second
        // signup must not erase the one given on the first. Where they signed up,
        // and the number as it was first typed, stay.
        const { phone: _phone, source: _source, source_event: _event, exhibition_id: _exhibition, ...answers } = payload;
        const given = Object.fromEntries(Object.entries(answers)
          .filter(([, v]) => v !== null && !(Array.isArray(v) && !v.length)));
        const { data, error } = await supabase
          .from('customer_leads')
          .update(fromApp ? given : { updated_at: given.updated_at, ...keepReplaced(existing, given) })
          .eq('id', existing.id)
          .select()
          .single();
        if (error) return failed(error);
        return saved(data, true);
      }
    }

    const { data, error } = await supabase
      .from('customer_leads')
      .insert(payload)
      .select()
      .single();
    if (error) return failed(error);
    return saved(data, false);
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
