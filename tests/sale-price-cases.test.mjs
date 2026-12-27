import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// The App works out a sale price for Saima's screen and the Website works it out for the
// customer. They have to be the same number, so both repositories hold the same cases and
// each runs its own code over them. The Website's half is test/sale-price-cases.test.js.
const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const { cases } = JSON.parse(await readFile(new URL('./fixtures/sale-price-cases.json', import.meta.url), 'utf8'));

// index.html has no build step, so the code is lifted out of the page as it ships.
const lift = name => html.match(new RegExp(`^function ${name}\\([\\s\\S]*?^}`, 'm'))?.[0] || assert.fail(`${name} not found in index.html`);
const start = html.indexOf('const SALE_SCOPES ='), end = html.indexOf('function productPricing(');
assert.ok(start > 0 && end > start, 'sale code not found in index.html');
let now;
class Clock extends Date { constructor(...args) { args.length ? super(...args) : super(now); } }
const price = new Function('Date', `let inventory = [], collections = [], productCollections = [], collectionsLoaded = true;
  ${html.slice(start, end)}
  ${['productPricing', 'getProductCollections', 'productBelongsToCollection', 'collectionByName', 'membershipFor'].map(lift).join('\n')}
  return (c, piece) => {
    sales = c.sales; saleCollections = c.saleCollections; saleProducts = c.saleProducts; inventory = [piece];
    collections = [...c.collections, ...c.saleCollections.map(r => r.collection_id)].map(id => ({ id, name: id }));
    return productPricing(piece);
  };`)(Clock);

for (const c of cases) {
  now = c.now;
  const got = price(c, { id: 'p', price: c.price, collection_names: c.collections, collection_name: c.collections[0] || null });
  assert.deepEqual(got.isOnSale
    ? { saleId: got.saleCampaignId, salePrice: got.salePrice, discountPercent: got.discountPercent } : null, c.expect, c.name);
}
console.log(`Sale prices passed for ${cases.length} cases shared with the Website`);
