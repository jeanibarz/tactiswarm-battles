/**
 * Old towns are rows of houses, so their solid blocks get pitched roofs of clay tiles instead of one flat deck.
 *
 * Desert villages use the same plan with flat roofs only: every house has mud of its own age, and one parapet
 * runs around the block.
 *
 * planHouses() cuts the blocks into houses, along the same lines where the walls change colour (houseAt() in
 * env_facade.js), and gives each its ridge, slope and colour; a few keep a flat terrace. emitHouses() builds the
 * slopes, ridge tiles and gables. houseShade() finds where one house shades the next. All of it is deterministic,
 * runs once per map and needs no DOM.
 *
 * A roof must never hide ground that the wall under it does not hide already. The camera looks north, 48 degrees
 * down, so a point `d` metres south of a wall's north edge may rise SIGHT_SLOPE * d above that edge and no more
 * (roofCeiling()). Slopes of 17 to 21 degrees stay far below that; ends of ridges need the check, and get a hip.
 */
import * as THREE from '../vendor/three.module.min.js';
import { SUN_DIR, makeRng } from './common.js?v=25';
import { hash2, houseAt } from './env_facade.js?v=2';

/** Tangent of the camera's 48 degrees, rounded down. */
export const SIGHT_SLOPE = 1.1;
export const EAVE_DROP = 0.09; // eaves start where the chamfer of other walls does, this far below the top
const CHAMFER = 0.09;
const OVERHANG = 0.12; // south only: the other sides would cover ground
const TILE_UV = 1 / 2.56; // the painted tiles span 2.56 m; photos scale from there
const TILE_W = 0.215; // metres from one row of round tiles to the next
const TERRACES = 0.13; // share of the larger houses

// Fired clay, by age: fresh, salmon, straw, brown, grey with lichen. sRGB.
const CLAY = [0xb0806a, 0xbd9a84, 0xc2ab94, 0x987968, 0x988d80];

/** Highest point allowed at (x, z), for walls `top` metres high: the wall's own north edge must stay the horizon. */
export function roofCeiling(field, x, z, top) {
  const { w, h, block } = field;
  const tx = Math.min(w - 1, Math.max(0, Math.floor(x)));
  let tz = Math.min(h - 1, Math.max(0, Math.floor(z)));
  if (block[tz * w + tx] !== 1 && tz > 0 && z - tz < 0.3) tz--; // an overhang belongs to the house north of it
  while (tz > 0 && block[(tz - 1) * w + tx] === 1) tz--;
  return top + SIGHT_SLOPE * Math.max(0, z - tz - CHAMFER);
}

/** Cuts [a, b) at `cut(t)`, keeping every piece at least `least` long. */
function pieces(a, b, least, cut) {
  const out = [a];
  for (let t = a + least; t <= b - least; t++) if (t - out.at(-1) >= least && cut(t, out.at(-1))) out.push(t);
  out.push(b);
  return out;
}

/** Largest rectangle of tiles that `todo` still marks, or null. */
function largestRect(todo, w, h, height) {
  let best = null;
  height.fill(0);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) height[x] = todo[y * w + x] ? height[x] + 1 : 0;
    for (let x = 0; x < w; x++) {
      let low = height[x];
      for (let x1 = x; x1 < w && height[x1] > 0; x1++) {
        low = Math.min(low, height[x1]);
        const area = low * (x1 - x + 1);
        if (!best || area > best.area) best = { x0: x, z0: y - low + 1, x1: x1 + 1, z1: y + 1, area };
      }
    }
  }
  return best;
}

/**
 * Returns { houses, houseOf, village }: houseOf[tile] is a house number or -1, village says that all are flat. A house is
 * { id, x0, z0, x1, z1, flat, alongX, falls, hips, slope, yEave, rise, tint, seed }, in metres. `falls` says on which
 * long sides the roof comes down to an eave, first north or west; a lean-to has only one. `hips` says which ends of
 * the ridge slope down as well, first west or north. Without `pitched` all are flat, and strips too narrow for a house
 * join the one beside them.
 */
export function planHouses(field, { pitched = true } = {}) {
  const { w, h, wallH, block } = field;
  const todo = Uint8Array.from(block, (b) => (b === 1 ? 1 : 0));
  const houseOf = new Int32Array(w * h).fill(-1);
  const houses = [];
  const height = new Int32Array(w);
  const solid = (x, z) => x >= 0 && z >= 0 && x < w && z < h && block[z * w + x] === 1;
  const open = (x0, z0, x1, z1) => { // is any tile of this strip not roofed?
    for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) if (!solid(x, z)) return true;
    return false;
  };
  for (;;) {
    const r = largestRect(todo, w, h, height);
    if (!r) break;
    for (let z = r.z0; z < r.z1; z++) for (let x = r.x0; x < r.x1; x++) todo[z * w + x] = 0;
    const rows = pieces(r.z0, r.z1, 4, (t, last) => t - last >= 6 + Math.floor(hash2(r.x0 * 7 + 3, last) * 4));
    for (let k = 0; k + 1 < rows.length; k++) {
      const z0 = rows[k], z1 = rows[k + 1];
      const cols = pieces(r.x0, r.x1, 3, (t) => houseAt(z1, t) !== houseAt(z1, t - 1));
      for (let i = 0; i + 1 < cols.length; i++) {
        const x0 = cols[i], x1 = cols[i + 1];
        const id = houses.length;
        const rng = makeRng(Math.imul(z0 * w + x0 + 1, 2654435761));
        for (let q = 0; q < 4; q++) rng(); // the generator's first values follow the seed too closely
        const W = x1 - x0, D = z1 - z0;
        const top = wallH[z0 * w + x0];
        const a = {
          id, x0, z0, x1, z1, flat: !pitched || (Math.min(W, D) >= 4 && rng() < TERRACES),
          alongX: W === D ? rng() < 0.5 : W > D, falls: [true, true], hips: [false, false], slope: 0.31 + rng() * 0.07,
          yEave: top - EAVE_DROP, rise: 0, tint: Math.floor(rng() * CLAY.length), seed: Math.floor(rng() * 65536),
        };
        if (Math.abs(W - D) <= 2 && W >= 4 && rng() < 0.35) a.alongX = !a.alongX; // some turn their gable to the street
        const across = a.alongX ? D : W, length = a.alongX ? W : D;
        if (across === 1) { // a lean-to, falling to the street
          const free = a.alongX ? open(x0, z1, x1, z1 + 1) : open(x1, z0, x1 + 1, z1);
          a.falls = [!free, free];
        }
        a.rise = (a.slope * across) / (across === 1 ? 1 : 2);
        // May the roof stand at its full height over the north edge? Only where houses behind it already hide what it
        // would. Every column counts, each at its own highest point.
        const clearNorth = () => {
          for (let x = x0; x < x1; x++) {
            const ridge = a.alongX ? 0 : a.falls[0] && a.falls[1] ? Math.max(0, x - W / 2 - x0, x0 + W / 2 - x - 1) : 0;
            const y = a.yEave + a.rise - a.slope * ridge + (ridge < 0.5 ? 0.25 : 0.1); // and the ridge tiles
            if (y > roofCeiling(field, x + 0.5, z0, top)) return false;
          }
          return true;
        };
        if (across === 1 && a.alongX && a.falls[1] && !clearNorth()) a.falls = [true, false]; // then its high side is south
        const room = length >= (across === 1 ? 2 : across); // hips on both ends need it
        if (a.alongX) {
          a.hips = [room && open(x0 - 1, z0, x0, z1) && rng() < 0.45, room && open(x1, z0, x1 + 1, z1) && rng() < 0.45];
        } else {
          a.hips = [true, room && rng() < 0.3];
          if (rng() < 0.7 && clearNorth()) a.hips[0] = false; // a gable at the north end
        }
        if (!a.flat && a.tint === houses.at(-1)?.tint) a.tint = (a.tint + 1) % CLAY.length;
        houses.push(a);
        for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) houseOf[z * w + x] = id;
      }
    }
  }
  if (!pitched) {
    for (const a of houses) {
      if (Math.min(a.x1 - a.x0, a.z1 - a.z0) >= 3) continue;
      const shared = new Map(); // metres of common wall, by neighbour
      for (let z = a.z0; z < a.z1; z++) for (let x = a.x0; x < a.x1; x++) for (const [i, j] of [[x + 1, z], [x - 1, z], [x, z + 1], [x, z - 1]]) {
        const o = solid(i, j) ? houseOf[j * w + i] : -1;
        if (o >= 0 && o !== a.id) shared.set(o, (shared.get(o) || 0) + 1);
      }
      const [to] = [...shared].sort((p, q) => q[1] - p[1] || p[0] - q[0])[0] || [];
      if (to === undefined) continue;
      for (let i = 0; i < houseOf.length; i++) if (houseOf[i] === a.id) houseOf[i] = to;
    }
  }
  return { houses, houseOf, village: !pitched };
}

/**
 * Does the deck of house `a` run on into that of `b`? In a village it does, with a seam between them: with a parapet or
 * even a curb around every house the roofs look like open rooms, and players took them for ground.
 */
export const sameDeck = (plan, a, b) => a === b || Boolean(plan?.village);

/** Height of a pitched roof above the ground at (x, z). */
export function roofHeight(a, x, z) {
  const [p, q, P, Q] = a.alongX ? [x - a.x0, z - a.z0, a.x1 - a.x0, a.z1 - a.z0] : [z - a.z0, x - a.x0, a.z1 - a.z0, a.x1 - a.x0];
  let d = Math.min(a.falls[0] ? q : Infinity, a.falls[1] ? Q - q : Infinity);
  if (a.hips[0]) d = Math.min(d, p);
  if (a.hips[1]) d = Math.min(d, P - p);
  return a.yEave + a.slope * d;
}

/** Slope of the roof at (x, z), as [dy/dx, dy/dz]. */
export function roofGradient(a, x, z) {
  const e = 0.01;
  return [(roofHeight(a, x + e, z) - roofHeight(a, x - e, z)) / (2 * e), (roofHeight(a, x, z + e) - roofHeight(a, x, z - e)) / (2 * e)];
}

const _theme = new THREE.Color();

/** Linear colour of a house's tiles: clay of its own age, pulled towards the theme's roof colour. */
export function tileColour(a, themeHex, out = new THREE.Color()) {
  out.setHex(CLAY[a.tint]);
  if (themeHex != null) out.lerp(_theme.setHex(themeHex), 0.42);
  return out.multiplyScalar(0.82 + ((a.seed % 101) / 100) * 0.16);
}

/** Triangles with their own texture coordinates: GeoBuilder derives them from the map's axes, tiles follow the slope. */
class TileBuilder {
  constructor() { this.p = []; this.n = []; this.u = []; this.c = []; }

  /** Flat polygon that faces up; its picture runs along the eave and up the slope, from a corner of its own (u0, v0). */
  face(pts, c, u0, v0) {
    const [a, b, d] = pts;
    const e = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], f = [d[0] - a[0], d[1] - a[1], d[2] - a[2]];
    let n = [e[1] * f[2] - e[2] * f[1], e[2] * f[0] - e[0] * f[2], e[0] * f[1] - e[1] * f[0]];
    const flip = n[1] < 0;
    const len = Math.hypot(...n) * (flip ? -1 : 1);
    if (!len) return;
    n = n.map((v) => v / len);
    const l = Math.hypot(n[2], n[0]) || 1; // T = (nz, 0, -nx) along the eave, B = n x T up the slope, as in the shader
    const T = [n[2] / l, 0, -n[0] / l], B = cross(n, T);
    for (let i = 1; i + 1 < pts.length; i++) for (const q of flip ? [pts[0], pts[i + 1], pts[i]] : [pts[0], pts[i], pts[i + 1]]) {
      this.p.push(q[0], q[1], q[2]);
      this.n.push(...n);
      this.u.push((q[0] * T[0] + q[2] * T[2] + u0) * TILE_UV, (q[0] * B[0] + q[1] * B[1] + q[2] * B[2] + v0) * TILE_UV);
      this.c.push(c.r, c.g, c.b);
    }
  }

  build() {
    const g = new THREE.BufferGeometry();
    for (const [name, data, size] of [['position', this.p, 3], ['normal', this.n, 3], ['uv', this.u, 2], ['color', this.c, 3]]) {
      g.setAttribute(name, new THREE.BufferAttribute(new Float32Array(data), size));
    }
    g.computeBoundingSphere();
    return g;
  }
}

const unit = (v) => { const l = Math.hypot(...v) || 1; return v.map((k) => k / l); };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

const SEGS = 5;
const ARC = Array.from({ length: SEGS + 1 }, (_, k) => [Math.cos((k / SEGS) * Math.PI), Math.sin((k / SEGS) * Math.PI)]);

/** A round tile lying from `from` to `to` (its lower end): half a tube of radius r, a little wider at the lower end. */
function roundTile(g, from, to, r, colour, u, v) {
  const dir = unit([to[0] - from[0], to[1] - from[1], to[2] - from[2]]);
  const side = unit(cross(dir, [0, 1, 0]));
  const up = cross(side, dir);
  const L = Math.hypot(to[0] - from[0], to[1] - from[1], to[2] - from[2]);
  const put = (k, end, dim) => {
    const [c, s] = ARC[k], rr = end ? r : r * 0.88, o = end ? to : from;
    const nx = side[0] * c + up[0] * s, ny = side[1] * c + up[1] * s, nz = side[2] * c + up[2] * s;
    g.p.push(o[0] + nx * rr, o[1] + ny * rr, o[2] + nz * rr);
    g.n.push(nx, ny, nz);
    g.u.push((u + (k / SEGS) * TILE_W) * TILE_UV, (v - (end ? L : 0)) * TILE_UV);
    g.c.push(colour.r * dim, colour.g * dim, colour.b * dim);
  };
  const edge = (k) => (k === 0 || k === SEGS ? 0.55 : 1); // dirt between the rows
  for (let k = 0; k < SEGS; k++) {
    put(k, 0, edge(k)); put(k + 1, 1, edge(k + 1)); put(k + 1, 0, edge(k + 1));
    put(k, 0, edge(k)); put(k, 1, edge(k)); put(k + 1, 1, edge(k + 1));
  }
}

/** Trims what a house added to `p` since index `first` to its own ground, but for the eaves over its south wall. */
function keepIn(p, first, a) {
  for (let i = first; i < p.length; i += 3) {
    p[i] = Math.min(a.x1, Math.max(a.x0, p[i]));
    p[i + 2] = Math.max(a.z0, p[i + 2]);
  }
}

/**
 * Builds every pitched house: returns { tiles }, the geometry of slopes, ridge tiles and eaves. Gables and the low
 * walls between a slope and the terrace next to it go to `wall(quad, houseLine, atX)`, four corners in ring order that
 * face south. `themeHex` is the map theme's roof colour.
 */
export function emitHouses(field, plan, themeHex, wall) {
  const { w, h, block } = field;
  const { houses, houseOf } = plan;
  const g = new TileBuilder();
  const base = new THREE.Color(), c = new THREE.Color();
  const solid = (x, z) => x >= 0 && z >= 0 && x < w && z < h && block[z * w + x] === 1;
  for (const a of houses) {
    // South side: stretches over open ground get an overhang, stretches above a terrace a low wall.
    const runs = [];
    for (let x = a.x0; x < a.x1; x++) {
      const next = solid(x, a.z1) ? houses[houseOf[a.z1 * w + x]] : null;
      const kind = !next ? 'open' : next.flat !== a.flat ? 'step' : 'joined';
      if (runs.at(-1)?.kind === kind) runs.at(-1).x1 = x + 1;
      else runs.push({ kind, x0: x, x1: x + 1 });
    }
    const top = a.yEave + EAVE_DROP;
    for (const r of runs) {
      if (r.kind !== 'step') continue;
      const y1 = a.flat ? top : a.yEave;
      wall([[r.x0, top - 0.2, a.z1], [r.x1, top - 0.2, a.z1], [r.x1, y1, a.z1], [r.x0, y1, a.z1]], a.z1, r.x0);
    }
    if (a.flat) continue;

    const first = g.p.length;
    tileColour(a, themeHex, base);
    const s = a.slope;
    const P = a.alongX ? a.x1 - a.x0 : a.z1 - a.z0, Q = a.alongX ? a.z1 - a.z0 : a.x1 - a.x0;
    const half = a.falls[0] && a.falls[1] ? Q / 2 : Q; // from an eave to the ridge
    const ridge = a.falls[0] ? half : 0;
    const u0 = ((a.seed % 53) / 53) * 9, v0 = ((a.seed % 71) / 71) * 9; // no two houses start at the same spot of the picture
    const at = (p, q) => {
      const x = a.alongX ? a.x0 + p : a.x0 + q, z = a.alongX ? a.z0 + q : a.z0 + p;
      return [x, a.yEave + s * Math.min(a.falls[0] ? q : Infinity, a.falls[1] ? Q - q : Infinity, a.hips[0] ? p : Infinity, a.hips[1] ? P - p : Infinity), z];
    };
    const i0 = a.hips[0] ? half : 0, i1 = P - (a.hips[1] ? half : 0);
    // The sun stands north-west: the slopes that face it are paler, the other ones deeper in colour.
    const lit = c.copy(base).multiplyScalar(1.1).clone(), dim = c.copy(base).multiplyScalar(0.78).clone();
    if (a.falls[0]) g.face([at(0, 0), at(P, 0), at(i1, ridge), at(i0, ridge)], lit, u0, v0);
    if (a.falls[1]) g.face([at(P, Q), at(0, Q), at(i0, ridge), at(i1, ridge)], dim, u0, v0);
    if (a.hips[0]) g.face([at(0, Q), at(0, 0), at(half, ridge)], lit, u0, v0);
    if (a.hips[1]) g.face([at(P, 0), at(P, Q), at(P - half, ridge)], dim, u0, v0);

    const rng = makeRng(a.seed + 7);
    const clay = (dark = 1) => c.copy(base).multiplyScalar((0.62 + rng() * 0.66) * dark).clone();
    // Ridge and hips under a line of round tiles, each laid over the one below it.
    const line = (from, to, skip) => {
      const L = Math.hypot(to[0] - from[0], to[1] - from[1], to[2] - from[2]);
      const n = Math.max(1, Math.round((L - skip) / 0.36));
      const spot = (t) => from.slice(0, 3).map((v, i) => v + (to[i] - v) * t);
      for (let i = 0; i < n; i++) {
        const p0 = spot(((i * (L - skip)) / n) / L), p1 = spot((((i + 1) * (L - skip)) / n + 0.03) / L);
        p0[1] -= 0.03;
        p1[1] -= 0.015;
        roundTile(g, p0, p1, 0.115, clay(), rng() * 9, rng() * 9);
      }
    };
    const r0 = at(i0, ridge), r1 = at(i1, ridge);
    if (i1 - i0 > 0.3) line(r0, r1, 0.03);
    for (const side of [0, 1]) {
      if (a.hips[0] && a.falls[side]) line(r0, at(0, side * Q), 0.35);
      if (a.hips[1] && a.falls[side]) line(r1, at(P, side * Q), 0.35);
    }

    // South edge: a gable, or an eave whose first course is modelled tile by tile.
    const gable = !a.alongX && !a.hips[1];
    if (gable) {
      const mid = a.x0 + ridge, peak = a.yEave + a.rise;
      for (const [side, x, end] of [[0, a.x0, a.x0 + 0.02], [1, a.x1, a.x1 - 0.02]]) {
        if (!a.falls[side]) continue;
        wall([[Math.min(x, mid), a.yEave, a.z1], [Math.max(x, mid), a.yEave, a.z1], [mid, peak, a.z1], [mid, peak, a.z1]], a.z1, a.x0);
        // Tiles along the edge. They stay above their own house, whose part of the baked picture they show.
        line([mid, peak + 0.03, a.z1 - 0.12], [end, a.yEave + 0.03, a.z1 - 0.12], 0.02);
      }
      keepIn(g.p, first, a);
      continue;
    }
    if (a.alongX && !a.falls[1]) { // a lean-to that falls north shows the wall under its high side
      wall([[a.x0, a.yEave, a.z1], [a.x1, a.yEave, a.z1], [a.x1, a.yEave + a.rise, a.z1], [a.x0, a.yEave + a.rise, a.z1]], a.z1, a.x0);
      keepIn(g.p, first, a);
      continue;
    }
    for (const r of runs) {
      if (r.kind === 'joined') continue;
      const reach = r.kind === 'open' ? OVERHANG : 0.06;
      const yEdge = a.yEave - s * reach, z = a.z1 + reach;
      g.face([[r.x0, a.yEave, a.z1], [r.x1, a.yEave, a.z1], [r.x1, yEdge, z], [r.x0, yEdge, z]], dim, u0, v0);
      const n = Math.max(1, Math.round((r.x1 - r.x0) / TILE_W));
      for (let i = 0; i < n; i++) {
        const x = r.x0 + ((i + 0.5) / n) * (r.x1 - r.x0), out = reach + (rng() - 0.3) * 0.03, back = 0.24 + rng() * 0.05;
        roundTile(g, [x, a.yEave + s * back - 0.01, a.z1 - back], [x + (rng() - 0.5) * 0.02, a.yEave - s * out, a.z1 + out], 0.08, clay(), rng() * 9, rng() * 9);
      }
    }
    keepIn(g.p, first, a);
  }
  return { tiles: g.build() };
}

/**
 * How much sun each spot of the roofs loses to a taller house next to it: { width, height, data }, one byte per spot,
 * 0 in full sun and 255 in full shade, `perMetre` spots to the metre, rows running south.
 */
export function houseShade(field, plan, perMetre = 8) {
  const { w, h } = field;
  const W = w * perMetre, H = h * perMetre;
  const up = new Float32Array(W * H);
  let highest = 0;
  for (const a of plan.houses) {
    for (let j = a.z0 * perMetre; j < a.z1 * perMetre; j++) for (let i = a.x0 * perMetre; i < a.x1 * perMetre; i++) {
      const y = a.flat ? a.yEave + EAVE_DROP - 0.2 : roofHeight(a, (i + 0.5) / perMetre, (j + 0.5) / perMetre);
      up[j * W + i] = y;
      if (y > highest) highest = y;
    }
  }
  const flat = Math.hypot(SUN_DIR.x, SUN_DIR.z);
  const climb = SUN_DIR.y / flat / perMetre, dx = SUN_DIR.x / flat, dz = SUN_DIR.z / flat;
  const data = new Uint8Array(W * H);
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
    const y = up[j * W + i];
    if (!y) continue;
    let over = -1;
    for (let t = 1; y + t * climb < highest; t++) {
      const x = Math.round(i + dx * t), z = Math.round(j + dz * t);
      if (x < 0 || z < 0 || x >= W || z >= H) break;
      over = Math.max(over, up[z * W + x] - y - t * climb);
    }
    data[j * W + i] = Math.round(255 * Math.min(1, Math.max(0, (over + 0.01) / 0.09)));
  }
  return { width: W, height: H, data };
}
