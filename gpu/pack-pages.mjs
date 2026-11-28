#!/usr/bin/env node
// Flattens gpu/arch.ext4 + gpu/omarchy.img into a lean zstd-compressed EROFS
// image (omarchy.erofs) using native host mkfs.erofs (--tar=f) for speed, splits
// it into <=45 MiB static chunks for GitHub Pages, and assembles ./pages/.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, createReadStream, createWriteStream, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createKernel, nodeFs } from "./pkg/package/dist/node.mjs";

const GPU_DIR = new URL(".", import.meta.url).pathname;
const ROOT_DIR = join(GPU_DIR, "..");
const PAGES_DIR = join(ROOT_DIR, "pages");
const OUT_DIR = join(GPU_DIR, "cache", "erofs-out");
const TAR_PATH = join(OUT_DIR, "rootfs.tar");
const EROFS_PATH = join(OUT_DIR, "omarchy.erofs");
const CHUNK_SIZE = 45 * 1024 * 1024; // 45 MiB (< GitHub's 50 MiB warn / 100 MiB hard limit)
const MKFS_EROFS = process.env.MKFS_EROFS || (existsSync("/tmp/opencode/erofs-x86/usr/bin/mkfs.erofs") ? "/tmp/opencode/erofs-x86/usr/bin/mkfs.erofs" : "mkfs.erofs");

mkdirSync(OUT_DIR, { recursive: true });

if (!existsSync(EROFS_PATH) || process.env.REPACK === "1") {
  rmSync(TAR_PATH, { force: true });
  rmSync(EROFS_PATH, { force: true });
  console.log("[pack] Booting guest (snapshot mode) to trim & export merged rootfs tar...");
  const vm = await createKernel({
    worker: true,
    cpus: 4,
    memoryMiB: 3072,
    distro: join(GPU_DIR, "arch.ext4"),
    // Use snapshot: true so we don't mutate gpu/omarchy.img while trimming for GitHub Pages!
    disks: [{ kind: "file", path: join(GPU_DIR, "omarchy.img"), snapshot: true }],
    mounts: {
      "/mnt/out": { fs: nodeFs(OUT_DIR), readOnly: false, timeout: 120000 },
    },
    log: (m) => console.log(`[host] ${m}`),
  });

  const exportScript = `
set -euo pipefail

# Drop heavy packages not needed for the browser desktop demo (while keeping all of
# Omarchy 4.5 core, Hyprland, Quickshell, Foot, Neovim, Btop, Fastfetch, Lazygit,
# Starship, Imv, Omacalc, Hype, and every Omarchy theme with 1 background each).
drop=()
for p in qt6-multimedia qt6-multimedia-ffmpeg ffmpeg nautilus nautilus-python aether omawrite \
         webkit2gtk-4.1 ghostscript netpbm gst-plugins-bad gst-plugins-bad-libs gst-plugins-base \
         gst-plugins-base-libs gstreamer localsearch tinysparql exiv2 v4l-utils \
         qt6-translations binutils vim-runtime; do
  pacman -Qq "$p" >/dev/null 2>&1 && drop+=("$p")
done
if (( \${#drop[@]} > 0 )); then
  pacman -Rdd --noconfirm "\${drop[@]}" || true
fi

# Verify no broken shared library links on core desktop & terminal binaries
for bin in /usr/bin/Hyprland /usr/bin/quickshell /usr/bin/foot /usr/bin/btop /usr/bin/fastfetch /usr/bin/nvim; do
  if ldd "$bin" 2>&1 | grep -q "not found"; then
    echo "ERROR: broken shared library in $bin:"
    ldd "$bin" | grep "not found"
    exit 1
  fi
done

# Strip runtime-unused docs, headers, static archives, cmake, gir, non-English locales, caches
rm -rf /usr/share/doc/* /usr/share/man/* /usr/share/info/* /usr/share/gtk-doc/* \
       /usr/share/gir-1.0/* /usr/share/i18n/* /usr/share/qt6/doc/* \
       /usr/include/* /usr/lib/cmake/* /usr/lib/pkgconfig/* \
       /usr/lib/libQt6*.a /usr/lib/*.a /usr/lib/objects-RelWithDebInfo \
       /var/cache/pacman/pkg/* /var/log/journal/* /tmp/* /root/setup.log 2>/dev/null || true

# Keep only English locales (saves ~250 MB)
if [ -d /usr/share/locale ]; then
  find /usr/share/locale -mindepth 1 -maxdepth 1 ! -name 'en*' ! -name 'locale.alias' -exec rm -rf {} + 2>/dev/null || true
fi
# Trim unused huge Noto scripts while keeping Latin/Sans/Serif/Mono/Emoji + JetBrains Mono Nerd
if [ -d /usr/share/fonts/noto ]; then
  find /usr/share/fonts/noto -maxdepth 1 -type f \
    ! -name 'NotoSans-*' ! -name 'NotoSerif-*' ! -name 'NotoSansMono-*' \
    ! -name 'NotoColorEmoji*' ! -name 'NotoSansSymbols*' -delete 2>/dev/null || true
  fc-cache -f >/dev/null 2>&1 || true
fi

mkdir -p /mnt/rootbind
mount --bind / /mnt/rootbind
printf 'omarchy\\n' > /mnt/rootbind/usr/lib/kw-distro
printf 'omarchy-4.5-erofs\\n' > /mnt/rootbind/usr/lib/kw-image

# Ensure empty mountpoints exist inside the flattened image
mkdir -p /mnt/rootbind/{proc,sys,dev,run,tmp,data,mnt}

echo "[guest] Merged rootfs size before packing:"
du -sh /mnt/rootbind
echo "[guest] Streaming uncompressed tar to /mnt/out/rootfs.tar..."
tar --one-file-system --numeric-owner -cf /mnt/out/rootfs.tar -C /mnt/rootbind .
umount /mnt/rootbind
rmdir /mnt/rootbind
ls -lh /mnt/out/rootfs.tar
`;

  try {
    const proc = await vm.spawn("/bin/bash", ["-c", exportScript], { user: "root", pty: false, timeout: 180000 });
    const pipe = async (stream, dst) => {
      const r = stream.getReader();
      while (true) {
        const { value, done } = await r.read();
        if (done) break;
        dst.write(value);
      }
    };
    await Promise.all([pipe(proc.stdout, process.stdout), pipe(proc.stderr, process.stderr)]);
    const end = await proc.ended;
    if (end.type !== "exit" || end.code !== 0) {
      throw new Error(`rootfs export failed: ${JSON.stringify(end)}`);
    }
    vm.exec("/usr/bin/systemctl", ["poweroff"], { user: "root" }).catch(() => {});
    await vm.exited;
  } finally {
    await vm.stop({ code: 0, reason: "export done" }).catch(() => {});
  }

  console.log(`[pack] Compressing ${TAR_PATH} -> ${EROFS_PATH} with native ${MKFS_EROFS} (-zzstd,9)...`);
  const env = { ...process.env };
  if (MKFS_EROFS.includes("/tmp/opencode/erofs-x86")) {
    env.LD_LIBRARY_PATH = `/tmp/opencode/erofs-x86/usr/lib:${env.LD_LIBRARY_PATH || ""}`;
  }
  execFileSync(MKFS_EROFS, [
    "--tar=f",
    "-zzstd,9",
    "-L", "kwroot",
    EROFS_PATH,
    TAR_PATH,
  ], { stdio: "inherit", env });
  rmSync(TAR_PATH, { force: true });
}

const totalSize = statSync(EROFS_PATH).size;
console.log(`[pack] omarchy.erofs size: ${(totalSize / (1024 * 1024)).toFixed(1)} MiB (${totalSize} bytes)`);
if (totalSize > 950 * 1024 * 1024) {
  console.warn(`[pack] WARNING: ${(totalSize / (1024 * 1024)).toFixed(1)} MiB is close to GitHub Pages' 1 GB site cap!`);
}

// Assemble ./pages/ static bundle
rmSync(PAGES_DIR, { recursive: true, force: true });
mkdirSync(join(PAGES_DIR, "distros", "chunks"), { recursive: true });
mkdirSync(join(PAGES_DIR, "unkernel"), { recursive: true });

for (const entry of ["index.html", "how-it-works.html", "style.css", "main.js", "display.js", "clipboard.js", "apps.js", "sw.js", "assets", "fonts"]) {
  if (existsSync(join(GPU_DIR, "web", entry))) {
    cpSync(join(GPU_DIR, "web", entry), join(PAGES_DIR, entry), { recursive: true });
  }
}
for (const entry of ["web.mjs", "unkernel.wasm", "virgl.mjs", "virgl.wasm", "kwvk-naga.wasm", "_chunks"]) {
  const src = join(GPU_DIR, "pkg/package/dist", entry);
  if (existsSync(src)) cpSync(src, join(PAGES_DIR, "unkernel", entry), { recursive: true });
}
writeFileSync(join(PAGES_DIR, ".nojekyll"), "");

// Split omarchy.erofs into <=45 MiB chunks and compute ETag hash
const chunks = [];
const hash = createHash("sha256");
const numChunks = Math.ceil(totalSize / CHUNK_SIZE);
for (let i = 0; i < numChunks; i++) {
  const start = i * CHUNK_SIZE;
  const end = Math.min(totalSize - 1, start + CHUNK_SIZE - 1);
  const name = `chunks/${String(i).padStart(3, "0")}.bin`;
  const dstPath = join(PAGES_DIR, "distros", name);
  await new Promise((resolve, reject) => {
    const r = createReadStream(EROFS_PATH, { start, end });
    const w = createWriteStream(dstPath);
    r.on("data", (d) => hash.update(d));
    r.on("error", reject);
    w.on("error", reject);
    w.on("finish", resolve);
    r.pipe(w);
  });
  chunks.push(name);
  console.log(`[pack] wrote ${name} (${((end - start + 1) / (1024 * 1024)).toFixed(1)} MiB)`);
}

const digest = hash.digest("hex").slice(0, 16);
const manifest = {
  mode: "chunked",
  format: "erofs-zstd",
  totalSize,
  chunkSize: CHUNK_SIZE,
  estimatedBootBytes: Math.min(totalSize, Math.round(totalSize * 0.25) + 15 * 1024 * 1024),
  etag: `"omarchy-erofs-${digest}"`,
  chunks,
};
writeFileSync(join(PAGES_DIR, "distros", "omarchy.manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(`[pack] Ready in ./pages/ (${chunks.length} chunks, total ${(totalSize / (1024 * 1024)).toFixed(1)} MiB)`);
