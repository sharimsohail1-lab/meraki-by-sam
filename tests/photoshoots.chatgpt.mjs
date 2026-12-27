import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { loadTask, stageInChatGPT } from '../scripts/photoshoot-chatgpt.mjs';

// A stand-in for the ChatGPT composer: file input, contenteditable box, send button
// that enables once text and files are present. It records any send click.
const PAGE = `<!doctype html><form><div id="prompt-textarea" contenteditable="true" role="textbox"></div>
<input type="file" multiple accept="image/*" id="img"><input type="file" multiple id="any">
<button type="button" data-testid="send-button" disabled onclick="window.sent=(window.sent||0)+1">Send</button></form>
<script>const u=()=>{document.querySelector('[data-testid=send-button]').disabled=!(document.getElementById('prompt-textarea').innerText.trim()&&img.files.length)};
document.addEventListener('input',u);img.addEventListener('change',()=>setTimeout(u,200));</script>`;

const root = await mkdtemp(path.join(os.tmpdir(), 'meraki-chatgpt-'));
const server = createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(PAGE); });
await new Promise(r => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;
const exe = process.env.CHROMIUM_PATH || '/usr/bin/chromium';
const proc = spawn(exe, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${path.join(root, 'profile')}`, '--no-first-run', `${origin}/c/old-chat`], { stdio: 'ignore' });
try {
  const dir = path.join(root, 'task');
  await mkdir(dir);
  const names = ['original-1-auto.webp', 'original-2-front.webp', 'accepted-front.webp'];
  for (const n of names) await writeFile(path.join(dir, n), 'x');
  const prompt = 'Create a 9:16 editorial photo of the attached outfit.\nPreserve every embroidery detail.';
  await writeFile(path.join(dir, 'PROMPT.txt'), prompt);
  await writeFile(path.join(dir, 'task.json'), JSON.stringify({ job_id: 'x', revision: 1, shot: 'front', attachments: names }));
  const task = await loadTask(path.join(dir, 'task.json'));

  await writeFile(path.join(dir, 'bad.json'), JSON.stringify({ attachments: ['../secret.webp'] }));
  await assert.rejects(() => loadTask(path.join(dir, 'bad.json')), /unexpected/);
  await assert.rejects(() => stageInChatGPT(task, { cdpUrl: 'http://127.0.0.1:1', origin }), /Could not reach/);

  // Chromium picks a free port and writes it here.
  let port;
  for (let i = 0; i < 50 && !port; i++) { port = (await readFile(path.join(root, 'profile/DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0]; await new Promise(r => setTimeout(r, 200)); }
  const cdpUrl = `http://127.0.0.1:${port}`;
  const result = await stageInChatGPT(task, { cdpUrl, origin, timeout: 5000 });
  assert.equal(result.attached, 3); assert.equal(result.ready, true);

  const browser = await chromium.connectOverCDP(cdpUrl);
  const page = browser.contexts()[0].pages().find(p => p.url().startsWith(origin));
  assert.ok(page, 'the browser and its page survive the staging disconnect');
  assert.equal(new URL(page.url()).pathname, '/', 'a fresh chat is opened');
  assert.deepEqual(await page.evaluate(() => [...document.getElementById('img').files].map(f => f.name)), names);
  assert.equal((await page.locator('#prompt-textarea').innerText()).replace(/\s+/g, ' ').trim(), prompt.replace(/\s+/g, ' '));
  assert.equal(await page.evaluate(() => window.sent || 0), 0, 'never sends');
  await browser.close();
  console.log('PASS: ChatGPT staging attaches task files, fills the prompt in a fresh chat, never sends, and leaves the app running.');
} finally { const exited = new Promise(r => proc.once('exit', r)); proc.kill(); await exited; server.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
