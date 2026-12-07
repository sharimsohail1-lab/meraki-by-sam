import assert from 'node:assert/strict';
import { reviewBatch, captionFor, companionIntro } from '../scripts/whatsapp-review.mjs';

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
