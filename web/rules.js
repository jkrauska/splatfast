/* Splat rules (fit.js's RULES) as saved settings and in shared links: only the ones that differ from the defaults. */

/** The rules that differ from the defaults. */
export const changedRules = (rules, defaults) => Object.fromEntries(Object.entries(rules).filter(([k, v]) => v !== defaults[k]));

/** Those as a URL parameter, like "sheets:1,minAlpha:0.5"; '' if none. */
export const rulesParam = changed => Object.entries(changed).map(([k, v]) => `${k}:${+v}`).join(',');

/** The defaults with a saved object's values over them; anything unknown or of the wrong type is left out. */
export function withSaved(saved, defaults) {
  const rules = {...defaults};
  for (const [k, v] of Object.entries(saved || {})) if (Object.hasOwn(defaults, k) && typeof v === typeof defaults[k]) rules[k] = v;
  return rules;
}

/** The same from a link's parameter. Every number among the rules is a share, 0 to 1. */
export function fromParam(text, defaults) {
  const saved = {};
  for (const part of text.split(',')) {
    const [k, v] = part.split(':'), num = v?.trim() ? Number(v) : NaN;
    if (Number.isFinite(num)) saved[k] = typeof defaults[k] === 'boolean' ? num !== 0 : Math.min(1, Math.max(0, num));
  }
  return withSaved(saved, defaults);
}
