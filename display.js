// Dynamic Retina/HiDPI display sizing & live virtio-gpu/Hyprland mode sync.

const cvtVblank = (h) => Math.max(15, Math.ceil((0.0276 * (h + 3)) / 0.9724));
const edidClock = (w, h) => Math.round(((w + 160) * (h + cvtVblank(h)) * 60) / 1e4);

const evenClamp = (n, lo, hi) => {
  const clamped = Math.max(lo, Math.min(hi, Math.round(n)));
  return clamped - (clamped % 2);
};

export function fitDisplayPixels(rawW, rawH) {
  let w = Math.round(rawW) || 1280;
  let h = Math.round(rawH) || 720;
  if (w > 4094 || h > 4094) {
    const k = Math.min(4094 / w, 4094 / h);
    w = Math.round(w * k);
    h = Math.round(h * k);
  }
  w = evenClamp(w, 64, 4094);
  h = evenClamp(h, 64, 4094);
  while (edidClock(w, h) > 65535) {
    w = evenClamp(Math.floor(w * 0.99), 64, 4094);
    h = evenClamp(Math.floor(h * 0.99), 64, 4094);
  }
  return { width: w, height: h };
}

// Matches unkernel's virtio-gpu makeEdid() detailed timing descriptor byte-for-byte
// so Hyprland's DRM backend accepts arbitrary browser window aspect ratios cleanly.
export function buildModeline(width, height) {
  const vb = cvtVblank(height);
  const clock10k = Math.min(65535, edidClock(width, height));
  const pclkMhz = (clock10k / 100).toFixed(2);
  const hss = width + 48;
  const hse = width + 80;
  const htotal = width + 160;
  const vss = height + 3;
  const vse = height + 9;
  const vtotal = height + vb;
  return `${pclkMhz} ${width} ${hss} ${hse} ${htotal} ${height} ${vss} ${vse} ${vtotal} +hsync -vsync`;
}

export function computeDisplaySpec(frameEl, preset = "auto", params = new URLSearchParams()) {
  const forcedScale = Number(params.get("scale") || 0);
  const dpr = Math.max(1, window.devicePixelRatio || 1);

  if (preset === "720p") {
    return {
      preset,
      width: 1280,
      height: 720,
      scale: 1,
      dpi: 96,
      logicalWidth: 1280,
      logicalHeight: 720,
      fixedAspect: true,
    };
  }
  if (preset === "1080p") {
    return {
      preset,
      width: 1920,
      height: 1080,
      scale: 1,
      dpi: 96,
      logicalWidth: 1920,
      logicalHeight: 1080,
      fixedAspect: true,
    };
  }

  const scale = forcedScale === 1 || forcedScale === 2
    ? forcedScale
    : preset === "auto" && dpr >= 1.5
      ? 2
      : 1;

  const rect = frameEl?.getBoundingClientRect?.() ?? { width: 1280, height: 720 };
  const cssW = Math.max(960, Math.round(rect.width || 1280));
  const cssH = Math.max(540, Math.round(rect.height || 720));
  const { width, height } = fitDisplayPixels(cssW * scale, cssH * scale);
  // Keep physical dimensions an exact multiple of scale when scale === 2
  const alignedW = scale === 2 ? width - (width % 4) : width;
  const alignedH = scale === 2 ? height - (height % 4) : height;

  return {
    preset,
    width: Math.max(64, alignedW),
    height: Math.max(64, alignedH),
    scale,
    dpi: scale === 2 ? 192 : 96,
    logicalWidth: Math.round(Math.max(64, alignedW) / scale),
    logicalHeight: Math.round(Math.max(64, alignedH) / scale),
    fixedAspect: false,
  };
}

export function pointerPosInCanvas(canvas, clientX, clientY) {
  const r = canvas.getBoundingClientRect();
  if (!r.width || !r.height) return [0, 0];
  const cw = canvas.width || r.width;
  const ch = canvas.height || r.height;
  // Account for object-fit: contain letterbox/pillarbox if aspect temporarily differs
  const boxRatio = r.width / r.height;
  const imgRatio = cw / ch;
  let drawW = r.width;
  let drawH = r.height;
  let offX = 0;
  let offY = 0;
  if (Math.abs(boxRatio - imgRatio) > 0.005) {
    if (boxRatio > imgRatio) {
      drawW = r.height * imgRatio;
      offX = (r.width - drawW) / 2;
    } else {
      drawH = r.width / imgRatio;
      offY = (r.height - drawH) / 2;
    }
  }
  const u = (clientX - (r.left + offX)) / drawW;
  const v = (clientY - (r.top + offY)) / drawH;
  return [Math.max(0, Math.min(1, u)), Math.max(0, Math.min(1, v))];
}

export function createDisplayController({ frameEl, selectEl, params, log }) {
  let currentSpec = computeDisplaySpec(frameEl, selectEl?.value || "auto", params);
  let activeVm = null;
  let inFlight = false;
  let queuedSpec = null;
  let appliedKey = "";
  let debounceTimer = 0;

  const specKey = (s) => `${s.width}x${s.height}@${s.scale}`;

  function updateFrameAspect(spec) {
    if (!frameEl) return;
    frameEl.dataset.aspect = spec.fixedAspect ? "16:9" : "fill";
  }

  updateFrameAspect(currentSpec);

  async function applyToGuest(spec, { forceReload = false } = {}) {
    if (!activeVm) return;
    const key = specKey(spec);
    if (!forceReload && key === appliedKey) return;
    if (inFlight) {
      queuedSpec = { spec, forceReload };
      return;
    }
    inFlight = true;
    try {
      const modeline = buildModeline(spec.width, spec.height);
      const script = `
set -eu
U=omarchy
UID_=$(id -u "$U" 2>/dev/null || echo 1000)
HYPR_DIR="/home/$U/.config/hypr"
mkdir -p "$HYPR_DIR"

out=$(basename /sys/class/drm/card0-* 2>/dev/null | sed 's/^card0-//' | grep -v '^Writeback' | head -n 1 || true)
out=\${out:-Virtual-1}

printf '#!/bin/sh\\necho "%d %d"\\n' ${spec.logicalWidth} ${spec.logicalHeight} > /usr/local/bin/magick
chmod 0755 /usr/local/bin/magick

tmp="$HYPR_DIR/.browser-display.lua.tmp"
cat > "$tmp" <<'LUA'
omarchy_monitor_panel_settings = false
hl.env("GDK_SCALE", "${spec.scale}")
hl.monitor({
  output = "__OUT__",
  mode = "modeline ${modeline}",
  position = "0x0",
  scale = ${spec.scale},
})
LUA
sed -i "s/__OUT__/$out/g" "$tmp"
chown "$U:$U" "$tmp"
mv -f "$tmp" "$HYPR_DIR/browser-display.lua"

if [ -f "$HYPR_DIR/hyprland.lua" ] && ! grep -q 'browser-display.lua' "$HYPR_DIR/hyprland.lua"; then
  printf '\\npcall(dofile, os.getenv("HOME") .. "/.config/hypr/browser-display.lua")\\n' >> "$HYPR_DIR/hyprland.lua"
  chown "$U:$U" "$HYPR_DIR/hyprland.lua"
fi

sig=$(ls "/run/user/$UID_/hypr" 2>/dev/null | head -n 1 || true)
if [ -n "$sig" ]; then
  if [ -w "/sys/class/drm/card0-$out/status" ]; then
    echo detect > "/sys/class/drm/card0-$out/status" 2>/dev/null || true
  fi
  as_user() {
    if command -v setpriv >/dev/null 2>&1; then
      setpriv --reuid="$UID_" --regid="$UID_" --init-groups env HOME="/home/$U" USER="$U" LOGNAME="$U" XDG_RUNTIME_DIR="/run/user/$UID_" HYPRLAND_INSTANCE_SIGNATURE="$sig" "$@"
    else
      runuser -u "$U" -- env XDG_RUNTIME_DIR="/run/user/$UID_" HYPRLAND_INSTANCE_SIGNATURE="$sig" "$@"
    fi
  }
  cur=$(as_user hyprctl monitors 2>/dev/null || true)
  want_mode="${spec.width}x${spec.height}"
  want_scale_re="scale: ${spec.scale}(\\.0+)?([^0-9]|$)"
  if [ "${forceReload ? "1" : "0"}" = "1" ] || ! printf '%s' "$cur" | grep -q "$want_mode" || ! printf '%s' "$cur" | grep -Eq "$want_scale_re"; then
    as_user hyprctl reload >/dev/null 2>&1 || true
    echo "reloaded:$out:$want_mode@${spec.scale}x"
  else
    echo "already:$out:$want_mode@${spec.scale}x"
  fi
else
  echo "staged:$out:${spec.width}x${spec.height}@${spec.scale}x"
fi
`;
      const res = await activeVm.exec("/bin/bash", ["-c", script], { user: "root", timeout: 20000 });
      const out = (typeof res.stdout === "string" ? res.stdout : new TextDecoder().decode(res.stdout)).trim();
      if (out.startsWith("reloaded:") || out.startsWith("already:")) {
        appliedKey = key;
        log?.(`[display] ${out}`);
      } else if (res.exitCode !== 0) {
        const err = (typeof res.stderr === "string" ? res.stderr : "").trim();
        log?.(`[display] sync exited ${res.exitCode}: ${err || out}`);
      }
    } catch (e) {
      log?.(`[display] sync skipped: ${e?.message ?? e}`);
    } finally {
      inFlight = false;
      if (queuedSpec) {
        const next = queuedSpec;
        queuedSpec = null;
        applyToGuest(next.spec, { forceReload: next.forceReload });
      }
    }
  }

  function refresh({ forceReload = false } = {}) {
    const preset = selectEl?.value || params.get("display") || "auto";
    updateFrameAspect({ fixedAspect: preset === "720p" || preset === "1080p" });
    const next = computeDisplaySpec(frameEl, preset, params);
    const nextKey = specKey(next);
    const changed = nextKey !== specKey(currentSpec) || (Boolean(appliedKey) && nextKey !== appliedKey);
    currentSpec = next;
    if (activeVm && (changed || forceReload)) {
      activeVm.updateDisplaySize({ width: next.width, height: next.height, dpi: next.dpi });
      applyToGuest(next, { forceReload });
    }
    return currentSpec;
  }

  function scheduleRefresh() {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => refresh(), 260);
  }

  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(scheduleRefresh) : null;
  if (ro && frameEl) ro.observe(frameEl);
  window.addEventListener("resize", scheduleRefresh);
  selectEl?.addEventListener("change", () => refresh({ forceReload: true }));

  return {
    getSpec() {
      const spec = computeDisplaySpec(frameEl, selectEl?.value || params.get("display") || "auto", params);
      updateFrameAspect(spec);
      if (!activeVm) currentSpec = spec;
      return spec;
    },
    attach(vmInstance) {
      activeVm = vmInstance;
      appliedKey = "";
      const s = computeDisplaySpec(frameEl, selectEl?.value || params.get("display") || "auto", params);
      currentSpec = s;
      updateFrameAspect(s);
      activeVm.updateDisplaySize({ width: s.width, height: s.height, dpi: s.dpi });
      applyToGuest(s);
    },
    ensureApplied() {
      if (!activeVm) return;
      applyToGuest(currentSpec, { forceReload: false });
    },
    detach() {
      clearTimeout(debounceTimer);
      activeVm = null;
      queuedSpec = null;
      appliedKey = "";
    },
  };
}
