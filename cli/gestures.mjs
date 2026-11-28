// Gestures. Each returns a plain object so --json can print it directly.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execSync } from 'node:child_process';
import { hasAgentBrowser } from './env.mjs';
import { rand, sleep, lognormal, moveDuration, bezierPath } from './motion.mjs';

const TICK_MS = 10; // 100Hz dispatch; Chrome coalesces to a 60-125Hz trace
const STATE = path.join(os.homedir(), '.agent-browser', 'humanize');

// ------------------------------------------------------- cursor state

const posFile = session => path.join(STATE, `${session}.pos`);

export function readPos(session) {
  try {
    const [x, y] = fs.readFileSync(posFile(session), 'utf8').split(',').map(Number);
    if (Number.isFinite(x) && Number.isFinite(y)) return { x, y };
  } catch { /* first gesture of the session */ }
  return null;
}

function writePos(session, x, y) {
  fs.mkdirSync(STATE, { recursive: true });
  fs.writeFileSync(posFile(session), `${Math.round(x)},${Math.round(y)}`);
}

// ------------------------------------------------------------- mouse

function dispatchMove(cdp, x, y, held = false) {
  cdp.fire('Input.dispatchMouseEvent', {
    type: 'mouseMoved', x: Math.round(x), y: Math.round(y),
    timestamp: Date.now() / 1000, pointerType: 'mouse',
    ...(held ? { button: 'left', buttons: 1 } : {}),
  });
}

export async function moveTo(cdp, session, to, width, speed, { held = false } = {}) {
  const from = readPos(session) || { x: rand(80, 400), y: rand(300, 600) };
  const dist = Math.hypot(to.x - from.x, to.y - from.y);
  if (dist < 2) return { points: 0, ms: 0, overshoot: false };

  const steps = Math.max(8, Math.round(moveDuration(dist, width, speed) / TICK_MS));

  // Long reaches overshoot then correct. This is the strongest human signature
  // and the one straight-line automation never produces.
  const overshoot = dist > 180 && Math.random() < 0.75;
  const aim = overshoot ? { x: to.x + rand(-14, 14), y: to.y + rand(-14, 14) } : to;

  const t0 = Date.now();
  for (const p of bezierPath(from, aim, steps)) {
    dispatchMove(cdp, p.x, p.y, held);
    await sleep(TICK_MS);
  }
  if (overshoot) {
    await sleep(lognormal(45, 0.4, 140));
    for (const p of bezierPath(aim, to, Math.round(rand(5, 9)))) {
      dispatchMove(cdp, p.x, p.y, held);
      await sleep(TICK_MS);
    }
  }
  writePos(session, to.x, to.y);
  return { points: steps, ms: Date.now() - t0, overshoot };
}

export async function clickAt(cdp, session, to, width, speed) {
  const move = await moveTo(cdp, session, to, width, speed);
  await sleep(lognormal(90, 0.45, 320)); // settle before pressing
  // A target inside a cross-origin frame gets its press in the frame's own
  // session, in frame coordinates. In a background tab Chromium's map of where
  // the frame sits goes stale after a scroll, and a page-level press at the
  // right point landed on the parent page: focus never reached the field and
  // fill typed into nothing. Measured 22 Oct 2026; the frame session hit it.
  const frame = to.frame ? await attachFrame(cdp, to.frame.targetId) : null;
  const at = frame ? { x: to.x - to.frame.ox, y: to.y - to.frame.oy } : to;
  const base = {
    x: Math.round(at.x), y: Math.round(at.y),
    button: 'left', clickCount: 1, pointerType: 'mouse',
  };
  try {
    if (frame) cdp.fire('Input.dispatchMouseEvent', { ...base, type: 'mouseMoved', buttons: 0 }, frame);
    // buttons is the bitmask a pointerdown handler reads. Without it Chrome
    // reports buttons:0 on the press, and an app that checks event.buttons
    // sees a press with no button down. Figma's "New file" ignored exactly that.
    cdp.fire('Input.dispatchMouseEvent', { ...base, buttons: 1, type: 'mousePressed', timestamp: Date.now() / 1000 }, frame);
    await sleep(lognormal(72, 0.35, 200)); // button dwell
    cdp.fire('Input.dispatchMouseEvent', { ...base, buttons: 0, type: 'mouseReleased', timestamp: Date.now() / 1000 }, frame);
  } finally {
    if (frame) {
      await cdp.send('Runtime.evaluate', { expression: '0' }, frame).catch(() => {});   // flush before detaching
      await cdp.send('Target.detachFromTarget', { sessionId: frame }, null).catch(() => {});
    }
  }
  return move;
}

async function attachFrame(cdp, targetId) {
  try {
    return (await cdp.send('Target.attachToTarget', { targetId, flatten: true }, null)).sessionId;
  } catch { return null; }
}

// Press at one point, travel with the button held, release at another. A
// drawn shape, a slider, a range of cells: none of them can be done with a
// click. The travel is the same Bezier path a move uses, so the held stroke
// looks like the free one.
export async function dragTo(cdp, session, from, to, width, speed) {
  await moveTo(cdp, session, from, width, speed);
  await sleep(lognormal(90, 0.45, 320));
  const at = p => ({ x: Math.round(p.x), y: Math.round(p.y), button: 'left', clickCount: 1, pointerType: 'mouse' });
  cdp.fire('Input.dispatchMouseEvent', { ...at(from), buttons: 1, type: 'mousePressed', timestamp: Date.now() / 1000 });
  await sleep(lognormal(110, 0.35, 300)); // the hand settles before it pulls
  const move = await moveTo(cdp, session, to, width, speed, { held: true });
  await sleep(lognormal(80, 0.4, 260));
  cdp.fire('Input.dispatchMouseEvent', { ...at(to), buttons: 0, type: 'mouseReleased', timestamp: Date.now() / 1000 });
  return move;
}

// ---------------------------------------------------------- keyboard

// Select the field's whole contents so the next keystroke replaces it.
// Without this, callers resort to dozens of ArrowRight + Backspace presses,
// one process each.
// macOS: Ctrl+A is the Emacs "line start" binding there, not select-all, so it
// is Cmd+A. CDP key events on macOS do not run editing shortcuts on their own,
// so the keydown also names the command, as Puppeteer does.
export const MAC = process.platform === 'darwin';
export async function selectAll(cdp) {
  const base = { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: MAC ? 4 : 2 };
  cdp.fire('Input.dispatchKeyEvent', { ...base, type: 'rawKeyDown', ...(MAC ? { commands: ['selectAll'] } : {}) });
  await sleep(lognormal(60, 0.3, 160));
  cdp.fire('Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
  await sleep(lognormal(90, 0.35, 250));
}

// control: { order(n), end() } from hurry.mjs. An order can raise the speed
// or hand the rest of the text to Input.insertText, as a person who gives up
// typing and pastes.
export async function typeText(cdp, text, speed, control = null) {
  const t0 = Date.now();
  const chars = [...text];
  for (let n = 0; n < chars.length; n++) {
    const o = control?.order(n);
    if (o?.speed > 0) speed = o.speed;
    if (o?.paste) {
      await sleep(lognormal(260, 0.4, 700) / speed);
      await cdp.send('Input.insertText', { text: chars.slice(n).join('') });
      return { chars: chars.length, ms: Date.now() - t0, typed: n, pasted: chars.length - n };
    }
    const ch = chars[n];
    // Insertion happens on `char`. keyDown must not carry text or every
    // character lands twice.
    cdp.fire('Input.dispatchKeyEvent', { type: 'keyDown', key: ch });
    cdp.fire('Input.dispatchKeyEvent', { type: 'char', text: ch, unmodifiedText: ch, key: ch });
    await sleep(lognormal(48, 0.32, 150) / speed);          // dwell
    cdp.fire('Input.dispatchKeyEvent', { type: 'keyUp', key: ch });

    let flight = lognormal(95, 0.5, 400) / speed;
    if (ch === ' ') flight *= rand(1.1, 1.8);               // word boundaries lag
    if (Math.random() < 0.03) flight += rand(250, 900);     // occasional think-pause
    await sleep(flight);
  }
  return { chars: [...text].length, ms: Date.now() - t0 };
}

export const KEYS = {
  Enter: { code: 'Enter', key: 'Enter', vk: 13, text: '\r' },
  Tab: { code: 'Tab', key: 'Tab', vk: 9, text: '\t' },
  Escape: { code: 'Escape', key: 'Escape', vk: 27 },
  Backspace: { code: 'Backspace', key: 'Backspace', vk: 8 },
  Delete: { code: 'Delete', key: 'Delete', vk: 46 },
  End: { code: 'End', key: 'End', vk: 35 },
  Home: { code: 'Home', key: 'Home', vk: 36 },
  ArrowDown: { code: 'ArrowDown', key: 'ArrowDown', vk: 40 },
  ArrowUp: { code: 'ArrowUp', key: 'ArrowUp', vk: 38 },
  ArrowLeft: { code: 'ArrowLeft', key: 'ArrowLeft', vk: 37 },
  ArrowRight: { code: 'ArrowRight', key: 'ArrowRight', vk: 39 },
};

// "Mod" is the platform's shortcut key: Cmd on macOS, Ctrl elsewhere.
const MODIFIERS = { alt: 1, option: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, shift: 8,
  mod: process.platform === 'darwin' ? 4 : 2 };

// macOS editing shortcuts. CDP key events there do not run them by themselves
// (the menu, not the key, owns the command), so the keydown names the command.
const MAC_COMMANDS = { a: 'selectAll', c: 'copy', x: 'cut', v: 'paste', z: 'undo' };
function macCommands(k) {
  if (process.platform !== 'darwin' || !(k.modifiers & 4)) return null;
  const ch = String(k.key).toLowerCase();
  if (ch === 'z' && (k.modifiers & 8)) return ['redo'];
  return MAC_COMMANDS[ch] ? [MAC_COMMANDS[ch]] : null;
}
const PUNCT = { ' ': ['Space', 32], '/': ['Slash', 191], '.': ['Period', 190], ',': ['Comma', 188],
  '-': ['Minus', 189], '=': ['Equal', 187], ';': ['Semicolon', 186], "'": ['Quote', 222],
  '[': ['BracketLeft', 219], ']': ['BracketRight', 221], '\\': ['Backslash', 220], '`': ['Backquote', 192] };

// "Enter", "r", "/", "Ctrl+z", "Shift+Enter". A shortcut is one key with
// modifiers held, so a canvas app's whole toolbar is reachable from here.
function keyFrom(name) {
  const parts = name.split('+');
  const last = parts.length > 1 && name.endsWith('+') ? '+' : parts.pop();
  let modifiers = 0;
  for (const m of parts) {
    const bit = MODIFIERS[m.toLowerCase()];
    if (!bit) return null;
    modifiers |= bit;
  }
  const ALIAS = { Down: 'ArrowDown', Up: 'ArrowUp', Left: 'ArrowLeft', Right: 'ArrowRight',
    Esc: 'Escape', Return: 'Enter', Space: ' ', Del: 'Delete' };
  const named = KEYS[ALIAS[last] ?? last];
  if (named) return { ...named, modifiers };
  if (ALIAS[last] === ' ') return { key: ' ', code: 'Space', vk: 32, text: ' ', modifiers };
  if (last.length !== 1) return null;
  const ch = last;
  if (/[a-z]/i.test(ch)) return { key: ch, code: 'Key' + ch.toUpperCase(), vk: ch.toUpperCase().charCodeAt(0), text: ch, modifiers };
  if (/[0-9]/.test(ch)) return { key: ch, code: 'Digit' + ch, vk: ch.charCodeAt(0), text: ch, modifiers };
  const p = PUNCT[ch];
  return { key: ch, code: p ? p[0] : '', vk: p ? p[1] : 0, text: ch, modifiers };
}

export async function pressKey(cdp, name, speed) {
  const k = keyFrom(name);
  if (!k) {
    const err = new Error(`unknown key "${name}". A single character, one of ${Object.keys(KEYS).join(', ')}, or a shortcut like Ctrl+z, Shift+Enter.`);
    err.code = 'EUSAGE';
    throw err;
  }
  // Text is inserted on the char event. With Ctrl or Alt held the key is a
  // command, and sending text would insert a letter as well.
  // Cmd is a command key too on macOS.
  const inserts = k.text && !(k.modifiers & (MAC ? 7 : 3));
  const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, modifiers: k.modifiers };
  const commands = macCommands(k);
  await sleep(lognormal(140, 0.4, 400) / speed); // humans pause before committing
  cdp.fire('Input.dispatchKeyEvent', { ...base, type: inserts ? 'keyDown' : 'rawKeyDown', ...(commands ? { commands } : {}) });
  if (inserts) cdp.fire('Input.dispatchKeyEvent', { ...base, type: 'char', text: k.text, unmodifiedText: k.text });
  await sleep(lognormal(70, 0.35, 200) / speed);
  cdp.fire('Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
  return { key: name };
}

// ------------------------------------------------------------ scroll

// CDP wheel events are dropped while the window is backgrounded: they route
// through the compositor, which throttling stops. Mouse moves survive because
// they do not. So drive the scroller directly, keeping the burst-and-pause
// rhythm a wheel produces. The native `scroll` event still fires, so lazy
// loading and IntersectionObserver behave normally. Pages listening for
// `wheel` specifically will not see it.
// The element that actually scrolls: the nearest ancestor with overflow and
// room to move, else the window. Many apps (docs sites, dashboards, chat UIs)
// scroll an inner container and never the window, so window.scrollBy moved
// nothing there and a click aimed at an offscreen ref landed outside the
// viewport. Measured on docs.stripe.com, 22 Oct 2026. Found again on every
// step, so nothing is stored on the page.
// Per axis: carousels and wide tables scroll sideways.
export const SCROLLER = (axis = 'y') => `(el => {
  for (let n = el && el.parentElement; n; n = n.parentElement) {
    const s = getComputedStyle(n);
    if (/(auto|scroll|overlay)/.test(s.overflow${axis.toUpperCase()})
        && n.scroll${axis === 'x' ? 'Width' : 'Height'} > n.client${axis === 'x' ? 'Width' : 'Height'} + 1) return n;
  }
  return window;
})`;
const CENTRE = 'document.elementFromPoint(innerWidth / 2, innerHeight / 2)';

// near: a page expression for the element to bring into view. Without it, the
// scroller under the middle of the viewport moves, which is what a wheel does.
// session: scroll inside a frame's own document instead of the page.
// axis 'x' scrolls sideways; deltaY is then the horizontal distance.
export async function scrollBy(cdp, deltaY, speed, { near = CENTRE, session, axis = 'y' } = {}) {
  const sideways = axis === 'x';
  const t0 = Date.now();
  const dir = Math.sign(deltaY);
  const total = Math.abs(deltaY);
  let done = 0;
  // The scroller is found once and held as a remote object, which the page
  // cannot see. Finding it on every frame sent the whole element search ~400
  // times per long scroll; a hidden tab ran them slowly and the final read
  // waited for all of them: +1.5 to 2.5 s on a far Wikipedia ref.
  const group = `agent-hands-scroll-${process.pid}-${t0}`;
  const held = await cdp.send('Runtime.evaluate',
    { expression: `${SCROLLER(axis)}(${near})`, objectGroup: group }, session).catch(() => null);
  const objectId = held?.result?.objectId;
  const step = d => objectId
    ? cdp.fire('Runtime.callFunctionOn', { objectId, functionDeclaration: 'function (x, y) { this.scrollBy(x, y); }',
        arguments: [{ value: sideways ? d : 0 }, { value: sideways ? 0 : d }] }, session)
    : cdp.fire('Runtime.evaluate', { expression: `${SCROLLER(axis)}(${near}).scrollBy(${sideways ? d : 0},${sideways ? 0 : d})` }, session);

  try {
    while (done < total) {
      const notch = Math.min(total - done, rand(90, 190));
      const frames = Math.max(3, Math.round(notch / 22));
      let prev = 0;
      for (let i = 1; i <= frames; i++) {
        const eased = 1 - Math.pow(1 - i / frames, 3);
        const at = notch * eased;
        step(dir * (at - prev));
        prev = at;
        await sleep(16);
      }
      done += notch;
      await sleep(rand(70, 260) / speed); // pause between bursts
    }
    const read = sideways ? 'Math.round(s === window ? scrollX : s.scrollLeft)' : 'Math.round(s === window ? scrollY : s.scrollTop)';
    // The held scroller is gone after a navigation, and detached after a
    // re-render. A fresh search then gives the position the page shows.
    const last = objectId && await cdp.send('Runtime.callFunctionOn', { objectId, returnByValue: true,
      functionDeclaration: `function () { const s = this; return s === window || s.isConnected ? ${read} : null; }` }, session)
      .catch(() => null);
    const y = last?.result?.value ?? (await cdp.send('Runtime.evaluate', { returnByValue: true,
      expression: `(s => ${read})(${SCROLLER(axis)}(${near}))` }, session)).result?.value;
    return { pixels: deltaY, ms: Date.now() - t0, y };
  } finally {
    if (objectId) cdp.send('Runtime.releaseObjectGroup', { objectGroup: group }, session).catch(() => {});
  }
}

// ------------------------------------------------- element resolution

// Ranked, never first-match. A search box whose aria-label is "Search" must
// not beat the button whose text is "Search".
const RESOLVER = `(t => {
  const els = [...document.querySelectorAll('a,button,input,textarea,select,[role=button],[onclick]')];
  const score = e => {
    const own = (e.innerText || '').trim().toLowerCase();
    const alt = (e.getAttribute('aria-label') || e.value || '').trim().toLowerCase();
    if (!own.includes(t) && !alt.includes(t)) return -1;
    const r = e.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return -1;
    let s = 0;
    if (own === t || alt === t) s += 40;
    if (own.includes(t)) s += 20;
    if (/^(BUTTON|A)$/.test(e.tagName)) s += 15;
    if (e.type === 'submit') s += 15;
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.tagName)) s -= 10;
    return s;
  };
  return els.map(e => [e, score(e)]).filter(p => p[1] >= 0)
            .sort((a, b) => b[1] - a[1])[0]?.[0] || null;
})`;

// A form field by the words next to it. Labels are what a human reads, so a
// batch written before the page is seen can still name the right box. Exact
// match beats contains; two equal candidates is an error, never a guess.
const LABELLED = `(t => {
  const norm = s => (s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
  const CTRL = 'input,textarea,select,[contenteditable],[role=textbox],[role=combobox]';
  const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const hits = new Map();
  const add = (e, name) => { if (e && vis(e) && !hits.has(e)) hits.set(e, name); };
  for (const l of document.querySelectorAll('label')) {
    const n = norm(l.innerText);
    if (!n.includes(t)) continue;
    add(l.control || (l.htmlFor && document.getElementById(l.htmlFor)) || l.querySelector(CTRL), n);
  }
  for (const e of document.querySelectorAll(CTRL)) {
    const n = norm(e.getAttribute('aria-label') || e.placeholder || e.name);
    if (n && n.includes(t)) add(e, n);
  }
  const all = [...hits.entries()];
  const exact = all.filter(([, n]) => n === t);
  const best = exact.length ? exact : all;
  return { el: best[0]?.[0] || null, names: best.length > 1 ? best.map(([, n]) => n.slice(0, 40)) : null };
})`;

// The page-side expression that yields the element a target names. Shared by
// click, fill and wait so "the same target as click" is literally true.
export function finderFor({ selector, text, label } = {}) {
  if (label) return `${LABELLED}(${JSON.stringify(label.toLowerCase())}).el`;
  if (text) return `${RESOLVER}(${JSON.stringify(text.toLowerCase())})`;
  return `document.querySelector(${JSON.stringify(selector ?? '')})`;
}

// The box, and what a press at its centre would actually hit. A modal
// backdrop, a cookie banner or a drawer sits above the target and takes the
// press; the click then reports success and nothing happened. Measured on
// Figma, 9 Sep 2026: every click for twelve invocations landed on a tinted
// modal background. So the element under the aim point is reported too.
export const BOX = `(el => {
  if (!el) return null;
  el.scrollIntoView({ block: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
  const top = document.elementFromPoint(cx, cy);
  const covered = top && top !== el && !el.contains(top) && !top.contains(el);
  const label = n => n.tagName.toLowerCase() + (n.id ? '#' + n.id : '')
    + (typeof n.className === 'string' && n.className ? '.' + n.className.trim().split(/\\s+/).slice(0, 2).join('.') : '')
    + ((n.innerText || '').trim() ? ' "' + (n.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 40) + '"' : '');
  return { x: cx, y: cy, w: r.width, h: r.height, tag: el.tagName, coveredBy: covered ? label(top) : null };
})`;

export function refuseCovered(box, what, force) {
  if (!box || !box.coveredBy || force) return;
  const err = new Error(
    `${what} is covered by ${box.coveredBy}.\n` +
    `  A press there hits the cover, not the target, and the click does nothing.\n` +
    `  A dialog or banner is probably open: press Escape, or click the cover's button.\n` +
    `  --force clicks through anyway.`);
  err.code = 'ECOVERED';
  throw err;
}

// Resolve an agent-browser snapshot ref (@e12) by asking agent-browser for its
// box. Refs carry frame context, so this reaches inside cross-origin iframes
// that `--text` and `--xy` cannot: page JS is blocked there, but CDP is not.
export function resolveRef(session, ref) {
  // Validate before building a shell string. agent-browser is a .cmd shim on
  // Windows, so it needs a shell; an args array plus shell:true is deprecated
  // and unescaped. Whitelisting both inputs makes interpolation safe.
  if (!/^[\w.-]+$/.test(session)) {
    const err = new Error(`invalid session name "${session}"`); err.code = 'EUSAGE'; throw err;
  }
  if (!/^@?[a-zA-Z]\d+$/.test(ref)) {
    const err = new Error(`invalid ref "${ref}". Expected a snapshot ref such as @e12.`);
    err.code = 'EUSAGE'; throw err;
  }

  if (!hasAgentBrowser()) {
    const err = new Error(
      `${ref} is not a ref this CLI minted, and agent-browser is not on PATH to ask.\n` +
      `  fix: agent-hands snapshot    then use one of the @e refs it prints.`);
    err.code = 'ENOTFOUND';
    throw err;
  }

  const run = sub => execSync(`agent-browser --session ${session} ${sub} ${ref}`,
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  try { run('scrollintoview'); } catch { /* already in view, or not scrollable */ }

  let out;
  try {
    out = run('get box');
  } catch (e) {
    const err = new Error(
      `could not read box for ${ref}. Refs go stale on every page change.\n` +
      `  fix: agent-hands snapshot    then use the new ref.`
    );
    err.code = 'ENOTFOUND';
    throw err;
  }

  const num = key => {
    const m = out.match(new RegExp(`${key}:\\s*(-?[\\d.]+)`));
    return m ? Number(m[1]) : null;
  };
  const x = num('x'), y = num('y'), w = num('width') ?? 12, h = num('height') ?? 12;
  if (x === null || y === null) {
    const err = new Error(`agent-browser returned no geometry for ${ref}`);
    err.code = 'ENOTFOUND';
    throw err;
  }
  if (w < 1 || h < 1) {
    const err = new Error(`${ref} has zero size, so it cannot be clicked. It may be hidden.`);
    err.code = 'ENOTFOUND';
    throw err;
  }
  return {
    x: x + w / 2 + rand(-w / 5, w / 5),
    y: y + h / 2 + rand(-h / 5, h / 5),
    w, h, tag: ref,
  };
}

export async function resolveTarget(cdp, { selector, text, label, force = false }) {
  if (label) {
    const names = await cdp.evaluate(`${LABELLED}(${JSON.stringify(label.toLowerCase())}).names`);
    if (names) {
      const err = new Error(
        `label "${label}" matches ${names.length} fields:\n` +
        names.map(n => `  "${n}"`).join('\n') +
        `\n  Use the full label, a selector, or --ref from: agent-hands snapshot`);
      err.code = 'EUSAGE';
      throw err;
    }
  }
  const box = await cdp.evaluate(`${BOX}(${finderFor({ selector, text, label })})`);

  if (!box) {
    const what = label ? `label "${label}"` : text ? `text "${text}"` : `selector "${selector}"`;
    const err = new Error(
      `no element matched ${what}.\n` +
      `  hint: run \`agent-hands snapshot\` to see what is on the page.`
    );
    err.code = 'ENOTFOUND';
    throw err;
  }
  refuseCovered(box, label ? `label "${label}"` : text ? `text "${text}"` : `"${selector}"`, force);
  // Aim off-centre. Humans do not hit the exact middle of a button.
  return {
    x: box.x + rand(-box.w / 5, box.w / 5),
    y: box.y + rand(-box.h / 5, box.h / 5),
    w: box.w, h: box.h, tag: box.tag,
  };
}
