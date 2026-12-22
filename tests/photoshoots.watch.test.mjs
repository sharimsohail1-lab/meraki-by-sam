import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { watchChanges, wakeWatcher } from '../scripts/photoshoot-assist.mjs';
import { newState } from '../lib/photoshoot-core.mjs';
import { handlePhotoshoot } from '../lib/photoshoot-service.mjs';
import { testDatabase } from './support/photoshoot-db.mjs';

process.env.SUPABASE_URL = 'https://meraki-test.invalid';
const MIN = 60_000;

test('the watcher polls while generating, backs off while waiting on a person, and wakes on local changes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'meraki-watch-'));
  try {
    // t3Enabled stays false so no stuck-photo webhook can be reached from this test.
    const now = Date.now(), job = { id:randomUUID(), revision:0, updated_at:new Date(now).toISOString(), state:newState({ references:[], workflow:'assisted' }) };
    let calls = [], fail = false;
    const api = async (_, { action }) => {
      calls.push(action);
      if (fail) throw new Error('offline');
      return { data: action === 'pulse' ? { updated_at:job.updated_at, count:1 } : [structuredClone(job)] };
    };
    const tick = async at => { calls = []; await watchChanges(api, root, now + at); return calls; };
    assert.deepEqual(await tick(0), ['pulse','assisted_list']);
    assert.deepEqual(await tick(2 * MIN), ['pulse']);
    job.state.shots[0].versions.push({ id:'v1' }); job.state.shots[0].status = 'needs_review'; job.updated_at = new Date(now + 3 * MIN).toISOString();
    assert.deepEqual(await tick(4 * MIN), ['pulse','assisted_list']);
    assert.deepEqual(await tick(6 * MIN), []);
    assert.deepEqual(await tick(32 * MIN), []);
    assert.deepEqual(await tick(34 * MIN), ['pulse']);
    assert.deepEqual(await tick(36 * MIN), []);
    await wakeWatcher(root);
    await writeFile(path.join(root, '.watch-wake'), String(now + 37 * MIN));
    assert.deepEqual(await tick(38 * MIN), ['pulse']);
    assert.deepEqual(await tick(40 * MIN), []);
    fail = true;
    await assert.rejects(() => tick(70 * MIN), /offline/);
    fail = false;
    assert.deepEqual(await tick(72 * MIN), ['pulse']);
  } finally { await rm(root, { recursive:true, force:true }); }
});

test('a stuck photo is retried once, with the revision the App requires', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'meraki-stuck-'));
  try {
    // 25 minutes is past the retry threshold but before the alert, so no webhook is called.
    const now = Date.now(), job = { id:randomUUID(), revision:7, t3Enabled:true, updated_at:new Date(now - 25 * MIN).toISOString(), state:newState({ references:[], workflow:'assisted' }) };
    const retries = [];
    const api = async (_, body) => {
      if (body.action === 'retry_t3') { retries.push(body); return {}; }
      return { data: body.action === 'pulse' ? { updated_at:job.updated_at, count:1 } : [structuredClone(job)] };
    };
    await watchChanges(api, root, now);
    await watchChanges(api, root, now + 2 * MIN);
    assert.deepEqual(retries, [{ table:'photoshoot_jobs', action:'retry_t3', id:job.id, revision:7 }]);
  } finally { await rm(root, { recursive:true, force:true }); }
});

test('pulse moves on create and change, and assisted_list returns only live assisted shoots', async () => {
  const db = await testDatabase();
  try {
    const request = async body => { let out; const res = { status() { return this; }, json(v) { out = v; return this; } }; await handlePhotoshoot({ method:'POST', body }, res, db); assert.equal(out.error, undefined); return out.data; };
    const create = workflow => { const id = randomUUID(), ref = randomUUID(), key = `photoshoots/${id}/${ref}/master.webp`; return request({ action:'create', id, data:{ workflow, references:[{ id:ref, key, url:`${process.env.SUPABASE_URL}/storage/v1/object/public/product-images/${key}` }] } }); };
    assert.deepEqual(await request({ action:'pulse' }), { updated_at:'', count:0 });
    const a = await create('assisted'), b = await create('assisted'); await create();
    const before = await request({ action:'pulse' });
    assert.equal(before.count, 3);
    await request({ action:'cancel', id:b.id, revision:b.revision });
    assert.notDeepEqual(await request({ action:'pulse' }), before);
    assert.deepEqual((await request({ action:'assisted_list' })).map(j => j.id), [a.id]);
  } finally { await db.pg.close(); }
});
