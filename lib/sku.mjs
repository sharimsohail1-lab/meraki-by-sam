// The one SKU scheme, shared by the Add Product intake (index.html) and Photo
// Studio's Save to Stock (lib/photoshoot-service.mjs).
//
// A SKU is `<prefix>-<3-digit sequence>`, where the prefix encodes garment type,
// season and year — e.g. MRK-FS-EID26-007. The sequence is namespaced per
// prefix and comes from the highest existing sequence FOR THAT PREFIX, never a
// count: counts shrink when products are deleted and reissue numbers in use.

const TYPE_CODES = { 'full-suit': 'FS', 'kameez': 'KZ', 'lehenga': 'LH', 'dupatta': 'DP', 'other': 'OT' };
const SEASON_CODES = { 'eid': 'EID', 'wedding': 'WED', 'summer': 'SUM', 'winter': 'WIN', 'casual': 'CAS', 'formal': 'FOR' };

export function skuPrefix({ garmentType, season, year } = {}) {
  const typeCode = TYPE_CODES[garmentType] || 'OT';
  const yy = String(year ?? new Date().getFullYear()).slice(-2);
  const seasonCode = season ? (SEASON_CODES[season] || null) : null;
  return seasonCode ? `MRK-${typeCode}-${seasonCode}${yy}` : `MRK-${typeCode}-${yy}`;
}

// Highest sequence in use for `prefix`, given a list of SKU strings.
// Malformed suffixes are ignored for the maximum but returned so they can be logged.
export function highestSkuSeq(skus, prefix) {
  let max = 0;
  const malformed = [];
  for (const raw of skus) {
    if (typeof raw !== 'string') continue;
    const sku = raw.trim();
    if (!sku.startsWith(prefix + '-')) continue;
    const suffix = sku.slice(prefix.length + 1);
    if (/^\d+$/.test(suffix)) {
      const n = parseInt(suffix, 10);
      if (n > max) max = n;
    } else {
      malformed.push(sku);
    }
  }
  return { max, malformed };
}

export function nextSku(skus, prefix) {
  const { max, malformed } = highestSkuSeq(skus, prefix);
  return { sku: prefix + '-' + String(max + 1).padStart(3, '0'), max, malformed };
}
