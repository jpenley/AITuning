#!/usr/bin/env node
// Runs one skill-mechanic session: a local page for browsing the skill set, asking which skill fits a task, seeing which
// skills collide, and counting which skills actually fire. The session ends when the tab closes, the Exit button is
// pressed, the process is interrupted, or it sits idle; it then stops its Claude child, removes its lock, prints one
// line on stdout, and exits 0. Built to run in the background so the calling session sees almost nothing.
//
//   node skill-mechanic.mjs serve [--no-open] [--no-claude] [--idle <min>] [--grace <s>] [--connect-timeout <s>] [--print-url]
//   node skill-mechanic.mjs scan            print the skill set and context load as JSON
//   node skill-mechanic.mjs usage [--barely <n>]   count skill use in local transcripts, as JSON
//   node skill-mechanic.mjs --selftest
// serve: opens the page in the default browser unless --no-open. A second serve from the same directory while one is
//   open reopens the first page and exits. --idle ends the session after <min> minutes with no action on the page
//   (default 30); --grace is how long a disconnected tab may take to reconnect, e.g. on reload (default 20);
//   --connect-timeout ends it when no tab connects within <s> (default 120). --print-url writes the URL to stderr.
// Output: one line on stdout ("skill-mechanic closed." or "skill-mechanic already open."); diagnostics go to stderr. Exit 0, or 1 on
//   a usage or startup error.
// Security: binds 127.0.0.1 on a random port; every request needs the per-session token; POSTs need this origin; the
//   Host header must match (DNS rebinding); the page escapes every value read from skill files and transcripts; the API
//   only reads files it found by scanning. Transcripts are counted in place; no content leaves the machine. The Suggest
//   child receives only what the developer types plus the user-invoked skills' names and descriptions.
import http from 'node:http';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scanSkills, configDirOf, projectKey } from './scan.mjs';
import { findCollisions, fixOptions, briefFor } from './collisions.mjs';
import { scanUsage, summarize } from './usage.mjs';
import { createChild, systemPrompt } from './child.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MAX_BODY = 100_000;
const log = (s) => process.stderr.write(`skill-mechanic: ${s}\n`);

const CSP = ["default-src 'none'", "script-src 'self' 'unsafe-inline'", "style-src 'unsafe-inline'", "img-src 'self' data:",
  "connect-src 'self'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'"].join('; ');

function send(res, code, body, type = 'text/plain; charset=utf-8', page = false) {
  const headers = { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
  if (page) Object.assign(headers, { 'content-security-policy': CSP, 'x-frame-options': 'DENY' });
  res.writeHead(code, headers);
  res.end(body);
}
const json = (res, code, obj) => send(res, code, JSON.stringify(obj), 'application/json');

function readBody(req, res, cb) {
  const chunks = [];
  let size = 0;
  req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { send(res, 413, 'too large'); req.destroy(); } else chunks.push(c); });
  req.on('end', () => {
    if (size > MAX_BODY) return;
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return send(res, 400, 'invalid JSON'); }
    cb(body);
  });
}

function openBrowser(url) {
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', `"${url}"`]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsVerbatimArguments: process.platform === 'win32' });
    child.on('error', () => log('could not open a browser; run again with --print-url'));
    child.unref();
  } catch { log('could not open a browser; run again with --print-url'); }
}

const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// One session per working directory: its project skills differ from another directory's.
export const lockPathFor = (cwd) => join(tmpdir(), `skill-mechanic-${createHash('sha1').update(resolve(cwd)).digest('hex').slice(0, 12)}.lock.json`);

function ping(lock) {
  return new Promise((done) => {
    const req = http.get({ host: '127.0.0.1', port: lock.port, path: `/ping?t=${lock.token}`, headers: { host: `127.0.0.1:${lock.port}` }, timeout: 1500 }, (r) => {
      let b = ''; r.on('data', (c) => (b += c)); r.on('end', () => done(r.statusCode === 200 && b === 'skill-mechanic'));
    });
    req.on('error', () => done(false));
    req.on('timeout', () => { req.destroy(); done(false); });
  });
}

async function liveLock(lockPath) {
  let lock;
  try { lock = JSON.parse(readFileSync(lockPath, 'utf8')); } catch { return null; }
  if (lock && pidAlive(lock.pid) && await ping(lock)) return lock;
  try { unlinkSync(lockPath); } catch { /* already gone */ }
  return null;
}

// Positive trigger prompts from the evaluation toolkit's cases, when it is installed beside the skills.
function exampleDirs(configDir) {
  return [join(HERE, '..', '..', '..', '..', '..', 'evals', 'cases'), join(configDir, 'aituning', 'evals', 'cases')];
}
function examplesFor(name, dirs) {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) return [];
  for (const d of dirs) {
    try {
      const j = JSON.parse(readFileSync(join(d, `${name}.json`), 'utf8'));
      return (j.trigger?.positive ?? []).map((p) => p.prompt).filter((p) => typeof p === 'string').slice(0, 3);
    } catch { /* not in this folder */ }
  }
  return [];
}

// Resolves with { status } once the session ends; never exits the process itself.
export async function runSession(opts = {}) {
  const {
    cwd = process.cwd(), configDir = configDirOf(), open = true, useChild = true, idleMs = 30 * 60_000, graceMs = 20_000,
    connectTimeoutMs = 120_000, lockPath = lockPathFor(cwd), command, onReady = () => {},
  } = opts;

  const existing = await liveLock(lockPath);
  if (existing) {
    if (open) openBrowser(existing.url);
    return { status: 'already-running', url: existing.url };
  }

  const token = randomBytes(24).toString('hex');
  const page = readFileSync(join(HERE, 'page.html'), 'utf8');
  const dirs = exampleDirs(configDir);
  let { skills, missingPlugins } = scanSkills({ configDir, cwd });
  const pluginCounts = () => skills.reduce((m, s) => { if (s.plugin) m[s.plugin] = (m[s.plugin] ?? 0) + 1; return m; }, {});
  const publicSkill = (s) => ({ id: s.id, name: s.name, source: s.source, plugin: s.plugin, path: s.path, description: s.description, modelInvoked: s.modelInvoked, editable: s.editable, contextTokens: s.contextTokens });
  const byPath = (p) => skills.find((s) => s.path === p);
  let usageRaw = null;
  let usageRunning = false;
  const clients = new Set();
  let graceTimer = null, connectTimer = null, idleTimer = null;
  let lastAction = Date.now();
  let ended = false;
  let resolveSession;
  const done = new Promise((r) => { resolveSession = r; });
  const broadcast = (event, data) => { for (const c of clients) c.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };

  const child = useChild
    ? createChild({
      cwd, command, prompt: systemPrompt(skills.filter((s) => !s.modelInvoked)),
      onEvent: (e) => broadcast('child', e),
    })
    : null;

  const server = http.createServer((req, res) => {
    try { handle(req, res); } catch (e) { send(res, 500, 'server error'); log(`request failed: ${e?.message ?? e}`); }
  });
  await new Promise((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok); });
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  const url = `${origin}/?t=${token}`;

  try { writeFileSync(lockPath, JSON.stringify({ pid: process.pid, port, token, url, cwd: resolve(cwd), startedAt: new Date().toISOString() }), { mode: 0o600 }); }
  catch (e) { log(`could not write the lock file: ${e.message}`); }

  const armIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => (Date.now() - lastAction >= idleMs ? end('idle') : armIdle()), Math.max(50, idleMs - (Date.now() - lastAction)));
  };
  armIdle();
  connectTimer = setTimeout(() => end('closed'), connectTimeoutMs);
  child?.start();
  if (open) openBrowser(url);
  onReady({ url, port, token, lockPath });

  function handle(req, res) {
    const u = new URL(req.url, origin);
    if (req.headers.host !== `127.0.0.1:${port}`) return send(res, 403, 'bad host');
    if (u.pathname === '/favicon.ico') return send(res, 204, '');
    if (u.searchParams.get('t') !== token) return send(res, 403, 'bad token');
    if (req.method === 'POST' && req.headers.origin !== origin) return send(res, 403, 'bad origin');
    const q = (k) => u.searchParams.get(k);

    if (req.method === 'GET') {
      if (u.pathname === '/ping') return send(res, 200, 'skill-mechanic');
      if (u.pathname === '/events') return events(req, res);
      lastAction = Date.now();
      if (u.pathname === '/') return send(res, 200, page, 'text/html; charset=utf-8', true);
      if (u.pathname === '/api/state') {
        if (q('refresh')) ({ skills, missingPlugins } = scanSkills({ configDir, cwd }));
        return json(res, 200, {
          cwd: resolve(cwd), configDir, skills: skills.map(publicSkill), missingPlugins,
          claude: child ? { state: child.state, message: child.message } : { state: 'unavailable', message: 'Started without a Claude session.' },
          hasUsage: !!usageRaw,
        });
      }
      if (u.pathname === '/api/collisions') {
        const counts = pluginCounts();
        const pairs = findCollisions(skills).map((p) => {
          const a = byPath(p.a), b = byPath(p.b);
          return { ...p, a: publicSkill(a), b: publicSkill(b), fixes: fixOptions(a, b, counts) };
        });
        return json(res, 200, { pairs });
      }
      if (u.pathname === '/api/brief') {
        const a = byPath(q('a')), b = byPath(q('b'));
        if (!a || !b) return send(res, 404, 'unknown skill');
        const summary = usageRaw ? { ...usageRaw } : null;
        return send(res, 200, briefFor(a, b, { usage: summary, fix: q('fix') || null }));
      }
      if (u.pathname === '/api/examples') {
        const s = byPath(q('path'));
        return s ? json(res, 200, { prompts: examplesFor(s.name, dirs) }) : send(res, 404, 'unknown skill');
      }
    }
    if (req.method === 'POST' && ['/api/usage', '/api/ask', '/exit'].includes(u.pathname)) {
      return readBody(req, res, (body) => {
        lastAction = Date.now();
        if (ended) return send(res, 409, 'session ended');
        if (u.pathname === '/exit') { send(res, 204, ''); return void end('exit'); }
        if (u.pathname === '/api/ask') {
          const text = typeof body.text === 'string' ? body.text.trim().slice(0, 4000) : '';
          if (!text) return send(res, 400, 'empty question');
          if (!child) return json(res, 503, { error: 'Started without a Claude session.' });
          const r = child.ask(text);
          return r.ok ? send(res, 202, '') : json(res, r.error?.includes('streaming') ? 409 : 503, { error: r.error });
        }
        const barely = Number.isInteger(body.barely) && body.barely >= 0 ? body.barely : 2;
        const reply = () => json(res, 200, { range: usageRaw.range, files: usageRaw.files, sessions: usageRaw.sessions, ...summarize(usageRaw, skills, { barely, keyOf: (s) => projectKey(s.projectRoot) }) });
        if (usageRaw && !body.rescan) return reply(); // a changed threshold reuses the counts already read
        if (usageRunning) return send(res, 409, 'a scan is already running');
        usageRunning = true;
        scanUsage(join(configDir, 'projects'), skills).then((raw) => { usageRaw = raw; reply(); })
          .catch((e) => { send(res, 500, 'scan failed'); log(`usage scan failed: ${e.message}`); })
          .finally(() => { usageRunning = false; });
      });
    }
    return send(res, 404, 'not found');
  }

  function events(req, res) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(': connected\n\n');
    clients.add(res);
    clearTimeout(graceTimer);
    clearTimeout(connectTimer);
    const ping2 = setInterval(() => res.write(': ping\n\n'), 15_000);
    req.on('close', () => {
      clearInterval(ping2);
      clients.delete(res);
      if (!ended && clients.size === 0) graceTimer = setTimeout(() => end('closed'), graceMs);
    });
  }

  async function end(status) {
    if (ended) return;
    ended = true;
    clearTimeout(graceTimer); clearTimeout(connectTimer); clearTimeout(idleTimer);
    if (child) await child.stop();
    for (const c of clients) { c.write(`event: done\ndata: ${JSON.stringify(status)}\n\n`); c.end(); }
    server.close();
    await new Promise((r) => setTimeout(r, 100)); // let the response that triggered the end (Exit's 204) reach its socket
    server.closeAllConnections?.();
    try { if (JSON.parse(readFileSync(lockPath, 'utf8')).pid === process.pid) unlinkSync(lockPath); } catch { /* lock already gone */ }
    resolveSession({ status });
  }

  const onSignal = () => void end('interrupted');
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  done.then(() => { process.off('SIGINT', onSignal); process.off('SIGTERM', onSignal); });
  return done;
}

// ---------- CLI ----------

function flag(argv, name) { const i = argv.indexOf(name); return i > -1 ? Number(argv[i + 1]) : undefined; }

async function main(argv) {
  if (argv[0] === '--selftest') return (await import('./selftest.mjs')).selftest();
  const cmd = argv[0];
  const fail = (m) => { process.stderr.write(`${m}\n`); process.exit(1); };
  if (cmd === 'scan') {
    const { skills, missingPlugins } = scanSkills({});
    const bySource = {};
    for (const s of skills) bySource[s.source] = (bySource[s.source] ?? 0) + 1;
    const model = skills.filter((s) => s.modelInvoked);
    process.stdout.write(JSON.stringify({
      total: skills.length, bySource, modelInvoked: model.length, userInvoked: skills.length - model.length,
      contextTokens: model.reduce((n, s) => n + s.contextTokens, 0), missingPlugins,
      skills: skills.map((s) => ({ id: s.id, source: s.source, modelInvoked: s.modelInvoked, contextTokens: s.contextTokens })),
    }, null, 2) + '\n');
    return;
  }
  if (cmd === 'usage') {
    const barely = flag(argv, '--barely') ?? 2;
    const { skills } = scanSkills({});
    const raw = await scanUsage(join(configDirOf(), 'projects'), skills);
    process.stdout.write(JSON.stringify({ range: raw.range, files: raw.files, sessions: raw.sessions, ...summarize(raw, skills, { barely, keyOf: (s) => projectKey(s.projectRoot) }) }, null, 2) + '\n');
    return;
  }
  if (cmd !== 'serve') return fail('usage: skill-mechanic serve [--no-open] [--no-claude] [--idle <min>] [--grace <s>] [--connect-timeout <s>] [--print-url] | scan | usage [--barely <n>] | --selftest');
  for (const name of ['--idle', '--grace', '--connect-timeout']) {
    const v = flag(argv, name);
    if (v !== undefined && !(v > 0)) return fail(`${name} needs a positive number`);
  }
  try {
    const r = await runSession({
      open: !argv.includes('--no-open'), useChild: !argv.includes('--no-claude'),
      idleMs: (flag(argv, '--idle') ?? 30) * 60_000, graceMs: (flag(argv, '--grace') ?? 20) * 1000,
      connectTimeoutMs: (flag(argv, '--connect-timeout') ?? 120) * 1000,
      onReady: ({ url }) => { if (argv.includes('--print-url')) log(`open ${url}`); },
    });
    process.stdout.write(r.status === 'already-running' ? 'skill-mechanic already open.\n' : 'skill-mechanic closed.\n', () => process.exit(0));
  } catch (e) {
    fail(`skill-mechanic: could not serve: ${e.message}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
