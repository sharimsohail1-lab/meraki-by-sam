import { analysePrompt, nextTask, shotPrompt, reviewPrompt } from '../lib/photoshoot-core.mjs';

// The transport and generator are injected so queue transitions can be exercised
// without a production database or paid image calls.
export async function runShoot(initial, { checkpoint, provider, onProgress = () => {} }) {
  let job = initial;
  let state = structuredClone(job.state);
  async function persist({ release = false, failed = false } = {}) {
    job = await checkpoint(job, state, { release, failed });
    state = structuredClone(job.state);
  }
  try {
    while (true) {
      const task = nextTask(state);
      onProgress(task.type, task.shot);
      if (task.type === 'analyse') {
        const analysis = await provider.analyse(state, analysePrompt());
        if (!analysis || typeof analysis.construction !== 'string' || !analysis.construction.trim() || !Array.isArray(analysis.questions) || !Array.isArray(analysis.reference_roles)) throw new Error('Garment analysis was incomplete. Retry analysis before generating.');
        state.analysis = {
          name: String(analysis.name || '').slice(0, 100), summary: String(analysis.summary || '').slice(0, 4000),
          construction: analysis.construction.slice(0, 12000), questions: analysis.questions.map(String).slice(0, 8),
          reference_roles: analysis.reference_roles.filter(r => state.references.some(ref => ref.id === r.id)).map(r => ({ id: r.id, role: String(r.role).slice(0, 30) })),
        };
        await persist();
        continue;
      }
      if (task.type === 'interrupted') {
        const shot = state.shots.find(s => s.key === task.shot);
        if (shot.candidate) {
          shot.versions.push({ ...shot.candidate, review: { verdict: 'uncertain', issues: ['Review was interrupted. Check against the originals.'] } });
          delete shot.candidate;
        }
        shot.status = 'failed';
        shot.error = 'Generation was interrupted. Check the previous attempt before retrying; a new retry may incur another charge.';
        await persist({ release: true }); return job;
      }
      if (task.type !== 'generate') { await persist({ release: true }); return job; }
      const shot = state.shots.find(s => s.key === task.shot);
      if (shot.versions.length >= 40) {
        shot.status = 'failed'; shot.error = 'Version limit reached. Review existing images or start a new shoot.';
        await persist({ release: true }); return job;
      }
      // Missing evidence is a review stop even when an analysis failed to ask.
      if (shot.key === 'back' && !state.references.some(r => r.role === 'back' || state.analysis.reference_roles.some(a => a.id === r.id && a.role === 'back'))) {
        state.analysis.questions = ['Please add a back photo so the rear design can be reproduced accurately.'];
        state.questionsAcknowledged = false;
        await persist({ release: true }); return job;
      }
      if (shot.attempts >= 3) { shot.status = 'failed'; shot.error = 'Three attempts reached. Review the images and give specific feedback before retrying.'; await persist({ release: true }); return job; }
      shot.status = 'generating'; shot.attempts += 1;
      await persist();
      const current = state.shots.find(s => s.key === task.shot);
      const prompt = shotPrompt(state, current.key);
      const image = await provider.generate(job, current, prompt);
      current.candidate = { id: image.id, image, prompt, created_at: new Date().toISOString() };
      await persist();
      const review = await provider.review(state, current.key, image, reviewPrompt(state, current.key));
      if (!review || !['pass','issues','uncertain'].includes(review.verdict) || !Array.isArray(review.issues)) throw new Error('Image review returned an invalid result.');
      const reviewed = state.shots.find(s => s.key === task.shot);
      reviewed.versions.push({ ...reviewed.candidate, review: { verdict: review.verdict, issues: review.issues.map(String).slice(0, 20) } });
      delete reviewed.candidate;
      if (review.verdict === 'issues' && reviewed.attempts < 3) {
        // QC repair notes are not owner feedback and must not overwrite it.
        reviewed.error = review.issues.join('\n');
        reviewed.status = 'pending';
      } else {
        reviewed.status = 'needs_review';
        reviewed.error = review.verdict === 'pass' ? '' : review.issues.join('\n') || 'Quality needs your review.';
      }
      await persist();
    }
  } catch (error) {
    if (error.status === 409) throw error;
    state.error = error.message;
    for (const shot of state.shots.filter(s => s.status === 'generating')) {
      if (shot.candidate) {
        shot.versions.push({ ...shot.candidate, review: { verdict: 'uncertain', issues: ['Automated review did not finish. Check this image against the originals.'] } });
        delete shot.candidate;
      }
      shot.status = 'failed'; shot.error = error.message;
    }
    await persist({ release: true, failed: true });
    return job;
  }
}
