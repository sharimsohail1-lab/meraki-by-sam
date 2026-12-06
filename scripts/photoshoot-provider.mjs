import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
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
function outputText(response) {
  const text = response.output?.flatMap(o => o.content || []).filter(c => c.type === 'output_text').map(c => c.text).join('\n');
  if (!text) throw new Error('No analysis text returned.');
  return JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ''));
}
export function createProvider({ api, outputDir, key = process.env.OPENAI_API_KEY, visionModel = process.env.MERAKI_VISION_MODEL || 'gpt-6.1-terra', imageModel = process.env.MERAKI_IMAGE_MODEL || 'gpt-image-2' }) {
  if (!key) throw new Error('Set OPENAI_API_KEY on the worker machine. It is never sent to the browser or saved in the app.');
  async function openai(endpoint, body, isForm = false) {
    const response = await fetch(`https://api.openai.com/v1/${endpoint}`, { method: 'POST',
      headers: { Authorization: `Bearer ${key}`, ...(isForm ? {} : { 'Content-Type': 'application/json' }) },
      body: isForm ? body : JSON.stringify(body), signal: AbortSignal.timeout(600_000) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error?.message || `Generation provider failed (${response.status}).`);
    return result;
  }
  function originals(state) {
    return state.references.flatMap(r => [
      { type: 'input_text', text: `ORIGINAL reference id=${r.id}, supplied role=${r.role}, analysed role=${state.analysis?.reference_roles?.find(a => a.id === r.id)?.role || 'unknown'}` },
      { type: 'input_image', image_url: r.url },
    ]);
  }
  async function vision(prompt, content) {
    return outputText(await openai('responses', { model: visionModel, store: false, max_output_tokens: 5000,
      text: { format: { type: 'json_object' } }, input: [{ role: 'user', content: [{ type: 'input_text', text: prompt }, ...content] }] }));
  }
  return {
    analyse: (state, prompt) => vision(prompt, [...originals(state), { type: 'input_text', text: `Owner notes: ${state.notes}\nClarifications: ${state.answers.join('\n')}` }]),
    async generate(job, shot, prompt) {
      const state = job.state;
      const anchor = state.shots[0].versions.find(v => v.id === state.shots[0].accepted_id);
      const previous = shot.versions.at(-1);
      const images = [...state.references.map(r => ({ url: r.url, label: `ORIGINAL-${state.analysis?.reference_roles?.find(a => a.id === r.id)?.role || r.role}-${r.id}` })),
        ...(anchor ? [{ url: anchor.image.url, label: 'ACCEPTED-FRONT-IDENTITY-AND-SETTING' }] : []),
        ...(previous ? [{ url: previous.image.url, label: 'PREVIOUS-ATTEMPT-TO-REPAIR' }] : [])];
      const form = new FormData();
      form.set('model', imageModel); form.set('size', '1152x2048'); form.set('quality', 'high'); form.set('n', '1');
      form.set('prompt', `${prompt}\nINPUT ORDER:\n${images.map((im, i) => `${i + 1}: ${im.label}`).join('\n')}\nQC repair findings from prior attempt: ${shot.error || 'None'}`);
      for (const image of images) {
        const response = await fetch(image.url, { signal: AbortSignal.timeout(60_000) });
        if (!response.ok) throw new Error('Could not download a garment reference.');
        form.append('image[]', new Blob([await response.arrayBuffer()], { type: 'image/webp' }), `${image.label}.webp`);
      }
      const response = await openai('images/edits', form, true);
      if (!response.data?.[0]?.b64_json) throw new Error('Image provider returned no image bytes.');
      const raw = Buffer.from(response.data[0].b64_json, 'base64');
      const id = randomUUID();
      const dir = path.join(outputDir, job.id);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, `${shot.key}-${id}-provider.png`), raw);
      const files = await imageSet(raw);
      const variants = {};
      let master;
      for (const [size, bytes] of Object.entries(files)) {
        const key = `photoshoots/${job.id}/${id}/${size}.webp`;
        const signed = await api('/api/storage', { action: 'signUpload', key, contentType: 'image/webp' });
        const uploaded = await fetch(signed.signedUrl, { method: 'PUT', headers: { 'Content-Type': 'image/webp' }, body: bytes, signal: AbortSignal.timeout(90_000) });
        if (!uploaded.ok) throw new Error('Could not save generated image to storage.');
        if (size === 'master') master = { key, url: signed.publicUrl };
        else variants[size] = { storage_key: key, public_url: signed.publicUrl };
      }
      await writeFile(path.join(dir, `${shot.key}-${id}.webp`), files.master);
      return { id, ...master, width: 1080, height: 1920, bytes: files.master.length, variants };
    },
    async review(state, shot, image, prompt) {
      const anchor = state.shots[0].versions.find(v => v.id === state.shots[0].accepted_id);
      return vision(prompt, [...originals(state),
        ...(anchor ? [{ type: 'input_text', text: 'ACCEPTED FRONT identity and styling reference' }, { type: 'input_image', image_url: anchor.image.url }] : []),
        { type: 'input_text', text: `CANDIDATE ${shot}` }, { type: 'input_image', image_url: image.url }]);
    },
  };
}
