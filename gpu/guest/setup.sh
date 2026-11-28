#!/bin/bash
# Runs as root inside the Arch Linux ARM guest (unkernel, aarch64), once, from
# build.sh via install.mjs. Installs real Omarchy 4.5 (Hyprland + Quickshell +
# terminal/desktop apps) onto the persistent kwdata overlay disk (omarchy.img).
set -euxo pipefail
STAGE=/mnt/stage
OMARCHY_USER=omarchy

# Verify changes are actually landing on omarchy.img (kwdata), never tmpfs.
cat /run/kw-base
grep -qx 'upper=data' /run/kw-base || { echo "ERROR: overlay upper is not on kwdata!"; exit 1; }
df -h / /data

# Wait for DHCP / network readiness
for _ in $(seq 1 30); do
  if getent hosts pkgs.omarchy.org >/dev/null 2>&1; then break; fi
  sleep 1
done

# Drop the unused bare-metal kernel/firmware packages before pacman -Syu so we
# don't spend time & gigabytes upgrading them and running mkinitcpio under emulation.
drop=()
for pkg in $(pacman -Qq 2>/dev/null | grep -E '^(linux-aarch64|linux-firmware|mkinitcpio)' || true); do
  drop+=("$pkg")
done
if ((${#drop[@]} > 0)); then
  pacman -Rdd --noconfirm "${drop[@]}" || true
fi

# Use Omarchy's matched aarch64 stable snapshot mirror so Hyprland/Aquamarine
# sonames match pkgs.omarchy.org/stable/aarch64 exactly.
cat > /etc/pacman.d/mirrorlist <<'MIRROR'
Server = https://arm-stable-mirror.omarchy.org/$arch/$repo
MIRROR

# pacman keys + Omarchy aarch64 repo (before [extra] so Omarchy's Lua-enabled
# hyprland & aquamarine win, while explicitly pinning extra/mesa below so
# Apple Silicon's mesa-aurora is never selected).
pacman-key --init
pacman-key --populate archlinuxarm
if ! grep -q '^\[omarchy\]' /etc/pacman.conf; then
  sed -i '/^\[core\]/i [omarchy]\nSigLevel = Optional TrustAll\nServer = https://pkgs.omarchy.org/stable/$arch\n' /etc/pacman.conf
fi
if ! grep -q '^DisableSandbox' /etc/pacman.conf; then
  sed -i '/^\[options\]/a DisableSandbox' /etc/pacman.conf
fi
sed -i 's/^#\?ParallelDownloads.*/ParallelDownloads = 8/' /etc/pacman.conf
pacman -Syy --noconfirm archlinux-keyring archlinuxarm-keyring || true
pacman -Syu --noconfirm
pacman -S --noconfirm --needed omarchy-keyring && pacman-key --populate omarchy || true

# Install stock [extra]/mesa first so opengl-driver/libgbm.so never resolves to mesa-aurora.
pacman -S --noconfirm --needed extra/mesa pipewire-jack

# Build filtered Omarchy package list
skip="$(tr '\n' ' ' < "$STAGE/skip.packages")"
want=$(cat "$STAGE/omarchy-base.packages" "$STAGE/omarchy-aarch64.packages" | sed 's/#.*//' | tr -s ' \t' '\n' | sed '/^$/d' | sort -u)
avail=$(pacman -Slq | sort -u)
pkgs=()
for p in $want; do
  [[ " $skip " == *" $p "* ]] && continue
  grep -qx "$p" <<<"$avail" && pkgs+=("$p") || echo "not in the aarch64 repos: $p"
done
pacman -S --noconfirm --needed omarchy omarchy-settings seatd "${pkgs[@]}"

# Sanity-check that stock Mesa (with virgl) is installed, not mesa-aurora
pacman -Q mesa
ls -la /usr/lib/dri/ || true

# Generate en_US.UTF-8 locale
sed -i 's/^#en_US\.UTF-8 UTF-8/en_US.UTF-8 UTF-8/' /etc/locale.gen
locale-gen
echo 'LANG=en_US.UTF-8' > /etc/locale.conf

# Create the Omarchy user from /etc/skel (seeded by omarchy-settings)
if ! id "$OMARCHY_USER" >/dev/null 2>&1; then
  useradd -m -G wheel,video,input,render,seat -s /bin/bash "$OMARCHY_USER"
fi
echo "$OMARCHY_USER ALL=(ALL) NOPASSWD: ALL" > /etc/sudoers.d/90-omarchy-web
chmod 0440 /etc/sudoers.d/90-omarchy-web
passwd -d "$OMARCHY_USER"

# Enable lingering so systemd --user works cleanly on boot
mkdir -p /var/lib/systemd/linger
touch "/var/lib/systemd/linger/$OMARCHY_USER"

# Run Omarchy's per-user setup steps in headless/chroot mode
sudo -u "$OMARCHY_USER" -H bash -lc '
  export OMARCHY_PATH=/usr/share/omarchy
  export OMARCHY_INSTALL=/usr/share/omarchy/install
  export OMARCHY_SETUP_CONTEXT=iso-chroot
  export OMARCHY_USER_NAME="Omarchy"
  export OMARCHY_USER_EMAIL="omarchy@browser"
  for s in theme default-keyring xcompose; do
    bash "$OMARCHY_INSTALL/user/$s.sh" || echo "user step failed: $s"
  done

  # Disable animations/blur/shadows and window transparency unconditionally
  # (systemd-detect-virt returns "none" inside unkernel).
  mkdir -p "$HOME/.local/state/omarchy/toggles/hypr"
  cp "$OMARCHY_PATH/default/hypr/toggles/no-animations.lua" "$HOME/.local/state/omarchy/toggles/hypr/"
  cp "$OMARCHY_PATH/default/hypr/toggles/window-opaque.lua" "$HOME/.local/state/omarchy/toggles/hypr/"

  # Configure monitors for 1280x720@96dpi (scale 1, GDK_SCALE 1)
  if [ -f "$HOME/.config/hypr/monitors.lua" ]; then
    sed -i "s/local omarchy_monitor_scale = .*/local omarchy_monitor_scale = 1/" "$HOME/.config/hypr/monitors.lua"
    sed -i "s/local omarchy_gdk_scale = .*/local omarchy_gdk_scale = 1/" "$HOME/.config/hypr/monitors.lua"
  fi

  # Use zero-lag native host OS cursor by default (unkernel virtio-gpu cursorq
  # is a no-op, so a guest software cursor adds frame-pipeline latency).
  cat > "$HOME/.config/hypr/browser.lua" <<EOF
hl.config({
  cursor = {
    no_hardware_cursors = 1,
    invisible = true,
  },
})
if omarchy_startup_cursor and omarchy_startup_cursor.config then
  omarchy_startup_cursor.config.invisible = true
end
EOF
  if ! grep -q "hypr.browser" "$HOME/.config/hypr/hyprland.lua"; then
    echo '\''require("hypr.browser")'\'' >> "$HOME/.config/hypr/hyprland.lua"
  fi
'

# Lightweight shims in /usr/local/bin (ahead of /usr/share/omarchy/bin in PATH)
# so background hardware/cloud pollers don't burn 4 cores of emulated CPU at boot.
cat > /usr/local/bin/magick <<'MAGICK'
#!/bin/sh
echo "1280 720"
MAGICK
chmod 0755 /usr/local/bin/magick

for noop in omarchy-agent-usage-update omarchy-powerprofiles-init; do
  printf '#!/bin/sh\nexit 0\n' > "/usr/local/bin/$noop"
  chmod 0755 "/usr/local/bin/$noop"
done
printf '#!/bin/sh\nexit 1\n' > /usr/local/bin/omarchy-update-available
chmod 0755 /usr/local/bin/omarchy-update-available

# Short-circuit hardware-only Lua modules that shell out during Hyprland's 1.5s reload budget.
printf -- '-- Skipped in browser virtio-gpu environment\n' > /usr/share/omarchy/default/hypr/nvidia.lua
printf -- '-- Skipped in browser environment\n' > /usr/share/omarchy/default/hypr/dictation-backend.lua

# Run Quickshell's Qt6 Quick on its Wayland SHM software renderer so it renders
# crisp layers directly into Hyprland's hardware WebGL2 virgl compositor.
# Keep Bar/Dock surfaces tight to their visible strips and skip the black
# startup cover (no intro videos in browser mode) so nothing covers the desktop.
cat > /usr/local/bin/quickshell <<'QS'
#!/bin/sh
exec env QT_QUICK_BACKEND=software QT_IMAGEIO_MAXALLOC=512 /usr/bin/quickshell "$@"
QS
chmod 0755 /usr/local/bin/quickshell

if [ -x /usr/bin/omacalc ]; then
  cat > /usr/local/bin/omacalc <<'CALC'
#!/bin/sh
exec env -u QT_QPA_PLATFORMTHEME QT_QUICK_BACKEND=software QT_IMAGEIO_MAXALLOC=512 QT_QPA_PLATFORM="${QT_QPA_PLATFORM:-wayland;xcb}" /usr/bin/omacalc "$@"
CALC
  chmod 0755 /usr/local/bin/omacalc
fi

# Pure-Python gtk-launch shim (survives stripping tinysparql in pack-pages.mjs)
cat > /usr/local/bin/gtk-launch <<'GTKL'
#!/usr/bin/python3
import configparser, os, re, shlex, subprocess, sys
args = [a for a in sys.argv[1:] if not a.startswith("-")]
if not args: sys.exit(1)
app = args[0] if args[0].endswith(".desktop") else args[0] + ".desktop"
for d in (os.path.expanduser("~/.local/share/applications"), "/usr/local/share/applications", "/usr/share/applications"):
    p = os.path.join(d, app)
    if os.path.isfile(p):
        cp = configparser.ConfigParser(interpolation=None)
        cp.read(p, encoding="utf-8")
        sec = cp["Desktop Entry"]
        toks = [re.sub(r"%[fFuUdDnNickvm]", "", t) for t in shlex.split(sec.get("Exec", ""))]
        toks = [t for t in toks if t] + args[1:]
        cmd = ["foot", "-e"] + toks if sec.get("Terminal", "false").lower() == "true" else toks
        env = os.environ.copy()
        env.pop("QT_QPA_PLATFORMTHEME", None)
        env.setdefault("QT_QUICK_BACKEND", "software")
        subprocess.Popen(cmd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        sys.exit(0)
sys.exit(2)
GTKL
chmod 0755 /usr/local/bin/gtk-launch

# Fast browser-mode uwsm-app launcher (Hyprland starts directly without uwsm)
cat > /usr/local/bin/uwsm-app <<'UWSM'
#!/bin/bash
set -u
[ "${1:-}" = "ping" ] || [ "${1:-}" = "stop" ] && exit 0
want_term=0
case "${0##*/}" in uwsm-terminal*) want_term=1 ;; esac
while [ "$#" -gt 0 ]; do
  case "$1" in
    --) shift; break ;;
    -T) want_term=1; shift ;;
    -t|-a|-u|-d|-s) shift 2 2>/dev/null || shift ;;
    -*) shift ;;
    *) break ;;
  esac
done
[ "$#" -gt 0 ] || exit 0
UID_=$(id -u)
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$UID_}"
export OMARCHY_PATH="${OMARCHY_PATH:-/usr/share/omarchy}"
export PATH="/usr/local/bin:/usr/share/omarchy/bin:/usr/bin:/bin"
export LANG="${LANG:-en_US.UTF-8}"
export QT_QPA_PLATFORM="${QT_QPA_PLATFORM:-wayland;xcb}"
export QT_QUICK_BACKEND="${QT_QUICK_BACKEND:-software}"
export QT_IMAGEIO_MAXALLOC="${QT_IMAGEIO_MAXALLOC:-512}"
export GSK_RENDERER="${GSK_RENDERER:-cairo}"
[ "$#" -eq 1 ] && [[ "$1" == *.desktop ]] && [ -x /usr/bin/gtk-launch ] && set -- /usr/bin/gtk-launch "$1"
if [ "$want_term" = "1" ]; then
  setsid -f xdg-terminal-exec "$@" </dev/null >/dev/null 2>&1 &
else
  setsid -f "$@" </dev/null >/dev/null 2>&1 &
fi
exit 0
UWSM
chmod 0755 /usr/local/bin/uwsm-app

sed -i 's/implicitHeight: root.vertical ? 0 : (screen ? screen.height : thickness)/implicitHeight: root.vertical ? 0 : thickness/' /usr/share/omarchy/shell/plugins/bar/Bar.qml || true
sed -i 's/implicitWidth: root.vertical ? (screen ? screen.width : thickness) : 0/implicitWidth: root.vertical ? thickness : 0/' /usr/share/omarchy/shell/plugins/bar/Bar.qml || true
sed -i 's/visible: root.startupPending/visible: false/' /usr/share/omarchy/shell/services/BackgroundIntro.qml || true
sed -i 's/visible: !remapGuard.remapping$/visible: !remapGuard.remapping \&\& window.contentShown/' /usr/share/omarchy/shell/plugins/dock/DockWindow.qml || true

# Keep all Omarchy themes, but strip intro videos and keep only the first
# background per theme (saves ~180+ MB and avoids video-intro delays).
for tdir in /usr/share/omarchy/themes/*; do
  [ -d "$tdir" ] || continue
  rm -rf "$tdir/backgrounds/intros"
  if [ -d "$tdir/backgrounds" ]; then
    keep=$(find "$tdir/backgrounds" -maxdepth 1 -type f \( -iname '*.webp' -o -iname '*.jpg' -o -iname '*.jpeg' -o -iname '*.png' \) | sort | head -n 1)
    for f in "$tdir/backgrounds"/*; do
      [ -f "$f" ] || continue
      [ "$f" = "$keep" ] || rm -f "$f"
    done
  fi
done
sudo -u "$OMARCHY_USER" mkdir -p "/home/$OMARCHY_USER/.local/state/omarchy/toggles" "/home/$OMARCHY_USER/.local/state/omarchy/done"
sudo -u "$OMARCHY_USER" touch "/home/$OMARCHY_USER/.local/state/omarchy/toggles/background-intros-off"
sudo -u "$OMARCHY_USER" touch "/home/$OMARCHY_USER/.local/state/omarchy/toggles/screensaver-off"
sudo -u "$OMARCHY_USER" touch "/home/$OMARCHY_USER/.local/state/omarchy/done/first-run-user"

# Install desktop & VT-less seatd services
install -m 0755 "$STAGE/omarchy-desktop" /usr/local/bin/omarchy-desktop
install -m 0644 "$STAGE/seatd.service" /etc/systemd/system/seatd.service
install -m 0644 "$STAGE/omarchy-desktop.service" /etc/systemd/system/omarchy-desktop.service
systemctl enable seatd.service omarchy-desktop.service || true

# Disable unneeded services for faster boot in a browser tab
systemctl disable sshd.service sddm.service systemd-timesyncd.service NetworkManager-wait-online.service 2>/dev/null || true

# Clean pacman package cache to keep omarchy.img lean
pacman -Scc --noconfirm || true
rm -rf /var/cache/pacman/pkg/*
df -h / /data
echo "setup done"
