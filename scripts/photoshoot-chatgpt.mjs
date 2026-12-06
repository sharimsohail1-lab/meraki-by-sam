import { spawn } from 'node:child_process';
import { readFile, access } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';

// Fills a ChatGPT message in the owner's signed-in desktop app and stops before sending.
// The owner presses Enter. Nothing here submits, downloads, or reads ChatGPT output.
const COMPOSER = '#prompt-textarea, div[contenteditable="true"][role="textbox"], div.ProseMirror[contenteditable="true"]';
const NAME = /^[a-z0-9-]+\.webp$/;

export async function loadTask(taskPath) {
  const dir = path.dirname(path.resolve(taskPath));
  const manifest = JSON.parse(await readFile(taskPath, 'utf8'));
  if (!Array.isArray(manifest.attachments) || !manifest.attachments.length || !manifest.attachments.every(n => NAME.test(n))) throw new Error('Task attachments are missing or unexpected. Prepare the shoot again.');
  const files = manifest.attachments.map(n => path.join(dir, n));
  for (const f of files) { try { await access(f); } catch { throw new Error(`Missing ${path.basename(f)}. Prepare the shoot again.`); } }
  return { manifest, files, prompt: await readFile(path.join(dir, 'PROMPT.txt'), 'utf8') };
}

export async function stageInChatGPT({ files, prompt }, { cdpUrl = 'http://127.0.0.1:9333', origin = 'https://chatgpt.com', timeout = 120_000 } = {}) {
  let browser;
  try { browser = await chromium.connectOverCDP(cdpUrl, { timeout: 10_000 }); }
  catch { throw new Error('Could not reach the ChatGPT desktop app. Restart it once after enabling ~/.config/codex-flags.conf (see PHOTOSHOOTS.md).'); }
  try {
    const pages = browser.contexts().flatMap(c => c.pages());
    const host = new URL(origin).host;
    const page = pages.find(p => { try { return new URL(p.url()).host === host; } catch { return false; } });
    if (!page) throw new Error('No ChatGPT chat is open in the desktop app. Open a ChatGPT chat there and try again.');
    // A fresh chat keeps the previous shot's conversation out of this one.
    await page.goto(new URL('/', origin).href, { waitUntil: 'domcontentloaded' });
    const composer = page.locator(COMPOSER).first();
    try { await composer.waitFor({ state: 'visible', timeout: 30_000 }); }
    catch { throw new Error('ChatGPT message box not found. Sign in to ChatGPT in the desktop app, or the page layout changed.'); }
    const input = page.locator('input[type="file"][multiple]:not([accept]), input[type="file"][multiple][accept*="image"], input[type="file"]:not([accept]), input[type="file"][accept*="image"]').first();
    if (!await input.count()) throw new Error('ChatGPT attachment control not found. The page layout may have changed; nothing was attached.');
    await input.setInputFiles(files);
    await composer.click();
    await page.keyboard.press('Control+A'); await page.keyboard.press('Backspace');
    await page.keyboard.insertText(prompt);
    const typed = (await composer.innerText()).replace(/\s+/g, ' ');
    if (!typed.includes(prompt.slice(0, 60).replace(/\s+/g, ' '))) throw new Error('The prompt did not fill correctly. Nothing was sent; clear the message box and try again.');
    let ready = true;
    try { await page.locator('[data-testid="send-button"]:not([disabled])').waitFor({ timeout }); } catch { ready = false; }
    await page.bringToFront();
    const focus = spawn('hyprctl', ['dispatch', 'focuswindow', 'class:chatgpt'], { stdio: 'ignore' }); focus.on('error', () => {});
    return { attached: files.length, ready, message: ready
      ? 'Prompt and photos are in ChatGPT. Check them and press Enter yourself.'
      : 'Prompt is in ChatGPT, but uploads have not finished. Wait until the photos finish loading, then press Enter yourself.' };
  } finally { await browser.close().catch(() => {}); }
}
