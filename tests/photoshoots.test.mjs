import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import sharp from 'sharp';
import { newState, nextTask, shotPrompt, FORMAT } from '../lib/photoshoot-core.mjs';
import { handlePhotoshoot } from '../lib/photoshoot-service.mjs';
import { denyAdmin, deviceToken } from '../lib/require-admin.js';
import { runShoot } from '../scripts/photoshoot-runner.mjs';
import { imageSet } from '../scripts/photoshoot-provider.mjs';
import { finalizePhotoshoot } from '../lib/photoshoot-images.mjs';
import { testDatabase } from './support/photoshoot-db.mjs';

process.env.SUPABASE_URL = 'https://meraki-test.invalid';
process.env.MERAKI_ADMIN_PIN = 'test-only-pin';
process.env.SUPABASE_SERVICE_KEY = 'test-only';
const base = `${process.env.SUPABASE_URL}/storage/v1/object/public/product-images/`;
let db;
test.before(async () => { db = await testDatabase(); });
test.after(async () => { await db.pg.close(); });
function reference(jobId, role = 'front') { const id = randomUUID(), key = `photoshoots/${jobId}/${id}/master.webp`; return { id, key, url:base+key, role }; }
function version(jobId) {
  const id = randomUUID(), key = `photoshoots/${jobId}/${id}/master.webp`;
  return { id, image:{ id, key, url:base+key, width:1080, height:1920, bytes:100, variants:Object.fromEntries([560,960,1400].map(n => { const storage_key = `photoshoots/${jobId}/${id}/${n}.webp`; return [n,{ storage_key, public_url:base+storage_key }]; })) }, review:{ verdict:'pass', issues:[] } };
}
async function request(action, { id, data, revision } = {}) {
  let status = 200, body;
  const res = { status(n) { status=n; return this; }, json(value) { body=value; return this; } };
  await handlePhotoshoot({ method:'POST', body:{ action,id,data,revision } },res,db);
  return { status, ...body };
}
async function create() {
  const id = randomUUID();
  const result = await request('create', { id, data:{ references:[reference(id),reference(id,'back')], notes:'Full sleeve kurta beneath a separate overlay.' } });
  assert.equal(result.status,200); return result.data;
}
test('admin gate fails closed and accepts a separately revocable agent key', async () => {
  assert.equal((await denyAdmin({ headers:{} })).code,401);
  assert.equal(await denyAdmin({ headers:{'x-meraki-pin':deviceToken()} }),null);
  process.env.MERAKI_AGENT_KEY='test-agent';
  assert.equal(await denyAdmin({ headers:{'x-meraki-agent-key':'test-agent'} }),null);
  assert.equal((await denyAdmin({ headers:{'x-meraki-agent-key':'test-agent'} },{ agent:false })).code,401);
  delete process.env.MERAKI_AGENT_KEY;
});
test('Safari staging converts references to WebP and rejects wrong-ratio returns before writing', async () => {
  const key = `photoshoots/${randomUUID()}/${randomUUID()}/source.jpg`;
  const bytes = await sharp({create:{width:600,height:900,channels:3,background:'#123'}}).jpeg().toBuffer();
  const written = new Map(); let removed = false, downloaded = 0;
  const storage = {
    download:async()=>{downloaded++;return{data:new Blob([bytes])};},
    upload:async(key,bytes,options)=>{assert.equal(options.upsert,false);assert.equal(options.contentType,'image/webp');written.set(key,bytes);return{};},
    getPublicUrl:key=>({data:{publicUrl:base+key}}),
    remove:async keys=>{assert.deepEqual(keys,[key]);removed=true;return{};},
  };
  await assert.rejects(()=>finalizePhotoshoot(storage,'products/anything/source.jpg',false),/Invalid/);
  assert.equal(downloaded,0);
  await assert.rejects(()=>finalizePhotoshoot(storage,key,true),/exactly 9:16/);
  assert.equal(written.size,0);assert.equal(removed,false);
  const result=await finalizePhotoshoot(storage,key,false);
  assert.equal(result.key,key.replace('source.jpg','master.webp'));
  assert.equal((await sharp(written.get(result.key)).metadata()).format,'webp');
  assert.equal(removed,true);
});
test('fixed format, garment correction and shot-specific composition reach prompts', () => {
  const state = newState({ references:[], settings:{ format:'4:5',background:'Garden' } });
  state.answers.push('The inner kurta has full sleeves.');
  state.corrections.push('Plain back with pink scallops.');
  state.shots[1].feedback.push({category:'Pose',text:'Keep both arms down.'});
  assert.deepEqual(state.format,FORMAT);
  assert.match(shotPrompt(state,'side'), /full sleeves/);
  assert.match(shotPrompt(state,'side'), /Keep both arms down/);
  assert.match(shotPrompt(state,'back'), /Rear reference is mandatory/);
});
test('local-file bootstrap explains web access and does not start API-dependent code', async () => {
  const html=await readFile(new URL('../photoshoots.html',import.meta.url),'utf8');
  assert.match(html,/href="\.\/photoshoots.css"/);
  const script=html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const elements={localFileNotice:{hidden:true},newShoot:{disabled:false}};
  let added;
  const document={getElementById:id=>elements[id],createElement:()=>({}),body:{appendChild:el=>{added=el;}}};
  runInNewContext(script,{location:{protocol:'file:'},document});
  assert.equal(elements.localFileNotice.hidden,false);assert.equal(elements.newShoot.disabled,true);assert.equal(added,undefined);
  runInNewContext(script,{location:{protocol:'https:'},document});
  assert.equal(added.type,'module');assert.equal(added.src,'./photoshoots.mjs');
});
test('creation is idempotent and rejects references outside this shoot', async () => {
  const row=await create();
  assert.equal((await request('create',{id:row.id,data:{references:row.state.references}})).data.id,row.id);
  const id=randomUUID();
  assert.equal((await request('create',{id,data:{references:[reference(randomUUID())]}})).status,400);
});
test('T3 receives saved revisions for corrections and approval without dispatching on import', async t => {
  const endpoint = 'https://t3-test.invalid/webhook';
  const previous = process.env.MERAKI_T3_WEBHOOK_URL;
  process.env.MERAKI_T3_WEBHOOK_URL = endpoint;
  t.after(() => {
    if (previous === undefined) delete process.env.MERAKI_T3_WEBHOOK_URL;
    else process.env.MERAKI_T3_WEBHOOK_URL = previous;
  });
  const events = [];
  let deliveryStatus = 202;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, endpoint);
    const event = JSON.parse(options.body);
    const saved = await request('get', { id:event.shootId });
    assert.equal(saved.data.revision, event.revision);
    events.push(event);
    return new Response(null, { status:deliveryStatus });
  });
  const id = randomUUID();
  const created = await request('create', { id, data:{ references:[reference(id)], workflow:'assisted' } });
  assert.equal(created.t3, 'sent');
  assert.equal(created.data.t3Enabled, true);
  let job = created.data;
  const pending = async () => (await request('t3_pending')).data;
  assert.deepEqual(await pending(), [{ id, revision:0 }]);
  const front = version(id);
  const change = async (action, data) => {
    const result = await request(action, { id, revision:job.revision, data });
    assert.equal(result.status, 200);
    job = result.data;
    return result.t3;
  };
  assert.equal(await change('import', { shot:'front', version:front }), undefined);
  assert.deepEqual(await pending(), []);
  deliveryStatus = 503;
  assert.equal(await change('feedback', { shot:'front', text:'Fix the wrinkles.' }), 'failed');
  assert.deepEqual(await pending(), [{ id, revision:2 }]);
  assert.equal(job.state.shots[0].feedback.at(-1).text, 'Fix the wrinkles.');
  deliveryStatus = 202;
  assert.equal(await change('retry_t3'), 'sent');
  const corrected = version(id);
  assert.equal(await change('import', { shot:'front', version:corrected }), undefined);
  assert.equal(await change('approve', { shot:'front', version_id:corrected.id, confirm_issues:true }), 'sent');
  assert.equal(await change('import', { shot:'side', version:version(id) }), undefined);
  assert.deepEqual(await pending(), [{ id, revision:6 }]);
  assert.equal(await change('feedback', { shot:'side', text:'Show the sleeve.' }), 'sent');
  assert.deepEqual(events, [0,2,3,5,7].map(revision => ({ event:'photoshoot.ready', shootId:id, revision })));
});
test('cancelling a shoot preserves references and blocks queued work and stale returns', async () => {
  const id = randomUUID();
  const { data:job } = await request('create', { id, data:{ references:[reference(id)], workflow:'assisted' } });
  const cancelled = await request('cancel', { id, revision:job.revision });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.data.state.cancelled, true);
  assert.equal(nextTask(cancelled.data.state).type, 'cancelled');
  assert.deepEqual(cancelled.data.state.references, job.state.references);
  assert.equal((await request('list')).data.some(row => row.id === id), false);
  assert.equal((await request('assisted_list')).data.some(row => row.id === id), false);
  assert.equal((await request('import', { id, revision:job.revision, data:{ shot:'front', version:version(id) } })).status, 409);
  assert.equal((await request('retry_t3', { id, revision:cancelled.data.revision })).status, 409);
});
test('one worker claims a job, stale owner edits cannot overwrite newer changes', async () => {
  const row=await create();
  const claimed=await request('claim');
  assert.ok(claimed.data.lease_token);
  const edit=await request('answer',{id:row.id,revision:row.revision,data:{text:'Actual construction clarification'}});
  assert.equal(edit.status,200);
  const stale=await request('answer',{id:row.id,revision:row.revision,data:{text:'Stale text'}});
  assert.equal(stale.status,409);
  assert.equal((await request('get',{id:row.id})).data.state.answers[0],'Actual construction clarification');
});
test('worker cannot approve its own output, and owner feedback revokes its lease', async () => {
  const row=await create();
  const token=randomUUID();
  await db.from('photoshoot_jobs').update({status:'processing',lease_token:token,lease_until:new Date(Date.now()+600000).toISOString()}).eq('id',row.id);
  const state=structuredClone(row.state), v=version(row.id);
  state.shots[0].versions.push(v);state.shots[0].accepted_id=v.id;
  const rejected=await request('checkpoint',{id:row.id,revision:row.revision,data:{token,state}});
  assert.equal(rejected.status,400);assert.match(rejected.error,/Only the owner/);
  await request('answer',{id:row.id,revision:row.revision,data:{text:'Separate full sleeve underneath.'}});
  assert.equal((await request('heartbeat',{id:row.id,data:{token}})).status,409);
  assert.equal((await request('checkpoint',{id:row.id,revision:row.revision,data:{token,state:row.state}})).status,409);
});
test('expired lease resumes once while a live lease cannot be stolen', async () => {
  await db.pg.exec("UPDATE photoshoot_jobs SET status='review'");
  const row=await create();
  const [a,b]=await Promise.all([request('claim'),request('claim')]);
  assert.equal([a,b].filter(r=>r.data?.id===row.id).length,1);
  assert.equal((await request('claim')).data,null);
  await db.pg.query("UPDATE photoshoot_jobs SET lease_until=now()-interval '1 second' WHERE id=$1",[row.id]);
  const recovered=await request('claim');assert.equal(recovered.data.id,row.id);
  assert.notEqual(recovered.data.lease_token,(a.data||b.data).lease_token);
});
test('owner approval, targeted feedback, version history and idempotent product save', async () => {
  let row=await create();
  row.state.analysis={construction:'Full sleeve inner kurta and separate overlay.',questions:[],reference_roles:[]};
  await db.from('photoshoot_jobs').update({state:row.state}).eq('id',row.id);
  const v=version(row.id);
  row=(await request('import',{id:row.id,revision:row.revision,data:{shot:'front',version:v}})).data;
  assert.equal((await request('approve',{id:row.id,revision:row.revision,data:{shot:'front',version_id:v.id}})).status,400);
  row=(await request('approve',{id:row.id,revision:row.revision,data:{shot:'front',version_id:v.id,confirm_issues:true}})).data;
  assert.equal(nextTask(row.state).shot,'side');
  const firstSave=await request('save',{id:row.id,revision:row.revision,data:{description:'A lavender outfit with floral embroidery.'}});
  assert.equal(firstSave.status,200);
  row=firstSave.data;
  assert.equal((await request('save',{id:row.id,revision:row.revision})).status,200);
  const photos=await db.pg.query('SELECT * FROM product_images WHERE product_id=$1',[row.id]);
  assert.equal(photos.rows.length,1);
  assert.equal(photos.rows[0].show_on_website,true);
  assert.equal(photos.rows[0].is_primary,true);
  assert.equal(photos.rows[0].image_role,'model');
  const product=(await db.pg.query('SELECT name,description_en,website_status FROM products WHERE id=$1',[row.id])).rows[0];
  assert.deepEqual(product,{name:row.name,description_en:'A lavender outfit with floral embroidery.',website_status:'draft'});
  const fresh=(await request('get',{id:row.id})).data;
  row=(await request('feedback',{id:row.id,revision:fresh.revision,data:{shot:'side',category:'Sleeves',text:'Show full kurta sleeve',scope:'shot'}})).data;
  assert.equal(row.state.shots[0].accepted_id,v.id);
  assert.equal(row.state.shots[0].versions.length,1);
  row=(await request('feedback',{id:row.id,revision:row.revision,data:{shot:'front',category:'Model',text:'Different model',scope:'shot'}})).data;
  assert.ok(row.state.shots.every(s=>!s.accepted_id&&s.status==='pending'));
  assert.equal(row.state.shots[0].versions.length,1);
});
test('save to Stock allocates the next MRK SKU and upgrades unpublished AI- drafts only', async () => {
  const yy=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',year:'2-digit'}).format(new Date());
  const prefix=`MRK-FS-${yy}`;
  await db.pg.query("INSERT INTO products (id,sku,name,website_status) VALUES ($1,$2,'Existing','published'),($3,$4,'Other prefix','published'),($5,$6,'Malformed','published')",
    [randomUUID(),`${prefix}-041`,randomUUID(),`MRK-FS-EID${yy}-090`,randomUUID(),`${prefix}-x`]);
  async function savedShoot() {
    let row=await create();
    const v=version(row.id);
    row=(await request('import',{id:row.id,revision:row.revision,data:{shot:'front',version:v}})).data;
    return (await request('approve',{id:row.id,revision:row.revision,data:{shot:'front',version_id:v.id,confirm_issues:true}})).data;
  }
  let row=await savedShoot();
  const saved=await request('save',{id:row.id,revision:row.revision,data:{description:'A rose outfit.'}});
  assert.equal(saved.status,200);
  assert.equal(saved.sku,`${prefix}-042`);
  const product=(await db.pg.query('SELECT sku,garment_type,price FROM products WHERE id=$1',[row.id])).rows[0];
  assert.deepEqual(product,{sku:`${prefix}-042`,garment_type:'full-suit',price:0});
  const again=await request('save',{id:row.id,revision:saved.data.revision});
  assert.equal(again.sku,`${prefix}-042`);

  row=await savedShoot();
  await db.pg.query("INSERT INTO products (id,sku,name,price,website_status,status) VALUES ($1,$2,$3,0,'draft','available')",[row.id,`AI-${row.id}`,row.name]);
  const upgraded=await request('save',{id:row.id,revision:row.revision});
  assert.equal(upgraded.sku,`${prefix}-043`);

  row=await savedShoot();
  await db.pg.query("INSERT INTO products (id,sku,name,price,website_status,status) VALUES ($1,$2,$3,10,'published','available')",[row.id,`AI-${row.id}`,row.name]);
  const published=await request('save',{id:row.id,revision:row.revision});
  assert.equal(published.sku,`AI-${row.id}`);
});
function workerHarness({ reviews = ['pass'], failReview = false, questions = [] } = {}) {
  const id=randomUUID(); let calls=0;
  const job={ id, revision:1, lease_token:'lease', state:newState({ references:[reference(id),reference(id,'back')] }) };
  const provider={
    analyse:async()=>({name:'Midnight Bloom',summary:'Navy ensemble',construction:'Full-sleeve inner kurta, separate overlay.',questions,reference_roles:job.state.references.map(r=>({id:r.id,role:r.role}))}),
    generate:async()=>{calls++;return version(id).image;},
    review:async()=>{if(failReview)throw new Error('Review unavailable');const verdict=reviews[Math.min(calls-1,reviews.length-1)];return {verdict,issues:verdict==='pass'?[]:['Sleeve opening wrong']};},
  };
  const checkpoint=async(current,state,flags)=>({...current,revision:current.revision+1,state:structuredClone(state),released:flags.release,failed:flags.failed});
  return {job,provider,checkpoint,calls:()=>calls};
}
test('worker stops at front approval, then generates remaining shots sequentially', async () => {
  const h=workerHarness();
  const first=await runShoot(h.job,h);
  assert.equal(h.calls(),1); assert.equal(nextTask(first.state).type,'approval');
  first.state.shots[0].accepted_id=first.state.shots[0].versions[0].id;
  const final=await runShoot(first,h);
  assert.equal(h.calls(),6); assert.equal(nextTask(final.state).type,'review');
  assert.ok(final.state.shots.every(s=>s.versions.length===1));
});
test('repair is capped, uncertain results stop for owner, and review failures keep image', async () => {
  const repairs=workerHarness({reviews:['issues']});
  const result=await runShoot(repairs.job,repairs);
  assert.equal(repairs.calls(),3); assert.equal(result.state.shots[0].versions.length,3);
  const uncertain=workerHarness({reviews:['uncertain']});
  await runShoot(uncertain.job,uncertain); assert.equal(uncertain.calls(),1);
  const broken=workerHarness({failReview:true});
  const failed=await runShoot(broken.job,broken);
  assert.equal(failed.failed,true); assert.equal(failed.state.shots[0].versions.length,1);
  assert.equal(failed.state.shots[0].versions[0].review.verdict,'uncertain');
});
test('questions and interrupted jobs do not trigger paid generation', async () => {
  const h=workerHarness({questions:['Show arm opening?']});
  const result=await runShoot(h.job,h); assert.equal(h.calls(),0); assert.equal(nextTask(result.state).type,'input');
  const stopped=workerHarness(); stopped.job.state.analysis={construction:'Known',questions:[]}; stopped.job.state.shots[0].status='generating';
  await runShoot(stopped.job,stopped); assert.equal(stopped.calls(),0);
});
test('exact 9:16 exports and 560/960/1400 renditions; reject wrong canvas without stretching', async () => {
  const raw=await sharp({create:{width:1152,height:2048,channels:3,background:'#123'}}).png().toBuffer();
  const files=await imageSet(raw);
  const master=await sharp(files.master).metadata(); assert.equal(master.width,1080); assert.equal(master.height,1920);
  for(const n of [560,960,1400])assert.equal((await sharp(files[n]).metadata()).height,n);
  const wrong=await sharp({create:{width:1024,height:1536,channels:3,background:'#123'}}).png().toBuffer();
  await assert.rejects(imageSet(wrong),/not 9:16/);
});
