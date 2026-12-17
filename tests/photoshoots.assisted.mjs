import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { startTestServer } from './support/photoshoot-server.mjs';
import { addFeedback, createAppClient, prepareStep, returnImage } from '../scripts/photoshoot-assist.mjs';
import { assistedStep } from '../lib/photoshoot-core.mjs';

const server = await startTestServer();
const root = await mkdtemp(path.join(os.tmpdir(), 'meraki-assisted-'));
const api = createAppClient({MERAKI_APP_URL:server.origin,MERAKI_AGENT_KEY:'test-agent'});
process.env.MERAKI_AGENT_KEY = 'test-agent';
try {
  const fake = path.join(root,'vercel-fixture');
  await writeFile(fake, `#!${process.execPath}
const fs=require('node:fs');
if(process.argv.some(a=>a.includes('test-agent')))process.exit(2);
const headers=process.argv[process.argv.indexOf('--header')+1].slice(1);
if(!fs.readFileSync(headers,'utf8').includes('x-meraki-agent-key: test-agent'))process.exit(3);
let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{if(JSON.parse(input).action!=='list')process.exit(4);console.log(JSON.stringify({data:{headers}}));});
`, {mode:0o700});
  const cli=createAppClient({MERAKI_APP_URL:'https://fixture.vercel.app',MERAKI_AGENT_KEY:'test-agent',MERAKI_USE_VERCEL_CLI:'1',MERAKI_VERCEL_BIN:fake});
  const sent=await cli('/api/db',{table:'photoshoot_jobs',action:'list'});
  await assert.rejects(()=>readFile(sent.data.headers),{code:'ENOENT'});
  const id = randomUUID(), ref = randomUUID();
  const key = `photoshoots/${id}/${ref}/master.webp`;
  let { data:job } = await api('/api/db', {table:'photoshoot_jobs',action:'create',id,data:{workflow:'assisted',references:[{id:ref,key,url:`${server.origin}/storage/v1/object/public/product-images/${key}`,role:'front'}]}});
  assert.equal(assistedStep(job).shot,'front');
  assert.equal((await api('/api/db',{table:'photoshoot_jobs',action:'claim'})).data,null);
  assert.equal((await api('/api/db',{table:'photoshoot_jobs',action:'assisted_list'})).data.length,1);
  const step = assistedStep(job);
  // Match production storage paths while injecting fixture bytes for downloads.
  const prepareJob = structuredClone(job);
  prepareJob.state.references[0].url = prepareJob.state.references[0].url.replace(server.origin,'https://fixture.supabase.co');
  const generated = await sharp({create:{width:1080,height:1920,channels:3,background:'#123'}}).png().toBuffer();
  let downloaded=0;
  const task = await prepareStep(prepareJob,root,async()=>{downloaded++;return generated;});
  await prepareStep(prepareJob,root,async()=>{downloaded++;return generated;});
  assert.equal(downloaded,1);
  const manifest = JSON.parse(await readFile(task.task,'utf8'));
  assert.deepEqual(manifest.attachments,['original-1-front.webp']);
  assert.match(manifest.prompt,/Generate only this one photo/);
  const image = path.join(root,'user-downloaded.png');
  await writeFile(image,await sharp({create:{width:600,height:900,channels:3,background:'#123'}}).png().toBuffer());
  await assert.rejects(()=>returnImage(manifest,image,api),/exact 9:16/);
  await writeFile(image,generated);
  await returnImage(manifest,image,api);
  job=(await api('/api/db',{table:'photoshoot_jobs',action:'get',id})).data;
  assert.equal(job.status,'awaiting_front');
  assert.equal(job.state.shots[0].accepted_id,'');
  assert.equal(job.state.shots[0].versions.length,1);
  assert.equal(assistedStep(job).type,'approval');
  await assert.rejects(()=>returnImage(manifest,image,api),/stale/);
  await api('/api/db',{table:'photoshoot_jobs',action:'approve',id,revision:job.revision,data:{shot:'front',version_id:job.state.shots[0].versions[0].id,confirm_issues:true}});
  job=(await api('/api/db',{table:'photoshoot_jobs',action:'get',id})).data;
  assert.equal(assistedStep(job).shot,'side');
  assert.ok(assistedStep(job).attachments.some(a=>a.name==='accepted-front.webp'));
  await addFeedback(id,'side','Mama: heels.',api);
  const owner=await addFeedback(id,'side','Flats, not heels.',api,'Sharim');
  assert.equal(owner.category,'Sharim');
  await assert.rejects(()=>addFeedback(id,'side','x',api,'Someone'),/Unknown feedback category/);
  job=(await api('/api/db',{table:'photoshoot_jobs',action:'get',id})).data;
  assert.deepEqual(job.state.shots[1].feedback.map(f=>f.category),['Mama (WhatsApp)','Sharim']);
  // FEEDBACK.md is written before attachments, which point at the local test server and are rejected here.
  await prepareStep(job,root).catch(()=>{});
  const notes=await readFile(path.join(root,id,'FEEDBACK.md'),'utf8');
  assert.match(notes,/"Sharim" is the owner's own decision/);
  assert.match(notes,/Sharim: Flats, not heels\./);
  await assert.rejects(()=>prepareStep({...prepareJob,revision:'../../outside'},root),/revision/);
  const pinApi=createAppClient({MERAKI_APP_URL:server.origin,MERAKI_ADMIN_PIN:'test-only-pin'});
  assert.equal((await pinApi('/api/db',{table:'photoshoot_jobs',action:'get',id})).data.id,id);
  for (let i=1;i<6;i++) {
    const current=assistedStep(job);
    assert.equal(current.type,'generate');
    await returnImage({job_id:id,revision:job.revision,shot:current.shot,prompt:current.prompt},image,api);
    job=(await api('/api/db',{table:'photoshoot_jobs',action:'get',id})).data;
    const shot=job.state.shots.find(s=>s.key===current.shot);
    assert.equal(shot.accepted_id,'');
    await api('/api/db',{table:'photoshoot_jobs',action:'approve',id,revision:job.revision,data:{shot:current.shot,version_id:shot.versions[0].id,confirm_issues:true}});
    job=(await api('/api/db',{table:'photoshoot_jobs',action:'get',id})).data;
  }
  assert.equal(assistedStep(job).type,'review');
  assert.equal((await server.db.pg.query('SELECT * FROM products')).rows.length,0);
  await api('/api/db',{table:'photoshoot_jobs',action:'save',id,revision:job.revision});
  const saved=await server.db.pg.query('SELECT * FROM product_images');
  assert.equal(saved.rows.length,6);assert.ok(saved.rows.every(r=>r.show_on_website===true));
  assert.equal(saved.rows.find(r=>r.is_primary)?.image_role,'model');
  assert.equal(saved.rows.filter(r=>r.image_role==='gallery').length,5);

  assert.equal(step.attachments.length,1);
  console.log('PASS: assisted queue → cached local package → exact-ratio return → owner approval → next step; stale imports rejected; worker does not claim; nothing published.');
} finally {
  delete process.env.MERAKI_AGENT_KEY;
  await server.close(); await rm(root,{recursive:true,force:true});
}
