# splatfast

Gaussian-splat 3D scenes of any US place, built entirely in the browser from public data:

- **LiDAR**: USGS 3DEP, read by bounding box from the Entwine (EPT) copy on `s3://usgs-lidar-public`
- **Terrain** where that copy has no LiDAR: USGS 1 m elevation models, as bare ground without trees or buildings
- **Imagery**: USDA NAIP COGs on Microsoft Planetary Computer, from the year closest to the LiDAR's, else Esri World Imagery
- **Places**: presets, coordinates (`29.959, -90.065`, `29.959° N, 90.065° W`, degrees-minutes-seconds, or a
  Google Maps link), or any name via OpenStreetMap: Nominatim, then Photon, which forgives typos

There is no backend. Everything is static files; any static host works. It is live at
[splatfast.com](https://splatfast.com) as a Cloudflare Worker with static assets (`wrangler.jsonc`): every push
to `main` runs lint and tests and deploys `web/` (`.github/workflows/deploy.yml`); `npm run deploy` does it by
hand, also after lint and tests.

```bash
npm install          # also turns on the pre-commit hook (.githooks): lint and tests before each commit
npm start            # http://127.0.0.1:8000/
npm run check        # ESLint (eslint.config.js), then the tests: fitting math, projections, parsing, in node
npm run vendor       # rebuild web/vendor/ after changing a library's version in package.json; commit the result
npm run browse -- gateway-arch --view=-250,40,120,0,90,0 --interact
```

`npm run browse` loads a place in headless Chrome, using your installed Google Chrome. It prints each tile's
steps as they finish and the HUD stats, saves screenshots to `shots/` (flagging blank frames), and with
`--interact` checks WASD, the ground clamp and clicking a neighbor tile. The full set of options is at the
top of `tools/browse.mjs`. It exits nonzero if anything fails.

URL parameters: `?q=gateway-arch` (a preset, a place name, or coordinates), `&size=1000` (tile side, m: 100 to 2000; always 100 on phones and tablets, which crash on bigger tiles),
`&detail=low|medium|high|max` (LiDAR returns per m² to read), `&imagery=auto|newest|naip|esri` (`newest`: the latest NAIP,
whatever the LiDAR's year; `naip`: no Esri fallback), `&rules=sheets:1,minAlpha:0.5` (splat rules that differ from the defaults).
The URL keeps the camera, the loaded tiles and changed splat rules, so a view can be shared.
Scenes take memory: 1 km at high detail can peak at 4.6 GB, 500 m at low detail at about 1.1 GB. Where the browser
reports the device's memory (Chrome, Edge and other Chromium browsers), 8 GB or less opens smaller scenes by default
(500 m, low detail on a 4 GB Chromebook), keeps at most 2 tiles above 100 m, and asks before loading a link that
may not fit. Two CPU cores or fewer, or no graphics chip, also mean smaller scenes. The panel says why.
If the graphics chip gives up anyway, the page offers to reload with a lighter scene.
"trails & rivers" draws OpenStreetMap trails (orange) and rivers and streams (blue), from Overture Maps' tiles,
on each loaded tile's ground over the splats, with their names; it's remembered per browser.
The Locations menu lists the tested presets, then the last 8 places you opened in this browser that aren't
within 500 m of a tested one or of each other.

## Controls

Drag to orbit, right-drag to pan, wheel to zoom, double-click to orbit around a point. W A S D move and
strafe, ←/→ turn, E/Space and Q/C go up and down, Shift is faster. The camera never goes below 1.7 m
above the ground. Click a gray square to load that neighboring tile (up to 9, fewer on small devices; the farthest is dropped).
Right-click the ground to share a link to that spot, which reopens centered there from the same angle, or to
the current view. You can also copy its coordinates or open it in Google Maps.
The ☰ button (the place, and whether it's loading or failed) folds the panel away; on desktop it starts open
and remembers being closed.
On a phone: drag to orbit, pinch to zoom, two fingers to pan, tap a gray square to load it. The panel starts
folded and the credits shrink to a corner.
The top right shows fps, splats drawn this frame, splats in view and loaded.
A tile with a failed step gets a "copy error report" button: the URL, browser, GPU, code version, settings,
surveys, every step with its timing, and the full error stacks (from the workers too), as text to paste.
Gray squares show OpenStreetMap for where they are.

"splat rules" in the left panel tunes how LiDAR becomes splats; "apply and save" keeps the settings in this
browser and reloads in place. A shared link carries the changed ones, which count for that scene without replacing
the reader's own:
- **solid sheets:** steep, flat surfaces with few returns, like the Hollywood Sign's letters, get opaque
  splats along their plane. "sheet flatness" trades catching more of them against catching some trees.
- **sheet whitening:** sheets' color goes from the aerial photo's (which sees the ground under a vertical
  face) toward white.
- **opacity floor, darken under tops, darken steep surfaces:** how see-through sparse splats are, and how much
  darker splats under a canopy or on steep faces get.
- **merge all surveys:** use every overlapping survey's returns, not just to fill gaps; surveys of different
  years can double trees.
- **walls along building outlines (Overture):** straight walls along [Overture Maps](https://overturemaps.org)
  building outlines instead of curtains stepped along the 1 m grid. Each outline edge moves up to 3 m to where the
  LiDAR's roof drops off, staying straight, and only gets a wall where the drop is there, so empty lots, newer
  buildings and trees get none. Outlines come from Overture's buildings PMTiles, read by range requests.

Overture publishes a release a month and deletes old ones, so trails and outlines use the latest in its catalog.

## How it works

A tile is split into 250 m chunks. Each chunk reads its LiDAR with an 8 m margin, so ground and roof
edges match its neighbors'. LAZ is decoded in workers with laz-perf. Downloads are spread over the bucket's four host names, because
browsers open only about 6 connections to each: more than twice as fast as one. EPT files are kept in Cache Storage. So are fitted chunks and each tile's
imagery (as WebP), keyed by a hash of the code that makes them (for imagery, only the imagery worker's), so a place
loaded before comes back without downloading, decoding or fitting anything. After a deploy, chunks are refitted from
the cached LiDAR, and entries from older code are deleted. "clear cache" (with the stored size) empties all three.
Chunks finish from the center outward.

- **Surveys**: each chunk uses the densest survey over it (or the newest, if within 20%). Older surveys,
  up to 10 years older, fill columns it left empty and add tall structures it missed (the Gateway Arch's legs).
- **Ground**: the mean ground return per 1 m cell becomes a terrain mesh painted with the imagery.
  Ground under canopy is drawn as soil.
- **Above ground**: one Gaussian per occupied voxel. The voxel size comes from point density, about
  0.3 m at 100 returns/m². The returns' mean and covariance give each splat's center, shape and tilt.
  Sparse voxels retry at 2× and 4× the size. Color comes from the imagery above each splat, darkened
  under overhangs.
- **Walls**: walls are curtains of splats hung under the edges of flat roofs, because airborne LiDAR barely sees walls
  (or, with the outlines rule, along building outlines).
- **Rendering**: [Spark](https://sparkjs.dev) draws the splats, with level of detail capped at 1.5M
  splats per frame on a desktop.

This is a geometric fit, not a trained 3DGS model: there is only one top-down image to fit against.

## Coverage notes

splatfast reads only 3DEP's cloud-optimized EPT copy, which lags USGS and skips some surveys: Mount Rushmore
(2018 and 2023 surveys), Crater Lake (2010, and 2022's `OR_SouthEast_11_D22`) and Half Dome (2019) have LiDAR only as plain LAZ
files on `rockyweb.usgs.gov`, which sends no CORS headers. A tile with no EPT LiDAR becomes bare ground from the
USGS 1 m elevation model, found through The National Map's catalog; one height per spot, so cliffs look stretched.
With neither, it fails right away. Both list what LiDAR USGS has there, from the 3DEP elevation index, with links to the files. Bemidji (MN statewide survey, 0.7/m²) and NYC (about 4/m²)
are sparse. Canada's NRCan point clouds (`s3://canelevation-lidar-point-clouds`, COPC, CORS-enabled)
aren't supported yet.

## License

The code is MIT licensed (see `LICENSE`; the libraries in `web/vendor/` keep theirs, in its `LICENSES.txt`); splatfast is a non-commercial project, and the site's "about" box
(`/#about`) lists every source and library with its terms. The data it reads keeps its own terms: USGS 3DEP LiDAR and elevation models and USDA NAIP
imagery are public domain; Esri World Imagery is under Esri's terms of use; OpenStreetMap map tiles, geocoding and
the trails and rivers are © OpenStreetMap contributors under the ODbL, and follow the OSM Foundation's tile and
Nominatim usage policies; Overture Maps data is under the ODbL and CDLA Permissive 2.0.
