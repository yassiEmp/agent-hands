// Bring the human to the browser when the agent needs them.
//
// Windows: summon.ps1 (toast, taskbar flash, raise once typing stops).
// macOS: a notification, then the browser app is brought forward once the
// keyboard and mouse go quiet (ioreg HIDIdleTime). No permission needed.
// Linux (X11): notify-send, an urgency hint, and a raise through wmctrl or
// xdotool once xprintidle reports a quiet gap. Without an idle clock there is
// no raise, only the notification and the hint: raising while someone types
// would send their keystrokes into the sign-in form. Wayland: notification only,
// since no client may raise another app's window there.
//
// Target.activateTarget switches tabs inside the browser, but a browser behind
// the editor stays behind it. summon.ps1 adds the OS part: a toast, a taskbar
// flash, and a raise of the window once the user stops typing elsewhere.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { notify, waitQuiet, linuxWindows, linuxFlash, linuxRaise, macApp, macRaise, hasX11 } from './desktop.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'summon.ps1');
const CACHE = path.join(os.homedir(), '.agent-browser', 'humanize');

// A keystroke 3 s ago means the user is mid-sentence somewhere else.
export const QUIET_MS = 3000;
const WAIT_MS = 6000;
// The first run compiles the helper, which measured 14 s for approve.ps1.
const BUDGET_MS = 25000;

async function browserPid(cdp) {
  const r = await cdp.send('SystemInfo.getProcessInfo', {}, null).catch(() => null);
  return r?.processInfo?.find(p => p.type === 'browser')?.id ?? null;
}

// Resolves { found, raised, flashed, toast, idleMs } or { skipped: reason }.
export async function summon(cdp, { message, title = '' } = {}) {
  if (process.env.AGENT_HANDS_NO_SUMMON) return { skipped: 'AGENT_HANDS_NO_SUMMON is set' };
  const pid = await browserPid(cdp);
  if (!pid) return { skipped: 'the browser did not report its process id' };
  if (process.platform === 'darwin') return summonMac(pid, message);
  if (process.platform !== 'win32') return summonLinux(pid, message, title);

  const source = fs.readFileSync(SCRIPT, 'utf8');
  const hash = crypto.createHash('sha1').update(source).digest('hex').slice(0, 12);
  try { fs.mkdirSync(CACHE, { recursive: true }); } catch { /* compiles in memory */ }

  return new Promise(resolve => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(source, 'utf16le').toString('base64')], {
      env: {
        ...process.env,
        AGENT_HANDS_PID: String(pid),
        AGENT_HANDS_TITLE: title,
        AGENT_HANDS_MESSAGE: message,
        AGENT_HANDS_QUIET_MS: String(QUIET_MS),
        AGENT_HANDS_WAIT_MS: String(WAIT_MS),
        AGENT_HANDS_DLL: path.join(CACHE, `summon-${hash}.dll`),
      },
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    let out = '';
    const timer = setTimeout(() => { child.kill(); resolve({ skipped: 'summon timed out' }); }, BUDGET_MS);
    child.stdout.on('data', d => { out += d; });
    child.on('close', () => {
      clearTimeout(timer);
      child.stdout.destroy();
      try { resolve(JSON.parse(out.trim().split('\n').pop())); } catch { resolve({ skipped: 'summon gave no result' }); }
    });
    child.on('error', () => { clearTimeout(timer); resolve({ skipped: 'powershell did not start' }); });
  });
}

const TOAST_TITLE = 'agent-hands needs you';

async function summonMac(pid, message) {
  const out = { found: false, raised: false, flashed: false, toast: false, idleMs: 0 };
  const app = macApp(pid);
  out.found = Boolean(app.found);
  if (app.name) out.title = app.name;
  out.toast = notify(TOAST_TITLE, message);
  if (!out.found) return out;
  const idle = await waitQuiet(QUIET_MS, WAIT_MS);
  out.idleMs = idle ?? 0;
  if (idle !== null && idle >= QUIET_MS) out.raised = macRaise(pid);
  return out;
}

async function summonLinux(pid, message, title) {
  const out = { found: false, raised: false, flashed: false, toast: false, idleMs: 0 };
  const frames = linuxWindows(pid);
  const frame = (title && frames.find(f => f.title.includes(title))) || frames[0];
  out.toast = notify(TOAST_TITLE, message);
  if (!frame) {
    if (!hasX11()) out.note = 'no X11 display: notification only';
    return out;
  }
  out.found = true;
  out.title = frame.title;
  out.flashed = linuxFlash(frame.id);
  const idle = await waitQuiet(QUIET_MS, WAIT_MS);
  if (idle === null) { out.note = 'no idle clock (install xprintidle): not raised'; return out; }
  out.idleMs = idle;
  if (idle >= QUIET_MS) out.raised = linuxRaise(frame.id);
  return out;
}
