// The Suggest tab's session: one long-lived `claude -p` child with streaming input, started when the page opens and
// stopped when it closes. It sees the developer's real skill listing (the Skill tool must be enabled for the listing to
// exist) and is told not to invoke anything; that instruction is the only guard against an invocation.
import { spawn, execFileSync } from 'node:child_process';

// User-invoked skills carry no description in a session's context, so the child cannot see them. The server adds them.
export function systemPrompt(userInvoked) {
  const manual = userInvoked.map((s) => `- /${s.id}: ${s.description.replace(/\s+/g, ' ').slice(0, 220)}`).join('\n');
  return [
    'You are the Suggest tab of skill-mechanic, a page that helps a developer choose among the skills available to this session.',
    'For the task the developer describes, recommend one to three skills. For each: its exact name, whether the agent fires it on its own (model-invoked) or the developer types it (user-invoked, as /name), and one line on why it fits.',
    'Use only skills from your skill listing or from the user-invoked list below. Do not invoke any skill and do not use any tool. If none fits, say so and name the closest. Answer in under 150 words.',
    manual ? `\nUser-invoked skills (not in your listing; the developer types /name):\n${manual}` : '',
  ].join('\n');
}

export function killTree(child) {
  if (!child?.pid) return;
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else child.kill('SIGKILL');
  } catch { /* already gone */ }
}

// onEvent receives { type: 'state', state, message? } | { type: 'delta', text } | { type: 'done', ok, text? }.
export function createChild({ cwd, command = process.env.SKILL_MECHANIC_CLAUDE || 'claude', prompt, onEvent }) {
  let child = null;
  let state = 'idle'; // idle | starting | warm | busy | unavailable | stopped
  let message = '';
  let buf = '';
  let sawDelta = false;
  let pendingHooks = 0;
  let startedAt = 0;
  let warmTimer = null;

  const setState = (s, m = '') => { state = s; message = m; onEvent({ type: 'state', state: s, message: m }); };

  function start() {
    if (child || state === 'unavailable' || state === 'stopped') return;
    setState('starting');
    startedAt = Date.now();
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--no-session-persistence', '--tools', 'Skill', '--strict-mcp-config', '--append-system-prompt', prompt];
    // command is a program name, or [program, ...leading arguments] (the tests run a fake through node).
    const [exe, ...lead] = Array.isArray(command) ? command : [command];
    try {
      child = spawn(exe, [...lead, ...args], { cwd, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch (e) { return setState('unavailable', String(e.message)); }
    child.on('error', (e) => { child = null; setState('unavailable', e.code === 'ENOENT' ? 'The claude command was not found on PATH.' : String(e.message)); });
    child.on('exit', () => {
      const was = state;
      child = null;
      clearTimeout(warmTimer);
      if (was === 'busy') onEvent({ type: 'done', ok: false, text: 'The Claude session ended before it answered.' });
      if (was !== 'stopped' && was !== 'unavailable') setState('idle', 'The Claude session ended. Ask again to start a new one.');
    });
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); handle(line); }
    });
    child.stdin.on('error', () => {});
    // Warm once the startup hooks have answered; with no hooks at all, after a short wait.
    warmTimer = setTimeout(() => { if (state === 'starting' && pendingHooks === 0) setState('warm'); }, 10_000);
  }

  function handle(line) {
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    if (ev.type === 'system' && ev.subtype === 'hook_started') pendingHooks++;
    if (ev.type === 'system' && ev.subtype === 'hook_response') {
      pendingHooks = Math.max(0, pendingHooks - 1);
      if (pendingHooks === 0 && state === 'starting') setState('warm');
    }
    if (ev.type === 'stream_event' && ev.event?.type === 'content_block_delta' && ev.event.delta?.type === 'text_delta') {
      sawDelta = true;
      onEvent({ type: 'delta', text: ev.event.delta.text });
    }
    if (ev.type === 'result') {
      const text = !sawDelta && typeof ev.result === 'string' ? ev.result : undefined;
      setState('warm');
      onEvent({ type: 'done', ok: !ev.is_error, text });
    }
  }

  function ask(text) {
    if (state === 'busy') return { ok: false, error: 'An answer is still streaming.' };
    if (state === 'unavailable' || state === 'stopped') return { ok: false, error: message || 'The Claude session is not available.' };
    if (!child) start();
    if (!child) return { ok: false, error: message || 'The Claude session could not start.' };
    sawDelta = false;
    setState('busy');
    child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n');
    return { ok: true };
  }

  // Ends stdin so the child exits on its own, then kills the tree if it has not exited shortly after.
  function stop() {
    clearTimeout(warmTimer);
    const c = child;
    state = 'stopped';
    if (!c) return Promise.resolve();
    return new Promise((resolve) => {
      const t = setTimeout(() => { killTree(c); resolve(); }, 2000);
      c.once('exit', () => { clearTimeout(t); resolve(); });
      try { c.stdin.end(); } catch { killTree(c); }
    });
  }

  return { start, ask, stop, get state() { return state; }, get message() { return message; }, get pid() { return child?.pid ?? null; }, get startedAt() { return startedAt; } };
}
