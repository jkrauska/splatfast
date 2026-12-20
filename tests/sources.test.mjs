import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCoords, adSafe } from '../web/sources.js';

const near = (got, lat, lon, q) => {
  assert.ok(got, `no coordinates in “${q}”`);
  assert.ok(Math.abs(got.lat - lat) < 1e-5 && Math.abs(got.lon - lon) < 1e-5, `“${q}” → ${got.lat}, ${got.lon}, not ${lat}, ${lon}`);
};

test('coordinates as people write them', () => {
  for (const [q, lat, lon] of [
    ['29.959021, -90.065285', 29.959021, -90.065285],
    ['29.959021° N, -90.065285° W', 29.959021, -90.065285],  // the letter wins over the sign
    ['29.959021° N, 90.065285° W', 29.959021, -90.065285],
    ['20.71° N, 156.26° W', 20.71, -156.26],
    ['20.71°N 156.26°W', 20.71, -156.26],
    ['N 20.71 W 156.26', 20.71, -156.26],
    ['156.26 W, 20.71 N', 20.71, -156.26],  // lettered, either order
    ['29.959021 -90.065285', 29.959021, -90.065285],
    ['-90.065285, 29.959021', 29.959021, -90.065285],  // unlettered but only one order fits
    ['29°57\'32.5"N 90°03\'55.0"W', 29 + 57 / 60 + 32.5 / 3600, -(90 + 3 / 60 + 55 / 3600)],
    ['29° 57′ 32.5″ N, 90° 3′ 55″ W', 29 + 57 / 60 + 32.5 / 3600, -(90 + 3 / 60 + 55 / 3600)],
    ['40 deg N, 74 deg W', 40, -74],
    ['https://www.google.com/maps/place/Brooklyn+Bridge/@40.7060855,-73.9968643,17z', 40.7060855, -73.9968643],
    ['https://splatfast.com/?at=34.134100%2C-118.321650&label=Hollywood+Sign', 34.1341, -118.32165],
  ]) near(parseCoords(q), lat, lon, q);
});

test('not coordinates', () => {
  for (const q of ['brokyln bridge', 'old faithful', 'Pier 39', '1600 Pennsylvania Ave', 'news', '29.9', '29.9 N 30.1 S',
    '1 2 3', '95, 200', '29°75\'N 90°W', 'https://example.com/page'])
    assert.equal(parseCoords(q), null, `“${q}”`);
});

test('EPT file names out of ad blockers\' reach, folders untouched', () => {
  const base = 'https://s3-us-west-2.amazonaws.com/usgs-lidar-public/CA_SanFrancisco_1_B23/';
  assert.equal(adSafe(`${base}ept-data/9-344-300-250.laz`), `${base}ept-data/9%2D344%2D300%2D250.laz`);  // EasyList: -300-250.
  assert.equal(adSafe(`${base}ept-hierarchy/9-344-300-250.json`), `${base}ept-hierarchy/9%2D344%2D300%2D250.json`);
  assert.equal(adSafe(`${base}ept.json`), `${base}ept.json`);
});
