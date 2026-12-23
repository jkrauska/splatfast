/* Splats for one chunk of LiDAR returns: a ground model, one Gaussian per occupied voxel above it,
 * wall curtains under roof edges, all packed in Spark's 16-byte PackedSplats layout.
 *
 * A plain script, so classic workers can importScripts it and tests can run it in node:vm.
 * Defines globalThis.SplatFit.
 *
 * Frame: x east, y up (absolute elevation, m), z south. A chunk is a C x C square centered on
 * (cx, cz); its returns arrive with an M margin around it, so ground and roof edges match the
 * neighbors'. Grids run north to south (row 0 at z = cz - C/2 - M), west to east.
 */
(() => {
const isGround = c => c === 2 || c === 9;  // ground, water
const BUILDING = 6, WATER = 9, BRIDGE = 17;
// per grid cell, what its returns were
const HIT = 1, GROUND = 2, WET = 4, ON_BUILDING = 8, ON_BRIDGE = 16;
const FLAT = 0.5;  // m: non-ground returns this close to the ground are left to the terrain mesh
const COL = 10;  // m: columns for deciding what a second survey adds
const TALL = 25;  // m: a second survey's returns count as a missed tall structure above this height...
const OVER = 10;  // m: ...and this far above everything the main survey saw in the column
const ROOF_STEP = 2.5;  // m: a drop this big off a roof edge gets a wall
const ROOF_ROUGH = 0.2;  // m: rms off a plane in a 3 x 3 window, below which a raised surface is a roof
const UNDER = 0.25;  // share of a cell's returns from well below its top, above which it can't be a roof
const SHEET_COL = 3;  // m: columns tested for being a sheet...
const SHEET_HAG = 2;  // m: ...by the returns this far above the ground or more in them and their 8 neighbors,
const SHEET_MIN = 10;  // at least this many in the column itself,
const SHEET_UP = 0.3;  // lying on a plane whose normal is this close to level or closer;
const SHEET_NEAR = 1;  // m: a sheet column's returns this close to the plane are the sheet's
const SNAP = 3;  // m: how far a building outline may be off the wall the LiDAR sees, either way
const OUTLINE_HIT = 0.5;  // share of an outline edge's samples that must find a roof's drop for it to get a wall

// choices the viewer offers as settings; the defaults are the tuned behavior
const RULES = {
  sheets: false,  // steep, flat columns (signs, facades) become solid sheets
  sheetFlat: 0.8,  // how flat such a column must be: 1 - smallest / middle eigenvalue of its returns
  sheetTint: 0,  // sheets' color, from the imagery's (0) to near white (1)
  minAlpha: 0.3,  // opacity of a splat from the fewest returns
  shadeUnder: 0.5,  // darkening of splats well under their column's top
  shadeSteep: 0.3,  // darkening of steep splats
  merge: false,  // every survey's returns everywhere, not only where the main one has gaps or misses
  outlines: false,  // walls along building outlines (Overture Maps) where the LiDAR's roofs drop off them
};

// ---------- Spark PackedSplats encoding (spark.module.js setPackedSplat, encodeQuatOctXy88R8) ----------
const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
const f16 = typeof Float16Array === 'function' ? new Float16Array(1) : null, u16 = f16 && new Uint16Array(f16.buffer);
function toHalf(f) {
  if (f16) { f16[0] = f; return u16[0]; }
  f32[0] = f;
  const b = u32[0], sign = (b >> 16) & 0x8000, exp = (b >> 23) & 255, frac = b & 0x7fffff;
  if (exp === 255) return sign | (frac ? 0x7fff : 0x7c00);
  const e = exp - 112;
  if (e >= 31) return sign | 0x7c00;
  if (e <= 0) return e < -10 ? sign : sign | ((frac | 0x800000) >> (14 - e));
  return sign | (e << 10) | (frac >> 13);
}

function encodeQuat(x, y, z, w) {
  let l = Math.hypot(x, y, z, w) || 1;
  if (w < 0) l = -l;
  x /= l; y /= l; z /= l; w /= l;
  const theta = 2 * Math.acos(Math.min(1, w)), r = Math.hypot(x, y, z);
  let ax = 1, ay = 0, az = 0;
  if (r >= 1e-6) { ax = x / r; ay = y / r; az = z / r; }
  const s = Math.abs(ax) + Math.abs(ay) + Math.abs(az);
  let px = ax / s, py = ay / s;
  if (az < 0) { const t = px; px = (1 - Math.abs(py)) * (px >= 0 ? 1 : -1); py = (1 - Math.abs(t)) * (py >= 0 ? 1 : -1); }
  return (Math.round(theta * (255 / Math.PI)) << 16) | (Math.round((py * 0.5 + 0.5) * 255) << 8) | Math.round((px * 0.5 + 0.5) * 255);
}

const LN_MIN = -12, LN_SCALE = 254 / 21;
const scaleByte = s => Math.min(255, Math.max(1, Math.round((Math.log(s) - LN_MIN) * LN_SCALE) + 1));

/** Splat i into a PackedSplats array: center, standard deviations, rotation (x y z w), alpha and rgb 0-255. */
function pack(out, i, x, y, z, sx, sy, sz, qx, qy, qz, qw, a, r, g, b) {
  const q = encodeQuat(qx, qy, qz, qw), o = i * 4;
  out[o] = (r & 255) | (g & 255) << 8 | (b & 255) << 16 | (a & 255) << 24;
  out[o + 1] = toHalf(x) | toHalf(y) << 16;
  out[o + 2] = toHalf(z) | (q & 255) << 16 | ((q >>> 8) & 255) << 24;
  out[o + 3] = scaleByte(sx) | scaleByte(sy) << 8 | scaleByte(sz) << 16 | ((q >>> 16) & 255) << 24;
}

// ---------- linear algebra ----------
/** Eigen-decomposition of a symmetric 3 x 3 (a00 a01 a02 a11 a12 a22), cyclic Jacobi.
 *  Writes eigenvalues ascending to w and eigenvectors as the columns of V (row-major, V[3*row + col]),
 *  as a proper rotation. */
function eig3(a00, a01, a02, a11, a12, a22, w, V) {
  const A = [a00, a01, a02, a01, a11, a12, a02, a12, a22], E = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  for (let sweep = 0; sweep < 12; sweep++) {
    const off = A[1] * A[1] + A[2] * A[2] + A[5] * A[5];
    if (off < 1e-24 * (A[0] * A[0] + A[4] * A[4] + A[8] * A[8]) || off < 1e-30) break;
    for (let p = 0; p < 2; p++) for (let q = p + 1; q < 3; q++) {
      const apq = A[3 * p + q];
      if (Math.abs(apq) < 1e-30) continue;
      const th = (A[3 * q + q] - A[3 * p + p]) / (2 * apq);
      const t = (th >= 0 ? 1 : -1) / (Math.abs(th) + Math.sqrt(th * th + 1)), c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < 3; k++) {
        const kp = A[3 * k + p], kq = A[3 * k + q];
        A[3 * k + p] = c * kp - s * kq; A[3 * k + q] = s * kp + c * kq;
      }
      for (let k = 0; k < 3; k++) {
        const pk = A[3 * p + k], qk = A[3 * q + k];
        A[3 * p + k] = c * pk - s * qk; A[3 * q + k] = s * pk + c * qk;
      }
      for (let k = 0; k < 3; k++) {
        const kp = E[3 * k + p], kq = E[3 * k + q];
        E[3 * k + p] = c * kp - s * kq; E[3 * k + q] = s * kp + c * kq;
      }
    }
  }
  const ord = [0, 1, 2].sort((i, j) => A[4 * i] - A[4 * j]);
  for (let c = 0; c < 3; c++) {
    w[c] = A[4 * ord[c]];
    for (let r = 0; r < 3; r++) V[3 * r + c] = E[3 * r + ord[c]];
  }
  const det = V[0] * (V[4] * V[8] - V[5] * V[7]) - V[1] * (V[3] * V[8] - V[5] * V[6]) + V[2] * (V[3] * V[7] - V[4] * V[6]);
  if (det < 0) { V[0] = -V[0]; V[3] = -V[3]; V[6] = -V[6]; }
}

/** Quaternion (x y z w) of a rotation matrix (row-major). */
function quatOf(m, q) {
  const [m00, m01, m02, m10, m11, m12, m20, m21, m22] = m, tr = m00 + m11 + m22;
  let s;
  if (tr > 0) { s = 0.5 / Math.sqrt(tr + 1); q[3] = 0.25 / s; q[0] = (m21 - m12) * s; q[1] = (m02 - m20) * s; q[2] = (m10 - m01) * s; }
  else if (m00 > m11 && m00 > m22) { s = 2 * Math.sqrt(1 + m00 - m11 - m22); q[3] = (m21 - m12) / s; q[0] = 0.25 * s; q[1] = (m01 + m10) / s; q[2] = (m02 + m20) / s; }
  else if (m11 > m22) { s = 2 * Math.sqrt(1 + m11 - m00 - m22); q[3] = (m02 - m20) / s; q[0] = (m01 + m10) / s; q[1] = 0.25 * s; q[2] = (m12 + m21) / s; }
  else { s = 2 * Math.sqrt(1 + m22 - m00 - m11); q[3] = (m10 - m01) / s; q[0] = (m02 + m20) / s; q[1] = (m12 + m21) / s; q[2] = 0.25 * s; }
  return q;
}

/** Indices 0..n-1 ordered by key (LSD radix sort, stable); keys end up sorted in place too. */
function sortByKey(keys) {
  const n = keys.length;
  let k = keys, kt = new Uint32Array(n), idx = new Uint32Array(n), it = new Uint32Array(n);
  for (let i = 0; i < n; i++) idx[i] = i;
  const hist = new Uint32Array(256);
  for (let shift = 0; shift < 32; shift += 8) {
    hist.fill(0);
    for (let i = 0; i < n; i++) hist[(k[i] >>> shift) & 255]++;
    if (hist.some(h => h === n)) continue;  // every key shares this digit
    for (let b = 0, sum = 0; b < 256; b++) { const h = hist[b]; hist[b] = sum; sum += h; }
    for (let i = 0; i < n; i++) { const d = (k[i] >>> shift) & 255, o = hist[d]++; kt[o] = k[i]; it[o] = idx[i]; }
    [k, kt] = [kt, k]; [idx, it] = [it, idx];
  }
  if (k !== keys) keys.set(k);
  return idx;
}

// ---------- grids ----------
/** Fill cells without a value (known = 0) from the nearest cell with one (two-pass chamfer propagation). */
function nearestFill(val, known, G) {
  const N = G * G, d = new Float32Array(N), src = new Int32Array(N);
  for (let i = 0; i < N; i++) { d[i] = known[i] ? 0 : Infinity; src[i] = i; }
  const relax = (i, j, c) => { if (d[j] + c < d[i]) { d[i] = d[j] + c; src[i] = src[j]; } };
  for (let r = 0; r < G; r++) for (let c = 0; c < G; c++) {
    const i = r * G + c;
    if (c > 0) relax(i, i - 1, 1);
    if (r > 0) { relax(i, i - G, 1); if (c > 0) relax(i, i - G - 1, 1.414); if (c < G - 1) relax(i, i - G + 1, 1.414); }
  }
  for (let r = G - 1; r >= 0; r--) for (let c = G - 1; c >= 0; c--) {
    const i = r * G + c;
    if (c < G - 1) relax(i, i + 1, 1);
    if (r < G - 1) { relax(i, i + G, 1); if (c < G - 1) relax(i, i + G + 1, 1.414); if (c > 0) relax(i, i + G - 1, 1.414); }
  }
  for (let i = 0; i < N; i++) val[i] = val[src[i]];
}

/** Separable box filter of radius r (2r + 1 wide) taking the min, max or mean; edges clamped. */
function boxFilter(a, G, r, op) {
  const tmp = new Float32Array(G * G), out = new Float32Array(G * G);
  const pass = (src, dst, stride, step) => {
    for (let line = 0; line < G; line++) for (let i = 0; i < G; i++) {
      let acc = op === 'min' ? Infinity : op === 'max' ? -Infinity : 0;
      for (let k = -r; k <= r; k++) {
        const v = src[line * stride + Math.min(G - 1, Math.max(0, i + k)) * step];
        acc = op === 'min' ? Math.min(acc, v) : op === 'max' ? Math.max(acc, v) : acc + v;
      }
      dst[line * stride + i * step] = op === 'mean' ? acc / (2 * r + 1) : acc;
    }
  };
  pass(a, tmp, G, 1);
  pass(tmp, out, 1, G);
  return out;
}

/** Ground (DTM), top surface (DSM), share of returns well below the top (under) per cell, cell flags
 *  (HIT, GROUND, ...), and whether there was ground.
 *  DTM: mean ground return per cell, gaps filled from the nearest, smoothed. With no ground class
 *  anywhere, the lowest return per cell, opened over ~20 m, stands in for it.
 *  use[i]: 0 skip, 1 use, 2 use but never as ground. */
function surfaces(cell, y, cls, use, G, R) {
  const N = G * G, gs = new Float64Array(N), gn = new Uint32Array(N), low = new Float32Array(N).fill(Infinity);
  const dsm = new Float32Array(N).fill(-Infinity), flags = new Uint8Array(N);
  let ng = 0;
  for (let i = 0; i < cell.length; i++) {
    const k = cell[i];
    if (k < 0 || !use[i]) continue;
    if (y[i] > dsm[k]) dsm[k] = y[i];
    if (y[i] < low[k]) low[k] = y[i];
    flags[k] |= HIT | (cls[i] === BUILDING ? ON_BUILDING : 0) | (cls[i] === BRIDGE ? ON_BRIDGE : 0);
    if (use[i] === 1 && isGround(cls[i])) { gs[k] += y[i]; gn[k]++; ng++; flags[k] |= cls[i] === WATER ? WET : GROUND; }
  }
  const cnt = new Uint32Array(N), deep = new Uint32Array(N), under = new Float32Array(N);
  for (let i = 0; i < cell.length; i++) {
    const k = cell[i];
    if (k < 0 || !use[i]) continue;
    cnt[k]++;
    if (y[i] < dsm[k] - ROOF_STEP) deep[k]++;
  }
  for (let k = 0; k < N; k++) if (cnt[k]) under[k] = deep[k] / cnt[k];
  let dtm = new Float32Array(N);
  const known = new Uint8Array(N);
  let any = false;
  if (ng) {
    for (let k = 0; k < N; k++) if (gn[k]) { dtm[k] = gs[k] / gn[k]; known[k] = 1; any = true; }
  } else {
    for (let k = 0; k < N; k++) if (low[k] < Infinity) { dtm[k] = low[k]; known[k] = 1; any = true; }
    if (any) {
      nearestFill(dtm, known, G);
      const r = Math.round(10 / R);
      dtm = boxFilter(boxFilter(dtm, G, r, 'min'), G, r, 'max');
      known.fill(1);
    }
  }
  if (any) nearestFill(dtm, known, G);
  dtm = boxFilter(boxFilter(dtm, G, 1, 'mean'), G, 1, 'mean');
  // cells no return hit (common at a few returns per m²) take the nearest top, so roofs don't get holes
  const hit = new Uint8Array(N);
  for (let k = 0; k < N; k++) hit[k] = flags[k] & HIT;
  if (any) nearestFill(dsm, hit, G);
  for (let k = 0; k < N; k++) if (!(dsm[k] >= dtm[k])) dsm[k] = dtm[k];
  return {dtm, dsm, under, flags, hasGround: ng > 0, empty: !any};
}

// ---------- voxels ----------
/** Moments of the selected points per voxel of edge V, retrying at 2V and 4V the points that land in
 *  voxels with fewer than minPts, so thin or sparsely hit structures still get (bigger) splats.
 *  u, h, w are >= 0: east, up and south from the chunk's corner and floor. */
function voxelMoments(u, h, w, sel, C, V, minPts, levels = 3) {
  const mu = [], cov = [], cnt = [], edge = [];
  let idx = sel;
  for (let lvl = 0; lvl < levels && idx.length; lvl++) {
    const E = V * 2 ** lvl, nu = Math.ceil(C / E) + 1;
    let hmax = 0;
    for (let t = 0; t < idx.length; t++) if (h[idx[t]] > hmax) hmax = h[idx[t]];
    const nh = Math.min(Math.floor(4294967295 / (nu * nu)), Math.floor(hmax / E) + 1);
    const keys = new Uint32Array(idx.length);
    for (let t = 0; t < idx.length; t++) {
      const i = idx[t];
      keys[t] = (Math.floor(u[i] / E) * nu + Math.floor(w[i] / E)) * nh + Math.min(nh - 1, Math.floor(h[i] / E));
    }
    const ord = sortByKey(keys), left = [];
    for (let s = 0; s < ord.length;) {
      let e = s + 1;
      while (e < ord.length && keys[e] === keys[s]) e++;
      const n = e - s;
      if (n < minPts) { for (let t = s; t < e; t++) left.push(idx[ord[t]]); s = e; continue; }
      const i0 = idx[ord[s]], ou = Math.floor(u[i0] / E) * E, ow = Math.floor(w[i0] / E) * E, oh = Math.floor(h[i0] / E) * E;
      let su = 0, sh = 0, sw = 0, uu = 0, uh = 0, uw = 0, hh = 0, hw = 0, ww = 0;
      for (let t = s; t < e; t++) {
        const i = idx[ord[t]], du = u[i] - ou, dh = h[i] - oh, dw = w[i] - ow;
        su += du; sh += dh; sw += dw; uu += du * du; uh += du * dh; uw += du * dw; hh += dh * dh; hw += dh * dw; ww += dw * dw;
      }
      const mu_ = su / n, mh = sh / n, mw = sw / n;
      mu.push(ou + mu_, oh + mh, ow + mw);
      cov.push(uu / n - mu_ * mu_, uh / n - mu_ * mh, uw / n - mu_ * mw, hh / n - mh * mh, hw / n - mh * mw, ww / n - mw * mw);
      cnt.push(n); edge.push(E);
      s = e;
    }
    idx = Uint32Array.from(left);
  }
  return {mu: Float64Array.from(mu), cov: Float64Array.from(cov), cnt: Uint32Array.from(cnt), edge: Float32Array.from(edge)};
}

/** Sheets: SHEET_COL columns (NS across) where the returns, at any height, in the column and its 8
 *  neighbors lie close to one steep plane, like a sign's face or a facade. A column alone can't tell:
 *  one through a tree crown's edge is a thin slice of it. Per column the plane, {V: eigenvectors (eig3's,
 *  column 0 the normal), mu: a point on it (u, h, w)}, or null. */
function sheetColumns(u, h, w, sel, NS, flat) {
  const acc = new Float64Array(NS * NS * 10);
  for (const i of sel) {
    const o = 10 * (Math.min(NS - 1, Math.floor(w[i] / SHEET_COL)) * NS + Math.min(NS - 1, Math.floor(u[i] / SHEET_COL)));
    const a = u[i], b = h[i], d = w[i];
    acc[o]++; acc[o + 1] += a; acc[o + 2] += b; acc[o + 3] += d;
    acc[o + 4] += a * a; acc[o + 5] += a * b; acc[o + 6] += a * d; acc[o + 7] += b * b; acc[o + 8] += b * d; acc[o + 9] += d * d;
  }
  const rot = new Array(NS * NS).fill(null), ev = new Float64Array(3), s = new Float64Array(10);
  for (let r = 0; r < NS; r++) for (let c = 0; c < NS; c++) {
    if (acc[10 * (r * NS + c)] < SHEET_MIN) continue;
    s.fill(0);
    for (let rr = Math.max(0, r - 1); rr <= Math.min(NS - 1, r + 1); rr++) for (let cc = Math.max(0, c - 1); cc <= Math.min(NS - 1, c + 1); cc++)
      for (let t = 0, o = 10 * (rr * NS + cc); t < 10; t++) s[t] += acc[o + t];
    const n = s[0], mu = s[1] / n, mh = s[2] / n, mw = s[3] / n, E9 = new Float64Array(9);
    eig3(s[4] / n - mu * mu, s[5] / n - mu * mh, s[6] / n - mu * mw, s[7] / n - mh * mh, s[8] / n - mh * mw, s[9] / n - mw * mw, ev, E9);
    if (1 - ev[0] / Math.max(ev[1], 1e-9) > flat && Math.abs(E9[3]) < SHEET_UP) rot[r * NS + c] = {V: E9, mu: [mu, mh, mw]};
  }
  // a column whose own returns lie on a neighbor's sheet joins it: its window may have taken in something
  // else, like the scaffolding behind a letter or the bend in a row of them
  for (let pass = 0; pass < 3; pass++) {
    const join = [];
    for (let r = 0; r < NS; r++) for (let c = 0; c < NS; c++) {
      const k = r * NS + c, o = 10 * k, n = acc[o];
      if (rot[k] || n < SHEET_MIN) continue;
      for (const [dr, dc] of [[0, 1], [0, -1], [1, 0], [-1, 0]]) {
        const rr = r + dr, cc = c + dc, p = rr >= 0 && cc >= 0 && rr < NS && cc < NS && rot[rr * NS + cc];
        if (!p) continue;
        const [a, b, d] = [p.V[0], p.V[3], p.V[6]], off = a * p.mu[0] + b * p.mu[1] + d * p.mu[2];
        const m1 = (a * acc[o + 1] + b * acc[o + 2] + d * acc[o + 3]) / n;
        const m2 = (a * a * acc[o + 4] + 2 * a * b * acc[o + 5] + 2 * a * d * acc[o + 6] + b * b * acc[o + 7] + 2 * b * d * acc[o + 8] + d * d * acc[o + 9]) / n;
        if (m2 - 2 * off * m1 + off * off < (SHEET_NEAR / 2) ** 2) { join.push(k, p); break; }  // mean square distance to the plane
      }
    }
    if (!join.length) break;
    for (let t = 0; t < join.length; t += 2) rot[join[t]] = join[t + 1];
  }
  return rot;
}

// ---------- the terrain mesh ----------
/** Heights at a chunk's mesh corners, R apart, from the ground cells around each: {verts, mean, lo}. */
function terrainVerts(dtm, G, C, M, R) {
  const nv = Math.round(C / R) + 1, verts = new Float32Array(nv * nv), m0 = M / R - 0.5;
  const at = (r, c) => dtm[Math.min(G - 1, r) * G + Math.min(G - 1, c)];
  let sum = 0, lo = Infinity;
  for (let j = 0; j < nv; j++) for (let i = 0; i < nv; i++) {
    const fc = i + m0, fr = j + m0, c0 = Math.floor(fc), r0 = Math.floor(fr), tc = fc - c0, tr = fr - r0;
    const v = (at(r0, c0) * (1 - tc) + at(r0, c0 + 1) * tc) * (1 - tr) + (at(r0 + 1, c0) * (1 - tc) + at(r0 + 1, c0 + 1) * tc) * tr;
    verts[j * nv + i] = v; sum += v;
    if (v < lo) lo = v;
  }
  return {verts, mean: sum / verts.length, lo};
}

/** Terrain extras per chunk cell: red = hidden(k), 0-1, from above (ground under canopy), green = relief shading. */
function terrainAux(dtm, G, C, M, R, hidden) {
  const nc = Math.round(C / R), lo = Math.round(M / R), aux = new Uint8Array(nc * nc * 4);
  for (let r = 0; r < nc; r++) for (let c = 0; c < nc; c++) {
    const k = (r + lo) * G + c + lo, gx = (dtm[k + 1] - dtm[k - 1]) / (2 * R), gz = (dtm[k + G] - dtm[k - G]) / (2 * R);
    const shade = Math.max(0, (0.5 * gx + 0.5 * gz + 0.7) / Math.sqrt(gx * gx + gz * gz + 1) / Math.hypot(0.5, 0.5, 0.7));  // lit from the northwest
    const o4 = 4 * (r * nc + c);
    aux[o4] = 255 * hidden(k);
    aux[o4 + 1] = 255 * Math.min(1, shade);
    aux[o4 + 3] = 255;
  }
  return aux;
}

/** A chunk of bare ground from an elevation model: grid holds the height of each R cell of the chunk and its
 *  margin, NaN where unknown (filled from the nearest). A result like fitChunk's, without splats. */
function fitTerrain({grid, C, M, R}) {
  const G = Math.round((C + 2 * M) / R), known = grid.map(v => (v === v ? 1 : 0)), empty = !known.includes(1);
  if (empty) grid.fill(0);
  else nearestFill(grid, known, G);
  const {verts, mean, lo} = terrainVerts(grid, G, C, M, R), aux = terrainAux(grid, G, C, M, R, () => 0), packed = new Uint32Array(0);
  return {
    packed, count: 0, nVox: 0, nWall: 0, nOutline: 0, nSheet: 0, verts, aux, yb: mean, empty, hasGround: !empty, points: 0, added: 0,
    yMin: lo - 1, yMax: grid.reduce((a, b) => Math.max(a, b), -Infinity),
    transfer: [packed.buffer, verts.buffer, aux.buffer],
  };
}

// ---------- the chunk ----------
/** Fit one chunk. parts: [{tag (0 main survey, 1 another), x, y, z (Float32Array), cls (Uint8Array)}].
 *  img: {rgb (Uint8Array, interleaved), w, h, px} over the chunk itself, row 0 north; or null.
 *  rules: any of RULES' keys, the rest default.
 *  edges: building outline segments (x0 z0 x1 z1, Float32Array) relative to (cx, cz), for the outlines rule.
 *  Splat centers are relative to (cx, yb, cz): Spark stores them as half floats. */
function fitChunk({parts, cx, cz, C, M, R, V, minPts = 3, img, rules, edges}) {
  const ru = {...RULES, ...rules};
  let n = 0;
  for (const p of parts) n += p.cls.length;
  const lx = new Float32Array(n), lz = new Float32Array(n), y = new Float32Array(n), cls = new Uint8Array(n), tag = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    for (let i = 0; i < p.cls.length; i++, o++) { lx[o] = p.x[i] - cx; lz[o] = p.z[i] - cz; y[o] = p.y[i]; cls[o] = p.cls[i]; tag[o] = p.tag; }
  }
  const G = Math.round((C + 2 * M) / R), off = C / 2 + M, N = G * G;
  const cell = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const c = Math.floor((lx[i] + off) / R), r = Math.floor((lz[i] + off) / R);
    cell[i] = c < 0 || r < 0 || c >= G || r >= G ? -1 : r * G + c;
  }

  // another survey fills columns the main one left empty, and adds tall structures it missed
  const NC = Math.ceil((C + 2 * M) / COL), colTop = new Float32Array(NC * NC).fill(-Infinity);
  const col = i => Math.min(NC - 1, Math.max(0, Math.floor((lz[i] + off) / COL))) * NC + Math.min(NC - 1, Math.max(0, Math.floor((lx[i] + off) / COL)));
  for (let i = 0; i < n; i++) if (!tag[i]) { const k = col(i); if (y[i] > colTop[k]) colTop[k] = y[i]; }
  const use = new Uint8Array(n);
  let added = 0;
  for (let i = 0; i < n; i++) {
    if (!tag[i]) { use[i] = 1; continue; }
    const top = colTop[col(i)];
    use[i] = ru.merge || top === -Infinity ? 1 : y[i] > top + OVER ? 2 : 0;
    if (use[i]) added++;
  }

  const {dtm, dsm, under, flags, hasGround, empty} = surfaces(cell, y, cls, use, G, R);
  const {verts, mean, lo: ylo} = terrainVerts(dtm, G, C, M, R), yb = empty ? 0 : mean;

  // imagery color around (x, z), averaged over about E across
  const color = (x, z, E, out) => {
    if (!img) { out[0] = 150; out[1] = 148; out[2] = 140; return out; }
    const k = Math.max(1, Math.min(4, Math.round(E / img.px)));
    const c0 = Math.floor((x + C / 2) / img.px - k / 2 + 0.5), r0 = Math.floor((z + C / 2) / img.px - k / 2 + 0.5);
    let r = 0, g = 0, b = 0;
    for (let dr = 0; dr < k; dr++) for (let dc = 0; dc < k; dc++) {
      const p = 3 * (Math.min(img.h - 1, Math.max(0, r0 + dr)) * img.w + Math.min(img.w - 1, Math.max(0, c0 + dc)));
      r += img.rgb[p]; g += img.rgb[p + 1]; b += img.rgb[p + 2];
    }
    out[0] = r / (k * k); out[1] = g / (k * k); out[2] = b / (k * k);
    return out;
  };

  // voxels: non-ground returns in the chunk itself, above the flat band the terrain mesh draws
  let ymin = Infinity, nsel = 0;
  const pick = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (!use[i] || cell[i] < 0 || (use[i] === 1 && isGround(cls[i]))) continue;
    if (lx[i] < -C / 2 || lx[i] >= C / 2 || lz[i] < -C / 2 || lz[i] >= C / 2) continue;
    const hag = y[i] - dtm[cell[i]];
    if (hag < FLAT || (use[i] === 2 && hag < TALL)) continue;
    pick[i] = 1; nsel++;
    if (y[i] < ymin) ymin = y[i];
  }
  const sel = new Uint32Array(nsel);
  for (let i = 0, t = 0; i < n; i++) if (pick[i]) sel[t++] = i;
  const h0 = Math.floor(ymin), u = new Float32Array(n), w = new Float32Array(n), hh = new Float32Array(n);
  for (const i of sel) { u[i] = lx[i] + C / 2; w[i] = lz[i] + C / 2; hh[i] = y[i] - h0; }

  // sheets: a return on a sheet column's plane gets a splat of its own along the plane, as wide as the
  // spacing of the sheet's returns, so gaps in a sign (between letters, inside an O) stay open
  const NS = Math.ceil(C / SHEET_COL), sheet = ru.sheets && nsel ? sheetColumns(u, hh, w, sel.filter(i => y[i] - dtm[cell[i]] >= SHEET_HAG), NS, ru.sheetFlat) : null;
  let vsel = sel;
  const onSheet = [], sheetD = [], colAcc = new Float64Array(3 * NS * NS);  // per column: returns, sum and sum of squares of h
  if (sheet) {
    const rest = [];
    for (const i of sel) {
      const kc = Math.min(NS - 1, Math.floor(w[i] / SHEET_COL)) * NS + Math.min(NS - 1, Math.floor(u[i] / SHEET_COL)), p = sheet[kc];
      const d = p && (u[i] - p.mu[0]) * p.V[0] + (hh[i] - p.mu[1]) * p.V[3] + (w[i] - p.mu[2]) * p.V[6];
      if (!p || Math.abs(d) > SHEET_NEAR) { rest.push(i); continue; }
      onSheet.push(i, kc); sheetD.push(d);
      colAcc[3 * kc]++; colAcc[3 * kc + 1] += hh[i]; colAcc[3 * kc + 2] += hh[i] * hh[i];
    }
    vsel = Uint32Array.from(rest);
  }
  const nSheet = sheetD.length;
  // splat size per sheet column: 0.6 of the returns' spacing, over the column's width and its returns' height range
  const sheetSig = kc => {
    const m = colAcc[3 * kc], mh = colAcc[3 * kc + 1] / m, span = Math.sqrt(12 * Math.max(0, colAcc[3 * kc + 2] / m - mh * mh));
    return Math.min(1, Math.max(0.1, 0.6 * Math.sqrt(SHEET_COL * Math.max(span, SHEET_COL) / m)));
  };

  const vox = vsel.length ? voxelMoments(u, hh, w, vsel, C, V, minPts) : {cnt: []};
  const nVox = vox.cnt.length;

  // walls: under the edges of raised, planar surfaces (roofs), down to the lower neighbor. Only from real
  // returns: over water most cells have none and take the nearest top (a cable's, a deck's), which makes
  // flat plateaus out of nothing. A roof hides what is under it, so a raised cell where many returns came
  // from well below its top (the deck under a cable, the ground under a canopy) is not one; a few do
  // anyway on real roofs, off facades seen at an angle, eaves and branches.
  const roof = new Uint8Array(N), lo = Math.round(M / R), hi = lo + Math.round(C / R);
  for (let r = Math.max(1, lo - 1); r < Math.min(G - 1, hi + 1); r++) for (let c = Math.max(1, lo - 1); c < Math.min(G - 1, hi + 1); c++) {
    const k = r * G + c, f = flags[k];
    if (!(f & HIT) || f & ON_BRIDGE || dsm[k] - dtm[k] < ROOF_STEP || under[k] > UNDER) continue;
    if (f & ON_BUILDING) { roof[k] = 1; continue; }
    let a = 0, gx = 0, gz = 0, hits = 0;
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) hits += flags[k + dr * G + dc] & HIT;
    if (hits < 6) continue;
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) { const v = dsm[k + dr * G + dc]; a += v; gx += v * dc; gz += v * dr; }
    a /= 9; gx /= 6; gz /= 6;
    let e2 = 0;
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) { const d = dsm[k + dr * G + dc] - a - gx * dc - gz * dr; e2 += d * d; }
    if (e2 / 9 < ROOF_ROUGH * ROOF_ROUGH) roof[k] = 1;
  }
  // no roof is a lone cell (a cable cell where no return came from the deck beneath)
  const core = roof.slice();
  for (let r = lo; r < hi; r++) for (let c = lo; c < hi; c++) {
    const k = r * G + c;
    if (core[k] && core[k - 1] + core[k + 1] + core[k - G] + core[k + G] < 2) roof[k] = 0;
  }
  // a 3 x 3 window at a roof's edge straddles the drop: grow roofs by a cell over raised ground
  const grown = roof.slice();
  for (let r = Math.max(1, lo - 1); r < Math.min(G - 1, hi + 1); r++) for (let c = Math.max(1, lo - 1); c < Math.min(G - 1, hi + 1); c++) {
    const k = r * G + c;
    if (!roof[k] && flags[k] & HIT && dsm[k] - dtm[k] >= ROOF_STEP && (roof[k - 1] || roof[k + 1] || roof[k - G] || roof[k + G])) grown[k] = 1;
  }
  roof.set(grown);
  // walls only carry the roof's color, so tall stacks of small splats buy nothing
  const sp = Math.max(2 * R, 1.5 * V), walls = [];  // per wall: cell, step to the neighbor (dc, dr), bottom, top

  // walls along building outlines: an edge moves across itself to where the LiDAR's roof drops off (outlines
  // are often traced a few m off), staying straight, and gets a wall wherever the drop is there; the stepped
  // curtains near it go. An edge where the LiDAR sees no roof drop (an empty lot, a newer building, a tree)
  // gets nothing.
  const covered = new Uint8Array(N), lines = [];  // per wall sample: x, z, edge direction (ex, ez), width, bottom, top, color x, z
  if (ru.outlines && edges) {
    const dsmAt = (x, z) => {  // bilinear between cell centers
      const fc = Math.min(G - 1.001, Math.max(0, (x + off) / R - 0.5)), fr = Math.min(G - 1.001, Math.max(0, (z + off) / R - 0.5));
      const c = fc | 0, r = fr | 0, tc = fc - c, tr = fr - r, k = r * G + c;
      return (dsm[k] * (1 - tc) + dsm[k + 1] * tc) * (1 - tr) + (dsm[k + G] * (1 - tc) + dsm[k + G + 1] * tc) * tr;
    };
    const cellAt = (x, z) => {
      const c = Math.floor((x + off) / R), r = Math.floor((z + off) / R);
      return c < 0 || r < 0 || c >= G || r >= G ? -1 : r * G + c;
    };
    const lim = C / 2 + M - SNAP - 2 * R, ts = [], tries = [0];  // offsets to try, nearest first
    for (let t = R / 4; t <= SNAP; t += R / 4) tries.push(t, -t);
    for (let e = 0; e < edges.length; e += 4) {
      const ax = edges[e], az = edges[e + 1], L = Math.hypot(edges[e + 2] - ax, edges[e + 3] - az);
      if (L < R) continue;
      const ex = (edges[e + 2] - ax) / L, ez = (edges[e + 3] - az) / L, nx = -ez, nz = ex, m = Math.round(L / R), ds = L / m;
      ts.length = 0;
      let tried = 0;
      for (let i = 0; i < m; i++) {
        const px = ax + (i + 0.5) * ds * ex, pz = az + (i + 0.5) * ds * ez;
        if (Math.abs(px) > lim || Math.abs(pz) > lim) continue;
        tried++;
        let best = 0, bt = 0;
        for (const t of tries) {
          const d = dsmAt(px + (t + R / 2) * nx, pz + (t + R / 2) * nz) - dsmAt(px + (t - R / 2) * nx, pz + (t - R / 2) * nz);
          if (Math.abs(d) > Math.abs(best)) { best = d; bt = t; }
        }
        if (Math.abs(best) >= ROOF_STEP) ts.push(bt);
      }
      if (!tried || ts.length < OUTLINE_HIT * tried) continue;
      ts.sort((a, b) => a - b);
      const t0 = ts[ts.length >> 1];
      for (let i = 0; i < m; i++) {
        const qx = ax + (i + 0.5) * ds * ex + t0 * nx, qz = az + (i + 0.5) * ds * ez + t0 * nz;
        if (qx < -C / 2 || qx >= C / 2 || qz < -C / 2 || qz >= C / 2) continue;  // the neighbor chunk's
        const s = dsmAt(qx + R * nx, qz + R * nz) >= dsmAt(qx - R * nx, qz - R * nz) ? 1 : -1;  // which side is the roof
        const kr = cellAt(qx + s * R * nx, qz + s * R * nz), kf = cellAt(qx - 1.5 * s * R * nx, qz - 1.5 * s * R * nz);
        if (kr < 0 || kf < 0 || !roof[kr]) continue;
        const top = dsm[kr], bot = Math.max(dsm[kf], dtm[kr]);
        if (top - bot < ROOF_STEP) continue;
        lines.push(qx, qz, ex, ez, ds, bot, top, qx + 1.5 * s * R * nx, qz + 1.5 * s * R * nz);
        const kq = cellAt(qx, qz);
        covered[kr] = 1;
        if (kq >= 0) for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) covered[kq + dr * G + dc] = 1;
      }
    }
  }
  let nOutline = 0;
  for (let t = 0; t < lines.length; t += 9) nOutline += Math.max(1, Math.round((lines[t + 6] - lines[t + 5]) / sp));

  // the foot of a wall, next to the edge or a cell further out at a few returns per m²: ground, or a lower
  // roof. Unclassified returns at ground level (water the survey left unclassified) are neither; with no
  // ground class in the survey at all, any return will do.
  const footing = k => flags[k] & HIT && !(flags[k] & WET) && (!hasGround || flags[k] & GROUND || dsm[k] - dtm[k] >= ROOF_STEP);
  for (let r = lo; r < hi; r++) for (let c = lo; c < hi; c++) {
    const k = r * G + c;
    if (!roof[k] || covered[k]) continue;
    for (const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nb = k + dr * G + dc, nb2 = nb + dr * G + dc, foot = footing(nb) ? nb : footing(nb2) ? nb2 : -1;
      if (foot < 0) continue;
      if (dsm[foot] < dsm[k] - ROOF_STEP) walls.push(k, dc, dr, Math.max(dsm[foot], dtm[k]), dsm[k]);
    }
  }
  let nWall = nOutline;  // outline walls are walls too, packed after the curtains
  for (let t = 0; t < walls.length; t += 5) nWall += Math.max(1, Math.round((walls[t + 4] - walls[t + 3]) / sp));

  const cap = Math.ceil(Math.max(1, nVox + nWall + nSheet) / 2048) * 2048;  // Spark textures are 2048 splats wide
  const packed = new Uint32Array(cap * 4), ev = new Float64Array(3), E9 = new Float64Array(9), q = new Float64Array(4), rgb = [0, 0, 0];
  let s = 0;
  for (let v = 0; v < nVox; v++) {
    const E = vox.edge[v], x = vox.mu[3 * v] - C / 2, yy = vox.mu[3 * v + 1] + h0, z = vox.mu[3 * v + 2] - C / 2, c6 = 6 * v;
    eig3(vox.cov[c6], vox.cov[c6 + 1], vox.cov[c6 + 2], vox.cov[c6 + 3], vox.cov[c6 + 4], vox.cov[c6 + 5], ev, E9);
    quatOf(E9, q);
    const sig = k => Math.min(0.6 * E, Math.max(0.03, Math.sqrt(Math.max(0, ev[k]))));
    const k = Math.min(G - 1, Math.max(0, Math.floor((z + off) / R))) * G + Math.min(G - 1, Math.max(0, Math.floor((x + off) / R)));
    color(x, z, E, rgb);
    const below = Math.min(1, Math.max(0, (dsm[k] - yy) / 8));  // darker under canopy or an overhang
    const planar = 1 - ev[0] / Math.max(ev[1], 1e-9), wall = (1 - Math.abs(E9[3])) * planar;  // E9[3]: the normal's up part
    const f = (1 - ru.shadeUnder * below) * (1 - ru.shadeSteep * wall), a = 255 * Math.min(0.97, Math.max(ru.minAlpha, 1 - Math.exp(-vox.cnt[v] / 3)));
    pack(packed, s++, x, yy - yb, z, sig(0), sig(1), sig(2), q[0], q[1], q[2], q[3], a, rgb[0] * f, rgb[1] * f, rgb[2] * f);
  }
  for (let t = 0; t < walls.length; t += 5) {
    const k = walls[t], dc = walls[t + 1], dr = walls[t + 2], bot = walls[t + 3], top = walls[t + 4];
    const cxk = (k % G + 0.5) * R - off, czk = (Math.floor(k / G) + 0.5) * R - off;
    const m = Math.max(1, Math.round((top - bot) / sp)), step = (top - bot) / m, sa = 0.6 * R, sv = 0.6 * step, sn = 0.04;
    color(cxk, czk, R, rgb);
    for (let i = 0; i < m; i++) {
      pack(packed, s++, cxk + dc * R / 2, bot + (i + 0.5) * step - yb, czk + dr * R / 2,
           dc ? sn : sa, sv, dc ? sa : sn, 0, 0, 0, 1, 230, rgb[0] * 0.6, rgb[1] * 0.6, rgb[2] * 0.6);
    }
  }
  for (let t = 0; t < lines.length; t += 9) {  // each a thin column of splats along its edge (a turn about y)
    const ex = lines[t + 2], ez = lines[t + 3], bot = lines[t + 5], top = lines[t + 6], half = Math.atan2(-ez, ex) / 2;
    const m = Math.max(1, Math.round((top - bot) / sp)), step = (top - bot) / m;
    color(lines[t + 7], lines[t + 8], R, rgb);
    for (let i = 0; i < m; i++) {
      pack(packed, s++, lines[t], bot + (i + 0.5) * step - yb, lines[t + 1], 0.6 * lines[t + 4], 0.6 * step, 0.04,
           0, Math.sin(half), 0, Math.cos(half), 230, rgb[0] * 0.6, rgb[1] * 0.6, rgb[2] * 0.6);
    }
  }
  for (let t = 0; t < nSheet; t++) {  // each sheet return, moved onto its plane
    const i = onSheet[2 * t], kc = onSheet[2 * t + 1], P = sheet[kc].V, d = sheetD[t], sg = sheetSig(kc);
    const x = u[i] - d * P[0] - C / 2, yy = hh[i] - d * P[3] + h0, z = w[i] - d * P[6] - C / 2;
    quatOf(P, q);
    color(x, z, 2 * sg, rgb);
    for (let c = 0; c < 3; c++) { const v = rgb[c] * (1 - ru.shadeSteep); rgb[c] = v + (235 - v) * ru.sheetTint; }
    pack(packed, s++, x, yy - yb, z, 0.04, sg, sg, q[0], q[1], q[2], q[3], 235, rgb[0], rgb[1], rgb[2]);
  }

  const aux = terrainAux(dtm, G, C, M, R, k => (roof[k] ? 0 : Math.min(1, Math.max(0, (dsm[k] - dtm[k] - 1.5) / 2))));
  let ytop = -Infinity;
  for (let k = 0; k < N; k++) if (dsm[k] > ytop) ytop = dsm[k];
  return {
    packed, count: s, nVox, nWall, nOutline, nSheet, verts, aux, yb, empty, hasGround, points: n, added,
    yMin: empty ? 0 : ylo - 1, yMax: empty ? 0 : ytop,
    transfer: [packed.buffer, verts.buffer, aux.buffer],
  };
}

globalThis.SplatFit = {RULES, fitChunk, fitTerrain, sheetColumns, pack, encodeQuat, toHalf, eig3, quatOf, sortByKey, nearestFill, boxFilter, surfaces, voxelMoments};
})();
