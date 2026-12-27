import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// What the App says a piece shows on the Website, and what the Website shows. Both repositories
// hold the same cases and each runs its own code over them. The Website's half is
// test/availability-cases.test.js.
const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const { cases } = JSON.parse(await readFile(new URL('./fixtures/availability-cases.json', import.meta.url), 'utf8'));
const lift = name => html.match(new RegExp(`^function ${name}\\([\\s\\S]*?^}`, 'm'))?.[0] || assert.fail(`${name} not found in index.html`);
const sizes = ['MERAKI_SIZES', 'SIZE_ORDER'].map(name => html.match(new RegExp(`^const ${name}\\b.*;`, 'm'))?.[0] || assert.fail(`${name} not found in index.html`));
const shown = new Function(`${sizes.join('\n')}
  ${['getSizeInventory', '_safeSizeQty', 'orderedSizeKeys', 'getAvailableSizeLabels', 'websiteShownAvailability'].map(lift).join('\n')}
  return websiteShownAvailability;`)();

for (const c of cases) assert.equal(shown({ website_availability: c.chosen, size_inventory: c.sizes, status: c.status }), c.expect, c.name);
console.log(`Availability passed for ${cases.length} cases shared with the Website`);
