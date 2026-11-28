// Bidirectional Host <-> Guest Wayland clipboard bridge & local timezone sync.

const MAX_CLIP_BYTES = 64 * 1024;
const enc = new TextEncoder();
const dec = new TextDecoder();
const asText = (out) => (typeof out === "string" ? out : out ? dec.decode(out) : "");

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function decodeBase64Utf8(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return dec.decode(bytes);
}

export async function syncGuestTimezone(vm, log) {
  let tz = "";
  try {
    tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch {}
  if (!tz || !/^[A-Za-z0-9_+./-]+$/.test(tz) || tz.includes("..")) return false;
  const script = `
set -eu
z="/usr/share/zoneinfo/${tz}"
if [ -f "$z" ]; then
  ln -sfn "$z" /etc/localtime
  printf '%s\\n' "${tz}" > /etc/timezone
  echo "tz:${tz}"
fi
`;
  try {
    const res = await vm.exec("/bin/bash", ["-c", script], { user: "root", timeout: 12000 });
    const out = asText(res.stdout).trim();
    if (out.startsWith("tz:")) {
      log?.(`[session] synced guest timezone -> ${tz}`);
      return true;
    }
  } catch {}
  return false;
}

export function attachSessionBridge(vm, { canvas, log } = {}) {
  let disposed = false;
  let watchProc = null;
  let lastSharedHash = 0;
  let suppressUntil = 0;
  let pushInFlight = false;
  let queuedText = null;

  syncGuestTimezone(vm, log);

  async function pushToGuest(text) {
    if (disposed || typeof text !== "string" || !text.length) return false;
    const bytes = enc.encode(text);
    const clipped = bytes.byteLength > MAX_CLIP_BYTES
      ? dec.decode(bytes.subarray(0, MAX_CLIP_BYTES))
      : text;
    const h = fnv1a(clipped);
    if (h === lastSharedHash) return false;
    if (pushInFlight) {
      queuedText = clipped;
      return false;
    }
    pushInFlight = true;
    try {
      lastSharedHash = h;
      suppressUntil = performance.now() + 900;
      const script = `
U=omarchy
UID_=$(id -u "$U" 2>/dev/null || echo 1000)
sock=$(ls "/run/user/$UID_"/wayland-* 2>/dev/null | grep -v '\\.lock$' | head -n 1 || true)
[ -n "$sock" ] || exit 0
export XDG_RUNTIME_DIR="/run/user/$UID_"
export WAYLAND_DISPLAY=$(basename "$sock")
exec wl-copy --type "text/plain;charset=utf-8" >/dev/null 2>&1
`;
      await vm.exec("/bin/bash", ["-c", script], {
        user: "omarchy",
        input: clipped,
        timeout: 8000,
        signal: AbortSignal.timeout(8000),
      });
      return true;
    } catch {
      return false;
    } finally {
      pushInFlight = false;
      if (queuedText !== null && !disposed) {
        const next = queuedText;
        queuedText = null;
        pushToGuest(next);
      }
    }
  }

  async function pullFromGuest() {
    if (disposed) return "";
    const script = `
U=omarchy
UID_=$(id -u "$U" 2>/dev/null || echo 1000)
sock=$(ls "/run/user/$UID_"/wayland-* 2>/dev/null | grep -v '\\.lock$' | head -n 1 || true)
[ -n "$sock" ] || exit 0
export XDG_RUNTIME_DIR="/run/user/$UID_"
export WAYLAND_DISPLAY=$(basename "$sock")
wl-paste --type text/plain --no-newline 2>/dev/null | head -c ${MAX_CLIP_BYTES}
`;
    const res = await vm.exec("/bin/bash", ["-c", script], {
      user: "omarchy",
      timeout: 8000,
      signal: AbortSignal.timeout(8000),
    });
    return asText(res.stdout);
  }

  async function syncHostToGuest() {
    if (disposed || !navigator.clipboard?.readText || !document.hasFocus()) return;
    try {
      const text = await navigator.clipboard.readText();
      if (text) await pushToGuest(text);
    } catch {}
  }

  async function startGuestWatcher() {
    const watchScript = `
U=omarchy
UID_=$(id -u "$U" 2>/dev/null || echo 1000)
export XDG_RUNTIME_DIR="/run/user/$UID_"
while true; do
  sock=""
  for _ in $(seq 1 120); do
    sock=$(ls "$XDG_RUNTIME_DIR"/wayland-* 2>/dev/null | grep -v '\\.lock$' | head -n 1 || true)
    [ -n "$sock" ] && break
    sleep 0.5
  done
  [ -n "$sock" ] || { sleep 2; continue; }
  export WAYLAND_DISPLAY=$(basename "$sock")
  command -v wl-paste >/dev/null 2>&1 || exit 0
  wl-paste --type text/plain --no-newline --watch sh -c '
    b=$(wl-paste --type text/plain --no-newline 2>/dev/null | head -c ${MAX_CLIP_BYTES} | base64 -w0 2>/dev/null || true)
    [ -n "$b" ] && printf "__OMARCHY_CLIP__:%s\\n" "$b"
  ' 2>/dev/null || sleep 1
done
`;
    try {
      watchProc = await vm.spawn("/bin/bash", ["-c", watchScript], {
        user: "omarchy",
        pty: false,
      });
      watchProc.stderr?.cancel?.().catch(() => {});
      const reader = watchProc.stdout.getReader();
      let buf = "";
      while (!disposed) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith("__OMARCHY_CLIP__:")) continue;
          const b64 = line.slice("__OMARCHY_CLIP__:".length);
          if (!b64) continue;
          try {
            const text = decodeBase64Utf8(b64);
            const h = fnv1a(text);
            if (performance.now() < suppressUntil && h === lastSharedHash) continue;
            if (h === lastSharedHash) continue;
            lastSharedHash = h;
            await navigator.clipboard?.writeText?.(text).catch(() => {});
          } catch {}
        }
      }
    } catch {}
  }

  startGuestWatcher();

  const onFocus = () => { syncHostToGuest(); };
  const onPaste = (e) => {
    const text = e.clipboardData?.getData("text/plain");
    if (text) pushToGuest(text);
  };
  window.addEventListener("focus", onFocus);
  canvas?.addEventListener("pointerdown", onFocus);
  window.addEventListener("paste", onPaste);

  const api = {
    push: pushToGuest,
    pull: pullFromGuest,
    dispose() {
      if (disposed) return;
      disposed = true;
      window.removeEventListener("focus", onFocus);
      canvas?.removeEventListener("pointerdown", onFocus);
      window.removeEventListener("paste", onPaste);
      try { watchProc?.kill?.(); } catch {}
      try { watchProc?.close?.(); } catch {}
      watchProc = null;
    },
  };
  window.guestClipboard = api;
  return api;
}
