#!/usr/bin/env python3
# Linux approver for the "Allow remote debugging?" prompt, through AT-SPI (the accessibility bus
# every GNOME/KDE desktop runs). Spawned by approve.mjs. One JSON line per event on stdout,
# like approve.ps1.
#
# Needs python3 with gi and the Atspi typelib (Debian/Ubuntu: python3-gi gir1.2-atspi-2.0;
# Fedora: python3-gobject at-spi2-core). Chromium publishes its window UI on AT-SPI only when
# desktop accessibility is on: GNOME "Settings > Accessibility" or
# `gsettings set org.gnome.desktop.interface toolkit-accessibility true`, then restart the
# browser. Without either, this exits quietly and the connect waits for the human.
#
# Input from the environment:
#   AGENT_HANDS_ALLOW       newline-separated "Allow" words, lowercased
#   AGENT_HANDS_PARENT_PID  exit when this process is gone
#
# Structural guard, as on Windows and macOS: only a dialog with at least three push buttons and
# exactly one "Allow" match is clicked. Browser frames are never walked deeply.

import json
import os
import sys
import time

def emit(o):
    sys.stdout.write(json.dumps(o, ensure_ascii=False) + "\n")
    sys.stdout.flush()

try:
    import gi
    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi
except Exception as e:  # no gi, no typelib
    emit({"ev": "error", "reason": "no-atspi", "detail": str(e)})
    sys.exit(0)

ALLOW = [w.strip().lower() for w in os.environ.get("AGENT_HANDS_ALLOW", "").split("\n") if w.strip()]
PARENT = int(os.environ.get("AGENT_HANDS_PARENT_PID") or 0)
APPS = ("chrome", "chromium", "google-chrome", "msedge", "microsoft-edge", "brave", "brave-browser", "vivaldi")
DIALOG_ROLES = {Atspi.Role.DIALOG, Atspi.Role.ALERT, Atspi.Role.FILE_CHOOSER}

def alive(pid):
    if not pid:
        return True
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False

def buttons(node, depth=0, out=None, budget=None):
    if out is None:
        out, budget = [], [400]
    if depth > 12 or budget[0] <= 0:
        return out
    budget[0] -= 1
    try:
        role = node.get_role()
    except Exception:
        return out
    if role == Atspi.Role.PUSH_BUTTON:
        out.append(node)
        return out
    try:
        n = node.get_child_count()
    except Exception:
        return out
    for i in range(min(n, 60)):
        try:
            c = node.get_child_at_index(i)
        except Exception:
            continue
        if c is not None:
            buttons(c, depth + 1, out, budget)
    return out

def dialogs(app):
    found = []
    try:
        n = app.get_child_count()
    except Exception:
        return found
    for i in range(n):
        try:
            w = app.get_child_at_index(i)
            if w is None:
                continue
            if w.get_role() in DIALOG_ROLES:
                found.append(w)
                continue
            # Some builds nest the prompt one level under its frame.
            for j in range(min(w.get_child_count(), 30)):
                c = w.get_child_at_index(j)
                if c is not None and c.get_role() in DIALOG_ROLES:
                    found.append(c)
        except Exception:
            continue
    return found

def main():
    deadline = time.time() + 120
    seen = set()
    while time.time() < deadline:
        if not alive(PARENT):
            return
        desktop = Atspi.get_desktop(0)
        for i in range(desktop.get_child_count()):
            try:
                app = desktop.get_child_at_index(i)
                name = (app.get_name() or "").lower() if app is not None else ""
            except Exception:
                continue
            if not any(a in name for a in APPS):
                continue
            for d in dialogs(app):
                bs = buttons(d)
                if len(bs) < 3:
                    continue
                names = [(b.get_name() or "").strip() for b in bs]
                hits = [k for k, n in enumerate(names) if n.lower() in ALLOW]
                if len(hits) != 1:
                    key = "|".join(names)
                    if key not in seen:
                        seen.add(key)
                        emit({"ev": "unmatched", "process": name, "names": names})
                    continue
                b = bs[hits[0]]
                emit({"ev": "clicked", "process": name, "name": names[hits[0]]})
                try:
                    Atspi.Action.do_action(b, 0)
                except Exception:
                    try:
                        b.get_action_iface().do_action(0)
                    except Exception:
                        pass
        time.sleep(0.3)

if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
