/* Imagery worker: one RGBA texture per tile, row 0 north, on the scene's (scaled Web Mercator) grid.
 *
 *   {box: [X0, Y0, X1, Y1] (EPSG:3857), size (m on the ground), maxT, mode: 'auto' | 'naip' | 'esri'}
 *
 * NAIP: USDA aerial imagery (lower 48 and Hawaii, 0.3-1 m, every 2-3 years), as Cloud-Optimized
 * GeoTIFFs on Microsoft Planetary Computer, read by range requests. Esri World Imagery is the fallback
 * (and an option): export requests, already in Web Mercator.
 */
import { fromUrl } from 'https://cdn.jsdelivr.net/npm/geotiff@2.1.3/+esm';

const STAC = 'https://planetarycomputer.microsoft.com/api/stac/v1/search';
const TOKEN = 'https://planetarycomputer.microsoft.com/api/sas/v1/token/naip';
const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/export';
const R = 6378137;

const toLonLat = (X, Y) => [X / R * 180 / Math.PI, (2 * Math.atan(Math.exp(Y / R)) - Math.PI / 2) * 180 / Math.PI];

/** UTM easting, northing (northern hemisphere, GRS80), Krüger series. */
function utm(lon, lat, zone) {
  const a = 6378137, f = 1 / 298.257222101, k0 = 0.9996, n = f / (2 - f), e = Math.sqrt(f * (2 - f));
  const A = a / (1 + n) * (1 + n * n / 4 + n ** 4 / 64);
  const al = [n / 2 - 2 * n * n / 3 + 5 * n ** 3 / 16, 13 * n * n / 48 - 3 * n ** 3 / 5, 61 * n ** 3 / 240];
  const phi = lat * Math.PI / 180, lam = (lon - (zone * 6 - 183)) * Math.PI / 180;
  const t = Math.sinh(Math.atanh(Math.sin(phi)) - e * Math.atanh(e * Math.sin(phi)));
  const xi = Math.atan2(t, Math.cos(lam)), eta = Math.atanh(Math.sin(lam) / Math.sqrt(1 + t * t));
  let E = eta, N = xi;
  for (let j = 1; j <= 3; j++) { E += al[j - 1] * Math.cos(2 * j * xi) * Math.sinh(2 * j * eta); N += al[j - 1] * Math.sin(2 * j * xi) * Math.cosh(2 * j * eta); }
  return [500000 + k0 * A * E, k0 * A * N];
}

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
    const url = m.version && `https://cache.splatfast/imagery/${m.version}/${m.mode}/${m.maxT}/${m.box.map(v => v.toFixed(1)).join(',')}`;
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

/** The newest NAIP year covering (nearly) the whole tile, else the year covering most of it. */
function pickYear(items, ll) {
  const years = new Map();
  for (const it of items) {
    const y = +it.properties.datetime.slice(0, 4);
    years.set(y, [...(years.get(y) || []), it]);
  }
  const cover = its => {  // share of a 16 x 16 sample of the tile inside some item's bbox
    let hit = 0;
    for (let i = 0; i < 16; i++) for (let j = 0; j < 16; j++) {
      const lon = ll[0] + (i + 0.5) / 16 * (ll[2] - ll[0]), lat = ll[1] + (j + 0.5) / 16 * (ll[3] - ll[1]);
      if (its.some(it => lon >= it.bbox[0] && lon <= it.bbox[2] && lat >= it.bbox[1] && lat <= it.bbox[3])) hit++;
    }
    return hit / 256;
  };
  const ranked = [...years].map(([y, its]) => ({y, its, c: cover(its)}));
  const full = ranked.filter(r => r.c >= 0.98).sort((a, b) => b.y - a.y);
  return (full[0] || ranked.sort((a, b) => b.c - a.c || b.y - a.y)[0]).its;
}

async function naip({box, size, maxT}, say) {
  const [X0, Y0, X1, Y1] = box, sw = toLonLat(X0, Y0), ne = toLonLat(X1, Y1), ll = [sw[0], sw[1], ne[0], ne[1]];
  say('NAIP: searching the Planetary Computer catalog');
  const found = (await json(STAC, {collections: ['naip'], bbox: ll, limit: 100})).features;
  if (!found.length) return null;
  const items = pickYear(found, ll);
  const gsd = Math.min(...items.map(it => it.properties.gsd || 1));
  const T = Math.min(maxT, Math.max(512, pow2(size / gsd))), px = size / T;
  const {token} = await json(TOKEN);
  const rgba = new Uint8Array(T * T * 4);
  // texel (c, r) center -> lon, lat (for the affine fit below)
  const texLL = (c, r) => toLonLat(X0 + (c + 0.5) / T * (X1 - X0), Y1 - (r + 0.5) / T * (Y1 - Y0));
  for (const [i, it] of items.entries()) {
    say(`NAIP ${it.properties.datetime.slice(0, 10)}: image ${i + 1} of ${items.length} → ${T} px texture (${px.toFixed(2)} m/px)`, i > 0);
    const code = String(it.properties['proj:epsg'] ?? it.properties['proj:code'] ?? '');
    const m = code.match(/(?:269|326)(\d\d)$/);
    const zone = m ? +m[1] : Math.floor((it.bbox[0] + it.bbox[2]) / 2 / 6 + 30) + 1;
    const tiff = await fromUrl(`${it.assets.image.href}?${token}`);
    const full = await tiff.getImage(0), [oxE, oyN] = full.getOrigin(), [rx, ry] = full.getResolution();
    // the coarsest overview still at least as sharp as a texel
    let img = full, s = 1;
    for (let i = 1, nImg = await tiff.getImageCount(); i < nImg; i++) {
      const ov = await tiff.getImage(i), si = full.getWidth() / ov.getWidth();
      if (rx * si <= px) { img = ov; s = si; }
    }
    // texel -> image pixel is affine to well under a pixel across a tile: fit it on three texels
    const toPix = (c, r) => { const [E, N] = utm(...texLL(c, r), zone); return [(E - oxE) / (rx * s), (N - oyN) / (ry * s)]; };
    const p00 = toPix(0, 0), p10 = toPix(T - 1, 0), p01 = toPix(0, T - 1);
    const ac = [(p10[0] - p00[0]) / (T - 1), (p01[0] - p00[0]) / (T - 1)], ar = [(p10[1] - p00[1]) / (T - 1), (p01[1] - p00[1]) / (T - 1)];
    const p11 = [p00[0] + ac[0] * (T - 1) + ac[1] * (T - 1), p00[1] + ar[0] * (T - 1) + ar[1] * (T - 1)];
    const xs = [p00[0], p10[0], p01[0], p11[0]], ys = [p00[1], p10[1], p01[1], p11[1]];
    const W = img.getWidth(), H = img.getHeight();
    const wx0 = Math.max(0, Math.floor(Math.min(...xs)) - 1), wy0 = Math.max(0, Math.floor(Math.min(...ys)) - 1);
    const wx1 = Math.min(W, Math.ceil(Math.max(...xs)) + 2), wy1 = Math.min(H, Math.ceil(Math.max(...ys)) + 2);
    if (wx1 - wx0 < 2 || wy1 - wy0 < 2) continue;
    const ww = wx1 - wx0, wh = wy1 - wy0;
    const data = await img.readRasters({window: [wx0, wy0, wx1, wy1], samples: [0, 1, 2], interleave: true});
    for (let r = 0; r < T; r++) {
      for (let c = 0; c < T; c++) {
        const o = 4 * (r * T + c);
        if (rgba[o + 3]) continue;
        const fx = p00[0] + ac[0] * c + ac[1] * r - wx0 - 0.5, fy = p00[1] + ar[0] * c + ar[1] * r - wy0 - 0.5;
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
