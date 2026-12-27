// Server-side gate for admin endpoints. Lives outside api/ so Vercel does not
// deploy it as a function of its own.
//
// Three credentials are accepted:
//   x-meraki-pin        a device token, which the App gets once from /api/admin-auth for the PIN
//   x-meraki-pin        the PIN itself (MERAKI_ADMIN_PIN), for scripts. Every try is counted
//   x-meraki-agent-key  equal to MERAKI_AGENT_KEY — for development tooling, so it can
//                       be revoked without changing Saima's PIN
//
// FAILS CLOSED: if neither variable is configured every request is refused, so a
// forgotten environment variable leaves the deployment visibly broken instead of
// quietly open.
//
// Resolves to null when the request may proceed, or { code, error } to refuse it.
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';

const HOUR = 60 * 60 * 1000;
const PER_ADDRESS = 10;    // wrong PINs an hour from one connection
const FOR_EVERYONE = 50;   // and a day in all, while the PIN is short enough for that to matter
const LONG_PIN = 10;
export const PIN_TRIES = 'pin_try:';   // rows in `settings`, so every copy of a function counts together
const LOCKED = { code: 429, error: 'Too many wrong PINs. Please wait and try again later.' };

const digest = v => createHash('sha256').update(String(v)).digest();
const same = (a, b) => timingSafeEqual(digest(a), digest(b));
const adminPin = () => String(process.env.MERAKI_ADMIN_PIN || '').trim();
const sign = text => createHmac('sha256', process.env.SUPABASE_SERVICE_KEY).update(text).digest('base64url');

// What a remembered phone keeps instead of the PIN. A new PIN makes every earlier one useless.
export const deviceToken = () => 'device.' + sign('meraki-device:' + adminPin());

// Vercel sets this header itself. One household or phone has a whole IPv6 /64, so that counts as one.
function connection(req) {
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const [head] = ip.split('::');
  return sign('connection:' + (ip.includes(':') ? [...head.split(':'), '0', '0', '0', '0'].slice(0, 4).join(':') : ip)).slice(0, 16);
}

// Each try is written down before it is counted, and counted before it is answered, so
// sending many at once gets no more answers than sending them one by one.
export async function checkPin(req, given) {
  try {
    const pin = adminPin(), who = `${PIN_TRIES}${connection(req)}:`;
    const settings = () => createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY).from('settings');
    const done = ({ data, error }) => { if (error) throw new Error(error.message); return data; };
    const ago = ms => new Date(Date.now() - ms).toISOString();
    const locked = async allowed => {
      const tries = done(await settings().select('key,updated_at').like('key', `${pin.length < LONG_PIN ? PIN_TRIES : who}%`)
        .gte('updated_at', ago(24 * HOUR)).order('updated_at', { ascending: false }).limit(200));
      const mine = tries.filter(t => t.key.startsWith(who) && new Date(t.updated_at) >= Date.now() - HOUR);
      return mine.length > PER_ADDRESS - allowed || (pin.length < LONG_PIN && tries.length > FOR_EVERYONE - allowed);
    };
    if (await locked(1)) return LOCKED;
    done(await settings().insert({ key: who + randomUUID(), value: '', updated_at: ago(0) }));
    if (await locked(0)) return LOCKED;
    if (same(String(given).trim(), pin)) { done(await settings().delete().like('key', `${who}%`)); return null; }
    done(await settings().delete().like('key', `${PIN_TRIES}%`).lte('updated_at', ago(24 * HOUR)));
    return { code: 401, error: 'Unauthorized' };
  } catch (e) {
    console.error('[require-admin] could not count PIN tries:', e.message);
    return { code: 503, error: 'Could not check the PIN right now. Please try again.' };
  }
}

export async function denyAdmin(req, { agent = true } = {}) {
  const pin = adminPin();
  const agentKey = agent && process.env.MERAKI_AGENT_KEY;
  if (!pin && !agentKey) {
    console.error('[require-admin] no admin credential is configured — refusing all requests');
    return { code: 500, error: 'Admin access is not configured on the server.' };
  }
  const given = req.headers['x-meraki-pin'], key = req.headers['x-meraki-agent-key'];
  if (agentKey && key && same(key, agentKey)) return null;
  if (!pin || !given) return { code: 401, error: 'Unauthorized' };
  if (String(given).startsWith('device.')) return same(given, deviceToken()) ? null : { code: 401, error: 'Unauthorized' };
  return checkPin(req, given);
}
