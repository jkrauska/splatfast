/* Where the data comes from: USGS 3DEP LiDAR as Entwine Point Tiles (EPT) on s3://usgs-lidar-public,
 * found through Hobu's boundary index; where that has none, USGS elevation models; and places through
 * OpenStreetMap's geocoder. */
import { lonLat } from './geo.js';

const INDEX_URL = 'https://raw.githubusercontent.com/hobuinc/usgs-lidar/master/boundaries/resources.geojson';
const CACHE = 'splatfast-ept-v1';

/** Response for url from Cache Storage, else the network (then cached); refetched after maxAge ms if given.
 *  onBytes(n) reports a download's progress. */
export async function cachedFetch(url, maxAge = Infinity, onBytes) {
  let cache = null;
  try {
    cache = await caches.open(CACHE);
    const hit = await cache.match(url);
    if (hit && Date.now() - +(hit.headers.get('x-fetched') || 0) < maxAge) return hit;
  } catch {}
  const {body, type} = await fetchRetry(url, async res =>
    ({body: onBytes ? await readAll(res, onBytes) : await res.arrayBuffer(), type: res.headers.get('content-type') || ''}));
  const stamped = new Response(body, {headers: {'content-type': type, 'x-fetched': String(Date.now())}});
  if (cache) await cache.put(url, stamped.clone()).catch(() => {});
  return stamped;
}

/** url with the file name's dashes as %2D: ad blockers' EasyList rule -300-250. (a banner size) blocks
 *  EPT node 9-344-300-250 and its like; S3 decodes the name back. Same copy in lidar-worker.js. */
export const adSafe = url => url.replace(/[^/]*$/, f => f.replaceAll('-', '%2D'));

// the names S3 answers to for the EPT bucket; the survey index uses the first
const EPT_HOSTS = ['s3-us-west-2.amazonaws.com/usgs-lidar-public', 's3.us-west-2.amazonaws.com/usgs-lidar-public',
  'usgs-lidar-public.s3.amazonaws.com', 'usgs-lidar-public.s3.us-west-2.amazonaws.com'].map(h => `https://${h}/`);
/** An EPT file's URL under each of the bucket's host names, starting from the i-th: S3 speaks HTTP/1.1, where a
 *  browser opens about 6 connections per host name, so files spread over the names download about twice as fast. */
export function mirrors(url, i) {
  if (!url.startsWith(EPT_HOSTS[0])) return [url];
  const path = url.slice(EPT_HOSTS[0].length);
  return EPT_HOSTS.map((_, j) => EPT_HOSTS[(i + j) % EPT_HOSTS.length] + path);
}

// a tile makes thousands of requests and one now and then drops or gets a 5xx: retry those
const RETRY_MS = [500, 2000, 5000];
async function fetchRetry(url, read) {
  for (let i = 0; ; i++) {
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

async function readAll(res, onBytes) {
  const reader = res.body.getReader(), parts = [];
  let n = 0;
  for (let r; !(r = await reader.read()).done;) {
    parts.push(r.value);
    onBytes(n += r.value.length);
  }
  return new Blob(parts);
}

export const projectYear = name => Math.max(0,
  ...[...name.matchAll(/(?<!\d)(20\d\d|19\d\d)(?!\d)/g)].map(m => +m[1]),
  ...[...name.matchAll(/_[BCD](\d\d)$/g)].map(m => 2000 + +m[1]));

let index = null;
/** USGS EPT projects: name, ept.json url, lon/lat bbox and footprint polygons. Cached for a week. */
export function eptIndex(onBytes) {
  index ??= (async () => {
    const fc = await (await cachedFetch(INDEX_URL, 7 * 86400e3, onBytes)).json();
    return fc.features.map(f => {
      const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
      let b = [Infinity, Infinity, -Infinity, -Infinity];
      for (const p of polys) for (const [x, y] of p[0]) b = [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)];
      return {name: f.properties.name, url: f.properties.url, bbox: b, polys};
    });
  })();
  return index;
}

const inRing = (x, y, ring) => {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};

/** Does a project's footprint touch a lon/lat box? (Checked on a 5 x 5 sample of the box, plus footprint vertices.) */
export function touches(p, b) {
  if (p.bbox[0] > b[2] || p.bbox[2] < b[0] || p.bbox[1] > b[3] || p.bbox[3] < b[1]) return false;
  for (const poly of p.polys) {
    for (let i = 0; i < 5; i++) for (let j = 0; j < 5; j++) {
      if (inRing(b[0] + i / 4 * (b[2] - b[0]), b[1] + j / 4 * (b[3] - b[1]), poly[0])) return true;
    }
    if (poly[0].some(([x, y]) => x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3])) return true;
  }
  return false;
}

const opened = new Map();
export class Ept {
  static open(name, url) {
    if (!opened.has(url)) opened.set(url, (async () => {
      const e = new Ept();
      e.name = name; e.url = url; e.base = url.replace(/ept\.json$/, ''); e.year = projectYear(name);
      const info = await (await cachedFetch(url)).json();
      e.bounds = info.bounds;
      if (info.srs?.horizontal && info.srs.horizontal !== '3857') throw new Error(`${name}: EPSG:${info.srs.horizontal}, not Web Mercator`);
      e.hier = new Map();
      return e;
    })());
    return opened.get(url);
  }

  /** Octree nodes overlapping a Web Mercator box [X0, Y0, X1, Y1]: key, depth, point count and the node's box.
   *  onFile() is called as each hierarchy file arrives. */
  async nodes([X0, Y0, X1, Y1], onFile = () => {}) {
    const b = this.bounds, side = b[3] - b[0], out = [];
    const walk = async key => {
      if (!this.hier.has(key)) this.hier.set(key, cachedFetch(`${this.base}ept-hierarchy/${key}.json`).then(r => r.json()));
      const h = await this.hier.get(key), deeper = [];
      onFile();
      for (const [k, n] of Object.entries(h)) {
        const [d, x, y] = k.split('-').map(Number), sz = side / 2 ** d;
        const nb = [b[0] + x * sz, b[1] + y * sz, b[0] + (x + 1) * sz, b[1] + (y + 1) * sz];
        if (nb[2] <= X0 || nb[0] >= X1 || nb[3] <= Y0 || nb[1] >= Y1) continue;
        if (n === -1) { if (k !== key) deeper.push(walk(k)); }
        else if (n > 0) out.push({key: k, d, n, box: nb});
      }
      await Promise.all(deeper);
    };
    await walk('0-0-0-0');
    return out;
  }

  nodeUrl(key) { return `${this.base}ept-data/${key}.laz`; }
}

/** Projects with returns in a Web Mercator box: [{ept, nodes}]. log: {step, note, warn}(text) for the tile's log. */
export async function lidarFor(box, log) {
  const [w, s] = lonLat(box[0], box[1]), [e, n] = lonLat(box[2], box[3]);
  if (!index) log.step('USGS 3DEP survey index (GitHub, cached for a week)');
  const all = await eptIndex(got => log.note(`USGS 3DEP survey index: ${(got / 1e6).toFixed(1)} MB downloaded`));
  const cands = all.filter(p => touches(p, [w, s, e, n]));
  const what = `${cands.length} USGS ${cands.length === 1 ? 'survey covers' : 'surveys cover'} the tile: reading octree indexes`;
  let files = 0;
  log.step(cands.length ? what : null);
  const found = await Promise.all(cands.map(async p => {
    try {
      const ept = await Ept.open(p.name, p.url);
      return {ept, nodes: await ept.nodes(box, () => log.note(`${what} (${++files} files)`))};
    } catch (err) {
      console.warn(p.name, err);
      log.warn(`skipped ${p.name}: ${err.message || err}`);
      return null;
    }
  }));
  log.step(null);
  return found.filter(f => f && f.nodes.length);
}

const OVERTURE_CATALOG = 'https://stac.overturemaps.org/catalog.json';
const OVERTURE_KNOWN = '2026-12-16.0';  // a release to try when the catalog can't be read
/** Overture Maps releases to try, best first: the catalog's latest, its others from the newest, then the known one. */
export function releasesIn(catalog) {
  const all = (catalog.links || []).filter(l => l.rel === 'child').map(l => l.href.match(/\/(\d{4}-\d\d-\d\d\.\d+)\//)?.[1]);
  return [...new Set([catalog.latest, ...all.sort().reverse(), OVERTURE_KNOWN])].filter(Boolean);
}

let releases = null;
/** releasesIn the live catalog, kept for a day. Overture publishes monthly and deletes all but the last two. */
export function overtureReleases() {
  releases ??= cachedFetch(OVERTURE_CATALOG, 86400e3).then(r => r.json()).then(releasesIn)
    .catch(err => { console.warn('Overture catalog', err); return [OVERTURE_KNOWN]; });
  return releases;
}

const TNM = 'https://tnmaccess.nationalmap.gov/api/v1/products';
/** USGS 1 m elevation model files over a Web Mercator box, newest survey first: [{name, year, url}]. From The
 *  National Map's catalog, whose answer is kept for a week. */
export async function elevationFiles(box) {
  const q = new URLSearchParams({datasets: 'Digital Elevation Model (DEM) 1 meter', max: 100, outputFormat: 'JSON',
    bbox: [...lonLat(box[0], box[1]), ...lonLat(box[2], box[3])].map(v => v.toFixed(6)).join(',')}), url = `${TNM}?${q}`;
  const j = await (await cachedFetch(url, 7 * 86400e3)).json().catch(() => ({}));
  if (!Array.isArray(j.items)) {  // it can say 200 and mean an error
    await caches.open(CACHE).then(c => c.delete(url)).catch(() => {});
    throw new Error(`USGS National Map catalog: ${j.errorMessage || j.message || 'no list of elevation files in its answer'}`);
  }
  return sortElevation(j.items);
}

/** The catalog's items as [{name: the survey's, year, url}], newest survey first, then newest published. */
export const sortElevation = items => items.filter(i => /\.tif$/i.test(i.downloadURL || ''))
  .map(i => { const name = i.downloadURL.match(/\/Projects\/([^/]+)\//)?.[1] ?? i.title; return {name, year: projectYear(name), url: i.downloadURL, date: i.publicationDate || ''}; })
  .sort((a, b) => b.year - a.year || b.date.localeCompare(a.date)).map(({name, year, url}) => ({name, year, url}));

const LIDAR_INDEX = 'https://index.nationalmap.gov/arcgis/rest/services/3DEPElevationIndex/MapServer/8/query';
/** Every USGS 3DEP LiDAR work unit over a Web Mercator box, in the EPT copy or not, newest first, from the 3DEP
 *  elevation index: [{name, ql, years, published, link (its files)}]. */
export async function lidarCatalog(box) {
  const q = new URLSearchParams({geometry: box.join(','), geometryType: 'esriGeometryEnvelope', inSR: 3857, spatialRel: 'esriSpatialRelIntersects',
    outFields: 'workunit,ql,collect_start,collect_end,lpc_pub_date,lpc_link', returnGeometry: false, f: 'json'});
  let j;
  for (let i = 0; ; i++) {  // about half its answers are "Failed to execute query", at once; asking again helps
    const res = await fetch(`${LIDAR_INDEX}?${q}`);
    j = res.ok ? await res.json() : {error: {message: String(res.status)}};
    if (!j.error) break;
    if (i === 5) throw new Error(`USGS 3DEP elevation index: ${j.error.message}`);
    await new Promise(r => setTimeout(r, 300 * (i + 1)));
  }
  const year = t => t && new Date(t).getUTCFullYear();
  return j.features.map(f => f.attributes).sort((a, b) => b.collect_end - a.collect_end).map(a => ({
    name: a.workunit, ql: a.ql, years: [...new Set([year(a.collect_start), year(a.collect_end)])].filter(Boolean).join('–'),
    published: a.lpc_pub_date && new Date(a.lpc_pub_date).toISOString().slice(0, 10), link: a.lpc_link,
  }));
}

const NUM = String.raw`[-+]?\d+(?:\.\d+)?`;

/** {lat, lon} from coordinates as people write them, else null: decimal or degrees, minutes and seconds,
 *  signed or with N/S/E/W (which wins over a sign, so "90.06° W" and "-90.06° W" agree), either order when
 *  lettered, or a map link with them in it (Google's @lat,lon, ?q=, splatfast's ?at=). */
export function parseCoords(q) {
  if (/^https?:\/\//i.test(q.trim())) {
    let s = q;
    try { s = decodeURIComponent(q); } catch {}
    const m = s.match(new RegExp(String.raw`(?:@|[?&#](?:at|q|ll|query|center)=)(${NUM}),\s*(${NUM})`));
    return m && inRange(+m[1], +m[2]);
  }
  const s = q.trim().replace(/[−–]/g, '-').replace(/[′’‘`]/g, "'").replace(/[″“”]|''/g, '"').replace(/º|˚|\bdeg(?:rees?)?\b/gi, '°');
  if (!/^[\d\s.,;+\-°'"NSEW]*$/i.test(s)) return null;
  const parts = [], UNIT = {'': 0, '°': 0, "'": 1, '"': 2};
  let cur = null, pending = null, sep = false;
  for (const [, num, unit, hemi, comma] of s.matchAll(new RegExp(String.raw`(${NUM})\s*([°'"]?)|([NSEW])|([,;])`, 'gi'))) {
    if (comma) { sep = true; continue; }
    if (hemi) {  // a letter after a number is its own, unless a comma came between or it has one: then the next's
      const h = hemi.toUpperCase();
      if (cur && !cur.hemi && !sep) cur.hemi = h;
      else pending = h;
      continue;
    }
    const u = UNIT[unit];
    if (u > 0 && cur && u > cur.unit && !sep) {  // minutes or seconds of the current number
      if (+num >= 60 || num.startsWith('-') || num.startsWith('+')) return null;
      cur.v += +num / 60 ** u;
      cur.unit = u;
      continue;
    }
    if (u > 0) return null;
    cur = {v: Math.abs(+num), neg: num.startsWith('-'), unit: 0, hemi: pending};
    parts.push(cur);
    pending = null;
    sep = false;
  }
  if (parts.length !== 2 || pending) return null;
  const axis = p => p.hemi && ('NS'.includes(p.hemi) ? 'lat' : 'lon');
  const val = p => p.hemi ? ('SW'.includes(p.hemi) ? -p.v : p.v) : p.neg ? -p.v : p.v;
  let [a, b] = parts;
  if (axis(a) === 'lon' || axis(b) === 'lat') [a, b] = [b, a];
  if (axis(a) === 'lon' || axis(b) === 'lat') return null;  // both north/south, or both east/west
  if (!a.hemi && !b.hemi && a.v > 90 && b.v <= 90) [a, b] = [b, a];
  return inRange(val(a), val(b));
}

const inRange = (lat, lon) => Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? {lat, lon} : null;

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} from ${new URL(url).host}`);
  return res.json();
}

/** Label and lat/lon for free text: OpenStreetMap's Nominatim, then Photon, which forgives typos
 *  ("brokyln bridge"). A US place among the top hits wins: that's where the LiDAR is. */
export async function geocode(q) {
  const nom = await getJson(`https://nominatim.openstreetmap.org/search?${new URLSearchParams({q, format: 'jsonv2', limit: 5, addressdetails: 1})}`)
    .catch(err => { console.warn('Nominatim', err); return []; });
  const n = nom.find(h => h.address?.country_code === 'us') || nom[0];
  if (n) return {label: n.name || n.display_name.split(',')[0], lat: +n.lat, lon: +n.lon};
  const {features} = await getJson(`https://photon.komoot.io/api/?${new URLSearchParams({q, limit: 5})}`);
  const p = features.find(f => f.properties.countrycode === 'US') || features[0];
  if (!p) throw new Error(`no place found for “${q}”`);
  const {name, city, state} = p.properties;
  return {label: [name, city || state].filter(Boolean).join(', '), lat: p.geometry.coordinates[1], lon: p.geometry.coordinates[0]};
}
