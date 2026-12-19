import { LOOK_OPTIONS, settingsFor, handoff, assistedStep } from './lib/photoshoot-core.mjs';

const $ = id => document.getElementById(id);
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
const labels = { complexion:'Model complexion', age:'Model age', build:'Model build', hair:'Model hair', background:'Background', mood:'Lighting & mood' };
const statuses = { queued:'Waiting for generation', processing:'Working on your shoot', needs_input:'A garment detail needs your help', awaiting_front:'Approve the first look', review:'Ready for review', failed:'Needs attention' };
const activeStatuses = new Set(['queued','processing','needs_input','awaiting_front','failed']);
let job, selectedFiles = [], previews = [], uploadId = crypto.randomUUID(), uploaded = [], busy = false, studioReady = false, selectedVersions = {}, feedbackShot, approval;
const query = new URLSearchParams(location.search);
let currentId = query.get('shoot') || '';
let linkedProduct = query.get('product') || '';
let preset;
try { preset = JSON.parse(localStorage.getItem('meraki_shoot_look') || '{}'); } catch { preset = {}; }
preset = settingsFor(preset);
$('lookFields').innerHTML = Object.entries(LOOK_OPTIONS).map(([key, values]) => `<label>${labels[key]}<select name="${key}">${values.map(v => `<option${v === preset[key] ? ' selected' : ''}>${esc(v)}</option>`).join('')}</select></label>`).join('');
function showError(error) { $('error').textContent = error?.message || error || ''; $('error').hidden = !$('error').textContent; }
function availability(ready, reason = '') {
  studioReady = ready;
  $('createBtn').disabled = busy || !studioReady;
  $('setupNotice').hidden = ready;
  $('setupReason').textContent = reason;
  $('retrySetup').hidden = ready;
}
async function api(route, payload) {
  const response = await fetch(route, { method:'POST', headers:{ 'Content-Type':'application/json', 'x-meraki-pin':localStorage.getItem('meraki_admin_pin') || '' }, body:JSON.stringify(payload) });
  let data;
  try { data = await response.json(); } catch { throw new Error('The server returned an unreadable response. Please retry.'); }
  if (response.status === 401) {
    availability(false, 'Unlock your studio to create a shoot.');
    $('login').hidden = false; $('create').hidden = true; $('shootDetail').hidden = true; $('recent').hidden = true;
  }
  if (!response.ok || data.error) throw new Error(data.error || `Request failed (${response.status}).`);
  return data;
}
function showDelivery(result) {
  if (result.t3 === 'failed') showError('Your changes were saved, but T3 could not be reached. Select Retry T3 generation to send the current request again.');
}
async function command(action, data = {}) {
  if (busy) return;
  busy = true;
  try {
    const result = await api('/api/db', { table:'photoshoot_jobs', action, id:job.id, revision:job.revision, data });
    job = result.data; showError(''); render(); showDelivery(result); await recent();
    if (result.saved) { $('notice').textContent = `Accepted photos saved to Stock${result.sku ? ` as ${result.sku}` : ''}. Review the product and its photos there, and set the price before publishing.`; $('notice').hidden = false; }
    if (action === 'approve' && data.shot === 'front' && result.t3 === 'sent') { $('notice').textContent = 'Front photo accepted. T3 was notified to start the remaining shots.'; $('notice').hidden = false; }
    if (action === 'cancel') { $('notice').textContent = 'Shoot cancelled and removed from your list.'; $('notice').hidden = false; }
  } catch (error) { showError(error); await refresh().catch(() => {}); }
  finally { busy = false; }
}
async function prepare(file, { generated = false } = {}) {
  const src = URL.createObjectURL(file);
  try {
    const image = await new Promise((resolve, reject) => { const im = new Image(); im.onload = () => resolve(im); im.onerror = () => reject(new Error('Could not read image. Use JPEG, PNG, or WebP.')); im.src = src; });
    if (generated && image.width * 16 !== image.height * 9) throw new Error('Generated images must already be exactly 9:16. Export the image at 1080 × 1920 before importing.');
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 2400 / Math.max(image.width, image.height));
    canvas.width = generated ? 1080 : Math.round(image.width * scale);
    canvas.height = generated ? 1920 : Math.round(image.height * scale);
    const ctx = canvas.getContext('2d'); ctx.imageSmoothingQuality = 'high'; ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    const encode = async () => {
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/webp', .94));
      if (blob?.type === 'image/webp') return blob;
      const fallback = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', .94));
      if (fallback && ['image/jpeg','image/png'].includes(fallback.type)) return fallback;
      throw new Error('Could not prepare this photo for upload. Please choose it again.');
    };
    const files = { master:await encode() };
    if (generated && files.master.type === 'image/webp') for (const size of [560,960,1400]) {
      canvas.width = Math.round(size * 9 / 16); canvas.height = size; ctx.drawImage(image, 0, 0, canvas.width, canvas.height); files[size] = await encode();
    }
    return files;
  } finally { URL.revokeObjectURL(src); }
}
async function upload(file, shootId, generated = false) {
  const id = crypto.randomUUID();
  const files = await prepare(file, { generated });
  const variants = {}; let master;
  if (files.master.type !== 'image/webp') {
    const blob = files.master;
    const key = `photoshoots/${shootId}/${id}/source.${blob.type === 'image/jpeg' ? 'jpg' : 'png'}`;
    const signed = await api('/api/storage', { action:'signUpload', key, contentType:blob.type });
    const response = await fetch(signed.signedUrl, { method:'PUT', headers:{'Content-Type':blob.type}, body:blob });
    if (!response.ok) throw new Error('Photo upload failed. Please retry.');
    const converted = await api('/api/storage', { action:'finalizePhotoshoot', key, generated });
    return { id, ...converted.image, name:file.name, role:'auto' };
  }
  for (const [size, blob] of Object.entries(files)) {
    const key = `photoshoots/${shootId}/${id}/${size}.webp`;
    const signed = await api('/api/storage', { action:'signUpload', key, contentType:'image/webp' });
    const response = await fetch(signed.signedUrl, { method:'PUT', headers:{ 'Content-Type':'image/webp' }, body:blob });
    if (!response.ok) throw new Error('Photo upload failed. Please retry.');
    if (size === 'master') master = { key, url:signed.publicUrl };
    else variants[size] = { storage_key:key, public_url:signed.publicUrl };
  }
  return { id, ...master, name:file.name, role:'auto', ...(generated ? { width:1080, height:1920, bytes:files.master.size, variants } : {}) };
}
$('references').addEventListener('change', event => {
  previews.forEach(URL.revokeObjectURL); uploaded = []; selectedFiles = [...event.target.files];
  previews = selectedFiles.map(URL.createObjectURL);
  $('referencePreviews').innerHTML = selectedFiles.map((file, i) => `<div><img src="${previews[i]}" alt="Garment reference ${i+1}"><select aria-label="Photo ${i+1} view" data-ref="${i}">${['auto','front','back','side','neckline','sleeves','bottom','detail'].map(role => `<option value="${role}">${role === 'auto' ? 'Identify automatically' : role}</option>`).join('')}</select></div>`).join('');
});
$('createForm').addEventListener('submit', async event => {
  event.preventDefault(); if (busy || !studioReady) return;
  if (!selectedFiles.length || selectedFiles.length > 12) return showError('Choose between 1 and 12 outfit photos.');
  busy = true; $('createBtn').disabled = true; $('createBtn').setAttribute('aria-busy', 'true'); showError('');
  try {
    for (let i = uploaded.length; i < selectedFiles.length; i++) {
      $('uploadProgress').textContent = `Uploading photo ${i+1} of ${selectedFiles.length}…`;
      uploaded.push(await upload(selectedFiles[i], uploadId));
    }
    const form = new FormData(event.target);
    const settings = settingsFor(Object.fromEntries(form));
    const references = uploaded.map((ref, i) => ({ ...ref, role:document.querySelector(`[data-ref="${i}"]`).value }));
    const result = await api('/api/db', { table:'photoshoot_jobs', action:'create', id:uploadId, data:{ name:form.get('name'), notes:form.get('notes'), settings, references, workflow:'assisted', product_id:linkedProduct } });
    let rememberFailed = false;
    if (form.get('remember')) {
      try { localStorage.setItem('meraki_shoot_look', JSON.stringify(settings)); }
      catch { rememberFailed = true; }
    }
    job = result.data; selectedVersions = {}; currentId = job.id; uploadId = crypto.randomUUID(); uploaded = [];
    selectedFiles = []; previews.forEach(URL.revokeObjectURL); previews = [];
    $('references').value = ''; $('referencePreviews').innerHTML = '';
    event.target.elements.name.value = ''; event.target.elements.notes.value = '';
    history.replaceState(null, '', `?shoot=${job.id}`); $('create').hidden = true; render();
    if (rememberFailed) { $('notice').textContent = 'Your shoot was created, but this browser could not remember your choices for the next shoot.'; $('notice').hidden = false; }
    showDelivery(result);
    await recent();
  } catch (error) {
    if (/database is not ready|migration 036/i.test(error.message)) availability(false, error.message);
    showError(error);
  }
  finally { busy = false; $('createBtn').disabled = !studioReady; $('createBtn').removeAttribute('aria-busy'); $('uploadProgress').textContent = ''; }
});
$('loginForm').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    const pin = new FormData(event.target).get('pin').trim();
    const result = await api('/api/admin-auth', { pin });
    if (!result.ok || result.gateDisabled) throw new Error('Photoshoots require the admin PIN to be configured.');
    localStorage.setItem('meraki_admin_pin', pin); localStorage.setItem('meraki_admin_unlocked', 'true');
    $('login').hidden = true; showError(''); await boot();
  } catch (error) { showError(error); }
});
function render() {
  $('shootDetail').hidden = false;
  const state = job.state;
  if (state.cancelled) {
    $('shootDetail').innerHTML = `<div class="card"><span class="tag">Cancelled</span><h2>${esc(job.name)}</h2></div>`;
    return;
  }
  const step = state.workflow === 'assisted' ? assistedStep(job) : null;
  $('shootDetail').innerHTML = `<div class="card"><span class="tag">${esc(step && job.status === 'queued' ? (job.t3Enabled ? 'Waiting for T3' : 'Ready for manual generation') : statuses[job.status] || job.status)}</span><h2>${esc(job.name)}</h2>
    <p class="muted">${esc(Object.values(state.settings).join(' · '))} · 9:16 · 1080 × 1920</p>
    ${step ? assistedHtml(step, job.t3Enabled) : job.status === 'queued' ? '<div class="notice">This shoot uses the API worker. <button id="useAssisted">Switch to Photo Studio generation</button></div>' : ''}
    ${state.error ? `<div class="notice error">${esc(state.error)}</div>` : ''}
    ${state.analysis ? `<p>${esc(state.analysis.summary)}</p><details><summary>Garment construction</summary><p>${esc(state.analysis.construction)}</p></details>` : step ? '' : '<p>We’ll study the garment construction before generating.</p>'}
    ${job.status === 'needs_input' ? `<div class="notice"><strong>Before we continue</strong>${state.analysis.questions.map(q => `<p>${esc(q)}</p>`).join('')}<form id="answerForm" data-edit><label>Your clarification<textarea name="answer" required rows="3" maxlength="4000"></textarea></label><button class="primary">Save clarification</button></form><label class="upload">Add missing reference photos<input type="file" id="addReferences" accept="image/jpeg,image/png,image/webp" multiple></label></div>` : ''}
    ${!step && job.status === 'awaiting_front' ? '<div class="notice">Approve the front image to lock the model and setting, or request a correction. The remaining shots follow after approval.</div>' : ''}
    <div class="actions"><button id="refreshShoot">Refresh</button>${job.t3Enabled ? '' : '<button id="handoff">Download shoot brief</button>'}<button id="saveImages" class="primary" ${state.shots.some(s => s.accepted_id) && job.status !== 'processing' ? '' : 'disabled'}>Save accepted photos to Stock</button>${job.status === 'failed' || state.shots.some(s => s.status === 'failed') ? '<button id="retryShoot">Retry interrupted work</button>' : ''}<button id="cancelShoot">Cancel shoot</button></div>
    <details class="references-toggle"><summary>Original garment photos (${state.references.length})</summary><div class="reference-grid">${state.references.map(r => `<a href="${esc(r.url)}" target="_blank" rel="noopener"><img src="${esc(r.url)}" loading="lazy" alt="${esc(r.role)} garment reference"></a>`).join('')}</div></details>
    </div><div class="shots">${state.shots.map(shotHtml).join('')}</div>
    ${step?.type === 'generate' && !job.t3Enabled ? manualPromptHtml(step) : ''}`;
  if ($('useAssisted')) $('useAssisted').onclick = () => command('assist');
  if ($('copyPrompt')) $('copyPrompt').onclick = async () => {
    try { await navigator.clipboard.writeText(step.prompt); $('copyPrompt').textContent = 'Copied'; }
    catch { $('stepPrompt').focus(); $('stepPrompt').select(); showError('Copy was unavailable. The prompt is selected so you can copy it manually.'); }
  };
  $('refreshShoot').onclick = () => refresh().catch(showError);
  $('cancelShoot').onclick = () => {
    $('cancelShootDescription').textContent = job.name;
    $('cancelShootDialog').showModal();
  };
  if ($('retryT3')) $('retryT3').onclick = () => command('retry_t3');
  if ($('handoff')) $('handoff').onclick = () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify({ ...handoff(job), assisted_step: step, review_url: location.href }, null, 2)], { type:'application/json' }));
    const a = document.createElement('a'); a.href = url; a.download = `meraki-shoot-${job.id}.json`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  $('saveImages').onclick = () => {
    if (job.product_id) return command('save');
    $('stockName').textContent = job.name;
    $('stockForm').elements.description.value = state.stockDescription || state.analysis?.summary || '';
    $('stockDialog').showModal();
  };
  if ($('retryShoot')) $('retryShoot').onclick = () => command('retry');
  if ($('answerForm')) $('answerForm').onsubmit = event => { event.preventDefault(); command('answer', { text:new FormData(event.target).get('answer') }); };
  if ($('addReferences')) $('addReferences').onchange = async event => {
    if (busy) return; busy = true;
    try {
      const refs = []; for (const file of event.target.files) refs.push(await upload(file, job.id));
      busy = false; await command('add_references', { references:refs });
    } catch (error) { showError(error); } finally { busy = false; }
  };
  $('shootDetail').querySelectorAll('[data-version]').forEach(el => { el.onchange = () => { selectedVersions[el.dataset.version] = el.value; render(); }; });
  $('shootDetail').querySelectorAll('[data-accept]').forEach(el => { el.onclick = () => accept(el.dataset.accept); });
  $('shootDetail').querySelectorAll('[data-fix]').forEach(el => { el.onclick = () => {
    feedbackShot = el.dataset.fix; $('feedbackForm').reset(); $('feedbackTitle').textContent = `Fix ${state.shots.find(s => s.key === feedbackShot).label}`;
    $('frontFeedbackNote').hidden = feedbackShot !== 'front'; $('feedbackDialog').showModal();
  }; });
  $('shootDetail').querySelectorAll('[data-skip]').forEach(el => { el.onclick = () => command('skip', { shot:el.dataset.skip }); });
  $('shootDetail').querySelectorAll('[data-import]').forEach(el => { el.onchange = async () => {
    if (!el.files[0] || busy) return; busy = true;
    try { const image = await upload(el.files[0], job.id, true); busy = false; await command('import', { shot:el.dataset.import, version:{ id:image.id, image, created_at:new Date().toISOString(), prompt:'External generation from shoot brief' } }); }
    catch (error) { showError(error); } finally { busy = false; }
  }; });
}
function assistedHtml(step, t3Enabled) {
  if (step.type === 'approval') return '<div class="notice">Your front photo is ready for your review. Accept it below to start the remaining shots, or request a correction.</div>';
  if (step.type === 'review') return '<div class="notice">Your photos are ready for review. Accept the ones you want to keep, or request a correction.</div>';
  if (step.type !== 'generate') return '<div class="notice">Review the shoot below before continuing.</div>';
  if (t3Enabled) return `<div class="notice"><h3>Next: ${esc(step.label)}</h3>
    <p>${job.state.shots.find(shot => shot.key === step.shot).versions.length ? 'A correction is pending. The gallery shows the previous version until T3 returns the new photo.' : 'T3 returns each photo here for review.'} This page refreshes automatically.</p>
    <details><summary>Generation taking longer than expected?</summary><p>Retry if T3 reported a failure or stopped before returning the photo.</p><button id="retryT3">Retry T3 generation</button></details></div>`;
  return '<p class="muted">Automatic generation is unavailable on this deployment. Manual generation details are below the gallery.</p>';
}
function manualPromptHtml(step) {
  return `<details class="card references-toggle" id="manualGeneration"><summary>Manual generation details · ${esc(step.label)}</summary><p>Use the references and prompt below for a manual generation, then import the result in the shot card. No image-generation API is used.</p>
    <p>Attach the originals${step.attachments.some(a => a.name === 'accepted-front.webp') ? ', the accepted front photo' : ''}${step.attachments.some(a => a.name === 'previous-attempt.webp') ? ', and the previous attempt' : ''}:</p>
    <ul>${step.attachments.map(a => `<li><a href="${esc(a.url)}" target="_blank" rel="noopener">${esc(a.name)}</a></li>`).join('')}</ul>
    <label>Prompt for ChatGPT<textarea id="stepPrompt" readonly rows="7">${esc(step.prompt)}</textarea></label><button id="copyPrompt">Copy prompt</button>
    </details>`;
}
function chosen(shot) { return shot.versions.find(v => v.id === selectedVersions[shot.key]) || shot.versions.find(v => v.id === shot.accepted_id) || shot.versions.at(-1); }
function shotHtml(shot) {
  const v = chosen(shot);
  return `<article class="shot ${shot.accepted_id ? 'accepted' : ''}">${v ? `<a href="${esc(v.image.url)}" target="_blank" rel="noopener"><img src="${esc(v.image.variants?.['960']?.public_url || v.image.url)}" alt="${esc(shot.label)}" loading="lazy"></a>` : `<div class="placeholder">${shot.status === 'generating' ? 'Generating & checking…' : shot.status === 'failed' ? 'Needs attention' : shot.key !== 'front' && !job.state.shots[0].accepted_id ? 'After front approval' : 'Waiting for generation'}</div>`}
    <h3>${esc(shot.label)}</h3>${shot.accepted_id ? '<span class="accepted-label">✓ Accepted</span>' : ''}
    ${v ? `<select data-version="${shot.key}" aria-label="${esc(shot.label)} version">${shot.versions.map((version, i) => `<option value="${version.id}"${version.id === v.id ? ' selected' : ''}>Version ${i+1}${version.id === shot.accepted_id ? ' · accepted' : ''} · ${esc(version.review?.verdict || 'unreviewed')}</option>`).join('')}</select><p class="issues">${esc(v.review?.issues?.join('\n') || '')}</p><div class="actions"><button data-accept="${shot.key}" ${job.status === 'processing' ? 'disabled' : ''}>${shot.accepted_id === v.id ? 'Accepted' : 'Accept'}</button><button data-fix="${shot.key}" ${job.status === 'processing' ? 'disabled' : ''}>Needs fixing</button></div>` : ''}
    ${shot.error ? `<p class="issues">${esc(shot.error)}</p>` : ''}${shot.key !== 'front' && shot.status !== 'skipped' ? `<button class="small" data-skip="${shot.key}" ${job.status === 'processing' ? 'disabled' : ''}>Skip this shot</button>` : ''}${shot.status === 'skipped' ? '<p class="muted">Skipped</p>' : ''}
    ${job.t3Enabled ? '' : `<details><summary class="muted">Return a photo you downloaded</summary><input aria-label="Import ${esc(shot.label)}" type="file" accept="image/jpeg,image/png,image/webp" data-import="${shot.key}" ${job.status === 'processing' || (shot.key !== 'front' && !job.state.shots[0].accepted_id) ? 'disabled' : ''}></details>`}</article>`;
}
function accept(key) {
  const version = chosen(job.state.shots.find(s => s.key === key));
  if (version.review?.verdict === 'pass') return command('approve', { shot:key, version_id:version.id });
  approval = { shot:key, version_id:version.id, confirm_issues:true };
  $('approvalIssues').textContent = version.review?.issues?.join('\n') || 'This image has not passed automated review.';
  $('approvalDialog').showModal();
}
$('approvalForm').onsubmit = event => { event.preventDefault(); $('approvalDialog').close(); command('approve', approval); };
$('cancelApproval').onclick = () => $('approvalDialog').close();
$('feedbackForm').onsubmit = event => { event.preventDefault(); const data = Object.fromEntries(new FormData(event.target)); $('feedbackDialog').close(); command('feedback', { ...data, shot:feedbackShot }); };
$('cancelFeedback').onclick = () => $('feedbackDialog').close();
$('closeStock').onclick = () => $('stockDialog').close();
$('stockForm').onsubmit = event => {
  event.preventDefault();
  const description = new FormData(event.target).get('description');
  $('stockDialog').close();
  command('save', { description });
};
$('keepShoot').onclick = () => $('cancelShootDialog').close();
$('cancelShootForm').onsubmit = event => { event.preventDefault(); $('cancelShootDialog').close(); command('cancel'); };
async function refresh() {
  if (!currentId) return;
  const id = currentId;
  const result = await api('/api/db', { table:'photoshoot_jobs', action:'get', id });
  if (currentId !== id || (job?.id === id && result.data.revision < job.revision)) return;
  if (!job || result.data.revision !== job.revision || result.data.t3Enabled !== job.t3Enabled) {
    for (const shot of result.data.state.shots) {
      if (shot.versions.length !== job?.state.shots.find(previous => previous.key === shot.key)?.versions.length) delete selectedVersions[shot.key];
    }
    job = result.data; render(); await recent();
  }
}
async function recent() {
  const result = await api('/api/db', { table:'photoshoot_jobs', action:'list' });
  $('recent').hidden = !result.data.length;
  const ordered = result.data.sort((a, b) => Number(activeStatuses.has(b.status)) - Number(activeStatuses.has(a.status)));
  $('recentList').innerHTML = ordered.map(row => `<button class="recent-item" data-shoot="${row.id}"><span>${esc(row.name)}</span><span class="muted">${esc(statuses[row.status])}</span></button>`).join('');
  $('recentList').querySelectorAll('[data-shoot]').forEach(button => { button.onclick = async () => {
    showError(''); $('notice').hidden = true;
    currentId = button.dataset.shoot; job = null; $('create').hidden = true; history.replaceState(null, '', `?shoot=${currentId}`); await refresh().catch(showError); $('shootDetail').scrollIntoView({ behavior:'smooth' });
  }; });
}
$('newShoot').onclick = () => { if (!$('login').hidden) return; currentId = ''; linkedProduct = ''; job = null; $('notice').hidden = true; $('shootDetail').hidden = true; $('create').hidden = false; history.replaceState(null, '', location.pathname); };
async function boot() {
  if (!localStorage.getItem('meraki_admin_pin')) { $('login').hidden = false; return; }
  if (!currentId) $('create').hidden = false;
  try { await recent(); } catch (error) {
    const setupMissing = /database is not ready|migration 036/i.test(error.message);
    availability(false, setupMissing
      ? 'Photo Studio has not been activated yet. Your selected photos and choices are still on this page. No image generation has started. Creating a shoot will be available after setup is completed.'
      : `Photo Studio could not check readiness: ${error.message}. Your selections are still on this page. You can check again without reloading.`);
    throw error;
  }
  availability(true);
  if (currentId) await refresh(); else $('create').hidden = false;
}
boot().catch(showError);
$('retrySetup').onclick = async () => {
  $('retrySetup').disabled = true;
  try { await boot(); showError(''); } catch (error) { showError(error); }
  finally { $('retrySetup').disabled = false; }
};
setInterval(() => {
  if (busy || document.hidden || document.querySelector('dialog[open]') || document.activeElement?.closest('[data-edit]')) return;
  refresh().catch(showError);
}, 8000);
