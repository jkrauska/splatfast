/* Elevation worker: the ground's height on a tile's 1 m grid, from USGS 1 m elevation models: Cloud-Optimized
 * GeoTIFFs in UTM, 10 km squares, read by range requests.
 *
 *   {box: [X0, Y0, X1, Y1] (EPSG:3857), n (cells across), files: [{name, url}], best first}
 *     -> {grid: Float32Array(n * n), row 0 north, NaN where no file has data, known: the share that isn't}
 */
import { fromUrl } from './vendor/geotiff.js';
import { gridOnImage, utmZone } from './geo.js';

onmessage = async ({data: m}) => {
  const say = text => postMessage({id: m.id, progress: text, same: true});
  try {
    const r = await heights(m, say);
    postMessage({id: m.id, ok: true, result: r}, [r.grid.buffer]);
  } catch (err) {
    postMessage({id: m.id, ok: false, error: String(err && err.stack || err)});
  }
};

async function heights({box, n, files}, say) {
  const grid = new Float32Array(n * n).fill(NaN);
  let left = n * n;
  for (const [i, f] of files.entries()) {
    if (!left) break;  // the better files had it all
    say(`USGS 1 m elevation model: file ${i + 1} of up to ${files.length} (${f.name})`);
    const img = await (await fromUrl(f.url)).getImage(0), code = img.geoKeys.ProjectedCSTypeGeoKey, zone = utmZone(code);
    if (!zone) throw new Error(`${f.name}: EPSG:${code}, not UTM`);
    const on = gridOnImage(box, n, {origin: img.getOrigin(), res: img.getResolution(), zone, w: img.getWidth(), h: img.getHeight()});
    if (!on) continue;
    const {win, at: [ax, bx, cx, ay, by, cy]} = on, w = win[2] - win[0], h = win[3] - win[1];
    const data = await img.readRasters({window: win, samples: [0], interleave: true}), none = img.getGDALNoData();
    const bad = v => !(v > -1000) || v === none;  // nothing on land is lower than Death Valley's -86 m
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
      const k = r * n + c;
      if (grid[k] === grid[k]) continue;
      const fx = ax + bx * c + cx * r, fy = ay + by * c + cy * r;
      if (fx < 0 || fy < 0 || fx > w - 1 || fy > h - 1) continue;
      const x0 = Math.min(w - 2, fx | 0), y0 = Math.min(h - 2, fy | 0), tx = fx - x0, ty = fy - y0, o = y0 * w + x0;
      const a = data[o], b = data[o + 1], d = data[o + w], e = data[o + w + 1];
      if (bad(a) || bad(b) || bad(d) || bad(e)) continue;
      grid[k] = (a * (1 - tx) + b * tx) * (1 - ty) + (d * (1 - tx) + e * tx) * ty;
      left--;
    }
  }
  return {grid, known: 1 - left / (n * n)};
}
