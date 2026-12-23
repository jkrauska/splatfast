/* Imagery worker: one RGBA texture per tile, row 0 north, on the scene's (scaled Web Mercator) grid.
 *
 *   {box: [X0, Y0, X1, Y1] (EPSG:3857), size (m on the ground), maxT, mode: 'auto' | 'newest' | 'naip' | 'esri',
 *    year: the LiDAR's, which NAIP's is matched to except in 'newest'; 0 if unknown}
 *
 * NAIP: USDA aerial imagery (lower 48 and Hawaii, 0.3-1 m, every 2-3 years), as Cloud-Optimized
 * GeoTIFFs on Microsoft Planetary Computer, read by range requests. Esri World Imagery is the fallback
 * (and an option): export requests, already in Web Mercator.
 */
import { fromUrl } from './vendor/geotiff.js';
import { gridOnImage, lonLat, pickYear, utmZone } from './geo.js';

const STAC = 'https://planetarycomputer.microsoft.com/api/stac/v1/search';
const TOKEN = 'https://planetarycomputer.microsoft.com/api/sas/v1/token/naip';
const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/export';
const pow2 = v => 2 ** Math.ceil(Math.log2(v));

// textures made before, by the same code for the same box and settings, as WebP
const CACHE = 'splatfast-imagery-v1';

async function fromCache(url) {
  let hit;
  try { hit = await (await caches.open(CACHE)).match(url); } catch { return null; }
  if (!hit) return null;
  const bmp = await createImageBitmap(await hit.blob()), T = bmp.width, ctx = new OffscreenCanvas(T, T).getContext('2d');
  ctx.drawImage(bmp, 0, 0);
  return {rgba: new Uint8Array(ctx.getImageData(0, 0, T, T).data.buffer), T, meta: JSON.parse(decodeURIComponent(hit.headers.get('x-meta'))), cached: true};
}

/** Copies the texture into a canvas now (its buffer is about to be transferred), encodes and stores it later. */
function toCache(url, {rgba, T, meta}) {
  const cv = new OffscreenCanvas(T, T);
  cv.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.length), T, T), 0, 0);
  cv.convertToBlob({type: 'image/webp', quality: 0.9})
    .then(blob => caches.open(CACHE).then(c => c.put(url, new Response(blob, {headers: {'x-meta': encodeURIComponent(JSON.stringify(meta))}}))))
    .catch(() => {});  // full storage: just no cache
}

onmessage = async ({data: m}) => {
  // progress for the tile's log: a new step, or (same) a new text for the current one
  const say = (text, same = false) => postMessage({id: m.id, progress: text, same});
  try {
    const url = m.version && `https://cache.splatfast/imagery/${m.version}/${m.mode}/${m.year || 0}/${m.maxT}/${m.box.map(v => v.toFixed(1)).join(',')}`;
    let r = null;
    if (url) {
      say('imagery: checking the cache');
      r = await fromCache(url);
      if (r) say(`imagery from the cache: ${r.meta.source.split(' (')[0]} ${r.meta.dates ? r.meta.dates.join(', ') : ''}, ${r.T} px`);
    }
    if (!r && m.mode !== 'esri') r = await naip(m, say);
    if (!r && m.mode !== 'naip') r = await esri(m, say);
    if (r && url && !r.cached) toCache(url, r);
    postMessage({id: m.id, ok: true, result: r}, r ? [r.rgba.buffer] : []);
  } catch (err) {
    postMessage({id: m.id, ok: false, error: String(err && err.stack || err)});
  }
};

async function json(url, body) {
  const res = await fetch(url, body ? {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body)} : {});
  if (!res.ok) throw new Error(`${res.status} from ${url}`);
  return res.json();
}

async function naip({box, size, maxT, mode, year}, say) {
  const [X0, Y0, X1, Y1] = box, sw = lonLat(X0, Y0), ne = lonLat(X1, Y1), ll = [sw[0], sw[1], ne[0], ne[1]];
  say('NAIP: searching the Planetary Computer catalog');
  const found = (await json(STAC, {collections: ['naip'], bbox: ll, limit: 100})).features;
  if (!found.length) return null;
  const items = pickYear(found, ll, mode === 'newest' ? 0 : year);
  const gsd = Math.min(...items.map(it => it.properties.gsd || 1));
  const T = Math.min(maxT, Math.max(512, pow2(size / gsd))), px = size / T;
  const {token} = await json(TOKEN);
  const rgba = new Uint8Array(T * T * 4);
  for (const [i, it] of items.entries()) {
    say(`NAIP ${it.properties.datetime.slice(0, 10)}: image ${i + 1} of ${items.length} → ${T} px texture (${px.toFixed(2)} m/px)`, i > 0);
    const zone = utmZone(it.properties['proj:epsg'] ?? it.properties['proj:code']) ?? Math.floor((it.bbox[0] + it.bbox[2]) / 2 / 6 + 30) + 1;
    const tiff = await fromUrl(`${it.assets.image.href}?${token}`);
    const full = await tiff.getImage(0), [rx, ry] = full.getResolution();
    // the coarsest overview still at least as sharp as a texel
    let img = full, s = 1;
    for (let i = 1, nImg = await tiff.getImageCount(); i < nImg; i++) {
      const ov = await tiff.getImage(i), si = full.getWidth() / ov.getWidth();
      if (rx * si <= px) { img = ov; s = si; }
    }
    const on = gridOnImage(box, T, {origin: full.getOrigin(), res: [rx * s, ry * s], zone, w: img.getWidth(), h: img.getHeight()});
    if (!on) continue;
    const {win, at: [ax, bx, cx, ay, by, cy]} = on, ww = win[2] - win[0], wh = win[3] - win[1];
    const data = await img.readRasters({window: win, samples: [0, 1, 2], interleave: true});
    for (let r = 0; r < T; r++) {
      for (let c = 0; c < T; c++) {
        const o = 4 * (r * T + c);
        if (rgba[o + 3]) continue;
        const fx = ax + bx * c + cx * r, fy = ay + by * c + cy * r;
        if (fx < 0 || fy < 0 || fx > ww - 1 || fy > wh - 1) continue;
        const x0 = Math.min(ww - 2, fx | 0), y0 = Math.min(wh - 2, fy | 0), tx = fx - x0, ty = fy - y0;
        const i00 = 3 * (y0 * ww + x0), i10 = i00 + 3, i01 = i00 + 3 * ww, i11 = i01 + 3;
        for (let b = 0; b < 3; b++) {
          rgba[o + b] = (data[i00 + b] * (1 - tx) + data[i10 + b] * tx) * (1 - ty) + (data[i01 + b] * (1 - tx) + data[i11 + b] * tx) * ty;
        }
        rgba[o + 3] = 255;
      }
    }
  }
  const dates = [...new Set(items.map(it => it.properties.datetime.slice(0, 10)))].sort();
  return {rgba, T, meta: {source: 'NAIP (USDA, via Microsoft Planetary Computer)', dates, gsd, items: items.map(it => it.id)}};
}

async function esri({box, size, maxT}, say) {
  const T = Math.min(maxT, 4096, Math.max(512, pow2(size / 0.3)));
  // the export times out past ~2048 px, so larger textures come in pieces
  const n = Math.max(1, T / 2048), P = T / n, [X0, Y0, X1, Y1] = box, w = (X1 - X0) / n, h = (Y1 - Y0) / n;
  const cv = new OffscreenCanvas(T, T), ctx = cv.getContext('2d');
  let done = 0, coarsest = P;
  const progress = () => `Esri World Imagery: ${T} px texture, ${done}/${n * n} pieces${coarsest < P ? `, some at ${(size / n / coarsest).toFixed(2)} m/px` : ''}`;
  say(progress());
  await Promise.all(Array.from({length: n * n}, async (_, i) => {
    const r = Math.floor(i / n), c = i % n, bbox = [X0 + c * w, Y1 - (r + 1) * h, X0 + (c + 1) * w, Y1 - r * h];
    // where Esri lacks its finest levels (Haleakalā's summit) finer exports fail with a 500: ask for fewer pixels
    for (let p = P; ; p /= 2) {
      const res = await fetch(`${ESRI}?bbox=${bbox.join(',')}&bboxSR=3857&imageSR=3857&size=${p},${p}&format=jpg&f=image`);
      if (res.ok && res.headers.get('content-type')?.startsWith('image/')) {
        ctx.drawImage(await createImageBitmap(await res.blob()), c * P, r * P, P, P);
        coarsest = Math.min(coarsest, p);
        break;
      }
      if (p <= 256) throw new Error(`${res.status} from Esri World Imagery`);
    }
    done++;
    say(progress(), true);
  }));
  const rgba = new Uint8Array(ctx.getImageData(0, 0, T, T).data.buffer);
  return {rgba, T, meta: {source: 'Esri World Imagery (Esri, Maxar, Earthstar Geographics)', dates: null}};
}
