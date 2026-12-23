import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { CSS2DRenderer } from 'three/addons/renderers/CSS2DRenderer.js';
import { SparkRenderer } from '@sparkjsdev/spark';
import { Pool } from './pool.js';
import { Tile, DETAIL, errText } from './tile.js';
import { PRESETS } from './presets.js';
import { geocode, parseCoords } from './sources.js';
import { lonLat, mercator } from './geo.js';
import { changedRules, fromParam, rulesParam, withSaved } from './rules.js';
import { Trails } from './trails.js';
import { advise, lighter, need, thisDevice } from './device.js';
import './fit.js';

const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const EYE = 1.7;  // m: the camera never goes lower than this above the ground
const fmt = n => n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n);
const esc = s => s.replace(/[&<>]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;'})[c]);
// ---------- where ----------
async function resolvePlace() {
  const q = params.get('q');
  if (params.has('at')) {
    const at = parseCoords(params.get('at'));
    if (!at) throw new Error(`this link's location, “${params.get('at')}”, isn't a latitude and longitude`);
    return {label: params.get('label') || `${at.lat.toFixed(5)}, ${at.lon.toFixed(5)}`, ...at};
  }
  const preset = PRESETS.find(p => p.id === (q || 'alamo-square') || p.label === q);
  if (preset) return preset;
  const c = parseCoords(q);
  if (c) return {label: `${c.lat.toFixed(5)}, ${c.lon.toFixed(5)}`, ...c};
  // a preset by part of its name, any case or accents: "old faithful", "haleakala"
  const norm = s => s.toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g, ' ').trim(), nq = norm(q);
  const named = nq.length >= 4 && PRESETS.find(p => ` ${norm(p.label)} `.includes(` ${nq} `));
  if (named) return named;
  $('status').textContent = `looking up “${q}” on OpenStreetMap…`;
  return geocode(q);
}

/** Cache keys: fitted chunks change with any code that shapes them, textures only with the imagery worker's (the last two).
 *  Null without crypto.subtle (plain http off localhost), and then nothing is cached. */
const hash = texts => crypto.subtle.digest('SHA-256', new TextEncoder().encode(texts.join('\0')))
  .then(d => [...new Uint8Array(d, 0, 8)].map(b => b.toString(16).padStart(2, '0')).join(''));
const versions = crypto.subtle && Promise.all(['fit.js', 'tile.js', 'lidar-worker.js', 'buildings.js', 'dem-worker.js', 'geo.js', 'imagery-worker.js'].map(f => fetch(f).then(r => r.text())))
  .then(texts => Promise.all([hash(texts), hash(texts.slice(-2))]));

let place;
const device = thisDevice();
try {
  if (!device.gpu) throw new Error('this browser can\'t draw 3D here: WebGL 2 is missing or turned off (check “use graphics acceleration” in its settings)');
  place = await resolvePlace();
} catch (err) {
  $('status').textContent = String(err.message || err);
  $('burger-status').textContent = '· ✗';
  document.body.classList.add('panel-open');  // even if folded: show why, and the search box
  $('burger').setAttribute('aria-expanded', true);
  throw err;
}
// touch-first devices (iPhone Safari) crash a tab well before a desktop runs out of memory
const PHONE = matchMedia('(pointer: coarse)').matches;
const sizes = PHONE ? [100] : [100, 500, 750, 1000, 1250, 1500, 2000];
const advice = advise(device, sizes), limited = advice.small || advice.slow;
let S = sizes.includes(+params.get('size')) ? +params.get('size') : limited ? advice.size : Math.min(place.size || 1000, sizes.at(-1));
let detail = DETAIL[params.get('detail')] !== undefined ? params.get('detail') : advice.detail;
let tilesAsked = (params.get('tiles') || '').split(';').filter(Boolean);
$('device').textContent = advice.notes.join(' ');
// asked for more than the device's memory should hold, often by a link from a bigger machine: ask before loading
if (advice.tooBig(S, detail)) {
  const gb = need(S, detail), dlg = $('heavy');
  $('heavy-why').textContent = `${place.label} at ${S} m, ${detail} detail can take up to about ${gb.toFixed(1)} GB of memory. `
    + `This device reports about ${device.memory} GB in all, so the tab may slow to a crawl or crash.`;
  $('heavy-light').textContent = `Open it at ${advice.size} m, ${advice.detail} detail`;
  $('burger-status').textContent = '· waiting for you';
  dlg.showModal();
  await new Promise(r => { dlg.addEventListener('close', r, {once: true}); });
  if (dlg.returnValue !== 'anyway') {  // Escape too
    if (S !== advice.size) tilesAsked = [];  // counted in tiles of the other size
    ({size: S, detail} = advice);
  }
}
const MAX_TILES = advice.small && S > 100 ? 2 : 9;
const [X0, Y0] = mercator(place.lon, place.lat);

// ---------- scene ----------
const renderer = new THREE.WebGLRenderer({antialias: false, powerPreference: 'high-performance'});
// the graphics chip gave up, mostly for want of memory: nothing draws from here on, so offer a way back
renderer.domElement.addEventListener('webglcontextlost', () => {
  renderer.setAnimationLoop(null);
  const next = lighter(S, detail, sizes), dlg = $('lost');
  $('lost-light').hidden = !next;
  if (next) $('lost-light').textContent = `Reload at ${next.size} m, ${next.detail} detail`;
  dlg.addEventListener('close', () => {
    if (dlg.returnValue === 'lighter') {
      const url = new URL(location.href);
      url.searchParams.set('size', next.size);
      url.searchParams.set('detail', next.detail);
      url.searchParams.delete('tiles');  // one tile is lighter too, and they may be counted in another size
      history.replaceState(null, '', url);
    }
    if (dlg.returnValue) location.reload();
  }, {once: true});
  dlg.showModal();
});
renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
renderer.setSize(innerWidth, innerHeight);
document.body.prepend(renderer.domElement);
const labels = new CSS2DRenderer();  // trail and river names, over the canvas and under the panels
labels.setSize(innerWidth, innerHeight);
Object.assign(labels.domElement.style, {position: 'absolute', top: '0', pointerEvents: 'none'});
renderer.domElement.after(labels.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x9fb6c9);
const camera = new THREE.PerspectiveCamera(60, innerWidth / innerHeight, 0.5, 20000);
const spark = new SparkRenderer({renderer, lodSplatScale: limited ? 0.3 : 0.6});  // 0.6: 1.5M splats drawn on a desktop, less on phones
scene.add(spark);

// fitting rules: fit.js's defaults, overridden by the link's if it has any, else by the ones this browser saved
const RULES = globalThis.SplatFit.RULES, RULES_KEY = 'splatfast-rules';
let rules = {...RULES};
try { rules = withSaved(JSON.parse(localStorage.getItem(RULES_KEY)), RULES); } catch {}
const savedRules = rules;
if (params.get('rules')) rules = fromParam(params.get('rules'), RULES);
const rulesFromLink = Object.keys(RULES).some(k => rules[k] !== savedRules[k]);

const app = {
  scene, renderer, S, rules,
  frame: {X0, Y0, k: Math.cos(place.lat * Math.PI / 180)},  // the scene is Web Mercator scaled to true meters at the origin
  detail,
  imageryMode: ['auto', 'newest', 'naip', 'esri'].includes(params.get('imagery')) ? params.get('imagery') : 'auto',
  pool: new Pool('lidar-worker.js', device.memory <= 4 ? 2 : Math.max(2, Math.min(8, (device.cores || 4) - 1))),  // each holds decoded LiDAR
  imagery: new Pool('imagery-worker.js', 1, {type: 'module'}),
  tiles: new Map(),
  tileChanged: tile => { dirtyInfo = true; if (tile.status.chunksDone) placeCamera(); refreshGhosts(); showCacheSize(); trails.sync(); },
};
const TRAILS_KEY = 'splatfast-trails', trails = new Trails(app, heightAt);
trails.setSize(innerWidth, innerHeight);
trails.visible = localStorage.getItem(TRAILS_KEY) !== 'off';
app.maxT = Math.min(renderer.capabilities.maxTextureSize, app.detail === 'low' ? 2048 : 4096);
[app.version, app.imageryVersion] = versions ? await versions : [null, null];
if (app.version) setTimeout(() => pruneCache().catch(err => console.warn('cache prune', err)), 5000);
let dirtyInfo = true, sizeTimer = null;

// ---------- camera ----------
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.zoomToCursor = true;
controls.maxPolarAngle = Math.PI * 0.85;  // look up at things from the ground; the camera itself is clamped above it
controls.maxDistance = 6000;
controls.screenSpacePanning = false;
let userMoved = false, placed = false;
controls.addEventListener('start', () => { userMoved = true; });
camera.position.set(S * 0.35, S * 0.45, S * 0.6);
controls.target.set(0, 0, 0);

const cam = location.hash.match(/cam=([-\d.,]+)/)?.[1].split(',').map(Number);
if (cam?.length === 6 && cam.every(Number.isFinite)) {
  camera.position.set(cam[0], cam[1], cam[2]);
  controls.target.set(cam[3], cam[4], cam[5]);
  placed = userMoved = true;
}

function heightAt(x, z) {
  for (const t of app.tiles.values()) {
    const h = t.heightAt(x, z);
    if (h !== undefined) return h;
  }
}

/** Aim at the origin once its ground is known (refined when the chunk under it arrives). */
function placeCamera() {
  if (userMoved) return;
  const t = app.tiles.get('0,0'), h = heightAt(0, 0) ?? t?.ground;
  if (h === undefined || (placed && heightAt(0, 0) === undefined)) return;
  controls.target.set(0, h, 0);
  camera.position.set(S * 0.3, h + S * 0.38, S * 0.5);
  placed = true;
}

// ---------- tiles ----------
function loadTile(i, j) {
  const key = `${i},${j}`;
  if (app.tiles.has(key)) return;
  if (app.tiles.size >= MAX_TILES) {  // drop the farthest from the camera
    let far = null, fd = -1;
    for (const t of app.tiles.values()) {
      const [cx, cz] = t.center, d = Math.hypot(cx - camera.position.x, cz - camera.position.z);
      if (d > fd) { fd = d; far = t; }
    }
    far.dispose();
    app.tiles.delete(far.key);
  }
  const t = new Tile(app, i, j);
  app.tiles.set(key, t);
  t.build();
  refreshGhosts();
  saveUrl();
}

// OpenStreetMap on the ground: clickable squares for neighbors not loaded yet, and under each loaded tile,
// chunk by chunk, wherever its terrain isn't in yet
const ghosts = new THREE.Group(), underlays = new THREE.Group();
scene.add(ghosts, underlays);
const ghostGeo = new THREE.PlaneGeometry(S * 0.98, S * 0.98).rotateX(-Math.PI / 2);
const GHOST = 0.55, GHOST_HOT = 0.85;  // opacity
const edgeGeo = new THREE.EdgesGeometry(ghostGeo), edgeMat = new THREE.LineBasicMaterial({color: 0xffffff, transparent: true, opacity: 0.6});

const OSM_PX = 512, MERC = 20037508.342789244;  // texture size; half the Web Mercator world
/** OpenStreetMap tiles over the S x S scene square centered at (cx, cz), filled in as they arrive. */
function osmTexture(cx, cz) {
  const {k} = app.frame, W = S / k;
  const mx0 = X0 + (cx - S / 2) / k, my1 = Y0 - (cz - S / 2) / k;  // northwest corner
  const z = Math.min(19, Math.round(Math.log2(4 * MERC / W))), T = 2 * MERC / 2 ** z;  // about two tiles across
  const canvas = Object.assign(document.createElement('canvas'), {width: OSM_PX, height: OSM_PX});
  const ctx = canvas.getContext('2d'), tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  ctx.fillStyle = '#d8d8d8';
  ctx.fillRect(0, 0, OSM_PX, OSM_PX);
  const px = OSM_PX / W;
  for (let tx = Math.floor((mx0 + MERC) / T); tx <= Math.floor((mx0 + W + MERC) / T); tx++)
    for (let ty = Math.floor((MERC - my1) / T); ty <= Math.floor((MERC - my1 + W) / T); ty++) {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => { ctx.drawImage(img, (tx * T - MERC - mx0) * px, (my1 - MERC + ty * T) * px, T * px, T * px); tex.needsUpdate = true; };
      img.src = `https://tile.openstreetmap.org/${z}/${tx}/${ty}.png`;
    }
  return tex;
}
const osm = new Map();  // tile key -> its OpenStreetMap texture, while a ghost or an underlay shows it
const osmFor = (key, i, j) => osm.get(key) || osm.set(key, osmTexture(i * S, -j * S)).get(key);

const chunkGeos = new Map();
/** One chunk's square of a tile's map: chunk ci of n x n chunks of size C, row 0 north. */
function chunkGeo(n, C, ci) {
  const k = `${n}/${C}/${ci}`;
  if (!chunkGeos.has(k)) {
    const c = ci % n, r = Math.floor(ci / n), g = new THREE.PlaneGeometry(C, C).rotateX(-Math.PI / 2), uv = g.attributes.uv;
    for (let v = 0; v < uv.count; v++) uv.setXY(v, (c + uv.getX(v)) / n, 1 - (r + 1 - uv.getY(v)) / n);
    chunkGeos.set(k, g);
  }
  return chunkGeos.get(k);
}

function refreshGhosts() {
  const want = new Map();
  for (const t of app.tiles.values()) {
    for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
      const key = `${t.i + di},${t.j + dj}`;
      if (!app.tiles.has(key) && !want.has(key)) want.set(key, {i: t.i + di, j: t.j + dj, y: t.ground});
    }
  }

  // under each tile, its map until the terrain is in, so a loading tile isn't a hole of sky
  for (const u of [...underlays.children]) if (!app.tiles.has(u.userData.key)) { underlays.remove(u); u.userData.mat.dispose(); }
  for (const t of app.tiles.values()) {
    let u = underlays.children.find(c => c.userData.key === t.key);
    if (!u) {
      u = new THREE.Group();
      u.userData = {key: t.key, mat: new THREE.MeshBasicMaterial({map: osmFor(t.key, t.i, t.j)})};
      for (let ci = 0; ci < t.n * t.n; ci++) {
        const m = new THREE.Mesh(chunkGeo(t.n, t.C, ci), u.userData.mat);
        m.position.set(t.x0 + (ci % t.n + 0.5) * t.C, 0, t.z0 + (Math.floor(ci / t.n) + 0.5) * t.C);
        u.add(m);
      }
      underlays.add(u);
    }
    u.position.y = t.ground ?? controls.target.y;
    u.children.forEach((m, ci) => { m.visible = !t.chunks[ci]; });
  }

  for (const g of [...ghosts.children]) if (!want.has(g.userData.key)) {
    ghosts.remove(g);
    g.material.dispose();
    if (hot === g) hot = null;
  }
  for (const [key, tex] of osm) if (!want.has(key) && !app.tiles.has(key)) { tex.dispose(); osm.delete(key); }
  for (const [key, w] of want) {
    let g = ghosts.children.find(c => c.userData.key === key);
    if (!g) {
      const map = osmFor(key, w.i, w.j);
      g = new THREE.Mesh(ghostGeo, new THREE.MeshBasicMaterial({map, transparent: true, opacity: GHOST, depthWrite: false, side: THREE.DoubleSide}));
      g.add(new THREE.LineSegments(edgeGeo, edgeMat));
      g.userData = {key, i: w.i, j: w.j};
      ghosts.add(g);
    }
    g.position.set(w.i * S, w.y ?? controls.target.y, -w.j * S);
  }
}

// ---------- input ----------
const ray = new THREE.Raycaster(), ndc = new THREE.Vector2();
const pick = (e, objs) => {
  ndc.set(e.clientX / innerWidth * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
  ray.setFromCamera(ndc, camera);
  return ray.intersectObjects(objs, false)[0];
};
const terrainMeshes = () => [...app.tiles.values()].flatMap(t => t.chunks.filter(Boolean).map(c => c.terrain));
let down = null, hot = null;
renderer.domElement.addEventListener('pointerdown', e => { down = [e.clientX, e.clientY]; });
renderer.domElement.addEventListener('pointerup', e => {
  if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 4) return;  // a drag, not a click
  if (e.button === 2) { openMenu(e); return; }
  if (e.button !== 0) return;
  const g = pick(e, ghosts.children);
  if (g && !pick(e, terrainMeshes())) loadTile(g.object.userData.i, g.object.userData.j);
});
renderer.domElement.addEventListener('pointermove', e => {
  if (e.buttons) return;
  const g = pick(e, ghosts.children)?.object;
  if (hot && hot !== g) hot.material.opacity = GHOST;
  hot = g || null;
  if (hot) hot.material.opacity = GHOST_HOT;
  renderer.domElement.style.cursor = hot ? 'pointer' : '';
});
renderer.domElement.addEventListener('dblclick', e => {  // orbit around the point under the cursor
  const hit = pick(e, terrainMeshes());
  if (!hit) return;
  const d = hit.point.clone().sub(controls.target);
  controls.target.add(d);
  camera.position.add(d);
  userMoved = true;
});
const keys = new Set();
addEventListener('keydown', e => {
  if (e.target.closest('input, select, dialog')) return;
  keys.add(e.code);
  if (e.code.startsWith('Arrow') || e.code === 'Space') e.preventDefault();
});
addEventListener('keyup', e => keys.delete(e.code));

// right-click: links to share
const menu = $('menu');
let spot = null;  // {p: scene point, lat, lon} under the right-click, if it hit the ground
function openMenu(e) {
  const hit = pick(e, terrainMeshes());
  spot = null;
  if (hit) {
    const {X0, Y0, k} = app.frame, p = hit.point.clone(), [lon, lat] = lonLat(X0 + p.x / k, Y0 - p.z / k);
    spot = {p, lat, lon};
    $('menu-where').textContent = `${lat.toFixed(5)}, ${lon.toFixed(5)} · ground ${p.y.toFixed(0)} m`;
    $('menu-map').href = `https://www.google.com/maps/search/?api=1&query=${lat.toFixed(6)},${lon.toFixed(6)}`;
  }
  for (const el of menu.querySelectorAll('[data-spot]')) el.hidden = !spot;
  for (const b of menu.querySelectorAll('button')) b.textContent = b.dataset.label;
  menu.hidden = false;
  menu.style.left = `${Math.min(e.clientX, innerWidth - menu.offsetWidth - 8)}px`;
  menu.style.top = `${Math.min(e.clientY, innerHeight - menu.offsetHeight - 8)}px`;
}
const closeMenu = () => { menu.hidden = true; };
for (const b of menu.querySelectorAll('button')) b.dataset.label = b.textContent;
menu.addEventListener('click', async e => {
  const act = e.target.dataset.act;
  if (!act) { closeMenu(); return; }  // the map link opens by itself
  let text;
  if (act === 'view') {
    saveUrl();
    text = location.href;
  } else if (act === 'coords') {
    text = `${spot.lat.toFixed(6)}, ${spot.lon.toFixed(6)}`;
  } else {  // the spot as the new origin, seen from the current angle and distance
    const {p, lat, lon} = spot, off = camera.position.clone().sub(controls.target);
    const label = Math.hypot(p.x, p.z) > 100 ? `near ${place.label}` : place.label;
    text = new URL(shareUrl(lat, lon, label, [off.x, p.y + off.y, off.z, 0, p.y, 0]), location.href).href;
  }
  try {
    await navigator.clipboard.writeText(text);
    e.target.textContent = 'Copied';
    setTimeout(closeMenu, 700);
  } catch {  // no clipboard outside secure contexts (plain http on a LAN address)
    prompt('Copy this:', text);
    closeMenu();
  }
});
addEventListener('pointerdown', e => { if (!menu.contains(e.target)) closeMenu(); });
addEventListener('keydown', e => { if (e.code === 'Escape') closeMenu(); });
addEventListener('wheel', closeMenu, {passive: true});
addEventListener('blur', () => keys.clear());
addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
  labels.setSize(innerWidth, innerHeight);
  trails.setSize(innerWidth, innerHeight);
});

// ---------- HUD ----------
$('burger-place').textContent = place.label;
document.title = `${place.label} · splatfast`;
const form = $('search'), qIn = $('q');
qIn.value = params.get('q') || place.id || place.label;
$('presets').innerHTML = PRESETS.map(p => `<option value="${p.id}">${p.label} · ${p.note}</option>`).join('');
$('size').innerHTML = sizes.map(s => `<option ${s === S ? 'selected' : ''} value="${s}">${s} m</option>`).join('');
if (PHONE) $('size').title = 'tile size: 100 m on phones and tablets, which run out of memory on bigger tiles';
$('detail').value = app.detail;
$('imagery').value = app.imageryMode;
form.addEventListener('submit', e => {
  e.preventDefault();
  const p = new URLSearchParams({q: qIn.value.trim(), size: $('size').value, detail: $('detail').value, imagery: $('imagery').value});
  location.href = `?${p}`;
});
for (const id of ['size', 'detail', 'imagery']) $(id).addEventListener('change', () => form.requestSubmit());
// locations: the tested presets, then the places looked up last in this browser that aren't one of them
const RECENT_KEY = 'splatfast-recent', SAME_SPOT = 500;  // m: closer than this, two places show the same tiles
const near = (a, b) => Math.hypot((a.lon - b.lon) * Math.cos(a.lat * Math.PI / 180), a.lat - b.lat) * 111320 < SAME_SPOT;
let saved = null;
try { saved = JSON.parse(localStorage.getItem(RECENT_KEY)); } catch {}
const isPlace = r => typeof r?.label === 'string' && Number.isFinite(r.lat) && Number.isFinite(r.lon);
const recent = [place, ...(Array.isArray(saved) ? saved : []).filter(r => isPlace(r) && !near(r, place))]
  .slice(0, 20).map(({id, label, lat, lon}) => ({id, label, lat, lon}));
localStorage.setItem(RECENT_KEY, JSON.stringify(recent));
const tested = PRESETS.filter(p => p.tested), shown = recent.filter(r => !tested.some(t => near(t, r))).slice(0, 8);
const option = (query, text, on) => `<option value="${esc(String(new URLSearchParams(query)))}" ${on ? 'selected' : ''}>${esc(text)}</option>`;
$('sight').innerHTML = '<option value="">Locations…</option>'
  + `<optgroup label="Tested (${tested.length})">${tested.map(p => option({q: p.id}, `${p.label} · ${p.note}`, p.id === place.id)).join('')}</optgroup>`
  + (shown.length ? `<optgroup label="Recent (${shown.length})">${shown.map(r => option(r.id ? {q: r.id} : {at: `${r.lat.toFixed(6)},${r.lon.toFixed(6)}`, label: r.label},
    r.label, r === recent[0])).join('')}</optgroup>` : '');
$('sight').addEventListener('change', e => {
  if (!e.target.value) return;
  const p = new URLSearchParams(e.target.value);
  for (const id of ['size', 'detail', 'imagery']) p.set(id, $(id).value);
  location.href = `?${p}`;
});
// splat rules panel: applying saves the ones that differ from the defaults and reloads in place
const ruleInputs = [...$('rules').querySelectorAll('input[name]')];
const formRules = () => Object.fromEntries(ruleInputs.map(el => [el.name, el.type === 'checkbox' ? el.checked : +el.value]));
function showRules(r) {
  for (const el of ruleInputs) {
    if (el.type === 'checkbox') el.checked = r[el.name];
    else el.nextElementSibling.value = el.value = r[el.name];
  }
  markRules();
}
function markRules() {
  const f = formRules();
  $('rules-apply').disabled = ruleInputs.every(el => f[el.name] === rules[el.name] && f[el.name] === savedRules[el.name]);
}
const nChanged = Object.keys(changedRules(rules, RULES)).length;
$('rules-changed').textContent = nChanged ? `· ${nChanged} changed from the defaults${rulesFromLink ? ' by this link' : ''}` : '';
$('rules').open = nChanged > 0;
const showCredits = () => { $('credit-overture').hidden = !rules.outlines && !trails.visible; };
showCredits();
$('trails').checked = trails.visible;
$('trails').addEventListener('change', e => {
  trails.visible = e.target.checked;
  if (e.target.checked) localStorage.removeItem(TRAILS_KEY);
  else localStorage.setItem(TRAILS_KEY, 'off');
  showCredits();
});
showRules(rules);
$('rules').addEventListener('input', e => {
  if (e.target.type === 'range') e.target.nextElementSibling.value = e.target.value;
  markRules();
});
$('rules-reset').addEventListener('click', () => showRules(RULES));
$('rules-apply').addEventListener('click', () => {
  const c = changedRules(formRules(), RULES);
  if (Object.keys(c).length) localStorage.setItem(RULES_KEY, JSON.stringify(c));
  else localStorage.removeItem(RULES_KEY);
  const url = new URL(location.href);  // the saved ones count now, not the link's
  url.searchParams.delete('rules');
  history.replaceState(null, '', url);
  location.reload();
});
$('clear-cache').addEventListener('click', async e => {
  e.preventDefault();
  for (const name of await caches.keys()) if (name.startsWith('splatfast-')) await caches.delete(name);
  $('clear-cache').textContent = 'cache cleared';
});

/** Fitted chunks and textures made by other code versions (before a deploy) can't be hit again: delete them. */
async function pruneCache() {
  for (const [name, prefix] of [['splatfast-chunks-v1', `/chunk/${app.version}/`], ['splatfast-imagery-v1', `/imagery/${app.imageryVersion}/`]]) {
    const c = await caches.open(name);
    for (const req of await c.keys()) if (!decodeURIComponent(new URL(req.url).pathname).startsWith(prefix)) await c.delete(req);
  }
  showCacheSize();
}

/** The site's stored data (LiDAR files, textures, fitted chunks) beside "clear cache", once writes settle. */
function showCacheSize() {
  if (!navigator.storage) return;  // plain http off localhost: no storage API, and nothing cached
  clearTimeout(sizeTimer);
  sizeTimer = setTimeout(async () => {
    const {usage} = await navigator.storage.estimate();
    $('clear-cache').textContent = `clear cache (${usage < 1e9 ? `${Math.round(usage / 1e6)} MB` : `${(usage / 1e9).toFixed(1)} GB`})`;
  }, 1500);
}

/** Relative URL of a scene centered on lat, lon; cam: camera position and target in that scene. */
function shareUrl(lat, lon, label, cam, tiles = []) {
  const p = new URLSearchParams({at: `${lat.toFixed(6)},${lon.toFixed(6)}`, label, size: S, detail: app.detail, imagery: app.imageryMode});
  if (tiles.length) p.set('tiles', tiles.join(';'));
  const r = rulesParam(changedRules(rules, RULES));
  if (r) p.set('rules', r);
  return `?${p}#cam=${cam.map(v => v.toFixed(1)).join(',')}`;
}

function saveUrl() {
  const cam = [...camera.position.toArray(), ...controls.target.toArray()];
  history.replaceState(null, '', shareUrl(place.lat, place.lon, place.label, cam, [...app.tiles.keys()].filter(k => k !== '0,0')));
}
let urlTimer;
controls.addEventListener('change', () => { clearTimeout(urlTimer); urlTimer = setTimeout(saveUrl, 400); });

const secs = ms => `${(ms / 1e3).toFixed(ms < 10e3 ? 1 : 0)} s`;
const building = t => t.steps.some(s => !s.t1);

// ---------- error reports: one tile's whole story as text, to paste into a bug report ----------
const pageErrors = [];  // uncaught errors and rejections, the last 20
const pageError = text => { pageErrors.push(`${new Date().toISOString()} ${text}`); pageErrors.splice(0, pageErrors.length - 20); };
addEventListener('error', e => pageError(errText(e.error ?? e.message)));
addEventListener('unhandledrejection', e => pageError(`unhandled rejection: ${errText(e.reason)}`));

function errorReport(t) {
  saveUrl();
  const {surveys, imagery, error, ...status} = t.status, ruleDiff = changedRules(rules, RULES), now = performance.now();  // error: in its step
  const indent = s => s.replace(/^/gm, '      ');
  return [
    `splatfast error report, ${new Date().toISOString()}`,
    `url: ${location.href}`,
    `code: ${app.version || 'no cache key (not a secure context)'}`,
    `browser: ${navigator.userAgent}`,
    `device: ${device.platform || 'unknown platform'}, memory ${device.memory ? `about ${device.memory} GB` : 'not reported'}, `
      + `${device.cores || '?'} cores, gpu ${device.gpu}, suggested ${advice.size} m ${advice.detail}`,
    `settings: ${S} m tiles, detail ${app.detail}, imagery ${app.imageryMode}, max texture ${app.maxT} px, `
      + `rules ${Object.keys(ruleDiff).length ? JSON.stringify(ruleDiff) : 'defaults'}`,
    '',
    `tile ${t.key}: ${t.status.stage}${t.status.error ? `: ${t.status.error.split('\n')[0]}` : ''}`,
    `surveys: ${(surveys || []).map(u => `${u.name} (${u.year}, main in ${u.main} chunks, extra in ${u.extra})`).join(', ') || 'none chosen'}`,
    `imagery: ${imagery === undefined ? 'not yet' : JSON.stringify(imagery)}`,
    `status: ${JSON.stringify(status)}`,
    'steps (start, duration):',
    ...t.steps.map(st => `  ${st.bad ? '✗' : st.t1 ? '✓' : '◌'} +${secs(st.t0 - t.t0)} ${secs((st.t1 ?? now) - st.t0)}  ${st.text}`
      + (st.detail && st.detail !== st.text ? `\n${indent(st.detail)}` : '')
      + (st.links || []).map(l => `\n${indent(`${l.text}: ${l.href}`)}`).join('')),
    ...(pageErrors.length ? ['', 'page errors:', ...pageErrors.map(indent)] : []),
  ].join('\n');
}

/** Copies text; outside secure contexts (plain http on a LAN address) through a selected textarea. */
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = Object.assign(document.createElement('textarea'), {value: text});
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

$('tiles').addEventListener('click', async e => {
  const t = app.tiles.get(e.target.dataset.report);
  if (!t) return;
  const text = errorReport(t);
  if (await copyText(text)) {
    e.target.textContent = 'copied';
    setTimeout(() => { e.target.textContent = 'copy error report'; }, 1500);
  } else prompt('Copy this error report:', text);
});

function renderInfo() {
  const rows = [], now = performance.now();
  for (const t of app.tiles.values()) {
    const s = t.status, sv = (s.surveys || []).map(u => `${u.name}${u.extra && !u.main ? ' (fill)' : ''}`).join(' + ');
    const img = s.imagery?.source ? `${s.imagery.source.split(' (')[0]} ${s.imagery.dates ? s.imagery.dates.join(', ') : ''}`
      : s.imagery === null ? 'no imagery' : '';
    const on = [s.outlines && `${fmt(s.outlines)} on building outlines`, s.sheets && `${fmt(s.sheets)} on sheets`].filter(Boolean).join(', ');
    const made = s.bare ? '<b>bare ground only</b>: no trees or buildings, because there is no LiDAR here that a browser can read'
      : `${fmt(s.splats)} splats${on ? ` (${on})` : ''}${s.points ? ` from ${fmt(s.points)} returns` : ''}`;
    const head = s.stage === 'done' ? `ready in ${secs(s.ms)} · ${made}`
      + `${s.cached ? ` · ${s.cached}/${s.chunksTotal} chunks cached` : ''}`
      : s.stage === 'failed' ? 'failed' : `${secs(now - t.t0)}…`;
    const steps = t.steps.map(st => {
      const mark = st.bad ? '✗' : st.t1 ? '✓' : '◌', time = st.bad ? '' : ` <span class="dim">${secs((st.t1 ?? now) - st.t0)}</span>`;
      const links = (st.links || []).map(l => `<div class="link">· <a href="${esc(l.href)}" target="_blank" rel="noopener">${esc(l.text)}</a></div>`);
      return `<div class="step${st.bad ? ' bad' : st.t1 ? ' dim' : ''}">${mark} ${esc(st.text)}${time}${links.join('')}</div>`;
    });
    const report = t.steps.some(st => st.bad) ? `<button class="report" data-report="${t.key}">copy error report</button>` : '';
    rows.push(`<div class="tile"><b>tile ${t.key}</b> ${s.density ? `· ${s.density.toFixed(1)} returns/m² · ${s.V} m voxels` : ''}<br>
      ${sv ? `<span class="dim">${esc(sv)}</span><br>` : ''}${img ? `<span class="dim">${esc(img)}</span><br>` : ''}${head}${steps.join('')}${report}</div>`);
  }
  $('tiles').innerHTML = rows.join('');
  const ts = [...app.tiles.values()];  // for the folded panel's button
  $('burger-status').textContent = ts.some(t => t.status.stage === 'failed') ? '· ✗ failed'
    : ts.some(building) ? `· loading ${secs(now - Math.min(...ts.map(t => t.t0)))}` : ts.some(t => t.status.bare) ? '· bare ground' : '';
}

// ---------- loop ----------
const fwd = new THREE.Vector3(), right = new THREE.Vector3(), move = new THREE.Vector3(), clock = new THREE.Clock();
const frustum = new THREE.Frustum(), pv = new THREE.Matrix4();
let frames = 0, fpsT = performance.now(), fps = 0;
function step(dt) {
  const k = c => (keys.has(c) ? 1 : 0);
  const ax = k('KeyD') - k('KeyA'), az = k('KeyW') + k('ArrowUp') - k('KeyS') - k('ArrowDown');
  const ay = k('KeyE') + k('Space') - k('KeyQ') - k('KeyC'), yaw = k('ArrowLeft') - k('ArrowRight');
  const ground = heightAt(camera.position.x, camera.position.z);
  const agl = ground === undefined ? camera.position.y - controls.target.y : camera.position.y - ground;
  if (ax || ay || az) {
    camera.getWorldDirection(fwd);
    fwd.y = 0;
    fwd.normalize();
    right.crossVectors(fwd, camera.up).normalize();
    const speed = Math.min(600, Math.max(6, agl * 0.8)) * (keys.has('ShiftLeft') || keys.has('ShiftRight') ? 4 : 1);
    move.copy(fwd).multiplyScalar(az).addScaledVector(right, ax).addScaledVector(camera.up, ay).multiplyScalar(speed * dt);
    camera.position.add(move);
    controls.target.add(move);
    userMoved = true;
  }
  if (yaw) {  // turn in place
    const off = controls.target.clone().sub(camera.position).applyAxisAngle(camera.up, yaw * 1.4 * dt);
    controls.target.copy(camera.position).add(off);
    userMoved = true;
  }
  controls.update();
  // stay above the ground, and keep the orbit point on or above it
  const g = heightAt(camera.position.x, camera.position.z);
  if (g !== undefined && camera.position.y < g + EYE) camera.position.y = g + EYE;
  const gt = heightAt(controls.target.x, controls.target.z);
  if (gt !== undefined && controls.target.y < gt) controls.target.y = gt;
  return {agl, speed: Math.min(600, Math.max(6, agl * 0.8))};
}

let last = 0;
renderer.setAnimationLoop(() => {
  const dt = Math.min(clock.getDelta(), 0.1), {agl, speed} = step(dt);
  renderer.render(scene, camera);
  labels.render(scene, camera);
  frames++;
  const now = performance.now();
  if (now - fpsT > 500) { fps = frames * 1000 / (now - fpsT); frames = 0; fpsT = now; }
  if (now - last < 250) return;
  last = now;
  pv.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  frustum.setFromProjectionMatrix(pv);
  let loaded = 0, inView = 0;
  for (const t of app.tiles.values()) for (const c of t.chunks) {
    if (!c) continue;
    loaded += c.count;
    if (frustum.intersectsBox(c.box)) inView += c.count;
  }
  $('stats').innerHTML = `<b>${fps.toFixed(0)}</b> fps<br>splats drawn <b>${fmt(spark.activeSplats || 0)}</b><br>`
    + `<span class="more">in view ${fmt(inView)} / loaded ${fmt(loaded)}<br></span>tiles ${app.tiles.size} · height ${agl.toFixed(0)} m · ${speed.toFixed(0)} m/s`;
  if (dirtyInfo || [...app.tiles.values()].some(building)) { dirtyInfo = false; renderInfo(); }  // live step timers
});

// for the console: splatfast.view([x, y, z], [tx, ty, tz])
globalThis.splatfast = {
  app, camera, controls, spark, loadTile, heightAt,
  view(pos, target) { camera.position.set(...pos); controls.target.set(...target); userMoved = placed = true; controls.update(); saveUrl(); },
};

$('status').textContent = '';
loadTile(0, 0);
for (const key of tilesAsked.slice(0, MAX_TILES - 1)) {
  const [i, j] = key.split(',').map(Number);
  if (Number.isInteger(i) && Number.isInteger(j)) loadTile(i, j);
}
