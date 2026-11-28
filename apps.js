// Runtime guest app-launcher, Qt6 Quick (Omacalc), and ttfx screensaver fixes
// for browser mode (works live against prebuilt EROFS images without rebuilding).

const INSTALL_GUEST_SHIMS_SH = `
set -eu
U=omarchy
UID_=$(id -u "$U" 2>/dev/null || echo 1000)

# 1. Fast browser-mode uwsm-app shim: Hyprland runs directly (not under uwsm start),
#    so wayland-wm-app-daemon.service has no session pipes and stock uwsm-app hangs
#    for 10s before failing. Launch desktop entries & commands directly on Wayland.
cat > /usr/local/bin/uwsm-app <<'UWSM'
#!/bin/bash
set -u
[ "\${1:-}" = "ping" ] || [ "\${1:-}" = "stop" ] && exit 0

want_term=0
case "\${0##*/}" in
  uwsm-terminal*) want_term=1 ;;
esac

while [ "$#" -gt 0 ]; do
  case "$1" in
    --) shift; break ;;
    -T) want_term=1; shift ;;
    -t|-a|-u|-d|-s) shift 2 2>/dev/null || shift ;;
    -t*|-a*|-u*|-d*|-s*) shift ;;
    -*) shift ;;
    *) break ;;
  esac
done
[ "$#" -gt 0 ] || exit 0

UID_=$(id -u)
if [ ! -d "\${XDG_RUNTIME_DIR:-}" ]; then
  export XDG_RUNTIME_DIR="/run/user/$UID_"
fi
if [ -z "\${WAYLAND_DISPLAY:-}" ]; then
  wsock=$(ls "$XDG_RUNTIME_DIR"/wayland-* 2>/dev/null | grep -v '\\.lock$' | head -n 1 || true)
  [ -n "$wsock" ] && export WAYLAND_DISPLAY=$(basename "$wsock")
fi
if [ -z "\${HYPRLAND_INSTANCE_SIGNATURE:-}" ]; then
  hsig=$(ls "$XDG_RUNTIME_DIR/hypr" 2>/dev/null | head -n 1 || true)
  [ -n "$hsig" ] && export HYPRLAND_INSTANCE_SIGNATURE="$hsig"
fi
if [ -z "\${DBUS_SESSION_BUS_ADDRESS:-}" ] && [ -S "$XDG_RUNTIME_DIR/bus" ]; then
  export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
fi
export OMARCHY_PATH="\${OMARCHY_PATH:-/usr/share/omarchy}"
export PATH="/usr/local/bin:/usr/share/omarchy/bin:/usr/bin:/bin"
export LANG="\${LANG:-en_US.UTF-8}"
unset QT_QPA_PLATFORMTHEME
export QT_QPA_PLATFORM="\${QT_QPA_PLATFORM:-wayland;xcb}"
export QT_QUICK_BACKEND="\${QT_QUICK_BACKEND:-software}"
export QT_IMAGEIO_MAXALLOC="\${QT_IMAGEIO_MAXALLOC:-512}"
export GSK_RENDERER="\${GSK_RENDERER:-cairo}"

if [ "$#" -eq 1 ] && [[ "$1" == *.desktop ]]; then
  set -- /usr/local/bin/gtk-launch "$1"
fi

if [ "$want_term" = "1" ]; then
  if command -v xdg-terminal-exec >/dev/null 2>&1; then
    setsid -f xdg-terminal-exec "$@" </dev/null >/dev/null 2>&1 &
  else
    setsid -f foot -e "$@" </dev/null >/dev/null 2>&1 &
  fi
  exit 0
fi

setsid -f "$@" </dev/null >/dev/null 2>&1 &
exit 0
UWSM
chmod 0755 /usr/local/bin/uwsm-app

# 2. Pure-Python /usr/local/bin/gtk-launch shim: pack-pages.mjs strips tinysparql,
#    breaking /usr/bin/gtk-launch (libtinysparql-3.0.so.0 not found) and killing
#    every app in Omarchy's Apps menu (AppLibrary.qml -> uwsm-app -- gtk-launch).
cat > /usr/local/bin/gtk-launch <<'GTKL'
#!/usr/bin/python3
import configparser, os, re, shlex, subprocess, sys

args = [a for a in sys.argv[1:] if not a.startswith("-")]
if not args:
    sys.exit(1)
app = args[0]
if not app.endswith(".desktop"):
    app += ".desktop"
rest = args[1:]

dirs = [
    os.path.expanduser("~/.local/share/applications"),
    "/usr/local/share/applications",
    "/usr/share/applications",
]
desktop_file = None
for d in dirs:
    cand = os.path.join(d, app)
    if os.path.isfile(cand):
        desktop_file = cand
        break
if not desktop_file:
    sys.exit(2)

cp = configparser.ConfigParser(interpolation=None)
cp.read(desktop_file, encoding="utf-8")
if "Desktop Entry" not in cp:
    sys.exit(2)
sec = cp["Desktop Entry"]
raw_exec = sec.get("Exec", "").strip()
if not raw_exec:
    sys.exit(2)
term = sec.get("Terminal", "false").strip().lower() == "true"

tokens = []
for tok in shlex.split(raw_exec):
    cleaned = re.sub(r"%[fFuUdDnNickvm]", "", tok)
    if cleaned:
        tokens.append(cleaned)
tokens.extend(rest)
if not tokens:
    sys.exit(2)

env = os.environ.copy()
env.pop("QT_QPA_PLATFORMTHEME", None)
env.setdefault("QT_QUICK_BACKEND", "software")
env.setdefault("QT_IMAGEIO_MAXALLOC", "512")
env.setdefault("GSK_RENDERER", "cairo")
env["PATH"] = "/usr/local/bin:/usr/share/omarchy/bin:/usr/bin:/bin"

cmd = ["foot", "-e"] + tokens if term else tokens
subprocess.Popen(cmd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
GTKL
chmod 0755 /usr/local/bin/gtk-launch

# 3. Wrap Omacalc (Qt6 Quick) with the same Wayland SHM software renderer as Quickshell
#    so it maps immediately instead of stalling on guest RHI EGL or GTK3 platformtheme.
if [ -x /usr/bin/omacalc ]; then
  cat > /usr/local/bin/omacalc <<'CALC'
#!/bin/sh
exec env -u QT_QPA_PLATFORMTHEME QT_QUICK_BACKEND=software QT_IMAGEIO_MAXALLOC=512 QT_QPA_PLATFORM="\${QT_QPA_PLATFORM:-wayland;xcb}" /usr/bin/omacalc "$@"
CALC
  chmod 0755 /usr/local/bin/omacalc
fi

# 3. Lightweight truecolor ttfx shim (comm == "ttfx" for omarchy-screensaver's pgrep -x ttfx)
#    so launching Screensaver animates the Omarchy logo cleanly instead of looping
#    "ttfx: command not found", and restores host-cursor invisibility on exit.
cat > /usr/local/bin/ttfx <<'TTFX'
#!/usr/bin/python3
import math, os, shutil, signal, subprocess, sys, time

def restore_cursor_if_needed():
    try:
        b = open(os.path.expanduser("~/.config/hypr/browser.lua"), "r").read()
        if "invisible = true" in b:
            subprocess.Popen(
                ["sh", "-c", "sleep 0.7; hyprctl keyword cursor:invisible true >/dev/null 2>&1 || hyprctl reload >/dev/null 2>&1"],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
            )
    except Exception:
        pass

def handle_sig(signum, frame):
    sys.stdout.write("\\033[?25h\\033[0m")
    sys.stdout.flush()
    restore_cursor_if_needed()
    sys.exit(0)

for s in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP, signal.SIGQUIT):
    signal.signal(s, handle_sig)

src = os.path.expanduser("~/.config/omarchy/branding/screensaver.txt")
for i, a in enumerate(sys.argv):
    if a in ("-i", "--input-file") and i + 1 < len(sys.argv):
        src = os.path.expanduser(sys.argv[i + 1])
if not os.path.exists(src):
    src = "/usr/share/omarchy/logo.txt"

try:
    lines = open(src, "r", encoding="utf-8", errors="replace").read().splitlines()
except Exception:
    lines = ["OMARCHY"]
while lines and not lines[0].strip():
    lines.pop(0)
while lines and not lines[-1].strip():
    lines.pop()
if not lines:
    lines = ["OMARCHY"]

palette = [
    (122, 162, 247),
    (125, 207, 255),
    (187, 154, 247),
    (158, 206, 106),
]

sys.stdout.write("\\033[2J\\033[?25l")
sys.stdout.flush()
t0 = time.monotonic()
while time.monotonic() - t0 < 14.0:
    cols, rows = shutil.get_terminal_size((80, 24))
    art_h = len(lines)
    art_w = max(len(l) for l in lines)
    top = max(1, (rows - art_h) // 2 + 1)
    left = max(1, (cols - art_w) // 2 + 1)
    phase = (time.monotonic() - t0) * 2.2
    out = []
    for r, line in enumerate(lines):
        out.append(f"\\033[{top + r};{left}H")
        for c, ch in enumerate(line):
            if ch == " ":
                out.append(" ")
            else:
                w = (math.sin(phase + c * 0.11 + r * 0.28) + 1.0) * 0.5 * (len(palette) - 1)
                idx = int(w)
                frac = w - idx
                c1 = palette[idx]
                c2 = palette[min(len(palette) - 1, idx + 1)]
                rr = int(c1[0] + (c2[0] - c1[0]) * frac)
                gg = int(c1[1] + (c2[1] - c1[1]) * frac)
                bb = int(c1[2] + (c2[2] - c1[2]) * frac)
                out.append(f"\\033[38;2;{rr};{gg};{bb}m{ch}")
    sys.stdout.write("".join(out) + "\\033[0m")
    sys.stdout.flush()
    time.sleep(0.08)

handle_sig(0, None)
TTFX
chmod 0755 /usr/local/bin/ttfx

# 4. Disable unsolicited idle screensaver/lock in browser tabs by default
#    (manual Screensaver launch from Omarchy menu still works via "force").
install -d -o "$U" -g "$U" "/home/$U/.local/state/omarchy/toggles"
touch "/home/$U/.local/state/omarchy/toggles/screensaver-off"
chown "$U:$U" "/home/$U/.local/state/omarchy/toggles/screensaver-off"
pkill -u "$U" -x hypridle 2>/dev/null || true

# 5. Ensure Hyprland & systemd --user carry QT_QUICK_BACKEND=software and GSK_RENDERER=cairo
HYPR_DIR="/home/$U/.config/hypr"
mkdir -p "$HYPR_DIR"
cat > "$HYPR_DIR/browser-apps.lua" <<'LUA'
hl.env("QT_QUICK_BACKEND", "software")
hl.env("QT_IMAGEIO_MAXALLOC", "512")
hl.env("GSK_RENDERER", "cairo")
hl.env("OMARCHY_PATH", "/usr/share/omarchy")
hl.env("LANG", "en_US.UTF-8")
LUA
chown "$U:$U" "$HYPR_DIR/browser-apps.lua"
if [ -f "$HYPR_DIR/hyprland.lua" ] && ! grep -q 'browser-apps.lua' "$HYPR_DIR/hyprland.lua"; then
  printf '\\npcall(dofile, os.getenv("HOME") .. "/.config/hypr/browser-apps.lua")\\n' >> "$HYPR_DIR/hyprland.lua"
  chown "$U:$U" "$HYPR_DIR/hyprland.lua"
fi
echo "apps-shims-ready"
`;

export async function installGuestAppFixes(vm, { log } = {}) {
  if (!vm) return false;
  try {
    const res = await vm.exec("/bin/bash", ["-c", INSTALL_GUEST_SHIMS_SH], {
      user: "root",
      timeout: 20000,
    });
    const out = typeof res.stdout === "string" ? res.stdout : new TextDecoder().decode(res.stdout);
    if (out.includes("apps-shims-ready")) {
      log?.("[apps] installed uwsm-app, omacalc Qt6 software wrapper, and ttfx screensaver shim");
      return true;
    }
  } catch (e) {
    log?.(`[apps] shim setup skipped: ${e?.message ?? e}`);
  }
  return false;
}
