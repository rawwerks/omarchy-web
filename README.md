# Omarchy in a Tab

Boot real **Omarchy 4.5** (Arch Linux ARM, systemd, Hyprland 0.56, Quickshell, Foot, Neovim, Btop, Fastfetch) locally inside a browser tab — no remote desktop stream, no VNC, and no server-side VM.

- **Live site:** https://bjarneo.github.io/omarchy-web/
- **How it's made:** https://bjarneo.github.io/omarchy-web/how-it-works.html

## How it works

- **Linux 7.3.4 compiled to WebAssembly** (`unkernel.wasm`) runs the real Linux kernel, MMU, overlayfs, cgroups, and zstd EROFS natively in Wasm.
- **`kwemu` aarch64 JIT** runs unmodified Arch Linux ARM binaries across up to 4 Web Workers (SMP).
- **`virgl.wasm` over WebGL2** exposes a hardware-accelerated `virtio-gpu` 3D device (`/dev/dri/card0`) to Hyprland.
- **100% static GitHub Pages delivery:** `gpu/web/sw.js` injects `COOP`/`COEP` headers for `SharedArrayBuffer` and stitches HTTP `Range` requests across `≤45 MiB` static chunks of a zstd-compressed EROFS rootfs (`omarchy.erofs`). Your changes persist locally in IndexedDB.
- **Native desktop ergonomics:** Auto Retina/HiDPI (`2x`) scaling with live window resize (`virtio-gpu` EDID hotplug + Hyprland reload), zero-lag host hardware cursor (`?cursor=guest` opt-in for guest software cursor), bidirectional Wayland clipboard (`wl-copy`/`wl-paste`) + host timezone sync, macOS `⌘` chord handling, and edge-to-edge **Kiosk** mode (`?kiosk=1&instant=1`).

## Build & run locally

```bash
# 1. Build Arch Linux ARM base + install Omarchy 4.5 onto gpu/omarchy.img
REBUILD_BASE=1 REBUILD_DATA=1 ./gpu/build.sh

# 2. Run the local web server
node gpu/serve.mjs
# Open http://127.0.0.1:8640/

# 3. (Optional) Pack a 100% static GitHub Pages bundle into ./pages/
node gpu/pack-pages.mjs

# Test the GitHub Pages bundle locally (without server COOP/COEP headers)
PAGES=1 node gpu/serve.mjs
# Open http://127.0.0.1:8641/
```

## Browser requirements

- Chrome / Edge 137+, Firefox 153+, or Safari 27+ (requires WebAssembly JSPI + WebGL2).
- First boot streams ~150 MB on demand; two-click confirmation and Cancel are built in.
