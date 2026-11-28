// End-to-end check on a real browser: launch, snapshot, fill, click, read, select-all, a long
// rich-editor paste through the system clipboard (and the clipboard given back), and the desktop
// helpers summon uses. Runs in CI on ubuntu (under Xvfb) and macOS, with the runner's Chrome.
//
//   node scripts/e2e.mjs [--browser chrome] [--exe path]
//
// Exits non-zero on the first failed check, printing what it saw.

import http from 'node:http';
import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileP = promisify(execFile);
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'agent-hands.mjs');
const argv = process.argv.slice(2);
const flag = n => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };
const browser = flag('--browser') || 'chrome';
const exe = flag('--exe');
const results = [];
let failed = 0;

function check(name, ok, detail = '') {
  results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
  console.log(results.at(-1));
  if (!ok) failed++;
}

// Async on purpose: the test page is served from this process, so a blocking
// exec would stall the server while the browser waits for it.
async function hands(args, { allowFail = false } = {}) {
  try {
    const { stdout } = await execFileP(process.execPath, [BIN, ...args, '--json'], {
      encoding: 'utf8', timeout: 90000,
      env: { ...process.env, AGENT_HANDS_NO_STAR: '1' },
    });
    const line = stdout.trim().split('\n').filter(l => l.startsWith('{')).pop();
    return line ? JSON.parse(line) : { raw: stdout };
  } catch (e) {
    if (allowFail) return { ok: false, error: String(e.stderr || e.message) };
    throw new Error(`agent-hands ${args.join(' ')} failed:\n${e.stdout || ''}\n${e.stderr || e.message}`);
  }
}

const PAGE = `<!doctype html><title>agent-hands e2e</title>
<input id="name" value="old value" style="width:300px">
<button id="go" onclick="document.getElementById('out').textContent='clicked:'+document.getElementById('name').value">Go</button>
<div id="ed" contenteditable="true" style="min-height:60px;border:1px solid #000;margin-top:10px"></div>
<p id="out">idle</p><p id="pastes">0</p>
<script>
  document.getElementById('ed').addEventListener('paste', () => {
    const p = document.getElementById('pastes'); p.textContent = String(Number(p.textContent) + 1);
  });
</script>`;

const server = http.createServer((_, res) => { res.setHeader('content-type', 'text/html'); res.end(PAGE); });
await new Promise(r => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;

const profile = path.join(os.tmpdir(), `agent-hands-e2e-${Date.now()}`);
let pid = null;
try {
  console.log(`platform ${process.platform}, node ${process.versions.node}`);
  // doctor exits non-zero while no browser is up; only its environment block matters here.
  try { console.log(execFileSync(process.execPath, [BIN, 'doctor'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })); }
  catch (e) { console.log(String(e.stdout || '') + String(e.stderr || '')); }

  const l = await hands(['launch', url, ...(exe ? ['--exe', exe] : ['--browser', browser]), '--profile', profile]);
  check('launch', l.ok && /^\d+$/.test(String(l.port)), `port ${l.port}, pid ${l.pid}`);
  pid = l.pid;
  const cdp = ['--cdp', String(l.port), '--speed', '2.5'];

  const snap = await hands(['snapshot', ...cdp]);
  const refs = JSON.stringify(snap);
  check('snapshot sees the page', refs.includes('Go') && refs.includes('old value'));

  const f = await hands(['fill', '#name', `hello ${process.platform}`, ...cdp]);
  check('fill replaces the field (select-all works)', f.ok && f.replaced);
  await hands(['click', '#go', ...cdp]);
  const out = await hands(['text', '#out', ...cdp]);
  check('click ran the page handler, value replaced', out.text === `clicked:hello ${process.platform}`, out.text);

  // Mod+a then Delete clears it: Cmd on macOS, Ctrl elsewhere.
  await hands(['click', '#name', ...cdp]);
  await hands(['press', 'Mod+a', ...cdp]);
  await hands(['press', 'Delete', ...cdp]);
  await hands(['click', '#go', ...cdp]);
  const cleared = await hands(['text', '#out', ...cdp]);
  check('Mod+a selects all', cleared.text === 'clicked:', cleared.text);

  // Long text into a rich editor: a real Ctrl/Cmd+V through the OS clipboard.
  const theirs = `user clipboard ${Date.now()}`;
  const setClip = t => process.platform === 'darwin'
    ? execFileSync('pbcopy', { input: t })
    : execFileSync('xclip', ['-selection', 'clipboard', '-i'], { input: t, stdio: ['pipe', 'ignore', 'ignore'] });
  const getClip = () => process.platform === 'darwin'
    ? execFileSync('pbpaste', { encoding: 'utf8' })
    : execFileSync('xclip', ['-selection', 'clipboard', '-o'], { encoding: 'utf8' });
  let clipOk = true;
  try { setClip(theirs); } catch (e) { clipOk = false; console.log('could not seed the clipboard:', e.message); }
  const long = 'agent-hands paste test. '.repeat(20).trim();
  const p = await hands(['fill', '#ed', long, '--paste', ...cdp]);
  check('long text goes in with a real paste', p.ok && p.method === 'clipboard', `method ${p.method}${p.note ? ', ' + p.note : ''}`);
  const ed = await hands(['text', '#ed', ...cdp]);
  check('pasted text landed', ed.text?.trim() === long, `${ed.text?.length} chars`);
  const pastes = await hands(['text', '#pastes', ...cdp]);
  check('page got a trusted paste event', pastes.text === '1', `paste events ${pastes.text}`);
  if (clipOk) {
    const back = getClip();
    check("user's clipboard given back", back === theirs, JSON.stringify(back.slice(0, 40)));
  }

  // The desktop half of the sign-in handoff, through the same code path the CLI uses.
  const { summon } = await import(path.join(ROOT, 'cli', 'summon.mjs'));
  const fake = { send: async () => ({ processInfo: [{ type: 'browser', id: pid }] }) };
  const s = await summon(fake, { message: 'e2e: sign in please', title: 'agent-hands e2e' });
  console.log('summon ->', JSON.stringify(s));
  check('summon found the browser', s.found === true, JSON.stringify(s));
  check('summon raised it after a quiet gap', s.raised === true, `idleMs ${s.idleMs}`);
  if (process.platform === 'darwin') check('summon notification', s.toast === true);
} catch (e) {
  check('run', false, e.message);
} finally {
  if (pid) { try { process.kill(pid); } catch { /* gone */ } }
  server.close();
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* still locked */ }
  console.log(`\n${results.length - failed}/${results.length} checks passed on ${process.platform}`);
  process.exit(failed ? 1 : 0);
}
