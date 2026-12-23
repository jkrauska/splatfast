import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changedRules, fromParam, rulesParam, withSaved } from '../web/rules.js';

const D = {sheets: false, merge: true, minAlpha: 0.3, sheetTint: 0};

test('rules survive a link', () => {
  for (const r of [D, {...D, sheets: true}, {...D, merge: false, minAlpha: 0.55, sheetTint: 1}])
    assert.deepEqual(fromParam(rulesParam(changedRules(r, D)), D), r);
  assert.equal(rulesParam(changedRules(D, D)), '');
});

test('a mangled link or saved value leaves the defaults', () => {
  assert.deepEqual(fromParam('nope:1,minAlpha:x,sheets,:,sheetTint:,constructor:1', D), D);
  assert.deepEqual(fromParam('minAlpha:900,sheetTint:-3', D), {...D, minAlpha: 1});
  for (const bad of [null, 7, 'x', [1], {minAlpha: 'high', sheets: 1}]) assert.deepEqual(withSaved(bad, D), D);
});
