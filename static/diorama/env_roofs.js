/**
 * Rooftops of the solid wall blocks: what stands on them and how their decks have aged.
 *
 * Real roofs are mostly bare, so planRoofs() puts a few related units together (a row of
 * condensers and its pipe, a packaged unit and its exhausts, two chimneys and an aerial)
 * and leaves the rest of each deck empty. bakeRoofCanvas() then paints one map-sized
 * picture that multiplies the deck texture: membrane seams, repairs, dried puddles, dirt
 * under the parapets and the sun shadow of every unit and parapet.
 *
 * Everything is deterministic and runs once per map. planRoofs() and emitRoofUnits() need
 * no DOM. Units obey the same limits as the large assemblies of env_walls.js: they stay
 * between the parapets, rise at most ROOF_UNIT_MAX_RISE above the deck, and anything
 * taller than the parapet keeps its distance from the north edge, where it would
 * otherwise hide the ground (and the operators) behind the building.
 */
import * as THREE from '../vendor/three.module.min.js';
import { SUN_DIR, makeRng } from './common.js?v=25';
import { resolveShadowTint, valueNoiseCanvas } from './env_bake.js?v=28';

export const ROOF_UNIT_MAX_RISE = 0.65;
export const PARAPET_RISE = 0.2; // parapet top above the deck
const SUB = 4; // planning cells per tile; one is about the parapet's width
const CLUSTER_AREA = { plant: 105, town: 125, desert: 95, ruin: 240 }; // m2 of deck per group of units
const CLUSTER_SPACING = 7; // m between groups on the same roof
const ROOF_GAIN = 2.6; // undoes BASE_TONE, so that the picture can brighten a deck as well as darken it
const BASE_TONE = 166;

// Shadow direction, and the edge of the sun's disc for a soft penumbra (same spread as the floor bake).
const SUN_AZ = Math.atan2(SUN_DIR.z, SUN_DIR.x);
const SUN_ELEV = Math.atan2(SUN_DIR.y, Math.hypot(SUN_DIR.x, SUN_DIR.z));
export const SHADOW_CASTS = [
  [0, 0], [0.075, 0], [-0.075, 0], [0, 0.06], [0, -0.06],
  [0.05, 0.045], [-0.05, 0.045], [0.05, -0.045], [-0.05, -0.045],
].map(([da, de]) => {
  const reach = 1 / Math.tan(SUN_ELEV + de);
  return [-Math.cos(SUN_AZ + da) * reach, -Math.sin(SUN_AZ + da) * reach];
});

/** Which family of rooftops a map style gets. */
export function roofFamily(style) {
  if (style === 'cobble') return 'town';
  if (style === 'sandstone') return 'desert';
  if (style === 'moss') return 'ruin';
  return 'plant';
}

/** Decks are quieter than the coping around them: fired clay above all has lost its red to sun and lichen. */
export function fadeDeck(colour, style) {
  return roofFamily(style) === 'town' ? colour.lerp(new THREE.Color(0x8d7763), 0.3) : colour;
}

// ---- Groups of units. Sizes and offsets are in planning cells (0.25 m); `tall` units rise above the
// parapet. A group is laid out along +a (across b) and may be turned by 90 degrees when placed.
const part = (type, a, b, la, lb, tall = true) => ({ type, a, b, la, lb, tall });
const RECIPES = {
  plant: [
    { w: 4, make: (r) => {
      const n = 2 + (r() < 0.5 ? 1 : 0);
      const parts = [];
      for (let i = 0; i < n; i++) parts.push(part('condenser', i * 5, 0, 4, 4));
      parts.push(part('pipe', n * 5 - 1, 1, 6, 1, false));
      return parts;
    } },
    { w: 4, make: (r) => [part('package', 0, 0, 10, 6), ...(r() < 0.7 ? [part('vent', 12, 1, 2, 2), part('vent', 12, 4, 2, 2)] : [])] },
    { w: 3, make: () => [part('package', 0, 0, 10, 6), part('condenser', 11, 1, 4, 4)] },
    { w: 2, make: () => [part('skylight', 0, 0, 5, 4), part('skylight', 7, 0, 5, 4), part('skylight', 14, 0, 5, 4)] },
    { w: 2, make: () => [part('hatch', 0, 0, 4, 4, false), part('vent', 6, 1, 2, 2)] },
  ],
  town: [
    { w: 4, make: (r) => { const l = 3 + Math.floor(r() * 4); return [part('chimney', 0, 0, l, 3), part('dish', l + 2, 0, 3, 3)]; } },
    { w: 4, make: (r) => [part('chimney', 0, 0, 3 + Math.floor(r() * 4), 3)] },
    { w: 3, make: () => [part('rooflight', 0, 0, 4, 4, false), part('rooflight', 6, 0, 4, 4, false)] },
    { w: 1, make: () => [part('chimney', 0, 0, 3, 3), part('chimney', 5, 1, 5, 3)] },
  ],
  desert: [
    { w: 3, make: () => [part('tank', 0, 0, 5, 5), part('pipe', 5, 2, 6, 1, false)] },
    { w: 3, make: () => [part('tank', 0, 0, 5, 5), part('tank', 6, 0, 5, 5)] },
    { w: 3, make: () => [part('condenser', 0, 0, 4, 4), part('dish', 6, 0, 3, 3)] },
    { w: 2, make: () => [part('hatch', 0, 0, 4, 4, false)] },
  ],
  ruin: [
    { w: 1, make: (r) => { // a few fallen blocks, no two heaps alike
      const parts = [];
      for (let i = 0, a = 0; i < 2 + r() * 4; i++) {
        const l = 2 + Math.floor(r() * 4);
        parts.push(part('stone', a, Math.floor(r() * 5), l, 2 + Math.floor(r() * 3), false));
        a += l + (r() < 0.6 ? 0 : 1);
      }
      return parts;
    } },
  ],
};
// When a roof is too small for any group.
const SMALL = {
  plant: [part('vent', 0, 0, 2, 2)], town: [part('chimney', 0, 0, 3, 3)],
  desert: [part('vent', 0, 0, 2, 2)], ruin: [part('stone', 0, 0, 2, 2, false)],
};

/**
 * Plans every roof of a map. `parapet` is the parapet width in metres and `claimed` marks the
 * tiles already used by the large assemblies.
 * Returns { roofs: [{ id, area, tone, units }], units, parapets, roofOf }, where a unit is
 * { type, x0, z0, x1, z1, yRoof, turned, seed } in metres, parapets are the rectangles that
 * shade the decks, and roofOf[tile] is the roof number or -1.
 */
export function planRoofs(field, { style = 'asphalt', claimed = null } = {}) {
  const { w, h, wallH, block } = field;
  const W = w * SUB;
  const Hh = h * SUB;
  const isBlock = (x, y) => x >= 0 && y >= 0 && x < w && y < h && block[y * w + x] === 1;
  const deck = new Uint8Array(W * Hh); // 1 = open deck
  for (let ty = 0; ty < h; ty++) {
    for (let tx = 0; tx < w; tx++) {
      if (!isBlock(tx, ty)) continue;
      for (let j = 0; j < SUB; j++) {
        const dz = j === 0 ? -1 : j === SUB - 1 ? 1 : 0;
        for (let i = 0; i < SUB; i++) {
          const dx = i === 0 ? -1 : i === SUB - 1 ? 1 : 0;
          if ((dx && !isBlock(tx + dx, ty)) || (dz && !isBlock(tx, ty + dz)) || (dx && dz && !isBlock(tx + dx, ty + dz))) continue;
          deck[(ty * SUB + j) * W + tx * SUB + i] = 1;
        }
      }
    }
  }

  const free = Uint8Array.from(deck);
  if (claimed) for (let y = 0; y < Hh; y++) for (let x = 0; x < W; x++) if (claimed[((y / SUB) | 0) * w + ((x / SUB) | 0)]) free[y * W + x] = 0;
  const allFree = (grid, x0, y0, x1, y1) => {
    if (x0 < 0 || y0 < 0 || x1 > W || y1 > Hh) return false;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (!grid[y * W + x]) return false;
    return true;
  };

  const roofOf = new Int32Array(w * h).fill(-1);
  const roofs = [];
  const units = [];
  const family = roofFamily(style);
  const recipes = RECIPES[family];
  const stack = [];
  for (let s = 0; s < w * h; s++) {
    if (block[s] !== 1 || roofOf[s] !== -1) continue;
    const id = roofs.length;
    const tiles = [];
    roofOf[s] = id;
    stack.push(s);
    while (stack.length) {
      const c = stack.pop();
      tiles.push(c);
      const cx = c % w;
      const cy = (c / w) | 0;
      for (const [nx, ny] of [[cx + 1, cy], [cx - 1, cy], [cx, cy + 1], [cx, cy - 1]]) {
        if (!isBlock(nx, ny)) continue;
        const n = ny * w + nx;
        if (roofOf[n] !== -1 || Math.abs(wallH[n] - wallH[s]) > 1e-3) continue;
        roofOf[n] = id;
        stack.push(n);
      }
    }
    const rng = makeRng(Math.imul(s + 1, 2654435761) ^ (tiles.length * 40503));
    for (let i = 0; i < 4; i++) rng(); // the generator's first values follow the seed too closely
    const hasLarge = Boolean(claimed && tiles.some((t) => claimed[t]));
    const roof = { id, area: tiles.length, tone: rng(), units: [] };
    roofs.push(roof);
    const yRoof = wallH[s] - PARAPET_RISE;

    const centres = [];
    const tryPlace = (parts, tries) => {
      let la = 0, lb = 0;
      for (const p of parts) { la = Math.max(la, p.a + p.la); lb = Math.max(lb, p.b + p.lb); }
      for (let k = 0; k < tries; k++) {
        const t = tiles[Math.floor(rng() * tiles.length)];
        const turned = rng() < 0.5;
        const ox = (t % w) * SUB + Math.floor(rng() * SUB);
        const oy = ((t / w) | 0) * SUB + Math.floor(rng() * SUB);
        const mx = (ox + (turned ? lb : la) / 2) / SUB;
        const mz = (oy + (turned ? la : lb) / 2) / SUB;
        if (centres.some(([x, z]) => Math.hypot(x - mx, z - mz) < CLUSTER_SPACING)) continue;
        const placed = parts.map((p) => {
          const x0 = ox + (turned ? p.b : p.a);
          const y0 = oy + (turned ? p.a : p.b);
          return { p, x0, y0, x1: x0 + (turned ? p.lb : p.la), y1: y0 + (turned ? p.la : p.lb) };
        });
        // Clear deck around each unit; two more cells to the north for the ones above the parapet.
        if (!placed.every((q) => allFree(free, q.x0, q.y0, q.x1, q.y1) && allFree(deck, q.x0, q.y0 - (q.p.tall ? 2 : 0), q.x1, q.y1))) continue;
        centres.push([mx, mz]);
        for (const q of placed) {
          for (let y = q.y0; y < q.y1; y++) for (let x = q.x0; x < q.x1; x++) free[y * W + x] = 0;
          const u = {
            type: q.p.type, x0: q.x0 / SUB, z0: q.y0 / SUB, x1: q.x1 / SUB, z1: q.y1 / SUB,
            yRoof, turned, seed: Math.floor(rng() * 65536), roof: id,
          };
          roof.units.push(u);
          units.push(u);
        }
        return true;
      }
      return false;
    };

    const want = Math.max(hasLarge ? 0 : 1, Math.round(tiles.length / CLUSTER_AREA[family]));
    let last = null;
    for (let k = 0; k < want; k++) {
      const choice = recipes.length > 1 ? recipes.filter((r) => r !== last) : recipes; // never the same group twice running
      let pick = rng() * choice.reduce((sum, r) => sum + r.w, 0);
      let recipe = choice[0];
      for (const r of choice) { recipe = r; pick -= r.w; if (pick < 0) break; }
      last = recipe;
      if (!tryPlace(recipe.make(rng), 60) && !hasLarge) tryPlace(SMALL[family], 30);
    }
  }

  // Parapets that can shade a deck, merged into rectangles.
  const parapets = [];
  const used = new Uint8Array(W * Hh);
  const solid = (x, y) => isBlock((x / SUB) | 0, (y / SUB) | 0) && !deck[y * W + x] && !used[y * W + x];
  for (let y = 0; y < Hh; y++) {
    for (let x = 0; x < W; x++) {
      if (!solid(x, y)) continue;
      let x1 = x + 1;
      while (x1 < W && solid(x1, y)) x1++;
      let y1 = y + 1;
      grow: for (; y1 < Hh; y1++) for (let k = x; k < x1; k++) if (!solid(k, y1)) break grow;
      for (let yy = y; yy < y1; yy++) for (let xx = x; xx < x1; xx++) used[yy * W + xx] = 1;
      parapets.push({ x0: x / SUB, z0: y / SUB, x1: x1 / SUB, z1: y1 / SUB, rise: PARAPET_RISE });
    }
  }
  return { roofs, units, parapets, roofOf };
}

// ---- Unit geometry -----------------------------------------------------------
const col = (hex, k = 1) => new THREE.Color(hex).multiplyScalar(k);
const COL = {
  paint: col(0xa9aca8), paintSide: col(0x868a88), paintAged: col(0x97968c), paintAgedSide: col(0x77766e),
  seam: col(0x4c4f50), coil: col(0x2b2f33), coilHi: col(0x5b6064), pit: col(0x0e1012), pitWall: col(0x2a2d30),
  blade: col(0x3f4449), guard: col(0x9ea3a5), steel: col(0x8c9194), steelSide: col(0x5d6265),
  rail: col(0x3b3e41), pipe: col(0x6a6e70), wrap: col(0xb4b2a8), wrapSide: col(0x7d7c74),
  glass: col(0x141c24), glassHi: col(0x33424f), frame: col(0x9da2a4), frameSide: col(0x64696c),
  brick: col(0x8f5f49), brickSide: col(0x7a4f3d), stuccoTop: col(0xa69a86), pot: col(0x9c5a3c), soot: col(0x120f0d),
  dish: col(0xb9bab6), dishSide: col(0x74777a), tank: col(0xb3b6b6), tankSide: col(0x8d9192), tankDark: col(0x2c3033), tankDarkSide: col(0x1d2022),
  stone: col(0x7c8074), stoneSide: col(0x565b50),
};

/** Upright cylinder or cone frustum, optionally open at the top. */
function drum(g, cx, cz, r0, r1, y0, y1, top, side, { segs = 20, ao = 0.6, cap = true } = {}) {
  const lo = side.clone().multiplyScalar(ao);
  for (let k = 0; k < segs; k++) {
    const a = (k / segs) * Math.PI * 2;
    const b = ((k + 1) / segs) * Math.PI * 2;
    const m = (a + b) / 2;
    const ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b);
    g.quad([cx + ca * r0, y0, cz + sa * r0], [cx + cb * r0, y0, cz + sb * r0], [cx + cb * r1, y1, cz + sb * r1], [cx + ca * r1, y1, cz + sa * r1],
      lo, lo, side, side, [Math.cos(m), 0.05, Math.sin(m)]);
    if (cap) g.tri([cx, y1, cz], [cx + ca * r1, y1, cz + sa * r1], [cx + cb * r1, y1, cz + sb * r1], top, top, top, [0, 1, 0]);
  }
}

/** Flat ring facing up. */
function ring(g, cx, cz, r0, r1, y, inner, outer, segs = 24) {
  for (let k = 0; k < segs; k++) {
    const a = (k / segs) * Math.PI * 2;
    const b = ((k + 1) / segs) * Math.PI * 2;
    g.quad([cx + Math.cos(a) * r0, y, cz + Math.sin(a) * r0], [cx + Math.cos(b) * r0, y, cz + Math.sin(b) * r0],
      [cx + Math.cos(b) * r1, y, cz + Math.sin(b) * r1], [cx + Math.cos(a) * r1, y, cz + Math.sin(a) * r1], inner, inner, outer, outer, [0, 1, 0]);
  }
}

/** A fan set into the top of a housing at height y: dark throat, blades, hub and wire guard. */
function fan(g, cx, cz, r, y, seed) {
  drum(g, cx, cz, r * 1.12, r * 1.06, y, y + 0.035, COL.paint, COL.paintSide, { cap: false, segs: 24, ao: 0.8 });
  ring(g, cx, cz, r * 0.94, r * 1.06, y + 0.035, COL.steel, COL.paint);
  ring(g, cx, cz, 0, r * 0.94, y + 0.004, COL.pit, COL.pitWall);
  const turn = (seed % 97) / 97;
  for (let k = 0; k < 5; k++) {
    const a = (k / 5 + turn) * Math.PI * 2;
    const at = (rr, t) => [cx + Math.cos(t) * rr, y + 0.012, cz + Math.sin(t) * rr];
    g.quad(at(r * 0.2, a), at(r * 0.88, a + 0.12), at(r * 0.88, a + 0.72), at(r * 0.2, a + 0.55), COL.blade, COL.blade, COL.pitWall, COL.pitWall, [0, 1, 0]);
  }
  drum(g, cx, cz, r * 0.22, r * 0.18, y + 0.006, y + 0.03, COL.steel, COL.steelSide, { segs: 10 });
  for (const rr of [0.45, 0.7]) ring(g, cx, cz, r * rr - 0.006, r * rr + 0.006, y + 0.037, COL.guard, COL.guard);
  const s = r * 0.95;
  g.box(cx - s, y + 0.036, cz - 0.007, cx + s, y + 0.044, cz + 0.007, COL.guard, COL.guard, 0.9);
  g.box(cx - 0.007, y + 0.036, cz - s, cx + 0.007, y + 0.044, cz + s, COL.guard, COL.guard, 0.9);
}

/** Louvred panel on a south (+z) wall. */
function louvres(g, x0, x1, y0, y1, z) {
  g.quad([x0, y0, z + 0.003], [x1, y0, z + 0.003], [x1, y1, z + 0.003], [x0, y1, z + 0.003], COL.coil, COL.coil, COL.coil, COL.coil, [0, 0, 1]);
  const n = Math.max(3, Math.round((y1 - y0) / 0.055));
  const p = (y1 - y0) / n;
  for (let k = 0; k < n; k++) g.box(x0, y0 + k * p + p * 0.45, z, x1, y0 + k * p + p * 0.8, z + 0.018, COL.coilHi, COL.coilHi, 0.6);
}

const BUILD = {
  condenser(g, u, box) {
    const aged = (u.seed & 3) === 0;
    const top = aged ? COL.paintAged : COL.paint;
    const side = aged ? COL.paintAgedSide : COL.paintSide;
    const y = u.yRoof;
    const { x0, z0, x1, z1 } = box(0.05);
    for (const z of [z0 + 0.12, z1 - 0.2]) g.box(x0 - 0.03, y, z, x1 + 0.03, y + 0.07, z + 0.08, COL.rail, COL.rail, 0.6);
    g.box(x0, y + 0.07, z0, x1, y + 0.56, z1, top, side, 0.62);
    louvres(g, x0 + 0.06, x1 - 0.06, y + 0.13, y + 0.5, z1);
    fan(g, (x0 + x1) / 2, (z0 + z1) / 2, Math.min(x1 - x0, z1 - z0) * 0.4, y + 0.56, u.seed);
    return [[x0, z0, x1, z1, 0.57]];
  },
  package(g, u, box) {
    const y = u.yRoof;
    const { x0, z0, x1, z1 } = box(0.06);
    const alongX = x1 - x0 > z1 - z0;
    g.box(x0 + 0.05, y, z0 + 0.05, x1 - 0.05, y + 0.1, z1 - 0.05, COL.rail, COL.rail, 0.6); // roof curb
    g.box(x0, y + 0.1, z0, x1, y + 0.55, z1, COL.paint, COL.paintSide, 0.62);
    const L = alongX ? x1 - x0 : z1 - z0;
    const at = (t) => (alongX ? x0 : z0) + L * t;
    // Panel joints across the lid, a raised filter lid at one end, two fans at the other.
    for (const t of [0.3, 0.62]) {
      if (alongX) g.box(at(t) - 0.008, y + 0.55, z0, at(t) + 0.008, y + 0.556, z1, COL.seam, COL.seam);
      else g.box(x0, y + 0.55, at(t) - 0.008, x1, y + 0.556, at(t) + 0.008, COL.seam, COL.seam);
    }
    const lid = alongX ? [at(0.04), z0 + 0.08, at(0.26), z1 - 0.08] : [x0 + 0.08, at(0.04), x1 - 0.08, at(0.26)];
    g.box(lid[0], y + 0.55, lid[1], lid[2], y + 0.6, lid[3], COL.paintAged, COL.paintAgedSide, 0.8);
    const r = Math.min(alongX ? z1 - z0 : x1 - x0, L * 0.34) * 0.36;
    const mid = alongX ? (z0 + z1) / 2 : (x0 + x1) / 2;
    for (const t of [0.46, 0.81]) fan(g, alongX ? at(t) : mid, alongX ? mid : at(t), r * (t < 0.6 ? 0.82 : 1), y + 0.55, u.seed + t * 100);
    if (alongX) {
      louvres(g, at(0.66), at(0.97), y + 0.17, y + 0.48, z1);
      for (const t of [0.3, 0.62]) g.box(at(t) - 0.008, y + 0.12, z1, at(t) + 0.008, y + 0.54, z1 + 0.004, COL.seam, COL.seam);
      g.box(at(0.42), y + 0.2, z1, at(0.5), y + 0.42, z1 + 0.05, COL.steel, COL.steelSide); // isolator box
    } else {
      louvres(g, x0 + 0.12, x1 - 0.12, y + 0.17, y + 0.48, z1);
    }
    return [[x0, z0, x1, z1, 0.55]];
  },
  vent(g, u, box) {
    const { x0, z0, x1, z1 } = box(0);
    const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2, y = u.yRoof;
    drum(g, cx, cz, 0.2, 0.13, y, y + 0.05, COL.rail, COL.rail, { segs: 16 }); // flashing
    drum(g, cx, cz, 0.1, 0.1, y + 0.05, y + 0.32, COL.pit, COL.steelSide, { segs: 16 });
    drum(g, cx, cz, 0.19, 0.17, y + 0.3, y + 0.36, COL.steel, COL.steelSide, { segs: 18 });
    drum(g, cx, cz, 0.17, 0.03, y + 0.36, y + 0.42, COL.steel, COL.steel, { segs: 18, ao: 0.9 });
    return [[cx - 0.15, cz - 0.15, cx + 0.15, cz + 0.15, 0.38]];
  },
  skylight(g, u, box) {
    const { x0, z0, x1, z1 } = box(0.04);
    const y = u.yRoof;
    g.box(x0, y, z0, x1, y + 0.2, z1, COL.frame, COL.frameSide, 0.6);
    const i = 0.07, a = x0 + i, b = x1 - i, c = z0 + i, d = z1 - i, m = [(a + b) / 2, y + 0.42, (c + d) / 2];
    g.tri([a, y + 0.205, c], [b, y + 0.205, c], m, COL.glassHi, COL.glassHi, COL.glassHi, [0, 1, -1]);
    g.tri([b, y + 0.205, c], [b, y + 0.205, d], m, COL.glass, COL.glass, COL.glass, [1, 1, 0]);
    g.tri([b, y + 0.205, d], [a, y + 0.205, d], m, COL.glass, COL.glass, COL.glass, [0, 1, 1]);
    g.tri([a, y + 0.205, d], [a, y + 0.205, c], m, COL.glassHi, COL.glassHi, COL.glassHi, [-1, 1, 0]);
    return [[x0, z0, x1, z1, 0.2], [x0 + 0.3, z0 + 0.25, x1 - 0.3, z1 - 0.25, 0.36]];
  },
  pipe(g, u, box) {
    const { x0, z0, x1, z1 } = box(0);
    const y = u.yRoof;
    const alongX = x1 - x0 > z1 - z0;
    const L = alongX ? x1 - x0 : z1 - z0;
    const c = alongX ? (z0 + z1) / 2 : (x0 + x1) / 2;
    const run = (off, half, top, side, y1) => (alongX
      ? g.box(x0, y + 0.06, c + off - half, x1, y1, c + off + half, top, side)
      : g.box(c + off - half, y + 0.06, z0, c + off + half, y1, z1, top, side));
    run(-0.045, 0.034, COL.wrap, COL.wrapSide, y + 0.13);
    run(0.045, 0.018, COL.pipe, COL.pipe, y + 0.1);
    for (let t = 0.2; t < L; t += 0.55) {
      const p = (alongX ? x0 : z0) + t;
      if (alongX) g.box(p, y, c - 0.11, p + 0.07, y + 0.06, c + 0.11, COL.rail, COL.rail);
      else g.box(c - 0.11, y, p, c + 0.11, y + 0.06, p + 0.07, COL.rail, COL.rail);
    }
    return [[alongX ? x0 : c - 0.08, alongX ? c - 0.08 : z0, alongX ? x1 : c + 0.08, alongX ? c + 0.08 : z1, 0.12]];
  },
  chimney(g, u, box) {
    const { x0, z0, x1, z1 } = box(0.08);
    const y = u.yRoof;
    const brick = (u.seed & 1) === 0;
    g.box(x0, y, z0, x1, y + 0.44, z1, brick ? COL.brick : COL.stuccoTop, brick ? COL.brickSide : COL.stuccoTop, 0.6);
    const cap = brick ? COL.brick : COL.stuccoTop;
    g.box(x0 - 0.04, y + 0.44, z0 - 0.04, x1 + 0.04, y + 0.5, z1 + 0.04, cap, cap, 0.8);
    const alongX = x1 - x0 >= z1 - z0;
    const L = alongX ? x1 - x0 : z1 - z0;
    const pots = Math.max(2, Math.round(L / 0.3));
    for (let k = 0; k < pots; k++) {
      const t = (k + 0.5) / pots;
      const cx = alongX ? x0 + L * t : (x0 + x1) / 2, cz = alongX ? (z0 + z1) / 2 : z0 + L * t;
      drum(g, cx, cz, 0.085, 0.07, y + 0.5, y + 0.64, COL.pot, COL.pot, { segs: 14, cap: false });
      ring(g, cx, cz, 0, 0.05, y + 0.625, COL.soot, COL.soot, 14);
      ring(g, cx, cz, 0.05, 0.07, y + 0.64, COL.pot, COL.pot, 14);
    }
    return [[x0, z0, x1, z1, 0.52]];
  },
  dish(g, u, box) {
    const { x0, z0, x1, z1 } = box(0);
    const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2, y = u.yRoof;
    g.box(cx - 0.12, y, cz - 0.12, cx + 0.12, y + 0.04, cz + 0.12, COL.rail, COL.rail);
    g.box(cx - 0.018, y + 0.04, cz - 0.018, cx + 0.018, y + 0.3, cz + 0.018, COL.steel, COL.steelSide);
    // A shallow bowl tilted to the south, as every dish on the roof would be.
    const R = 0.3, tilt = 0.75, ct = Math.cos(tilt), st = Math.sin(tilt);
    const p = (r, a, dep) => { const lx = Math.cos(a) * r, lz = Math.sin(a) * r; return [cx + lx, y + 0.33 - lz * st + dep * ct, cz + lz * ct + dep * st]; };
    for (let k = 0; k < 20; k++) {
      const a = (k / 20) * Math.PI * 2, b = ((k + 1) / 20) * Math.PI * 2;
      // The far lip of a bowl catches the sun, the near one shades it.
      const c = COL.dishSide.clone().lerp(COL.dish, 0.5 + 0.5 * Math.cos((a + b) / 2 - 0.65));
      g.quad(p(0.13, a, 0.012), p(0.13, b, 0.012), p(R, b, 0.06), p(R, a, 0.06), c, c, c, c, [0, ct, st]);
      g.tri(p(0, a, 0), p(0.13, a, 0.012), p(0.13, b, 0.012), c, c, c, [0, ct, st]);
      g.quad(p(R, a, 0.06), p(R, b, 0.06), p(R + 0.018, b, 0.055), p(R + 0.018, a, 0.055), COL.steelSide, COL.steelSide, COL.steelSide, COL.steelSide, [0, ct, st]);
    }
    const f = p(0, 0, 0.24);
    g.quad(p(R, 1.5, 0.05), p(R, 1.64, 0.05), p(0.015, 1.64, 0.24), p(0.015, 1.5, 0.24), COL.steelSide, COL.steelSide, COL.steelSide, COL.steelSide, [0, ct, st]);
    g.box(f[0] - 0.02, f[1] - 0.02, f[2] - 0.02, f[0] + 0.02, f[1] + 0.02, f[2] + 0.02, COL.rail, COL.rail);
    return [[cx - 0.22, cz - 0.14, cx + 0.22, cz + 0.14, 0.42]];
  },
  rooflight(g, u, box) {
    const { x0, z0, x1, z1 } = box(0.06);
    const y = u.yRoof;
    g.box(x0, y, z0, x1, y + 0.1, z1, COL.frameSide, COL.rail, 0.6);
    g.quad([x0 + 0.07, y + 0.104, z0 + 0.07], [x1 - 0.07, y + 0.104, z0 + 0.07], [x1 - 0.07, y + 0.104, z1 - 0.07], [x0 + 0.07, y + 0.104, z1 - 0.07],
      COL.glassHi, COL.glassHi, COL.glass, COL.glass, [0, 1, 0]);
    return [[x0, z0, x1, z1, 0.1]];
  },
  tank(g, u, box) {
    const { x0, z0, x1, z1 } = box(0.08);
    const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2, y = u.yRoof, r = (x1 - x0) / 2;
    const dark = (u.seed & 1) === 1;
    const top = dark ? COL.tankDark : COL.tank;
    const side = dark ? COL.tankDarkSide : COL.tankSide;
    for (const z of [cz - r * 0.55, cz + r * 0.4]) g.box(x0, y, z, x1, y + 0.08, z + 0.09, COL.rail, COL.rail);
    drum(g, cx, cz, r * 0.96, r, y + 0.08, y + 0.3, top, side, { segs: 32, cap: false });
    drum(g, cx, cz, r, r * 0.96, y + 0.3, y + 0.52, top, side, { segs: 32, ao: 0.92, cap: false });
    drum(g, cx, cz, r * 0.96, r * 0.4, y + 0.52, y + 0.6, top, top, { segs: 32, ao: 0.88 });
    drum(g, cx, cz, r * 0.3, r * 0.28, y + 0.59, y + 0.63, top, side, { segs: 20 });
    return [[cx - r * 0.85, cz - r * 0.85, cx + r * 0.85, cz + r * 0.85, 0.56]];
  },
  stone(g, u, box) {
    const { x0, z0, x1, z1 } = box(0.04);
    const y = u.yRoof;
    const rise = 0.1 + ((u.seed % 89) / 89) * 0.09;
    const c = 0.05;
    const k = 0.8 + ((u.seed % 53) / 53) * 0.35;
    const top = COL.stone.clone().multiplyScalar(k), side = COL.stoneSide.clone().multiplyScalar(k);
    g.box(x0, y, z0, x1, y + rise - c, z1, side, side, 0.55);
    g.box(x0 + c, y + rise - c, z0 + c, x1 - c, y + rise, z1 - c, top, side, 0.9);
    return [[x0, z0, x1, z1, rise]];
  },
};

/**
 * Adds every planned unit to builder `g`; returns the boxes that cast their shadows ({x0,z0,x1,z1,rise}).
 * `more` holds the builders of units modelled elsewhere: { hatch } from env_walls.js.
 */
export function emitRoofUnits(g, units, more) {
  const build = { ...BUILD, ...more };
  const casters = [];
  for (const u of units) {
    const box = (m) => ({ x0: u.x0 + m, z0: u.z0 + m, x1: u.x1 - m, z1: u.z1 - m });
    for (const [x0, z0, x1, z1, rise] of build[u.type](g, u, box)) casters.push({ x0, z0, x1, z1, rise });
  }
  return casters;
}

// ---- Deck picture --------------------------------------------------------------

/** Outline of the shadow a box throws on the deck, for a cast vector per metre of height. */
export function shadowOutline(b, cast) {
  const dx = cast[0] * b.rise;
  const dz = cast[1] * b.rise;
  // The sun stands in the north-west, so both offsets are positive.
  return [[b.x0, b.z0], [b.x1, b.z0], [b.x1 + dx, b.z0 + dz], [b.x1 + dx, b.z1 + dz], [b.x0 + dx, b.z1 + dz], [b.x0, b.z1]];
}

const TONE = { plant: 0.92, town: 1.05, desert: 1.02, ruin: 0.9 }; // of the darkest deck; much lower and a roof reads as a room below the parapet
// Fired clay fades from red to straw and browns with lichen; every building is at another stage.
const TOWN_TINTS = [[1, 1.16, 1.22], [0.86, 0.96, 1.04], [1.08, 1.24, 1.26], [0.96, 1.06, 1.06], [0.76, 0.88, 0.98]];

/**
 * One picture of the whole map that multiplies the roof decks (see roofMaterial()).
 * Canvas x is east and canvas y is south, like the floor bake.
 */
export function bakeRoofCanvas(canvas, field, plan, casters, { size, style, shadowTint }) {
  const { w, h } = field;
  const dim = Math.max(w, h);
  const px = size / dim; // texels per metre
  canvas.width = Math.round(w * px);
  canvas.height = Math.round(h * px);
  const g = canvas.getContext('2d');
  const rng = makeRng(0x600f ^ (w * 131 + h));
  const family = roofFamily(style);
  g.fillStyle = `rgb(${BASE_TONE},${BASE_TONE},${BASE_TONE})`;
  g.fillRect(0, 0, canvas.width, canvas.height);

  // Every building was roofed in another year: its own tone, painted tile by tile.
  g.save();
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const id = plan.roofOf[y * w + x];
      if (id < 0) continue;
      const t = plan.roofs[id].tone;
      const k = BASE_TONE * (TONE[family] + t * 0.3);
      const m = family === 'town' ? TOWN_TINTS[Math.floor(t * 977) % TOWN_TINTS.length] : [1 + (t - 0.5) * 0.05, 1, 1 - (t - 0.5) * 0.07];
      g.fillStyle = `rgb(${Math.min(255, k * m[0]) | 0},${Math.min(255, k * m[1]) | 0},${Math.min(255, k * m[2]) | 0})`;
      g.fillRect(x * px - 1, y * px - 1, px + 2, px + 2);
    }
  }
  g.restore();

  g.save();
  g.scale(px, px); // metres from here on
  const tilesOf = plan.roofs.map(() => []);
  for (let i = 0; i < plan.roofOf.length; i++) if (plan.roofOf[i] >= 0) tilesOf[plan.roofOf[i]].push(i);

  // Broad weathering that never repeats across the map, then a finer mottle.
  g.globalCompositeOperation = 'multiply';
  g.imageSmoothingEnabled = true;
  g.globalAlpha = family === 'town' ? 0.6 : 1; // the tile rows must stay visible
  g.drawImage(valueNoiseCanvas(512, Math.max(1, Math.round(dim / 5)), rng, 5, 120, 290), 0, 0, dim, dim);
  g.globalAlpha = family === 'town' ? 0.25 : 0.6;
  g.drawImage(valueNoiseCanvas(1024, Math.round(dim * 1.5), rng, 3, 130, 290), 0, 0, dim, dim);
  g.globalAlpha = 1;
  g.globalCompositeOperation = 'source-over';

  if (family === 'plant' || family === 'desert') {
    // Sheets of roofing felt: long laps every 1.9 m, staggered end laps, each sheet a shade of its own.
    const strong = family === 'plant' ? 1 : 0.45;
    const SHEET = 1.9;
    for (let z = 0; z < h; z += SHEET) {
      g.fillStyle = rng() < 0.5 ? `rgba(0,0,0,${0.055 * rng() * strong})` : `rgba(255,255,255,${0.07 * rng() * strong})`;
      g.fillRect(0, z, w, SHEET);
      g.fillStyle = `rgba(0,0,0,${0.24 * strong})`;
      g.fillRect(0, z, w, 0.028);
      g.fillStyle = `rgba(255,255,255,${0.12 * strong})`;
      g.fillRect(0, z + 0.028, w, 0.03);
      for (let x = rng() * 8; x < w; x += 7 + rng() * 5) {
        g.fillStyle = `rgba(0,0,0,${0.2 * strong})`;
        g.fillRect(x, z, 0.028, SHEET);
        g.fillStyle = `rgba(255,255,255,${0.09 * strong})`;
        g.fillRect(x + 0.028, z, 0.025, SHEET);
      }
    }
  }

  // A soft stain with a wobbling outline; `rim` draws the tide line a dried puddle leaves.
  const blob = (x, z, r, squash, rgb, alpha, rim = 0) => {
    g.save();
    g.translate(x, z);
    g.rotate(rng() * Math.PI);
    g.scale(1, squash);
    const p1 = rng() * 6.28, p2 = rng() * 6.28, p3 = rng() * 6.28;
    const outline = (k0) => {
      g.beginPath();
      for (let k = 0; k <= 48; k++) {
        const a = (k / 48) * Math.PI * 2;
        const rr = r * k0 * (0.8 + 0.12 * Math.sin(a * 2 + p1) + 0.06 * Math.sin(a * 5 + p2) + 0.03 * Math.sin(a * 11 + p3));
        if (k === 0) g.moveTo(Math.cos(a) * rr, Math.sin(a) * rr);
        else g.lineTo(Math.cos(a) * rr, Math.sin(a) * rr);
      }
    };
    g.fillStyle = `rgba(${rgb},${alpha / 6})`;
    for (let k = 1; k <= 6; k++) { outline(1.06 - k * 0.09); g.fill(); }
    if (rim > 0) {
      g.lineWidth = 0.05;
      g.strokeStyle = `rgba(26,25,24,${rim})`;
      outline(0.97);
      g.stroke();
      g.lineWidth = 0.14;
      g.strokeStyle = `rgba(26,25,24,${rim * 0.4})`;
      g.stroke();
    }
    g.restore();
  };
  for (const roof of plan.roofs) {
    const tiles = tilesOf[roof.id];
    const spot = () => { const t = tiles[Math.floor(rng() * tiles.length)]; return [(t % w) + rng(), ((t / w) | 0) + rng()]; };
    const n = (per) => Math.floor(tiles.length / per + rng());
    for (let k = n(26); k > 0; k--) {
      const [x, z] = spot();
      const a = 0.1 + rng() * 0.14;
      if (family === 'town' || family === 'ruin') {
        const moss = family === 'ruin' || rng() < 0.4 ? '52,58,34' : '40,30,26';
        blob(x, z, 0.6 + rng() * 1.9, 0.4 + rng() * 0.5, moss, a * 1.6);
      } else {
        const wet = rng() < 0.4; // still damp, or dried to pale silt
        blob(x, z, 0.5 + rng() * 1.7, 0.45 + rng() * 0.45, wet ? '16,18,22' : '196,188,170', wet ? a * 1.7 : a * 1.3, a * 0.9);
      }
    }
    if (family === 'plant' || family === 'desert') {
      for (let k = n(48); k > 0; k--) { // repairs
        const [x, z] = spot();
        const pw = 0.5 + rng() * 1.6, pd = 0.4 + rng() * 1.1;
        g.fillStyle = rng() < 0.62 ? `rgba(18,20,24,${0.12 + rng() * 0.16})` : `rgba(236,234,226,${0.1 + rng() * 0.12})`;
        g.fillRect(x, z, pw, pd);
        g.strokeStyle = 'rgba(0,0,0,0.2)';
        g.lineWidth = 0.03;
        g.strokeRect(x, z, pw, pd);
      }
    }
    if (family === 'town') {
      // Tiles replaced one by one over the years, darker or fresher than their neighbours.
      for (let k = tiles.length * 4; k > 0; k--) {
        const [x, z] = spot();
        g.fillStyle = rng() < 0.4 ? `rgba(48,32,26,${0.04 + rng() * 0.1})` : `rgba(255,232,206,${0.04 + rng() * 0.12})`;
        g.fillRect(Math.floor(x / 0.32) * 0.32 + 0.02, Math.floor(z / 0.32) * 0.32, 0.28, 0.32);
      }
    }
  }

  // Dirt gathers in the lee of parapets and under units.
  for (const [grow, a] of [[0.5, 0.05], [0.32, 0.07], [0.16, 0.1]]) {
    g.fillStyle = `rgba(20,18,16,${a})`;
    g.beginPath();
    for (const b of plan.parapets) g.rect(b.x0 - grow, b.z0 - grow, b.x1 - b.x0 + 2 * grow, b.z1 - b.z0 + 2 * grow);
    g.fill();
    g.beginPath();
    for (const b of casters) g.rect(b.x0 - grow * 0.6, b.z0 - grow * 0.6, b.x1 - b.x0 + 1.2 * grow, b.z1 - b.z0 + 1.2 * grow);
    g.fill();
  }

  // Sun shadows: nine points of the sun's disc, each taking its share of the light.
  const st = resolveShadowTint(shadowTint).map((v) => Math.round(255 * (v ** (1 / SHADOW_CASTS.length))));
  g.globalCompositeOperation = 'multiply';
  g.fillStyle = `rgb(${st[0]},${st[1]},${st[2]})`;
  for (const cast of SHADOW_CASTS) {
    g.beginPath();
    for (const list of [plan.parapets, casters]) {
      for (const b of list) {
        shadowOutline(b, cast).forEach(([x, z], i) => (i ? g.lineTo(x, z) : g.moveTo(x, z)));
        g.closePath();
      }
    }
    g.fill();
  }
  g.restore();
  return canvas;
}

/** Deck material: `like` (the coping's material) times the baked picture `tex`, which spans the whole map. */
export function roofMaterial(like) {
  const mat = like.clone();
  const uniforms = { tRoof: { value: null }, uRoofSize: { value: new THREE.Vector2(64, 64) } };
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nuniform vec2 uRoofSize;\nvarying vec2 vRoofUv;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvRoofUv = vec2(position.x, uRoofSize.y - position.z) / uRoofSize;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform sampler2D tRoof;\nvarying vec2 vRoofUv;')
      .replace('#include <map_fragment>', `#include <map_fragment>\ndiffuseColor.rgb *= texture2D(tRoof, vRoofUv).rgb * ${ROOF_GAIN.toFixed(2)};`);
  };
  mat.customProgramCacheKey = () => 'roof-deck-v1';
  mat.userData.roof = uniforms;
  return mat;
}
