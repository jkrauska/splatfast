/* Projections, and reading georeferenced images onto the scene's grid. Shared by the page and its module workers. */

const R = 6378137;

export const mercator = (lon, lat) => [R * lon * Math.PI / 180, R * Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360))];
export const lonLat = (X, Y) => [X / R * 180 / Math.PI, (2 * Math.atan(Math.exp(Y / R)) - Math.PI / 2) * 180 / Math.PI];

/** UTM easting, northing (northern hemisphere, GRS80), Krüger series. */
export function utm(lon, lat, zone) {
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

/** Where an n x n grid over a Web Mercator box (row 0 north) falls on a UTM image: {origin: its northwest corner,
 *  res: [x, y] pixel size (y negative), zone, w, h}. Null if it misses the image, else {win: [x0, y0, x1, y1], the
 *  pixels to read, at: [ax, bx, cx, ay, by, cy]}: grid cell (c, r)'s center is at ax + bx c + cx r, ay + by c + cy r,
 *  in pixels from the center of the window's first one. (Affine to well under a pixel across a tile: fitted on
 *  three cells.) */
export function gridOnImage([X0, Y0, X1, Y1], n, {origin: [oE, oN], res: [rx, ry], zone, w, h}) {
  const pix = (c, r) => {
    const [E, N] = utm(...lonLat(X0 + (c + 0.5) / n * (X1 - X0), Y1 - (r + 0.5) / n * (Y1 - Y0)), zone);
    return [(E - oE) / rx, (N - oN) / ry];
  };
  const m = n - 1, p00 = pix(0, 0), p10 = pix(m, 0), p01 = pix(0, m), at = [], win = [];
  [w, h].forEach((size, a) => {
    const vs = [p00[a], p10[a], p01[a], p10[a] + p01[a] - p00[a]];
    const lo = win[a] = Math.max(0, Math.floor(Math.min(...vs)) - 1);
    win[a + 2] = Math.min(size, Math.ceil(Math.max(...vs)) + 2);
    at.push(p00[a] - lo - 0.5, (p10[a] - p00[a]) / m, (p01[a] - p00[a]) / m);
  });
  return win[2] - win[0] < 2 || win[3] - win[1] < 2 ? null : {win, at};
}

/** The UTM zone of a NAD83 or WGS 84 EPSG code ("EPSG:26911", 32611), or undefined. */
export const utmZone = code => { const m = String(code ?? '').match(/(?:269|326)(\d\d)$/); return m ? +m[1] : undefined; };

/** Of the NAIP images (STAC items) over a lon/lat box, one year's: among the years covering (nearly) all of it, the
 *  closest to the LiDAR's, so the photo shows what the LiDAR measured (the newer of two as close; the newest if
 *  year is 0, unknown or not asked for). If none does, the year covering most of it. */
export function pickYear(items, ll, year) {
  const years = new Map();
  for (const it of items) {
    const y = +it.properties.datetime.slice(0, 4);
    years.set(y, [...(years.get(y) || []), it]);
  }
  const cover = its => {  // share of a 16 x 16 sample of the box inside some item's bbox
    let hit = 0;
    for (let i = 0; i < 16; i++) for (let j = 0; j < 16; j++) {
      const lon = ll[0] + (i + 0.5) / 16 * (ll[2] - ll[0]), lat = ll[1] + (j + 0.5) / 16 * (ll[3] - ll[1]);
      if (its.some(it => lon >= it.bbox[0] && lon <= it.bbox[2] && lat >= it.bbox[1] && lat <= it.bbox[3])) hit++;
    }
    return hit / 256;
  };
  const off = y => (year ? Math.abs(y - year) : 0), better = (a, b) => off(a.y) - off(b.y) || b.y - a.y;
  const ranked = [...years].map(([y, its]) => ({y, its, c: cover(its)}));
  const full = ranked.filter(r => r.c >= 0.98).sort(better);
  return (full[0] || ranked.sort((a, b) => b.c - a.c || better(a, b))[0]).its;
}
