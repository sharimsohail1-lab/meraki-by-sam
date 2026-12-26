import { createClient } from '@supabase/supabase-js';
import { metric } from '@vercel/functions';
import { denyAdmin, ADMIN_ALLOW_HEADERS } from '../lib/require-admin.js';

// Supabase Storage control plane for product imagery.
//
// The browser PUTs image bytes directly to a signed Supabase Storage URL, keeping
// uploads clear of Vercel's 4.5 MB request ceiling. Photo Studio's Safari fallback
// then reads its staged JPEG/PNG here and writes canonical WebP files.
//
// The service key stays server-side. The browser only ever sees a short-lived
// signed URL scoped to one object key.
//
// Actions:
//   signUpload { key, contentType } -> { signedUrl, token, path, publicUrl }
//   delete     { key }              -> { deleted: true }
//   publicUrl  { key }              -> { publicUrl }
//   finalizePhotoshoot { key, generated } -> { image } (staged JPEG/PNG only)

const BUCKET = 'product-images';

// Two accepted shapes, both confined to the product namespace so a caller cannot
// reach outside it or overwrite an unrelated object:
//
//   products/{product_id}/{image_id}/master.webp   current — image and its
//   products/{product_id}/{image_id}/560.webp      renditions share one folder
//   products/{product_id}/{image_id}/960.webp
//   products/{product_id}/{image_id}/1400.webp   (560|960|1400.jpg from Safari)
//
//   products/{product_id}/{uuid}.{ext}             pre-rendition flat keys,
//                                                  still accepted so existing
//                                                  images can be deleted
//   homepage/{uuid}/{media|poster}.{webp|mp4|webm}   homepage campaign media
//   homepage/{uuid}/{560|960|1400}.{webp|jpg}        its smaller copies
//
// The homepage namespace exists because the campaign hero is not a product and
// has no product id to file itself under. It is the same bucket, the same signed
// upload, the same never-overwrite rule — only the prefix differs.
const KEY_PATTERN =
  /^(?:products\/[0-9a-f-]{36}\/(?:[0-9a-f-]{36}\/(?:master\.webp|(?:560|960|1400)\.(?:webp|jpg))|[0-9a-z-]+\.(?:webp|jpg|jpeg|png))|photoshoots\/[0-9a-f-]{36}\/[0-9a-f-]{36}\/(?:(?:master|560|960|1400)\.webp|source\.(?:jpg|png))|homepage\/[0-9a-f-]{36}\/(?:(?:media|poster)\.(?:webp|jpg|jpeg|png|mp4|webm)|(?:560|960|1400)\.(?:webp|jpg)))$/i;

function getSupabase() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_KEY;
  if (!url || !key) throw new Error('Supabase credentials not configured');
  return createClient(url, key);
}

function publicUrlFor(key) {
  const base = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  return `${base}/storage/v1/object/public/${BUCKET}/${key}`;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', ADMIN_ALLOW_HEADERS);
  if (req.method === 'OPTIONS') return res.status(200).end();

  const denied = denyAdmin(req);
  if (denied) return res.status(denied.code).json({ error: denied.error });

  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { action, key, contentType } = req.body || {};
  if (!action) return res.status(400).json({ error: 'Missing action' });

  if (action !== 'publicUrl' && !key) return res.status(400).json({ error: 'Missing key' });
  if (key && !KEY_PATTERN.test(key)) {
    return res.status(400).json({ error: 'Invalid storage key' });
  }

  let supabase;
  try { supabase = getSupabase(); }
  catch (e) { return res.status(503).json({ error: e.message }); }

  try {
    if (action === 'finalizePhotoshoot') {
      const started = performance.now();
      let outcome = 'error';
      try {
        const { finalizePhotoshoot } = await import('../lib/photoshoot-images.mjs');
        const image = await finalizePhotoshoot(supabase.storage.from(BUCKET), key, req.body.generated === true);
        outcome = 'success';
        return res.status(200).json({ image });
      } finally {
        metric('photoshoot.conversions', 1, { outcome });
        metric('photoshoot.conversion_ms', performance.now() - started, { outcome });
      }
    }
    if (action === 'signUpload') {
      // Video is accepted only under the homepage namespace — a product image
      // is always a still, and the key pattern already refuses a video
      // extension there.
      const allowedType = key.startsWith('homepage/')
        ? /^(?:image\/(?:webp|jpeg|png)|video\/(?:mp4|webm))$/
        : /^image\/(?:webp|jpeg|png)$/;
      if (contentType && !allowedType.test(contentType)) {
        return res.status(400).json({ error: 'Unsupported content type' });
      }
      const { data, error } = await supabase.storage.from(BUCKET).createSignedUploadUrl(key);
      if (error) {
        const hint = /not found|bucket/i.test(error.message)
          ? ` — create a public bucket named "${BUCKET}" in Supabase Storage`
          : '';
        return res.status(500).json({ error: error.message + hint });
      }
      return res.status(200).json({
        signedUrl: data.signedUrl,
        token:     data.token,
        path:      data.path,
        publicUrl: publicUrlFor(key),
      });
    }

    if (action === 'delete') {
      const { error } = await supabase.storage.from(BUCKET).remove([key]);
      if (error) return res.status(500).json({ error: error.message });
      return res.status(200).json({ deleted: true, key });
    }

    if (action === 'publicUrl') {
      if (!key) return res.status(400).json({ error: 'Missing key' });
      return res.status(200).json({ publicUrl: publicUrlFor(key) });
    }

    return res.status(400).json({ error: 'Unknown action: ' + action });
  } catch (err) {
    console.error('[storage]', action, err.message);
    return res.status(500).json({ error: err.message });
  }
}
