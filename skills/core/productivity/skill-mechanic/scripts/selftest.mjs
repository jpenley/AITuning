// Offline checks for skill-mechanic: no model, no network beyond loopback, no writes outside a temp folder.
// Seams under test: the scan and usage functions' outputs, the collision and brief builders, and the HTTP and
// lifecycle behaviour of one session (guards, close paths, single instance, child shutdown).
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseFrontmatter, scanSkills, projectKey } from './scan.mjs';
import { findCollisions, fixOptions, briefFor } from './collisions.mjs';
import { scanUsage, summarize } from './usage.mjs';
import { runSession } from './skill-mechanic.mjs';

const log = (s) => process.stderr.write(`skill-mechanic: ${s}\n`);
const write = (file, text) => { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, text); };
const skillFile = (dir, name, front, body = '# body\n') => write(join(dir, name, 'SKILL.md'), `---\n${front}\n---\n\n${body}`);

// A stand-in for `claude -p` speaking the stream-json protocol: hook events at start, then one streamed answer per
// user message. It records its pid so the test can prove the session killed it.
const FAKE_CLAUDE = `
const fs = require('node:fs');
if (process.env.FAKE_PID_FILE) fs.writeFileSync(process.env.FAKE_PID_FILE, String(process.pid));
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
out({ type: 'system', subtype: 'hook_started' });
setTimeout(() => out({ type: 'system', subtype: 'hook_response' }), 30);
let buf = '';
process.stdin.on('data', (d) => {
  buf += d; let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    const m = JSON.parse(line);
    const text = m.message.content[0].text;
    if (process.env.FAKE_HANG) return;
    for (const part of ['Use ', 'diagram for: ', text]) out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: part } } });
    out({ type: 'result', is_error: false, result: 'done' });
  }
});
process.stdin.on('end', () => { if (!process.env.FAKE_HANG) process.exit(0); });
`;

export async function selftest() {
  let failed = 0;
  const check = (ok, name) => { if (!ok) { failed++; log(`FAIL ${name}`); } };
  const dir = mkdtempSync(join(tmpdir(), 'skill-mechanic-selftest-'));
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  try {
    // ---------- frontmatter ----------
    const fm = parseFrontmatter('---\nname: a\ndescription: >\n  Use when one\n  and two.\ndisable-model-invocation: true\n---\nbody');
    check(fm.description === 'Use when one and two.', 'folded description joins lines');
    check(fm['disable-model-invocation'] === 'true', 'flag read');
    check(parseFrontmatter('---\ndescription: "Use when: quoted"\n---\n').description === 'Use when: quoted', 'quoted value unwrapped');
    check(parseFrontmatter('---\ndescription: |\n  line one\n  line two\n---\n').description === 'line one\nline two', 'literal block keeps newlines');
    check(parseFrontmatter('no frontmatter') === null, 'no frontmatter is null');

    // ---------- scan ----------
    const cfg = join(dir, 'cfg'), proj = join(dir, 'proj', 'app'), plug = join(dir, 'plug');
    skillFile(join(cfg, 'skills'), 'alpha', 'name: alpha\ndescription: Use when reviewing a pull request against the spec');
    skillFile(join(cfg, 'skills'), 'manual', 'name: manual\ndescription: Use when releasing\ndisable-model-invocation: true');
    skillFile(join(proj, '.claude', 'skills'), 'local', 'name: local\ndescription: Use when running the app locally');
    skillFile(join(plug, 'skills'), 'review', 'name: review\ndescription: Use when reviewing a pull request against the coding standards');
    skillFile(join(dir, 'plug-off', 'skills'), 'hidden', 'name: hidden\ndescription: Use when hiding');
    write(join(cfg, 'commands', 'ship.md'), '---\ndescription: Ship the release\ndisable-model-invocation: true\n---\nbody');
    write(join(cfg, 'commands', 'nodesc.md'), 'no frontmatter at all');
    write(join(plug, 'commands', 'team', 'go.md'), '---\ndescription: Rotate the staging credentials\n---\nbody');
    write(join(cfg, 'settings.json'), JSON.stringify({ enabledPlugins: { 'rev@mkt': true, 'off@mkt': false, 'gone@mkt': true } }));
    write(join(cfg, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: {
      'rev@mkt': [{ installPath: plug, lastUpdated: '2026-01-01' }], 'off@mkt': [{ installPath: join(dir, 'plug-off') }] } }));
    const { skills, missingPlugins } = scanSkills({ configDir: cfg, cwd: proj });
    const by = Object.fromEntries(skills.map((s) => [s.id, s]));
    check(Object.keys(by).sort().join() === 'alpha,local,manual,rev:review,rev:team:go,ship', 'user, project and enabled plugin skills and commands found; disabled plugin skipped');
    check(by.ship.kind === 'command' && !by.ship.modelInvoked && by['rev:team:go'].modelInvoked, 'commands are scanned with their invocation setting and folder namespace; one with no description is skipped');
    check(by.alpha.source === 'user' && by.alpha.editable && by.alpha.modelInvoked, 'user skill is editable and model-invoked');
    check(by.local.source === 'project' && by.local.projectRoot === proj, 'project skill carries its root');
    check(by['rev:review'].source === 'plugin' && !by['rev:review'].editable, 'plugin skill is not editable and is namespaced');
    check(by.manual.modelInvoked === false && by.manual.contextTokens === 0, 'user-invoked skill has no context load');
    check(by.alpha.contextTokens > 0, 'model-invoked skill has a context load');
    check(missingPlugins.join() === 'gone@mkt', 'enabled but uninstalled plugin reported');
    check(projectKey('D:\\Jason\\AITuning') === 'D--Jason-AITuning', 'project key matches the transcript folder naming');

    // ---------- collisions and briefs ----------
    const pairs = findCollisions(skills);
    check(pairs.length === 1 && pairs[0].aId !== undefined && [pairs[0].aId, pairs[0].bId].sort().join() === 'alpha,rev:review', 'overlapping model-invoked pair found');
    check(pairs[0].shared.length > 0, 'shared terms named');
    check(!pairs.some((p) => [p.aId, p.bId].includes('manual')), 'user-invoked skills are not compared');
    const fixes = fixOptions(by.alpha, by['rev:review'], { rev: 3 }).map((f) => f.fix);
    check(fixes.includes('Narrow') && fixes.includes('Route') && fixes.includes('Disable plugin') && !fixes.includes('Merge'), 'fix options follow editability');
    check(fixOptions(by.alpha, by.local).some((f) => f.fix === 'Merge'), 'merge offered when both are editable');
    const same = fixOptions({ id: 'p:a', plugin: 'p', editable: false }, { id: 'p:b', plugin: 'p', editable: false }, { p: 2 }).map((f) => f.fix);
    check(same.includes('Report to the plugin owner') && !same.includes('Disable plugin') && same.includes('Route'), 'two skills of one plugin: report, not disable the plugin');
    const brief = briefFor(by.alpha, by['rev:review'], { usage: { range: { from: '2026-01-01T00:00:00Z', to: '2026-02-01T00:00:00Z' }, perSkill: { alpha: { auto: 2, manual: 1 } } } });
    check(brief.includes('Skill A: alpha (user, editable, model-invoked)') && brief.includes('not editable'), 'brief states source and editability');
    check(brief.includes('A 2 auto-fired, 1 typed') && brief.includes('B unknown'), 'brief carries usage where known');
    check(brief.includes('<three or more>') && brief.includes('Edit only: ') && brief.includes(by.alpha.path), 'brief leaves the dev slots and names only editable files');

    // ---------- usage ----------
    const projects = join(dir, 'projects');
    const asst = (skill) => JSON.stringify({ type: 'assistant', timestamp: '2026-03-02T10:00:00.000Z', message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill } }] } });
    // Three shapes seen in real transcripts: name first, message first, and the array form.
    const typed = (name) => JSON.stringify({ type: 'user', timestamp: '2026-03-02T10:01:00.000Z', message: { role: 'user', content: `<command-name>/${name}</command-name>\n <command-message>${name}</command-message>` } });
    const typedMessageFirst = (name) => JSON.stringify({ type: 'user', timestamp: '2026-03-02T10:02:00.000Z', message: { role: 'user', content: `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>\n<command-args>x</command-args>` } });
    const typedArray = (name) => JSON.stringify({ type: 'user', timestamp: '2026-03-02T10:03:00.000Z', message: { role: 'user', content: [{ type: 'text', text: `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>` }] } });
    const decoy = JSON.stringify({ type: 'api-request-shape', timestamp: '2026-03-01T09:00:00.000Z', shape: { tools: [{ name: 'Skill' }], system: '<command-name>/alpha</command-name>' } });
    write(join(projects, projectKey(proj), 's1.jsonl'), [decoy, asst('alpha'), asst('alpha'), typed('alpha'), typedMessageFirst('alpha'), typedArray('alpha'), typed('model'), asst('local'), 'not json {"name":"Skill"} "type":"assistant"'].join('\n') + '\n');
    write(join(projects, projectKey(proj), 's1', 'subagents', 'a.jsonl'), asst('rev:review') + '\n');
    write(join(projects, '-other', 's2.jsonl'), [asst('alpha'), asst('local')].join('\n') + '\n');
    const usage = await scanUsage(projects, skills);
    check(usage.perSkill.alpha.auto === 3 && usage.perSkill.alpha.manual === 3, 'auto and typed uses counted in every transcript shape; decoy ignored');
    check(!usage.perSkill.model, 'a command that is not a skill is ignored');
    check(usage.perSkill['rev:review'].auto === 1, 'subagent transcript counted');
    check(usage.sessions === 2 && usage.files === 3, 'sessions exclude subagent files');
    check(usage.range.from === '2026-03-01T09:00:00.000Z', 'range starts at the earliest first line');
    const sum = summarize(usage, skills, { barely: 1, keyOf: (s) => projectKey(s.projectRoot) });
    const row = Object.fromEntries(sum.rows.map((r) => [r.id, r]));
    check(row.local.auto === 1, 'a project skill is judged over its own project only');
    check(row.alpha.uses === 6, 'a user skill is judged over every project');
    check(sum.idle.count === 3 && sum.idle.contextTokens === row['rev:review'].contextTokens + row.local.contextTokens + row['rev:team:go'].contextTokens, 'barely used counts model-invoked skills at or below the limit');
    check(summarize(usage, skills, { barely: 0, keyOf: (s) => projectKey(s.projectRoot) }).idle.count === 1, 'a limit of zero flags only skills never used');
    check(sum.plugins.rev.skills === 2 && sum.plugins.rev.uses === 1, 'plugin summary groups skills and commands');
    const none = await scanUsage(join(dir, 'missing'), skills);
    check(none.files === 0 && none.range.from === null, 'missing projects folder gives an empty result');

    // ---------- session: guards, API, child ----------
    const fakePath = join(dir, 'fake-claude.cjs');
    writeFileSync(fakePath, FAKE_CLAUDE);
    const pidFile = join(dir, 'child.pid');
    process.env.FAKE_PID_FILE = pidFile;
    const base = { cwd: proj, configDir: cfg, open: false, command: [process.execPath, fakePath], graceMs: 200, connectTimeoutMs: 5000 };
    const lock = (n) => join(dir, `lock-${n}.json`);
    const start = (n, extra = {}) => {
      let ready; const p = new Promise((r) => { ready = r; });
      const session = runSession({ ...base, lockPath: lock(n), onReady: ready, ...extra });
      return { session, ready: p };
    };
    const get = (port, path, { method = 'GET', headers = {}, body } = {}) => new Promise((res, rej) => {
      const r = http.request({ host: '127.0.0.1', port, path, method, headers: { host: `127.0.0.1:${port}`, ...headers } }, (resp) => {
        const chunks = []; resp.on('data', (c) => chunks.push(c)); resp.on('end', () => res({ status: resp.statusCode, body: Buffer.concat(chunks).toString(), headers: resp.headers }));
      });
      r.on('error', rej); if (body) r.write(body); r.end();
    });
    const sse = (port, token) => {
      const events = []; let req;
      const ready = new Promise((r) => {
        req = http.request({ host: '127.0.0.1', port, path: `/events?t=${token}`, headers: { host: `127.0.0.1:${port}` } }, (resp) => {
          let b = ''; resp.on('data', (c) => { b += c; let i; while ((i = b.indexOf('\n\n')) >= 0) { events.push(b.slice(0, i)); b = b.slice(i + 2); } });
          r();
        });
        req.on('error', () => {}); req.end();
      });
      return { events, ready, drop: () => req.destroy() };
    };
    const waitFor = async (fn, ms = 4000) => { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await new Promise((r) => setTimeout(r, 20)); } return false; };

    const s1 = start(1);
    const { port, token, url } = await s1.ready;
    const t = `t=${token}`;
    const origin = `http://127.0.0.1:${port}`;
    check((await get(port, '/api/state')).status === 403, 'no token rejected');
    check((await get(port, `/api/state?${t}`, { headers: { host: `evil.test:${port}` } })).status === 403, 'foreign host rejected');
    check((await get(port, `/exit?${t}`, { method: 'POST', headers: { origin: 'null' }, body: '{}' })).status === 403, 'null origin rejected');
    const page = await get(port, `/?${t}`);
    check(page.status === 200 && page.body.includes('<main') && /default-src 'none'/.test(page.headers['content-security-policy']), 'page served with a CSP');
    const state = JSON.parse((await get(port, `/api/state?${t}`)).body);
    check(state.skills.length === 6 && state.claude.state !== undefined, 'state lists the skill set and the child state');
    const col = JSON.parse((await get(port, `/api/collisions?${t}`)).body);
    check(col.pairs.length === 1 && col.pairs[0].fixes.length > 0, 'collisions endpoint returns pairs with fixes');
    const a = encodeURIComponent(by.alpha.path), b = encodeURIComponent(by['rev:review'].path);
    check((await get(port, `/api/brief?${t}&a=${a}&b=${b}`)).body.startsWith('Resolve a collision'), 'brief endpoint renders');
    check((await get(port, `/api/brief?${t}&a=${encodeURIComponent(join(dir, 'outside.md'))}&b=${b}`)).status === 404, 'brief refuses a path the scan did not find');
    check((await get(port, `/api/examples?${t}&path=${encodeURIComponent(join(dir, 'x'))}`)).status === 404, 'examples refuse an unknown path');
    const us = await get(port, `/api/usage?${t}`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ barely: 1 }) });
    check(us.status === 200 && JSON.parse(us.body).rows.length === 6, 'usage endpoint scans the configured projects folder');

    const stream = sse(port, token);
    await stream.ready;
    check((await get(port, `/api/ask?${t}`, { method: 'POST', headers: { origin }, body: '{"text":"   "}' })).status === 400, 'empty question rejected');
    const ask = await get(port, `/api/ask?${t}`, { method: 'POST', headers: { origin }, body: JSON.stringify({ text: 'review a PR' }) });
    check(ask.status === 202, 'question accepted');
    check(await waitFor(() => stream.events.some((e) => e.includes('"type":"done"'))), 'answer completes over the event stream');
    const answer = stream.events.filter((e) => e.includes('"type":"delta"')).map((e) => JSON.parse(e.split('data: ')[1]).text).join('');
    check(answer === 'Use diagram for: review a PR', 'deltas stream in order');
    check((await get(port, `/api/ask?${t}`, { method: 'POST', headers: { origin }, body: JSON.stringify({ text: 'follow up' }) })).status === 202, 'a follow-up goes to the same child');
    await waitFor(() => stream.events.filter((e) => e.includes('"type":"done"')).length === 2);
    const childPid = Number(readFileSync(pidFile, 'utf8'));
    check(alive(childPid), 'child is running while the page is open');

    // A second session from the same directory reuses the first.
    const again = await runSession({ ...base, lockPath: lock(1) });
    check(again.status === 'already-running' && again.url === url, 'second session reuses the open one');

    check((await get(port, `/exit?${t}`, { method: 'POST', headers: { origin }, body: '{}' })).status === 204, 'exit accepted');
    check((await s1.session).status === 'exit', 'exit ends the session');
    check(!existsSync(lock(1)), 'lock removed on exit');
    check(await waitFor(() => !alive(childPid), 3000), 'child stopped on exit');

    // Tab closed: the event stream drops and does not return within the grace period.
    const s2 = start(2, { useChild: false });
    const r2 = await s2.ready;
    const st2 = sse(r2.port, r2.token); await st2.ready; st2.drop();
    check((await s2.session).status === 'closed', 'dropped tab ends as closed');

    // A tab that reconnects within the grace period keeps the session.
    const s3 = start(3, { useChild: false, graceMs: 400 });
    const r3 = await s3.ready;
    const st3 = sse(r3.port, r3.token); await st3.ready; st3.drop();
    const st3b = sse(r3.port, r3.token); await st3b.ready;
    await new Promise((r) => setTimeout(r, 600));
    check((await get(r3.port, `/ping?t=${r3.token}`)).status === 200, 'a reload within the grace period keeps the session');
    const exit3 = await get(r3.port, `/exit?t=${r3.token}`, { method: 'POST', headers: { origin: `http://127.0.0.1:${r3.port}` }, body: '{}' }).catch(() => ({ status: 0 }));
    check(exit3.status === 204, 'the Exit response reaches the page when there is no child to wait for');
    await s3.session;

    // Idle: no action on the page for idleMs.
    const s4 = start(4, { useChild: false, idleMs: 300 });
    const r4 = await s4.ready;
    const st4 = sse(r4.port, r4.token); await st4.ready;
    check((await s4.session).status === 'idle', 'inactivity ends the session even with a tab open');

    // No tab ever connects.
    const s5 = start(5, { useChild: false, connectTimeoutMs: 200 });
    check((await s5.ready) && (await s5.session).status === 'closed', 'no tab within the connect timeout ends as closed');

    // A hung child is killed, not left behind.
    process.env.FAKE_HANG = '1';
    const s6 = start(6);
    const r6 = await s6.ready;
    await get(r6.port, `/api/ask?t=${r6.token}`, { method: 'POST', headers: { origin: `http://127.0.0.1:${r6.port}` }, body: '{"text":"x"}' });
    await waitFor(() => existsSync(pidFile) && alive(Number(readFileSync(pidFile, 'utf8'))), 1000);
    const hungPid = Number(readFileSync(pidFile, 'utf8'));
    await get(r6.port, `/exit?t=${r6.token}`, { method: 'POST', headers: { origin: `http://127.0.0.1:${r6.port}` }, body: '{}' });
    await s6.session;
    delete process.env.FAKE_HANG;
    check(await waitFor(() => !alive(hungPid), 3000), 'a child that ignores stdin closing is killed');

    // A missing claude command is reported, not thrown.
    const s7 = start(7, { command: 'skill-mechanic-no-such-command' });
    const r7 = await s7.ready;
    await get(r7.port, `/api/ask?t=${r7.token}`, { method: 'POST', headers: { origin: `http://127.0.0.1:${r7.port}` }, body: '{"text":"x"}' }).catch(() => {});
    await waitFor(async () => false, 300);
    const st7 = JSON.parse((await get(r7.port, `/api/state?t=${r7.token}`)).body);
    check(st7.claude.state === 'unavailable' && /not found/.test(st7.claude.message), 'missing claude reported as unavailable');
    await get(r7.port, `/exit?t=${r7.token}`, { method: 'POST', headers: { origin: `http://127.0.0.1:${r7.port}` }, body: '{}' });
    await s7.session;
  } finally {
    delete process.env.FAKE_PID_FILE;
    rmSync(dir, { recursive: true, force: true });
  }
  log(failed ? `selftest: ${failed} failure(s)` : 'selftest: ok');
  process.exit(failed ? 1 : 0);
}
