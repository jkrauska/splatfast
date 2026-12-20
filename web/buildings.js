/* Building outlines for the "outlines" splat rule: Overture Maps' buildings PMTiles (vector tiles in one
 * file on a public, CORS-enabled bucket, read by range requests), the building layer at zoom 14, where a
 * tile is about 2 km across. Each ring edge comes out once, as a segment in the scene frame.
 */
import { PMTiles } from 'pmtiles';
import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';

export const OVERTURE = '2026-12-16.0';  // release; Overture drops old ones after a few months
const archive = new PMTiles(`https://overturemaps-extras-us-west-2.s3.us-west-2.amazonaws.com/tiles/${OVERTURE}/buildings.pmtiles`);
const Z = 14, MERC = 20037508.342789244, SIDE = 2 * MERC / 2 ** Z;

/** Segment a-b clipped to [0, E] x [0, E] (Liang-Barsky), or null. */
function clip(ax, ay, bx, by, E) {
  let t0 = 0, t1 = 1;
  const dx = bx - ax, dy = by - ay;
  for (const [p, q] of [[-dx, ax], [dx, E - ax], [-dy, ay], [dy, E - ay]]) {
    if (p === 0) { if (q < 0) return null; continue; }
    const r = q / p;
    if (p < 0) { if (r > t1) return null; if (r > t0) t0 = r; } else { if (r < t0) return null; if (r < t1) t1 = r; }
  }
  return [ax + t0 * dx, ay + t0 * dy, ax + t1 * dx, ay + t1 * dy];
}

const tiles = new Map();  // `${x}/${y}` -> promise of Web Mercator segments (x0 y0 x1 y1) in that z14 tile
/** A z14 tile's building edges, each once: clipped to the tile itself (its buffer repeats the neighbors'),
 *  and a wall two buildings share (row houses) kept once. */
function tileEdges(x, y) {
  const key = `${x}/${y}`;
  if (!tiles.has(key)) tiles.set(key, archive.getZxy(Z, x, y).then(r => {
    const layer = r && new VectorTile(new PbfReader(new Uint8Array(r.data))).layers.building, out = [], seen = new Set();
    for (let f = 0; f < (layer?.length || 0); f++) {
      const ft = layer.feature(f), E = layer.extent;
      if (ft.type !== 3 || ft.properties.is_underground === true) continue;
      for (const ring of ft.loadGeometry()) for (let i = 1; i < ring.length; i++) {
        const a = ring[i - 1], b = ring[i], fwd = a.x < b.x || (a.x === b.x && a.y < b.y);
        const k = fwd ? `${a.x},${a.y},${b.x},${b.y}` : `${b.x},${b.y},${a.x},${a.y}`;
        if (seen.has(k)) continue;
        seen.add(k);
        const c = clip(a.x, a.y, b.x, b.y, E);
        if (c) out.push(-MERC + (x + c[0] / E) * SIDE, MERC - (y + c[1] / E) * SIDE, -MERC + (x + c[2] / E) * SIDE, MERC - (y + c[3] / E) * SIDE);
      }
    }
    return Float64Array.from(out);
  }));
  return tiles.get(key);
}

/** Building edges touching a Web Mercator box [X0, Y0, X1, Y1], as scene-frame segments (x0 z0 x1 z1),
 *  and how many z14 tiles that took. */
export async function buildingEdges([X0, Y0, X1, Y1], frame) {
  const tx = X => Math.floor((X + MERC) / SIDE), ty = Y => Math.floor((MERC - Y) / SIDE), want = [];
  for (let x = tx(X0); x <= tx(X1); x++) for (let y = ty(Y1); y <= ty(Y0); y++) want.push(tileEdges(x, y));
  const out = [];
  for (const segs of await Promise.all(want)) {
    for (let i = 0; i < segs.length; i += 4) {
      const [ax, ay, bx, by] = [segs[i], segs[i + 1], segs[i + 2], segs[i + 3]];
      if (Math.max(ax, bx) < X0 || Math.min(ax, bx) > X1 || Math.max(ay, by) < Y0 || Math.min(ay, by) > Y1) continue;
      out.push((ax - frame.X0) * frame.k, (frame.Y0 - ay) * frame.k, (bx - frame.X0) * frame.k, (frame.Y0 - by) * frame.k);
    }
  }
  return {edges: Float32Array.from(out), tiles: want.length};
}
