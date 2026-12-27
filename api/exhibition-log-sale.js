import { createClient } from '@supabase/supabase-js';
import { denyAdmin } from '../lib/require-admin.js';
import { changeStock, notEnough, saleProblem } from '../lib/stock.js';

// Atomic exhibition sale logger.
// Re-fetches current inventory from DB before writing, so stale clients
// cannot accidentally oversell when two people use the app simultaneously.
export default async function handler(req, res) {
  const denied = await denyAdmin(req);
  if (denied) return res.status(denied.code).json({ error: denied.error });

  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_KEY;
  if (!url || !key) return res.status(503).json({ error: 'Supabase not configured' });

  const { exhibitionId, itemId, size, quantity, soldPriceUsd, paymentMethod, notes } = req.body || {};

  if (!exhibitionId || !itemId || !size || !quantity || !soldPriceUsd) {
    return res.status(400).json({ error: 'Missing required fields: exhibitionId, itemId, size, quantity, soldPriceUsd' });
  }
  const problem = saleProblem({ quantity, soldPriceUsd });
  if (problem) return res.status(400).json({ error: problem });

  const supabase = createClient(url, key);

  // Counted down from the stock in the database, never from what the client thinks is left.
  const stock = { where: { id: itemId, exhibition_id: exhibitionId }, columns: '*', missing: 'Exhibition item not found' };
  const withSize = (item, count) => ({ update: { size_inventory: { ...item.size_inventory, [size]: count }, updated_at: new Date().toISOString() } });

  const sold = await changeStock(supabase, 'exh_items', stock, item => {
    const left = Math.max(0, Number(item.size_inventory?.[size]) || 0);
    return left < quantity ? { refuse: notEnough(left, size) } : withSize(item, left - quantity);
  });
  if (sold.refuse) return res.status(sold.refuse[0]).json(sold.refuse[1]);

  // Insert sale record.
  const { data: saleRow, error: saleErr } = await supabase
    .from('exh_sales')
    .insert({
      exhibition_id: exhibitionId,
      item_id: itemId,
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
    // No sale was recorded, so the pieces go back, onto the stock as it is now.
    await changeStock(supabase, 'exh_items', stock, item => withSize(item, (Number(item.size_inventory?.[size]) || 0) + quantity));
    return res.status(500).json({ error: 'Could not insert sale: ' + saleErr.message });
  }

  return res.status(200).json({ sale: saleRow, item: sold.row });
}
