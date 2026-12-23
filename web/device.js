/* What this device can take: its memory, CPU cores and GPU as far as the browser tells, and the scene size and
 * detail that suit them. */

// GB, the page's process at its peak in desktop Chrome over Alamo Square, a dense survey (~100 returns/m²), so
// most places need less: 1 km took 1.8 (low), 2.6 (medium) and 4.6 (high); 500 m took 1.1, 1.6 and 3.2; 100 m
// took 0.7. "max" is a guess: how much it reads depends on the survey.
const BASE = 0.7, PER_KM = {low: 1.1, medium: 1.9, high: 3.9, max: 5};
/** GB of memory a tile of this size (m) and detail can take at its peak, roughly. */
export const need = (size, detail) => BASE + PER_KM[detail] * size / 1000;

const SMALL = 8;  // GB: with this much memory or less, scenes are held to a share of it...
const SHARE = 0.35;  // ...because the system, the browser and other tabs need the rest
const FEW_CORES = 2;
const SOFTWARE = /swiftshader|llvmpipe|softpipe|software|basic render/i;  // WebGL drawn by the CPU
const STEPS = [[1000, 'high'], [1000, 'medium'], [500, 'medium'], [500, 'low'], [100, 'high']];  // best first

/** The best scene that needs less than this one, for after it was too much: {size, detail}, or null at the lightest. */
export function lighter(size, detail, sizes) {
  const next = [...STEPS, [100, 'medium'], [100, 'low']].find(([s, d]) => sizes.includes(s) && s <= size && need(s, d) < need(size, detail));
  return next ? {size: next[0], detail: next[1]} : null;
}

/** {memory: GB or undefined (only Chromium browsers tell, rounded, and only on https), cores, gpu: the
 *  renderer's name, or null without WebGL 2, platform}. */
export function thisDevice() {
  const gl = document.createElement('canvas').getContext('webgl2'), dbg = gl?.getExtension('WEBGL_debug_renderer_info');
  const gpu = gl && String(gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
  gl?.getExtension('WEBGL_lose_context')?.loseContext();
  return {memory: navigator.deviceMemory, cores: navigator.hardwareConcurrency, gpu, platform: navigator.userAgentData?.platform};
}

/** The best of STEPS (among the sizes on offer) for a device: {size, detail}, whether it is short of memory
 *  (small) or compute (slow), notes: why, for people, and tooBig(size, detail): could that run it out of memory? */
export function advise({memory, cores, gpu}, sizes) {
  const small = memory <= SMALL, software = SOFTWARE.test(gpu), slow = cores <= FEW_CORES || software;
  const budget = small ? memory * SHARE : Infinity, steps = STEPS.filter(([s]) => sizes.includes(s));
  const [size, detail] = steps.find(([s, d]) => need(s, d) <= budget && !(slow && s > 500)) ?? steps.at(-1);
  const notes = [];
  if (small) notes.push(`This device reports about ${memory} GB of memory: scenes above ${size} m at ${detail} detail may crash the tab.`);
  if (cores <= FEW_CORES) notes.push(`It has ${cores} CPU ${cores === 1 ? 'core' : 'cores'}, so scenes will build slowly.`);
  if (software) notes.push('The browser is drawing without a graphics chip, so moving around will be slow.');
  return {size, detail, small, slow, notes, tooBig: (s, d) => small && need(s, d) > Math.max(budget, need(size, detail))};
}
