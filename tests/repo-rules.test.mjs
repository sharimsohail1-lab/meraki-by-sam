import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { iconVersion, usedIcons } from '../scripts/icon-font.mjs';

// Rules about the files themselves. Nothing is started.
const root = fileURLToPath(new URL('../', import.meta.url));
const read = file => readFileSync(root + file, 'utf8');
const list = (dir, pattern) => readdirSync(root + dir, { recursive: true }).filter(f => pattern.test(f)).map(f => dir + f).sort();
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();

function checkModule(source, name) {
  const { status, stderr } = spawnSync(process.execPath, ['--input-type=module', '--check', '-'], { input: source, encoding: 'utf8' });
  assert.equal(status, 0, `${name} does not parse:\n${stderr}`);
}

test('every script parses', () => {
  for (const page of ['index.html', 'signup.html', 'photoshoots.html'].filter(f => existsSync(root + f))) {
    const html = read(page);
    for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      if (/\bsrc=/.test(m[1])) continue;
      if (/type="module"/.test(m[1])) { checkModule(m[2], page); continue; }
      const line = html.slice(0, m.index + m[0].indexOf('>') + 1).split('\n').length - 1;
      try { new vm.Script(m[2], { filename: page, lineOffset: line }); }
      catch (error) { assert.fail(`${page} does not parse:\n${error.stack.split('\n').slice(0, 5).join('\n')}`); }
    }
    // The whole page is one scope, where a second function of the same name silently replaces the first.
    const names = [...html.matchAll(/^(?:async )?function (\w+)/gm)].map(m => m[1]);
    assert.deepEqual(names.filter((n, i) => names.indexOf(n) !== i), [], `${page} declares these functions twice`);
  }
  for (const file of [...list('api/', /\.m?js$/), ...list('lib/', /\.m?js$/), ...list('scripts/', /\.m?js$/)]) checkModule(read(file), file);
});

test('api/ fits the Vercel plan and every file in it answers requests', async () => {
  // Vercel deploys each file in api/, except names starting with _ or . and type declarations.
  const functions = list('api/', /\.(m?js|cjs|ts|tsx|py|go|rb)$/).filter(f => !/\/[_.]|\.d\.ts$/.test(f));
  assert.ok(functions.length <= 12, `Vercel allows 12 functions and there are ${functions.length}: ${functions.join(', ')}`);
  for (const file of functions) assert.equal(typeof (await import(root + file)).default, 'function', `${file} must export a default handler`);
  // Vercel refuses the whole deployment when vercel.json names a function that is gone.
  for (const file of Object.keys(JSON.parse(read('vercel.json')).functions)) assert.ok(functions.includes(file), `vercel.json names ${file}, which does not exist`);
});

test('every icon in the App is in its icon file', () => {
  const html = read('index.html'), css = read('assets/icons.css');
  const missing = usedIcons(html).filter(i => !css.includes(`.ti-${i}:before{`));
  assert.deepEqual(missing, [], 'these icons would be blank: run `npm run icons`');
  // Phones keep the file for good, so a changed file needs a new address.
  assert.ok(html.includes(`"/assets/icons.css?v=${iconVersion(css)}"`), 'assets/icons.css changed: run `npm run icons`');
});

// ── Migrations ──────────────────────────────────────────────────────────────
function migrationProblems(name, sql, shipped) {
  const problems = [], number = parseInt(name, 10), last = Math.max(0, ...shipped.map(f => parseInt(f, 10)));
  if (!/^\d{3}_[a-z0-9_]+\.sql$/.test(name)) problems.push('name it like 037_what_it_does.sql');
  if (!(number > last)) problems.push(`number it above ${last}, the last one shipped`);
  const comment = /--[^\n]*|\/\*[\s\S]*?\*\//g, code = sql.replace(comment, ' ');
  if ((sql.match(comment) || []).some(c => c.includes(';'))) problems.push('a comment contains a semicolon, and the runner would cut the file there');
  if ((code.match(/'(?:[^']|'')*'/g) || []).some(s => s.includes(';'))) problems.push('a text value contains a semicolon, and the runner would cut the file there');
  if (/\$\w*\$|\bDO\s+\$|\bCREATE\s+(OR\s+REPLACE\s+)?(FUNCTION|PROCEDURE)\b/i.test(code)) problems.push('DO blocks and function bodies cannot go through the runner');
  if (/PRIMARY\s+KEY\s*\([^)]*,/i.test(code)) problems.push('use an id primary key and a unique index: /api/db finds rows by id only');
  return problems;
}

test('new migrations follow the runner rules, and shipped ones are never edited', () => {
  // On GitHub the checkout is a merge commit or a push to main, so its first parent is main as it was.
  const base = process.env.CHECK_BASE || git('merge-base', 'HEAD', 'origin/main');
  const shipped = git('ls-tree', '--name-only', base, 'migrations/').split('\n').map(f => f.replace('migrations/', ''));
  assert.ok(shipped.length >= 36, 'could not read the shipped migrations');
  assert.equal(git('diff', '--name-only', '--no-renames', '--diff-filter=MDT', base, '--', 'migrations/'), '', 'a shipped migration was changed, and it will never run again: add a new file instead');
  const fresh = readdirSync(`${root}migrations`).filter(f => !shipped.includes(f));
  assert.equal(new Set(fresh.map(f => parseInt(f, 10))).size, fresh.length, 'two new migrations share a number');
  for (const file of fresh) assert.deepEqual(migrationProblems(file, read(`migrations/${file}`), shipped), [], file);
});

// Most changes add no migration, so the rules above are tried on examples too.
test('the migration rules catch each mistake', () => {
  const good = "-- A note, no more\nCREATE TABLE IF NOT EXISTS a (id UUID PRIMARY KEY, note TEXT NOT NULL DEFAULT '');\nCREATE UNIQUE INDEX IF NOT EXISTS a_note ON a(note, id);";
  const found = (sql, name = '037_a.sql') => migrationProblems(name, sql, ['001_x.sql', '036_y.sql']).length;
  assert.equal(found(good), 0);
  for (const bad of [`-- one; two\n${good}`, `/* one; two */ ${good}`, "UPDATE a SET note = 'x; y';", 'DO $$ BEGIN NULL; END $$;', 'CREATE OR REPLACE FUNCTION f() RETURNS int AS $b$ SELECT 1 $b$ LANGUAGE sql;',
    'CREATE TABLE IF NOT EXISTS b (x UUID, y UUID, PRIMARY KEY (x, y));']) assert.equal(found(bad), 1, bad);
  for (const name of ['036_a.sql', '012_a.sql', '37_a.sql', 'new.sql']) assert.ok(found(good, name), name);
});
