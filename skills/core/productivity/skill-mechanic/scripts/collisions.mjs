// Collision candidates: pairs of model-invoked skills whose descriptions share wording. A user-invoked skill has no
// description in the session's context, so it cannot compete for a request; only model-invoked skills are compared.
import { buildCorpus, vec, cosine } from './lexical.mjs';

export const THRESHOLDS = { possible: 0.3, likely: 0.5, near: 0.75 };

export const levelOf = (sim) => (sim >= THRESHOLDS.near ? 'near-duplicate' : sim >= THRESHOLDS.likely ? 'likely' : 'possible');

export function findCollisions(skills, { min = THRESHOLDS.possible, limit = 60 } = {}) {
  const live = skills.filter((s) => s.modelInvoked && s.text);
  const corpus = buildCorpus(live.map((s) => ({ id: s.path, name: s.name, text: s.text })));
  const vectors = live.map((s) => vec(corpus.docs.get(s.path), corpus.idf));
  const pairs = [];
  for (let i = 0; i < live.length; i++) {
    for (let j = i + 1; j < live.length; j++) {
      const sim = cosine(vectors[i], vectors[j]);
      if (sim < min) continue;
      const shared = [...vectors[i]]
        .filter(([t]) => vectors[j].has(t))
        .map(([t, w]) => [t, Math.min(w, vectors[j].get(t))])
        .sort((a, b) => b[1] - a[1]).slice(0, 6).map(([t]) => t);
      pairs.push({ a: live[i].path, b: live[j].path, aId: live[i].id, bId: live[j].id, similarity: +sim.toFixed(2), level: levelOf(sim), shared });
    }
  }
  pairs.sort((x, y) => y.similarity - x.similarity);
  return pairs.slice(0, limit);
}

// Fixes that could apply, from what the file system shows. The relation between the two skills (same job, or different
// jobs with blurred wording) is a judgment the tool cannot make, so these are candidates, ordered as COLLISIONS.md
// orders its fix table.
export function fixOptions(a, b, pluginSkillCounts = {}) {
  const editable = [a, b].filter((s) => s.editable);
  const fixed = [a, b].filter((s) => !s.editable);
  const out = [];
  for (const s of editable) out.push({ fix: 'Make user-invoked', detail: `Set disable-model-invocation: true on ${s.id}. Choose it when you would always type ${s.id} yourself. Zero context load; the agent can no longer fire it.` });
  for (const s of editable) out.push({ fix: 'Narrow', detail: `Rewrite ${s.id}'s description as triggers for its own cases and remove the shared wording.` });
  out.push({ fix: 'Route', detail: `Add one line to your CLAUDE.md or AGENTS.md saying which of ${a.id} and ${b.id} to use for each request. This is the only dev-side fix for a skill you cannot edit.` });
  if (editable.length === 2) out.push({ fix: 'Merge', detail: `Choose it when both do the same job: one skill, one trigger per case, every clause of both accounted for.` });
  if (a.plugin && a.plugin === b.plugin) {
    // Disabling the plugin would remove both skills, so it does not resolve the overlap; only its owner can.
    out.push({ fix: 'Report to the plugin owner', detail: `Both skills belong to ${a.plugin}, and only its owner can change their descriptions. Disabling the plugin would remove both.` });
  } else {
    for (const s of fixed.filter((x) => x.plugin)) {
      const n = pluginSkillCounts[s.plugin] ?? '?';
      out.push({ fix: 'Disable plugin', detail: `Set ${s.pluginKey ?? s.plugin} to false in enabledPlugins. Choose it only if you use none of the other ${typeof n === 'number' ? n - 1 : n} skills in that plugin.` });
    }
  }
  return out;
}

// The brief from COLLISIONS.md with every slot the tool can fill. Slots only the dev can fill stay as <...>.
export function briefFor(a, b, { usage = null, fix = null } = {}) {
  const inv = (s) => (s.modelInvoked ? 'model-invoked' : 'user-invoked');
  const use = (s) => {
    const u = usage?.perSkill?.[s.id];
    if (!u) return 'unknown';
    return `${u.auto} auto-fired, ${u.manual} typed, over ${usage.range.from?.slice(0, 10) ?? '?'} to ${usage.range.to?.slice(0, 10) ?? '?'}`;
  };
  return [
    'Resolve a collision between two skills, following COLLISIONS.md in the tune skill.',
    '',
    `Skill A: ${a.id} (${a.source}${a.plugin ? ` ${a.plugin}` : ''}, ${a.editable ? 'editable' : 'not editable'}, ${inv(a)})`,
    `Description: "${a.text.replace(/"/g, '\\"')}"`,
    `Skill B: ${b.id} (${b.source}${b.plugin ? ` ${b.plugin}` : ''}, ${b.editable ? 'editable' : 'not editable'}, ${inv(b)})`,
    `Description: "${b.text.replace(/"/g, '\\"')}"`,
    '',
    'Shared wording: "<phrase>" (A); "<phrase>" (B)',
    'Relation: <same job | different jobs, blurred wording | one side by hand only>',
    `Usage: A ${use(a)}; B ${use(b)}`,
    'A-wins prompts: <three or more>',
    'B-wins prompts: <three or more>',
    'Contested prompts, each with its owner (A or B): <three or more>',
    '',
    `Proposed fix: ${fix ?? '<row from step 4>'}, because <the condition that holds>`,
    `Edit only: ${[a, b].filter((s) => s.editable).map((s) => s.path).join(', ') || '<none: neither skill is editable>'}`,
  ].join('\n');
}
