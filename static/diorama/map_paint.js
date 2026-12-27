// The two large pictures painted for each map: its floor, and one laid over its roofs. environment.js paints them in the
// page, or has map_paint_worker.js do it while the rest of the 3D view starts.
import { TILE_DOOR, bakeFloor, buildTileField, makeSunSampler } from './env_bake.js?v=29';
import { GROUNDS, paintYard } from './env_floor.js?v=4';
import { bakeRoofCanvas } from './env_roofs.js?v=4';
import { buildWallGeometry } from './env_walls.js?v=33';

const styleOf = (mapPayload) => (typeof mapPayload.theme?.style === 'string' ? mapPayload.theme.style : 'asphalt');

export function paintFloor(canvas, mapPayload, field, sunVis, quality) {
  const style = styleOf(mapPayload);
  const isYard = Object.hasOwn(GROUNDS, style);
  const big = quality === 'high' && (isYard || Math.max(field.w, field.h) >= 96);
  bakeFloor(canvas, mapPayload, field, sunVis, {
    size: quality === 'low' ? 1024 : (big ? 3072 : 2048),
    lightRes: quality === 'low' ? 512 : 1024,
    paintYard: isYard ? (g, o) => paintYard(g, { ...o, style, speckle: quality !== 'high' }) : null,
  });
}

export function paintRoofs(canvas, mapPayload, field, wallGeo, quality) {
  bakeRoofCanvas(canvas, field, wallGeo.roofPlan, wallGeo.roofCasters, {
    size: quality === 'low' ? 1024 : quality !== 'high' ? 2048 : Math.max(field.w, field.h) >= 96 ? 4096 : 3072,
    style: styleOf(mapPayload),
    shadowTint: (mapPayload.theme || {}).shadowTint,
  });
}

/** One picture ('floor' or 'roof') as an ImageBitmap, already the way up WebGL wants it; null when there is none. */
export async function paintPicture({ kind, mapPayload, tiles, quality }) {
  const field = buildTileField(tiles, mapPayload.w || 64, mapPayload.h || 64);
  const canvas = new OffscreenCanvas(1, 1);
  if (kind === 'floor') {
    paintFloor(canvas, mapPayload, field, makeSunSampler(field), quality);
  } else {
    const wallGeo = buildWallGeometry(field, mapPayload.theme || {});
    if (wallGeo.roofPlan.roofs.length === 0) return null;
    paintRoofs(canvas, mapPayload, field, wallGeo, quality);
  }
  return createImageBitmap(canvas, { imageOrientation: 'flipY', premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
}

function hashTiles(tiles) {
  let hsh = 2166136261;
  for (let i = 0; i < tiles.length; i++) hsh = Math.imul(hsh ^ tiles[i], 16777619);
  return hsh >>> 0;
}

/** Everything the two pictures depend on. */
export function pictureKey(mapPayload, tiles, quality) {
  const mapW = mapPayload.w || 64;
  const mapH = mapPayload.h || 64;
  const mapTheme = mapPayload.theme || {};
  const style = typeof mapTheme.style === 'string' ? mapTheme.style : 'asphalt';
  return `${quality}|m${mapPayload.map_id ?? 0}|${mapW}x${mapH}|${style}|${mapTheme.floor || ''}|${mapTheme.floorIndoor || ''}|${mapTheme.accent || ''}|${Array.isArray(mapTheme.shadowTint) ? mapTheme.shadowTint.join(',') : ''}|${(mapPayload.site_a || []).join(',')}|${(mapPayload.site_b || []).join(',')}|${hashTiles(tiles)}`;
}

/**
 * Tiles to build a map from when it is shown part-way through a round (#373).
 *
 * Door leaves get an instance and a record only for tiles that are TILE_DOOR at build
 * time, and so do the jambs, lintel and floor bake. A viewer that starts after a breach
 * therefore has to build from the round's first map and then breach the doors, or it can
 * never put them back when the replay is scrubbed to before the breach.
 * Returns initTiles when they differ from tiles only where initTiles holds a door,
 * and null otherwise (no usable round start, or nothing breached yet).
 */
export function doorBaseTiles(initTiles, tiles) {
  if (!initTiles || !tiles || initTiles === tiles || initTiles.length !== tiles.length) return null;
  let breached = false;
  for (let i = 0; i < tiles.length; i++) {
    const a = initTiles[i] || 0;
    if (a === (tiles[i] || 0)) continue;
    if (a !== TILE_DOOR) return null;
    breached = true;
  }
  return breached ? initTiles : null;
}

/** The tiles a map is built from: the round's first ones when the current ones only add breached doors to them. */
const tilesToBuild = (mapPayload) => doorBaseTiles(mapPayload.init_tiles, mapPayload.tiles) || mapPayload.tiles;

// The pictures of the first map, painted by a worker each while the rest starts.
let job = null;

export function preparePictures(mapPayload, quality) {
  if (typeof Worker !== 'function' || typeof OffscreenCanvas !== 'function' || typeof createImageBitmap !== 'function') return;
  const tiles = tilesToBuild(mapPayload);
  const key = pictureKey(mapPayload, tiles, quality);
  if (job && job.key === key) return;
  stopPictures();
  job = { key, floor: startPicture('floor'), roof: startPicture('roof') };

  function startPicture(kind) {
    const picture = { settled: false, bitmap: null, show: null, giveUp: () => settle(null) };
    let worker = null;
    let timeout = null;
    const settle = (bitmap) => {
      if (picture.settled) return;
      picture.settled = true;
      picture.bitmap = bitmap;
      clearTimeout(timeout);
      if (worker) worker.terminate();
      if (picture.show) picture.show();
    };
    try {
      worker = new Worker(new URL('./map_paint_worker.js?v=1', import.meta.url), { type: 'module' });
      worker.onmessage = ({ data }) => settle(data);
      worker.onerror = () => settle(null);
      timeout = setTimeout(() => settle(null), 12000);
      worker.postMessage({ kind, mapPayload, tiles, quality });
    } catch (_) {
      settle(null);
    }
    return picture;
  }
}

/** Ends the workers. A texture still waiting for one is painted by the page: nothing may wait for a picture that never comes. */
export function stopPictures() {
  if (!job) return;
  const { floor, roof } = job;
  job = null;
  floor.giveUp();
  roof.giveUp();
}

/** The picture being painted, or already painted, for this map; null when there is none and the page has to paint it. */
export function pictureInHand(kind, key) {
  const picture = job && job.key === key ? job[kind] : null;
  return picture && !(picture.settled && !picture.bitmap) ? picture : null;
}
