// Finds the skills a session can see: user skills, project skills, and enabled plugin skills. Built-in skills
// ship inside the binary and have no file, so they are not listed. Reads files only; never writes.
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve, parse as parsePath } from 'node:path';
import { homedir } from 'node:os';

export function configDirOf(env = process.env) {
  return env.CLAUDE_CONFIG_DIR ? resolve(env.CLAUDE_CONFIG_DIR) : join(homedir(), '.claude');
}

// The directory name a project's transcripts live under: every character outside [A-Za-z0-9] becomes "-".
export const projectKey = (dir) => resolve(dir).replace(/[^A-Za-z0-9]/g, '-');

// Frontmatter: simple "key: value" lines, quoted values, folded (">") and literal ("|") block scalars, and
// indented continuation lines. Enough for skill files; not a general YAML parser.
export function parseFrontmatter(src) {
  const m = src.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!m) return null;
  const lines = m[1].split(/\r?\n/);
  const fm = {};
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([A-Za-z0-9_-]+):[ \t]*(.*)$/);
    if (!kv) continue;
    const [, key, raw] = kv;
    let value = raw.trim();
    const block = value.match(/^([>|])[+-]?$/);
    const cont = [];
    while (i + 1 < lines.length && (/^[ \t]+\S/.test(lines[i + 1]) || (block && lines[i + 1].trim() === ''))) cont.push(lines[++i].trim());
    if (block) value = cont.join(block[1] === '>' ? ' ' : '\n').trim();
    else if (cont.length) value = [value, ...cont].filter(Boolean).join(' ');
    if ((value.startsWith('"') && value.endsWith('"') && value.length > 1) || (value.startsWith("'") && value.endsWith("'") && value.length > 1)) value = value.slice(1, -1);
    fm[key] = value;
  }
  return fm;
}

// A rough token count for one description in the listing: characters divided by four. Labeled approximate.
export const contextTokens = (id, text) => Math.ceil(`${id}: ${text}`.length / 4);

function readSkillDir(dir, base) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory() && !e.isSymbolicLink()) continue;
    const file = join(dir, e.name, 'SKILL.md');
    let src;
    try { src = readFileSync(file, 'utf8'); } catch { continue; }
    const fm = parseFrontmatter(src);
    if (!fm) continue;
    const name = fm.name || e.name;
    const text = [fm.description, fm.when_to_use].filter(Boolean).join(' ').trim();
    const modelInvoked = !/^true$/i.test(fm['disable-model-invocation'] ?? '');
    const id = base.plugin ? `${base.plugin}:${name}` : name;
    out.push({
      id, name, source: base.source, plugin: base.plugin ?? null, pluginKey: base.pluginKey ?? null, projectRoot: base.projectRoot ?? null, path: file,
      description: fm.description ?? '', text, modelInvoked, userInvocable: !/^false$/i.test(fm['user-invocable'] ?? ''),
      editable: base.source !== 'plugin', contextTokens: modelInvoked ? contextTokens(id, text) : 0,
    });
  }
  return out;
}

// Slash commands sit beside skills and are listed with them when they have a description. A command in a
// subfolder is namespaced by its folders ("team/go.md" is "team:go"). Commands without a description are skipped.
function readCommandDir(dir, base, prefix = []) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) { out.push(...readCommandDir(full, base, [...prefix, e.name])); continue; }
    if (!e.name.endsWith('.md')) continue;
    let src;
    try { src = readFileSync(full, 'utf8'); } catch { continue; }
    const fm = parseFrontmatter(src);
    if (!fm?.description) continue;
    const name = [...prefix, e.name.slice(0, -3)].join(':');
    const id = base.plugin ? `${base.plugin}:${name}` : name;
    const modelInvoked = !/^true$/i.test(fm['disable-model-invocation'] ?? '');
    out.push({
      id, name, kind: 'command', source: base.source, plugin: base.plugin ?? null, pluginKey: base.pluginKey ?? null, projectRoot: base.projectRoot ?? null,
      path: full, description: fm.description, text: fm.description, modelInvoked, userInvocable: true, editable: base.source !== 'plugin',
      contextTokens: modelInvoked ? contextTokens(id, fm.description) : 0,
    });
  }
  return out;
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

// Project skill directories: <dir>/.claude/skills for the working directory and each ancestor, stopping before the
// home directory (whose .claude/skills is the user's own) and after a repository root.
function projectSkillDirs(cwd, configDir) {
  const out = [];
  const userSkills = resolve(configDir, 'skills');
  const home = resolve(homedir());
  let dir = resolve(cwd);
  for (;;) {
    if (dir === home) break;
    const candidate = join(dir, '.claude', 'skills');
    if (resolve(candidate) !== userSkills && existsSync(candidate)) out.push({ dir: candidate, root: dir });
    if (existsSync(join(dir, '.git'))) break;
    const up = dirname(dir);
    if (up === dir || dir === parsePath(dir).root) break;
    dir = up;
  }
  return out;
}

export function scanSkills({ configDir = configDirOf(), cwd = process.cwd() } = {}) {
  const skills = [];
  skills.push(...readSkillDir(join(configDir, 'skills'), { source: 'user' }), ...readCommandDir(join(configDir, 'commands'), { source: 'user' }));
  for (const { dir, root } of projectSkillDirs(cwd, configDir)) {
    skills.push(...readSkillDir(dir, { source: 'project', projectRoot: root }), ...readCommandDir(join(dir, '..', 'commands'), { source: 'project', projectRoot: root }));
  }

  // Enabled plugins: user settings, then project settings, then local project settings; a later file overrides.
  const enabled = {};
  for (const file of [join(configDir, 'settings.json'), join(cwd, '.claude', 'settings.json'), join(cwd, '.claude', 'settings.local.json')]) {
    Object.assign(enabled, readJson(file)?.enabledPlugins ?? {});
  }
  const installed = readJson(join(configDir, 'plugins', 'installed_plugins.json'))?.plugins ?? {};
  const missing = [];
  for (const [pluginKey, on] of Object.entries(enabled)) {
    if (on !== true) continue;
    const entries = installed[pluginKey];
    if (!Array.isArray(entries) || !entries.length) { missing.push(pluginKey); continue; }
    const entry = [...entries].sort((a, b) => String(b.lastUpdated ?? '').localeCompare(String(a.lastUpdated ?? '')))[0];
    if (!entry?.installPath) { missing.push(pluginKey); continue; }
    const base = { source: 'plugin', plugin: pluginKey.split('@')[0], pluginKey };
    skills.push(...readSkillDir(join(entry.installPath, 'skills'), base), ...readCommandDir(join(entry.installPath, 'commands'), base));
  }
  return { skills, missingPlugins: missing };
}
