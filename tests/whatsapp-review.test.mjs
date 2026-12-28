import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
process.env.MERAKI_ASSIST_OUTPUT = process.env.HOME = await mkdtemp(path.join(os.tmpdir(), 'wa-test-'));
const { reviewBatch, captionFor, companionIntro, priceQuestion, intakeId, intakeDone, readLog, lookQuestion, LOOK_CHOICES, activeLogs, logStates, nextWhatsAppCheck } = await import('../scripts/whatsapp-review.mjs');
const { nextModelLook, MODEL_ROTATION, stuckChecks, STUCK_RETRY_AFTER, STUCK_ALERT_AFTER } = await import('../scripts/photoshoot-assist.mjs');
const { LOOK_OPTIONS, shotPrompt, newState } = await import('../lib/photoshoot-core.mjs');

const v = id => ({ id, image:{ url:'x' } });
const shots = (o = {}) => ['front','side','neckline','back','bottom','sleeves'].map(key => ({ key, status:'pending', versions:[], accepted_id:'', ...(o[key] || {}) }));
const empty = { sent:[], texts:[] };
const job = { name:'Rose', state:{ shots:shots() } };

assert.equal(reviewBatch(job, empty).items.length, 0, 'nothing to send before the front exists');

job.state.shots = shots({ front:{ status:'needs_review', versions:[v('f1')] } });
let batch = reviewBatch(job, empty);
assert.deepEqual(batch.items.map(i => i.version.id), ['f1']);
assert.match(captionFor(job, batch.items[0], empty).text, /السلام علیکم امی/);

const sentF1 = { sent:[{ shot:'front', versionId:'f1' }], texts:[] };
assert.equal(reviewBatch(job, sentF1).items.length, 0, 'a logged photo is never resent');

job.state.shots = shots({ front:{ status:'needs_review', versions:[v('f1'), v('f2')] } });
batch = reviewBatch(job, sentF1);
assert.equal(batch.items[0].number, 2);
assert.match(captionFor(job, batch.items[0], sentF1).text, /دوبارہ/, 'a redo uses the revision wording');

job.state.shots = shots({ front:{ status:'needs_review', versions:[v('f2')], accepted_id:'f2' }, side:{ status:'needs_review', versions:[v('s1')] } });
assert.equal(reviewBatch(job, sentF1).items.length, 0, 'companions wait for the full set');

job.state.shots = shots({ front:{ status:'needs_review', versions:[v('f2')], accepted_id:'f2' },
  ...Object.fromEntries(['side','neckline','back','bottom','sleeves'].map(k => [k, { status:'needs_review', versions:[v(`${k}1`)] }])) });
batch = reviewBatch(job, sentF1);
assert.equal(batch.items.length, 5);
assert.ok(captionFor(job, batch.items[0], sentF1).text.startsWith('2۔'), 'companions are numbered 2–6');
assert.match(companionIntro(job, sentF1), /باقی تصویریں/);

job.state.cancelled = true;
assert.equal(reviewBatch(job, sentF1).stage, 'cancelled');
console.log('whatsapp review tests passed');

// Intake and model rotation.
assert.equal(intakeId('Lavender Rose'), 'intake-lavender-rose');
assert.equal(intakeId('../Évening Gold!'), 'intake-vening-gold');
for (const [key, value] of Object.values(LOOK_CHOICES)) assert.ok(LOOK_OPTIONS[key].includes(value), `${value} is a Photo Studio option`);
assert.match(priceQuestion('Rose'), /Rose[\s\S]*قیمت[\s\S]*ڈالر/);
assert.match(lookQuestion('Rose'), /۱۔ اسٹوڈیو[\s\S]*۷۔ ہلکا اور روشن/);
assert.deepEqual(nextModelLook({ complexion:'Natural choice' }), MODEL_ROTATION[0]);
let look = MODEL_ROTATION[0]; const seen = new Set();
for (let i = 0; i < 4; i++) { seen.add(JSON.stringify(look)); look = nextModelLook(look); }
assert.equal(seen.size, 4, 'rotation covers every complexion and hair combination');
assert.deepEqual(look, MODEL_ROTATION[0]);
for (const m of MODEL_ROTATION) for (const k of ['complexion', 'hair']) assert.ok(LOOK_OPTIONS[k].includes(m[k]));
const st = newState({ references:[], settings:{ hair:'Red-brown', build:'Slim' }, workflow:'assisted' });
assert.match(shotPrompt(st, 'front'), /Build: Slim\. Hair: Red-brown\. Cast a NEW model for every outfit/);

// Logs are watched for 8 hours after our last message, then reported once as unanswered.
const root = process.env.MERAKI_ASSIST_OUTPUT, day = 86_400_000, now = Date.now();
const put = async (id, log) => { await mkdir(path.join(root, id), { recursive:true }); await writeFile(path.join(root, id, 'whatsapp-log.json'), JSON.stringify({ shootId:id, sent:[], texts:[], processedThrough:'', ...log })); };
await put('intake-rose', { texts:[{ msgId:'a', at:new Date(now - 60_000).toISOString() }] });
await put('intake-old', { texts:[{ msgId:'b', at:new Date(now - 9 * 3_600_000).toISOString() }] });
await put('intake-answered', { processedAt:new Date(now - 3_600_000).toISOString(), texts:[{ msgId:'e', at:new Date(now - 10 * 3_600_000).toISOString() }] });
await put('intake-done', { closed:true, texts:[{ msgId:'c', at:new Date(now).toISOString() }] });
await put('not-a-log', { texts:[{ msgId:'d', at:new Date(now).toISOString() }] });
assert.deepEqual((await activeLogs(now)).map(a => a.id), ['intake-rose']);
assert.deepEqual(Object.fromEntries((await logStates(now)).map(l => [l.id, l.state])), { 'intake-answered':'idle', 'intake-old':'expired', 'intake-rose':'active' });

const minute = 60_000;
const review = { state:'active', lastSentAt:now };
assert.equal(nextWhatsAppCheck([review], now - minute), now + 2 * minute);
assert.equal(nextWhatsAppCheck([review], now + 18 * minute), now + 20 * minute);
assert.equal(nextWhatsAppCheck([review], now + 20 * minute), now + 25 * minute);
const followUp = { ...review, lastSentAt:now + 21 * minute };
assert.equal(nextWhatsAppCheck([review, followUp], now + 20 * minute), now + 23 * minute);
assert.equal(nextWhatsAppCheck([{ ...review, state:'expired' }], now), Infinity);

// Closing an intake links it to the shoot without overwriting the shoot's own log.
const shootId = '00000000-0000-4000-8000-000000000001';
await put('intake-fix-test', { processedThrough:'q1', texts:[{ kind:'look', msgId:'q1', at:new Date(now).toISOString() }] });
await put(shootId, { processedThrough:'p9', texts:[{ kind:'photo', msgId:'p9', at:new Date(now).toISOString() }] });
await intakeDone('Fix Test', shootId);
const intake = await readLog('intake-fix-test'), shootLog = await readLog(shootId);
assert.equal(intake.shootId, 'intake-fix-test');
assert.equal(intake.linkedShootId, shootId);
assert.ok(intake.closed);
assert.equal(shootLog.texts.length, 1);
assert.equal(shootLog.processedThrough, 'p9');

// A generate step that never moves is retried once, then reported once.
const waitingJob = { id:'j1', name:'Rose', updated_at:new Date(now).toISOString(),
  state:{ ...newState({ references:[], workflow:'assisted' }) } };
let s1 = stuckChecks([waitingJob], {}, now + minute);
assert.deepEqual([s1.retry, s1.alert], [[], []]);
s1 = stuckChecks([waitingJob], s1.memory, now + STUCK_RETRY_AFTER);
assert.deepEqual(s1.retry, ['j1']);
s1 = stuckChecks([waitingJob], s1.memory, now + STUCK_ALERT_AFTER);
assert.deepEqual([s1.retry, s1.alert.map(a => a.shot)], [[], ['front']]);
s1 = stuckChecks([waitingJob], s1.memory, now + 2 * STUCK_ALERT_AFTER);
assert.deepEqual([s1.retry, s1.alert], [[], []]);
assert.deepEqual(stuckChecks([{ ...waitingJob, updated_at:new Date(now - 2 * day).toISOString() }], {}, now).memory, {});

// Gemini video prompts fill in the outfit and garment, and remakes never reuse a file name.
const { buildPrompt, videoName, STYLES, defaultStyles, geminiProblem } = await import('../scripts/gemini-video.mjs');
const { readFile: readText } = await import('node:fs/promises');
for (const style of Object.keys(STYLES)) {
  const prompt = buildPrompt(await readText(new URL(`../video-prompts/${style}.txt`, import.meta.url), 'utf8'), 'Golden Rose', 'A gold kameez with pink florals and gold cutwork cuffs.');
  assert.ok(!/\{\{/.test(prompt) && prompt.includes('Golden Rose') && prompt.includes('gold cutwork cuffs'));
  assert.equal(STYLES[style].refs.length, 3);
}
assert.throws(() => buildPrompt('{{GARMENT}}', 'X', 'short'));
// Without a finalized back photo, no default video uses one and every prompt forbids showing it.
assert.ok(defaultStyles(true).includes('editorial-cuts'));
for (const style of defaultStyles(false)) assert.ok(!STYLES[style].refs.includes('04-back.jpg'));
const garmentText = 'A gold kameez with pink florals and gold cutwork cuffs.';
assert.doesNotMatch(buildPrompt('{{GARMENT}}', 'X', garmentText), /from behind/);
assert.match(buildPrompt('{{GARMENT}}', 'X', garmentText, 'hidden'), /Never show her from behind/);
assert.match(buildPrompt('{{GARMENT}}', 'X', garmentText, 'reference'), /fourth attached image is a private reference[\s\S]*Never show her from behind/);
// Gemini's own words on Dec 28, when both videos failed, and its normal waiting message.
assert.match(geminiProblem('Gemini said\nI encountered an error doing what you asked. Could you try again?'), /encountered an error/);
assert.match(geminiProblem("I couldn't do that because I'm getting a lot of requests right now. Please try again later."), /lot of requests/);
assert.equal(geminiProblem("I'm generating your video. This could take a few minutes, so check back to see when your video is ready."), '');
assert.equal(videoName('Golden Rose', 'editorial-cuts', []), 'golden-rose-editorial-cuts.mp4');
assert.equal(videoName('Golden Rose', 'editorial-cuts', ['golden-rose-editorial-cuts.mp4']), 'golden-rose-editorial-cuts-v2.mp4');
await rm(root, { recursive:true, force:true });
