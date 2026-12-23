/* Overture Maps' vector tiles: one PMTiles file per theme and monthly release, on a public, CORS-enabled bucket,
 * read by range requests. */
import { PMTiles } from 'pmtiles';
import { overtureReleases } from './sources.js';

const opened = new Map();
/** A theme's archive from the newest release that has it, and that release: {archive, release}. */
export function overture(theme) {
  if (!opened.has(theme)) opened.set(theme, open(theme));
  return opened.get(theme);
}

async function open(theme) {
  let first;
  for (const release of await overtureReleases()) {
    const archive = new PMTiles(`https://overturemaps-extras-us-west-2.s3.us-west-2.amazonaws.com/tiles/${release}/${theme}.pmtiles`);
    try {
      await archive.getHeader();  // the archive keeps it, so this costs no extra request
      return {archive, release};
    } catch (err) {  // not uploaded yet, or already deleted
      first ??= err;
    }
  }
  throw new Error(`Overture Maps ${theme}: ${first.message}`, {cause: first});
}
