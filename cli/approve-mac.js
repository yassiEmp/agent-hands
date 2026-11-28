// macOS approver for the "Allow remote debugging?" prompt. JXA, run by approve.mjs through
// `osascript -l JavaScript`. Writes one JSON line per event to stdout, like approve.ps1.
//
// Needs the Accessibility permission for the app that runs agent-hands (Terminal, iTerm,
// VS Code, Cursor...): System Settings > Privacy & Security > Accessibility. Without it,
// System Events refuses and this prints {"ev":"error","reason":"accessibility"} once, and the
// connect waits for the human to click, exactly as with no approver at all.
//
// Input from the environment:
//   AGENT_HANDS_ALLOW       newline-separated "Allow" words, lowercased
//   AGENT_HANDS_PARENT_PID  exit when this process is gone
//
// Structural guard, as on Windows: the real prompt has three buttons (Disable in settings,
// Allow, Cancel). Only a small browser window with at least three buttons and exactly one
// "Allow" match is clicked. Big windows (the browser frames) are never walked.

ObjC.import('Foundation');
ObjC.import('stdlib');

var BROWSERS = ['Google Chrome', 'Google Chrome Beta', 'Google Chrome Dev', 'Google Chrome Canary',
  'Microsoft Edge', 'Microsoft Edge Beta', 'Microsoft Edge Dev', 'Microsoft Edge Canary',
  'Brave Browser', 'Chromium', 'Vivaldi'];

function env(name) { try { return ObjC.unwrap($.NSProcessInfo.processInfo.environment.objectForKey(name)) || ''; } catch (e) { return ''; } }

function emit(o) {
  var s = $(JSON.stringify(o) + '\n').dataUsingEncoding($.NSUTF8StringEncoding);
  $.NSFileHandle.fileHandleWithStandardOutput.writeData(s);
}

function label(b) {
  var n = '';
  try { n = b.name() || ''; } catch (e) {}
  if (!n) { try { n = b.title() || ''; } catch (e) {} }
  if (!n) { try { n = b.description() || ''; } catch (e) {} }
  return String(n).trim();
}

function run() {
  ObjC.import('AppKit');
  var allow = env('AGENT_HANDS_ALLOW').split('\n').map(function (s) { return s.trim().toLowerCase(); }).filter(Boolean);
  var parent = parseInt(env('AGENT_HANDS_PARENT_PID'), 10) || 0;
  var se = Application('System Events');
  var deadline = Date.now() + 120000;
  var warned = false;
  var seen = {};
  while (Date.now() < deadline) {
    if (parent && $.system('kill -0 ' + parent + ' 2>/dev/null') !== 0) return '';
    try {
      for (var i = 0; i < BROWSERS.length; i++) {
        var procs = se.processes.whose({ name: BROWSERS[i] })();
        for (var p = 0; p < procs.length; p++) {
          var wins = procs[p].windows();
          for (var w = 0; w < wins.length; w++) {
            var size;
            try { size = wins[w].size(); } catch (e) { continue; }
            if (!size || size[0] > 900 || size[1] > 700) continue;
            var all;
            try { all = wins[w].entireContents(); } catch (e) { continue; }
            var buttons = [];
            for (var k = 0; k < all.length; k++) {
              try { if (all[k].role() === 'AXButton') buttons.push(all[k]); } catch (e) {}
            }
            if (buttons.length < 3) continue;
            var names = buttons.map(label);
            var hits = [];
            for (var b = 0; b < buttons.length; b++) if (allow.indexOf(names[b].toLowerCase()) >= 0) hits.push(b);
            if (hits.length !== 1) {
              var key = names.join('|');
              if (!seen[key]) { seen[key] = 1; emit({ ev: 'unmatched', process: BROWSERS[i], names: names }); }
              continue;
            }
            emit({ ev: 'clicked', process: BROWSERS[i], name: names[hits[0]] });
            try { buttons[hits[0]].click(); } catch (e) { try { buttons[hits[0]].actions.byName('AXPress').perform(); } catch (e2) {} }
          }
        }
      }
    } catch (e) {
      var msg = String(e);
      if (!warned && /not allowed|assistive|-1719|-25211|-1743|authoriz/i.test(msg)) {
        warned = true;
        emit({ ev: 'error', reason: 'accessibility', detail: msg });
      }
    }
    delay(0.3);
  }
  return '';
}
