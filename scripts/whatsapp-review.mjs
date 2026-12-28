import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile, rename, readdir, open as openFile, stat as statFile } from 'node:fs/promises';
import { unlinkSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { createStore } from './shoot-store.mjs';

// The photo shoots' review channel. Only the single verified one-to-one chat in
// whatsapp-recipient.json is ever opened, read or messaged. See PHOTO_WORKFLOW.md.
const HOME = os.homedir();
const PORT = Number(process.env.MERAKI_WA_PORT || 9334);
const PROFILE = process.env.MERAKI_WA_PROFILE || path.join(HOME, '.config/meraki-whatsapp-chrome');
// Owner rule: Mama US is the only WhatsApp recipient. The allowlist is root-owned and is not
// configurable, so changing who can be messaged requires the owner's sudo password.
export const RECIPIENT = '/etc/meraki-photo-studio/whatsapp-recipient.json';
const ROOT = process.env.MERAKI_ASSIST_OUTPUT || path.join(HOME, '.local/share/meraki-photo-studio');
const IMAGES = process.env.MERAKI_IMAGES_DIR || path.join(HOME, 'Meraki/images');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A review log belongs to a shoot, or to an outfit's intake question before its shoot exists.
const LOG_ID = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|intake-[a-z0-9-]{1,60})$/i;
export const intakeId = outfit => `intake-${outfit.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60)}`;
const REPLY_HOOK = path.join(HOME, '.config/meraki-photo-studio/reply-webhook.url');
const NO_REPLY_HOOK = path.join(HOME, '.config/meraki-photo-studio/no-reply-webhook.url');
export const CHECK_EVERY = 5 * 60_000, GIVE_UP_AFTER = 8 * 3_600_000;
const FAST_CHECK_EVERY = 2 * 60_000, FAST_CHECK_WINDOW = 20 * 60_000;
const LOG_SCAN_EVERY = 10_000;

export const SHOT_URDU = { front:'سامنے والی تصویر', side:'سائیڈ', neckline:'گلا اور کڑھائی', back:'پیچھے والی تصویر', bottom:'نیچے کا حصہ', sleeves:'آستین' };

export function reviewBatch(job, log) {
  const sent = new Set(log.sent.map(s => s.versionId));
  const [front, ...rest] = job.state.shots;
  const item = shot => ({ shot:shot.key, version:shot.versions.at(-1), number:shot.versions.length, index:job.state.shots.indexOf(shot) + 1 });
  if (job.state.cancelled) return { stage:'cancelled', items:[] };
  if (!front.accepted_id) {
    if (front.status !== 'needs_review' || !front.versions.length) return { stage:'front', items:[], waiting:'front photo is not ready yet' };
    return { stage:'front', items:sent.has(front.versions.at(-1).id) ? [] : [item(front)] };
  }
  const open = rest.filter(s => s.status !== 'skipped' && !s.accepted_id);
  if (!open.length) return { stage:'done', items:[] };
  if (open.some(s => s.status !== 'needs_review' || !s.versions.length)) return { stage:'companions', items:[], waiting:'remaining photos are still being made' };
  return { stage:'companions', items:open.filter(s => !sent.has(s.versions.at(-1).id)).map(item) };
}

export function captionFor(job, it, log) {
  const tag = `${job.name} · ${SHOT_URDU[it.shot]} (ورژن ${it.number})`;
  if (it.shot !== 'front') return { tag, text:`${it.index}۔ ${tag}` };
  const first = !log.sent.some(s => s.shot === 'front');
  return { tag, text:first
    ? `السلام علیکم امی! یہ ${job.name} کی سامنے والی تصویر ہے (ورژن ${it.number})۔ دیکھ کر بتائیں کیا اچھا لگ رہا ہے اور کیا بدلنا ہے۔ اگر یہ تصویر بالکل ٹھیک ہے تو بس «منظور» لکھ دیں۔`
    : `امی، آپ کی بات کے مطابق ${job.name} کی سامنے والی تصویر دوبارہ بنائی ہے (ورژن ${it.number})۔ دیکھ کر بتائیں کیا اب ٹھیک ہے یا اور کیا بدلنا ہے۔ اگر بالکل ٹھیک ہے تو «منظور» لکھ دیں۔` };
}

export function companionIntro(job, log) {
  if (log.sent.some(s => s.shot !== 'front')) return `امی، ${job.name} کی تصویریں آپ کی باتوں کے مطابق ٹھیک کر دی ہیں۔ نمبر کے ساتھ بتائیں کیا اب ٹھیک ہیں، یا سب ٹھیک ہوں تو «سب منظور» لکھ دیں۔`;
  return `امی، سامنے والی تصویر کے مطابق ${job.name} کی باقی تصویریں یہ ہیں۔ ہر تصویر کے نمبر کے ساتھ بتائیں کیا بدلنا ہے، یا سب ٹھیک ہوں تو «سب منظور» لکھ دیں۔`;
}

// Numbered so a reply like «2 6» is unambiguous. Values are Photo Studio's LOOK_OPTIONS.
export const LOOK_CHOICES = { 1:['background','Studio'], 2:['background','Elegant house'], 3:['background','Courtyard'], 4:['background','Garden'], 5:['mood','Dark & sophisticated'], 6:['mood','Warm & elegant'], 7:['mood','Light & airy'] };
export function lookQuestion(outfit) {
  return `السلام علیکم امی! ${outfit} کی تصویروں کے لیے کون سا بیک گراؤنڈ اور ماحول چاہیے؟\nبیک گراؤنڈ: ۱۔ اسٹوڈیو  ۲۔ خوبصورت گھر  ۳۔ صحن  ۴۔ باغ\nماحول: ۵۔ گہرا اور نفیس  ۶۔ گرم اور دلکش  ۷۔ ہلکا اور روشن\nمثلاً «۲ اور ۶» لکھ دیں، یا اپنے الفاظ میں بتا دیں۔`;
}
// Sent once Mama approves the front, before the other photos are made, so late feedback comes in now.
export function frontCheck(job) {
  return `شکریہ امی! ${job.name} کی باقی تصویریں بنانے سے پہلے ایک بار دیکھ لیں: کیا ڈیزائن، جوتے اور لمبائی بالکل ٹھیک ہیں؟ کچھ اور بدلنا ہو تو بتا دیں، ورنہ «ٹھیک ہے» لکھ دیں۔`;
}

// Sent once the videos are out, before the shoot is finished. Stock prices are whole US dollars.
export function priceQuestion(outfit) {
  return `امی، ${outfit} کی تصویریں اور ویڈیوز مکمل ہو گئی ہیں۔ اس سوٹ کی قیمت کتنے ڈالر رکھنی ہے؟`;
}

const logPath = id => path.join(ROOT, id, 'whatsapp-log.json');
export async function readLog(id) {
  try { return JSON.parse(await readFile(logPath(id), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return { shootId:id, sent:[], texts:[], processedThrough:'' }; }
}
async function saveLog(log) {
  await mkdir(path.dirname(logPath(log.shootId)), { recursive:true, mode:0o700 });
  const temp = `${logPath(log.shootId)}.tmp`;
  await writeFile(temp, JSON.stringify(log, null, 2), { mode:0o600 });
  await rename(temp, logPath(log.shootId));
}

const portOpen = () => new Promise(resolve => { const s = net.connect(PORT, '127.0.0.1'); s.once('connect', () => { s.end(); resolve(true); }); s.once('error', () => resolve(false)); });
export async function ensureBrowser() {
  if (await portOpen()) return;
  const child = spawn(process.env.MERAKI_WA_CHROME || 'google-chrome-stable', [`--user-data-dir=${PROFILE}`, '--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${PORT}`, '--no-first-run', '--no-default-browser-check', '--new-window', 'https://web.whatsapp.com'], { detached:true, stdio:'ignore' });
  child.unref();
  for (let i = 0; i < 30; i++) { if (await portOpen()) return; await new Promise(r => setTimeout(r, 1000)); }
  throw new Error('The Meraki WhatsApp browser did not start. Is the laptop awake and logged in?');
}

// One WhatsApp operation at a time: the watcher, the Codex task and outfit chats share one tab.
const LOCK = path.join(ROOT, 'whatsapp.lock');
let locked = false;
async function lock() {
  if (locked) return;
  await mkdir(ROOT, { recursive:true, mode:0o700 });
  for (let i = 0; i < 180; i++) {
    try { const f = await openFile(LOCK, 'wx'); await f.writeFile(String(process.pid)); await f.close(); locked = true; process.once('exit', releaseLock); return; }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const pid = Number(await readFile(LOCK, 'utf8').catch(() => 0));
    let alive = false; try { process.kill(pid, 0); alive = true; } catch {}
    const age = Date.now() - ((await statFile(LOCK).catch(() => null))?.mtimeMs || 0);
    if (!alive || age > 5 * 60_000) { try { unlinkSync(LOCK); } catch {} continue; }
    await new Promise(r => setTimeout(r, 1000));
  }
  throw new Error('Another WhatsApp step has been running for 3 minutes. Try again shortly.');
}
export function releaseLock() { if (locked) { try { unlinkSync(LOCK); } catch {} locked = false; } }

async function whatsapp() {
  await lock();
  await ensureBrowser();
  const { chromium } = await import('playwright');
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`, { timeout:20_000 });
  const context = browser.contexts()[0];
  const pages = context.pages().filter(p => p.url().startsWith('https://web.whatsapp.com'));
  if (pages.length > 1) throw new Error('More than one WhatsApp tab is open in the Meraki profile. Close the extras and retry.');
  const page = pages[0] || await context.newPage();
  if (!pages.length) await page.goto('https://web.whatsapp.com');
  try { await page.waitForSelector('#pane-side', { timeout:45_000 }); }
  catch { throw new Error('WhatsApp is not linked in the Meraki profile. Run: node scripts/whatsapp-review.mjs link <file with your phone number>'); }
  return { browser, page };
}

export async function recipient(file = RECIPIENT) {
  const { stat } = await import('node:fs/promises');
  for (const p of [file, path.dirname(file)]) {
    let s; try { s = await stat(p); } catch { throw new Error(`The WhatsApp allowlist ${file} is missing. Only the owner can create it with sudo. Nothing was read or sent.`); }
    if (s.uid !== 0 || (s.mode & 0o022)) throw new Error(`${p} must be owned by root and not writable by others. Nothing was read or sent.`);
  }
  const r = JSON.parse(await readFile(file, 'utf8'));
  if (!r.displayName || !/^\+\d{10,15}$/.test(r.phone || '')) throw new Error('The verified recipient file is incomplete. Stop and re-verify the chat with the owner.');
  return r;
}

// Opens the chat straight from the root-owned number (no name search, so no other chat is
// touched), then fails closed unless it is a one-to-one contact with that exact number.
export async function openVerifiedChat(page) {
  const r = await recipient();
  await page.goto(`https://web.whatsapp.com/send?phone=${r.phone.slice(1)}`);
  const title = page.locator('[data-testid="conversation-info-header-chat-title"]');
  try { await title.waitFor({ timeout:60_000 }); }
  catch { throw new Error('Could not open the verified chat (WhatsApp may be unlinked or still loading). Nothing was read or sent.'); }
  await page.waitForTimeout(1500);
  if ((await title.textContent()) !== r.displayName) throw new Error('The chat for the verified number has a different name. Stopping. Nothing was read or sent.');
  await page.locator('[data-testid="conversation-info-header-button"]').click({ timeout:10_000 });
  await page.waitForTimeout(2000);
  // The panel lists other numbers further down (groups in common), so read only the
  // number directly under the contact's name at the top of the Contact info drawer.
  const info = await page.evaluate(name => {
    const leaves = el => [...el.querySelectorAll('span,div,h1,h2')].filter(e => !e.children.length);
    const heading = leaves(document).find(e => e.textContent.trim() === 'Contact info');
    if (!heading) return { group:leaves(document).some(e => e.textContent.trim() === 'Group info') };
    let drawer = heading;
    while (drawer && !(drawer.innerText.includes(name) && drawer.innerText.length > 200)) drawer = drawer.parentElement;
    const text = drawer ? leaves(drawer).map(e => e.textContent.trim()).filter(Boolean) : [];
    const at = text.indexOf(name);
    return { group:false, phone:at >= 0 && /^\+\d[\d\s\-()]{7,}$/.test(text[at + 1] || '') ? text[at + 1] : '' };
  }, r.displayName);
  await page.keyboard.press('Escape');
  if (info.group || !info.phone || `+${info.phone.replace(/\D/g, '')}` !== r.phone) throw new Error('The chat no longer matches the verified number. Stopping. Nothing was read or sent.');
  return r;
}

async function assertStillMama(page, r) {
  if ((await page.locator('[data-testid="conversation-info-header-chat-title"]').textContent()) !== r.displayName) throw new Error('The open chat changed before sending. Stopping.');
}

// Messages currently loaded in the verified chat, oldest first. WhatsApp no longer marks
// direction with classes, so it comes from the sender name in data-pre-plain-text, else the
// bubble tail, else the surrounding message group (consecutive bubbles share a sender).
export async function readMessages(page, name) {
  name ||= (await recipient()).displayName;
  const rows = await page.evaluate(name => [...document.querySelectorAll('#main [data-id]')]
    .filter((el, i, all) => !all.some(other => other !== el && other.contains(el)))
    .map(el => {
      const pre = el.querySelector('[data-pre-plain-text]')?.getAttribute('data-pre-plain-text') || '';
      const sender = pre.match(/\]\s*([^:]+):/)?.[1]?.trim() || '';
      const tail = el.querySelector('[data-icon="tail-out"]') ? 'out' : el.querySelector('[data-icon="tail-in"]') ? 'in' : '';
      const quote = el.querySelector('[aria-label="Quoted message"]')?.innerText || '';
      const text = [...el.querySelectorAll('span.selectable-text')].map(s => s.innerText).filter(t => !quote.includes(t)).join('\n');
      return { id:el.getAttribute('data-id'), dir:sender ? (sender === name ? 'in' : 'out') : tail, at:pre.match(/^\[([^\]]+)\]/)?.[1] || '', text, quote, image:!!el.querySelector('img[src^="blob:"]') };
    }), name);
  for (let i = 1; i < rows.length; i++) if (!rows[i].dir) rows[i].dir = rows[i - 1].dir;
  for (let i = rows.length - 2; i >= 0; i--) if (!rows[i].dir) rows[i].dir = rows[i + 1].dir;
  return rows.map(m => ({ ...m, out:m.dir === 'out', in:m.dir === 'in' }));
}

async function loadEarlier(page, rounds) {
  for (let i = 0; i < rounds; i++) {
    await page.locator('#main [data-id]').first().scrollIntoViewIfNeeded().catch(() => {});
    await page.mouse.wheel(0, -4000);
    await page.waitForTimeout(1200);
  }
}

async function waitForOutgoing(page, tag, before) {
  for (let i = 0; i < 60; i++) {
    const found = (await readMessages(page)).filter(m => m.out && m.text.includes(tag) && !before.has(m.id));
    if (found.length) return found.at(-1).id;
    await page.waitForTimeout(1000);
  }
  throw new Error(`Could not confirm that "${tag}" was sent. Check the chat before retrying, so nothing is sent twice.`);
}

async function sendText(page, r, text) {
  await assertStillMama(page, r);
  const before = new Set((await readMessages(page)).map(m => m.id));
  const box = page.locator('#main footer div[contenteditable="true"]').first();
  await box.click();
  await page.keyboard.insertText(text);
  await page.keyboard.press('Enter');
  return waitForOutgoing(page, text.slice(0, 40), before);
}

async function sendImage(page, r, file, caption) {
  await assertStillMama(page, r);
  const before = new Set((await readMessages(page)).map(m => m.id));
  await page.locator('#main footer [title="Attach"], #main footer [aria-label="Attach"]').first().click();
  const chooser = page.waitForEvent('filechooser', { timeout:5_000 }).catch(() => null);
  await page.getByText(/^Photos (&|and) videos$/).first().click({ timeout:5_000 }).catch(() => {});
  const fc = await chooser;
  if (fc) await fc.setFiles(file);
  else await page.locator('input[type="file"][accept*="image"]').first().setInputFiles(file);
  const box = page.locator('div[contenteditable="true"][aria-label*="caption" i], div[contenteditable="true"][aria-placeholder*="caption" i]').first();
  await box.waitFor({ timeout:15_000 });
  await box.click();
  await page.keyboard.insertText(caption);
  await page.keyboard.press('Enter');
  return waitForOutgoing(page, caption.slice(0, 40), before);
}

async function jpegFor(job, version) {
  const dir = path.join(ROOT, job.id, 'whatsapp');
  await mkdir(dir, { recursive:true, mode:0o700 });
  const file = path.join(dir, `${version.id}.jpg`);
  await writeFile(file, await sharp(await readFile(path.join(ROOT, job.id, version.image.files.master))).jpeg({ quality:92 }).toBuffer(), { mode:0o600 });
  return file;
}

export async function sendPending(id, store = createStore()) {
  const job = await store.get(id);
  const log = await readLog(id);
  const batch = reviewBatch(job, log);
  if (!batch.items.length) return { shootId:id, stage:batch.stage, sent:0, waiting:batch.waiting || '' };
  const { page } = await whatsapp();
  const r = await openVerifiedChat(page);
  // A crash after sending but before logging must not resend: check recent captions first.
  const recent = (await readMessages(page)).filter(m => m.out);
  if (batch.stage === 'companions') {
    const intro = companionIntro(job, log);
    if (!recent.some(m => m.text.includes(intro.slice(0, 40)))) {
      log.texts.push({ kind:'intro', text:intro, msgId:await sendText(page, r, intro), at:new Date().toISOString() });
      await saveLog(log);
    }
  }
  let count = 0;
  for (const it of batch.items) {
    const { tag, text } = captionFor(job, it, log);
    const already = recent.find(m => m.text.includes(tag));
    const msgId = already ? already.id : await sendImage(page, r, await jpegFor(job, it.version), text);
    log.sent.push({ shot:it.shot, versionId:it.version.id, number:it.number, tag, msgId, at:new Date().toISOString(), recovered:!!already });
    await saveLog(log);
    if (!already) count++;
  }
  return { shootId:id, stage:batch.stage, sent:count, versions:batch.items.map(i => `${i.shot} v${i.number}`) };
}

// Mama's messages after the most recent photo or question we sent for this shoot.
export async function replies(id) {
  const log = await readLog(id);
  const ours = [...log.sent.map(s => s.msgId), ...log.texts.map(t => t.msgId)].filter(Boolean);
  if (!ours.length) throw new Error('Nothing has been sent to Mama for this shoot yet.');
  const { page } = await whatsapp();
  await openVerifiedChat(page);
  let messages = await readMessages(page);
  for (let i = 0; i < 5 && !messages.some(m => ours.includes(m.id)); i++) { await loadEarlier(page, 1); messages = await readMessages(page); }
  const anchor = messages.findLastIndex(m => ours.includes(m.id));
  if (anchor < 0) throw new Error('Could not find our last message in the loaded chat. Stopping instead of guessing which replies belong to this shoot.');
  const after = messages.slice(anchor + 1).filter(m => m.in);
  const processed = log.processedThrough ? after.findIndex(m => m.id === log.processedThrough) : -1;
  const sentAbout = log.sent.slice(-6).map(s => ({ shot:s.shot, version:s.number, versionId:s.versionId, msgId:s.msgId }));
  return { shootId:id, sentAbout, replies:after.slice(processed + 1).map(({ id:msgId, at, text, quote, image }) => ({ msgId, at, text, quote, image })) };
}

export async function ack(id, msgId) {
  const log = await readLog(id);
  log.processedThrough = msgId; log.processedAt = new Date().toISOString();
  await saveLog(log);
  return { shootId:id, processedThrough:msgId };
}

export async function ask(id, file) {
  const text = (await readFile(file, 'utf8')).trim();
  if (!text || text.length > 600) throw new Error('Write a short question (1–600 characters).');
  const log = await readLog(id);
  const { page } = await whatsapp();
  const r = await openVerifiedChat(page);
  log.texts.push({ kind:'question', text, msgId:await sendText(page, r, text), at:new Date().toISOString() });
  await saveLog(log);
  return { shootId:id, asked:true };
}

async function sendLogged(id, kind, text, extra = {}) {
  const log = await readLog(id);
  const { page } = await whatsapp();
  const r = await openVerifiedChat(page);
  const recent = (await readMessages(page)).filter(m => m.out);
  const already = recent.find(m => m.text.includes(text.slice(0, 60)));
  log.texts.push({ kind, text, msgId:already ? already.id : await sendText(page, r, text), at:new Date().toISOString(), ...extra });
  await saveLog(log);
  return log;
}

// Intake: asks Mama for the background and mood before the shoot (and its first photo) exists.
export async function askLook(outfit) {
  if (!outfit || /[\/\\]|^\./.test(outfit) || outfit.length > 80) throw new Error('Use a plain outfit name.');
  const id = intakeId(outfit), log = await readLog(id);
  if (log.texts.some(t => t.kind === 'look')) return { id, alreadyAsked:true };
  log.outfit = outfit; await saveLog(log);
  await sendLogged(id, 'look', lookQuestion(outfit));
  return { id, asked:true };
}

export async function intakeDone(outfit, shootId) {
  const log = await readLog(intakeId(outfit));
  if (!log.texts.length) throw new Error('No background question was logged for this outfit.');
  // log.shootId is the intake id and names the file saveLog writes. Overwriting it would clobber the shoot's own log.
  Object.assign(log, { closed:true, linkedShootId:shootId });
  await saveLog(log);
  // The shoot's own log starts after her answer, so it is never re-read as photo feedback.
  const shootLog = await readLog(shootId);
  if (!shootLog.processedThrough) { shootLog.processedThrough = log.processedThrough; shootLog.outfit = outfit; await saveLog(shootLog); }
  return { outfit, shootId, intakeClosed:true };
}

export async function confirmFront(id, store = createStore()) {
  const job = await store.get(id);
  const front = job.state.shots.find(s => s.key === 'front');
  const log = await readLog(id);
  if (log.texts.some(t => t.kind === 'front-check' && t.versionId === front.versions.at(-1)?.id)) return { id, alreadyAsked:true };
  await sendLogged(id, 'front-check', frontCheck(job), { versionId:front.versions.at(-1)?.id || '' });
  return { id, asked:true };
}

// The review was closed at finalize, so this opens it again for the watcher to pick up her answer.
export async function askPrice(id, store = createStore()) {
  const job = await store.get(id);
  if ((await readLog(id)).texts.some(t => t.kind === 'price')) return { id, alreadyAsked:true };
  const log = await sendLogged(id, 'price', priceQuestion(job.name));
  Object.assign(log, { outfit:job.name, closed:false });
  await saveLog(log);
  return { id, asked:true };
}

export async function closeLog(id) {
  const log = await readLog(id);
  log.closed = true; await saveLog(log);
  return { id, closed:true };
}

// Logs waiting on Mama: not closed, and our last message (or a resume) is under 8 hours old.
// A log past 8 hours with no handled reply since our last message is "expired".
export async function logStates(now = Date.now()) {
  const ids = (await readdir(ROOT, { withFileTypes:true }).catch(() => [])).filter(d => d.isDirectory() && LOG_ID.test(d.name)).map(d => d.name);
  const out = [];
  for (const id of ids) {
    const log = await readLog(id);
    const lastSent = Math.max(0, ...[...log.sent, ...log.texts].map(x => Date.parse(x.at) || 0));
    const since = Math.max(lastSent, Date.parse(log.resumedAt || '') || 0);
    if (log.closed || !lastSent) continue;
    const answered = (Date.parse(log.processedAt || '') || 0) > lastSent;
    const state = now - since < GIVE_UP_AFTER ? 'active' : answered ? 'idle' : 'expired';
    out.push({ id, state, outfit:log.outfit || '', lastSentAt:lastSent, since, ours:[...log.sent, ...log.texts].map(x => x.msgId).filter(Boolean), processedThrough:log.processedThrough || '' });
  }
  return out;
}
export async function activeLogs(now = Date.now()) {
  return (await logStates(now)).filter(l => l.state === 'active');
}

export async function resume(id) {
  const log = await readLog(id);
  if (!log.sent.length && !log.texts.length) throw new Error('Nothing was sent for this id.');
  Object.assign(log, { resumedAt:new Date().toISOString(), closed:false });
  await saveLog(log);
  return { id, checkingUntil:new Date(Date.now() + GIVE_UP_AFTER).toISOString() };
}

// One look at Mama's chat: her newest message, if it came after something we sent for a waiting log.
export async function poll() {
  const active = await activeLogs();
  if (!active.length) return { active:[] };
  const { page } = await whatsapp();
  await openVerifiedChat(page);
  const messages = await readMessages(page);
  await page.keyboard.press('Escape').catch(() => {});
  const newest = messages.filter(m => m.in).at(-1);
  const at = newest ? messages.indexOf(newest) : -1;
  const lastOurs = messages.findLastIndex(m => active.some(a => a.ours.includes(m.id)));
  const ourLoaded = active.some(a => a.ours.some(id => messages.some(m => m.id === id)));
  const fresh = !!newest && !active.every(a => a.processedThrough === newest.id) && (lastOurs >= 0 ? at > lastOurs : !ourLoaded);
  return { active:active.map(a => a.id), lastSentAt:Math.max(...active.map(a => a.lastSentAt)), newest:fresh ? newest.id : '' };
}

async function trigger(body, hook = REPLY_HOOK) {
  const url = (await readFile(hook, 'utf8').catch(() => '')).trim();
  if (!/^https:\/\//.test(url)) throw new Error(`Webhook is not set up (${hook}).`);
  const r = await fetch(url, { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify(body), signal:AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`Reply webhook answered ${r.status}.`);
}

export function nextWhatsAppCheck(logs, lastCheckedAt) {
  return Math.min(...logs.filter(log => log.state === 'active').map(({ lastSentAt }) => {
    const interval = lastCheckedAt < lastSentAt + FAST_CHECK_WINDOW ? FAST_CHECK_EVERY : CHECK_EVERY;
    return Math.max(lastCheckedAt, lastSentAt) + interval;
  }));
}

export async function watch() {
  const statePath = path.join(ROOT, 'watch-state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8').catch(() => '{}'));
  state.expired ||= {};
  const save = () => writeFile(statePath, JSON.stringify(state, null, 2), { mode:0o600 });
  const self = path.resolve(new URL(import.meta.url).pathname);
  let lastCheckedAt = 0;
  for (;;) {
    try {
      const now = Date.now();
      const logs = await logStates(now);
      const expired = logs.filter(l => l.state === 'expired' && state.expired[l.id] !== l.since);
      const nextCheckAt = nextWhatsAppCheck(logs, lastCheckedAt);
      if (!expired.length && nextCheckAt > now) {
        // Scanning local logs lets a new outgoing message start its fast window while the browser is idle.
        await new Promise(r => setTimeout(r, Math.min(LOG_SCAN_EVERY, nextCheckAt - now)));
        continue;
      }
      for (const l of expired) {
        await trigger({ event:'mama.no_reply', key:`${l.id}:${l.since}`, id:l.id, outfit:l.outfit, lastSentAt:new Date(l.lastSentAt).toISOString() }, NO_REPLY_HOOK);
        state.expired[l.id] = l.since;
        console.log(new Date().toISOString(), 'no reply in 8 hours', l.id);
      }
      if (nextCheckAt > now) { await save(); continue; }
      lastCheckedAt = Date.now();
      const out = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [self, 'poll'], { stdio:['ignore', 'pipe', 'pipe'] });
        let o = '', e = ''; child.stdout.on('data', d => o += d); child.stderr.on('data', d => e += d);
        const t = setTimeout(() => child.kill(), 4 * 60_000);
        child.on('close', code => { clearTimeout(t); code === 0 ? resolve(JSON.parse(o)) : reject(new Error(e.trim() || `poll exited ${code}`)); });
      });
      if (out.newest && out.newest !== state.notified) {
        await trigger({ event:'mama.replied', msgId:out.newest });
        Object.assign(state, { notified:out.newest, problem:'' });
        console.log(new Date().toISOString(), 'handed over reply', out.newest);
      }
    } catch (error) {
      console.error(new Date().toISOString(), error.message);
      // Tell the owner once per distinct problem (for example WhatsApp got unlinked).
      if (state.problem !== error.message) {
        state.problem = error.message;
        await trigger({ event:'whatsapp.problem', msgId:`problem-${Date.now()}`, message:error.message.slice(0, 300) }).catch(e => console.error(e.message));
      }
      await save();
      await new Promise(r => setTimeout(r, CHECK_EVERY));
      continue;
    }
    await save();
  }
}

// A one-off photo or video the owner asks to send. Same verified chat and checks as review sends.
export async function sendFile(file, caption = '') {
  const { stat } = await import('node:fs/promises');
  if (!/\.(jpe?g|png|mp4|mov)$/i.test(file) || (await stat(file)).size > 60_000_000) throw new Error('Send a JPEG, PNG, MP4 or MOV under 60 MB.');
  const { page } = await whatsapp();
  const r = await openVerifiedChat(page);
  const msgId = await sendImage(page, r, file, caption.slice(0, 600));
  return { sent:true, to:r.displayName, msgId };
}

export async function listImages(limit = 20) {
  const { page } = await whatsapp();
  await openVerifiedChat(page);
  let messages = await readMessages(page);
  for (let i = 0; i < 4 && messages.filter(m => m.image && m.in).length < limit; i++) { await loadEarlier(page, 1); messages = await readMessages(page); }
  return messages.filter(m => m.image && m.in).slice(-limit).map(({ id, at, text }) => ({ msgId:id, at, caption:text }));
}

export async function downloadImages(outfit, ids) {
  if (!outfit || /[\/\\]|^\./.test(outfit) || outfit.length > 80) throw new Error('Use a plain outfit name.');
  const dir = path.join(IMAGES, outfit, 'originals');
  await mkdir(dir, { recursive:true });
  const { page } = await whatsapp();
  await openVerifiedChat(page);
  const saved = [];
  for (const [i, msgId] of ids.entries()) {
    const row = page.locator(`#main [data-id="${msgId.replace(/"/g, '')}"]`).first();
    if (!await row.count()) throw new Error(`Message ${msgId} is not loaded in Mama's chat. Run images first.`);
    const known = new Set(await page.$$eval('img[src^="blob:"]', els => els.map(e => e.src)));
    await row.locator('img[src^="blob:"]').first().click();
    await page.waitForTimeout(2500);
    const data = await page.evaluate(async known => {
      const imgs = [...document.querySelectorAll('img[src^="blob:"]')].filter(e => !known.includes(e.src)).sort((a, b) => b.naturalWidth * b.naturalHeight - a.naturalWidth * a.naturalHeight);
      const img = imgs[0] || [...document.querySelectorAll('img[src^="blob:"]')].sort((a, b) => b.naturalWidth * b.naturalHeight - a.naturalWidth * a.naturalHeight)[0];
      const blob = await (await fetch(img.src)).blob();
      const url = await new Promise((resolve, reject) => { const fr = new FileReader(); fr.onload = () => resolve(fr.result); fr.onerror = reject; fr.readAsDataURL(blob); });
      return { b64:url.slice(url.indexOf(',') + 1), w:img.naturalWidth, h:img.naturalHeight };
    }, [...known]).catch(() => null);
    await page.keyboard.press('Escape');
    if (!data) throw new Error(`Could not read the full-size photo for ${msgId}.`);
    const file = path.join(dir, `${String(i + 1).padStart(2, '0')}-original.jpg`);
    await writeFile(file, await sharp(Buffer.from(data.b64, 'base64')).rotate().jpeg({ quality:95 }).toBuffer());
    saved.push({ file, width:data.w, height:data.h, msgId });
  }
  await writeFile(path.join(dir, 'source.json'), JSON.stringify({ from:'WhatsApp (verified recipient)', savedAt:new Date().toISOString(), files:saved.map(s => ({ file:path.basename(s.file), msgId:s.msgId })) }, null, 2));
  return { dir, saved:saved.map(s => ({ file:s.file, size:`${s.width}x${s.height}` })) };
}

// Links the Meraki profile by phone-number code, for when nobody can scan a QR code.
export async function linkCode(phoneFile) {
  let digits = (await readFile(phoneFile, 'utf8')).replace(/\D/g, '');
  if (digits.length === 10) digits = `1${digits}`;
  if (digits.length < 11 || digits.length > 15) throw new Error('That phone number does not look complete. Include the country code.');
  await ensureBrowser();
  const { chromium } = await import('playwright');
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`, { timeout:20_000 });
  const page = browser.contexts()[0].pages().find(p => p.url().startsWith('https://web.whatsapp.com'));
  if (!page) throw new Error('Open web.whatsapp.com in the Meraki profile first.');
  if (await page.$('#pane-side')) return { linked:true };
  await page.reload(); await page.waitForTimeout(5000);
  await page.getByText('Log in with phone number', { exact:false }).last().click({ timeout:10_000 });
  await page.waitForTimeout(2000);
  const input = page.locator('input[aria-label="Type your phone number to log in to WhatsApp"]');
  await input.click(); await page.keyboard.press('Control+A'); await page.keyboard.press('Backspace');
  await input.pressSequentially(`+${digits}`, { delay:40 });
  await page.getByRole('button', { name:'Next' }).click({ timeout:10_000 });
  await page.waitForTimeout(6000);
  const code = await page.evaluate(() => document.querySelector('[data-link-code]')?.getAttribute('data-link-code')?.replace(/,/g, '') || '');
  if (!/^[A-Z0-9]{8}$/.test(code)) throw new Error('WhatsApp did not show a link code. Try again or scan the QR code in the Meraki WhatsApp window.');
  return { code:`${code.slice(0, 4)}-${code.slice(4)}`, steps:'Phone: WhatsApp → Settings → Linked devices → Link a device → Link with phone number instead → enter the code.' };
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const run = async () => {
    if (command === 'browser') { await ensureBrowser(); const { page } = await whatsapp(); return { ready:true, url:page.url().slice(0, 30) }; }
    if (command === 'link' && args.length === 1) return linkCode(args[0]);
    if (command === 'verify') { const { page } = await whatsapp(); const r = await openVerifiedChat(page); return { verified:true, chat:r.displayName, phoneEnding:r.phone.slice(-4) }; }
    if (command === 'images') return listImages(Number(args[0]) || 20);
    if (command === 'send-file' && args.length >= 1 && args.length <= 2) return sendFile(args[0], args[1] || '');
    if (command === 'download' && args.length >= 2) return downloadImages(args[0], args.slice(1));
    if (command === 'send' && UUID.test(args[0] || '')) return sendPending(args[0]);
    if (command === 'ask-look' && args.length === 1) return askLook(args[0]);
    if (command === 'intake-done' && args[0] && UUID.test(args[1] || '')) return intakeDone(args[0], args[1]);
    if (command === 'confirm-front' && UUID.test(args[0] || '')) return confirmFront(args[0]);
    if (command === 'ask-price' && UUID.test(args[0] || '')) return askPrice(args[0]);
    if (command === 'waiting') return { waiting:(await activeLogs()).map(({ id, outfit, lastSentAt }) => ({ id, outfit, lastSentAt:new Date(lastSentAt).toISOString() })) };
    if (command === 'replies' && LOG_ID.test(args[0] || '')) return replies(args[0]);
    if (command === 'ack' && LOG_ID.test(args[0] || '') && args[1]) return ack(args[0], args[1]);
    if (command === 'ask' && LOG_ID.test(args[0] || '') && args[1]) return ask(args[0], args[1]);
    if (command === 'close' && LOG_ID.test(args[0] || '')) return closeLog(args[0]);
    if (command === 'resume' && LOG_ID.test(args[0] || '')) return resume(args[0]);
    if (command === 'poll') return poll();
    if (command === 'watch') return watch();
    console.log('WhatsApp review for Photo Studio (verified Mama US chat only). See PHOTO_WORKFLOW.md.\nbrowser · link <phone-file> · verify · images [n] · send-file <photo|video> [caption] · download <Outfit> <msgId...> · ask-look <Outfit> · intake-done <Outfit> <shoot> · send <shoot> · confirm-front <shoot> · ask-price <shoot> · waiting · replies <id> · ack <id> <msgId> · ask <id> <text-file> · close <id> · resume <id> · watch\n<id> is a shoot ID, or intake-<outfit> before the shoot exists.');
  };
  const result = await run();
  if (result) console.log(JSON.stringify(result, null, 2));
  process.exit(0);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(e => { console.error(e.message); process.exit(1); });
