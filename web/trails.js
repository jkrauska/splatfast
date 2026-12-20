/* Trails and rivers from OpenStreetMap, by way of Overture Maps' PMTiles (transportation at zoom 14, base water
 * at zoom 13): lines draped on each loaded tile's ground and drawn over the splats, and their names as labels.
 */
import * as THREE from 'three';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import { PMTiles } from 'pmtiles';
import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import { OVERTURE } from './buildings.js';

const MERC = 20037508.342789244;
const pm = theme => new PMTiles(`https://overturemaps-extras-us-west-2.s3.us-west-2.amazonaws.com/tiles/${OVERTURE}/${theme}.pmtiles`);
const SOURCES = [  // archive, zoom, layer, which line features, and as what
  {archive: pm('transportation'), z: 14, layer: 'segment', kind: p => p.subtype !== 'road' ? null
    : ['path', 'track', 'bridleway'].includes(p.class) || (p['@name'] && ['footway', 'steps', 'cycleway'].includes(p.class)) ? 'trail' : null},
  {archive: pm('base'), z: 13, layer: 'water', kind: p => ['river', 'stream', 'canal'].includes(p.subtype) ? 'water' : null},
];
const STYLE = {trail: {color: 0xffb347, width: 2.5}, water: {color: 0x4fc3ff, width: 3}};
const STEP = 2, LIFT = 0.6;  // m: drape sample spacing; height over the ground
const LABEL_GAP = 300, LABEL_MIN = 40;  // m: same-name labels at least this far apart; shortest run labeled

/** Polyline a (flat x, y pairs) clipped to [x0, x1] x [y0, y1]: its runs inside, each a flat array. */
function clipLine(a, x0, y0, x1, y1) {
  const runs = [];
  let run = null;
  for (let i = 2; i < a.length; i += 2) {
    let ax = a[i - 2], ay = a[i - 1], bx = a[i], by = a[i + 1], t0 = 0, t1 = 1, out = false;
    const dx = bx - ax, dy = by - ay;
    for (const [p, q] of [[-dx, ax - x0], [dx, x1 - ax], [-dy, ay - y0], [dy, y1 - ay]]) {
      if (p === 0) { if (q < 0) out = true; continue; }
      const r = q / p;
      if (p < 0) { if (r > t1) out = true; else if (r > t0) t0 = r; } else { if (r < t0) out = true; else if (r < t1) t1 = r; }
    }
    if (out) { run = null; continue; }
    [ax, ay, bx, by] = [ax + t0 * dx, ay + t0 * dy, ax + t1 * dx, ay + t1 * dy];
    if (!run || t0 > 0) runs.push(run = [ax, ay]);
    run.push(bx, by);
    if (t1 < 1) run = null;
  }
  return runs;
}

const tiles = new Map();  // `${source}/${x}/${y}` -> promise of [{kind, name, id, pts (Web Mercator x, y pairs)}]
/** One vector tile's lines, clipped to the tile itself: its buffer repeats the neighbors'. */
function tileLines(si, x, y) {
  const {archive, z, layer, kind} = SOURCES[si], key = `${si}/${x}/${y}`, side = 2 * MERC / 2 ** z;
  if (!tiles.has(key)) tiles.set(key, archive.getZxy(z, x, y).then(r => {
    const L = r && new VectorTile(new PbfReader(new Uint8Array(r.data))).layers[layer], out = [];
    for (let f = 0; f < (L?.length || 0); f++) {
      const ft = L.feature(f), k = ft.type === 2 && kind(ft.properties);
      if (!k) continue;
      const E = L.extent;
      for (const line of ft.loadGeometry())
        for (const run of clipLine(line.flatMap(p => [p.x, p.y]), 0, 0, E, E))
          out.push({kind: k, name: ft.properties['@name'] || '', id: ft.properties.id,
            pts: run.map((v, i) => i % 2 ? MERC - (y + v / E) * side : -MERC + (x + v / E) * side)});
    }
    return out;
  }));
  return tiles.get(key);
}

/** Trails and rivers over a Web Mercator box [X0, Y0, X1, Y1], clipped to it, in the scene frame (x, z pairs). */
export async function trailLines([X0, Y0, X1, Y1], frame) {
  const want = [];
  SOURCES.forEach(({z}, si) => {
    const side = 2 * MERC / 2 ** z, tx = X => Math.floor((X + MERC) / side), ty = Y => Math.floor((MERC - Y) / side);
    for (let x = tx(X0); x <= tx(X1); x++) for (let y = ty(Y1); y <= ty(Y0); y++) want.push(tileLines(si, x, y));
  });
  const out = [];
  for (const lines of await Promise.all(want)) for (const l of lines)
    for (const run of clipLine(l.pts, X0, Y0, X1, Y1))
      out.push({...l, pts: run.map((v, i) => i % 2 ? (frame.Y0 - v) * frame.k : (v - frame.X0) * frame.k)});
  return out;
}

/** A line's runs on the ground: resampled every STEP m, cut where the ground isn't known. [[x, y, z, ...]] */
function drape(pts, heightAt) {
  const runs = [];
  let run = null;
  const put = (x, z) => {
    const h = heightAt(x, z);
    if (h === undefined) { run = null; return; }
    if (!run) runs.push(run = []);
    run.push(x, h + LIFT, z);
  };
  for (let i = 2; i < pts.length; i += 2) {
    const ax = pts[i - 2], az = pts[i - 1], L = Math.hypot(pts[i] - ax, pts[i + 1] - az), m = Math.max(1, Math.ceil(L / STEP));
    for (let s = i === 2 ? 0 : 1; s <= m; s++) put(ax + (pts[i] - ax) * s / m, az + (pts[i + 1] - az) * s / m);
  }
  return runs.filter(r => r.length >= 6);
}

/** The point halfway along a draped run (x, y, z), and the run's length. */
function middle(run) {
  let L = 0;
  for (let i = 3; i < run.length; i += 3) L += Math.hypot(run[i] - run[i - 3], run[i + 2] - run[i - 1]);
  for (let i = 3, d = 0; i < run.length; i += 3) {
    const s = Math.hypot(run[i] - run[i - 3], run[i + 2] - run[i - 1]);
    if (d + s >= L / 2) { const t = (L / 2 - d) / s; return {L, p: [0, 1, 2].map(c => run[i - 3 + c] + t * (run[i + c] - run[i - 3 + c]))}; }
    d += s;
  }
  return {L, p: run.slice(0, 3)};
}

/** The overlay: one group per loaded tile, built once its ground is in. */
export class Trails {
  constructor(app, heightAt) {
    Object.assign(this, {app, heightAt, group: new THREE.Group(), byTile: new Map()});
    this.group.renderOrder = 10;  // after the splats, so trees don't hide a trail
    this.mats = Object.fromEntries(Object.entries(STYLE).map(([k, s]) => [k, new LineMaterial({color: s.color, linewidth: s.width, transparent: true, opacity: 0.9})]));
    app.scene.add(this.group);
  }

  setSize(w, h) { for (const m of Object.values(this.mats)) m.resolution.set(w, h); }

  get visible() { return this.group.visible; }
  set visible(on) { this.group.visible = on; if (on) this.sync(); }

  /** Build for tiles whose ground is in, drop tiles that are gone. */
  sync() {
    for (const [key, e] of this.byTile) if (this.app.tiles.get(key) !== e.tile) { this.#drop(e); this.byTile.delete(key); }
    if (!this.group.visible) return;
    for (const t of this.app.tiles.values()) {
      if (t.status.stage !== 'done' || this.byTile.has(t.key)) continue;
      const e = {tile: t, group: new THREE.Group()};
      this.byTile.set(t.key, e);
      trailLines(t.mercBox(t.x0, t.z0, t.x0 + t.S, t.z0 + t.S), this.app.frame)
        .then(lines => { if (this.byTile.get(t.key) === e) this.#build(e, lines); })
        .catch(err => console.warn('trails', err));
    }
  }

  #build(e, lines) {
    const labels = [], segs = {trail: [], water: []};  // per kind, one draw: every run's segments, end to end
    for (const l of lines) for (const run of drape(l.pts, this.heightAt)) {
      for (let i = 3; i < run.length; i += 3) segs[l.kind].push(...run.slice(i - 3, i + 3));
      if (l.name) labels.push({...middle(run), l});
    }
    for (const [kind, s] of Object.entries(segs)) if (s.length) {
      const geo = new LineSegmentsGeometry();
      geo.setPositions(s);
      const line = new LineSegments2(geo, this.mats[kind]);
      line.renderOrder = 10;
      e.group.add(line);
    }
    labels.sort((a, b) => b.L - a.L);
    const placed = [];
    for (const {L, p, l} of labels) {
      if (L < LABEL_MIN || placed.some(q => q.name === l.name && Math.hypot(q.p[0] - p[0], q.p[2] - p[2]) < LABEL_GAP)) continue;
      placed.push({name: l.name, p});
      const el = Object.assign(document.createElement('div'), {className: `trail-label ${l.kind}`, textContent: l.name});
      const o = new CSS2DObject(el);
      o.position.set(p[0], p[1] + 2, p[2]);
      e.group.add(o);
    }
    this.group.add(e.group);
  }

  #drop(e) {
    this.group.remove(e.group);
    e.group.traverse(o => { o.geometry?.dispose(); o.element?.remove(); });
  }
}
