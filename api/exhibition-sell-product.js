import { createClient } from '@supabase/supabase-js';
import { denyAdmin } from '../lib/require-admin.js';
import { changeStock, notEnough, saleProblem } from '../lib/stock.js';

// Sells one size of a catalogue product at an exhibition.
//
// The exhibition_items join row only records that a product is present at an
// exhibition — products.size_inventory stays the single source of truth for
// stock, so there is no second copy to keep in sync.
//
// Mirrors exhibition-log-sale.js: inventory is re-read from the database
// immediately before the decrement and must not have changed when it is written
// (lib/stock.js), so nobody can oversell, and the decrement is taken back if the
// sale row fails to insert.

// Sums every size key, not just a fixed list, so a product still holding legacy
// letter sizes is counted correctly during the numeric transition.
function totalUnits(inv) {
  return Object.values(inv || {}).reduce((sum, v) => sum + Math.max(0, parseInt(v, 10) || 0), 0);
}

export default async function handler(req, res) {
  const denied = await denyAdmin(req);
  if (denied) return res.status(denied.code).json({ error: denied.error });

  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_KEY;
  if (!url || !key) return res.status(503).json({ error: 'Supabase not configured' });

  const { exhibitionId, productId, size, quantity, soldPriceUsd, paymentMethod, notes } = req.body || {};

  if (!exhibitionId || !productId || !size || !quantity || soldPriceUsd == null) {
    return res.status(400).json({ error: 'Missing required fields: exhibitionId, productId, size, quantity, soldPriceUsd' });
  }
  const problem = saleProblem({ quantity, soldPriceUsd });
  if (problem) return res.status(400).json({ error: problem });

  const supabase = createClient(url, key);

  const sizesOf = row => {
    let inv = row.size_inventory;
    if (typeof inv === 'string') { try { inv = JSON.parse(inv); } catch { inv = null; } }
    return inv && typeof inv === 'object' && !Array.isArray(inv) ? inv : null;
  };
  const stock = { where: { id: productId }, columns: 'id, sku, name, status, sold_at, size_inventory', missing: 'Product not found' };

  const sold = await changeStock(supabase, 'products', stock, product => {
    const inv = sizesOf(product);
    if (!inv) return { refuse: [409, { error: 'This product has no size inventory to sell from.' }] };
    if (!(size in inv)) return { refuse: [409, { error: `Size ${size} is not tracked on this product. Refresh and try again.` }] };
    const left = Math.max(0, parseInt(inv[size], 10) || 0);
    if (left < quantity) return { refuse: notEnough(left, size) };

    // Decrement the exact key that was sold — no size mapping of any kind.
    const newInv = { ...inv, [size]: left - quantity };

    // Same status rule as the rest of the app: reserved is preserved, otherwise
    // a product is sold only once every size is exhausted.
    let { status, sold_at } = product;
    if (status !== 'reserved') {
      status = totalUnits(newInv) === 0 ? 'sold' : 'available';
      if (status === 'sold' && product.status !== 'sold') sold_at = new Date().toISOString();
      if (status === 'available' && product.status === 'sold') sold_at = null;
    }
    return { update: { size_inventory: JSON.stringify(newInv), status, sold_at } };
  });
  if (sold.refuse) return res.status(sold.refuse[0]).json(sold.refuse[1]);

  const { data: saleRow, error: saleErr } = await supabase
    .from('exh_sales')
    .insert({
      exhibition_id: exhibitionId,
      product_id: productId,
      item_id: null,
      size,
      quantity,
      sold_price_usd: soldPriceUsd,
      payment_method: paymentMethod || 'Unaccounted',
      notes: notes || null,
      voided: false,
    })
    .select()
    .single();

  if (saleErr) {
    // Put the pieces back so inventory and sale history cannot diverge. Added to the
    // stock as it is now: another phone may have sold from this product since.
    await changeStock(supabase, 'products', stock, now => {
      const inv = sizesOf(now) || {};
      const { status, sold_at } = now.status === 'sold' ? sold.before : now;
      return { update: { size_inventory: JSON.stringify({ ...inv, [size]: Math.max(0, parseInt(inv[size], 10) || 0) + quantity }), status, sold_at } };
    });
    const hint = /product_id/.test(saleErr.message || '')
      ? ' — run /api/migrate to add exh_sales.product_id'
      : '';
    return res.status(500).json({ error: 'Could not insert sale: ' + saleErr.message + hint });
  }

  return res.status(200).json({ sale: saleRow, product: sold.row, remaining: totalUnits(sizesOf(sold.row)) });
}
