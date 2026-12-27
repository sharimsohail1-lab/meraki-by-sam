import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The App's icons, cut from the Tabler set. The full set has about 5,000 icons and weighs
// nearly 1 MB. Run this after using an icon the App hasn't used before: `npm run icons`.
// It needs `uvx` (Python's fonttools) and the internet. The App itself needs neither.
const SOURCE = 'https://cdn.jsdelivr.net/npm/@tabler/icons-webfont@2.47.0/';
const file = name => fileURLToPath(new URL(`../${name}`, import.meta.url));

// Whole names (`ti-check`), and the ones chosen in place (`ti-${on ? 'eye' : 'eye-off'}`).
export function usedIcons(html) {
  const names = [...html.matchAll(/(?<![a-z0-9])ti-([a-z0-9-]*[a-z0-9])/g)].map(m => m[1]);
  for (const [, choice] of html.matchAll(/ti-\$\{([^}]*)\}/g)) names.push(...[...choice.matchAll(/'([a-z0-9-]+)'/g)].map(m => m[1]));
  return [...new Set(names)].sort();
}
export const iconVersion = css => createHash('sha256').update(css).digest('hex').slice(0, 8);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const get = async name => { const r = await fetch(SOURCE + name); if (!r.ok) throw new Error(`${name}: ${r.status}`); return Buffer.from(await r.arrayBuffer()); };
  const html = await readFile(file('index.html'), 'utf8');
  const codes = new Map([...(await get('tabler-icons.min.css')).toString().matchAll(/\.ti-([a-z0-9-]+):before\{content:"\\([0-9a-f]+)"\}/g)].map(m => [m[1], m[2]]));
  const icons = usedIcons(html), unknown = icons.filter(i => !codes.has(i));
  if (unknown.length) throw new Error('Not in Tabler 2.47.0: ' + unknown.join(', '));

  const dir = await mkdtemp(path.join(tmpdir(), 'icons-'));
  try {
    await writeFile(path.join(dir, 'full.woff2'), await get('fonts/tabler-icons.woff2'));
    execFileSync('uvx', ['--from', 'fonttools[woff]==4.59.0', 'pyftsubset', path.join(dir, 'full.woff2'), `--unicodes=${icons.map(i => codes.get(i)).join(',')}`,
      '--flavor=woff2', '--drop-tables+=GSUB,GPOS,GDEF', `--output-file=${path.join(dir, 'icons.woff2')}`], { stdio: 'inherit' });
    const font = (await readFile(path.join(dir, 'icons.woff2'))).toString('base64');
    const css = `/* Made by scripts/icon-font.mjs. Don't edit. Tabler Icons 2.47.0, MIT License, https://tabler.io */
@font-face{font-family:"tabler-icons";font-style:normal;font-weight:400;src:url("data:font/woff2;base64,${font}") format("woff2")}
.ti{font-family:"tabler-icons" !important;speak:none;font-style:normal;font-weight:normal;font-variant:normal;text-transform:none;line-height:1;-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale}
${icons.map(i => `.ti-${i}:before{content:"\\${codes.get(i)}"}`).join('\n')}
`;
    await writeFile(file('assets/icons.css'), css);
    // The address changes with the content, so a phone can keep the file and still get a new one.
    await writeFile(file('index.html'), html.replace(/<link rel="stylesheet" href="[^"]*(?:tabler-icons\.min|\/icons)\.css[^"]*">/, `<link rel="stylesheet" href="/assets/icons.css?v=${iconVersion(css)}">`));
    console.log(`${icons.length} icons, ${Math.round(css.length / 1024)} KB`);
  } finally { await rm(dir, { recursive: true, force: true }); }
}
