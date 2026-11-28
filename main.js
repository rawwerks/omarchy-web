// Omarchy 4.5 in a browser tab — works on both GitHub Pages (chunked zstd EROFS
// via sw.js + COOP/COEP, with direct-chunk fallback if SW is bypassed) and local serve.mjs.
import { BaseDisk, checkSupport, createAudioOut, createKernel, domCodeToLinux } from "./unkernel/web.mjs";
import { createDisplayController, pointerPosInCanvas } from "./display.js";
import { attachSessionBridge } from "./clipboard.js";
import { installGuestAppFixes } from "./apps.js";

const params = new URLSearchParams(location.search);

const appEl = document.querySelector(".app");
const displayFrame = document.getElementById("display-frame");
const canvas = document.getElementById("screen");
const ctx = canvas.getContext("2d");

const stateLabel = document.getElementById("state-label");
const launcherEl = document.getElementById("launcher");
const launcherStatus = document.getElementById("launcher-status");
const launcherErr = document.getElementById("launcher-error");
const downloadNoticeText = document.getElementById("download-notice-text");
const bootBtn = document.getElementById("btn-boot");
const bootBtnLabel = document.getElementById("btn-boot-label");
const disarmBtn = document.getElementById("btn-disarm");
const armHint = document.getElementById("arm-hint");
const cfgCpus = document.getElementById("cfg-cpus");
const cfgMem = document.getElementById("cfg-mem");
const cfgDisplay = document.getElementById("cfg-display");

const bootOverlay = document.getElementById("boot-overlay");
const bootStageText = document.getElementById("boot-stage-text");
const bootTimerEl = document.getElementById("boot-timer");
const bootProgressBar = document.getElementById("boot-progressbar");
const bootProgressFill = document.getElementById("boot-progress-fill");
const bootProgressMeta = document.getElementById("boot-progress-meta");
const bootTailEl = document.getElementById("boot-tail");
const bootStepEls = [...document.querySelectorAll("#boot-steps li")];
const btnCancelBoot = document.getElementById("btn-cancel-boot");
const focusHint = document.getElementById("focus-hint");

const btnAudio = document.getElementById("btn-audio");
const btnConsole = document.getElementById("btn-console");
const btnShot = document.getElementById("btn-shot");
const btnKiosk = document.getElementById("btn-kiosk");
const btnFullscreen = document.getElementById("btn-fullscreen");
const btnStop = document.getElementById("btn-stop");
const kioskPill = document.getElementById("kiosk-pill");
const btnKioskExit = document.getElementById("btn-kiosk-exit");
const btnKioskFullscreen = document.getElementById("btn-kiosk-fullscreen");

const consoleDrawer = document.getElementById("console-drawer");
const consoleOut = document.getElementById("console-output");
const consoleForm = document.getElementById("console-form");
const consoleInput = document.getElementById("console-input");
const btnConsoleClear = document.getElementById("btn-console-clear");
const btnConsoleClose = document.getElementById("btn-console-close");

const telGpu = document.getElementById("tel-gpu");
const telRes = document.getElementById("tel-res");
const telUptime = document.getElementById("tel-uptime");

if (params.get("cpus")) cfgCpus.value = params.get("cpus");
if (params.get("mem")) cfgMem.value = params.get("mem");
if (params.get("display") && cfgDisplay) cfgDisplay.value = params.get("display");
const useGuestCursor = params.get("cursor") === "guest";
appEl.dataset.cursor = useGuestCursor ? "guest" : "host";

let vm = null;
let audio = null;
let sessionBridge = null;
let bootAbort = null;
let cancelled = false;
let shown = false;
let rafId = 0;
let timerId = 0;
let bootStartedAt = 0;
let frameCount = 0;
let lastFpsAt = 0;
let renderMode = "virtio-gpu 3D";
let bootProgressPct = 0;
let downloadedBytes = 0;
let estimatedBootBytes = 140 * 1024 * 1024;
let imageSource = null; // { kind: "erofs", totalSize, estBootBytes } | { kind: "local", totalSize, estBootBytes }
let firstGpuFrameAt = 0;
let lastRevealProbeAt = 0;
let canvasNeedsRedraw = false;

// Keep the host OS hardware cursor visible (0ms latency) and hide Hyprland's
// software cursor inside the guest unless ?cursor=guest is explicitly requested.
async function syncGuestCursor(targetVm) {
  if (!targetVm) return;
  const invisible = useGuestCursor ? "false" : "true";
  const script = `
set -eu
U=omarchy
UID_=$(id -u "$U" 2>/dev/null || echo 1000)
HYPR_DIR="/home/$U/.config/hypr"
mkdir -p "$HYPR_DIR"
tmp="$HYPR_DIR/.browser.lua.tmp"
cat > "$tmp" <<'LUA'
hl.config({
  cursor = {
    no_hardware_cursors = 1,
    invisible = ${invisible},
  },
})
if omarchy_startup_cursor and omarchy_startup_cursor.config then
  omarchy_startup_cursor.config.invisible = ${invisible}
end
LUA
if ! cmp -s "$tmp" "$HYPR_DIR/browser.lua" 2>/dev/null; then
  chown "$U:$U" "$tmp"
  mv -f "$tmp" "$HYPR_DIR/browser.lua"
  sig=$(ls "/run/user/$UID_/hypr" 2>/dev/null | head -n 1 || true)
  if [ -n "$sig" ]; then
    runuser -u "$U" -- env XDG_RUNTIME_DIR="/run/user/$UID_" HYPRLAND_INSTANCE_SIGNATURE="$sig" \
      hyprctl reload >/dev/null 2>&1 || true
  fi
else
  rm -f "$tmp"
fi
`;
  try {
    await targetVm.exec("/bin/bash", ["-c", script], { user: "root", timeout: 15000 });
  } catch {}
}

let armed = false;
let disarmTimer = 0;
const instantBoot = params.get("instant") === "1";

function setKiosk(on) {
  const active = !!on;
  appEl.dataset.kiosk = String(active);
  btnKiosk?.setAttribute("aria-pressed", String(active));
  if (kioskPill) kioskPill.hidden = !active;
  window.dispatchEvent(new Event("resize"));
}
if (params.get("kiosk") === "1") {
  setKiosk(true);
}
if (instantBoot && armHint) {
  armHint.textContent = "Instant launch enabled — single click boots Omarchy.";
}

const consoleLines = [];
const MAX_CONSOLE_LINES = 600;
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\|\x1b[()][0-9A-Za-z]|\x1b[=>78]/g;

function fmtMB(bytes) {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 ** 3)).toFixed(2)} GB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 20 * 1024 * 1024 ? 1 : 0)} MB`;
}

function setState(state, label) {
  appEl.dataset.state = state;
  stateLabel.textContent = label;
}

function setProgress(pct, stageText) {
  bootProgressPct = Math.max(bootProgressPct, Math.min(100, Math.round(pct)));
  if (stageText) bootStageText.textContent = stageText;
  bootProgressFill.style.width = `${Math.max(2, bootProgressPct)}%`;
  bootProgressBar.setAttribute("aria-valuenow", String(bootProgressPct));
  bootProgressMeta.textContent = `${bootProgressPct}% · ${fmtMB(downloadedBytes)} streamed`;
}

function setStep(activeStep) {
  const order = ["kernel", "rootfs", "systemd", "desktop"];
  const idx = order.indexOf(activeStep);
  for (const el of bootStepEls) {
    const i = order.indexOf(el.dataset.step);
    el.classList.toggle("done", i < idx);
    el.classList.toggle("active", i === idx);
  }
}

function appendConsole(text) {
  const clean = text.replace(ANSI_RE, "").replace(/\r/g, "");
  if (!clean.trim()) return;
  for (const line of clean.split("\n")) {
    if (!line.trim()) continue;
    consoleLines.push(line);
    if (consoleLines.length > MAX_CONSOLE_LINES) consoleLines.shift();

    if (!shown && vm) {
      if (line.includes("EXT4-fs") || line.includes("erofs") || line.includes("kwblk")) {
        setStep("rootfs");
        setProgress(Math.max(bootProgressPct, 42), "Streaming Arch Linux ARM & Omarchy rootfs…");
      } else if (line.includes("systemd[1]:")) {
        setStep("systemd");
        setProgress(Math.max(bootProgressPct, 62), "Starting systemd, udev, and seatd…");
      } else if (line.includes("Reached target") && line.includes("Basic System")) {
        setProgress(Math.max(bootProgressPct, 74));
      } else if (line.includes("Multi-User System") || line.includes("Omarchy desktop") || line.includes("Seat management")) {
        setStep("desktop");
        setProgress(Math.max(bootProgressPct, 86), "Launching Hyprland compositor & Quickshell…");
      } else if (line.includes("renderer loaded")) {
        setProgress(Math.max(bootProgressPct, 94), "WebGL2 virgl renderer active — waiting for first frame…");
      }
    }
  }
  consoleOut.textContent = consoleLines.join("\n");
  consoleOut.scrollTop = consoleOut.scrollHeight;
  bootTailEl.textContent = consoleLines.slice(-8).join("\n");
  bootTailEl.scrollTop = bootTailEl.scrollHeight;
}

const IS_LOCAL_DEV = location.hostname === "127.0.0.1" || location.hostname === "localhost";
const log = (msg) => {
  console.log(msg);
  appendConsole(String(msg));
  if (IS_LOCAL_DEV) {
    fetch("./log", { method: "POST", body: `${new Date().toISOString()} ${msg}` }).catch(() => {});
  }
};

const displayCtl = createDisplayController({
  frameEl: displayFrame,
  selectEl: cfgDisplay,
  params,
  log,
});
function formatResLabel(w, h) {
  const s = displayCtl.getSpec();
  return s.scale > 1 ? `${w}×${h} @${s.scale}x` : `${w}×${h}`;
}
{
  const s = displayCtl.getSpec();
  telRes.textContent = formatResLabel(s.width, s.height);
}

function showError(msg) {
  launcherErr.textContent = msg;
  launcherErr.hidden = false;
  setState("error", "Error");
}

function showStatus(msg) {
  launcherStatus.textContent = msg;
  launcherStatus.hidden = !msg;
}

// ── Service Worker registration (GitHub Pages COOP/COEP + chunked EROFS) ──
async function ensureServiceWorker() {
  if (!("serviceWorker" in navigator)) return false;
  navigator.serviceWorker.addEventListener("message", (ev) => {
    const m = ev.data;
    if (m?.type === "omarchy-download-bytes" && vm && !shown) {
      downloadedBytes += m.bytes;
      const frac = Math.min(1, downloadedBytes / estimatedBootBytes);
      const streamedPct = 22 + Math.round(frac * 38); // maps download into 22%..60%
      setProgress(Math.max(bootProgressPct, streamedPct));
    }
  });
  try {
    const reg = await navigator.serviceWorker.register("./sw.js", { scope: "./" });
    await navigator.serviceWorker.ready;
    // Wait briefly for clients.claim() to attach the SW controller on first visit.
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 1200);
        navigator.serviceWorker.addEventListener("controllerchange", () => {
          clearTimeout(t);
          resolve();
        }, { once: true });
      });
    }
    // Reload once if we still lack COOP/COEP or SW control (e.g. first visit or
    // after Ctrl+Shift+R hard refresh). Use a 10s timestamp guard so a future
    // manual hard refresh can recover without looping.
    const needsReload = !crossOriginIsolated || !navigator.serviceWorker.controller;
    const lastReload = Number(sessionStorage.getItem("omarchy-sw-reload-at") || 0);
    if (needsReload && reg.active && Date.now() - lastReload > 10000) {
      sessionStorage.setItem("omarchy-sw-reload-at", String(Date.now()));
      location.reload();
      return true;
    }
  } catch (e) {
    console.warn("[sw] registration skipped:", e);
  }
  return false;
}

// Direct chunked DiskBase fallback (zero Service Worker dependency — guarantees
// omarchy.erofs never 404s even if SW is disabled, blocked, or hard-refreshed).
function makeDirectChunkedDisk(manifest) {
  const { totalSize, chunkSize, chunks, etag } = manifest;
  const base = new URL("./distros/", location.href);
  const blockCache = new Map();
  const CACHE_BLK = 256 * 1024;
  const MAX_BLOCKS = 256; // 64 MiB LRU cache

  async function fetchRange(start, end) {
    const first = Math.floor(start / chunkSize);
    const last = Math.floor(end / chunkSize);
    const out = new Uint8Array(end - start + 1);
    let pos = 0;
    for (let idx = first; idx <= last; idx++) {
      const cStart = idx * chunkSize;
      const relStart = idx === first ? start - cStart : 0;
      const relEnd = idx === last ? end - cStart : chunkSize - 1;
      const url = new URL(chunks[idx], base).href;
      let buf;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await fetch(url, { headers: { Range: `bytes=${relStart}-${relEnd}` } });
          if (res.status === 206) {
            buf = new Uint8Array(await res.arrayBuffer());
            break;
          }
          if (res.ok) {
            buf = new Uint8Array(await res.arrayBuffer()).subarray(relStart, relEnd + 1);
            break;
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
      }
      if (!buf) throw new Error(`Failed to fetch chunk ${chunks[idx]}`);
      out.set(buf, pos);
      pos += buf.byteLength;
      downloadedBytes += buf.byteLength;
      if (vm && !shown) {
        const frac = Math.min(1, downloadedBytes / estimatedBootBytes);
        setProgress(Math.max(bootProgressPct, 22 + Math.round(frac * 38)));
      }
    }
    return out;
  }

  async function getBlock(bi) {
    let p = blockCache.get(bi);
    if (p) {
      blockCache.delete(bi);
      blockCache.set(bi, p);
      return p;
    }
    const start = bi * CACHE_BLK;
    const end = Math.min(totalSize - 1, start + CACHE_BLK - 1);
    p = fetchRange(start, end);
    blockCache.set(bi, p);
    if (blockCache.size > MAX_BLOCKS) {
      blockCache.delete(blockCache.keys().next().value);
    }
    return p;
  }

  const diskBase = {
    size: totalSize,
    identity: `chunked-erofs ${etag || totalSize}`,
    async read(off, len) {
      const out = new Uint8Array(len);
      let pos = 0;
      while (pos < len) {
        const cur = off + pos;
        const bi = Math.floor(cur / CACHE_BLK);
        const inBlk = cur - bi * CACHE_BLK;
        const take = Math.min(len - pos, CACHE_BLK - inBlk);
        const blk = await getBlock(bi);
        out.set(blk.subarray(inBlk, inBlk + take), pos);
        pos += take;
      }
      return out;
    },
  };
  return new BaseDisk(diskBase);
}

// ── Two-click confirmation helpers ─────────────────────────────────
function disarmBoot() {
  armed = false;
  clearTimeout(disarmTimer);
  disarmTimer = 0;
  bootBtn.dataset.armed = "false";
  bootBtnLabel.textContent = "Boot Omarchy";
  disarmBtn.hidden = true;
  armHint.textContent = "Requires two clicks to prevent accidental downloads.";
}

function armBoot() {
  armed = true;
  showStatus("");
  launcherErr.hidden = true;
  bootBtn.dataset.armed = "true";
  bootBtnLabel.textContent = `Click again to download & boot (~${fmtMB(estimatedBootBytes)})`;
  disarmBtn.hidden = false;
  armHint.textContent = "Second click starts streaming the OS image. You can cancel at any time.";
  clearTimeout(disarmTimer);
  disarmTimer = setTimeout(disarmBoot, 15000);
}

// ── Preflight capability & image discovery ─────────────────────────
let disksReady = false;
let browserReady = false;

async function runPreflight() {
  const pfJspi = document.getElementById("pf-jspi");
  const pfCoi = document.getElementById("pf-coi");
  const pfGl = document.getElementById("pf-gl");
  const pfDisk = document.getElementById("pf-disk");

  const sup = await checkSupport();
  const hasJspi = typeof WebAssembly === "object" && typeof WebAssembly.Suspending === "function";
  pfJspi.dataset.ok = hasJspi ? "true" : "false";
  pfJspi.textContent = hasJspi ? "JSPI ready" : "JSPI missing";

  pfCoi.dataset.ok = crossOriginIsolated ? "true" : "warn";
  pfCoi.textContent = crossOriginIsolated ? "SMP Workers" : "Single-thread";

  let hasGl2 = false;
  try {
    hasGl2 = !!new OffscreenCanvas(1, 1).getContext("webgl2");
  } catch {}
  pfGl.dataset.ok = hasGl2 ? "true" : "warn";
  pfGl.textContent = hasGl2 ? "WebGL2 virgl" : "2D fallback";

  browserReady = sup.ok;
  if (!sup.ok) {
    showError(`Browser missing required WebAssembly support: ${sup.problems.join("; ")}`);
  }

  // 1) Prefer GitHub Pages chunked/single EROFS manifest when present
  try {
    const mRes = await fetch("./distros/omarchy.manifest.json", { cache: "no-cache" });
    if (mRes.ok) {
      const m = await mRes.json();
      if (m && m.totalSize > 0) {
        estimatedBootBytes = m.estimatedBootBytes || Math.min(m.totalSize, 160 * 1024 * 1024);
        imageSource = { kind: "erofs", totalSize: m.totalSize, estBootBytes: estimatedBootBytes, manifest: m };
        disksReady = true;
        pfDisk.dataset.ok = "true";
        pfDisk.textContent = "Omarchy 4.5 EROFS";
        downloadNoticeText.textContent =
          `Streams ~${fmtMB(estimatedBootBytes)} on boot (${fmtMB(m.totalSize)} compressed image, lazy-loaded)`;
      }
    }
  } catch {}

  // 2) Fallback to local dev server (serve.mjs /api/status with arch.ext4 + omarchy.img)
  if (!imageSource) {
    try {
      const res = await fetch("./api/status", { cache: "no-store" });
      if (res.ok) {
        const st = await res.json();
        const force = params.get("force") === "1";
        disksReady = !!(st.arch?.exists && st.omarchy?.exists && (st.ready !== false || force));
        if (disksReady) {
          estimatedBootBytes = 150 * 1024 * 1024;
          imageSource = {
            kind: "local",
            totalSize: (st.arch.size || 0) + (st.omarchy.size || 0),
            estBootBytes: estimatedBootBytes,
          };
          pfDisk.dataset.ok = "true";
          pfDisk.textContent = "Omarchy 4.5 ready";
          downloadNoticeText.textContent =
            `Streams ~${fmtMB(estimatedBootBytes)} on boot (15 MB Wasm kernel + lazy OS blocks)`;
        } else {
          pfDisk.dataset.ok = "warn";
          pfDisk.textContent = st.omarchy?.exists ? "Building image…" : "Run gpu/build.sh";
          downloadNoticeText.textContent = "Waiting for local Omarchy disk image build…";
          showError(st.omarchy?.exists
            ? "Omarchy disk image is still building. Reload once gpu/build.sh finishes."
            : "Disk image gpu/omarchy.img is not built yet. Run ./gpu/build.sh first, then reload.");
        }
      }
    } catch {
      pfDisk.dataset.ok = "false";
      pfDisk.textContent = "Image missing";
      downloadNoticeText.textContent = "No OS image manifest found.";
      showError("Could not locate distros/omarchy.manifest.json or local image server.");
    }
  }

  bootBtn.disabled = !browserReady || !disksReady;
}

// Check whether the desktop has actually painted (wallpaper or windows),
// not just Hyprland's initial empty black screen before Quickshell finishes.
function hasDesktopPixels() {
  try {
    const cw = Math.max(16, canvas.width || 1280);
    const ch = Math.max(16, canvas.height || 720);
    const pts = [[0.23, 0.28], [0.5, 0.5], [0.76, 0.3], [0.33, 0.72], [0.7, 0.72]];
    let sum = 0;
    for (const [fx, fy] of pts) {
      const x = Math.min(cw - 1, Math.floor(cw * fx));
      const y = Math.min(ch - 1, Math.floor(ch * fy));
      const d = ctx.getImageData(x, y, 1, 1).data;
      sum += d[0] + d[1] + d[2];
    }
    return sum > 180;
  } catch {
    return true;
  }
}

// ── Frame loop ─────────────────────────────────────────────────────
function markDisplayLive(mode) {
  if (shown) return;
  shown = true;
  renderMode = mode;
  setProgress(100, "Omarchy desktop ready");
  telGpu.textContent = mode;
  bootOverlay.hidden = true;
  setState("running", "Running");
  btnShot.hidden = false;
  btnStop.hidden = false;
  btnAudio.hidden = false;
  focusHint.hidden = true;
  setCaptured(true);
  syncGuestCursor(vm);
  installGuestAppFixes(vm, { log });
  log(`desktop live (${mode}) after ${((performance.now() - bootStartedAt) / 1000).toFixed(1)}s`);
}

function maybeRevealDesktop(mode, now) {
  if (shown) return;
  if (!firstGpuFrameAt) {
    firstGpuFrameAt = now;
    renderMode = mode;
    telGpu.textContent = mode;
    setStep("desktop");
    setProgress(95, "Starting Quickshell bar & Tokyo Night desktop…");
    log(`first GPU frame (${mode}) after ${((now - bootStartedAt) / 1000).toFixed(1)}s — waiting for desktop shell`);
    displayCtl.ensureApplied();
  }
  if (now - lastRevealProbeAt >= 400) {
    lastRevealProbeAt = now;
    const waitedMs = now - firstGpuFrameAt;
    if (hasDesktopPixels() || waitedMs > 75000) {
      markDisplayLive(mode);
      displayCtl.ensureApplied();
    } else if (waitedMs > 5000 && bootProgressPct < 99) {
      setProgress(Math.min(99, 95 + Math.floor(waitedMs / 8000)));
    }
  }
}

function drawLoop(now) {
  if (!vm) return;
  const sc = vm.gl?.gpu?.scanout;
  if (sc && sc.width > 0 && sc.height > 0 && (canvas.width !== sc.width || canvas.height !== sc.height)) {
    canvas.width = sc.width;
    canvas.height = sc.height;
    telRes.textContent = formatResLabel(sc.width, sc.height);
    canvasNeedsRedraw = true;
  }
  const g = vm.gl?.gpu?.drawFrame(ctx, canvasNeedsRedraw);
  if (g === true) {
    canvasNeedsRedraw = false;
    frameCount++;
    maybeRevealDesktop("virtio-gpu 3D (virgl)", now);
  } else if (g === null) {
    const f = vm.frame?.();
    if (f && f.width > 0 && f.height > 0) {
      if (canvas.width !== f.width || canvas.height !== f.height) {
        canvas.width = f.width;
        canvas.height = f.height;
        telRes.textContent = formatResLabel(f.width, f.height);
      }
      ctx.putImageData(new ImageData(f.data, f.width, f.height), 0, 0);
      frameCount++;
      maybeRevealDesktop("framebuffer 2D", now);
    }
  } else if (firstGpuFrameAt && !shown) {
    // Re-check periodically even while waiting for next damage frame
    maybeRevealDesktop(renderMode, now);
  }
  if (now - lastFpsAt >= 1000) {
    if (shown) telGpu.textContent = `${renderMode} · ${frameCount} fps`;
    frameCount = 0;
    lastFpsAt = now;
  }
  rafId = requestAnimationFrame(drawLoop);
}

function updateClock() {
  if (!bootStartedAt) return;
  const s = (performance.now() - bootStartedAt) / 1000;
  const mm = String(Math.floor(s / 60)).padStart(2, "0");
  const ss = (s % 60).toFixed(1).padStart(4, "0");
  bootTimerEl.textContent = `${mm}:${ss}`;
  telUptime.textContent = shown ? `up ${mm}:${String(Math.floor(s % 60)).padStart(2, "0")}` : `booting ${mm}:${ss}`;
  // Gentle time-based progress creep during silent systemd/Hyprland init so progress never looks frozen
  if (!shown && vm && bootProgressPct >= 40 && bootProgressPct < 92) {
    const target = Math.min(92, 42 + Math.floor(s * 1.4));
    if (target > bootProgressPct) setProgress(target);
  }
}

// ── Boot & cancel sequence ─────────────────────────────────────────
async function cancelBoot() {
  if (!bootAbort && !vm) return;
  cancelled = true;
  log("boot cancelled by user");
  try { bootAbort?.abort("cancelled"); } catch {}
  const activeVm = vm;
  cleanupVm();
  if (activeVm) {
    try { await activeVm.stop({ code: 0, reason: "cancelled by user" }); } catch {}
  }
  setState("idle", "Ready");
  launcherEl.hidden = false;
  bootOverlay.hidden = true;
  disarmBoot();
  showStatus("Boot cancelled.");
}

async function boot() {
  if (vm || bootAbort) return;
  disarmBoot();
  cancelled = false;
  launcherErr.hidden = true;
  showStatus("");
  launcherEl.hidden = true;
  bootOverlay.hidden = false;
  shown = false;
  firstGpuFrameAt = 0;
  lastRevealProbeAt = 0;
  bootProgressPct = 0;
  downloadedBytes = 0;
  bootStartedAt = performance.now();
  lastFpsAt = bootStartedAt;
  frameCount = 0;
  bootAbort = new AbortController();

  setState("booting", "Booting");
  setStep("kernel");
  setProgress(3, "Downloading Linux 7.3.4 Wasm kernel…");
  timerId = setInterval(updateClock, 100);

  const worker = params.get("worker") !== "0" && crossOriginIsolated;
  const cpus = worker ? Number(cfgCpus.value || 4) : 1;
  const memoryMiB = Number(cfgMem.value || 3072);

  try {
    audio = createAudioOut({
      log,
      onChange: (st) => {
        btnAudio.setAttribute("aria-pressed", String(!audio.muted && st !== "closed"));
      },
    });

    const isErofs = imageSource?.kind === "erofs";
    let useWorker = worker;
    let distroOpt;

    if (isErofs) {
      const erofsUrl = new URL("./distros/omarchy.erofs", location.href).href;
      // Probe whether sw.js is actively intercepting virtual distros/omarchy.erofs.
      // If not (e.g. hard refresh or SW disabled), fall back seamlessly to direct
      // chunked HTTP reads so distros/omarchy.erofs can never 404.
      let swServesErofs = false;
      try {
        const probe = await fetch(erofsUrl, { method: "HEAD", signal: bootAbort.signal });
        swServesErofs = probe.ok || probe.status === 206;
      } catch {}

      if (swServesErofs) {
        distroOpt = erofsUrl;
      } else {
        log("[host] service worker not intercepting virtual EROFS — using direct chunked reader");
        useWorker = false;
        distroOpt = makeDirectChunkedDisk(imageSource.manifest);
      }
    } else {
      distroOpt = new URL("./distros/arch.ext4", location.href).href;
    }

    const effectiveCpus = useWorker ? cpus : 1;
    const disks = isErofs
      ? [{ kind: "data", template: "bundled", name: "omarchy-erofs-data" }]
      : [{ kind: "http", url: new URL("./disk/omarchy.img", location.href).href, persist: "omarchy-web-v2" }];

    const initialSpec = displayCtl.getSpec();
    canvas.width = initialSpec.width;
    canvas.height = initialSpec.height;
    telRes.textContent = formatResLabel(initialSpec.width, initialSpec.height);

    let lastKernelLoaded = 0;
    const instance = await createKernel({
      worker: useWorker,
      cpus: effectiveCpus,
      memoryMiB,
      signal: bootAbort.signal,
      distro: distroOpt,
      disks,
      display: () => {
        const s = displayCtl.getSpec();
        return { width: s.width, height: s.height, dpi: s.dpi };
      },
      onDisplay: (mode) => {
        if (mode && mode.width > 0 && mode.height > 0) {
          telRes.textContent = formatResLabel(mode.width, mode.height);
        }
      },
      sound: audio,
      gpu: true,
      gl: { forwarder: false },
      onProgress: (p) => {
        if (cancelled) return;
        if (p.stage === "download" && p.loaded) {
          const delta = Math.max(0, p.loaded - lastKernelLoaded);
          lastKernelLoaded = p.loaded;
          downloadedBytes += delta;
          const pct = p.total ? 4 + (p.loaded / p.total) * 16 : 12;
          setProgress(pct, "Downloading Linux 7.3.4 Wasm kernel…");
        } else if (p.stage === "compile") {
          setProgress(22, "Compiling Linux 7.3.4 Wasm kernel…");
        } else if (p.stage === "memory") {
          setProgress(28, `Allocated ${p.mib} MiB guest memory (${effectiveCpus} vCPU)…`);
        } else if (p.stage === "start") {
          setStep("rootfs");
          setProgress(35, "Kernel started — mounting Arch Linux ARM…");
        }
      },
      log,
    });

    if (cancelled) {
      await instance.stop({ code: 0, reason: "cancelled by user" }).catch(() => {});
      return;
    }

    vm = instance;
    window.vm = vm;
    displayCtl.attach(vm);
    syncGuestCursor(vm);
    sessionBridge = attachSessionBridge(vm, { canvas, log });
    installGuestAppFixes(vm, { log });
    btnStop.hidden = false;
    btnShot.hidden = false;
    btnAudio.hidden = false;

    const decoder = new TextDecoder();
    vm.onOutput((b) => {
      appendConsole(decoder.decode(b, { stream: true }));
    });

    vm.exited.then((r) => {
      if (cancelled) return;
      log(`guest exited: ${JSON.stringify(r)}`);
      cleanupVm();
      setState("idle", "Stopped");
      launcherEl.hidden = false;
      bootOverlay.hidden = true;
      disarmBoot();
      if (r.code !== 0 && r.kind !== "stopped") {
        showError(`Guest stopped unexpectedly (${r.kind}: ${r.reason}). Open Console to inspect.`);
      }
    });

    rafId = requestAnimationFrame(drawLoop);
  } catch (err) {
    if (cancelled || bootAbort?.signal.aborted) return;
    log(`boot failed: ${err?.stack ?? err}`);
    cleanupVm();
    launcherEl.hidden = false;
    bootOverlay.hidden = true;
    disarmBoot();
    showError(err?.message ?? String(err));
  }
}

function cleanupVm() {
  cancelAnimationFrame(rafId);
  clearInterval(timerId);
  rafId = 0;
  timerId = 0;
  bootAbort = null;
  displayCtl.detach();
  sessionBridge?.dispose();
  sessionBridge = null;
  vm = null;
  window.vm = null;
  shown = false;
  firstGpuFrameAt = 0;
  lastRevealProbeAt = 0;
  setCaptured(false);
  setSuperSticky(false);
  focusHint.hidden = true;
  btnStop.hidden = true;
  btnShot.hidden = true;
  btnAudio.hidden = true;
  canvas.classList.remove("captured");
  displayFrame.classList.remove("captured");
  telUptime.textContent = "standby";
  audio?.close().catch(() => {});
  audio = null;
}

// ── Keyboard & pointer passthrough (evdev) ─────────────────────────
// Host Linux/Hyprland/Omarchy compositors intercept physical Super before the
// browser sees it. Support Right Alt (incl. AltGraph on EU/Nordic keyboards),
// Ctrl+Alt+<key> -> Super+<key>, a one-shot Super button, and clickable chords.
const KEY_LEFTMETA = 125;
const KEY_RIGHTMETA = 126;
const KEY_LEFTCTRL = 29;
const KEY_RIGHTCTRL = 97;
const KEY_LEFTALT = 56;
const KEY_RIGHTALT = 100;
const LOCKED_KEYS = [
  "MetaLeft",
  "MetaRight",
  "AltLeft",
  "AltRight",
  "KeyW",
  "KeyT",
  "KeyN",
  "KeyQ",
  "Space",
  "Tab",
  "Escape",
];
const IS_APPLE_HOST = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || "");
const metaHeldKeys = new Set();
const btnSuperSticky = document.getElementById("btn-super-sticky");

let inputCaptured = false;
let superSticky = false;
let ctrlAltMappedKey = 0;

function setCaptured(on) {
  inputCaptured = !!(on && shown && vm);
  canvas.classList.toggle("captured", inputCaptured);
  displayFrame.classList.toggle("captured", inputCaptured);
  focusHint.hidden = !shown || inputCaptured;
  if (inputCaptured) {
    canvas.focus({ preventScroll: true });
    audio?.resume();
    if (document.fullscreenElement) {
      navigator.keyboard?.lock?.(LOCKED_KEYS).catch(() => {});
    }
  } else {
    metaHeldKeys.clear();
    vm?.evdev?.releaseAll();
  }
}

function setSuperSticky(on) {
  superSticky = !!on;
  if (btnSuperSticky) btnSuperSticky.setAttribute("aria-pressed", String(superSticky));
}

function sendChord(codes) {
  if (!vm?.evdev) return;
  for (const c of codes) vm.evdev.key(c, true);
  setTimeout(() => {
    for (let i = codes.length - 1; i >= 0; i--) vm?.evdev?.key(codes[i], false);
  }, 90);
  setCaptured(true);
}

const isAltRight = (e) => e.code === "AltRight" || e.key === "AltGraph";
const mapCode = (e) => (isAltRight(e) ? KEY_LEFTMETA : domCodeToLinux(e.code));

function isTextControl(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
}

// Capture on window (capture phase) whenever the display is active so keys never
// get lost if canvas focus shifts, while staying out of the way of Console input.
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (armed) { disarmBoot(); return; }
    if (!bootOverlay.hidden && !shown) { cancelBoot(); return; }
  }
  if (!inputCaptured || !vm?.evdev || !consoleDrawer.hidden || isTextControl(document.activeElement)) return;

  const k = mapCode(e);
  if (!k) return;

  // One-shot sticky Super: wrap the next non-modifier keypress in guest Super
  if (superSticky && k !== KEY_LEFTMETA && k !== KEY_LEFTCTRL && k !== KEY_RIGHTCTRL && k !== KEY_LEFTALT && k !== KEY_RIGHTALT) {
    e.preventDefault();
    e.stopPropagation();
    setSuperSticky(false);
    sendChord([KEY_LEFTMETA, k]);
    return;
  }

  // Ctrl + Alt + <key> -> Guest Super + <key> (works on Omarchy/Hyprland/macOS hosts!)
  const isModOnly = k === KEY_LEFTCTRL || k === KEY_RIGHTCTRL || k === KEY_LEFTALT || k === KEY_RIGHTALT || k === KEY_LEFTMETA || k === KEY_RIGHTMETA;
  if (e.ctrlKey && e.altKey && !isAltRight(e) && !isModOnly) {
    e.preventDefault();
    e.stopPropagation();
    vm.evdev.key(KEY_LEFTCTRL, false);
    vm.evdev.key(KEY_RIGHTCTRL, false);
    vm.evdev.key(KEY_LEFTALT, false);
    vm.evdev.key(KEY_LEFTMETA, true);
    vm.evdev.key(k, true);
    ctrlAltMappedKey = k;
    return;
  }

  // macOS swallows keyup for non-modifier keys pressed while Command (Meta) is held.
  if (IS_APPLE_HOST && e.metaKey && !isModOnly) {
    metaHeldKeys.add(k);
  }

  vm.evdev.key(k, true);
  e.preventDefault();
  e.stopPropagation();
}, { capture: true });

window.addEventListener("keyup", (e) => {
  if (!inputCaptured || !vm?.evdev || !consoleDrawer.hidden || isTextControl(document.activeElement)) return;
  const k = mapCode(e);
  if (!k) return;

  if (ctrlAltMappedKey && (k === ctrlAltMappedKey || k === KEY_LEFTCTRL || k === KEY_RIGHTCTRL || k === KEY_LEFTALT)) {
    vm.evdev.key(ctrlAltMappedKey, false);
    vm.evdev.key(KEY_LEFTMETA, false);
    ctrlAltMappedKey = 0;
    e.preventDefault();
    e.stopPropagation();
    return;
  }

  if (IS_APPLE_HOST && (k === KEY_LEFTMETA || k === KEY_RIGHTMETA) && metaHeldKeys.size > 0) {
    for (const held of metaHeldKeys) vm.evdev.key(held, false);
    metaHeldKeys.clear();
  } else {
    metaHeldKeys.delete(k);
  }

  vm.evdev.key(k, false);
  e.preventDefault();
  e.stopPropagation();
}, { capture: true });

window.addEventListener("blur", () => {
  ctrlAltMappedKey = 0;
  setCaptured(false);
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    ctrlAltMappedKey = 0;
    setCaptured(false);
  }
});

document.addEventListener("fullscreenchange", () => {
  if (document.fullscreenElement) {
    navigator.keyboard?.lock?.(LOCKED_KEYS).catch(() => {});
    if (shown) setCaptured(true);
  } else {
    navigator.keyboard?.unlock?.();
  }
});

// Click anywhere on the display frame or canvas to capture keyboard & focus!
displayFrame.addEventListener("pointerdown", (e) => {
  if (!shown) return;
  if (!consoleDrawer.hidden) toggleConsole(false);
  setCaptured(true);
});

const BTN = [0x110, 0x112, 0x111]; // left, middle, right
const pointerPos = (e) => pointerPosInCanvas(canvas, e.clientX, e.clientY);

canvas.addEventListener("pointermove", (e) => vm?.evdev?.moveTo(...pointerPos(e)));
canvas.addEventListener("pointerdown", (e) => {
  if (shown) setCaptured(true);
  audio?.resume();
  vm?.evdev?.moveTo(...pointerPos(e));
  vm?.evdev?.tabletButton(BTN[e.button] ?? BTN[0], true);
});
canvas.addEventListener("pointerup", (e) => {
  vm?.evdev?.tabletButton(BTN[e.button] ?? BTN[0], false);
});
canvas.addEventListener("contextmenu", (e) => e.preventDefault());
canvas.addEventListener("wheel", (e) => {
  if (!vm?.evdev) return;
  vm.evdev.tabletWheel(e.deltaY < 0 ? 1 : -1);
  e.preventDefault();
}, { passive: false });

// Clickable dock shortcut buttons (work even when host Omarchy owns Super)
btnSuperSticky?.addEventListener("click", () => {
  setSuperSticky(!superSticky);
  if (shown) setCaptured(true);
});
for (const btn of document.querySelectorAll("[data-chord]")) {
  btn.addEventListener("click", () => {
    const codes = btn.dataset.chord.split(",").map(Number).filter(Boolean);
    if (codes.length) sendChord(codes);
  });
}

// ── Chrome controls ────────────────────────────────────────────────
bootBtn.addEventListener("click", () => {
  if (bootBtn.disabled) return;
  if (instantBoot || armed) boot();
  else armBoot();
});
disarmBtn.addEventListener("click", disarmBoot);
btnCancelBoot.addEventListener("click", cancelBoot);

btnStop.addEventListener("click", async () => {
  if (!vm) return;
  if (!shown) return cancelBoot();
  setState("booting", "Shutting down");
  try {
    await vm.sync({ timeout: 5000 });
    await vm.stop({ code: 0, reason: "user poweroff" });
  } catch {}
});

btnAudio.addEventListener("click", () => {
  if (!audio) return;
  audio.muted = !audio.muted;
  if (!audio.muted) audio.resume();
  btnAudio.setAttribute("aria-pressed", String(!audio.muted));
});

function toggleConsole(open) {
  const next = open ?? consoleDrawer.hidden;
  consoleDrawer.hidden = !next;
  btnConsole.setAttribute("aria-expanded", String(next));
  if (next) {
    consoleOut.scrollTop = consoleOut.scrollHeight;
    consoleInput.focus();
  }
}
btnConsole.addEventListener("click", () => toggleConsole());
btnConsoleClose.addEventListener("click", () => toggleConsole(false));
btnConsoleClear.addEventListener("click", () => {
  consoleLines.length = 0;
  consoleOut.textContent = "";
});

consoleForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const cmd = consoleInput.value;
  if (!vm || !cmd) return;
  vm.write(cmd + "\n");
  consoleInput.value = "";
});

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else displayFrame.requestFullscreen?.().catch(() => {});
}
btnFullscreen.addEventListener("click", toggleFullscreen);
btnKiosk?.addEventListener("click", () => setKiosk(appEl.dataset.kiosk !== "true"));
btnKioskExit?.addEventListener("click", (e) => {
  e.stopPropagation();
  setKiosk(false);
});
btnKioskFullscreen?.addEventListener("click", (e) => {
  e.stopPropagation();
  toggleFullscreen();
});

window.shot = (name = "shot.png") => new Promise((resolve) => {
  canvas.toBlob(async (b) => {
    if (!b) return resolve(false);
    if (IS_LOCAL_DEV) {
      await fetch(`./shot?name=${encodeURIComponent(name)}`, { method: "POST", body: b }).catch(() => {});
    }
    resolve(true);
  });
});

btnShot.addEventListener("click", async () => {
  await window.shot("manual-shot.png");
  canvas.toBlob((b) => {
    if (!b) return;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(b);
    a.download = `omarchy-${Date.now()}.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
});

if (params.get("debug") === "1") setInterval(() => window.shot("shot.png"), 10000);

// ── Startup ────────────────────────────────────────────────────────
const reloading = await ensureServiceWorker();
if (!reloading) {
  await runPreflight();
  if (params.get("autoboot") === "1" && !bootBtn.disabled) {
    boot();
  }
}
