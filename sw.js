// Service Worker for Omarchy in a Tab (GitHub Pages + local compatible):
// 1. Injects COOP/COEP/CORP headers so SharedArrayBuffer & 4-vCPU SMP work on GitHub Pages.
// 2. Serves virtual ./distros/omarchy.erofs (including HTTP Range requests) by stitching
//    <=45 MiB static chunks listed in ./distros/omarchy.manifest.json, with automatic retries.
// 3. Reports downloaded bytes to open clients for the live boot progress bar.

const MANIFEST_REL = "distros/omarchy.manifest.json";
let manifestCache = null;

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

function withIsolationHeaders(response) {
  if (response.status === 0) return response;
  const headers = new Headers(response.headers);
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Embedder-Policy", "require-corp");
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function reportBytes(bytes, kind) {
  if (!bytes || bytes <= 0) return;
  const clients = await self.clients.matchAll({ includeUncontrolled: true, type: "window" });
  for (const c of clients) {
    c.postMessage({ type: "omarchy-download-bytes", bytes, kind });
  }
}

async function loadManifest() {
  if (manifestCache) return manifestCache;
  const url = new URL(MANIFEST_REL, self.registration.scope).href;
  const res = await fetch(url, { cache: "no-cache" });
  if (!res.ok) return null;
  const json = await res.json();
  if (json && json.mode === "chunked" && Array.isArray(json.chunks) && json.totalSize > 0) {
    manifestCache = json;
    return json;
  }
  return null;
}

async function fetchChunkWithRetry(chunkUrl, relStart, relEnd, signal) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(chunkUrl, {
        headers: { Range: `bytes=${relStart}-${relEnd}` },
        signal,
      });
      if (res.ok || res.status === 206) return res;
      lastErr = new Error(`Chunk ${chunkUrl} HTTP ${res.status}`);
    } catch (e) {
      if (signal?.aborted) throw e;
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
  }
  throw lastErr;
}

async function serveChunkedDisk(request, manifest) {
  const { totalSize, chunkSize, chunks, etag } = manifest;
  const base = new URL("distros/", self.registration.scope);
  const rangeHdr = request.headers.get("range");
  let start = 0;
  let end = totalSize - 1;
  let status = 200;

  if (rangeHdr) {
    const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHdr);
    if (!m) {
      return new Response("Invalid Range", { status: 416 });
    }
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), totalSize - 1) : totalSize - 1;
    if (start >= totalSize || start > end) {
      return new Response("Range Not Satisfiable", {
        status: 416,
        headers: { "Content-Range": `bytes */${totalSize}` },
      });
    }
    status = 206;
  }

  const length = end - start + 1;
  const headers = new Headers({
    "Content-Type": "application/octet-stream",
    "Accept-Ranges": "bytes",
    "Content-Length": String(length),
    "ETag": etag || `"erofs-${totalSize}"`,
    "Cache-Control": "public, max-age=3600",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
    "Cross-Origin-Resource-Policy": "same-origin",
  });
  if (status === 206) {
    headers.set("Content-Range", `bytes ${start}-${end}/${totalSize}`);
  }
  if (request.method === "HEAD") {
    return new Response(null, { status, headers });
  }

  const firstChunk = Math.floor(start / chunkSize);
  const lastChunk = Math.floor(end / chunkSize);

  const stream = new ReadableStream({
    async start(controller) {
      try {
        for (let idx = firstChunk; idx <= lastChunk; idx++) {
          const chunkStartByte = idx * chunkSize;
          const relStart = idx === firstChunk ? start - chunkStartByte : 0;
          const relEnd = idx === lastChunk ? end - chunkStartByte : chunkSize - 1;
          const chunkUrl = new URL(chunks[idx], base).href;
          const res = await fetchChunkWithRetry(chunkUrl, relStart, relEnd, request.signal);
          if (res.status === 200) {
            const full = new Uint8Array(await res.arrayBuffer());
            const slice = full.subarray(relStart, relEnd + 1);
            controller.enqueue(slice);
            reportBytes(slice.byteLength, "disk");
          } else if (res.body) {
            const reader = res.body.getReader();
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              controller.enqueue(value);
              reportBytes(value.byteLength, "disk");
            }
          } else {
            const buf = new Uint8Array(await res.arrayBuffer());
            controller.enqueue(buf);
            reportBytes(buf.byteLength, "disk");
          }
        }
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
  });

  return new Response(stream, { status, headers });
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.cache === "only-if-cached" && req.mode !== "same-origin") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (url.pathname.endsWith("/distros/omarchy.erofs") && (req.method === "GET" || req.method === "HEAD")) {
    event.respondWith((async () => {
      const manifest = await loadManifest().catch(() => null);
      if (manifest) return serveChunkedDisk(req, manifest);
      const res = await fetch(req);
      return withIsolationHeaders(res);
    })());
    return;
  }

  if ((url.pathname.endsWith(".ext4") || url.pathname.endsWith(".img") || url.pathname.endsWith(".wasm")) && req.method === "GET") {
    event.respondWith((async () => {
      const res = await fetch(req);
      const len = Number(res.headers.get("content-length") || 0);
      if (len > 0) reportBytes(len, url.pathname.endsWith(".wasm") ? "wasm" : "disk");
      return withIsolationHeaders(res);
    })());
    return;
  }

  event.respondWith(fetch(req).then(withIsolationHeaders));
});
