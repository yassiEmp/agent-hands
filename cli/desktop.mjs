// Small desktop helpers for macOS and Linux, used where Windows has its own PowerShell path.
//
// Everything here is best-effort and never throws into a command: a missing tool means the
// feature degrades (no toast, no raise, a human clicks), it never breaks a click or a fill.
//
// macOS uses what ships with the OS: osascript (AppleScript and JXA), ioreg, pbcopy/pbpaste,
// open. Linux uses the usual desktop tools when present: notify-send, wmctrl or xdotool,
// xprintidle, wl-copy/wl-paste (Wayland), xclip or xsel (X11), and python3 with gi (AT-SPI).

import { execFileSync, spawn } from 'node:child_process';
import { whichSync } from './env.mjs';

const quiet = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 };

export function run(cmd, args, opts = {}) {
  try { return execFileSync(cmd, args, { ...quiet, ...opts }); } catch { return null; }
}

export const isWayland = () => Boolean(process.env.WAYLAND_DISPLAY) || process.env.XDG_SESSION_TYPE === 'wayland';
export const hasX11 = () => Boolean(process.env.DISPLAY);

// ---------------------------------------------------------------- clipboard (Linux)

// Which clipboard tool this session can use. Wayland first: under Wayland an X tool only
// reaches XWayland apps, and a native Wayland browser would not see it.
export function linuxClipboardTool() {
  if (isWayland() && whichSync('wl-copy') && whichSync('wl-paste')) return 'wl-clipboard';
  if (hasX11() && whichSync('xclip')) return 'xclip';
  if (hasX11() && whichSync('xsel')) return 'xsel';
  return null;
}

const CLIP = {
  'wl-clipboard': {
    read: () => run('wl-paste', ['--no-newline', '--type', 'text']),
    write: t => spawnInput('wl-copy', ['--type', 'text/plain;charset=utf-8'], t),
    clear: () => run('wl-copy', ['--clear']),
  },
  xclip: {
    read: () => run('xclip', ['-selection', 'clipboard', '-o']),
    write: t => spawnInput('xclip', ['-selection', 'clipboard', '-i'], t),
    clear: () => spawnInput('xclip', ['-selection', 'clipboard', '-i'], ''),
  },
  xsel: {
    read: () => run('xsel', ['--clipboard', '--output']),
    write: t => spawnInput('xsel', ['--clipboard', '--input'], t),
    clear: () => run('xsel', ['--clipboard', '--clear']),
  },
};

// X11 and Wayland clipboards are owned by a live process: xclip, xsel and wl-copy fork a child
// that serves the text until someone else takes the clipboard. execFileSync with a piped stdout
// would wait on that child forever, so stdout and stderr are ignored and only stdin is piped.
function spawnInput(cmd, args, text) {
  return new Promise((ok, bad) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'], detached: true });
    const timer = setTimeout(() => bad(new Error(`${cmd} did not take the text.`)), 5000);
    child.on('error', e => { clearTimeout(timer); bad(e); });
    child.on('exit', () => { clearTimeout(timer); ok(); });
    child.stdin.end(text);
    child.unref();
  });
}

// Same contract as the Windows helper: put the agent's text on the clipboard, and give the
// user's text back afterwards, but only while the agent's text is still there (the user may have
// copied something of their own meanwhile). Text only.
export async function borrowLinux(text) {
  const tool = linuxClipboardTool();
  if (!tool) {
    const hint = isWayland() ? 'install wl-clipboard' : 'install xclip or xsel';
    throw Object.assign(new Error(`a rich-editor paste needs a clipboard tool here (${hint}), or use --keys.`),
      { code: 'EUSAGE' });
  }
  const c = CLIP[tool];
  const theirs = c.read();
  await c.write(text);
  // The serving process is up once the write returned; give the selection owner a beat.
  await new Promise(r => setTimeout(r, 60));
  return {
    giveBack: async () => {
      const now = c.read();
      if (now !== null && now !== text) return;
      if (theirs) await c.write(theirs).catch(() => {});
      else await Promise.resolve(c.clear()).catch(() => {});
    },
  };
}

// ---------------------------------------------------------------- idle clock

// Milliseconds since the last physical input, or null when this machine has no readable clock.
export function idleMs() {
  if (process.platform === 'darwin') {
    const out = run('ioreg', ['-c', 'IOHIDSystem', '-d', '4', '-r', '-k', 'HIDIdleTime']);
    const ns = out?.match(/"HIDIdleTime"\s*=\s*(\d+)/)?.[1];
    return ns ? Math.floor(Number(ns) / 1e6) : null;
  }
  if (hasX11() && whichSync('xprintidle')) {
    const out = run('xprintidle', []);
    const ms = Number(String(out ?? '').trim());
    return Number.isFinite(ms) && out !== null ? ms : null;
  }
  return null;
}

export async function waitQuiet(quietMs, waitMs) {
  const deadline = Date.now() + waitMs;
  let last = idleMs();
  if (last === null) return null;
  while (last < quietMs && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 200));
    last = idleMs() ?? 0;
  }
  return last;
}

// ---------------------------------------------------------------- notifications

export function notify(title, message) {
  if (process.platform === 'darwin') {
    // argv, not string interpolation: a quote in the message cannot break the script.
    const ok = run('osascript', ['-e', 'on run argv', '-e',
      'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, message]);
    return ok !== null;
  }
  if (whichSync('notify-send')) {
    return run('notify-send', ['--app-name=agent-hands', '--urgency=critical', title, message]) !== null;
  }
  return false;
}

// ---------------------------------------------------------------- windows (Linux, X11)

// Top-level windows of one process: [{ id, title }], via wmctrl, else xdotool.
export function linuxWindows(pid) {
  if (!hasX11()) return [];
  if (whichSync('wmctrl')) {
    const out = run('wmctrl', ['-lp']) || '';
    const found = out.split('\n').map(l => l.match(/^(0x[0-9a-f]+)\s+-?\d+\s+(\d+)\s+\S+\s+(.*)$/i))
      .filter(m => m && Number(m[2]) === Number(pid)).map(m => ({ id: m[1], title: m[3] }));
    if (found.length) return found;                      // empty without a window manager
  }
  if (whichSync('xdotool')) {
    const ids = (run('xdotool', ['search', '--onlyvisible', '--pid', String(pid)]) || '').split('\n').filter(Boolean);
    return ids.map(id => ({ id, title: (run('xdotool', ['getwindowname', id]) || '').trim() }))
      .filter(w => w.title);
  }
  return [];
}

// An EWMH window manager is running (wmctrl -m fails without one).
const hasWM = () => whichSync('wmctrl') && run('wmctrl', ['-m']) !== null;

export function linuxFlash(id) {
  if (hasWM()) return run('wmctrl', ['-i', '-r', id, '-b', 'add,demands_attention']) !== null;
  if (whichSync('xdotool')) return run('xdotool', ['set_window', '--urgency', '1', id]) !== null;
  return false;
}

// wmctrl and `xdotool windowactivate` go through the window manager
// (_NET_ACTIVE_WINDOW). With no EWMH window manager they fail, and a plain
// raise + focus is the only thing left.
export function linuxRaise(id) {
  // wmctrl exits 0 even when no window manager is there to act on it.
  if (hasWM() && run('wmctrl', ['-i', '-a', id]) !== null) return true;
  if (whichSync('xdotool')) {
    if (run('xdotool', ['windowactivate', '--sync', id], { timeout: 3000 }) !== null) return true;
    return run('xdotool', ['windowraise', id]) !== null && run('xdotool', ['windowfocus', '--sync', id], { timeout: 3000 }) !== null;
  }
  return false;
}

// ---------------------------------------------------------------- apps (macOS)

// JXA through argv so the pid is data, not code.
const MAC_ACTIVATE = `
ObjC.import('AppKit');
function run(argv) {
  var pid = parseInt(argv[0], 10);
  var app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
  if (!app || app.isNil()) return JSON.stringify({ found: false });
  var name = ObjC.unwrap(app.localizedName);
  var bundle = app.bundleURL && !app.bundleURL.isNil() ? ObjC.unwrap(app.bundleURL.path) : null;
  if (argv[1] !== 'raise') return JSON.stringify({ found: true, name: name, bundle: bundle });
  app.unhide;
  app.activateWithOptions($.NSApplicationActivateAllWindows | $.NSApplicationActivateIgnoringOtherApps);
  delay(0.3);
  var front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
  return JSON.stringify({ found: true, name: name, bundle: bundle, raised: front.processIdentifier === pid });
}`;

export function macApp(pid, raise = false) {
  const out = run('osascript', ['-l', 'JavaScript', '-e', MAC_ACTIVATE, String(pid), raise ? 'raise' : 'look']);
  try { return JSON.parse(String(out).trim()); } catch { return { found: false }; }
}

// Newer macOS can ignore activate from a background process. LaunchServices always honours an
// `open` of the running app's bundle, which brings it forward without a new window.
export function macRaise(pid) {
  const r = macApp(pid, true);
  if (r.raised || !r.bundle) return Boolean(r.raised);
  run('open', ['-a', r.bundle]);
  return true;
}
