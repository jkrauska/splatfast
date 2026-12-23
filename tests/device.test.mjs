import { test } from 'node:test';
import assert from 'node:assert/strict';
import { advise, lighter, need } from '../web/device.js';

const SIZES = [100, 500, 750, 1000, 1250, 1500, 2000], GPU = 'ANGLE (Intel, Mesa Intel(R) UHD Graphics 600)';
const pick = (dev, sizes = SIZES) => { const a = advise({cores: 8, gpu: GPU, ...dev}, sizes); return `${a.size} ${a.detail}`; };

test('scene size and detail follow the device\'s memory', () => {
  assert.equal(pick({memory: 32}), '1000 high');
  assert.equal(pick({memory: 16}), '1000 high');
  assert.equal(pick({memory: 8}), '1000 medium');
  assert.equal(pick({memory: 4}), '500 low');
  assert.equal(pick({memory: 2}), '100 high');
  assert.equal(pick({memory: undefined}), '1000 high');  // Safari and Firefox don't say
  assert.equal(pick({memory: 4}, [100]), '100 high');  // phones
});

test('few cores or no GPU: smaller scenes, and the notes say why', () => {
  assert.equal(pick({memory: 16, cores: 2}), '500 medium');
  assert.equal(pick({memory: 16, gpu: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device), SwiftShader driver)'}), '500 medium');
  assert.match(advise({memory: 4, cores: 2, gpu: GPU}, SIZES).notes.join(' '), /4 GB.*2 CPU cores/);
  assert.deepEqual(advise({memory: 16, cores: 8, gpu: GPU}, SIZES).notes, []);
});

test('too big: only what a small device could run out of memory on, never its own suggestion', () => {
  for (const memory of [0.5, 1, 2, 4, 8]) {
    const a = advise({memory, cores: 4, gpu: GPU}, SIZES);
    assert.ok(!a.tooBig(a.size, a.detail), `${memory} GB`);
    assert.ok(a.tooBig(1000, 'high'), `${memory} GB`);
  }
  for (const memory of [16, undefined]) assert.ok(!advise({memory, cores: 8, gpu: GPU}, SIZES).tooBig(2000, 'max'));
});

test('after a graphics crash: always something that needs less, down to the lightest', () => {
  assert.deepEqual(lighter(2000, 'high', SIZES), {size: 1000, detail: 'high'});
  assert.deepEqual(lighter(1000, 'high', SIZES), {size: 1000, detail: 'medium'});
  assert.deepEqual(lighter(100, 'high', [100]), {size: 100, detail: 'medium'});  // phones
  assert.equal(lighter(100, 'low', SIZES), null);
  for (const size of SIZES) for (const detail of ['low', 'medium', 'high', 'max']) {
    const l = lighter(size, detail, SIZES);
    if (l) assert.ok(need(l.size, l.detail) < need(size, detail) && l.size <= size, `${size} ${detail}`);
  }
});
