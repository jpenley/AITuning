// Counts skill use in local transcripts. Counts only: no transcript text is kept, returned, or sent anywhere.
//   auto   a model-fired skill: an assistant message with a Skill tool call
//   manual a slash command the user typed: a user line starting with <command-name>
// Lines are matched by type, not by substring, because request-shape records also contain the text "name":"Skill".
import { createReadStream, readdirSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

function* transcriptFiles(projectsDir) {
  let projects;
  try { projects = readdirSync(projectsDir, { withFileTypes: true }); } catch { return; }
  for (const p of projects) {
    if (!p.isDirectory()) continue;
    const stack = [join(projectsDir, p.name)];
    while (stack.length) {
      const dir = stack.pop();
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        const full = join(dir, e.name);
        if (e.isDirectory()) stack.push(full);
        else if (e.name.endsWith('.jsonl')) yield { project: p.name, file: full, sub: dir !== join(projectsDir, p.name) };
      }
    }
  }
}

// A typed command is a user message whose text starts with <command-name> or <command-message>, as a string or as
// the first text block of an array; the name sits in the first few hundred characters after that.
const TYPED = /"role":"user","content":(?:"|\[\{"type":"text","text":")<command-(?:name|message)>/;
const COMMAND_NAME = /<command-name>\/?([^\s<]+)<\/command-name>/;

// skills: [{ id, name }]. Returns the totals and the per-project split the page needs to judge a project skill
// only over its own project's transcripts.
export async function scanUsage(projectsDir, skills, { onProgress = () => {} } = {}) {
  const byId = new Set(skills.map((s) => s.id));
  const byName = new Map();
  for (const s of skills) byName.set(s.name, [...(byName.get(s.name) ?? []), s.id]);
  const resolve = (raw) => {
    if (byId.has(raw)) return raw;
    const ids = byName.get(raw);
    return ids?.length === 1 ? ids[0] : null;
  };

  const perSkill = {};
  const bump = (id, kind, project) => {
    const u = (perSkill[id] ??= { auto: 0, manual: 0, byProject: {} });
    u[kind]++;
    const p = (u.byProject[project] ??= { auto: 0, manual: 0 });
    p[kind]++;
  };

  const files = [...transcriptFiles(projectsDir)];
  let from = null, to = null, sessions = 0, done = 0;
  for (const { project, file, sub } of files) {
    if (!sub) sessions++;
    try { const m = statSync(file).mtime.toISOString(); if (!to || m > to) to = m; } catch { /* file vanished */ }
    let first = null;
    const rl = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of rl) {
      if (first === null) {
        const t = /"timestamp":"([^"]+)"/.exec(line);
        if (t) { first = t[1]; if (!from || first < from) from = first; }
      }
      const typed = TYPED.exec(line);
      if (typed) {
        const m = COMMAND_NAME.exec(line.slice(typed.index, typed.index + 600));
        const id = m && resolve(m[1]);
        if (id) bump(id, 'manual', project);
        continue;
      }
      if (!line.includes('"name":"Skill"') || !line.includes('"type":"assistant"')) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (ev.type !== 'assistant' || !Array.isArray(ev.message?.content)) continue;
      for (const c of ev.message.content) {
        if (c?.type !== 'tool_use' || c.name !== 'Skill' || typeof c.input?.skill !== 'string') continue;
        const id = resolve(c.input.skill);
        if (id) bump(id, 'auto', project);
      }
    }
    onProgress(++done, files.length);
  }
  return { range: { from, to }, files: files.length, sessions, perSkill };
}

// Read-only summary the page and the CLI share. A project skill is judged over its own project's transcripts; every
// other skill over all of them. "Barely used" is at most `barely` uses (auto + manual).
export function summarize(usage, skills, { barely = 2, keyOf } = {}) {
  const rows = skills.map((s) => {
    const u = usage.perSkill[s.id];
    let auto = 0, manual = 0;
    if (u) {
      const scope = s.source === 'project' && keyOf ? { [keyOf(s)]: u.byProject[keyOf(s)] } : u.byProject;
      for (const p of Object.values(scope)) { auto += p?.auto ?? 0; manual += p?.manual ?? 0; }
    }
    return { id: s.id, source: s.source, plugin: s.plugin, modelInvoked: s.modelInvoked, auto, manual, uses: auto + manual, contextTokens: s.contextTokens };
  });
  const idle = rows.filter((r) => r.modelInvoked && r.uses <= barely);
  const plugins = {};
  for (const r of rows.filter((x) => x.source === 'plugin')) {
    const p = (plugins[r.plugin] ??= { skills: 0, modelInvoked: 0, uses: 0, contextTokens: 0 });
    p.skills++; p.uses += r.uses;
    if (r.modelInvoked) { p.modelInvoked++; p.contextTokens += r.contextTokens; }
  }
  return {
    rows,
    barely,
    idle: { count: idle.length, contextTokens: idle.reduce((n, r) => n + r.contextTokens, 0) },
    totalContextTokens: rows.reduce((n, r) => n + r.contextTokens, 0),
    plugins,
  };
}
