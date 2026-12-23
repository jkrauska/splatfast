import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

vm.runInThisContext(readFileSync(new URL('../web/fit.js', import.meta.url), 'utf8'));
const F = globalThis.SplatFit;

// Spark's decoders (spark.module.js fromHalf, decodeQuatOctXy88R8), to check our encoding against
const fromHalf = h => {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, f = h & 1023;
  return e === 0 ? s * f * 2 ** -24 : s * (1 + f / 1024) * 2 ** (e - 15);
};
function decodeQuat(enc) {
  let fx = ((enc & 255) / 255 - 0.5) * 2, fy = (((enc >>> 8) & 255) / 255 - 0.5) * 2;
  const fz = 1 - (Math.abs(fx) + Math.abs(fy)), t = Math.max(-fz, 0);
  fx += fx >= 0 ? -t : t; fy += fy >= 0 ? -t : t;
  const l = Math.hypot(fx, fy, fz), half = ((enc >>> 16) & 255) / 255 * Math.PI * 0.5;
  return [fx / l * Math.sin(half), fy / l * Math.sin(half), fz / l * Math.sin(half), Math.cos(half)];
}
const unpack = (a, i) => {
  const o = 4 * i, q = ((a[o + 2] >>> 16) & 0xffff) | ((a[o + 3] >>> 24) << 16);
  const sc = b => Math.exp((b - 1) / (254 / 21) - 12);
  return {
    rgba: [a[o] & 255, (a[o] >>> 8) & 255, (a[o] >>> 16) & 255, a[o] >>> 24],
    pos: [fromHalf(a[o + 1] & 0xffff), fromHalf(a[o + 1] >>> 16), fromHalf(a[o + 2] & 0xffff)],
    scale: [sc(a[o + 3] & 255), sc((a[o + 3] >>> 8) & 255), sc((a[o + 3] >>> 16) & 255)],
    quat: decodeQuat(q),
  };
};
const rotate = ([x, y, z, w], [vx, vy, vz]) => {  // q v q*
  const tx = 2 * (y * vz - z * vy), ty = 2 * (z * vx - x * vz), tz = 2 * (x * vy - y * vx);
  return [vx + w * tx + y * tz - z * ty, vy + w * ty + z * tx - x * tz, vz + w * tz + x * ty - y * tx];
};
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

test('packed splats decode the way Spark reads them', () => {
  const a = new Uint32Array(4), q = [0.2, -0.5, 0.3, 0.79], l = Math.hypot(...q);
  F.pack(a, 0, 12.5, -3.25, 100.75, 0.04, 0.3, 1.2, ...q.map(v => v / l), 200, 10, 128, 250);
  const s = unpack(a, 0);
  assert.deepEqual(s.rgba, [10, 128, 250, 200]);
  s.pos.forEach((v, i) => assert.ok(Math.abs(v - [12.5, -3.25, 100.75][i]) < 0.05));
  s.scale.forEach((v, i) => assert.ok(Math.abs(Math.log(v / [0.04, 0.3, 1.2][i])) < 0.05));
  for (const axis of [[1, 0, 0], [0, 1, 0], [0, 0, 1]]) {
    assert.ok(dot(rotate(s.quat, axis), rotate(q.map(v => v / l), axis)) > 0.99);
  }
});

test('eigenvectors of a covariance, as a rotation whose first axis is the thinnest', () => {
  const w = new Float64Array(3), V = new Float64Array(9), q = new Float64Array(4);
  const n = [0.3, 0.8, -0.52].map(v => v / Math.hypot(0.3, 0.8, -0.52));  // a disc with this normal
  const cov = (i, j) => 0.25 * ((i === j) - n[i] * n[j]) + 1e-4 * n[i] * n[j];
  F.eig3(cov(0, 0), cov(0, 1), cov(0, 2), cov(1, 1), cov(1, 2), cov(2, 2), w, V);
  assert.ok(Math.abs(w[0] - 1e-4) < 1e-9 && Math.abs(w[1] - 0.25) < 1e-9 && Math.abs(w[2] - 0.25) < 1e-9);
  F.quatOf(V, q);
  assert.ok(Math.abs(dot(rotate([...q], [1, 0, 0]), n)) > 0.9999);
});

test('radix sort orders indices by key, stably', () => {
  const keys = Uint32Array.from([5, 4294967295, 0, 5, 70000, 1]);
  const idx = F.sortByKey(keys);
  assert.deepEqual([...idx], [2, 5, 0, 3, 4, 1]);
  assert.deepEqual([...keys], [0, 1, 5, 5, 70000, 4294967295]);
});

test('sparse voxels fall back to coarser ones', () => {
  const u = Float32Array.from([0.1, 0.9, 1.1, 1.6]), h = Float32Array.from([0.1, 0.2, 0.4, 0.3]), w = Float32Array.from([0.1, 0.3, 0.2, 0.6]);
  const v = F.voxelMoments(u, h, w, Uint32Array.from([0, 1, 2, 3]), 10, 1, 3);
  assert.deepEqual([...v.cnt], [4]);
  assert.deepEqual([...v.edge], [2]);
  assert.ok(Math.abs(v.mu[0] - 0.925) < 1e-6 && Math.abs(v.mu[1] - 0.25) < 1e-6 && Math.abs(v.mu[2] - 0.3) < 1e-6);
});

/** Returns on a sloped ground with a flat-roofed 20 x 20 x 10 m building centered at (20, 30). */
function scene(cx, cz, C, M, density = 4, seed = 1) {
  let s = seed;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  const x = [], y = [], z = [], cls = [];
  const ground = (px) => 100 + 0.05 * (px - cx);
  const half = C / 2 + M, n = Math.round((2 * half) ** 2 * density);
  for (let i = 0; i < n; i++) {
    const px = cx - half + rnd() * 2 * half, pz = cz - half + rnd() * 2 * half;
    const inB = Math.abs(px - cx - 20) < 10 && Math.abs(pz - cz - 30) < 10;
    x.push(px); z.push(pz); y.push(inB ? ground(cx + 20) + 10 : ground(px)); cls.push(inB ? 1 : 2);
  }
  return {tag: 0, x: Float32Array.from(x), y: Float32Array.from(y), z: Float32Array.from(z), cls: Uint8Array.from(cls)};
}

test('a chunk: ground under the terrain mesh, a roof of flat splats, walls down its sides', () => {
  const C = 100, M = 8, R = 1, cx = 500, cz = -300;
  const r = F.fitChunk({parts: [scene(cx, cz, C, M)], cx, cz, C, M, R, V: 0.5, img: null});
  const nv = C / R + 1;
  assert.equal(r.verts.length, nv * nv);
  const west = r.verts[50 * nv], east = r.verts[50 * nv + nv - 1];
  assert.ok(Math.abs(west - (100 - 0.05 * 50)) < 0.15 && Math.abs(east - (100 + 0.05 * 50)) < 0.15, `${west} ${east}`);
  assert.ok(r.nVox > 300 && r.nWall > 50, `${r.nVox} voxels, ${r.nWall} wall splats`);
  assert.equal(r.count, r.nVox + r.nWall);
  assert.equal(r.packed.length % (2048 * 4), 0);
  for (let i = 0; i < r.nVox; i += 37) {  // roof splats: on the roof, lying flat
    const s = unpack(r.packed, i);
    assert.ok(Math.abs(s.pos[0] - 20) <= 10.5 && Math.abs(s.pos[2] - 30) <= 10.5, `x ${s.pos[0]} z ${s.pos[2]}`);
    assert.ok(Math.abs(s.pos[1] + r.yb - (101 + 10)) < 0.3);
    assert.ok(Math.abs(rotate(s.quat, [1, 0, 0])[1]) > 0.95);
  }
  for (let i = r.nVox; i < r.count; i += 11) {  // walls: on the footprint's edge, between ground and roof
    const s = unpack(r.packed, i), ex = Math.abs(s.pos[0] - 20), ez = Math.abs(s.pos[2] - 30), y = s.pos[1] + r.yb;
    assert.ok(Math.abs(Math.max(ex, ez) - 10) < 1.1, `wall at ${s.pos}`);
    assert.ok(y > 100 && y < 111.5);
  }
});

test('outlines: a wall along each edge, moved onto the LiDAR\'s roof edge; none on an empty lot', () => {
  const C = 100, M = 8, R = 1, cx = 500, cz = -300, parts = () => [scene(cx, cz, C, M)];
  const ring = (x0, z0, x1, z1) => [x0, z0, x1, z0, x1, z0, x1, z1, x1, z1, x0, z1, x0, z1, x0, z0];
  // the building's outline traced 1.5 m east of it, and an outline on an empty lot
  const edges = Float32Array.from([...ring(11.5, 20, 31.5, 40), ...ring(-30, -30, -20, -20)]);
  const plain = F.fitChunk({parts: parts(), cx, cz, C, M, R, V: 0.5, img: null});
  assert.equal(F.fitChunk({parts: parts(), cx, cz, C, M, R, V: 0.5, img: null, edges}).nWall, plain.nWall, 'rule off: outlines ignored');
  const r = F.fitChunk({parts: parts(), cx, cz, C, M, R, V: 0.5, img: null, edges, rules: {outlines: true}});
  assert.ok(r.nOutline > 0.8 * plain.nWall, `${r.nOutline} outline splats vs ${plain.nWall} curtain splats`);
  assert.ok(r.nWall - r.nOutline < 0.1 * plain.nWall, `${r.nWall - r.nOutline} curtain splats left`);
  assert.equal(r.count, r.nVox + r.nWall);
  for (let i = r.nVox + r.nWall - r.nOutline; i < r.count; i++) {
    const s = unpack(r.packed, i), [x, , z] = s.pos, y = s.pos[1] + r.yb;
    const ew = Math.min(Math.abs(x - 10), Math.abs(x - 30)) < 0.3 && z > 19.5 && z < 40.5;
    const ns = Math.min(Math.abs(z - 20), Math.abs(z - 40)) < 0.3 && x > 9.5 && x < 30.5;
    assert.ok(ew || ns, `outline splat off the building's walls at ${x.toFixed(2)}, ${z.toFixed(2)}`);
    assert.ok(y > 100 && y < 111.5, `at height ${y}`);
    const along = rotate(s.quat, [1, 0, 0]);  // first axis along the wall
    assert.ok(Math.abs(ew ? along[2] : along[0]) > 0.99, `along the wall: ${along}`);
  }
});

test('a bridge over water hangs no walls, under its deck or off its cables', () => {
  const C = 100, M = 8, R = 1, cx = 0, cz = 0, half = C / 2 + M;
  let seed = 3;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  const x = [], y = [], z = [], cls = [], add = (px, py, pz, c) => { x.push(px); y.push(py); z.push(pz); cls.push(c); };
  // water swallows most pulses: a few returns per 20 m² at sea level
  for (let i = 0; i < (2 * half) ** 2 * 0.05; i++) add(-half + rnd() * 2 * half, 0, -half + rnd() * 2 * half, 9);
  // a 30 m wide deck along x, 67 m up, unclassified as most surveys leave it
  for (let i = 0; i < 2 * half * 30 * 4; i++) add(-half + rnd() * 2 * half, 67, -15 + rnd() * 30, 1);
  // two main cables over its edges, sagging from 150 m to 70 m: sparse here, dense (a smooth 3 m band) there
  for (const side of [-12, 12]) for (let px = -half; px < half; px += 2) add(px + rnd(), 70 + 80 * (px / half) ** 2, side + 0.3 * rnd(), 1);
  for (let px = -half; px < half; px += 0.1) add(px, 70 + 80 * (px / half) ** 2, 12 - 1.5 + 3 * rnd(), 1);
  const part = {tag: 0, x: Float32Array.from(x), y: Float32Array.from(y), z: Float32Array.from(z), cls: Uint8Array.from(cls)};
  const r = F.fitChunk({parts: [part], cx, cz, C, M, R, V: 0.5, img: null});
  assert.ok(r.nVox > 300, `${r.nVox} voxels`);
  assert.equal(r.nWall, 0);
});

test('solid sheets: a sparse vertical sign gets opaque splats along its face, its gaps stay open, a tree beside it gets none', () => {
  const C = 100, M = 8, R = 1, cx = 0, cz = 0, half = C / 2 + M;
  let seed = 5;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  const x = [], y = [], z = [], cls = [], add = (px, py, pz, c) => { x.push(px); y.push(py); z.push(pz); cls.push(c); };
  for (let i = 0; i < (2 * half) ** 2 * 4; i++) add(-half + rnd() * 2 * half, 100, -half + rnd() * 2 * half, 2);
  // a sign facing south from 3 m up: two 8 m wide, 14 m tall letters 4 m apart, hit 2.5 times per m² as
  // overhead scans hit faces
  let signReturns = 0;
  for (const x0 of [-10, 2]) for (let i = 0; i < 8 * 14 * 2.5; i++, signReturns++) add(x0 + rnd() * 8, 103 + rnd() * 14, 0.15 * (rnd() - 0.5), 1);
  // a 10 m tree crown at (30, 20)
  for (let i = 0; i < 800; i++) {
    const [a, b, c] = [rnd() - 0.5, rnd() - 0.5, rnd() - 0.5].map(v => v * 10);
    if (a * a + b * b + c * c < 25) add(30 + a, 108 + b, 20 + c, 1);
  }
  const part = () => ({tag: 0, x: Float32Array.from(x), y: Float32Array.from(y), z: Float32Array.from(z), cls: Uint8Array.from(cls)});
  assert.equal(F.fitChunk({parts: [part()], cx, cz, C, M, R, V: 0.7, img: null}).nSheet, 0);
  const r = F.fitChunk({parts: [part()], cx, cz, C, M, R, V: 0.7, img: null, rules: {sheets: true}});
  assert.equal(r.count, r.nVox + r.nWall + r.nSheet);
  assert.ok(r.nSheet > 0.8 * signReturns, `${r.nSheet} of ${signReturns} sign returns on the sheet`);
  for (let i = r.nVox + r.nWall; i < r.count; i++) {
    const s = unpack(r.packed, i), ax = Math.abs(s.pos[0]);
    assert.ok(ax < 10.1 && Math.abs(s.pos[2]) < 0.2, `sheet splat off the sign at ${s.pos}`);
    assert.ok(ax > 1.9, `sheet splat in the gap between the letters at ${s.pos}`);
    assert.ok(Math.abs(rotate(s.quat, [1, 0, 0])[2]) > 0.95, 'thin across the face');
    assert.ok(s.scale[1] > 0.15 && s.scale[1] < 0.6 && s.scale[2] < 0.6, `about the returns' spacing along it: ${s.scale}`);
    assert.equal(s.rgba[3], 235);
  }
  let voxOnSign = 0;
  for (let i = 0; i < r.nVox; i++) { const s = unpack(r.packed, i); if (Math.abs(s.pos[0]) < 11 && Math.abs(s.pos[2]) < 1.5) voxOnSign++; }
  assert.ok(voxOnSign < 0.1 * r.nSheet, `${voxOnSign} voxel splats left on the sign`);
});

test('a second survey fills the main one\'s gaps and adds what it missed up high, nothing else', () => {
  const C = 100, M = 8, R = 1, cx = 0, cz = 0;
  const main = scene(cx, cz, C, M, 3, 1), keep = [];
  for (let i = 0; i < main.cls.length; i++) if (main.x[i] < 30) keep.push(i);  // the main survey stops at x = 30
  const cut = {tag: 0, x: main.x.filter((_, i) => main.x[i] < 30), y: main.y.filter((_, i) => main.x[i] < 30),
               z: main.z.filter((_, i) => main.x[i] < 30), cls: main.cls.filter((_, i) => main.x[i] < 30)};
  const other = {...scene(cx, cz, C, M, 1, 7), tag: 1};
  // and a 60 m mast at (-30, -30) only the other survey saw
  const mast = {tag: 1, x: new Float32Array(400).fill(-30), z: new Float32Array(400).fill(-30),
                y: Float32Array.from({length: 400}, (_, i) => 100 - 1.5 + 0.15 * i), cls: new Uint8Array(400).fill(1)};
  const r = F.fitChunk({parts: [cut, other, mast], cx, cz, C, M, R, V: 0.5, img: null});
  const nv = C / R + 1;
  assert.ok(Math.abs(r.verts[50 * nv + 90] - (100 + 0.05 * 40)) < 0.2, 'ground east of the gap comes from the other survey');
  let mastTop = 0;
  for (let i = 0; i < r.nVox; i++) {
    const s = unpack(r.packed, i);
    if (Math.abs(s.pos[0] + 30) < 1 && Math.abs(s.pos[2] + 30) < 1) mastTop = Math.max(mastTop, s.pos[1] + r.yb);
  }
  assert.ok(mastTop > 150, `mast reaches ${mastTop}`);
});

test('bare ground from an elevation model: on the slope, chunks meet, holes filled, no splats', () => {
  const C = 100, M = 8, R = 1, G = C + 2 * M, nv = C + 1, h = (x, z) => 1000 + 0.8 * x - 0.3 * z;
  const chunk = (x0, hole) => F.fitTerrain({C, M, R, grid: Float32Array.from({length: G * G}, (_, k) => {
    const c = k % G, r = Math.floor(k / G);
    return hole && Math.hypot(c - 50, r - 50) < 3 ? NaN : h(x0 - M + c + 0.5, r - M + 0.5);
  })});
  const a = chunk(0, true), b = chunk(100, false);
  assert.equal(a.count, 0);
  assert.ok(!a.empty && a.hasGround);
  for (let j = 0; j < nv; j += 10) {
    assert.ok(Math.abs(a.verts[j * nv + 100] - b.verts[j * nv]) < 1e-3, 'a seam');
    assert.ok(Math.abs(b.verts[j * nv + 30] - h(130, j)) < 1e-3, 'off the slope');
  }
  assert.ok(Math.abs(a.verts[42 * nv + 42] - h(42, 42)) < 5, 'the hole');
  assert.ok(a.aux.every((v, i) => i % 4 || v === 0), 'nothing hides bare ground');
  assert.ok(F.fitTerrain({C, M, R, grid: new Float32Array(G * G).fill(NaN)}).empty);
});
