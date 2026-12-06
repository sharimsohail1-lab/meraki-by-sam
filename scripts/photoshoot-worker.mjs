import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runShoot } from './photoshoot-runner.mjs';
import { createProvider } from './photoshoot-provider.mjs';

if (process.argv.includes('--help')) {
  console.log('Photoshoot worker: node --env-file=/private/path/worker.env scripts/photoshoot-worker.mjs [--once]\nRequired: MERAKI_APP_URL, MERAKI_AGENT_KEY (or MERAKI_ADMIN_PIN), OPENAI_API_KEY\nOptional: MERAKI_VISION_MODEL, MERAKI_IMAGE_MODEL, MERAKI_SHOOT_OUTPUT\n--once processes one queued shoot through the next owner review point. No production migrations are run.');
  process.exit(0);
}
if (!process.env.MERAKI_APP_URL) throw new Error('Set MERAKI_APP_URL to the intended Meraki deployment.');
const base = new URL(process.env.MERAKI_APP_URL);
if (base.protocol !== 'https:' && !['localhost','127.0.0.1'].includes(base.hostname)) throw new Error('Use HTTPS for a remote Meraki app.');
const agentKey = process.env.MERAKI_AGENT_KEY;
const pin = process.env.MERAKI_ADMIN_PIN;
if (!agentKey && !pin) throw new Error('Set MERAKI_AGENT_KEY or MERAKI_ADMIN_PIN on the worker machine.');
async function api(route, payload) {
  const response = await fetch(new URL(route, base), { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(agentKey ? { 'x-meraki-agent-key': agentKey } : { 'x-meraki-pin': pin }) },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(60_000) });
  const result = await response.json();
  if (!response.ok || result.error) throw Object.assign(new Error(result.error || `Meraki request failed (${response.status}).`), { status: response.status });
  return result;
}
const provider = createProvider({ api, outputDir: path.resolve(process.env.MERAKI_SHOOT_OUTPUT || 'output/photoshoots') });
let stop = false;
process.on('SIGINT', () => { stop = true; });
process.on('SIGTERM', () => { stop = true; });
do {
  try {
    const { data: job } = await api('/api/db', { table: 'photoshoot_jobs', action: 'claim' });
    if (job) {
      let leaseError;
      const heartbeat = setInterval(() => api('/api/db', { table: 'photoshoot_jobs', action: 'heartbeat', id: job.id, data: { token: job.lease_token } }).catch(e => { leaseError = e; }), 60_000);
      try {
        await runShoot(job, { provider,
          onProgress: (stage, shot) => console.log(`${job.id}: ${stage}${shot ? ` ${shot}` : ''}`),
          checkpoint: async (current, state, flags) => {
            if (leaseError) throw leaseError;
            const result = await api('/api/db', { table: 'photoshoot_jobs', action: 'checkpoint', id: current.id, revision: current.revision, data: { state, token: current.lease_token, ...flags } });
            return result.data;
          },
        });
      } finally { clearInterval(heartbeat); }
    }
  } catch (error) { console.error(`Photoshoot worker: ${error.message}`); if (process.argv.includes('--once')) process.exitCode = 1; }
  if (!process.argv.includes('--once') && !stop) await delay(15_000);
} while (!process.argv.includes('--once') && !stop);
