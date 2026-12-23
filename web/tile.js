/* One square tile of the scene: plan which LiDAR to read, stream it through the workers chunk by
 * chunk, and turn each finished chunk into a Spark SplatMesh plus a terrain mesh painted with imagery.
 *
 * A tile is n x n chunks of C = 250 m, or one chunk if it's smaller. Each chunk takes its returns from the densest survey over it
 * (the newest, when within 20%), plus sparser or gap-filling ones from up to 10 years earlier, which
 * fit.js uses only where the main survey has nothing or missed something tall.
 *
 * Where no EPT survey covers the tile, it's bare ground from the USGS 1 m elevation model instead.
 */
import * as THREE from 'three';
import { PackedSplats, SplatMesh } from '@sparkjsdev/spark';
import { Pool } from './pool.js';
import { elevationFiles, lidarFor, lidarCatalog, mirrors } from './sources.js';
import { overture } from './overture.js';

export const DETAIL = {low: 8, medium: 25, high: 70, max: Infinity};  // returns per m² to aim for
export const CHUNK = 250;
const M = 8;  // m of neighbors' returns each chunk sees, so ground and roof edges match across chunks
const R = 1;  // m, ground grid
const OLDER = 10;  // years: how much older a supporting survey may be
const DEM_MIN = 0.5;  // share of a chunk the elevation model must know for it to be drawn

/** An error's message and stack (a worker's error carries its stack in the message), for error reports. */
export function errText(err) {
  if (!(err instanceof Error)) return String(err);
  const stack = err.stack || '';
  return stack.includes(err.message) ? stack : `${err.name}: ${err.message}\n${stack}`;
}

const overlap = (a, b) => Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
const area = b => (b[2] - b[0]) * (b[3] - b[1]);

const terrainIndex = new Map();
function indexFor(nv) {
  if (!terrainIndex.has(nv)) {
    const idx = new Uint32Array((nv - 1) * (nv - 1) * 6);
    let o = 0;
    for (let j = 0; j < nv - 1; j++) for (let i = 0; i < nv - 1; i++) {
      const a = j * nv + i, b = a + 1, c = a + nv, d = c + 1;
      idx[o++] = a; idx[o++] = c; idx[o++] = b; idx[o++] = b; idx[o++] = c; idx[o++] = d;
    }
    terrainIndex.set(nv, new THREE.BufferAttribute(idx, 1));
  }
  return terrainIndex.get(nv);
}

const TERRAIN_VS = `
uniform vec2 tileMin, chunkMin; uniform float tileSize, chunkSize;
varying vec2 vUv, vAux;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vUv = (wp.xz - tileMin) / tileSize;
  vAux = (wp.xz - chunkMin) / chunkSize;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;
// colors stay in the imagery's sRGB, like the splats' (no color management on either)
const TERRAIN_FS = `
uniform sampler2D map, aux; uniform float hasMap;
varying vec2 vUv, vAux;
void main() {
  vec4 a = texture2D(aux, vAux);
  vec3 base = hasMap > 0.5 ? texture2D(map, vUv).rgb : vec3(0.62, 0.60, 0.55) * (0.35 + 0.75 * a.g);
  vec3 soil = vec3(0.26, 0.23, 0.19) * (0.6 + 0.5 * a.g);  // ground under canopy, which the imagery can't see
  gl_FragColor = vec4(mix(base, soil, a.r * 0.8), 1.0);
}`;

export class Tile {
  constructor(app, i, j) {
    const S = app.S, C = Math.min(CHUNK, S);
    Object.assign(this, {app, i, j, S, n: S / C, C});
    this.x0 = i * S - S / 2;  // northwest corner
    this.z0 = -j * S - S / 2;
    this.group = new THREE.Group();
    app.scene.add(this.group);
    this.chunks = new Array(this.n * this.n).fill(null);
    this.status = {stage: 'finding LiDAR', nodes: 0, nodesDone: 0, bytes: 0, fetched: 0, chunksDone: 0, cached: 0, points: 0, splats: 0, waiting: 0};
    // what the tile is doing, for the panel: {track: 'lidar' | 'imagery' | 'buildings' | 'trails', text, t0, t1 once finished, bad,
    // detail: a failure's full text, stacks and all}
    this.steps = [];
    this.t0 = performance.now();
    this.disposed = false;
  }

  get key() { return `${this.i},${this.j}`; }
  get center() { return [this.x0 + this.S / 2, this.z0 + this.S / 2]; }

  /** A scene-frame box [x0, z0, x1, z1] as Web Mercator [X0, Y0, X1, Y1]. */
  mercBox(x0, z0, x1, z1) {
    const {X0, Y0, k} = this.app.frame;
    return [X0 + x0 / k, Y0 - z1 / k, X0 + x1 / k, Y0 - z0 / k];
  }

  update(patch) {
    Object.assign(this.status, patch);
    this.app.tileChanged(this);
  }

  #open(track) { return this.steps.findLast(s => s.track === track && !s.t1); }

  /** Finish the track's current step and start one with this text (none if null). */
  step(track, text) {
    const now = performance.now(), open = this.#open(track);
    if (open) open.t1 = now;
    if (text) this.steps.push({track, text, t0: now});
    this.app.tileChanged(this);
  }

  /** New text for the track's current step, and links ([{text, href}]) under it if given. */
  note(track, text, links) {
    const open = this.#open(track);
    if (open) Object.assign(open, {text}, links && {links});
    this.app.tileChanged(this);
  }

  /** A failed step (err: an Error or text): the current one if there is one, else a new line. The panel shows
   *  the message's first line, error reports all of it. */
  fail(track, err, current = true) {
    const now = performance.now(), open = current && this.#open(track), detail = errText(err);
    const msg = (err instanceof Error ? err.message : String(err)).split('\n')[0];
    if (open) Object.assign(open, {t1: now, bad: true, text: `${open.text}: ${msg}`, detail});
    else this.steps.push({track, text: msg, t0: now, t1: now, bad: true, detail});
    this.app.tileChanged(this);
  }

  #reading() {
    const s = this.status, mb = b => `${(b / 1e6).toFixed(0)} MB`;
    this.note('lidar', `LiDAR: ${s.nodesDone}/${s.nodes} octree nodes, ${mb(s.bytes)} (${mb(s.fetched)} downloaded) · `
      + `${s.chunksDone}/${s.chunksTotal} chunks built${s.waiting ? `, ${s.waiting} waiting for imagery` : ''}`);
  }

  async build() {
    try {
      await this.#build();
    } catch (err) {
      console.error(err);
      if (this.disposed) return;
      this.fail('lidar', err);
      this.update({stage: 'failed', error: String(err.message || err)});
      if (err.noEpt) this.#otherLidar();
    }
  }

  /** Where there's no EPT LiDAR: what USGS has here anyway, which a browser can't read. */
  async #otherLidar() {
    this.step('lidar', 'USGS 3DEP elevation index: is there other LiDAR here?');
    let found;
    try {
      found = await lidarCatalog(this.mercBox(this.x0, this.z0, this.x0 + this.S, this.z0 + this.S));
    } catch (err) {
      if (this.disposed) return;
      if (!this.status.bare) { this.fail('lidar', err); return; }
      console.warn('lidar catalog', err);  // the tile is fine without the answer
      this.note('lidar', 'USGS 3DEP elevation index: no answer about other LiDAR here');
      this.step('lidar', null);
      return;
    }
    if (this.disposed) return;
    if (!found.length) this.note('lidar', 'USGS 3DEP has no LiDAR here at all');
    else this.note('lidar', `USGS has ${found.length === 1 ? 'a LiDAR survey' : `${found.length} LiDAR surveys`} here, but not in the `
      + 'cloud-optimized (EPT) copy splatfast reads: only as plain LAZ files on a server browsers may not read from',
    found.map(f => ({text: `${f.name} · ${f.ql} · flown ${f.years}${f.published ? ` · published ${f.published}` : ''}`, href: f.link})));
    this.step('lidar', null);
  }

  async #build() {
    const {S, n, C, app} = this, k = app.frame.k;
    const box = this.mercBox(this.x0, this.z0, this.x0 + S, this.z0 + S);
    const grown = this.mercBox(this.x0 - M, this.z0 - M, this.x0 + S + M, this.z0 + S + M);

    const projects = await lidarFor(grown, {
      step: t => this.step('lidar', t), note: t => this.note('lidar', t), warn: t => this.fail('lidar', t, false),
    });
    if (this.disposed) return;
    if (!projects.length) { await this.#bareGround(box, grown); return; }

    // how deep to read each survey's octree: the deepest level that stays near the detail target
    const target = DETAIL[app.detail] ?? DETAIL.high, tileArea = area(box) * k * k;
    for (const p of projects) {
      const byDepth = new Map();
      for (const nd of p.nodes) byDepth.set(nd.d, (byDepth.get(nd.d) || 0) + nd.n * overlap(nd.box, box) / area(nd.box));
      const depths = [...byDepth.keys()].sort((a, b) => a - b);
      let cum = 0;
      p.dmax = depths[0];
      for (const d of depths) {
        cum += byDepth.get(d);
        if (cum / tileArea <= target * 1.5 || d === depths[0]) p.dmax = d;
        else break;
      }
      p.nodes = p.nodes.filter(nd => nd.d <= p.dmax);
    }

    // per chunk: the main survey, and the ones that may add to it
    const chunkBox = ci => {
      const cx0 = this.x0 + (ci % n) * C, cz0 = this.z0 + Math.floor(ci / n) * C;
      return this.mercBox(cx0, cz0, cx0 + C, cz0 + C);
    };
    const plan = [];
    let mainPoints = 0;
    for (let ci = 0; ci < n * n; ci++) {
      const cb = chunkBox(ci), cbA = area(cb);
      const est = projects.map(p => {
        let pts = 0, cover = 0;
        for (const nd of p.nodes) {
          const o = overlap(nd.box, cb);
          if (!o) continue;
          pts += nd.n * o / area(nd.box);
          if (nd.d === p.dmax) cover += o;
        }
        return {p, pts, cover: cover / cbA};
      }).filter(e => e.pts > 0);
      if (!est.length) { plan.push(null); continue; }
      const top = Math.max(...est.map(e => e.pts));
      est.sort((a, b) => (b.pts >= 0.8 * top) - (a.pts >= 0.8 * top) || b.p.ept.year - a.p.ept.year || b.pts - a.pts);
      const main = est[0];
      const extra = est.slice(1).filter(e => e.p.ept.year >= main.p.ept.year - OLDER && (app.rules.merge || main.cover < 0.95 || e.pts <= 0.5 * main.pts));
      plan.push({main: main.p, extra: extra.map(e => e.p)});
      mainPoints += main.pts;
    }
    const density = mainPoints / tileArea;
    const V = Math.min(2, Math.max(0.25, Math.round(Math.sqrt(10 / Math.max(density, 0.1)) * 20) / 20));
    const used = new Map();
    for (const pl of plan) if (pl) for (const [p, role] of [[pl.main, 'main'], ...pl.extra.map(e => [e, 'extra'])]) {
      const u = used.get(p) || {name: p.ept.name, year: p.ept.year, main: 0, extra: 0};
      u[role]++;
      used.set(p, u);
    }
    const planned = [...plan.keys()].filter(ci => plan[ci]), surveys = [...used.values()];
    Object.assign(this.status, {stage: 'reading LiDAR', density, V, surveys, chunksTotal: planned.length});
    this.#paint(box, surveys.reduce((a, b) => (b.main > a.main ? b : a)).year);

    // a chunk fitted before by the same code, for the same place, settings, surveys and outlines, comes from Cache Storage
    const outlined = app.rules.outlines && app.version ? [await overture('buildings').then(o => o.release, () => 'no outlines')] : [];
    if (this.disposed) return;
    const keys = plan.map((pl, ci) => app.version && pl && [app.version, app.frame.X0.toFixed(1), app.frame.Y0.toFixed(1), S, this.i, this.j, ci,
      app.detail, app.imageryMode, app.maxT, V, JSON.stringify(app.rules), ...outlined, pl.main.ept.name, ...pl.extra.map(p => p.ept.name)].join('/'));
    if (app.version) {
      this.step('lidar', `chunk cache: checking ${planned.length} chunks`);
      const hits = await Promise.all(planned.map(ci => app.pool.run({op: 'load', key: keys[ci]})));
      if (this.disposed) return;
      const mid = (n - 1) / 2, off = t => Math.hypot(planned[t] % n - mid, Math.floor(planned[t] / n) - mid);
      for (const t of [...planned.keys()].sort((a, b) => off(a) - off(b))) {  // center out, like fresh chunks
        const ci = planned[t];
        if (!hits[t]) continue;
        plan[ci] = null;
        this.#add(ci, hits[t]);
        this.status.cached++;
      }
      this.note('lidar', `chunk cache: ${this.status.cached} of ${planned.length} chunks`);
    }
    if (app.rules.outlines && plan.some(Boolean)) this.outlines = this.#outlines();

    // decode tasks: each octree node once, its returns tagged per chunk that wants them
    const grid = {x0: this.x0, z0: this.z0, C, n, M};
    const tasks = [], pending = new Uint32Array(n * n);
    for (const p of projects) {
      for (const nd of p.nodes) {
        const want = new Int8Array(n * n).fill(-1);
        let any = false;
        for (let ci = 0; ci < n * n; ci++) {
          const pl = plan[ci];
          if (!pl) continue;
          const tag = pl.main === p ? 0 : pl.extra.includes(p) ? 1 : -1;
          if (tag < 0) continue;
          const cx0 = this.x0 + (ci % n) * C, cz0 = this.z0 + Math.floor(ci / n) * C;
          if (!overlap(nd.box, this.mercBox(cx0 - M, cz0 - M, cx0 + C + M, cz0 + C + M))) continue;
          want[ci] = tag; pending[ci]++; any = true;
        }
        if (any) tasks.push({p, nd, want});
      }
    }
    // chunks finish center-out: a node goes with the most central chunk that wants it
    const h = (n - 1) / 2, rank = new Int32Array(n * n);
    [...rank.keys()].sort((a, b) => Math.hypot(a % n - h, Math.floor(a / n) - h) - Math.hypot(b % n - h, Math.floor(b / n) - h))
      .forEach((ci, r) => { rank[ci] = r; });
    for (const t of tasks) t.first = Math.min(...[...t.want.keys()].filter(ci => t.want[ci] >= 0).map(ci => rank[ci]));
    tasks.sort((a, b) => a.first - b.first || a.nd.d - b.nd.d);

    this.status.nodes = tasks.length;
    if (tasks.length) {
      this.step('lidar', 'LiDAR');
      this.#reading();
    }

    const parts = Array.from({length: n * n}, () => []);
    const fits = [];
    let next = 0;
    const worker = async () => {
      while (next < tasks.length && !this.disposed) {
        const i = next++, t = tasks[i], url = t.p.ept.nodeUrl(t.nd.key);
        const r = await app.pool.run({op: 'decode', url, from: mirrors(url, i), frame: app.frame, grid, want: t.want});
        if (this.disposed) return;
        for (const part of r.parts) parts[part.ci].push(part);
        const s = this.status;
        s.nodesDone++; s.bytes += r.bytes; s.fetched += r.hit ? 0 : r.bytes; s.points += r.kept;
        this.#reading();
        for (let ci = 0; ci < n * n; ci++) {
          if (t.want[ci] < 0 || --pending[ci]) continue;
          fits.push(this.#fit(ci, parts[ci], V, keys[ci]));
          parts[ci] = null;
        }
      }
    };
    await Promise.all(Array.from({length: app.pool.size * 3}, worker));  // mostly downloads: 24 is 6 per host name
    await Promise.all(fits);
    await this.imagery;  // with every chunk from the cache, nothing else waited for it
    if (this.disposed) return;
    this.step('lidar', null);
    this.update({stage: 'done', ms: performance.now() - this.t0});
  }

  /** Start the tile's imagery, once there is something to paint; year: the photo's to aim for (0: the newest). */
  #paint(box, year) {
    const {app} = this;
    this.step('imagery', 'imagery: waiting for the imagery worker');
    const said = (text, same) => (same ? this.note('imagery', text) : this.step('imagery', text));
    this.imagery = app.imagery.run({box, size: this.S, maxT: app.maxT, mode: app.imageryMode, year, version: app.imageryVersion}, [], said)
      .then(r => { if (r) this.#texture(r); this.imageryReady = true; this.step('imagery', null); this.update({imagery: r ? r.meta : null}); return r; })
      .catch(err => {
        console.warn('imagery', err);
        this.imageryReady = true;
        this.fail('imagery', err);
        this.update({imagery: {error: String(err.message || err).split('\n')[0]}});
        return null;
      });
  }

  /** The tile from the USGS 1 m elevation model: painted ground, with no trees, buildings or splats. */
  async #bareGround(box, grown) {
    const {S, n, C, app} = this;
    this.step('lidar', 'no cloud-optimized (EPT) LiDAR here: looking for a USGS 1 m elevation model');
    const files = await elevationFiles(grown);
    if (this.disposed) return;
    if (!files.length) throw Object.assign(new Error('no cloud-optimized (EPT) USGS LiDAR covers this tile, and no 1 m elevation model either'), {noEpt: true});
    const names = [...new Set(files.map(f => f.name))], all = [...this.chunks.keys()];
    Object.assign(this.status, {stage: 'reading elevation', bare: true, chunksTotal: all.length,
      surveys: names.map(name => ({name: `USGS 1 m elevation model ${name}`, year: files.find(f => f.name === name).year, main: all.length, extra: 0}))});
    this.#paint(box, files[0].year);

    const keys = all.map(ci => app.version && [app.version, app.frame.X0.toFixed(1), app.frame.Y0.toFixed(1), S, this.i, this.j, ci,
      'elevation', ...files.map(f => f.url.split('/').pop())].join('/'));
    const hits = await Promise.all(all.map(ci => app.version && app.pool.run({op: 'load', key: keys[ci]})));
    if (this.disposed) return;
    for (const ci of all) if (hits[ci]) { this.#add(ci, hits[ci]); this.status.cached++; }
    const todo = all.filter(ci => !hits[ci]);
    if (todo.length) {
      this.step('lidar', 'USGS 1 m elevation model');
      app.elevation ??= new Pool('dem-worker.js', 1, {type: 'module'});
      const N = Math.round((S + 2 * M) / R), G = Math.round((C + 2 * M) / R), step = Math.round(C / R);
      const {grid, known} = await app.elevation.run({box: grown, n: N, files}, [], text => this.note('lidar', text));
      if (this.disposed) return;
      if (!known) throw Object.assign(new Error('no cloud-optimized (EPT) USGS LiDAR covers this tile, and the 1 m elevation model is blank here'), {noEpt: true});
      this.note('lidar', `USGS 1 m elevation model: ${names.join(', ')}${known < 0.995 ? `, covering ${Math.round(100 * known)}% of the tile` : ''}`);
      await Promise.all(todo.map(async ci => {
        const part = new Float32Array(G * G), r0 = Math.floor(ci / n) * step, c0 = (ci % n) * step;
        for (let r = 0; r < G; r++) part.set(grid.subarray((r0 + r) * N + c0, (r0 + r) * N + c0 + G), r * G);
        if (part.reduce((a, v) => a + (v === v), 0) < DEM_MIN * G * G) return;
        const r = await app.pool.run({op: 'terrain', grid: part, C, M, R, key: keys[ci]}, [part.buffer]);
        if (!this.disposed) this.#add(ci, r);
      }));
    }
    this.step('lidar', null);
    await this.imagery;
    if (this.disposed) return;
    this.update({stage: 'done', ms: performance.now() - this.t0});
    this.#otherLidar();
  }

  #texture({rgba, T}) {
    const tex = new THREE.DataTexture(rgba, T, T, THREE.RGBAFormat);
    tex.generateMipmaps = true;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.anisotropy = this.app.renderer.capabilities.getMaxAnisotropy();
    tex.needsUpdate = true;
    this.tex = tex;
    this.texData = {rgba, T};
    for (const ch of this.chunks) if (ch) { ch.terrain.material.uniforms.map.value = tex; ch.terrain.material.uniforms.hasMap.value = 1; }
  }

  /** The chunk's part of the tile imagery, as interleaved RGB at the imagery's resolution. */
  #crop(ci) {
    if (!this.texData) return null;
    const {rgba, T} = this.texData, px = this.S / T, w = Math.round(this.C / px), rgb = new Uint8Array(w * w * 3);
    const c0 = (ci % this.n) * this.C / px, r0 = Math.floor(ci / this.n) * this.C / px;
    for (let r = 0; r < w; r++) {
      const sr = Math.min(T - 1, Math.floor(r0 + r));
      for (let c = 0; c < w; c++) {
        const s = 4 * (sr * T + Math.min(T - 1, Math.floor(c0 + c))), o = 3 * (r * w + c);
        rgb[o] = rgba[s]; rgb[o + 1] = rgba[s + 1]; rgb[o + 2] = rgba[s + 2];
      }
    }
    return {rgb, w, h: w, px};
  }

  /** Building outlines over the tile and its margin, for the outlines rule: scene-frame edges, or null if
   *  they couldn't be read. */
  async #outlines() {
    this.step('buildings', 'buildings: Overture Maps outlines');
    try {
      const {buildingEdges} = await import('./buildings.js'), {release} = await overture('buildings');
      const {edges, tiles} = await buildingEdges(this.mercBox(this.x0 - M, this.z0 - M, this.x0 + this.S + M, this.z0 + this.S + M), this.app.frame);
      if (!this.disposed) this.note('buildings', `buildings: ${edges.length / 4} outline edges from Overture Maps ${release} (${tiles} map ${tiles === 1 ? 'tile' : 'tiles'})`);
      this.step('buildings', null);
      return edges;
    } catch (err) {
      console.warn('outlines', err);
      if (!this.disposed) this.fail('buildings', err);
      return null;
    }
  }

  /** The outline edges near chunk (cx, cz), relative to its center. */
  #chunkEdges(all, cx, cz) {
    const h = this.C / 2 + M, out = [];
    for (let i = 0; i < all.length; i += 4) {
      const ax = all[i] - cx, az = all[i + 1] - cz, bx = all[i + 2] - cx, bz = all[i + 3] - cz;
      if (Math.max(ax, bx) < -h || Math.min(ax, bx) > h || Math.max(az, bz) < -h || Math.min(az, bz) > h) continue;
      out.push(ax, az, bx, bz);
    }
    return Float32Array.from(out);
  }

  /** key: where the lidar worker caches the result (none without a code version). */
  async #fit(ci, parts, V, key) {
    if (!this.imageryReady) {
      this.status.waiting++;
      this.#reading();
      await this.imagery;
      this.status.waiting--;
    }
    const all = this.outlines && await this.outlines;
    if (this.disposed) return;
    const {C} = this, [cx, cz] = this.#center(ci);
    const img = this.#crop(ci), edges = all ? this.#chunkEdges(all, cx, cz) : null;
    if (this.outlines && !all) key = null;  // fitted without the outlines the rule asks for: not for the cache
    const transfer = parts.flatMap(p => [p.x.buffer, p.y.buffer, p.z.buffer, p.cls.buffer]);
    if (img) transfer.push(img.rgb.buffer);
    if (edges) transfer.push(edges.buffer);
    const r = await this.app.pool.run({op: 'fit', parts, cx, cz, C, M, R, V, img, key, rules: this.app.rules, edges}, transfer);
    if (this.disposed) return;
    this.#add(ci, r);
    this.#reading();
  }

  #center(ci) { return [this.x0 + (ci % this.n + 0.5) * this.C, this.z0 + (Math.floor(ci / this.n) + 0.5) * this.C]; }

  /** A fitted chunk (fresh or from the cache) into the scene. */
  #add(ci, r) {
    const s = this.status;
    s.chunksDone++;
    if (r.empty) return;
    this.#chunk(ci, ...this.#center(ci), r);
    s.splats += r.count; s.walls = (s.walls || 0) + r.nWall; s.sheets = (s.sheets || 0) + r.nSheet;
    s.outlines = (s.outlines || 0) + (r.nOutline || 0);
  }

  #chunk(ci, cx, cz, r) {
    const {C} = this, nv = Math.round(C / R) + 1;
    const pos = new Float32Array(nv * nv * 3);
    for (let j = 0, o = 0; j < nv; j++) for (let i = 0; i < nv; i++, o += 3) {
      pos[o] = -C / 2 + i * R; pos[o + 1] = r.verts[j * nv + i] - r.yb; pos[o + 2] = -C / 2 + j * R;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setIndex(indexFor(nv));
    geo.boundingBox = new THREE.Box3(new THREE.Vector3(-C / 2, r.yMin - r.yb, -C / 2), new THREE.Vector3(C / 2, r.yMax - r.yb, C / 2));
    geo.boundingSphere = geo.boundingBox.getBoundingSphere(new THREE.Sphere());
    const nc = Math.round(C / R), aux = new THREE.DataTexture(r.aux, nc, nc, THREE.RGBAFormat);
    aux.magFilter = aux.minFilter = THREE.LinearFilter;
    aux.needsUpdate = true;
    const mat = new THREE.ShaderMaterial({
      vertexShader: TERRAIN_VS, fragmentShader: TERRAIN_FS,
      uniforms: {
        map: {value: this.tex || null}, hasMap: {value: this.tex ? 1 : 0}, aux: {value: aux},
        tileMin: {value: new THREE.Vector2(this.x0, this.z0)}, tileSize: {value: this.S},
        chunkMin: {value: new THREE.Vector2(cx - C / 2, cz - C / 2)}, chunkSize: {value: C},
      },
    });
    const terrain = new THREE.Mesh(geo, mat);
    terrain.position.set(cx, r.yb, cz);
    terrain.userData.tile = this;
    this.group.add(terrain);

    let splats = null;
    if (r.count) {
      const packed = new PackedSplats({packedArray: r.packed, numSplats: r.count});
      splats = new SplatMesh({packedSplats: packed, raycastable: false});
      splats.position.set(cx, r.yb, cz);
      // shown once its level of detail is built: until then Spark draws every splat, and a tile restored
      // from the cache all at once would crawl for seconds
      splats.createLodSplats().catch(err => console.warn('LoD', err)).then(() => { if (!this.disposed) this.group.add(splats); });
    }
    this.chunks[ci] = {
      cx, cz, yb: r.yb, verts: r.verts, nv, count: r.count, terrain, splats, aux,
      box: new THREE.Box3(new THREE.Vector3(cx - C / 2, r.yMin, cz - C / 2), new THREE.Vector3(cx + C / 2, r.yMax, cz + C / 2)),
    };
  }

  /** Ground elevation at a scene point, if this tile has it. */
  heightAt(x, z) {
    const {C, n} = this, u = x - this.x0, w = z - this.z0;
    if (u < 0 || w < 0 || u >= this.S || w >= this.S) return undefined;
    const ch = this.chunks[Math.floor(w / C) * n + Math.floor(u / C)];
    if (!ch) return undefined;
    const fi = (x - ch.cx + C / 2) / R, fj = (z - ch.cz + C / 2) / R, i = Math.min(ch.nv - 2, fi | 0), j = Math.min(ch.nv - 2, fj | 0);
    const ti = fi - i, tj = fj - j, v = ch.verts, nv = ch.nv;
    return (v[j * nv + i] * (1 - ti) + v[j * nv + i + 1] * ti) * (1 - tj) + (v[(j + 1) * nv + i] * (1 - ti) + v[(j + 1) * nv + i + 1] * ti) * tj;
  }

  /** Typical ground elevation, once any chunk is in. */
  get ground() {
    const ys = this.chunks.filter(Boolean).map(c => c.yb).sort((a, b) => a - b);
    return ys.length ? ys[ys.length >> 1] : undefined;
  }

  dispose() {
    this.disposed = true;
    this.app.scene.remove(this.group);
    for (const ch of this.chunks) {
      if (!ch) continue;
      ch.terrain.geometry.dispose(); ch.terrain.material.dispose(); ch.aux.dispose();
      ch.splats?.dispose();
    }
    this.tex?.dispose();
  }
}
