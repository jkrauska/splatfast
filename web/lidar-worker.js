/* LiDAR worker: fetch and decode EPT nodes, and fit chunks (fit.js).
 *
 *   {op: 'decode', url, from, frame, grid, want}  one EPT node's returns, routed to the tile's chunks
 *   {op: 'fit', ..., key}                         SplatFit.fitChunk, kept in Cache Storage under key if given
 *   {op: 'terrain', ..., key}                     SplatFit.fitTerrain, kept the same way
 *   {op: 'load', key}                             a chunk fitted before, or null
 *
 * USGS EPT is Web Mercator (EPSG:3857) with heights in meters. The scene frame is Web Mercator scaled
 * by k = cos(origin latitude) about the origin (X0, Y0): x east, z south, y the elevation.
 */
importScripts('vendor/laz-perf.js', 'fit.js');
const lazPerf = createLazPerf({locateFile: f => `vendor/${f}`});
const NOISE = c => c === 7 || c === 18;

// sources.js's adSafe (a classic worker can't import it): ad blockers block EPT nodes like 9-344-300-250
const adSafe = url => url.replace(/[^/]*$/, f => f.replaceAll('-', '%2D'));

// a tile makes thousands of requests and one now and then drops or gets a 5xx: retry those, each time from the
// next of the file's URLs
const RETRY_MS = [500, 2000, 5000];
async function fetchRetry(urls, read) {
  for (let i = 0; ; i++) {
    const url = urls[i % urls.length];
    let res = null;
    try {
      res = await fetch(adSafe(url));
      if (res.ok) return await read(res);
    } catch (err) {  // network error, on the request or while reading the body
      if (i === RETRY_MS.length) throw new Error(`${err.message}: ${url}`, {cause: err});
    }
    if (res && !res.ok && (i === RETRY_MS.length || res.status < 500 && res.status !== 429)) throw new Error(`${res.status} fetching ${url}`);
    await new Promise(r => setTimeout(r, RETRY_MS[i]));
  }
}

// EPT files never change once published: keep them in Cache Storage, under url whichever of from they came by
const CACHE = 'splatfast-ept-v1';
async function cachedBytes(url, from) {
  let cache = null;
  try { cache = await caches.open(CACHE); const hit = await cache.match(url); if (hit) return {buf: await hit.arrayBuffer(), hit: true}; } catch {}
  const buf = await fetchRetry(from, res => res.arrayBuffer());
  if (cache) cache.put(url, new Response(buf)).catch(() => {});
  return {buf, hit: false};
}

// fitted chunks: packed splats, terrain heights and terrain extras in one body, the rest in a header
const CHUNKS = 'splatfast-chunks-v1';
const chunkUrl = key => `https://cache.splatfast/chunk/${encodeURIComponent(key)}`;
const SCALARS = ['count', 'nVox', 'nWall', 'nOutline', 'nSheet', 'yb', 'yMin', 'yMax', 'empty', 'hasGround', 'points', 'added'];

/** Store a fit result; the Blob copies the buffers now, before they are transferred away. */
function saveChunk(key, r) {
  const meta = {lens: [r.packed.length, r.verts.length, r.aux.length]};
  for (const k of SCALARS) meta[k] = r[k];
  const res = new Response(new Blob([r.packed, r.verts, r.aux]), {headers: {'x-chunk': encodeURIComponent(JSON.stringify(meta))}});
  caches.open(CHUNKS).then(c => c.put(chunkUrl(key), res)).catch(() => {});  // full storage: just no cache
}

async function loadChunk(key) {
  let hit;
  try { hit = await (await caches.open(CHUNKS)).match(chunkUrl(key)); } catch { return null; }
  if (!hit) return null;
  const meta = JSON.parse(decodeURIComponent(hit.headers.get('x-chunk'))), buf = await hit.arrayBuffer(), [np, nv, na] = meta.lens;
  const packed = new Uint32Array(buf, 0, np), verts = new Float32Array(buf, 4 * np, nv), aux = new Uint8Array(buf, 4 * (np + nv), na);
  return {...meta, packed, verts, aux, transfer: [buf]};
}

onmessage = async ({data: m}) => {
  try {
    if (m.op === 'decode') {
      const r = await decode(m);
      postMessage({id: m.id, ok: true, result: r}, r.parts.flatMap(p => [p.x.buffer, p.y.buffer, p.z.buffer, p.cls.buffer]));
    } else if (m.op === 'fit' || m.op === 'terrain') {
      const r = m.op === 'fit' ? SplatFit.fitChunk(m) : SplatFit.fitTerrain(m);
      if (m.key) saveChunk(m.key, r);
      postMessage({id: m.id, ok: true, result: r}, r.transfer);
    } else if (m.op === 'load') {
      const r = await loadChunk(m.key);
      postMessage({id: m.id, ok: true, result: r}, r ? r.transfer : []);
    }
  } catch (err) {
    postMessage({id: m.id, ok: false, error: String(err && err.stack || err)});
  }
};

/** Returns of one node, in scene coordinates, split among the chunks that want them.
 *  grid: x0, z0 (tile's northwest corner), C (chunk size), n (chunks across), M (margin).
 *  want: Int8Array(n * n), the tag each chunk gives this node's returns, or -1 if it doesn't want them. */
async function decode({url, from, frame: {X0, Y0, k}, grid: {x0, z0, C, n, M}, want}) {
  const lp = await lazPerf;
  const {buf, hit} = await cachedBytes(url, from);
  const bytes = new Uint8Array(buf), h = new DataView(buf);
  const sx = h.getFloat64(131, true), sy = h.getFloat64(139, true), sz = h.getFloat64(147, true);
  const ox = h.getFloat64(155, true), oy = h.getFloat64(163, true), oz = h.getFloat64(171, true);
  const fp = lp._malloc(bytes.length);
  lp.HEAPU8.set(bytes, fp);
  const las = new lp.LASZip();
  las.open(fp, bytes.length);
  const count = las.getCount(), ext = las.getPointFormat() >= 6, pp = lp._malloc(las.getPointLength());
  let dv = new DataView(lp.HEAPU8.buffer);
  const X = new Float32Array(count), Z = new Float32Array(count), Y = new Float32Array(count), K = new Uint8Array(count);
  const span = C * n;
  let m = 0;
  for (let i = 0; i < count; i++) {
    las.getPoint(pp);
    if (dv.buffer !== lp.HEAPU8.buffer) dv = new DataView(lp.HEAPU8.buffer);  // the wasm heap grew
    const cl = ext ? dv.getUint8(pp + 16) : dv.getUint8(pp + 15) & 31;
    if (NOISE(cl)) continue;
    const x = ((dv.getInt32(pp, true) * sx + ox) - X0) * k - x0, z = (Y0 - (dv.getInt32(pp + 4, true) * sy + oy)) * k - z0;
    if (x < -M || z < -M || x >= span + M || z >= span + M) continue;
    X[m] = x; Z[m] = z; Y[m] = dv.getInt32(pp + 8, true) * sz + oz; K[m] = cl; m++;
  }
  lp._free(pp); lp._free(fp); las.delete();

  // each return goes to every chunk whose margin-grown square holds it (up to four)
  const span0 = v => [Math.max(0, Math.floor((v - M) / C)), Math.min(n - 1, Math.floor((v + M) / C))];
  const cnt = new Uint32Array(n * n);
  const each = (i, fn) => {
    const [c0, c1] = span0(X[i]), [r0, r1] = span0(Z[i]);
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) if (want[r * n + c] >= 0) fn(r * n + c);
  };
  for (let i = 0; i < m; i++) each(i, ci => cnt[ci]++);
  const parts = [], slot = new Array(n * n);
  for (let ci = 0; ci < n * n; ci++) if (cnt[ci]) {
    slot[ci] = {ci, tag: want[ci], x: new Float32Array(cnt[ci]), y: new Float32Array(cnt[ci]), z: new Float32Array(cnt[ci]), cls: new Uint8Array(cnt[ci]), k: 0};
    parts.push(slot[ci]);
  }
  for (let i = 0; i < m; i++) each(i, ci => {
    const p = slot[ci], j = p.k++;
    p.x[j] = X[i] + x0; p.y[j] = Y[i]; p.z[j] = Z[i] + z0; p.cls[j] = K[i];
  });
  for (const p of parts) delete p.k;
  return {parts, read: count, kept: m, bytes: bytes.length, hit};
}
