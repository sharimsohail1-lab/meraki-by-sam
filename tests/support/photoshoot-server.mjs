import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { testDatabase } from './photoshoot-db.mjs';
import { handlePhotoshoot } from '../../lib/photoshoot-service.mjs';
import { denyAdmin, deviceToken } from '../../lib/require-admin.js';
import { finalizePhotoshoot } from '../../lib/photoshoot-images.mjs';
import { runShoot } from '../../scripts/photoshoot-runner.mjs';

export async function startTestServer() {
  const db=await testDatabase();
  const files=new Map();
  const fixture=await sharp({create:{width:1080,height:1920,channels:3,background:'#273044'}}).webp().toBuffer();
  const server=http.createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost');
    const json=(value,status=200)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));};
    try {
      if(req.method==='PUT') {const chunks=[];for await(const chunk of req)chunks.push(chunk);files.set(decodeURIComponent(url.pathname.slice('/upload/'.length)),Buffer.concat(chunks));res.end('ok');return;}
      if(url.pathname.startsWith('/storage/v1/object/public/product-images/')) {res.writeHead(200,{'Content-Type':'image/webp'});res.end(files.get(url.pathname.split('/product-images/')[1])||fixture);return;}
      if(url.pathname.startsWith('/api/')) {
        const chunks=[];for await(const chunk of req)chunks.push(chunk);
        const body=JSON.parse(Buffer.concat(chunks).toString()||'{}');
        if(url.pathname==='/api/admin-auth')return json(body.pin==='test-only-pin'?{ok:true,token:deviceToken()}:{error:'Incorrect PIN'},body.pin==='test-only-pin'?200:401);
        const denied=await denyAdmin(req);if(denied)return json({error:denied.error},denied.code);
        if(url.pathname==='/api/storage' && body.action==='finalizePhotoshoot') {
          const storage={
            download:async key=>files.has(key)?{data:new Blob([files.get(key)]),error:null}:{error:{message:'Source missing'}},
            upload:async(key,bytes)=>{if(files.has(key))return{error:{message:'Already exists'}};files.set(key,bytes);return{error:null};},
            getPublicUrl:key=>({data:{publicUrl:`${origin}/storage/v1/object/public/product-images/${key}`}}),
            remove:async keys=>{keys.forEach(k=>files.delete(k));return{error:null};},
          };
          return json({image:await finalizePhotoshoot(storage,body.key,body.generated===true)});
        }
        if(url.pathname==='/api/storage')return json({signedUrl:`${origin}/upload/${encodeURIComponent(body.key)}`,publicUrl:`${origin}/storage/v1/object/public/product-images/${body.key}`});
        req.body=body;
        const response={code:200,status(code){this.code=code;return this;},json(value){json(value,this.code);return this;}};
        return await handlePhotoshoot(req,response,db);
      }
      const target=path.resolve(process.cwd(),`.${url.pathname==='/'?'/photoshoots.html':url.pathname}`);
      if(!target.startsWith(process.cwd()+path.sep))return json({error:'Forbidden'},403);
      const contents=await readFile(target);
      res.writeHead(200,{'Content-Type':({'.mjs':'text/javascript','.css':'text/css','.html':'text/html','.png':'image/png'})[path.extname(target)]||'application/octet-stream'});res.end(contents);
    }catch(error){json({error:error.message},500);}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin=`http://127.0.0.1:${server.address().port}`;
  process.env.SUPABASE_URL=origin;process.env.SUPABASE_SERVICE_KEY='test-only';process.env.MERAKI_ADMIN_PIN='test-only-pin';
  async function tick() {
    let claimed;
    const response={status(){return this;},json(result){claimed=result.data;return this;}};
    await handlePhotoshoot({method:'POST',body:{action:'claim'}},response,db);
    if(!claimed)return;
    const base=`${origin}/storage/v1/object/public/product-images/`;
    return runShoot(claimed,{
      provider:{
        analyse:async state=>({name:'Test Bloom',summary:'Layered navy ensemble',construction:'Full-sleeve inner kurta and separate sheer overlay.',questions:[],reference_roles:state.references.map((r,i)=>({id:r.id,role:i===1?'back':'front'}))}),
        generate:async job=>{const id=randomUUID(),key=`photoshoots/${job.id}/${id}/master.webp`;return{id,key,url:base+key,width:1080,height:1920,bytes:fixture.length,variants:Object.fromEntries([560,960,1400].map(n=>{const storage_key=`photoshoots/${job.id}/${id}/${n}.webp`;return[n,{storage_key,public_url:base+storage_key}];}))};},
        review:async()=>({verdict:'pass',issues:[]}),
      },
      checkpoint:async(current,state,flags)=>{
        let result,code;
        await handlePhotoshoot({method:'POST',body:{action:'checkpoint',id:current.id,revision:current.revision,data:{state,token:current.lease_token,...flags}}},{status(n){code=n;return this;},json(value){result=value;return this;}},db);
        if(result.error)throw Object.assign(new Error(result.error),{status:code});
        return result.data;
      },
    });
  }
  return{origin,db,tick,close:async()=>{await new Promise(resolve=>server.close(resolve));await db.pg.close();}};
}
