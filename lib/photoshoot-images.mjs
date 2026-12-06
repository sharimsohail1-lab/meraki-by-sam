import sharp from 'sharp';

export async function imageSet(buffer) {
  const meta = await sharp(buffer, { limitInputPixels: 40_000_000 }).metadata();
  if (!meta.width || !meta.height || Math.abs(meta.width / meta.height - 9 / 16) > 0.01) throw new Error('Generated image was not 9:16. It was preserved locally; request a corrected canvas instead of cropping the outfit.');
  // Only trim rounding pixels from near-exact outputs, never stretch a garment.
  const master = await sharp(buffer).rotate().resize(1080, 1920, { fit: 'cover', position: 'centre' }).webp({ quality: 95 }).toBuffer();
  const files = { master };
  for (const size of [560, 960, 1400]) files[size] = await sharp(master).resize({ height: size }).webp({ quality: 85 }).toBuffer();
  return files;
}

export async function finalizePhotoshoot(storage, key, generated) {
  const match = /^photoshoots\/([0-9a-f-]{36})\/([0-9a-f-]{36})\/source\.(?:jpg|png)$/i.exec(key || '');
  if (!match) throw new Error('Invalid photoshoot conversion source.');
  const { data, error } = await storage.download(key);
  if (error) throw new Error(error.message);
  if (!data || data.size > 15_000_000) throw new Error('Photo is too large to convert. Please choose a smaller image.');
  const buffer = Buffer.from(await data.arrayBuffer());
  const meta = await sharp(buffer, { limitInputPixels: 6_000_000 }).metadata();
  if (!['jpeg','png'].includes(meta.format) || !meta.width || !meta.height || meta.width > 2400 || meta.height > 2400) throw new Error('Invalid photoshoot conversion image.');
  if (generated && meta.width * 16 !== meta.height * 9) throw new Error('Returned photos must be exactly 9:16. Nothing was cropped or stretched.');
  const files = generated ? await imageSet(buffer) : { master:await sharp(buffer).webp({ quality:94 }).toBuffer() };
  const dir = `photoshoots/${match[1]}/${match[2]}`;
  const variants = {};
  for (const [size, bytes] of Object.entries(files)) {
    const dest = `${dir}/${size}.webp`;
    const { error: uploadError } = await storage.upload(dest, bytes, { contentType:'image/webp', upsert:false });
    if (uploadError) throw new Error(uploadError.message);
    if (size !== 'master') variants[size] = { storage_key:dest, public_url:storage.getPublicUrl(dest).data.publicUrl };
  }
  // The staging source is disposable after every canonical image has been saved.
  await storage.remove([key]).catch(() => {});
  const master = `${dir}/master.webp`;
  return { key:master, url:storage.getPublicUrl(master).data.publicUrl, ...(generated ? { width:1080,height:1920,bytes:files.master.length,variants } : {}) };
}
