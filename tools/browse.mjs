/* Drive splatfast in headless Chrome: load a place, print each tile's steps as they finish, then the
 * HUD stats and screenshots (checked for blank frames), and optionally check the controls.
 *
 *   node tools/browse.mjs PLACE [--size 1000] [--detail high] [--imagery auto]
 *        [--view x,dy,z,tx,tdy,tz]... [--interact] [--out shots] [--timeout 600] [--cold] [--port 8799]
 *
 * PLACE is a preset id, a place name, `lat,lon`, or a full splatfast URL. A view is camera and target in
 * scene meters (x east, z south, origin at the place), heights above the ground there. --interact checks
 * WASD, the ground clamp and loading a neighbor tile by clicking it. Exits 1 if a tile fails, a check
 * fails or it times out.
 *
 * The browser profile in .cache/chrome keeps the LiDAR cache between runs (Cache Storage is per origin,
 * hence the fixed port); --cold starts from an empty one. Drives the installed Google Chrome.
 */
import { parseArgs } from 'node:util';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { serve } from '../serve.mjs';

const {values: o, positionals: [place]} = parseArgs({allowPositionals: true, options: {
  size: {type: 'string'}, detail: {type: 'string'}, imagery: {type: 'string'},
  view: {type: 'string', multiple: true, default: []}, interact: {type: 'boolean', default: false},
  out: {type: 'string', default: 'shots'}, timeout: {type: 'string', default: '600'},
  cold: {type: 'boolean', default: false}, port: {type: 'string', default: '8799'},
}});
if (!place) {
  console.error('usage: node tools/browse.mjs PLACE [--size m] [--detail low|medium|high|max] [--imagery auto|naip|esri]\n'
    + '         [--view x,dy,z,tx,tdy,tz]... [--interact] [--out dir] [--timeout s] [--cold] [--port n]');
  process.exit(2);
}
const views = o.view.map(v => v.split(',').map(Number));
if (views.some(v => v.length !== 6 || !v.every(Number.isFinite))) throw new Error('--view takes x,dy,z,tx,tdy,tz');

let url = place, name = place.replace(/[^\w-]+/g, '-').replace(/^-|-$/g, '');
const server = /^https?:/.test(place) ? null : await serve(+o.port);
if (server) {
  const q = new URLSearchParams({q: place});
  for (const k of ['size', 'detail', 'imagery']) if (o[k]) q.set(k, o[k]);
  url = `http://127.0.0.1:${o.port}/?${q}`;
} else name = 'view';

const profile = o.cold ? mkdtempSync(join(tmpdir(), 'splatfast-chrome-')) : join(import.meta.dirname, '..', '.cache', 'chrome');
const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chrome', headless: true, viewport: {width: 1400, height: 900}, permissions: ['clipboard-read', 'clipboard-write'],
  args: ['--enable-gpu', '--ignore-gpu-blocklist', ...(process.platform === 'darwin' ? ['--use-angle=metal'] : [])],
});
const p = ctx.pages()[0] ?? await ctx.newPage();
p.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') console.log(`  console ${m.type()}: ${m.text().split('\n')[0]}`); });
p.on('pageerror', e => { failed = true; console.log(`  page error: ${e.message}`); });

const t0 = Date.now(), at = () => `[${((Date.now() - t0) / 1e3).toFixed(0)} s]`;
const secs = ms => `${(ms / 1e3).toFixed(ms < 10e3 ? 1 : 0)} s`;
const fmt = n => n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n);
let failed = false;

/** Every tile's state, or null before the app is up. */
const tiles = () => p.evaluate(() => {
  const app = globalThis.splatfast?.app;
  return app ? [...app.tiles.values()].map(t => ({key: t.key, status: t.status, steps: t.steps})) : null;
});

/** Log steps as they finish, and what is still running every 10 s, until no tile has an open step. */
const seen = new Set();
async function follow() {
  let beat = Date.now();
  for (;;) {
    const ts = await tiles();
    if (!ts) {
      const status = await p.evaluate(() => document.getElementById('status').innerText);
      if (status && !status.endsWith('…')) { console.log(at(), status); return false; }
    } else {
      for (const t of ts) for (const [i, s] of t.steps.entries()) {
        if (!s.t1 || seen.has(`${t.key}/${i}`)) continue;
        seen.add(`${t.key}/${i}`);
        console.log(`${at()} tile ${t.key} ${s.bad ? '✗' : '✓'} ${s.text}${s.bad ? '' : ` (${secs(s.t1 - s.t0)})`}`);
      }
      const open = ts.flatMap(t => t.steps.filter(s => !s.t1).map(s => `tile ${t.key} ◌ ${s.text}`));
      if (ts.length && !open.length) {
        for (const {key, status: s} of ts) {
          console.log(s.stage === 'done' && s.bare ? `tile ${key}: ready in ${secs(s.ms)} · bare ground only · ${s.cached}/${s.chunksTotal} chunks from the cache`
            : s.stage === 'done'
            ? `tile ${key}: ready in ${secs(s.ms)} · ${s.density.toFixed(1)} returns/m² · ${s.V} m voxels · ${fmt(s.points)} returns decoded → ${fmt(s.splats)} splats (${fmt(s.walls || 0)} on walls${s.outlines ? `, ${fmt(s.outlines)} of them on building outlines` : ''}, ${fmt(s.sheets || 0)} on sheets) · ${s.cached}/${s.chunksTotal} chunks from the cache`
            : `tile ${key}: ${s.stage}${s.error ? ` (${s.error})` : ''}`);
        }
        return ts.every(t => t.status.stage === 'done');
      }
      if (Date.now() - beat > 10e3) { beat = Date.now(); for (const l of open) console.log(at(), l); }
    }
    if (Date.now() - t0 > +o.timeout * 1e3) { console.log(at(), `timed out after ${o.timeout} s`); return false; }
    await p.waitForTimeout(1000);
  }
}

const stats = async () => (await p.evaluate(() => document.getElementById('stats').innerText)).replace(/\n/g, ' · ');

/** Screenshot, plus a 3 x 3 summary: share of empty sky and pixel-to-pixel detail per region. */
async function shot(file) {
  const png = await p.screenshot();
  writeFileSync(file, png);
  const regions = await p.evaluate(async src => {
    const im = new Image();
    im.src = src;
    await im.decode();
    const g = new OffscreenCanvas(im.width, im.height).getContext('2d');
    g.drawImage(im, 0, 0);
    const d = g.getImageData(0, 0, im.width, im.height).data, out = [];
    for (let gy = 0; gy < 3; gy++) for (let gx = 0; gx < 3; gx++) {
      let n = 0, sky = 0, det = 0;
      for (let y = Math.floor(gy * im.height / 3); y < (gy + 1) * im.height / 3; y += 2) {
        for (let x = Math.floor(gx * im.width / 3) + 1; x < (gx + 1) * im.width / 3; x += 2) {
          const i = (y * im.width + x) * 4;
          n++;
          if (Math.abs(d[i] - 0x9f) + Math.abs(d[i + 1] - 0xb6) + Math.abs(d[i + 2] - 0xc9) < 6) sky++;  // the scene background
          det += Math.abs(d[i] - d[i - 4]) + Math.abs(d[i + 1] - d[i - 3]);
        }
      }
      out.push({sky: sky / n, det: det / n});
    }
    return out;
  }, `data:image/png;base64,${png.toString('base64')}`);
  const rows = [0, 3, 6].map(r => regions.slice(r, r + 3));
  const blank = regions.every(r => r.sky > 0.95 || r.det < 0.5);
  console.log(`  ${file}: sky % ${rows.map(r => r.map(x => Math.round(100 * x.sky)).join(' ')).join(' / ')}`
    + ` · detail ${rows.map(r => r.map(x => x.det.toFixed(1)).join(' ')).join(' / ')}${blank ? ' · LOOKS BLANK' : ''}`);
  if (blank) failed = true;
}

function check(what, ok, detail) {
  console.log(`  ${ok ? 'PASS' : 'FAIL'} ${what}: ${detail}`);
  if (!ok) failed = true;
}

async function interact() {
  const cam = () => p.evaluate(() => {
    const s = globalThis.splatfast, c = s.camera.position;
    return {x: c.x, y: c.y, z: c.z, agl: c.y - (s.heightAt(c.x, c.z) ?? NaN)};
  });
  const hold = async (key, ms) => { await p.keyboard.down(key); await p.waitForTimeout(ms); await p.keyboard.up(key); };
  // 3 m up at the origin, looking north; at that height WASD moves at its 6 m/s floor
  await p.evaluate(() => { const s = globalThis.splatfast, h = s.heightAt(0, 0); s.view([0, h + 3, 0], [0, h + 3, -50]); });
  await p.mouse.move(700, 450);
  await p.waitForTimeout(300);
  let a = await cam();
  await hold('KeyW', 1000);
  let b = await cam();
  check('W moves forward (north)', a.z - b.z > 3 && a.z - b.z < 9 && Math.abs(b.x - a.x) < 0.5, `${(a.z - b.z).toFixed(1)} m north in 1 s`);
  a = b;
  await hold('KeyD', 1000);
  b = await cam();
  check('D strafes right (east)', b.x - a.x > 3 && b.x - a.x < 9 && Math.abs(b.z - a.z) < 0.5, `${(b.x - a.x).toFixed(1)} m east in 1 s`);
  await hold('KeyQ', 3000);
  b = await cam();
  check('Q stops at eye height above the ground', Math.abs(b.agl - 1.7) < 0.05, `${b.agl.toFixed(2)} m above the ground`);
  // right-click the ground off the chunk seams (a ray exactly along one can miss both edges);
  // the spot link reopens the scene centered there, from the same angle
  await p.evaluate(() => { const s = globalThis.splatfast, h = s.heightAt(90, 40); s.view([90, h + 200, 240], [90, h, 40]); });
  await p.waitForTimeout(500);
  await p.mouse.click(700, 450, {button: 'right'});
  const where = await p.evaluate(() => !document.getElementById('menu').hidden && document.getElementById('menu-where').textContent);
  check('right-click opens the share menu', !!where, where || 'no menu');
  if (where) {
    const before = await p.evaluate(() => { const s = globalThis.splatfast; return [s.camera.position.clone().sub(s.controls.target).toArray(), s.controls.target.y]; });
    await p.click('#menu [data-act=spot]');
    const link = await p.evaluate(() => navigator.clipboard.readText());
    const [lat, lon] = new URL(link).searchParams.get('at').split(',').map(Number), [mlat, mlon] = where.split(/[,·]/).map(Number);
    check('the spot link is at the clicked point', Math.abs(lat - mlat) < 1e-5 && Math.abs(lon - mlon) < 1e-5, link);
    const q = await ctx.newPage();
    await q.goto(link);
    await q.waitForFunction(() => globalThis.splatfast, null, {timeout: 60e3});
    const after = await q.evaluate(() => { const s = globalThis.splatfast; return [s.camera.position.clone().sub(s.controls.target).toArray(), s.controls.target.toArray()]; });
    const same = after[0].every((v, i) => Math.abs(v - before[0][i]) < 0.2), centered = Math.hypot(after[1][0], after[1][2]) < 0.1;
    check('opening it looks at that spot from the same angle', same && centered && Math.abs(after[1][1] - before[1]) < 1,
      `target ${after[1].map(v => v.toFixed(1))}, camera offset ${after[0].map(v => v.toFixed(1))} (was ${before[0].map(v => v.toFixed(1))})`);
    await q.close();
  }
  // from above, click the outline of the neighbor to the east
  await p.evaluate(() => { const s = globalThis.splatfast, h = s.heightAt(0, 0); s.view([0, h + 1.4 * s.app.S, 1.2 * s.app.S], [s.app.S / 2, h, 0]); });
  await p.waitForTimeout(1000);
  const xy = await p.evaluate(async () => {
    const s = globalThis.splatfast, THREE = await import('three');
    const v = new THREE.Vector3(s.app.S, s.app.tiles.get('0,0').ground, 0).project(s.camera);
    return [(v.x + 1) / 2 * innerWidth, (1 - v.y) / 2 * innerHeight];
  });
  await p.mouse.move(...xy);
  await p.waitForTimeout(300);
  check('neighbor outline shows a pointer', await p.evaluate(() => document.querySelector('canvas').style.cursor) === 'pointer', `at ${xy.map(Math.round)}`);
  await p.mouse.click(...xy);
  await p.waitForTimeout(500);
  const keys = (await tiles()).map(t => t.key);
  check('clicking it loads tile 1,0', keys.includes('1,0'), `tiles ${keys.join(' ')}`);
  if (keys.includes('1,0')) check('tile 1,0 builds', await follow(), 'see its steps above');
}

try {
  console.log(`${url}${o.cold ? ' (cold cache)' : ''}`);
  await p.goto(url);
  if (!(await follow())) failed = true;
  else {
    mkdirSync(o.out, {recursive: true});
    await p.waitForTimeout(3000);  // level of detail settles
    console.log(`stats: ${await stats()}`);
    await shot(join(o.out, `${name}.png`));
    for (const [i, v] of views.entries()) {
      await p.evaluate(([x, dy, z, tx, tdy, tz]) => {
        const s = globalThis.splatfast, h = (a, b) => s.heightAt(a, b) ?? s.controls.target.y;
        s.view([x, h(x, z) + dy, z], [tx, h(tx, tz) + tdy, tz]);
      }, v);
      await p.waitForTimeout(3500);
      console.log(`view ${i} (${v.join(',')}): ${await stats()}`);
      await shot(join(o.out, `${name}-${i}.png`));
    }
    if (o.interact) await interact();
    console.log(`url: ${p.url()}`);
  }
} finally {
  await ctx.close();
  server?.close();
  if (o.cold) rmSync(profile, {recursive: true, force: true});
}
process.exitCode = failed ? 1 : 0;
