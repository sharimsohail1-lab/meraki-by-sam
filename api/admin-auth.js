import { checkPin, deviceToken } from '../lib/require-admin.js';

// Swaps the PIN for the token this device keeps and sends with every request.
export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!String(process.env.MERAKI_ADMIN_PIN || '').trim()) {
    return res.status(500).json({ ok: false, error: 'Admin access is not configured on the server.' });
  }

  const submitted = (req.body || {}).pin;
  if (!submitted) return res.status(400).json({ ok: false, error: 'PIN required' });
  const denied = await checkPin(req, submitted);
  if (denied) return res.status(denied.code).json({ ok: false, error: denied.code === 401 ? 'Incorrect PIN' : denied.error });

  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json({ ok: true, token: deviceToken() });
}
