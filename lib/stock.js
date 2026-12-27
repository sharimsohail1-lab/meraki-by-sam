// Stock is read, changed and written back. The write goes through only if the stock is still
// what was read, so two phones selling at the same moment can never both take the last piece.

// Adds that condition to an update. `seen` holds columns exactly as they were read.
export const ifStill = (query, seen) => Object.entries(seen).reduce((q, [column, value]) =>
  value == null ? q.is(column, null) : q.eq(column, column === 'size_inventory' ? JSON.stringify(value) : value), query);

export const STOCK_BUSY = 'The stock was changed on another phone just now. Nothing was saved. Please try again.';

const TRIES = 8;

// build(row) answers { update } or { refuse: [status, body] }. It runs again on the new count
// whenever another phone got there first. Answers { before, row } or { refuse }.
export async function changeStock(supabase, table, { where, columns, missing }, build) {
  for (let i = 0; i < TRIES; i++) {
    const { data: before, error } = await supabase.from(table).select(columns).match(where).single();
    if (error || !before) return { refuse: [404, { error: missing }] };
    const { update, refuse } = build(before);
    if (refuse) return { refuse };
    // The status is written together with the stock, so a piece reserved meanwhile stays reserved.
    const seen = { size_inventory: before.size_inventory, ...('status' in before && { status: before.status }) };
    const { data, error: failed } = await ifStill(supabase.from(table).update(update).eq('id', before.id), seen).select(columns);
    if (failed) return { refuse: [500, { error: 'Could not update inventory: ' + failed.message }] };
    if (data.length) return { before, row: data[0] };
  }
  return { refuse: [409, { error: STOCK_BUSY }] };
}

export const notEnough = (left, size) => [409, {
  error: left > 0 ? `Only ${left} left in size ${size}. Nothing was recorded.` : `Size ${size} is sold out. Nothing was recorded.`,
  currentStock: left,
}];

// What a sale may be saved with. Answers the reason it may not.
export function saleProblem({ quantity, soldPriceUsd }) {
  if (!Number.isInteger(quantity) || quantity < 1) return 'Quantity must be a positive integer';
  if (!Number.isFinite(soldPriceUsd) || soldPriceUsd < 0) return 'The sold price must be a number, and not less than $0.';
  return null;
}
