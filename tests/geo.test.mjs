import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gridOnImage, lonLat, mercator, pickYear, utm, utmZone } from '../web/geo.js';

const LL = [-118.01, 33.99, -118, 34];
const photo = (year, bbox = [-119, 33, -117, 35]) => ({properties: {datetime: `${year}-06-01T00:00:00Z`}, bbox});
const picked = (years, year) => +pickYear(years.map(y => photo(y)), LL, year)[0].properties.datetime.slice(0, 4);

test('the photo of the year closest to the LiDAR\'s', () => {
  const years = [2009, 2012, 2016, 2020, 2024];
  assert.equal(picked(years, 2011), 2012);  // Disneyland
  assert.equal(picked(years, 2018), 2020);  // as close as 2016: the newer
  assert.equal(picked(years, 2030), 2024);
  assert.equal(picked(years, 0), 2024);  // no year in the survey's name, or "newest"
});

test('a year that covers the whole tile beats a closer one that doesn\'t', () => {
  const half = [-119, 33, -118.005, 35], year = its => its[0].properties.datetime.slice(0, 4);
  assert.equal(year(pickYear([photo(2012, half), photo(2020)], LL, 2012)), '2020');
  assert.equal(year(pickYear([photo(2012, half), photo(2020, [-119, 33, -118.009, 35])], LL, 2020)), '2012');  // neither does: the most
  assert.equal(pickYear([photo(2012, half), photo(2012, [-118.006, 33, -117, 35])], LL, 2012).length, 2);  // two that do together
});

test('grid cells land on the right pixels of a UTM image', () => {
  // Half Dome: the grid's cells, by the affine, against each one projected on its own
  const [X, Y] = mercator(-119.5332, 37.746), h = 1016 / 2 / Math.cos(37.746 * Math.PI / 180), n = 1016, box = [X - h, Y - h, X + h, Y + h];
  const img = {origin: [269994, 4190006], res: [1, -1], zone: 11, w: 10012, h: 10012}, {win, at: [ax, bx, cx, ay, by, cy]} = gridOnImage(box, n, img);
  for (const [c, r] of [[0, 0], [1015, 0], [0, 1015], [1015, 1015], [500, 300]]) {
    const [E, N] = utm(...lonLat(box[0] + (c + 0.5) / n * 2 * h, box[3] - (r + 0.5) / n * 2 * h), 11);
    assert.ok(Math.abs(win[0] + ax + bx * c + cx * r + 0.5 - (E - 269994)) < 0.2, `column at ${c}, ${r}`);
    assert.ok(Math.abs(win[1] + ay + by * c + cy * r + 0.5 - (4190006 - N)) < 0.2, `row at ${c}, ${r}`);
  }
  assert.equal(gridOnImage(box, n, {...img, origin: [469994, 4190006]}), null);
});

test('UTM zones from EPSG codes', () => {
  assert.deepEqual(['EPSG:26911', 32610, 3857, undefined].map(utmZone), [11, 10, undefined, undefined]);
});
