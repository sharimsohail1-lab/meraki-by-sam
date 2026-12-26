import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// index.html has no build step, so the function is lifted out of the page as it ships.
const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const source = html.match(/^function saleFloorPercent\([\s\S]*?^}/m)?.[0];
assert.ok(source, 'saleFloorPercent not found in index.html');
const saleFloorPercent = new Function(`${source}; return saleFloorPercent;`)();

assert.equal(saleFloorPercent(50, 21), 58);
assert.equal(saleFloorPercent(250, 105), 58);
assert.equal(saleFloorPercent(249, 174), 30, 'still rounds down: 30.12%');
assert.equal(saleFloorPercent(300, 100), 66, 'still rounds down: 66.67%');
assert.equal(saleFloorPercent(100, 100), 0);
assert.equal(saleFloorPercent(100, 0), 0);

// Never a decimal, and the largest whole percent that does not overstate the discount. Checked in integers only.
let pairs = 0;
for (let regular = 2; regular <= 1500; regular++) {
  for (let sale = 1; sale < regular; sale++, pairs++) {
    const percent = saleFloorPercent(regular, sale), saved = (regular - sale) * 100;
    if (!Number.isInteger(percent) || percent * regular > saved || (percent + 1) * regular <= saved) assert.fail(`$${regular} to $${sale} gave ${percent}%`);
  }
}
console.log(`Sale percentage passed for ${pairs.toLocaleString('en-US')} price pairs`);
