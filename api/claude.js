import { denyAdmin } from '../lib/require-admin.js';

const MODELS = ['claude-sonnet-4-6'];
const MAX_TOKENS = 4096;

export default async function handler(req, res) {
  const denied = await denyAdmin(req);
  if (denied) return res.status(denied.code).json({ error: denied.error });

  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'API key not configured' });

  // Only what the App itself asks for, so a request cannot choose a dearer model or an endless answer.
  const { model, max_tokens, system, messages } = req.body || {};
  if (!MODELS.includes(model) || !Array.isArray(messages) || !Number.isInteger(max_tokens) || max_tokens > MAX_TOKENS) {
    return res.status(400).json({ error: 'This AI request is not one the App makes.' });
  }

  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({ model, max_tokens, system, messages })
    });
    const data = await response.json();
    if (!response.ok) return res.status(response.status).json(data);
    return res.status(200).json(data);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
