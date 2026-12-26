import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { handlePhotoshoot } from '../lib/photoshoot-service.mjs';
import { testDatabase } from './support/photoshoot-db.mjs';

process.env.SUPABASE_URL = 'https://meraki-test.invalid';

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
