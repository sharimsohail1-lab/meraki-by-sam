import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { testDatabase } from './support/photoshoot-db.mjs';

// Everything here is local: a temp folder, embedded PostgreSQL and stubbed uploads. No App, WhatsApp,
// webhook or image generation is reached.
const tmp = await mkdtemp(path.join(os.tmpdir(), 'meraki-shoots-'));
process.env.HOME = tmp; // the owner's real webhooks live in the home folder
process.env.MERAKI_ASSIST_OUTPUT = path.join(tmp, 'work');
process.env.MERAKI_IMAGES_DIR = path.join(tmp, 'Meraki/images');
process.env.MERAKI_GENERATE_HOOK = path.join(tmp, 'no-webhook');
const { createStore } = await import('../scripts/shoot-store.mjs');
const { saveStock, findProduct, setDetails } = await import('../scripts/shoot-stock.mjs');
const { addFeedback, approveVersion, checkStuck, createShoot, finalizeLocal, finishShoot, prepareStep, returnImage, status, STUCK_RETRY_AFTER } = await import('../scripts/photoshoot-assist.mjs');
const { intakeId } = await import('../scripts/whatsapp-review.mjs');
const { assistedStep } = await import('../lib/photoshoot-core.mjs');
test.after(() => rm(tmp, { recursive:true, force:true }));

const there = file => access(file).then(() => true, () => false);
let shade = 0;
const photo = async (width = 1080, height = 1920) => {
  const file = path.join(tmp, `photo-${++shade}.png`);
  await writeFile(file, await sharp({ create:{ width, height, channels:3, background:{ r:shade * 9 % 255, g:40, b:80 } } }).png().toBuffer());
  return file;
};
const look = { background:'Studio', mood:'Warm & elegant' };

function setup() {
  const woken = [], store = createStore({ wake:async job => { woken.push([job.id, job.revision]); return assistedStep(job).type === 'generate' ? 'sent' : 'not needed'; } });
  return { store, woken };
}
async function outfit(name) {
  const dir = path.join(process.env.MERAKI_IMAGES_DIR, name, 'originals');
  await mkdir(dir, { recursive:true });
  await writeFile(path.join(dir, '01-original.jpg'), await sharp(await photo(600, 900)).jpeg().toBuffer());
  return dir;
}
// The App's generic endpoints, backed by real tables so constraints are enforced.
async function fakeApp(t) {
  const db = await testDatabase(), uploads = new Map(), writes = [];
  t.after(() => db.pg.close());
  t.mock.method(globalThis, 'fetch', async (url, { method, body } = {}) => {
    url = String(url); assert.ok(url.startsWith('https://app.test/'), `unexpected request to ${url}`);
    if (method === 'PUT') { uploads.set(url, body.length); return { ok:true }; }
    return { ok:uploads.has(url) };
  });
  const api = async (route, b) => {
    if (route === '/api/storage') {
      const url = `https://app.test/${b.key}`;
      if (b.action === 'signUpload' && uploads.has(url)) throw new Error('The resource already exists');
      return { signedUrl:url, publicUrl:url };
    }
    let q = db.from(b.table);
    if (b.action !== 'select') writes.push(b);
    if (b.action === 'select') { q = q.select(b.columns); for (const [k, v] of Object.entries(JSON.parse(b.filter || '{}'))) q = q.eq(k, v); }
    if (b.action === 'insert') q = q.insert(b.data);
    if (b.action === 'update') q = q.update(b.data).eq('id', b.id);
    const { data, error } = await q;
    if (error) throw new Error(error.message);
    return { data };
  };
  return { api, db, uploads, writes };
}
async function make(store, id) {
  const task = await prepareStep(await store.get(id), store);
  await returnImage(JSON.parse(await readFile(task.task, 'utf8')), await photo(), store, 'A lovely suit.');
  const s = (await status(id, store)).shots.find(x => x.shot === task.shot);
  return { ...s, task };
}
async function complete(store, id) {
  while (assistedStep(await store.get(id)).type !== 'review') { const s = await make(store, id); await approveVersion(id, s.shot, s.newest, store); }
}

test('a whole shoot: create, redo, approve, Stock draft, folder, finish', async t => {
  const { store, woken } = setup(), app = await fakeApp(t), name = 'Test Rose', dir = path.join(process.env.MERAKI_IMAGES_DIR, name);
  const { id } = await createShoot(name, await outfit(name), store, look);
  assert.deepEqual(woken, [[id, 0]]);
  await assert.rejects(() => createShoot('Other Rose', path.join(dir, 'originals'), store, { ...look, hair:'Green' }), /Unknown hair/);
  await assert.rejects(() => createShoot(name, path.join(dir, 'originals'), store, look), /already has a shoot/);

  const task = await prepareStep(await store.get(id), store), manifest = JSON.parse(await readFile(task.task, 'utf8'));
  assert.deepEqual(manifest.attachments, ['original-1-auto.webp']);
  assert.ok(await there(path.join(path.dirname(task.task), 'original-1-auto.webp')));
  await assert.rejects(async () => returnImage(manifest, await photo(600, 900), store), /exact 9:16/);
  let front = await make(store, id);
  assert.equal(woken.length, 1, 'an import never wakes the generator that made it');
  await assert.rejects(async () => returnImage(manifest, await photo(), store), /stale/);
  assert.equal(assistedStep(await store.get(id)).type, 'approval');

  const firstFront = front.newest;
  await addFeedback(id, 'front', 'Mama: heels.', store);
  await addFeedback(id, 'front', 'Flats, not heels.', store, 'Sharim');
  await assert.rejects(() => addFeedback(id, 'front', 'x', store, 'Someone'), /Unknown feedback category/);
  front = await make(store, id);
  assert.match(await readFile(front.task.feedbackFile, 'utf8'), /Mama: heels\.[\s\S]*Sharim: Flats, not heels\./);
  await assert.rejects(() => approveVersion(id, 'front', firstFront, store), /not the newest/);
  await approveVersion(id, 'front', front.newest, store);
  await store.skip(id, 'back');
  await assert.rejects(() => saveStock(id, store, app.api), /Not every photo is approved/);
  assert.equal(app.writes.length, 0);
  const side = await make(store, id);
  assert.ok(await there(path.join(path.dirname(side.task.task), 'accepted-front.webp')));
  await approveVersion(id, 'side', side.newest, store);
  await complete(store, id);
  await assert.rejects(() => finalizeLocal(id, store), /Stock first/);

  await app.db.pg.exec(`INSERT INTO products (id, sku, name) VALUES ('00000000-0000-4000-8000-00000000000a', 'MRK-FS-${String(new Date().getFullYear()).slice(-2)}-030', 'Other')`);
  const saved = await saveStock(id, store, app.api);
  assert.ok(saved.verified && saved.heroIsFront);
  assert.match(saved.sku, /^MRK-FS-\d\d-031$/);
  const [product] = (await app.db.pg.query(`SELECT * FROM products WHERE id='${id}'`)).rows;
  assert.deepEqual([product.price, product.website_status, product.description_en], [0, 'draft', 'A lovely suit.']);
  let images = (await app.db.pg.query('SELECT * FROM product_images ORDER BY sort_order')).rows;
  assert.deepEqual(images.map(i => i.sort_order), [100, 101, 102, 104, 105]);
  assert.ok(images.every(i => i.show_on_website) && images[0].is_primary);
  assert.deepEqual([images[0].variants['960'].width, images[0].variants['960'].height], [540, 960]);
  const writes = app.writes.length;
  await saveStock(id, store, app.api);
  assert.equal(app.writes.length, writes, 'saving again changes nothing');

  await finalizeLocal(id, store);
  assert.deepEqual((await readdir(dir)).sort(), ['01-front.jpg', '02-side.jpg', '03-neckline.jpg', '05-bottom.jpg', '06-sleeves.jpg', 'originals', 'versions.json']);

  // A finished photo changes: Stock hides the old one and the folder is updated.
  await addFeedback(id, 'side', 'Closer.', store);
  await assert.rejects(() => finishShoot(id, store, app.api, { noVideos:true }), /Not every photo is approved/);
  const redo = await make(store, id); await approveVersion(id, 'side', redo.newest, store);
  await assert.rejects(() => finishShoot(id, store, app.api, { noVideos:true }), /side photo is missing or out of date/);
  await saveStock(id, store, app.api);
  images = (await app.db.pg.query('SELECT id, show_on_website FROM product_images')).rows;
  assert.equal(images.find(i => i.id === side.newest).show_on_website, false);
  assert.equal(images.find(i => i.id === redo.newest).show_on_website, true);
  assert.deepEqual((await finalizeLocal(id, store)).changed, ['02-side.jpg']);

  // Finish refuses until the videos are there, then keeps only what the owner asked for.
  await assert.rejects(() => finishShoot(id, store, app.api), /no videos yet/);
  await mkdir(path.join(dir, 'videos')); await mkdir(path.join(dir, 'email-to-mama')); await mkdir(path.join(process.env.MERAKI_ASSIST_OUTPUT, intakeId(name)));
  const put = (f, text) => writeFile(path.join(dir, f), text);
  await put('videos/test-rose-editorial-cuts.mp4', 'video'); await put('videos/garment.txt', 'x'); await put('videos/test-rose-editorial-cuts.prompt.txt', 'x');
  await put('videos/videos.json', JSON.stringify({ videos:[{ file:'test-rose-editorial-cuts.mp4' }, { file:'gone.mp4' }] }));
  await assert.rejects(() => finishShoot(id, store, app.api), /missing: gone\.mp4/);
  await put('videos/videos.json', JSON.stringify({ videos:[{ file:'test-rose-editorial-cuts.mp4' }] }));
  await put('07-mama-original.png', 'mama'); await put('shoot-notes.txt', 'x'); await put('email-to-mama/clip.mp4', 'video'); await put('email-to-mama/unique.jpg', 'only here');
  assert.ok((await finishShoot(id, store, app.api, { dryRun:true, noPrice:true })).wouldDelete.length);
  assert.ok(await there(store.dir(id)), 'a dry run deletes nothing');
  const missing = [...app.uploads.keys()].find(k => k.includes(front.newest) && k.endsWith('master.webp')), size = app.uploads.get(missing);
  app.uploads.delete(missing);
  await assert.rejects(() => finishShoot(id, store, app.api), /front does not load/);
  assert.ok(await there(store.dir(id)));
  app.uploads.set(missing, size);
  await assert.rejects(() => finishShoot(id, store, app.api), /no price in Stock/);
  assert.ok(await there(store.dir(id)));
  // Mama's price and the fabric go to Stock, and other details stay.
  await app.db.pg.exec(`UPDATE products SET care = 'Dry clean only' WHERE id = '${id}'`);
  for (const price of ['0', '-5', '12.50', '$120', 'abc']) await assert.rejects(() => setDetails(id, store, app.api, { price }), /whole US dollars/);
  assert.deepEqual(await setDetails(id, store, app.api, { fabric:'velvet, Chiffon, Velvet' }), { sku:saved.sku, price:0, was:0, fabric:['Velvet', 'Chiffon'], website_status:'draft' });
  assert.equal((await setDetails(id, store, app.api, { price:'120' })).price, 120);
  const [detailed] = (await app.db.pg.query(`SELECT * FROM products WHERE id='${id}'`)).rows;
  assert.deepEqual([detailed.fabric, detailed.garment_details], ['Velvet, Chiffon', { care:{ values:['Dry clean only'], show:true }, fabric:{ values:['Velvet', 'Chiffon'], show:true } }]);
  await app.db.pg.exec(`UPDATE products SET website_status = 'published' WHERE id = '${id}'`);
  await assert.rejects(() => setDetails(id, store, app.api, { price:'90' }), /already on the website/);
  await app.db.pg.exec(`UPDATE products SET website_status = 'draft' WHERE id = '${id}'`);
  await put('videos/back-reference.jpg', 'private');
  const done = await finishShoot(id, store, app.api);
  assert.deepEqual(done.keptButUnrecognised, ['email-to-mama']);
  assert.deepEqual((await readdir(dir)).sort(), ['01-front.jpg', '02-side.jpg', '03-neckline.jpg', '05-bottom.jpg', '06-sleeves.jpg', '07-mama-original.png', 'email-to-mama', 'originals', 'videos']);
  assert.deepEqual(await readdir(path.join(dir, 'videos')), ['test-rose-editorial-cuts.mp4']);
  assert.deepEqual(await readdir(path.join(dir, 'email-to-mama')), ['unique.jpg']);
  assert.deepEqual(await readdir(process.env.MERAKI_ASSIST_OUTPUT), ['history.json']);
  assert.equal((await store.history())[0].sku, saved.sku);
});

test('the model look rotates across finished and running shoots', async () => {
  const { store } = setup();
  const before = await store.lastSettings();
  const { id, settings } = await createShoot('Rotation', await outfit('Rotation'), store, look);
  assert.notDeepEqual([settings.complexion, settings.hair], [before.complexion, before.hair]);
  await store.cancel(id);
  assert.equal((await store.list()).length, 0);
  await assert.rejects(() => store.retry(id), /cancelled/);
});

test('photos for an existing Stock item are added hidden and nothing else about it changes', async t => {
  const { store } = setup(), app = await fakeApp(t), pid = '00000000-0000-4000-8000-00000000000b', hero = '00000000-0000-4000-8000-00000000000c';
  await app.db.pg.exec(`INSERT INTO products (id, sku, name, description_en, price, website_status) VALUES ('${pid}', 'MRK-FS-26-001', 'Peach', 'Hers', 90, 'published');
    INSERT INTO product_images (id, product_id, is_primary, show_on_website, sort_order, public_url) VALUES ('${hero}', '${pid}', true, true, 0, 'https://app.test/old')`);
  await assert.rejects(() => findProduct(app.api, 'nope'), /no item with SKU/);
  const { id } = await createShoot('Peach', await outfit('Peach'), store, { ...look, product:await findProduct(app.api, 'MRK-FS-26-001') });
  await complete(store, id);
  assert.ok((await saveStock(id, store, app.api)).verified);
  assert.ok(app.writes.every(w => w.table === 'product_images' && w.action === 'insert' && w.data.show_on_website === false && w.data.is_primary === false));
  assert.equal((await app.db.pg.query('SELECT * FROM products')).rows.length, 1);
  await store.cancel(id);
});

test('a duplicate Stock name is refused, and an interrupted save continues', async t => {
  const { store } = setup(), app = await fakeApp(t);
  const { id } = await createShoot('Twin', await outfit('Twin'), store, look);
  await complete(store, id);
  await app.db.pg.exec(`INSERT INTO products (id, sku, name) VALUES ('00000000-0000-4000-8000-00000000000d', 'X-1', 'twin ')`);
  await assert.rejects(() => saveStock(id, store, app.api), /Stock already has "Twin"/);
  await app.db.pg.exec(`DELETE FROM products`);
  let left = 4;
  const flaky = async (route, b) => { if (route === '/api/storage' && !left--) throw new Error('offline'); return app.api(route, b); };
  await assert.rejects(() => saveStock(id, store, flaky), /offline/);
  assert.ok((await saveStock(id, store, app.api)).verified);
  assert.equal((await app.db.pg.query('SELECT * FROM products')).rows.length, 1);
  await store.cancel(id);
});

test('a stuck photo is retried once with a new revision, and a missing webhook never loses a change', async () => {
  const { store, woken } = setup();
  const { id } = await createShoot('Stuck', await outfit('Stuck'), store, look);
  const at = Date.now() + STUCK_RETRY_AFTER + 1000;
  assert.equal((await checkStuck(store, at)).retried, 1);
  assert.equal((await checkStuck(store, at + 60_000)).retried, 0);
  assert.deepEqual(woken, [[id, 0], [id, 1]]);
  assert.match((await createStore().retry(id)).generator, /failed: Webhook is not set up/);
  assert.equal((await store.get(id)).revision, 2);
  await store.cancel(id);
});

test('changes made at the same moment are all kept', async () => {
  const { store } = setup();
  const { id } = await createShoot('Busy', await outfit('Busy'), store, look);
  await Promise.all(Array.from({ length:8 }, (_, i) => addFeedback(id, 'front', `note ${i}`, store)));
  const job = await store.get(id);
  assert.equal(job.state.shots[0].feedback.length, 8);
  assert.equal(job.revision, 8);
  await store.cancel(id);
});
