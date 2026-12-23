/* Build web/vendor/ from node_modules: the libraries the site loads, as files of its own, so no CDN has to be up.
 * Run `npm run vendor` after changing one of their versions in package.json, and commit the result.
 */
import { build } from 'esbuild';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const root = join(import.meta.dirname, '..'), modules = join(root, 'node_modules'), out = join(root, 'web', 'vendor');
rmSync(out, {recursive: true, force: true});

// these work in a browser as they are
const ADDONS = ['controls/OrbitControls', 'renderers/CSS2DRenderer', 'lines/LineSegments2', 'lines/LineSegmentsGeometry', 'lines/LineMaterial',
  'postprocessing/Pass'];  // the last for Spark
const COPY = {
  'three/build/three.module.min.js': 'three.module.min.js',
  'three/build/three.core.min.js': 'three.core.min.js',
  ...Object.fromEntries(ADDONS.map(a => [`three/examples/jsm/${a}.js`, `three-addons/${a}.js`])),
  '@sparkjsdev/spark/dist/spark.module.min.js': 'spark.module.min.js',
  'laz-perf/lib/worker/laz-perf.js': 'laz-perf.js',
  'laz-perf/lib/worker/laz-perf.wasm': 'laz-perf.wasm',
};
for (const [from, to] of Object.entries(COPY)) {
  mkdirSync(dirname(join(out, to)), {recursive: true});
  // without the source map's address: the maps aren't copied
  if (to.endsWith('.js')) writeFileSync(join(out, to), readFileSync(join(modules, from), 'utf8').replace(/\n\/\/# sourceMappingURL=\S+\s*$/, '\n'));
  else copyFileSync(join(modules, from), join(out, to));
}

// these import other packages: one file each, dependencies included
const {metafile} = await build({
  absWorkingDir: root, outdir: out, bundle: true, format: 'esm', platform: 'browser', target: 'es2022', minify: true, metafile: true, logLevel: 'warning',
  entryPoints: {geotiff: 'geotiff', pmtiles: 'pmtiles', 'vector-tile': '@mapbox/vector-tile', pbf: 'pbf'},
});

// every package in there, with its license; a few leave the text out of their npm package
const ELSEWHERE = {
  lerc: 'https://raw.githubusercontent.com/Esri/lerc/master/LICENSE',
  'laz-perf': 'https://raw.githubusercontent.com/hobuinc/laz-perf/master/COPYING',
  pmtiles: 'https://raw.githubusercontent.com/protomaps/PMTiles/main/LICENSE',
};
const packages = [...new Set([...Object.keys(COPY), ...Object.keys(metafile.inputs).map(f => f.replace(/^.*node_modules\//, ''))]
  .map(f => f.match(/^(@[^/]+\/)?[^/]+/)[0]))].filter(p => existsSync(join(modules, p, 'package.json'))).sort();
const texts = [];
for (const p of packages) {
  const {version, license} = JSON.parse(readFileSync(join(modules, p, 'package.json'), 'utf8'));
  const file = readdirSync(join(modules, p)).find(f => /^(licen[sc]e|copying)/i.test(f));
  let text = file && readFileSync(join(modules, p, file), 'utf8');
  if (!text && ELSEWHERE[p]) {
    const res = await fetch(ELSEWHERE[p]);
    if (!res.ok) throw new Error(`${res.status} fetching ${ELSEWHERE[p]}`);
    text = await res.text();
  }
  if (!text) console.warn(`${p}: no license text found, only its name (${license})`);
  texts.push(`${'='.repeat(80)}\n${p} ${version} (${license})\n${'='.repeat(80)}\n\n${(text || '').trim()}\n`);
}
writeFileSync(join(out, 'LICENSES.txt'), texts.join('\n'));
console.log(packages.join(', '));
