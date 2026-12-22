/**
 * Environment geometry: the merged wall mesh, door frames, cover props and the
 * concrete textures they use.
 *
 * Walls are ONE merged mesh per material (sides, tops) built from the tile grid:
 * faces between two wall tiles are never emitted, UVs are in world metres (so the
 * texture runs through a wall without a 1 m repeat), top edges are chamfered and
 * ambient occlusion is stored in vertex colours (dark at the base and in concave
 * corners). Nothing here runs per frame.
 */
import * as THREE from '../vendor/three.module.min.js';
import { PALETTE, SUN_DIR } from './common.js?v=25';
import {
  TILE_WALL, TILE_THIN_COVER, TILE_LOW_COVER, TILE_DOOR, WALL_H, THIN_H, LOW_H,
  shadowTintFor, valueNoiseCanvas, speckleCanvas,
  doorIsHorizontal, findDoorPairs, parseHexInt,
} from './env_bake.js?v=27';

export { doorIsHorizontal, findDoorPairs };

export const THIN_COVER_GAP = 0.06;
export const THIN_STEP_DROP = 0.22;
export const LOW_COVER_GAP = 0.06;
export const LOW_SANDBAG_DROP = 0.055;
export const PAIRED_DOOR_LEAF_SX = 0.446 / 0.40;
export const PAIRED_DOOR_LEAF_SHIFT = 0.046;

const CHAMFER = 0.09;
const PARAPET = 0.24; // parapet width on roofed blocks
const ROOF_DROP = 0.2; // roof slab sits this far below the parapet top
const SIDE_UV = 1 / 3.2; // board-formed texture spans 3.2 m x 1.6 m
const TOP_UV = 1 / 2.56;

export const HERO_MAX_RISE = 0.65;
export const HERO_NORTH_INSET = 0.70;
const HERO_MIN_SPAN = 3;
const HERO_MAX_SPAN = 7;

/** Collects quads/triangles with position, normal, uv and colour; no indices. */
export class GeoBuilder {
  constructor(uvScaleU = 1, uvScaleV = uvScaleU) {
    this.p = [];
    this.n = [];
    this.u = [];
    this.c = [];
    this.su = uvScaleU;
    this.sv = uvScaleV;
  }

  _v(pt, nx, ny, nz, col) {
    this.p.push(pt[0], pt[1], pt[2]);
    this.n.push(nx, ny, nz);
    if (Math.abs(ny) > 0.6) this.u.push(pt[0] * this.su, pt[2] * this.su);
    else if (Math.abs(nz) >= Math.abs(nx)) this.u.push(pt[0] * this.su, pt[1] * this.sv);
    else this.u.push(pt[2] * this.su, pt[1] * this.sv);
    this.c.push(col.r, col.g, col.b);
  }

  /** Triangle a,b,c; winding is fixed so that it faces `want` (a rough direction). */
  tri(a, b, c, ca, cb, cc, want) {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len;
    ny /= len;
    nz /= len;
    if (nx * want[0] + ny * want[1] + nz * want[2] < 0) {
      this._v(a, -nx, -ny, -nz, ca);
      this._v(c, -nx, -ny, -nz, cc);
      this._v(b, -nx, -ny, -nz, cb);
    } else {
      this._v(a, nx, ny, nz, ca);
      this._v(b, nx, ny, nz, cb);
      this._v(c, nx, ny, nz, cc);
    }
  }

  /** Quad a,b,c,d in ring order, facing `want`. */
  quad(a, b, c, d, ca, cb, cc, cd, want) {
    this.tri(a, b, c, ca, cb, cc, want);
    this.tri(a, c, d, ca, cc, cd, want);
  }

  /** Axis-aligned box. colTop / colSide are THREE.Color; base of the sides is darkened by `ao`. */
  box(x0, y0, z0, x1, y1, z1, colTop, colSide, ao = 0.6, bottomAoOnly = true) {
    const lo = colSide.clone().multiplyScalar(ao);
    const hi = colSide;
    const b = bottomAoOnly ? lo : hi;
    this.quad([x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1], colTop, colTop, colTop, colTop, [0, 1, 0]);
    this.quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], b, b, hi, hi, [0, 0, 1]);
    this.quad([x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], b, b, hi, hi, [0, 0, -1]);
    this.quad([x1, y0, z0], [x1, y0, z1], [x1, y1, z1], [x1, y1, z0], b, b, hi, hi, [1, 0, 0]);
    this.quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], b, b, hi, hi, [-1, 0, 0]);
  }

  build() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(this.p), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(this.n), 3));
    g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(this.u), 2));
    g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(this.c), 3));
    g.computeBoundingSphere();
    return g;
  }
}

const DX = [0, 1, 0, -1]; // N, E, S, W
const DZ = [-1, 0, 1, 0];

/**
 * Pure deterministic selection of multi-tile rooftop hero assembly rectangles.
 *
 * For each 4-connected component of roofed block tiles (`block[i] === 1`,
 * uniform `wallH`), skips any component touching the map's outer border ring,
 * finds the largest axis-aligned rectangle of tiles contained inside the
 * component with both sides >= 3, clamps it centered to at most 7x7, and
 * assigns a deterministic archetype kind (0 = sawtooth skylight monitor,
 * 1 = mechanical penthouse + twin chillers + continuous duct spine).
 *
 * Returns `{ rects: [{ x0, y0, x1, y1, kind }], claimed: Uint8Array(w * h) }`
 * in tile coordinates with x1/y1 exclusive.
 */
export function findHeroRoofRects(field) {
  const { w, h, wallH, block } = field;
  const n = w * h;
  const claimed = new Uint8Array(n);
  const rects = [];
  if (!block || !wallH || w <= 0 || h <= 0) return { rects, claimed };

  const visited = new Uint8Array(n);
  const compMask = new Uint8Array(n);
  const hist = new Int32Array(w);
  const stack = [];
  const cells = [];

  for (let sy = 0; sy < h; sy++) {
    for (let sx = 0; sx < w; sx++) {
      const sIdx = sy * w + sx;
      if (block[sIdx] !== 1 || wallH[sIdx] <= 0 || visited[sIdx]) continue;
      const baseH = wallH[sIdx];
      let touchesBorder = false;
      let minX = sx, maxX = sx, minY = sy, maxY = sy;
      cells.length = 0;
      stack.length = 0;
      visited[sIdx] = 1;
      stack.push(sIdx);
      while (stack.length > 0) {
        const cur = stack.pop();
        const cx = cur % w;
        const cy = (cur / w) | 0;
        cells.push(cur);
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
        if (cx === 0 || cy === 0 || cx === w - 1 || cy === h - 1) touchesBorder = true;
        for (let d = 0; d < 4; d++) {
          const nx = cx + DX[d];
          const ny = cy + DZ[d];
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const nIdx = ny * w + nx;
          if (visited[nIdx] || block[nIdx] !== 1) continue;
          if (Math.abs(wallH[nIdx] - baseH) > 1e-3) continue;
          visited[nIdx] = 1;
          stack.push(nIdx);
        }
      }
      if (touchesBorder) continue;
      if (maxX - minX + 1 < HERO_MIN_SPAN || maxY - minY + 1 < HERO_MIN_SPAN) continue;

      for (let i = 0; i < cells.length; i++) compMask[cells[i]] = 1;
      for (let x = minX; x <= maxX; x++) hist[x] = 0;

      let best = null;
      for (let ry = minY; ry <= maxY; ry++) {
        const rowOff = ry * w;
        for (let rx = minX; rx <= maxX; rx++) {
          hist[rx] = compMask[rowOff + rx] ? hist[rx] + 1 : 0;
        }
        for (let rx = minX; rx <= maxX; rx++) {
          if (hist[rx] < HERO_MIN_SPAN) continue;
          let minH = hist[rx];
          for (let rx2 = rx; rx2 <= maxX && hist[rx2] >= HERO_MIN_SPAN; rx2++) {
            if (hist[rx2] < minH) minH = hist[rx2];
            const rw = rx2 - rx + 1;
            if (rw < HERO_MIN_SPAN) continue;
            const rh = minH;
            const area = rw * rh;
            const y0 = ry - rh + 1;
            const minSide = rw < rh ? rw : rh;
            if (
              !best ||
              area > best.area ||
              (area === best.area && (
                minSide > best.minSide ||
                (minSide === best.minSide && (y0 < best.y0 || (y0 === best.y0 && rx < best.x0)))
              ))
            ) {
              best = { x0: rx, y0, x1: rx2 + 1, y1: ry + 1, area, minSide };
            }
          }
        }
      }

      for (let i = 0; i < cells.length; i++) compMask[cells[i]] = 0;
      if (!best) continue;

      let { x0, y0, x1, y1 } = best;
      if (x1 - x0 > HERO_MAX_SPAN) {
        const trimX = (x1 - x0) - HERO_MAX_SPAN;
        x0 += trimX >> 1;
        x1 = x0 + HERO_MAX_SPAN;
      }
      if (y1 - y0 > HERO_MAX_SPAN) {
        const trimY = (y1 - y0) - HERO_MAX_SPAN;
        y0 += trimY >> 1;
        y1 = y0 + HERO_MAX_SPAN;
      }

      const kindHash = ((Math.imul(x0, 73856093) ^ Math.imul(y0, 19349663)) >>> 1) & 1;
      const kind = kindHash;
      rects.push({ x0, y0, x1, y1, kind });
      for (let ry = y0; ry < y1; ry++) {
        const rowOff = ry * w;
        for (let rx = x0; rx < x1; rx++) claimed[rowOff + rx] = 1;
      }
    }
  }

  return { rects, claimed };
}

/**
 * Builds the merged wall geometry for a map.
 * Returns { sides, tops, heroStats } BufferGeometries & hero metadata.
 */
export function buildWallGeometry(field, theme = null) {
  const { w, h, tiles, wallH, block } = field;
  const sides = new GeoBuilder(SIDE_UV, 1 / 1.6);
  const tops = new GeoBuilder(TOP_UV);
  const heroEnabled = field.heroRoofs !== false;
  const heroPlan = heroEnabled ? findHeroRoofRects(field) : { rects: [], claimed: null };
  const heroClaimed = heroPlan.claimed;

  // Squint test: caps must sit well below operators and sites in value, and the
  // faces the camera sees must not sink to black. Scaled here rather than in the
  // shared PALETTE (linear multipliers: caps down, sides up and slightly warmer
  // to cancel the sky tint they pick up in shadow).
  const clampLinear = (col, max = 0.74) => {
    col.r = Math.min(col.r, max);
    col.g = Math.min(col.g, max);
    col.b = Math.min(col.b, max);
    return col;
  };
  const th = theme || {};
  const sideHex = th.wallSide ? parseHexInt(th.wallSide, PALETTE.wallSide) : PALETTE.wallSide;
  const capHex = th.wallTop ? parseHexInt(th.wallTop, PALETTE.wallCap) : PALETTE.wallCap;
  const hasCustomSide = Boolean(th.wallSide);
  const hasCustomCap = Boolean(th.wallTop);
  const cSide = hasCustomSide
    ? clampLinear(new THREE.Color(sideHex).multiplyScalar(1.45), 0.74)
    : new THREE.Color(PALETTE.wallSide).multiplyScalar(1.9).multiply(new THREE.Color(1.22, 1.0, 0.8));
  const cCap = hasCustomCap
    ? clampLinear(new THREE.Color(capHex).multiplyScalar(0.88), 0.62)
    : new THREE.Color(PALETTE.wallCap).multiplyScalar(0.5);
  const cTrim = hasCustomCap
    ? clampLinear(new THREE.Color(capHex).multiplyScalar(1.08), 0.70)
    : new THREE.Color(PALETTE.wallTrim).multiplyScalar(0.62);
  const cTrimSun = clampLinear(cTrim.clone().multiplyScalar(1.08));
  const cTrimShade = clampLinear(cTrim.clone().multiplyScalar(0.84).multiply(new THREE.Color(0.95, 0.98, 1.04)));
  const cJoint = clampLinear(cCap.clone().multiplyScalar(0.38));
  const cRoof = hasCustomCap
    ? clampLinear(new THREE.Color(capHex).multiplyScalar(0.62), 0.48)
    : new THREE.Color(0x4b5058);
  const cRoofAo = cRoof.clone().multiplyScalar(0.55);
  const cInner = cSide.clone().multiplyScalar(0.7);
  const cFrame = new THREE.Color(0x565c65);
  const cFrameTop = new THREE.Color(PALETTE.wallTrim).multiplyScalar(0.55);
  const cHvacWell = new THREE.Color(0x22262e);
  const cHvacPit = new THREE.Color(0x15181e);
  const cDoorFrame = clampLinear(new THREE.Color(0x3b414c), 0.74);
  const cDoorFrameTop = clampLinear(new THREE.Color(0x67707e), 0.74);
  const cTransomSide = clampLinear(new THREE.Color(0x303640), 0.74);
  const cTransomTop = clampLinear(new THREE.Color(0x58616f), 0.74);
  const cStrikeSide = clampLinear(new THREE.Color(0x5e6878), 0.74);
  const cStrikeTop = clampLinear(new THREE.Color(0x8893a4), 0.74);
  const cHingeSide = clampLinear(new THREE.Color(0x555f6e), 0.74);
  const cHingeTop = clampLinear(new THREE.Color(0x7a8596), 0.74);
  const cCloserSide = clampLinear(new THREE.Color(0x47505e), 0.74);
  const cCloserTop = clampLinear(new THREE.Color(0x6e7888), 0.74);
  const cTread = clampLinear(new THREE.Color(0x242830), 0.74);
  const cHatchCurb = clampLinear(new THREE.Color(0x3a404a));
  const cHatchCurbLo = clampLinear(cHatchCurb.clone().multiplyScalar(0.62));
  const cHatchLid = clampLinear(new THREE.Color(0x525a66));
  const cHatchLidHi = clampLinear(new THREE.Color(0x646e7c));
  const cHatchHw = clampLinear(new THREE.Color(0x282d35));
  const cHatchHandle = clampLinear(new THREE.Color(0x758090));
  const cSleeperTop = clampLinear(cCap.clone().multiplyScalar(0.86));
  const cSleeperSide = clampLinear(cFrame.clone().multiplyScalar(0.75));
  const cDuctTop = clampLinear(new THREE.Color(0x7a838e));
  const cDuctSide = clampLinear(new THREE.Color(0x5a626d));
  const cFlangeTop = clampLinear(new THREE.Color(0x8a939e));
  const cFlangeSide = clampLinear(new THREE.Color(0x4a525c));
  const cJboxTop = clampLinear(new THREE.Color(0x4e5662));
  const cJboxSide = clampLinear(new THREE.Color(0x353b45));
  const cMastTop = clampLinear(new THREE.Color(0x7c8694));
  const cMastSide = clampLinear(new THREE.Color(0x586270));
  const cScupperDark = clampLinear(new THREE.Color(0x161920));
  const cSpoutTop = clampLinear(new THREE.Color(0x6e7784));
  const cSpoutSide = clampLinear(new THREE.Color(0x4c5460));
  const cConduit = clampLinear(new THREE.Color(0x323842));
  const cConduitLo = clampLinear(cConduit.clone().multiplyScalar(0.68));
  const cConduitTop = clampLinear(new THREE.Color(0x525b68));
  const cBreakerFront = clampLinear(new THREE.Color(0x454d58));
  const cBreakerSide = clampLinear(new THREE.Color(0x343a44));
  const cBreakerTop = clampLinear(new THREE.Color(0x5c6674));
  const cBreakerBot = clampLinear(new THREE.Color(0x1c2026));
  const cSteelWeb = clampLinear(new THREE.Color(0x363e4a));
  const cSteelWebLo = clampLinear(new THREE.Color(0x282e37));
  const cSteelFlange = clampLinear(new THREE.Color(0x5c6674));
  const cSteelFlangeSide = clampLinear(new THREE.Color(0x454e5a));
  const cSteelCap = clampLinear(new THREE.Color(0x7a8596));
  const cCornerGuard = clampLinear(new THREE.Color(0x343b45));
  const cCornerBand = clampLinear(new THREE.Color(0x76808e));
  const cFloodGlass = clampLinear(new THREE.Color(0x9aa4b0));
  const cFloodHoodTop = clampLinear(new THREE.Color(0x5a6472));
  const cFloodHoodBot = clampLinear(new THREE.Color(0x282e36));
  const cFloodCage = clampLinear(new THREE.Color(0x2a303a));
  const cVentFrame = clampLinear(new THREE.Color(0x56606e));
  const cVentTop = clampLinear(new THREE.Color(0x727c8c));
  const cVentPlenum = clampLinear(new THREE.Color(0x14181f));
  const cVentSlatHi = clampLinear(new THREE.Color(0x6c7684));
  const cVentSlatLo = clampLinear(new THREE.Color(0x242932));
  const cPipeFace = clampLinear(new THREE.Color(0x5a6472));
  const cPipeSide = clampLinear(new THREE.Color(0x3a424d));
  const cClampTop = clampLinear(new THREE.Color(0x687280));
  const cClampSide = clampLinear(new THREE.Color(0x2d333c));
  const shade = (k) => clampLinear(cSide.clone().multiplyScalar(k));
  const isWallMountClear = (fx, fy) => {
    if (fx < 0 || fy < 0 || fx >= w || fy >= h) return false;
    const ft = tileAt(fx, fy);
    return ft !== TILE_DOOR && ft !== TILE_LOW_COVER && ft !== TILE_THIN_COVER;
  };

  const hAt = (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? 0 : wallH[y * w + x]);
  const tileAt = (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? 0 : tiles[y * w + x] || 0);
  const isBlock = (x, y) => x >= 0 && y >= 0 && x < w && y < h && block[y * w + x] === 1;
  const up = [0, 1, 0];
  const JOINT_HALF = 0.02; // 0.04m total coping expansion joint across 2-tile slab boundary
  // splitDir: 0 = none, 1 = W joint, 2 = E joint, 3 = N joint, 4 = S joint
  const emitCapRect = (x0, z0, x1, z1, y, col, splitDir) => {
    const q = (ax0, az0, ax1, az1, cCol) => tops.quad(
      [ax0, y, az0], [ax1, y, az0], [ax1, y, az1], [ax0, y, az1],
      cCol, cCol, cCol, cCol, up,
    );
    if (splitDir === 1 && x1 - x0 > JOINT_HALF + 0.02) {
      q(x0, z0, x0 + JOINT_HALF, z1, cJoint);
      q(x0 + JOINT_HALF, z0, x1, z1, col);
    } else if (splitDir === 2 && x1 - x0 > JOINT_HALF + 0.02) {
      q(x0, z0, x1 - JOINT_HALF, z1, col);
      q(x1 - JOINT_HALF, z0, x1, z1, cJoint);
    } else if (splitDir === 3 && z1 - z0 > JOINT_HALF + 0.02) {
      q(x0, z0, x1, z0 + JOINT_HALF, cJoint);
      q(x0, z0 + JOINT_HALF, x1, z1, col);
    } else if (splitDir === 4 && z1 - z0 > JOINT_HALF + 0.02) {
      q(x0, z0, x1, z1 - JOINT_HALF, col);
      q(x0, z1 - JOINT_HALF, x1, z1, cJoint);
    } else {
      q(x0, z0, x1, z1, col);
    }
  };

  for (let ty = 0; ty < h; ty++) {
    for (let tx = 0; tx < w; tx++) {
      const H = wallH[ty * w + tx];
      if (H <= 0) continue;
      const exp = [false, false, false, false];
      const nh = [0, 0, 0, 0];
      for (let d = 0; d < 4; d++) {
        nh[d] = hAt(tx + DX[d], ty + DZ[d]);
        exp[d] = nh[d] < H - 1e-3;
      }
      const c = Math.min(CHAMFER, H * 0.3);
      const yTop = H;
      const yEdge = H - c;

      // ---- Side faces (only where the neighbour is lower) + chamfer strips.
      for (let d = 0; d < 4; d++) {
        if (!exp[d]) continue;
        // Edge endpoints a -> b on the tile boundary; (lx, lz) is the lateral axis.
        let ax, az, bx, bz;
        if (d === 0) { ax = tx; az = ty; bx = tx + 1; bz = ty; }
        else if (d === 1) { ax = tx + 1; az = ty; bx = tx + 1; bz = ty + 1; }
        else if (d === 2) { ax = tx + 1; az = ty + 1; bx = tx; bz = ty + 1; }
        else { ax = tx; az = ty + 1; bx = tx; bz = ty; }
        const want = [DX[d], 0, DZ[d]];
        const yb = nh[d];
        const yPlinth = Math.min(yb + 0.26, yEdge);
        const yFrieze = Math.max(yPlinth, yEdge - 0.14);
        // A wall sticking out next to either end makes that end a concave corner.
        const latAx = Math.sign(ax - bx), latAz = Math.sign(az - bz);
        const endA = hAt(tx + DX[d] + latAx, ty + DZ[d] + latAz) > yb + 0.3 ? 0.58 : 1;
        const endB = hAt(tx + DX[d] - latAx, ty + DZ[d] - latAz) > yb + 0.3 ? 0.58 : 1;
        // Band 1: Grounded dark concrete plinth (yb -> yPlinth).
        if (yPlinth > yb + 1e-4) {
          sides.quad(
            [ax, yb, az], [bx, yb, bz], [bx, yPlinth, bz], [ax, yPlinth, az],
            shade(0.44 * endA), shade(0.44 * endB), shade(0.66 * endB), shade(0.66 * endA), want,
          );
        }
        // Band 2: Main board-formed concrete shaft (yPlinth -> yFrieze).
        if (yFrieze > yPlinth + 1e-4) {
          sides.quad(
            [ax, yPlinth, az], [bx, yPlinth, bz], [bx, yFrieze, bz], [ax, yFrieze, az],
            shade(0.86 * endA), shade(0.86 * endB), shade(1.02 * endB), shade(1.02 * endA), want,
          );
        }
        // Band 3: Under-coping recessed drip-shadow frieze (yFrieze -> yEdge).
        if (yEdge > yFrieze + 1e-4) {
          sides.quad(
            [ax, yFrieze, az], [bx, yFrieze, bz], [bx, yEdge, bz], [ax, yEdge, az],
            shade(0.72 * endA), shade(0.72 * endB), shade(0.62 * endB), shade(0.62 * endA), want,
          );
        }
        // Architectural steel fixtures emitted into `tops` (plainTex) so steel/hardware separates cleanly from board-formed concrete (+0 DC).
        const fx = tx + DX[d], fy = ty + DZ[d];
        const nx1 = tx + latAx, ny1 = ty + latAz;
        const nx2 = tx - latAx, ny2 = ty - latAz;
        const isStraightWall = yb < 1e-4 && H >= WALL_H - 0.05 &&
          Math.abs(hAt(nx1, ny1) - H) < 1e-3 && Math.abs(hAt(nx2, ny2) - H) < 1e-3 &&
          tileAt(nx1, ny1) !== TILE_DOOR && tileAt(nx2, ny2) !== TILE_DOOR &&
          isWallMountClear(fx, fy);
        if (isStraightWall) {
          const mx = (ax + bx) * 0.5;
          const mz = (az + bz) * 0.5;
          const txDir = bx - ax;
          const tzDir = bz - az;
          const nL = [-txDir, 0, -tzDir];
          const nR = [txDir, 0, tzDir];
          const emitTopMount = (offLat, halfW, depth, y0, y1, cf0, cf1, cs0, cs1, cTopCol, cBotCol) => {
            if (y1 <= y0 + 1e-4) return;
            const cx = mx + txDir * offLat;
            const cz = mz + tzDir * offLat;
            const p0x = cx - txDir * halfW, p0z = cz - tzDir * halfW;
            const p1x = cx + txDir * halfW, p1z = cz + tzDir * halfW;
            const q0x = p0x + DX[d] * depth, q0z = p0z + DZ[d] * depth;
            const q1x = p1x + DX[d] * depth, q1z = p1z + DZ[d] * depth;
            tops.quad([q0x, y0, q0z], [q1x, y0, q1z], [q1x, y1, q1z], [q0x, y1, q0z], cf0, cf0, cf1, cf1, want);
            tops.quad([p0x, y0, p0z], [q0x, y0, q0z], [q0x, y1, q0z], [p0x, y1, p0z], cs0, cs0, cs1, cs1, nL);
            tops.quad([q1x, y0, q1z], [p1x, y0, p1z], [p1x, y1, p1z], [q1x, y1, q1z], cs0, cs0, cs1, cs1, nR);
            if (cTopCol) {
              tops.quad([p0x, y1, p0z], [p1x, y1, p1z], [q1x, y1, q1z], [q0x, y1, q0z], cTopCol, cTopCol, cTopCol, cTopCol, up);
            }
            if (cBotCol) {
              tops.quad([p0x, y0, p0z], [q0x, y0, q0z], [q1x, y0, q1z], [p1x, y0, p1z], cBotCol, cBotCol, cBotCol, cBotCol, [0, -1, 0]);
            }
          };

          if ((tx + ty) % 4 === 0) {
            // 1. Structural steel H-beam pilaster (baseplate + recessed center web + twin proud flanges + upper lintel tie-plate).
            const yBaseTop = 0.06;
            const yLintBot = Math.max(yBaseTop + 0.1, yEdge - 0.055);
            emitTopMount(0, 0.11, 0.065, 0, yBaseTop, cSteelWebLo, cSteelFlangeSide, cSteelWebLo, cSteelWebLo, cSteelCap, null);
            emitTopMount(0, 0.06, 0.030, yBaseTop, yLintBot, cSteelWebLo, cSteelWeb, cSteelWebLo, cSteelWeb, null, null);
            emitTopMount(-0.0825, 0.0225, 0.062, yBaseTop, yLintBot, cSteelFlangeSide, cSteelFlange, cSteelWebLo, cSteelFlangeSide, null, null);
            emitTopMount(0.0825, 0.0225, 0.062, yBaseTop, yLintBot, cSteelFlangeSide, cSteelFlange, cSteelWebLo, cSteelFlangeSide, null, null);
            emitTopMount(0, 0.11, 0.068, yLintBot, yEdge, cSteelFlangeSide, cSteelFlange, cSteelWebLo, cSteelFlangeSide, cSteelCap, cBreakerBot);
          } else if ((tx + ty) % 4 === 2 && yFrieze > yPlinth + 0.32) {
            const hashWallSide = ((tx * 73856093) ^ (ty * 19349663)) >>> 0;
            const bucket = hashWallSide % 3;
            if (bucket === 0) {
              // 2. Vertical steel electrical conduit riser + twin saddle clips + mid-height breaker box.
              emitTopMount(0, 0.0225, 0.032, yPlinth, yFrieze, cConduitLo, cConduit, cConduitLo, cConduit, cConduitTop, null);
              const yMidB = (yPlinth + yFrieze) * 0.5;
              emitTopMount(0, 0.038, 0.040, yPlinth + 0.12, yPlinth + 0.155, cClampSide, cClampTop, cClampSide, cClampSide, cClampTop, cBreakerBot);
              emitTopMount(0, 0.038, 0.040, yFrieze - 0.16, yFrieze - 0.125, cClampSide, cClampTop, cClampSide, cClampSide, cClampTop, cBreakerBot);
              emitTopMount(0, 0.09, 0.055, yMidB - 0.12, yMidB + 0.12, cBreakerSide, cBreakerFront, cBreakerSide, cBreakerSide, cBreakerTop, cBreakerBot);
            } else if (bucket === 1 && (d === 2 || (block[ty * w + tx] === 1 && (d === 1 || d === 3)))) {
              // 3. Armored wall-mounted bulkhead security floodlight cage (high near frieze, frosted glass <= 0.435 linear).
              const yFL0 = yFrieze - 0.24;
              const yFL1 = yFrieze - 0.02;
              emitTopMount(0, 0.16, 0.022, yFL0, yFL1, cConduitLo, cConduit, cConduitLo, cConduit, cConduitTop, cBreakerBot);
              emitTopMount(0, 0.12, 0.038, yFL0 + 0.035, yFL1 - 0.055, cFloodGlass, cFloodGlass, cFloodHoodBot, cFloodHoodBot, cFloodHoodTop, cFloodHoodBot);
              // Angled steel hood visor (0.082m proud).
              emitTopMount(0, 0.175, 0.082, yFL1 - 0.048, yFL1 - 0.012, cFloodHoodTop, cFloodHoodTop, cSteelFlangeSide, cSteelFlangeSide, cSteelCap, cFloodHoodBot);
              // Twin vertical protective cage bars + top conduit stub into frieze.
              emitTopMount(-0.055, 0.010, 0.052, yFL0 + 0.025, yFL1 - 0.045, cFloodCage, cFloodCage, cFloodCage, cFloodCage, null, cFloodCage);
              emitTopMount(0.055, 0.010, 0.052, yFL0 + 0.025, yFL1 - 0.045, cFloodCage, cFloodCage, cFloodCage, cFloodCage, null, cFloodCage);
              emitTopMount(0, 0.016, 0.026, yFL1 - 0.012, yEdge, cConduitLo, cConduit, cConduitLo, cConduit, null, null);
            } else if (bucket === 2) {
              // 4. Industrial louver intake grille OR horizontal twin-pipe utility manifold.
              if (((hashWallSide >>> 3) & 1) === 0) {
                const yV0 = 0.62, yV1 = 1.04;
                emitTopMount(0, 0.26, 0.034, yV0, yV1, cVentPlenum, cVentPlenum, cVentFrame, cVentFrame, cVentTop, cBreakerBot);
                // Top & bottom frame bars + 4 angled louver slats.
                emitTopMount(0, 0.26, 0.042, yV1 - 0.036, yV1, cVentFrame, cVentTop, cVentFrame, cVentFrame, cVentTop, cBreakerBot);
                emitTopMount(0, 0.26, 0.042, yV0, yV0 + 0.036, cVentFrame, cVentFrame, cVentFrame, cVentFrame, cVentTop, cBreakerBot);
                for (let k = 0; k < 4; k++) {
                  const sy0 = yV0 + 0.065 + k * 0.078;
                  emitTopMount(0, 0.22, 0.044, sy0, sy0 + 0.036, cVentSlatLo, cVentSlatHi, cVentFrame, cVentFrame, cVentSlatHi, cVentSlatLo);
                }
              } else {
                // Horizontal twin-pipe utility manifold (0.86m span, 2 pipes + 2 vertical saddle clamps).
                emitTopMount(0, 0.43, 0.036, 0.44, 0.50, cPipeSide, cPipeFace, cPipeSide, cPipeSide, cVentTop, cBreakerBot);
                emitTopMount(0, 0.43, 0.036, 0.56, 0.62, cPipeSide, cPipeFace, cPipeSide, cPipeSide, cVentTop, cBreakerBot);
                emitTopMount(-0.24, 0.028, 0.048, 0.41, 0.65, cClampSide, cClampTop, cClampSide, cClampSide, cClampTop, cBreakerBot);
                emitTopMount(0.24, 0.028, 0.048, 0.41, 0.65, cClampSide, cClampTop, cClampSide, cClampSide, cClampTop, cBreakerBot);
              }
            }
          }
        }
        // Chamfer: from the edge line up to the (inset) top vertices.
        const prev = (d + 3) % 4;
        const next = (d + 1) % 4;
        const tax = ax - DX[d] * c + (exp[prev] ? -DX[prev] * c : 0);
        const taz = az - DZ[d] * c + (exp[prev] ? -DZ[prev] * c : 0);
        const tbx = bx - DX[d] * c + (exp[next] ? -DX[next] * c : 0);
        const tbz = bz - DZ[d] * c + (exp[next] ? -DZ[next] * c : 0);
        const cChamfer = (d === 0 || d === 3) ? cTrimSun : cTrimShade;
        tops.quad(
          [ax, yEdge, az], [bx, yEdge, bz], [tbx, yTop, tbz], [tax, yTop, taz],
          cChamfer, cChamfer, cChamfer, cChamfer, [DX[d], 1, DZ[d]],
        );
      }

      // ---- Bolted steel corner-guard bumpers on exposed south convex wall corners (+0 DC, plainTex).
      if (H >= WALL_H - 0.05 && exp[2] && nh[2] < 1e-4 && isWallMountClear(tx, ty + 1)) {
        const arm = 0.11;
        const th = 0.022;
        const y0 = 0.02;
        const y1 = Math.min(1.18, yEdge - 0.08);
        for (const [dSide, sx] of [[1, 1], [3, -1]]) {
          if (!exp[dSide] || nh[dSide] >= 1e-4 || !isWallMountClear(tx + sx, ty)) continue;
          const cx = sx > 0 ? tx + 1 : tx;
          const cz = ty + 1;
          const xIn = cx - sx * arm;
          const xOut = cx + sx * th;
          const zIn = cz - arm;
          const zOut = cz + th;
          // Main vertical dark gunmetal L-angle guard (2 clean wings around the corner).
          tops.box(Math.min(xIn, xOut), y0, cz, Math.max(xIn, xOut), y1, zOut, cCornerBand, cCornerGuard, 0.65);
          tops.box(Math.min(cx, xOut), y0, zIn, Math.max(cx, xOut), y1, cz, cCornerBand, cCornerGuard, 0.65);
          // Twin brushed galvanized steel reinforcement bands at low & upper-mid height.
          for (const ybBand of [0.28, 0.86]) {
            const xBOut = cx + sx * (th + 0.006);
            const zBOut = cz + th + 0.006;
            tops.box(Math.min(xIn + sx * 0.01, xBOut), ybBand, cz, Math.max(xIn + sx * 0.01, xBOut), ybBand + 0.065, zBOut, cSteelCap, cCornerBand, 0.78);
            tops.box(Math.min(cx, xBOut), ybBand, zIn + 0.01, Math.max(cx, xBOut), ybBand + 0.065, cz, cSteelCap, cCornerBand, 0.78);
          }
        }
      }

      // ---- Concave-corner fillers (close the chamfer ends of the two neighbours).
      for (let k = 0; k < 4; k++) {
        const sx = k === 0 || k === 3 ? -1 : 1; // NW, NE, SE, SW
        const sz = k < 2 ? -1 : 1;
        if (Math.abs(hAt(tx + sx, ty) - H) > 1e-3 || Math.abs(hAt(tx, ty + sz) - H) > 1e-3) continue;
        if (hAt(tx + sx, ty + sz) >= H - 1e-3) continue;
        const cx = tx + (sx > 0 ? 1 : 0);
        const cz = ty + (sz > 0 ? 1 : 0);
        const cCornerZ = sz < 0 ? cTrimSun : cTrimShade;
        const cCornerX = sx < 0 ? cTrimSun : cTrimShade;
        tops.tri([cx - sx * c, yTop, cz], [cx, yTop, cz], [cx, yEdge, cz], cCornerZ, cCornerZ, cCornerZ, [0, 0, sz]);
        tops.tri([cx, yEdge, cz], [cx, yTop, cz], [cx, yTop, cz - sz * c], cCornerX, cCornerX, cCornerX, [sx, 0, 0]);
      }

      // ---- Top. 4x4 vertex grid: the outer ring is inset where the edge is chamfered.
      // Per-2-tile deterministic coping-slab tonal variance (0.95..1.05).
      const sx2 = tx >> 1;
      const sy2 = ty >> 1;
      const slabHash = (((sx2 * 374761393) ^ (sy2 * 668265263)) >>> 0);
      const slabTone = 0.95 + ((slabHash % 101) / 100) * 0.10;
      const cCapTile = clampLinear(cCap.clone().multiplyScalar(slabTone));
      const xs = [tx, tx + PARAPET, tx + 1 - PARAPET, tx + 1];
      const zs = [ty, ty + PARAPET, ty + 1 - PARAPET, ty + 1];
      const gx = (i, j) => (i === 0 && exp[3] ? xs[0] + c : i === 3 && exp[1] ? xs[3] - c : xs[i]);
      const gz = (i, j) => (j === 0 && exp[0] ? zs[0] + c : j === 3 && exp[2] ? zs[3] - c : zs[j]);
      if (!block[ty * w + tx]) {
        const isStraightEW = (x, y) => Math.abs(hAt(x, y) - H) < 1e-3 && !isBlock(x, y) &&
          hAt(x, y - 1) < H - 1e-3 && hAt(x, y + 1) < H - 1e-3;
        const isStraightNS = (x, y) => Math.abs(hAt(x, y) - H) < 1e-3 && !isBlock(x, y) &&
          hAt(x - 1, y) < H - 1e-3 && hAt(x + 1, y) < H - 1e-3;
        let splitDir = 0;
        if (exp[0] && exp[2]) {
          if ((tx & 1) === 0 && isStraightEW(tx - 1, ty)) splitDir = 1;
          else if ((tx & 1) === 1 && isStraightEW(tx + 1, ty)) splitDir = 2;
        } else if (exp[1] && exp[3]) {
          if ((ty & 1) === 0 && isStraightNS(tx, ty - 1)) splitDir = 3;
          else if ((ty & 1) === 1 && isStraightNS(tx, ty + 1)) splitDir = 4;
        }
        emitCapRect(gx(0, 0), gz(0, 0), gx(3, 3), gz(3, 3), yTop, cCapTile, splitDir);
        continue;
      }
      // Roofed block: parapet cells stay at the top, roof cells drop.
      const bN = isBlock(tx, ty - 1), bS = isBlock(tx, ty + 1), bW = isBlock(tx - 1, ty), bE = isBlock(tx + 1, ty);
      const roof = [
        [bN && bW && isBlock(tx - 1, ty - 1), bN, bN && bE && isBlock(tx + 1, ty - 1)],
        [bW, true, bE],
        [bS && bW && isBlock(tx - 1, ty + 1), bS, bS && bE && isBlock(tx + 1, ty + 1)],
      ]; // roof[j][i]
      const yRoof = yTop - ROOF_DROP;
      // A roof vertex is darkened (AO) when any cell around it is parapet.
      const vertexDark = (i, j) => {
        for (let cj = j - 1; cj <= j; cj++) {
          for (let ci = i - 1; ci <= i; ci++) {
            if (ci < 0 || cj < 0 || ci > 2 || cj > 2) continue;
            if (!roof[cj][ci]) return true;
          }
        }
        return false;
      };
      for (let j = 0; j < 3; j++) {
        for (let i = 0; i < 3; i++) {
          const isRoof = roof[j][i];
          const y = isRoof ? yRoof : yTop;
          if (isRoof) {
            const col = (vi, vj) => (vertexDark(vi, vj) ? cRoofAo : cRoof);
            tops.quad(
              [gx(i, j), y, gz(i, j)], [gx(i + 1, j), y, gz(i + 1, j)],
              [gx(i + 1, j + 1), y, gz(i + 1, j + 1)], [gx(i, j + 1), y, gz(i, j + 1)],
              col(i, j), col(i + 1, j), col(i + 1, j + 1), col(i, j + 1), up,
            );
          } else {
            let pSplit = 0;
            if (j === 0 && !bN && exp[0]) {
              if (i === 0 && (tx & 1) === 0 && bW && !isBlock(tx - 1, ty - 1) && hAt(tx - 1, ty - 1) < H - 1e-3) pSplit = 1;
              else if (i === 2 && (tx & 1) === 1 && bE && !isBlock(tx + 1, ty - 1) && hAt(tx + 1, ty - 1) < H - 1e-3) pSplit = 2;
            } else if (j === 2 && !bS && exp[2]) {
              if (i === 0 && (tx & 1) === 0 && bW && !isBlock(tx - 1, ty + 1) && hAt(tx - 1, ty + 1) < H - 1e-3) pSplit = 1;
              else if (i === 2 && (tx & 1) === 1 && bE && !isBlock(tx + 1, ty + 1) && hAt(tx + 1, ty + 1) < H - 1e-3) pSplit = 2;
            } else if (i === 0 && !bW && exp[3]) {
              if (j === 0 && (ty & 1) === 0 && bN && !isBlock(tx - 1, ty - 1) && hAt(tx - 1, ty - 1) < H - 1e-3) pSplit = 3;
              else if (j === 2 && (ty & 1) === 1 && bS && !isBlock(tx - 1, ty + 1) && hAt(tx - 1, ty + 1) < H - 1e-3) pSplit = 4;
            } else if (i === 2 && !bE && exp[1]) {
              if (j === 0 && (ty & 1) === 0 && bN && !isBlock(tx + 1, ty - 1) && hAt(tx + 1, ty - 1) < H - 1e-3) pSplit = 3;
              else if (j === 2 && (ty & 1) === 1 && bS && !isBlock(tx + 1, ty + 1) && hAt(tx + 1, ty + 1) < H - 1e-3) pSplit = 4;
            }
            emitCapRect(gx(i, j), gz(i, j), gx(i + 1, j + 1), gz(i + 1, j + 1), y, cCapTile, pSplit);
          }
          // Inner parapet faces toward the east and south neighbours of this cell.
          if (i < 2 && roof[j][i + 1] !== isRoof) {
            const x = xs[i + 1];
            tops.quad(
              [x, yRoof, gz(i + 1, j)], [x, yRoof, gz(i + 1, j + 1)], [x, yTop, gz(i + 1, j + 1)], [x, yTop, gz(i + 1, j)],
              cInner, cInner, cInner, cInner, [isRoof ? -1 : 1, 0, 0],
            );
          }
          if (j < 2 && roof[j + 1][i] !== isRoof) {
            const z = zs[j + 1];
            tops.quad(
              [gx(i, j + 1), yRoof, z], [gx(i + 1, j + 1), yRoof, z], [gx(i + 1, j + 1), yTop, z], [gx(i, j + 1), yTop, z],
              cInner, cInner, cInner, cInner, [0, 0, isRoof ? -1 : 1],
            );
          }
        }
      }
      // Rooftop mechanical curb / HVAC housing on interior cells of larger 2x2+ blocks
      // (inset strictly inside PARAPET on exposed sides so it never clips a parapet wall).
      // Tiles claimed by a multi-tile hero rooftop assembly skip the legacy per-tile scatter.
      if (!heroClaimed || !heroClaimed[ty * w + tx]) {
      const hashTile = ((tx * 73856093) ^ (ty * 19349663)) >>> 0;
      if (bN && bS && (bE || bW) && (hashTile % 5 === 0)) {
        const mh = 0.22 + (hashTile % 3) * 0.04;
        const mx0 = tx + (bW ? 0.18 : PARAPET + 0.06);
        const mx1 = tx + (bE ? 0.82 : 1 - PARAPET - 0.06);
        const mz0 = ty + 0.2;
        const mz1 = ty + 0.8;
        const dx = mx1 - mx0;
        const dz = mz1 - mz0;
        const yCurb = yRoof + 0.05;
        const yTopH = yRoof + mh;
        const inset = 0.02;
        const hx0 = mx0 + inset;
        const hx1 = mx1 - inset;
        const hz0 = mz0 + inset;
        const hz1 = mz1 - inset;
        const lip = 0.055;
        const yLip = yTopH + 0.035;
        // Shared curb pad + main housing (top face serves as recessed dark plenum floor) + 4 shroud lips.
        tops.box(mx0, yRoof, mz0, mx1, yCurb, mz1, cRoofAo, cHvacWell, 0.65);
        tops.box(hx0, yCurb, hz0, hx1, yTopH, hz1, cHvacWell, cFrame, 0.58);
        tops.box(hx0, yTopH, hz0, hx1, yLip, hz0 + lip, cCap, cFrame, 0.72);
        tops.box(hx0, yTopH, hz1 - lip, hx1, yLip, hz1, cCap, cFrame, 0.72);
        tops.box(hx0, yTopH, hz0 + lip, hx0 + lip, yLip, hz1 - lip, cCap, cFrame, 0.72);
        tops.box(hx1 - lip, yTopH, hz0 + lip, hx1, yLip, hz1 - lip, cCap, cFrame, 0.72);

        if (((hashTile >>> 3) & 1) === 0) {
          // Variant 0: Fan-cap condenser with octagonal collar, recessed pit, hub and crossed grille bars.
          const cx = (hx0 + hx1) * 0.5;
          const cz = (hz0 + hz1) * 0.5;
          const rOuter = Math.min(dx, dz) * 0.30;
          const rInner = rOuter * 0.72;
          const rHub = rInner * 0.32;
          const yCollar = yTopH + 0.045;
          const yPit = yTopH + 0.004;
          const yHub = yTopH + 0.036;
          const cCollarLo = cFrame.clone().multiplyScalar(0.7);
          const segs = 8;
          const aOff = Math.PI / segs;
          for (let k = 0; k < segs; k++) {
            const a0 = aOff + (k * Math.PI * 2) / segs;
            const a1 = aOff + ((k + 1) * Math.PI * 2) / segs;
            const am = (a0 + a1) * 0.5;
            const c0 = Math.cos(a0), s0 = Math.sin(a0);
            const c1 = Math.cos(a1), s1 = Math.sin(a1);
            const cm = Math.cos(am), sm = Math.sin(am);
            const ox0 = cx + c0 * rOuter, oz0 = cz + s0 * rOuter;
            const ox1 = cx + c1 * rOuter, oz1 = cz + s1 * rOuter;
            const ix0 = cx + c0 * rInner, iz0 = cz + s0 * rInner;
            const ix1 = cx + c1 * rInner, iz1 = cz + s1 * rInner;
            const ux0 = cx + c0 * rHub, uz0 = cz + s0 * rHub;
            const ux1 = cx + c1 * rHub, uz1 = cz + s1 * rHub;
            // Collar outer wall, inner wall and top rim.
            tops.quad([ox0, yTopH, oz0], [ox1, yTopH, oz1], [ox1, yCollar, oz1], [ox0, yCollar, oz0],
              cCollarLo, cCollarLo, cFrame, cFrame, [cm, 0, sm]);
            tops.quad([ix0, yTopH, iz0], [ix1, yTopH, iz1], [ix1, yCollar, iz1], [ix0, yCollar, iz0],
              cHvacPit, cHvacPit, cHvacWell, cHvacWell, [-cm, 0, -sm]);
            tops.quad([ox0, yCollar, oz0], [ox1, yCollar, oz1], [ix1, yCollar, iz1], [ix0, yCollar, iz0],
              cCap, cCap, cCap, cCap, up);
            // Dark recessed fan pit floor.
            tops.tri([cx, yPit, cz], [ix0, yPit, iz0], [ix1, yPit, iz1], cHvacPit, cHvacPit, cHvacPit, up);
            // Octagonal center hub.
            tops.quad([ux0, yPit, uz0], [ux1, yPit, uz1], [ux1, yHub, uz1], [ux0, yHub, uz0],
              cCollarLo, cCollarLo, cFrame, cFrame, [cm, 0, sm]);
            tops.tri([cx, yHub, cz], [ux0, yHub, uz0], [ux1, yHub, uz1], cFrameTop, cFrameTop, cFrameTop, up);
          }
          // Two slim crossed grille bars spanning from hub to inner collar.
          const barHalf = 0.009;
          const barSpan = rInner * 0.94;
          const barY0 = yTopH + 0.034;
          const barY1 = yTopH + 0.043;
          tops.box(cx - barSpan, barY0, cz - barHalf, cx + barSpan, barY1, cz + barHalf, cFrameTop, cFrame, 0.8);
          tops.box(cx - barHalf, barY0, cz - barSpan, cx + barHalf, barY1, cz - barHalf, cFrameTop, cFrame, 0.8);
          tops.box(cx - barHalf, barY0, cz + barHalf, cx + barHalf, barY1, cz + barSpan, cFrameTop, cFrame, 0.8);
        } else {
          // Variant 1: Louvered penthouse with dark intake bed, 4 stepped louver slats and corner conduit cap.
          const ix0 = hx0 + lip + 0.015;
          const ix1 = hx1 - lip - 0.015;
          const iz0 = hz0 + lip + 0.015;
          const iz1 = hz1 - lip - 0.015;
          const yBed = yTopH + 0.003;
          tops.quad([ix0, yBed, iz0], [ix1, yBed, iz0], [ix1, yBed, iz1], [ix0, yBed, iz1],
            cHvacPit, cHvacPit, cHvacPit, cHvacPit, up);
          const slatY0 = yBed;
          const slatYMid = yBed + 0.018;
          const slatY1 = yBed + 0.036;
          const alongX = ((hashTile >>> 4) & 1) === 0;
          if (alongX) {
            const slot = (iz1 - iz0) / 4;
            const pad = slot * 0.14;
            for (let k = 0; k < 4; k++) {
              const sz0 = iz0 + k * slot + pad;
              const sz1 = iz0 + (k + 1) * slot - pad;
              const szMid = sz0 + (sz1 - sz0) * 0.42;
              tops.box(ix0, slatY0, sz0, ix1, slatYMid, sz1, cFrame, cHvacWell, 0.6);
              tops.box(ix0, slatYMid, sz0, ix1, slatY1, szMid, cCap, cFrame, 0.72);
            }
          } else {
            const slot = (ix1 - ix0) / 4;
            const pad = slot * 0.14;
            for (let k = 0; k < 4; k++) {
              const sx0 = ix0 + k * slot + pad;
              const sx1 = ix0 + (k + 1) * slot - pad;
              const sxMid = sx0 + (sx1 - sx0) * 0.42;
              tops.box(sx0, slatY0, iz0, sx1, slatYMid, iz1, cFrame, cHvacWell, 0.6);
              tops.box(sx0, slatYMid, iz0, sxMid, slatY1, iz1, cCap, cFrame, 0.72);
            }
          }
          // Small corner electrical conduit cap on the NW shroud lip.
          tops.box(hx0 + 0.008, yLip, hz0 + 0.008, hx0 + 0.088, yLip + 0.048, hz0 + 0.088, cFrameTop, cFrame, 0.7);
        }
      } else if (bN && bS && (bE || bW) && (hashTile % 5 === 2)) {
        // Armored rooftop access hatch (0.58x0.58m curb, beveled sloped hinged lid,
        // twin dark hinge knuckles and top steel grab handle, seated cleanly inside PARAPET).
        const rx0 = tx + (bW && roof[0][0] && roof[2][0] ? 0.14 : PARAPET + 0.03);
        const rx1 = tx + (bE && roof[0][2] && roof[2][2] ? 0.86 : 1 - PARAPET - 0.03);
        const rz0 = ty + (roof[0][0] && roof[0][2] ? 0.14 : PARAPET + 0.03);
        const rz1 = ty + (roof[2][0] && roof[2][2] ? 0.86 : 1 - PARAPET - 0.03);
        const hw = Math.min(0.29, (rx1 - rx0) * 0.5);
        const hd = Math.min(0.29, (rz1 - rz0) * 0.5);
        if (hw > 0.18 && hd > 0.18) {
          const cx = (rx0 + rx1) * 0.5;
          const cz = (rz0 + rz1) * 0.5;
          const x0 = cx - hw, x1 = cx + hw;
          const z0 = cz - hd, z1 = cz + hd;
          const yCurb = yRoof + 0.10;
          // Raised steel curb (4 vertical sides; top is covered by lid).
          tops.quad([x0, yRoof, z1], [x1, yRoof, z1], [x1, yCurb, z1], [x0, yCurb, z1], cHatchCurbLo, cHatchCurbLo, cHatchCurb, cHatchCurb, [0, 0, 1]);
          tops.quad([x1, yRoof, z0], [x0, yRoof, z0], [x0, yCurb, z0], [x1, yCurb, z0], cHatchCurbLo, cHatchCurbLo, cHatchCurb, cHatchCurb, [0, 0, -1]);
          tops.quad([x1, yRoof, z1], [x1, yRoof, z0], [x1, yCurb, z0], [x1, yCurb, z1], cHatchCurbLo, cHatchCurbLo, cHatchCurb, cHatchCurb, [1, 0, 0]);
          tops.quad([x0, yRoof, z0], [x0, yRoof, z1], [x0, yCurb, z1], [x0, yCurb, z0], cHatchCurbLo, cHatchCurbLo, cHatchCurb, cHatchCurb, [-1, 0, 0]);
          // Beveled sloped hinged lid (slopes gently from hinge edge -Z down to latch edge +Z).
          const lx0 = x0 - 0.012, lx1 = x1 + 0.012;
          const lz0 = z0 - 0.012, lz1 = z1 + 0.012;
          const bx0 = lx0 + 0.045, bx1 = lx1 - 0.045;
          const bz0 = lz0 + 0.045, bz1 = lz1 - 0.045;
          const yLidN = yCurb + 0.048;
          const yLidS = yCurb + 0.026;
          const yDeckN = yLidN + 0.028;
          const yDeckS = yLidS + 0.028;
          // 4 lid rim sides.
          tops.quad([lx0, yCurb, lz1], [lx1, yCurb, lz1], [lx1, yLidS, lz1], [lx0, yLidS, lz1], cHatchCurb, cHatchCurb, cHatchLid, cHatchLid, [0, 0, 1]);
          tops.quad([lx1, yCurb, lz0], [lx0, yCurb, lz0], [lx0, yLidN, lz0], [lx1, yLidN, lz0], cHatchCurb, cHatchCurb, cHatchLid, cHatchLid, [0, 0, -1]);
          tops.quad([lx1, yCurb, lz1], [lx1, yCurb, lz0], [lx1, yLidN, lz0], [lx1, yLidS, lz1], cHatchCurb, cHatchCurb, cHatchLid, cHatchLid, [1, 0, 0]);
          tops.quad([lx0, yCurb, lz0], [lx0, yCurb, lz1], [lx0, yLidS, lz1], [lx0, yLidN, lz0], cHatchCurb, cHatchCurb, cHatchLid, cHatchLid, [-1, 0, 0]);
          // 4 beveled lid chamfer slopes + sloped top plate.
          tops.quad([lx0, yLidS, lz1], [lx1, yLidS, lz1], [bx1, yDeckS, bz1], [bx0, yDeckS, bz1], cHatchLidHi, cHatchLidHi, cHatchLidHi, cHatchLidHi, [0, 1, 1]);
          tops.quad([lx1, yLidN, lz0], [lx0, yLidN, lz0], [bx0, yDeckN, bz0], [bx1, yDeckN, bz0], cHatchLidHi, cHatchLidHi, cHatchLidHi, cHatchLidHi, [0, 1, -1]);
          tops.quad([lx1, yLidS, lz1], [lx1, yLidN, lz0], [bx1, yDeckN, bz0], [bx1, yDeckS, bz1], cHatchLidHi, cHatchLidHi, cHatchLidHi, cHatchLidHi, [1, 1, 0]);
          tops.quad([lx0, yLidN, lz0], [lx0, yLidS, lz1], [bx0, yDeckS, bz1], [bx0, yDeckN, bz0], cHatchLidHi, cHatchLidHi, cHatchLidHi, cHatchLidHi, [-1, 1, 0]);
          tops.quad([bx0, yDeckN, bz0], [bx1, yDeckN, bz0], [bx1, yDeckS, bz1], [bx0, yDeckS, bz1], cHatchLid, cHatchLid, cHatchLid, cHatchLid, up);
          // Twin dark hinge knuckles along the -Z hinge edge (4 visible faces each).
          for (const hs of [-1, 1]) {
            const hx0 = cx + hs * hw * 0.52 - 0.04;
            const hx1 = hx0 + 0.08;
            const hz0 = lz0 - 0.036;
            const hz1 = lz0 + 0.006;
            const hy0 = yCurb - 0.008;
            const hy1 = yLidN + 0.014;
            tops.quad([hx0, hy1, hz0], [hx1, hy1, hz0], [hx1, hy1, hz1], [hx0, hy1, hz1], cHatchLid, cHatchLid, cHatchLid, cHatchLid, up);
            tops.quad([hx1, hy0, hz0], [hx0, hy0, hz0], [hx0, hy1, hz0], [hx1, hy1, hz0], cHatchHw, cHatchHw, cHatchHw, cHatchHw, [0, 0, -1]);
            tops.quad([hx1, hy0, hz1], [hx1, hy0, hz0], [hx1, hy1, hz0], [hx1, hy1, hz1], cHatchHw, cHatchHw, cHatchHw, cHatchHw, [1, 0, 0]);
            tops.quad([hx0, hy0, hz0], [hx0, hy0, hz1], [hx0, hy1, hz1], [hx0, hy1, hz0], cHatchHw, cHatchHw, cHatchHw, cHatchHw, [-1, 0, 0]);
          }
          // Top steel grab handle near the +Z latch edge.
          const gZ0 = bz1 - 0.09;
          const gZ1 = bz1 - 0.052;
          const gY0 = yDeckS - 0.002;
          const gY1 = yDeckS + 0.036;
          tops.box(cx - 0.095, gY0, gZ0, cx + 0.095, gY1, gZ1, cHatchHandle, cHatchHw, 0.72);
        }
      } else if (bN && bS && (bE || bW) && (hashTile % 5 === 3)) {
        // Galvanized rooftop conduit / ventilation duct on twin raised concrete sleepers
        // with central flange collar seam (strictly inset inside PARAPET).
        const rx0 = tx + (bW && roof[0][0] && roof[2][0] ? 0.14 : PARAPET + 0.03);
        const rx1 = tx + (bE && roof[0][2] && roof[2][2] ? 0.86 : 1 - PARAPET - 0.03);
        const rz0 = ty + (roof[0][0] && roof[0][2] ? 0.14 : PARAPET + 0.03);
        const rz1 = ty + (roof[2][0] && roof[2][2] ? 0.86 : 1 - PARAPET - 0.03);
        const cx = (rx0 + rx1) * 0.5;
        const cz = (rz0 + rz1) * 0.5;
        const alongX = ((hashTile >>> 4) & 1) === 0;
        const ySlp = yRoof + 0.07;
        const yDuct = yRoof + 0.21;
        if (alongX) {
          const halfL = Math.min(0.32, (rx1 - rx0) * 0.5);
          const dw = Math.min(0.105, (rz1 - rz0) * 0.36);
          const sw = dw + 0.032;
          if (halfL > 0.16 && dw > 0.06) {
            for (const sgn of [-1, 1]) {
              const sx = cx + sgn * halfL * 0.62;
              tops.box(sx - 0.042, yRoof, cz - sw, sx + 0.042, ySlp, cz + sw, cSleeperTop, cSleeperSide, 0.65);
            }
            tops.box(cx - halfL, ySlp, cz - dw, cx + halfL, yDuct, cz + dw, cDuctTop, cDuctSide, 0.72);
            tops.box(cx - 0.025, ySlp - 0.012, cz - dw - 0.018, cx + 0.025, yDuct + 0.018, cz + dw + 0.018, cFlangeTop, cFlangeSide, 0.68);
          }
        } else {
          const halfL = Math.min(0.32, (rz1 - rz0) * 0.5);
          const dw = Math.min(0.105, (rx1 - rx0) * 0.36);
          const sw = dw + 0.032;
          if (halfL > 0.16 && dw > 0.06) {
            for (const sgn of [-1, 1]) {
              const sz = cz + sgn * halfL * 0.62;
              tops.box(cx - sw, yRoof, sz - 0.042, cx + sw, ySlp, sz + 0.042, cSleeperTop, cSleeperSide, 0.65);
            }
            tops.box(cx - dw, ySlp, cz - halfL, cx + dw, yDuct, cz + halfL, cDuctTop, cDuctSide, 0.72);
            tops.box(cx - dw - 0.018, ySlp - 0.012, cz - 0.025, cx + dw + 0.018, yDuct + 0.018, cz + 0.025, cFlangeTop, cFlangeSide, 0.68);
          }
        }
      }
      }
      // Outer roof corner parapet junction boxes & slim comms dipole masts (sparse).
      if ((tx + ty) % 3 === 0) {
        const cornerDefs = [
          [0, 3, -1, -1], // NW
          [0, 1, 1, -1], // NE
          [2, 1, 1, 1], // SE
          [2, 3, -1, 1], // SW
        ];
        for (const [dZ, dX, sx, sz] of cornerDefs) {
          if (!exp[dZ] || !exp[dX]) continue;
          const jx = tx + (sx < 0 ? 0.172 : 0.828);
          const jz = ty + (sz < 0 ? 0.172 : 0.828);
          // Compact gunmetal junction box (0.16 x 0.14 x 0.16m).
          tops.box(jx - 0.08, yTop, jz - 0.08, jx + 0.08, yTop + 0.14, jz + 0.08, cJboxTop, cJboxSide, 0.65);
          // Slim 0.48m vertical steel comms dipole mast (0.024m square post, y <= yTop + 0.52).
          tops.box(jx - 0.012, yTop + 0.04, jz - 0.012, jx + 0.012, yTop + 0.52, jz + 0.012, cMastTop, cMastSide, 0.75);
          // Tiny crossed dipole elements near mast tip.
          tops.box(jx - 0.08, yTop + 0.44, jz - 0.008, jx + 0.08, yTop + 0.456, jz + 0.008, cMastTop, cMastSide, 0.8);
          tops.box(jx - 0.008, yTop + 0.37, jz - 0.065, jx + 0.008, yTop + 0.386, jz + 0.065, cMastTop, cMastSide, 0.8);
          break;
        }
      }
      // Parapet drainage scupper notches + galvanized overflow spout lips along straight parapet runs.
      if ((tx + ty) % 4 === 1) {
        for (let d = 0; d < 4; d++) {
          if (!exp[d]) continue;
          const lx = (d === 0 || d === 2) ? 1 : 0;
          const ly = (d === 1 || d === 3) ? 1 : 0;
          const fx = tx + DX[d], fy = ty + DZ[d];
          const b1 = isBlock(tx - lx, ty - ly) && hAt(tx - lx + DX[d], ty - ly + DZ[d]) < H - 1e-3;
          const b2 = isBlock(tx + lx, ty + ly) && hAt(tx + lx + DX[d], ty + ly + DZ[d]) < H - 1e-3;
          if (!b1 || !b2) continue;
          if (tileAt(fx, fy) === TILE_DOOR ||
            tileAt(tx - lx + DX[d], ty - ly + DZ[d]) === TILE_DOOR ||
            tileAt(tx + lx + DX[d], ty + ly + DZ[d]) === TILE_DOOR) continue;
          const ySp0 = yRoof + 0.015;
          const ySp1 = yRoof + 0.055;
          const yNt1 = yRoof + 0.125;
          if (d === 0) {
            const zIn = ty + PARAPET;
            tops.box(tx + 0.42, ySp0, zIn, tx + 0.58, ySp1, zIn + 0.065, cSpoutTop, cSpoutSide, 0.65);
            tops.quad([tx + 0.435, ySp1, zIn + 0.004], [tx + 0.565, ySp1, zIn + 0.004],
              [tx + 0.565, yNt1, zIn + 0.004], [tx + 0.435, yNt1, zIn + 0.004],
              cScupperDark, cScupperDark, cScupperDark, cScupperDark, [0, 0, 1]);
          } else if (d === 2) {
            const zIn = ty + 1 - PARAPET;
            tops.box(tx + 0.42, ySp0, zIn - 0.065, tx + 0.58, ySp1, zIn, cSpoutTop, cSpoutSide, 0.65);
            tops.quad([tx + 0.565, ySp1, zIn - 0.004], [tx + 0.435, ySp1, zIn - 0.004],
              [tx + 0.435, yNt1, zIn - 0.004], [tx + 0.565, yNt1, zIn - 0.004],
              cScupperDark, cScupperDark, cScupperDark, cScupperDark, [0, 0, -1]);
          } else if (d === 3) {
            const xIn = tx + PARAPET;
            tops.box(xIn, ySp0, ty + 0.42, xIn + 0.065, ySp1, ty + 0.58, cSpoutTop, cSpoutSide, 0.65);
            tops.quad([xIn + 0.004, ySp1, ty + 0.565], [xIn + 0.004, ySp1, ty + 0.435],
              [xIn + 0.004, yNt1, ty + 0.435], [xIn + 0.004, yNt1, ty + 0.565],
              cScupperDark, cScupperDark, cScupperDark, cScupperDark, [1, 0, 0]);
          } else {
            const xIn = tx + 1 - PARAPET;
            tops.box(xIn - 0.065, ySp0, ty + 0.42, xIn, ySp1, ty + 0.58, cSpoutTop, cSpoutSide, 0.65);
            tops.quad([xIn - 0.004, ySp1, ty + 0.435], [xIn - 0.004, ySp1, ty + 0.565],
              [xIn - 0.004, yNt1, ty + 0.565], [xIn - 0.004, yNt1, ty + 0.435],
              cScupperDark, cScupperDark, cScupperDark, cScupperDark, [-1, 0, 0]);
          }
        }
      }
    }
  }

  // ---- Door frames: gunmetal jambs, stepped lintel notch, steel threshold sill with grip-tread,
  //      barrel hinge knuckles, and overhead hydraulic door-closer box (all static, survive breach).
  //      Paired adjacent same-orientation doors merge into a single 2-tile double-door breach bay
  //      with NO center jamb, a stepped blast-transom header, center strike hardware, mirrored hinges,
  //      and opposed dual overhead closers.
  const HINGE_YS = [0.28, 0.80, 1.32];
  const { bays: doorBays } = findDoorPairs(tiles, w, h);
  for (let bi = 0; bi < doorBays.length; bi++) {
    const bay = doorBays[bi];
    const { paired, horiz, ax, ay } = bay;
    const J = 0.1; // jamb thickness
    const D0 = 0.3, D1 = 0.7; // frame depth across the wall
    const yL0 = WALL_H - 0.24;
    const yL1 = WALL_H - 0.10;
    const yTransomTop = WALL_H - 0.025;
    const ySill = 0.025;
    const yTread = ySill + 0.003;
    if (!paired) {
      const tx = ax, ty = ay;
      if (horiz) {
        tops.box(tx, 0, ty + D0, tx + J, WALL_H, ty + D1, cDoorFrameTop, cDoorFrame, 0.5);
        tops.box(tx + 1 - J, 0, ty + D0, tx + 1, WALL_H, ty + D1, cDoorFrameTop, cDoorFrame, 0.5);
        tops.box(tx + J, yL0, ty + 0.41, tx + 1 - J, yL1, ty + 0.59, cDoorFrameTop, cDoorFrame, 0.8);
        tops.box(tx + J, 0, ty + 0.35, tx + 1 - J, ySill, ty + 0.65, cDoorFrameTop, cDoorFrame, 0.72);
        // 3 protruding steel barrel hinge knuckles along inner hinge jamb.
        for (let k = 0; k < 3; k++) {
          const hy = HINGE_YS[k];
          tops.box(tx + J - 0.008, hy - 0.055, ty + 0.56, tx + J + 0.022, hy + 0.055, ty + 0.608, cHingeTop, cHingeSide, 0.65);
        }
        // Compact overhead hydraulic door-closer box mounted cleanly on lintel face.
        tops.box(tx + J + 0.06, yL0 + 0.02, ty + 0.59, tx + J + 0.34, yL1 - 0.015, ty + 0.64, cCloserTop, cCloserSide, 0.72);
        // Dual dark grip-tread inset strips flanking the door plane on the threshold sill.
        tops.quad(
          [tx + J + 0.04, yTread, ty + 0.575], [tx + 1 - J - 0.04, yTread, ty + 0.575],
          [tx + 1 - J - 0.04, yTread, ty + 0.625], [tx + J + 0.04, yTread, ty + 0.625],
          cTread, cTread, cTread, cTread, up,
        );
        tops.quad(
          [tx + J + 0.04, yTread, ty + 0.375], [tx + 1 - J - 0.04, yTread, ty + 0.375],
          [tx + 1 - J - 0.04, yTread, ty + 0.425], [tx + J + 0.04, yTread, ty + 0.425],
          cTread, cTread, cTread, cTread, up,
        );
      } else {
        tops.box(tx + D0, 0, ty, tx + D1, WALL_H, ty + J, cDoorFrameTop, cDoorFrame, 0.5);
        tops.box(tx + D0, 0, ty + 1 - J, tx + D1, WALL_H, ty + 1, cDoorFrameTop, cDoorFrame, 0.5);
        tops.box(tx + 0.41, yL0, ty + J, tx + 0.59, yL1, ty + 1 - J, cDoorFrameTop, cDoorFrame, 0.8);
        tops.box(tx + 0.35, 0, ty + J, tx + 0.65, ySill, ty + 1 - J, cDoorFrameTop, cDoorFrame, 0.72);
        // 3 protruding steel barrel hinge knuckles along inner hinge jamb (south jamb matches leaf left stile).
        for (let k = 0; k < 3; k++) {
          const hy = HINGE_YS[k];
          tops.box(tx + 0.56, hy - 0.055, ty + 1 - J - 0.022, tx + 0.608, hy + 0.055, ty + 1 - J + 0.008, cHingeTop, cHingeSide, 0.65);
        }
        // Compact overhead hydraulic door-closer box mounted cleanly on lintel face.
        tops.box(tx + 0.59, yL0 + 0.02, ty + 1 - J - 0.34, tx + 0.64, yL1 - 0.015, ty + 1 - J - 0.06, cCloserTop, cCloserSide, 0.72);
        // Dual dark grip-tread inset strips flanking the door plane on the threshold sill.
        tops.quad(
          [tx + 0.575, yTread, ty + J + 0.04], [tx + 0.625, yTread, ty + J + 0.04],
          [tx + 0.625, yTread, ty + 1 - J - 0.04], [tx + 0.575, yTread, ty + 1 - J - 0.04],
          cTread, cTread, cTread, cTread, up,
        );
        tops.quad(
          [tx + 0.375, yTread, ty + J + 0.04], [tx + 0.425, yTread, ty + J + 0.04],
          [tx + 0.425, yTread, ty + 1 - J - 0.04], [tx + 0.375, yTread, ty + 1 - J - 0.04],
          cTread, cTread, cTread, cTread, up,
        );
      }
    } else if (horiz) {
      // Paired horizontal 2-tile double-door tactical breach bay (ax..ax+2, no center jamb).
      tops.box(ax, 0, ay + D0, ax + J, WALL_H, ay + D1, cDoorFrameTop, cDoorFrame, 0.5);
      tops.box(ax + 2 - J, 0, ay + D0, ax + 2, WALL_H, ay + D1, cDoorFrameTop, cDoorFrame, 0.5);
      // Continuous 2-tile heavy steel lintel + stepped overhead armored blast-transom header cap.
      tops.box(ax + J, yL0, ay + 0.41, ax + 2 - J, yL1, ay + 0.59, cDoorFrameTop, cDoorFrame, 0.8);
      tops.box(ax + J, yL1, ay + 0.34, ax + 2 - J, yTransomTop, ay + 0.66, cTransomTop, cTransomSide, 0.72);
      // Centered steel lintel strike tie-bracket proud on both faces (y >= yL0 + 0.015 avoids leaf cap clip).
      tops.box(ax + 0.91, yL0 + 0.015, ay + 0.385, ax + 1.09, yL1 - 0.01, ay + 0.615, cStrikeTop, cStrikeSide, 0.75);
      // 3 steel barrel hinge knuckles mirrored symmetrically on the inner faces of BOTH outer jambs.
      for (let k = 0; k < 3; k++) {
        const hy = HINGE_YS[k];
        tops.box(ax + J - 0.008, hy - 0.055, ay + 0.56, ax + J + 0.022, hy + 0.055, ay + 0.608, cHingeTop, cHingeSide, 0.65);
        tops.box(ax + 2 - J - 0.022, hy - 0.055, ay + 0.56, ax + 2 - J + 0.008, hy + 0.055, ay + 0.608, cHingeTop, cHingeSide, 0.65);
      }
      // Dual opposed overhead hydraulic door-closer housings + inward linkage arm stubs on visible south lintel face.
      tops.box(ax + J + 0.06, yL0 + 0.02, ay + 0.59, ax + J + 0.32, yL1 - 0.015, ay + 0.64, cCloserTop, cCloserSide, 0.72);
      tops.box(ax + J + 0.32, yL0 + 0.045, ay + 0.605, ax + J + 0.42, yL0 + 0.075, ay + 0.632, cStrikeTop, cStrikeSide, 0.75);
      tops.box(ax + 2 - J - 0.32, yL0 + 0.02, ay + 0.59, ax + 2 - J - 0.06, yL1 - 0.015, ay + 0.64, cCloserTop, cCloserSide, 0.72);
      tops.box(ax + 2 - J - 0.42, yL0 + 0.045, ay + 0.605, ax + 2 - J - 0.32, yL0 + 0.075, ay + 0.632, cStrikeTop, cStrikeSide, 0.75);
      // Continuous 2-tile steel threshold sill + unbroken dual grip-tread strips + flush center floor strike plate.
      tops.box(ax + J, 0, ay + 0.35, ax + 2 - J, ySill, ay + 0.65, cDoorFrameTop, cDoorFrame, 0.72);
      tops.quad(
        [ax + J + 0.04, yTread, ay + 0.575], [ax + 2 - J - 0.04, yTread, ay + 0.575],
        [ax + 2 - J - 0.04, yTread, ay + 0.625], [ax + J + 0.04, yTread, ay + 0.625],
        cTread, cTread, cTread, cTread, up,
      );
      tops.quad(
        [ax + J + 0.04, yTread, ay + 0.375], [ax + 2 - J - 0.04, yTread, ay + 0.375],
        [ax + 2 - J - 0.04, yTread, ay + 0.425], [ax + J + 0.04, yTread, ay + 0.425],
        cTread, cTread, cTread, cTread, up,
      );
      tops.quad(
        [ax + 0.94, yTread, ay + 0.45], [ax + 1.06, yTread, ay + 0.45],
        [ax + 1.06, yTread, ay + 0.55], [ax + 0.94, yTread, ay + 0.55],
        cStrikeTop, cStrikeTop, cStrikeTop, cStrikeTop, up,
      );
    } else {
      // Paired vertical 2-tile double-door tactical breach bay (ay..ay+2, no center jamb).
      tops.box(ax + D0, 0, ay, ax + D1, WALL_H, ay + J, cDoorFrameTop, cDoorFrame, 0.5);
      tops.box(ax + D0, 0, ay + 2 - J, ax + D1, WALL_H, ay + 2, cDoorFrameTop, cDoorFrame, 0.5);
      // Continuous 2-tile heavy steel lintel + stepped overhead armored blast-transom header cap.
      tops.box(ax + 0.41, yL0, ay + J, ax + 0.59, yL1, ay + 2 - J, cDoorFrameTop, cDoorFrame, 0.8);
      tops.box(ax + 0.34, yL1, ay + J, ax + 0.66, yTransomTop, ay + 2 - J, cTransomTop, cTransomSide, 0.72);
      // Centered steel lintel strike tie-bracket proud on both faces (y >= yL0 + 0.015 avoids leaf cap clip).
      tops.box(ax + 0.385, yL0 + 0.015, ay + 0.91, ax + 0.615, yL1 - 0.01, ay + 1.09, cStrikeTop, cStrikeSide, 0.75);
      // 3 steel barrel hinge knuckles mirrored symmetrically on the inner faces of BOTH outer jambs.
      for (let k = 0; k < 3; k++) {
        const hy = HINGE_YS[k];
        tops.box(ax + 0.56, hy - 0.055, ay + J - 0.008, ax + 0.608, hy + 0.055, ay + J + 0.022, cHingeTop, cHingeSide, 0.65);
        tops.box(ax + 0.56, hy - 0.055, ay + 2 - J - 0.022, ax + 0.608, hy + 0.055, ay + 2 - J + 0.008, cHingeTop, cHingeSide, 0.65);
      }
      // Dual opposed overhead hydraulic door-closer housings + inward linkage arm stubs on visible east lintel face.
      tops.box(ax + 0.59, yL0 + 0.02, ay + J + 0.06, ax + 0.64, yL1 - 0.015, ay + J + 0.32, cCloserTop, cCloserSide, 0.72);
      tops.box(ax + 0.605, yL0 + 0.045, ay + J + 0.32, ax + 0.632, yL0 + 0.075, ay + J + 0.42, cStrikeTop, cStrikeSide, 0.75);
      tops.box(ax + 0.59, yL0 + 0.02, ay + 2 - J - 0.32, ax + 0.64, yL1 - 0.015, ay + 2 - J - 0.06, cCloserTop, cCloserSide, 0.72);
      tops.box(ax + 0.605, yL0 + 0.045, ay + 2 - J - 0.42, ax + 0.632, yL0 + 0.075, ay + 2 - J - 0.32, cStrikeTop, cStrikeSide, 0.75);
      // Continuous 2-tile steel threshold sill + unbroken dual grip-tread strips + flush center floor strike plate.
      tops.box(ax + 0.35, 0, ay + J, ax + 0.65, ySill, ay + 2 - J, cDoorFrameTop, cDoorFrame, 0.72);
      tops.quad(
        [ax + 0.575, yTread, ay + J + 0.04], [ax + 0.625, yTread, ay + J + 0.04],
        [ax + 0.625, yTread, ay + 2 - J - 0.04], [ax + 0.575, yTread, ay + 2 - J - 0.04],
        cTread, cTread, cTread, cTread, up,
      );
      tops.quad(
        [ax + 0.375, yTread, ay + J + 0.04], [ax + 0.425, yTread, ay + J + 0.04],
        [ax + 0.425, yTread, ay + 2 - J - 0.04], [ax + 0.375, yTread, ay + 2 - J - 0.04],
        cTread, cTread, cTread, cTread, up,
      );
      tops.quad(
        [ax + 0.45, yTread, ay + 0.94], [ax + 0.55, yTread, ay + 0.94],
        [ax + 0.55, yTread, ay + 1.06], [ax + 0.45, yTread, ay + 1.06],
        cStrikeTop, cStrikeTop, cStrikeTop, cStrikeTop, up,
      );
    }
  }

  // ---- Multi-tile rooftop hero assemblies (emitted into `tops`: +0 DC, +0 shaders).
  // Uses the shared SUN_DIR from common.js (same "One sun" vector used by env_bake.js).
  const clampHero = (col) => clampLinear(col, 0.58);
  const cHeroShadow = clampHero(cRoof.clone().multiplyScalar(0.36));
  const cHeroGlass = clampHero(new THREE.Color(0x181c22));
  const cHeroGlassHi = clampHero(new THREE.Color(0x232931));
  const cHeroMullion = clampHero(new THREE.Color(0xa6aeb8));
  const cHeroMullionSide = clampHero(cFrameTop.clone());
  const cHeroPentTop = clampHero(new THREE.Color(0x5b626c));
  const cHeroPentCoping = clampHero(new THREE.Color(0x646b75));
  const cHeroPentSide = clampHero(new THREE.Color(0x4f555e));
  const cHeroHatchFrame = clampHero(new THREE.Color(0x747b85));
  const cHeroChillerTop = clampHero(new THREE.Color(0x5e656f));
  const cHeroCollarTop = clampHero(new THREE.Color(0x767e88));
  const cHeroCollarSide = clampHero(new THREE.Color(0x585f69));
  const cHeroHubTop = clampHero(new THREE.Color(0x707782));
  const emitRectFrame = (ox0, oz0, ox1, oz1, ix0, iz0, ix1, iz1, yb, yt, colTop, colOuter, colInner, ao = 0.72) => {
    const oLo = colOuter.clone().multiplyScalar(ao);
    const iLo = colInner.clone().multiplyScalar(ao * 0.85);
    tops.quad([ox0, yt, oz0], [ox1, yt, oz0], [ox1, yt, iz0], [ox0, yt, iz0], colTop, colTop, colTop, colTop, up);
    tops.quad([ox0, yt, iz1], [ox1, yt, iz1], [ox1, yt, oz1], [ox0, yt, oz1], colTop, colTop, colTop, colTop, up);
    tops.quad([ox0, yt, iz0], [ix0, yt, iz0], [ix0, yt, iz1], [ox0, yt, iz1], colTop, colTop, colTop, colTop, up);
    tops.quad([ix1, yt, iz0], [ox1, yt, iz0], [ox1, yt, iz1], [ix1, yt, iz1], colTop, colTop, colTop, colTop, up);
    tops.quad([ox0, yb, oz1], [ox1, yb, oz1], [ox1, yt, oz1], [ox0, yt, oz1], oLo, oLo, colOuter, colOuter, [0, 0, 1]);
    tops.quad([ox1, yb, oz0], [ox0, yb, oz0], [ox0, yt, oz0], [ox1, yt, oz0], oLo, oLo, colOuter, colOuter, [0, 0, -1]);
    tops.quad([ox1, yb, oz0], [ox1, yb, oz1], [ox1, yt, oz1], [ox1, yt, oz0], oLo, oLo, colOuter, colOuter, [1, 0, 0]);
    tops.quad([ox0, yb, oz0], [ox0, yb, oz1], [ox0, yt, oz1], [ox0, yt, oz0], oLo, oLo, colOuter, colOuter, [-1, 0, 0]);
    tops.quad([ix0, yb, iz0], [ix1, yb, iz0], [ix1, yt, iz0], [ix0, yt, iz0], iLo, iLo, colInner, colInner, [0, 0, 1]);
    tops.quad([ix0, yb, iz1], [ix1, yb, iz1], [ix1, yt, iz1], [ix0, yt, iz1], iLo, iLo, colInner, colInner, [0, 0, -1]);
    tops.quad([ix0, yb, iz0], [ix0, yb, iz1], [ix0, yt, iz1], [ix0, yt, iz0], iLo, iLo, colInner, colInner, [1, 0, 0]);
    tops.quad([ix1, yb, iz0], [ix1, yb, iz1], [ix1, yt, iz1], [ix1, yt, iz0], iLo, iLo, colInner, colInner, [-1, 0, 0]);
  };
  const sunCastX = -SUN_DIR.x / SUN_DIR.y;
  const sunCastZ = -SUN_DIR.z / SUN_DIR.y;
  const heroAssemblies = [];

  for (let ri = 0; ri < heroPlan.rects.length; ri++) {
    const rect = heroPlan.rects[ri];
    const { x0, y0, x1, y1, kind } = rect;
    const H = wallH[y0 * w + x0];
    const yTop = H;
    const yRoof = yTop - ROOF_DROP;
    const rw = x1 - x0;
    const rh = y1 - y0;
    const alongX = rw >= rh;

    // Parapet-free roof deck bounds (strictly inside PARAPET on every outer edge).
    const deckX0 = x0 + PARAPET + 0.02;
    const deckX1 = x1 - PARAPET - 0.02;
    const deckZ0 = y0 + PARAPET + 0.02;
    const deckZ1 = y1 - PARAPET - 0.02;

    // Raised assembly footprint: respects HERO_NORTH_INSET on north edge and stays
    // cleanly clear of parapets on east, south and west edges.
    const ax0 = x0 + PARAPET + 0.14;
    const ax1 = x1 - PARAPET - 0.14;
    const az0 = y0 + HERO_NORTH_INSET + 0.02;
    const az1 = y1 - PARAPET - 0.14;

    const startVertex = tops.p.length / 3;
    const glassRanges = [];
    const mullionRanges = [];
    let chillers = 0;
    let fanWells = 0;
    let fanWellVerts = 0;
    let penthouseTopY = null;
    let penthouseCopingY = null;

    // 1. Flat dark shadow apron on the roof deck (yRoof + 0.004), shifted away from
    //    SUN_DIR and clipped strictly inside the parapet-free deck of this rect.
    const apronRise = kind === 0 ? 0.56 : 0.50;
    const offX = sunCastX * apronRise;
    const offZ = sunCastZ * apronRise;
    const sx0 = Math.max(deckX0, Math.min(deckX1, ax0 + offX * 0.22));
    const sx1 = Math.max(deckX0, Math.min(deckX1, ax1 + offX));
    const sz0 = Math.max(deckZ0, Math.min(deckZ1, az0 + offZ * 0.22));
    const sz1 = Math.max(deckZ0, Math.min(deckZ1, az1 + offZ));
    const apronStartVertex = tops.p.length / 3;
    if (sx1 > sx0 + 1e-3 && sz1 > sz0 + 1e-3) {
      const yApron = yRoof + 0.004;
      tops.quad(
        [sx0, yApron, sz0], [sx1, yApron, sz0], [sx1, yApron, sz1], [sx0, yApron, sz1],
        cHeroShadow, cHeroShadow, cHeroShadow, cHeroShadow, up,
      );
    }
    const apronEndVertex = tops.p.length / 3;

    // Orientation helpers mapping (long-axis l, short-axis s) -> world (x, z).
    const L0 = alongX ? ax0 : az0;
    const L1 = alongX ? ax1 : az1;
    const S0 = alongX ? az0 : ax0;
    const S1 = alongX ? az1 : ax1;
    const longSpan = L1 - L0;
    const shortSpan = S1 - S0;
    const Sm = (S0 + S1) * 0.5;
    const ptLS = (l, y, s) => (alongX ? [l, y, s] : [s, y, l]);
    const dirLS = (dl, dy, ds) => (alongX ? [dl, dy, ds] : [ds, dy, dl]);
    const boxLS = (l0, l1, s0, s1, yb, yt, colTop, colSide, ao = 0.65) => {
      if (alongX) tops.box(l0, yb, s0, l1, yt, s1, colTop, colSide, ao);
      else tops.box(s0, yb, l0, s1, yt, l1, colTop, colSide, ao);
    };

    if (kind === 0) {
      // Archetype 0: Sawtooth skylight monitor (parallel raised glazed bays with
      // bright galvanized mullions over dark glass, long axis along the rect's long side).
      const yCurb = yRoof + 0.12;
      const yPeak = yRoof + 0.56;
      const yRidgeTop = yPeak + 0.04; // yRoof + 0.60 <= yRoof + HERO_MAX_RISE
      tops.box(ax0, yRoof, az0, ax1, yCurb, az1, cRoofAo, cHvacWell, 0.65);

      const bL0 = L0 + 0.06;
      const bL1 = L1 - 0.06;
      const bS0 = S0 + 0.06;
      const bS1 = S1 - 0.06;
      const innerL = bL1 - bL0;
      const innerS = bS1 - bS0;
      const nBays = Math.max(2, Math.min(3, Math.floor(innerS / 0.95)));
      const gapS = 0.04;
      const bayW = (innerS - gapS * (nBays - 1)) / nBays;
      const nMullions = Math.max(3, Math.min(5, Math.round(innerL / 1.35) + 1));

      for (let b = 0; b < nBays; b++) {
        const s0 = bS0 + b * (bayW + gapS);
        const s1 = s0 + bayW;
        const sPeak = s0 + bayW * 0.34;

        // Opaque galvanized back slope (faces NW sun).
        tops.quad(
          ptLS(bL0, yCurb, s0), ptLS(bL1, yCurb, s0),
          ptLS(bL1, yPeak, sPeak), ptLS(bL0, yPeak, sPeak),
          cCap, cCap, cFrameTop, cFrameTop, dirLS(0, 1, -1),
        );

        // Wide dark skylight glass slope (faces SE / camera).
        const gStart = tops.p.length / 3;
        tops.quad(
          ptLS(bL0, yPeak, sPeak), ptLS(bL1, yPeak, sPeak),
          ptLS(bL1, yCurb, s1), ptLS(bL0, yCurb, s1),
          cHeroGlassHi, cHeroGlassHi, cHeroGlass, cHeroGlass, dirLS(0, 1, 1),
        );
        glassRanges.push([gStart, tops.p.length / 3]);

        // Triangular gable end-walls closing both ends of the sawtooth bay.
        tops.tri(ptLS(bL0, yCurb, s0), ptLS(bL0, yCurb, s1), ptLS(bL0, yPeak, sPeak), cFrame, cFrame, cFrame, dirLS(-1, 0, 0));
        tops.tri(ptLS(bL1, yCurb, s0), ptLS(bL1, yCurb, s1), ptLS(bL1, yPeak, sPeak), cFrame, cFrame, cFrame, dirLS(1, 0, 0));

        // Bright ridge flashing cap along the crest.
        const mRidgeStart = tops.p.length / 3;
        boxLS(bL0, bL1, sPeak - 0.032, sPeak + 0.032, yPeak - 0.005, yRidgeTop, cHeroMullion, cHeroMullionSide, 0.85);
        mullionRanges.push([mRidgeStart, tops.p.length / 3]);

        // Bright raised transverse mullion ribs across the dark glazed slope.
        const dsSlope = s1 - sPeak;
        const dySlope = yPeak - yCurb;
        const slopeLen = Math.hypot(dsSlope, dySlope) || 1;
        const nY = dsSlope / slopeLen;
        const nS = dySlope / slopeLen;
        const hM = 0.032;
        const hwM = 0.038;
        const mSpan0 = bL0 + hwM;
        const mSpan1 = bL1 - hwM;
        const mStart = tops.p.length / 3;
        for (let m = 0; m < nMullions; m++) {
          const t = nMullions > 1 ? m / (nMullions - 1) : 0.5;
          const ml = mSpan0 + t * (mSpan1 - mSpan0);
          const ml0 = ml - hwM;
          const ml1 = ml + hwM;
          const pTop0 = ptLS(ml0, yPeak + nY * hM, sPeak + nS * hM);
          const pTop1 = ptLS(ml1, yPeak + nY * hM, sPeak + nS * hM);
          const pBot1 = ptLS(ml1, yCurb + nY * hM, s1 + nS * hM);
          const pBot0 = ptLS(ml0, yCurb + nY * hM, s1 + nS * hM);
          const qTop0 = ptLS(ml0, yPeak, sPeak);
          const qTop1 = ptLS(ml1, yPeak, sPeak);
          const qBot1 = ptLS(ml1, yCurb, s1);
          const qBot0 = ptLS(ml0, yCurb, s1);
          tops.quad(pTop0, pTop1, pBot1, pBot0, cHeroMullion, cHeroMullion, cHeroMullion, cHeroMullion, dirLS(0, nY, nS));
          tops.quad(qTop0, pTop0, pBot0, qBot0, cHeroMullionSide, cHeroMullionSide, cHeroMullionSide, cHeroMullionSide, dirLS(-1, 0, 0));
          tops.quad(pTop1, qTop1, qBot1, pBot1, cHeroMullionSide, cHeroMullionSide, cHeroMullionSide, cHeroMullionSide, dirLS(1, 0, 0));
        }
        mullionRanges.push([mStart, tops.p.length / 3]);
      }
    } else {
      // Archetype 1: Mechanical penthouse (mid-grey roof deck, raised perimeter coping,
      // recessed dark access hatch with lighter frame, south-wall 4-slat louvre band)
      // + twin solid-top chillers with 2 octagonal fan wells each + continuous duct spine.
      const pentLen = Math.min(2.35, longSpan * 0.42);
      const pentHalfW = Math.min(1.35, shortSpan * 0.43);
      const pL0 = L0;
      const pL1 = L0 + pentLen;
      const pS0 = Sm - pentHalfW;
      const pS1 = Sm + pentHalfW;
      const dHalfW = Math.min(0.17, shortSpan * 0.11);

      const yPCurb = yRoof + 0.07;
      const yPDeck = yRoof + 0.50;
      const yPCoping = yRoof + 0.57; // <= yRoof + HERO_MAX_RISE
      penthouseTopY = yPDeck;
      penthouseCopingY = yPCoping;

      // Base curb + main penthouse body (world-space X/Z for south-facing wall & roof detail).
      boxLS(pL0, pL1, pS0, pS1, yRoof, yPCurb, cRoofAo, cHvacWell, 0.65);
      const px0 = (alongX ? pL0 : pS0) + 0.06;
      const px1 = (alongX ? pL1 : pS1) - 0.06;
      const pz0 = (alongX ? pS0 : pL0) + 0.06;
      const pz1 = (alongX ? pS1 : pL1) - 0.06;
      const pw = px1 - px0;
      const pd = pz1 - pz0;
      tops.box(px0, yPCurb, pz0, px1, yPDeck, pz1, cHeroPentTop, cHeroPentSide, 0.62);

      // Raised perimeter coping lip framing the recessed mid-grey penthouse roof deck.
      const lipW = Math.min(0.12, Math.min(pw, pd) * 0.12);
      emitRectFrame(
        px0, pz0, px1, pz1,
        px0 + lipW, pz0 + lipW, px1 - lipW, pz1 - lipW,
        yPDeck, yPCoping, cHeroPentCoping, cHeroPentSide, cFrame, 0.72,
      );

      // One recessed dark access hatch with a lighter raised curb frame on the penthouse deck.
      const inW = pw - 2 * lipW;
      const inD = pd - 2 * lipW;
      const hW = Math.min(0.76, inW * 0.52);
      const hD = Math.min(0.68, inD * 0.48);
      const hcx = (px0 + px1) * 0.5 - Math.min(0.14, Math.max(0, (inW - hW) * 0.18));
      const hcz = (pz0 + pz1) * 0.5 - Math.min(0.12, Math.max(0, (inD - hD) * 0.16));
      const hx0 = hcx - hW * 0.5;
      const hx1 = hcx + hW * 0.5;
      const hz0 = hcz - hD * 0.5;
      const hz1 = hcz + hD * 0.5;
      const hfW = Math.min(0.085, Math.min(hW, hD) * 0.17);
      const yHatchTop = yPDeck + 0.048;
      emitRectFrame(
        hx0, hz0, hx1, hz1,
        hx0 + hfW, hz0 + hfW, hx1 - hfW, hz1 - hfW,
        yPDeck, yHatchTop, cHeroHatchFrame, cHeroPentSide, cHvacWell, 0.70,
      );
      const yHatchWell = yPDeck + 0.005;
      tops.quad(
        [hx0 + hfW, yHatchWell, hz0 + hfW], [hx1 - hfW, yHatchWell, hz0 + hfW],
        [hx1 - hfW, yHatchWell, hz1 - hfW], [hx0 + hfW, yHatchWell, hz1 - hfW],
        cHvacPit, cHvacPit, cHvacPit, cHvacPit, up,
      );

      // South-facing wall (+Z, seen by the camera) louvre band: dark plenum backing,
      // projecting steel drip hood, and 4 dark horizontal louver slats.
      let vX0 = px0 + pw * 0.16;
      let vX1 = px1 - pw * 0.16;
      if (!alongX) {
        // Duct spine exits centered at x = Sm on the south wall; place louvre cleanly on the west flank.
        vX0 = px0 + 0.10;
        vX1 = Math.max(vX0 + 0.24, Sm - dHalfW - 0.08);
      }
      const yV0 = yPCurb + 0.07;
      const yV1 = yPDeck - 0.07;
      const zBack = pz1 + 0.004;
      const zSlat = pz1 + 0.028;
      const zHood = pz1 + 0.044;
      const yHoodTop = yV1 + 0.032;
      tops.quad(
        [vX0, yV0, zBack], [vX1, yV0, zBack],
        [vX1, yV1, zBack], [vX0, yV1, zBack],
        cHvacPit, cHvacPit, cHvacPit, cHvacPit, [0, 0, 1],
      );
      // Drip hood (top, front, west/east ends; buried back face omitted).
      const hxL = vX0 - 0.025;
      const hxR = vX1 + 0.025;
      tops.quad([hxL, yHoodTop, pz1], [hxR, yHoodTop, pz1], [hxR, yHoodTop, zHood], [hxL, yHoodTop, zHood],
        cHeroPentCoping, cHeroPentCoping, cHeroPentCoping, cHeroPentCoping, up);
      tops.quad([hxL, yV1, zHood], [hxR, yV1, zHood], [hxR, yHoodTop, zHood], [hxL, yHoodTop, zHood],
        cHeroPentSide, cHeroPentSide, cHeroPentSide, cHeroPentSide, [0, 0, 1]);
      tops.quad([hxL, yV1, pz1], [hxL, yV1, zHood], [hxL, yHoodTop, zHood], [hxL, yHoodTop, pz1],
        cHeroPentSide, cHeroPentSide, cHeroPentSide, cHeroPentSide, [-1, 0, 0]);
      tops.quad([hxR, yV1, pz1], [hxR, yV1, zHood], [hxR, yHoodTop, zHood], [hxR, yHoodTop, pz1],
        cHeroPentSide, cHeroPentSide, cHeroPentSide, cHeroPentSide, [1, 0, 0]);
      const nSlats = 4;
      const slotH = (yV1 - yV0) / nSlats;
      const slX0 = vX0 + 0.015;
      const slX1 = vX1 - 0.015;
      for (let k = 0; k < nSlats; k++) {
        const sy0 = yV0 + k * slotH + slotH * 0.24;
        const sy1 = sy0 + slotH * 0.44;
        tops.quad([slX0, sy0, zSlat], [slX1, sy0, zSlat], [slX1, sy1, zSlat], [slX0, sy1, zSlat],
          cHvacWell, cHvacWell, cHeroPentSide, cHeroPentSide, [0, 0, 1]);
        tops.quad([slX0, sy1, zBack], [slX1, sy1, zBack], [slX1, sy1, zSlat], [slX0, sy1, zSlat],
          cFrame, cFrame, cFrame, cFrame, up);
      }

      // Twin solid-top chiller units on the far end of the rect, each with 2 octagonal fan wells.
      const chLen = Math.min(1.65, longSpan * 0.34);
      const chGap = Math.min(0.24, shortSpan * 0.12);
      const chW = Math.min(1.05, (shortSpan - chGap - 0.12) * 0.5);
      const cL0 = L1 - chLen;
      const cL1 = L1 - 0.05;
      const chBodyLen = cL1 - cL0;
      const cPadS0 = Sm - chGap * 0.5 - chW - 0.05;
      const cPadS1 = Sm + chGap * 0.5 + chW + 0.05;
      const yCCurb = yRoof + 0.05;
      const yCBody = yRoof + 0.36;
      const yCollar = yCBody + 0.040;
      const yPit = yCBody + 0.004;
      const yHub = yCBody + 0.046;
      boxLS(cL0 - 0.05, L1, cPadS0, cPadS1, yRoof, yCCurb, cRoofAo, cHvacWell, 0.65);

      const chAlongL = chBodyLen >= chW;
      const chLong = chAlongL ? chBodyLen : chW;
      const chShort = chAlongL ? chW : chBodyLen;
      const rOuter = Math.min(chShort * 0.39, chLong * 0.215);
      const rInner = rOuter * 0.74;
      const rHub = rInner * 0.30;
      const segs = 8;
      const aOff = Math.PI / segs;

      for (let side = -1; side <= 1; side += 2) {
        chillers++;
        const cs0 = side < 0 ? Sm - chGap * 0.5 - chW : Sm + chGap * 0.5;
        const cs1 = cs0 + chW;
        boxLS(cL0, cL1, cs0, cs1, yCCurb, yCBody, cHeroChillerTop, cFrame, 0.62);
        // Twin dark circular (octagonal) fan wells: lighter raised collar, dark recessed pit, center hub.
        for (let fi = 0; fi < 2; fi++) {
          const frac = fi === 0 ? 0.27 : 0.73;
          const fl = chAlongL ? cL0 + chBodyLen * frac : (cL0 + cL1) * 0.5;
          const fs = chAlongL ? (cs0 + cs1) * 0.5 : cs0 + chW * frac;
          const [fcx, , fcz] = ptLS(fl, 0, fs);
          const fwStart = tops.p.length / 3;
          for (let k = 0; k < segs; k++) {
            const a0 = aOff + (k * Math.PI * 2) / segs;
            const a1 = aOff + ((k + 1) * Math.PI * 2) / segs;
            const am = (a0 + a1) * 0.5;
            const c0 = Math.cos(a0), s0 = Math.sin(a0);
            const c1 = Math.cos(a1), s1 = Math.sin(a1);
            const cm = Math.cos(am), sm = Math.sin(am);
            const ox0 = fcx + c0 * rOuter, oz0 = fcz + s0 * rOuter;
            const ox1 = fcx + c1 * rOuter, oz1 = fcz + s1 * rOuter;
            const ix0 = fcx + c0 * rInner, iz0 = fcz + s0 * rInner;
            const ix1 = fcx + c1 * rInner, iz1 = fcz + s1 * rInner;
            const ux0 = fcx + c0 * rHub, uz0 = fcz + s0 * rHub;
            const ux1 = fcx + c1 * rHub, uz1 = fcz + s1 * rHub;
            // Raised lighter octagonal collar ring.
            tops.quad(
              [ox0, yCBody, oz0], [ox1, yCBody, oz1], [ix1, yCollar, iz1], [ix0, yCollar, iz0],
              cHeroCollarSide, cHeroCollarSide, cHeroCollarTop, cHeroCollarTop, [cm * 0.45, 0.89, sm * 0.45],
            );
            // Recessed dark fan pit well connecting collar crest cleanly down to hub base.
            tops.quad(
              [ix0, yCollar, iz0], [ix1, yCollar, iz1], [ux1, yPit, uz1], [ux0, yPit, uz0],
              cHvacWell, cHvacWell, cHvacPit, cHvacPit, [-cm * 0.25, 0.97, -sm * 0.25],
            );
            // Octagonal center motor hub.
            tops.tri(
              [fcx, yHub, fcz], [ux0, yPit, uz0], [ux1, yPit, uz1],
              cHeroHubTop, cFrame, cFrame, [cm * 0.55, 0.83, sm * 0.55],
            );
          }
          fanWells++;
          fanWellVerts += (tops.p.length / 3) - fwStart;
        }
      }

      // Continuous galvanized duct spine joining the penthouse directly to both twin chillers.
      // Buried L-end caps are omitted since both ends seat inside the penthouse & manifold.
      const dL0 = pL1 - 0.08;
      const dL1 = cL0 + 0.04;
      const yDBot = yRoof + 0.16;
      const yDTop = yRoof + 0.33;
      const cDuctLo = cDuctSide.clone().multiplyScalar(0.72);
      tops.quad(
        ptLS(dL0, yDTop, Sm - dHalfW), ptLS(dL1, yDTop, Sm - dHalfW),
        ptLS(dL1, yDTop, Sm + dHalfW), ptLS(dL0, yDTop, Sm + dHalfW),
        cDuctTop, cDuctTop, cDuctTop, cDuctTop, up,
      );
      tops.quad(
        ptLS(dL0, yDBot, Sm + dHalfW), ptLS(dL1, yDBot, Sm + dHalfW),
        ptLS(dL1, yDTop, Sm + dHalfW), ptLS(dL0, yDTop, Sm + dHalfW),
        cDuctLo, cDuctLo, cDuctSide, cDuctSide, dirLS(0, 0, 1),
      );
      tops.quad(
        ptLS(dL0, yDBot, Sm - dHalfW), ptLS(dL1, yDBot, Sm - dHalfW),
        ptLS(dL1, yDTop, Sm - dHalfW), ptLS(dL0, yDTop, Sm - dHalfW),
        cDuctLo, cDuctLo, cDuctSide, cDuctSide, dirLS(0, 0, -1),
      );

      // Manifold cross-header tying the duct spine into both twin chiller housings.
      const hL0 = Math.max(dL0 + 0.06, dL1 - 0.22);
      const hS0 = Sm - chGap * 0.5 - chW * 0.55;
      const hS1 = Sm + chGap * 0.5 + chW * 0.55;
      boxLS(hL0, dL1 + 0.02, hS0, hS1, yDBot - 0.01, yDTop - 0.03, cDuctTop, cDuctSide, 0.70);

      // Concrete sleeper pedestals & central flange collar along the duct run.
      const run0 = pL1 + 0.04;
      const run1 = hL0 - 0.04;
      const runLen = run1 - run0;
      if (runLen > 0.45) {
        for (const frac of [0.3, 0.7]) {
          const sl = run0 + runLen * frac;
          boxLS(sl - 0.05, sl + 0.05, Sm - dHalfW - 0.04, Sm + dHalfW + 0.04, yRoof, yDBot, cSleeperTop, cSleeperSide, 0.65);
        }
      } else if (runLen > 0.12) {
        const sl = (run0 + run1) * 0.5;
        boxLS(sl - 0.05, sl + 0.05, Sm - dHalfW - 0.04, Sm + dHalfW + 0.04, yRoof, yDBot, cSleeperTop, cSleeperSide, 0.65);
      }
      const fl = (dL0 + dL1) * 0.5;
      boxLS(fl - 0.04, fl + 0.04, Sm - dHalfW - 0.025, Sm + dHalfW + 0.025, yDBot - 0.015, yDTop + 0.022, cFlangeTop, cFlangeSide, 0.70);
    }

    const endVertex = tops.p.length / 3;
    heroAssemblies.push({
      x0, y0, x1, y1, kind, yRoof, yTop,
      startVertex, endVertex,
      apronStartVertex, apronEndVertex,
      glassRanges, mullionRanges,
      chillers, fanWells, fanWellVerts,
      penthouseTopY, penthouseCopingY,
    });
  }

  return {
    sides: sides.build(),
    tops: tops.build(),
    heroStats: { rects: heroPlan.rects, assemblies: heroAssemblies },
  };
}

// ---- Textures ------------------------------------------------------------------

function finishTexture(canvas, renderer, repeat = true) {
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  if (repeat) {
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
  }
  tex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  return tex;
}

/**
 * Board-formed concrete (the imprint of horizontal timber shuttering): greyscale,
 * tileable, 3.2 m x 1.6 m. Colour comes from vertex colours.
 */
export function createBoardConcreteTexture(renderer, rng) {
  const W = 512;
  const Hh = 256;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = Hh;
  const g = c.getContext('2d');
  g.fillStyle = '#d2d2d2';
  g.fillRect(0, 0, W, Hh);
  const boards = 8;
  const bh = Hh / boards;
  for (let b = 0; b < boards; b++) {
    const y = b * bh;
    const tone = 190 + Math.floor(rng() * 54);
    g.fillStyle = `rgb(${tone},${tone},${tone})`;
    g.fillRect(0, y, W, bh);
    // Wood-grain streaks pressed into the concrete (wrapped in x so it tiles).
    for (let k = 0; k < 28; k++) {
      const sx = rng() * W;
      const sy = y + 2 + rng() * (bh - 4);
      const len = 40 + rng() * 180;
      g.fillStyle = rng() > 0.5 ? 'rgba(0,0,0,0.095)' : 'rgba(255,255,255,0.08)';
      g.fillRect(sx, sy, len, 1);
      g.fillRect(sx - W, sy, len, 1);
    }
    // Butt joint between two boards of the same course.
    const jx = rng() * W;
    g.fillStyle = 'rgba(0,0,0,0.34)';
    g.fillRect(jx, y + 1, 1.5, bh - 2);
    // Course seam: crisp 2.5px dark groove with 1.5px light grout lip below it.
    g.fillStyle = 'rgba(0,0,0,0.48)';
    g.fillRect(0, y, W, 2.5);
    g.fillStyle = 'rgba(255,255,255,0.18)';
    g.fillRect(0, y + 2.5, W, 1.5);
  }
  // 2 subtle vertical pour-panel expansion seams (at W*0.25 and W*0.75).
  for (const px of [W * 0.25, W * 0.75]) {
    g.fillStyle = 'rgba(0,0,0,0.34)';
    g.fillRect(px - 1, 0, 2, Hh);
    g.fillStyle = 'rgba(255,255,255,0.12)';
    g.fillRect(px + 1, 0, 1.2, Hh);
  }
  // Faint vertical rain-wash streaks descending near the top edge (soft top fade for clean tiling).
  for (let k = 0; k < 18; k++) {
    const rx = rng() * W;
    const rw = 2.5 + rng() * 5.5;
    const rh = 38 + rng() * 68;
    const alpha = 0.055 + rng() * 0.055;
    const rg = g.createLinearGradient(0, 0, 0, rh);
    rg.addColorStop(0, 'rgba(0,0,0,0)');
    rg.addColorStop(0.14, `rgba(0,0,0,${alpha.toFixed(3)})`);
    rg.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = rg;
    g.fillRect(rx, 0, rw, rh);
    if (rx + rw > W) g.fillRect(rx - W, 0, rw, rh);
  }
  // Deeper 4.0px tie-cone pits on a 0.8 m grid.
  for (let row = 0; row < 2; row++) {
    for (let col = 0; col < 4; col++) {
      const x = (col + 0.5) * (W / 4);
      const y = (row + 0.5) * (Hh / 2);
      g.fillStyle = 'rgba(0,0,0,0.58)';
      g.beginPath();
      g.arc(x, y, 4.0, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = 'rgba(0,0,0,0.42)';
      g.beginPath();
      g.arc(x, y - 0.4, 2.1, 0, Math.PI * 2);
      g.fill();
      g.strokeStyle = 'rgba(255,255,255,0.24)';
      g.lineWidth = 1.2;
      g.beginPath();
      g.arc(x, y + 0.7, 4.8, 0.1 * Math.PI, 0.9 * Math.PI);
      g.stroke();
    }
  }
  g.save();
  g.globalCompositeOperation = 'overlay';
  g.globalAlpha = 0.55;
  g.drawImage(valueNoiseCanvas(256, 6, rng, 4, 70, 186), 0, 0, W, Hh);
  g.globalAlpha = 0.3;
  g.fillStyle = g.createPattern(speckleCanvas(128, rng, 80), 'repeat');
  g.fillRect(0, 0, W, Hh);
  g.restore();
  return finishTexture(c, renderer);
}

/** Trowelled concrete for wall tops, roofs, frames and barriers: greyscale, tileable. */
export function createPlainConcreteTexture(renderer, rng) {
  const S = 256;
  const c = document.createElement('canvas');
  c.width = S;
  c.height = S;
  const g = c.getContext('2d');
  g.fillStyle = '#e4e4e4';
  g.fillRect(0, 0, S, S);
  // Subtle cast-slab quadrant tone shift (tiles seamlessly with period S).
  const half = S * 0.5;
  g.fillStyle = 'rgba(0,0,0,0.025)';
  g.fillRect(0, 0, half, half);
  g.fillRect(half, half, half, half);
  // Very faint periodic trowel-sweep variation (wrapped across edges for clean tiling).
  g.save();
  g.lineCap = 'round';
  for (let k = 0; k < 22; k++) {
    const cx = rng() * S;
    const cy = rng() * S;
    const rad = 18 + rng() * 34;
    const a0 = rng() * Math.PI * 2;
    const span = 0.65 + rng() * 1.1;
    g.lineWidth = 5 + rng() * 8;
    g.strokeStyle = rng() > 0.5 ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.04)';
    for (let oy = -S; oy <= S; oy += S) {
      for (let ox = -S; ox <= S; ox += S) {
        if (cx + ox + rad < 0 || cx + ox - rad > S || cy + oy + rad < 0 || cy + oy - rad > S) continue;
        g.beginPath();
        g.arc(cx + ox, cy + oy, rad, a0, a0 + span);
        g.stroke();
      }
    }
  }
  g.restore();
  g.save();
  g.globalCompositeOperation = 'overlay';
  g.globalAlpha = 0.5;
  g.drawImage(valueNoiseCanvas(S, 5, rng, 4, 70, 186), 0, 0);
  g.globalAlpha = 0.28;
  g.drawImage(speckleCanvas(S, rng, 80), 0, 0);
  g.restore();
  // Subtle tileable architectural cross-seams (1px dark + 1px light edge).
  g.fillStyle = 'rgba(0,0,0,0.22)';
  g.fillRect(0, half, S, 1);
  g.fillRect(half, 0, 1, S);
  g.fillStyle = 'rgba(255,255,255,0.14)';
  g.fillRect(0, half + 1, S, 1);
  g.fillRect(half + 1, 0, 1, S);
  return finishTexture(c, renderer);
}

/** Plywood sheet / timber for thin cover and crates: greyscale grain, tileable. */
export function createPlywoodTexture(renderer, rng) {
  const S = 256;
  const c = document.createElement('canvas');
  c.width = S;
  c.height = S;
  const g = c.getContext('2d');
  g.fillStyle = '#dcdcdc';
  g.fillRect(0, 0, S, S);
  for (let k = 0; k < 150; k++) {
    const y = rng() * S;
    const x = rng() * S;
    const len = 60 + rng() * 200;
    g.fillStyle = rng() > 0.45 ? 'rgba(0,0,0,0.07)' : 'rgba(255,255,255,0.08)';
    g.fillRect(x, y, len, 1 + rng() * 1.5);
    g.fillRect(x - S, y, len, 1 + rng() * 1.5);
  }
  for (let k = 0; k < 5; k++) {
    const x = rng() * S;
    const y = rng() * S;
    g.strokeStyle = 'rgba(0,0,0,0.16)';
    g.lineWidth = 1.2;
    g.beginPath();
    g.ellipse(x, y, 10 + rng() * 9, 3 + rng() * 3, 0, 0, Math.PI * 2);
    g.stroke();
  }
  g.save();
  g.globalCompositeOperation = 'overlay';
  g.globalAlpha = 0.4;
  g.drawImage(valueNoiseCanvas(S, 4, rng, 3, 70, 186), 0, 0);
  g.restore();
  return finishTexture(c, renderer);
}

/**
 * Door leaf texture (256x256):
 *   - Top 12 px (y in [0, 12], UV v in [0.955, 0.995] with flipY=true): uniform #dce2ea
 *     brushed-steel swatch sampled by the 3D top breach cap, crash-bar and side stiles.
 *   - Lower 244 px (y in [12, 256], UV v in [0, 0.92]): weathered timber planks, riveted
 *     steel perimeter frame, steel kick plate and cool off-white breach-lock stencil ticks.
 *     Zero amber (amber is reserved for objectives and penetrable thin cover).
 */
export function createDoorLeafTexture(renderer) {
  const S = 256;
  const SWATCH_H = 12;
  const c = document.createElement('canvas');
  c.width = S;
  c.height = S;
  const g = c.getContext('2d');

  // Uniform brushed-steel swatch across top 12 px (v in [0.953, 1.0]).
  g.fillStyle = '#dce2ea';
  g.fillRect(0, 0, S, SWATCH_H);

  // Lower 244 px: weathered timber planks with bevel seams and subtle vertical grain.
  g.fillStyle = '#917a62';
  g.fillRect(0, SWATCH_H, S, S - SWATCH_H);
  const planks = 6;
  const pw = S / planks;
  for (let i = 0; i < planks; i++) {
    const x0 = Math.round(i * pw);
    const w = Math.round((i + 1) * pw) - x0;
    const tone = i % 3 === 0 ? 'rgba(255,255,255,0.045)' : i % 3 === 1 ? 'rgba(0,0,0,0.065)' : 'rgba(255,248,238,0.02)';
    g.fillStyle = tone;
    g.fillRect(x0, SWATCH_H, w, S - SWATCH_H);
    // Deterministic vertical grain streaks.
    for (let k = 0; k < 7; k++) {
      const gx = x0 + 4 + ((i * 19 + k * 11) % Math.max(4, w - 8));
      const gy = SWATCH_H + 14 + ((i * 37 + k * 29) % 70);
      const gl = 64 + ((i * 23 + k * 41) % 110);
      g.fillStyle = (k & 1) === 0 ? 'rgba(0,0,0,0.08)' : 'rgba(255,255,255,0.05)';
      g.fillRect(gx, gy, 1.5, Math.min(gl, S - gy - 12));
    }
    if (i > 0) {
      // Bevel seam: dark groove + thin bright chamfer edge.
      g.fillStyle = 'rgba(18,14,10,0.46)';
      g.fillRect(x0 - 1, SWATCH_H, 2.5, S - SWATCH_H);
      g.fillStyle = 'rgba(232,216,198,0.16)';
      g.fillRect(x0 + 1.5, SWATCH_H, 1.2, S - SWATCH_H);
    }
  }
  // Subtle vertical weathering darkening toward the base.
  const wear = g.createLinearGradient(0, SWATCH_H, 0, S);
  wear.addColorStop(0, 'rgba(0,0,0,0.06)');
  wear.addColorStop(0.55, 'rgba(0,0,0,0)');
  wear.addColorStop(1, 'rgba(0,0,0,0.22)');
  g.fillStyle = wear;
  g.fillRect(0, SWATCH_H, S, S - SWATCH_H);

  // Perimeter steel frame (#3e444e) starting right below the 12 px swatch so v=0.92
  // (canvas y~20.5) lands squarely inside the top rail with zero bright swatch bleed.
  const frameT = 18;
  const topY = SWATCH_H;
  const panelH = S - topY;
  g.fillStyle = '#3e444e';
  g.fillRect(0, topY, S, frameT + 6); // extra height at top rail to align with v=0.92
  g.fillRect(0, S - frameT, S, frameT);
  g.fillRect(0, topY, frameT, panelH);
  g.fillRect(S - frameT, topY, frameT, panelH);

  // Inner steel bevel highlight (#6a7382) framing the timber opening.
  g.strokeStyle = '#6a7382';
  g.lineWidth = 2.5;
  g.strokeRect(frameT + 1.5, topY + frameT + 7.5, S - 2 * (frameT + 1.5), S - topY - 2 * frameT - 9);

  // Steel kick plate across the lower portion of the leaf.
  const kickY = S - frameT - 44;
  g.fillStyle = '#4a515d';
  g.fillRect(frameT + 2, kickY, S - 2 * (frameT + 2), 44);
  g.fillStyle = '#737d8d';
  g.fillRect(frameT + 2, kickY, S - 2 * (frameT + 2), 2.5);
  g.fillStyle = 'rgba(0,0,0,0.34)';
  g.fillRect(frameT + 2, kickY + 2.5, S - 2 * (frameT + 2), 2);

  // Subtle shadow strip behind the physical 3D crash-bar (centered near y ~ 134..144).
  g.fillStyle = 'rgba(10,12,16,0.32)';
  g.fillRect(42, 131, S - 84, 15);

  // Rivets along the perimeter steel frame and kick plate.
  const rivet = (rx, ry) => {
    g.fillStyle = 'rgba(0,0,0,0.48)';
    g.beginPath();
    g.arc(rx + 0.8, ry + 1.0, 2.3, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = '#7c8696';
    g.beginPath();
    g.arc(rx, ry, 2.0, 0, Math.PI * 2);
    g.fill();
  };
  for (let rx = 28; rx <= S - 28; rx += 32) {
    rivet(rx, topY + 14);
    rivet(rx, S - 9);
  }
  for (let ry = topY + 46; ry <= S - 36; ry += 36) {
    rivet(9, ry);
    rivet(S - 9, ry);
  }
  for (let rx = 32; rx <= S - 32; rx += 48) {
    rivet(rx, kickY + 10);
    rivet(rx, kickY + 34);
  }

  // Subtle cool off-white breach-lock stencil ticks (no amber).
  g.fillStyle = 'rgba(218, 226, 236, 0.56)';
  // Upper-right breach latch indicator bars + corner alignment ticks.
  g.fillRect(S - frameT - 34, topY + frameT + 20, 22, 3);
  g.fillRect(S - frameT - 26, topY + frameT + 27, 14, 2.5);
  g.fillRect(S - frameT - 18, topY + frameT + 33, 6, 2.5);
  // Left hinge-side alignment ticks near mid-height.
  for (let k = 0; k < 3; k++) {
    g.fillRect(frameT + 8, 92 + k * 7, k === 1 ? 14 : 9, 2.2);
  }
  // Right lock-side alignment bracket below crash-bar.
  g.fillRect(S - frameT - 18, 156, 10, 2.5);
  g.fillRect(S - frameT - 10, 156, 2.5, 14);
  g.fillRect(S - frameT - 18, 168, 10, 2.5);

  return finishTexture(c, renderer, false);
}

/**
 * Per-style procedural wall-side, wall-top, and wood-cover textures.
 * Keeps existing concrete/plywood/door textures for 'asphalt' & 'steel' so default
 * golden renders stay sharp; produces genuinely distinct masonry/plaster/panel/marble/moss
 * surface grain for themed maps. Returns `{ side, top, wood, ownsTextures }`.
 */
export function createStyleTextures(renderer, style, rng) {
  if (!style || style === 'asphalt' || style === 'steel') {
    return null; // Caller uses shared concrete/plywood textures
  }

  // ---- SIDE TEXTURE (512x256, tileable) ----
  const SW = 512, SH = 256;
  const sc = document.createElement('canvas');
  sc.width = SW;
  sc.height = SH;
  const sg = sc.getContext('2d');

  // ---- TOP TEXTURE (256x256, tileable) ----
  const TS = 256;
  const tc = document.createElement('canvas');
  tc.width = TS;
  tc.height = TS;
  const tg = tc.getContext('2d');

  // ---- COVER WOOD TEXTURE (256x256, tileable) ----
  const wc = document.createElement('canvas');
  wc.width = TS;
  wc.height = TS;
  const wg = wc.getContext('2d');

  if (style === 'cobble') {
    // Stucco plaster wall side with faint trowelled warmth & stone plinth base
    sg.fillStyle = '#dcd6cc';
    sg.fillRect(0, 0, SW, SH);
    sg.fillStyle = 'rgba(0,0,0,0.06)';
    for (let k = 0; k < 48; k++) {
      const cx = rng() * SW, cy = rng() * SH, r = 18 + rng() * 38;
      const gr = sg.createRadialGradient(cx, cy, r * 0.1, cx, cy, r);
      gr.addColorStop(0, rng() > 0.5 ? 'rgba(255,248,236,0.09)' : 'rgba(60,44,32,0.08)');
      gr.addColorStop(1, 'rgba(0,0,0,0)');
      sg.fillStyle = gr;
      sg.fillRect(cx - r, cy - r, r * 2, r * 2);
    }
    // Lower stone wainscot / ashlar course
    sg.fillStyle = 'rgba(0,0,0,0.12)';
    sg.fillRect(0, SH * 0.72, SW, SH * 0.28);
    sg.strokeStyle = 'rgba(0,0,0,0.28)';
    sg.lineWidth = 2;
    sg.beginPath(); sg.moveTo(0, SH * 0.72); sg.lineTo(SW, SH * 0.72); sg.stroke();
    for (let x = 0; x < SW; x += 64) {
      sg.beginPath(); sg.moveTo(x, SH * 0.72); sg.lineTo(x, SH); sg.stroke();
    }
    sg.save(); sg.globalCompositeOperation = 'overlay'; sg.globalAlpha = 0.42;
    sg.drawImage(valueNoiseCanvas(256, 8, rng, 3, 75, 185), 0, 0, SW, SH);
    sg.restore();

    // Terracotta barrel-tile roof texture
    tg.fillStyle = '#cfbeb0';
    tg.fillRect(0, 0, TS, TS);
    const cols = 8;
    const cw = TS / cols;
    for (let i = 0; i < cols; i++) {
      const x = i * cw;
      const gr = tg.createLinearGradient(x, 0, x + cw, 0);
      gr.addColorStop(0, 'rgba(0,0,0,0.22)');
      gr.addColorStop(0.35, 'rgba(255,246,232,0.18)');
      gr.addColorStop(0.75, 'rgba(0,0,0,0.05)');
      gr.addColorStop(1, 'rgba(0,0,0,0.26)');
      tg.fillStyle = gr;
      tg.fillRect(x, 0, cw, TS);
    }
    for (let y = 0; y < TS; y += 32) {
      tg.fillStyle = 'rgba(0,0,0,0.26)';
      tg.fillRect(0, y, TS, 2);
      tg.fillStyle = 'rgba(255,244,230,0.12)';
      tg.fillRect(0, y + 2, TS, 1.5);
    }
  } else if (style === 'sandstone') {
    // Dressed sun-baked sandstone ashlar courses
    sg.fillStyle = '#ddd4c4';
    sg.fillRect(0, 0, SW, SH);
    const rows = 4, rh = SH / rows;
    for (let r = 0; r < rows; r++) {
      const y = r * rh;
      const off = (r & 1) ? 48 : 0;
      for (let x = -48; x < SW + 48; x += 96) {
        const tone = 198 + Math.floor((rng() - 0.5) * 44);
        sg.fillStyle = `rgb(${tone},${tone - 4},${tone - 10})`;
        sg.fillRect(x + off + 1.5, y + 1.5, 93, rh - 3);
      }
      // Mortar groove
      sg.fillStyle = 'rgba(54,42,28,0.36)';
      sg.fillRect(0, y, SW, 2.5);
      sg.fillStyle = 'rgba(255,248,232,0.18)';
      sg.fillRect(0, y + 2.5, SW, 1.2);
    }
    sg.save(); sg.globalCompositeOperation = 'overlay'; sg.globalAlpha = 0.48;
    sg.drawImage(valueNoiseCanvas(256, 10, rng, 3, 72, 188), 0, 0, SW, SH);
    sg.restore();

    // Warm sun-baked plaster cap
    tg.fillStyle = '#e0d6c6';
    tg.fillRect(0, 0, TS, TS);
    tg.save(); tg.globalCompositeOperation = 'overlay'; tg.globalAlpha = 0.45;
    tg.drawImage(valueNoiseCanvas(TS, 7, rng, 4, 78, 184), 0, 0, TS, TS);
    tg.globalAlpha = 0.24;
    tg.drawImage(speckleCanvas(TS, rng, 64), 0, 0);
    tg.restore();
  } else if (style === 'office') {
    // Clean vertical architectural drywall / glass-mullion paneling
    sg.fillStyle = '#d8dee6';
    sg.fillRect(0, 0, SW, SH);
    for (let x = 0; x < SW; x += 64) {
      sg.fillStyle = (x / 64) & 1 ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.04)';
      sg.fillRect(x, 0, 64, SH);
      sg.fillStyle = 'rgba(0,0,0,0.28)';
      sg.fillRect(x, 0, 2, SH);
      sg.fillStyle = 'rgba(255,255,255,0.22)';
      sg.fillRect(x + 2, 0, 1.2, SH);
    }
    // Crisp dado / chair rail
    sg.fillStyle = 'rgba(0,0,0,0.22)';
    sg.fillRect(0, SH * 0.62, SW, 4);
    sg.fillStyle = 'rgba(255,255,255,0.20)';
    sg.fillRect(0, SH * 0.62 - 2, SW, 2);
    // Acoustic ceiling tile grid on wall caps
    tg.fillStyle = '#dde2e8';
    tg.fillRect(0, 0, TS, TS);
    const cell = TS / 4;
    tg.strokeStyle = 'rgba(0,0,0,0.24)';
    tg.lineWidth = 2;
    for (let i = 0; i <= 4; i++) {
      const p = i * cell;
      tg.beginPath(); tg.moveTo(p, 0); tg.lineTo(p, TS); tg.stroke();
      tg.beginPath(); tg.moveTo(0, p); tg.lineTo(TS, p); tg.stroke();
    }
    tg.save(); tg.globalCompositeOperation = 'overlay'; tg.globalAlpha = 0.22;
    tg.drawImage(speckleCanvas(TS, rng, 50), 0, 0);
    tg.restore();
  } else if (style === 'marble') {
    // Fluted classical slate/marble facade with horizontal brass reveal band
    sg.fillStyle = '#cfd2d8';
    sg.fillRect(0, 0, SW, SH);
    for (let x = 0; x < SW; x += 32) {
      const gr = sg.createLinearGradient(x, 0, x + 32, 0);
      gr.addColorStop(0, 'rgba(0,0,0,0.22)');
      gr.addColorStop(0.5, 'rgba(255,255,255,0.12)');
      gr.addColorStop(1, 'rgba(0,0,0,0.20)');
      sg.fillStyle = gr;
      sg.fillRect(x, 0, 32, SH);
    }
    // Thin brushed-brass cornice/trim bands
    sg.fillStyle = 'rgba(220, 194, 138, 0.55)';
    sg.fillRect(0, 10, SW, 5);
    sg.fillRect(0, SH - 18, SW, 4);
    sg.save(); sg.globalCompositeOperation = 'overlay'; sg.globalAlpha = 0.30;
    sg.drawImage(valueNoiseCanvas(256, 6, rng, 3, 82, 178), 0, 0, SW, SH);
    sg.restore();

    // Smooth veined marble roof slabs with fine brass inlay border
    tg.fillStyle = '#d4d6dc';
    tg.fillRect(0, 0, TS, TS);
    tg.strokeStyle = 'rgba(255,255,255,0.16)';
    for (let k = 0; k < 14; k++) {
      let cx = rng() * TS, cy = rng() * TS, ang = 0.7 + (rng() - 0.5) * 0.6;
      tg.lineWidth = 1 + rng() * 2;
      tg.beginPath(); tg.moveTo(cx, cy);
      for (let s = 0; s < 5; s++) {
        ang += (rng() - 0.5) * 0.7;
        cx += Math.cos(ang) * 26; cy += Math.sin(ang) * 26;
        tg.lineTo(cx, cy);
      }
      tg.stroke();
    }
    tg.strokeStyle = 'rgba(218, 192, 136, 0.45)';
    tg.lineWidth = 2;
    tg.strokeRect(2, 2, TS - 4, TS - 4);
  } else {
    // 'moss' — carved ancient ashlar blocks with dark mossy mortar & lichen patches
    sg.fillStyle = '#c4ccc0';
    sg.fillRect(0, 0, SW, SH);
    const rows = 4, rh = SH / rows;
    for (let r = 0; r < rows; r++) {
      const y = r * rh;
      const off = (r & 1) ? 40 : 0;
      for (let x = -40; x < SW + 40; x += 80) {
        const tone = 180 + Math.floor((rng() - 0.5) * 56);
        sg.fillStyle = `rgb(${tone},${tone + 6},${tone - 4})`;
        sg.fillRect(x + off + 2, y + 2, 76, rh - 4);
      }
      sg.fillStyle = 'rgba(32, 48, 30, 0.46)';
      sg.fillRect(0, y, SW, 3);
    }
    // Soft mossy creep along base of wall
    const mg = sg.createLinearGradient(0, SH * 0.55, 0, SH);
    mg.addColorStop(0, 'rgba(42,74,40,0)');
    mg.addColorStop(1, 'rgba(38,68,36,0.38)');
    sg.fillStyle = mg;
    sg.fillRect(0, SH * 0.55, SW, SH * 0.45);
    sg.save(); sg.globalCompositeOperation = 'overlay'; sg.globalAlpha = 0.52;
    sg.drawImage(valueNoiseCanvas(256, 8, rng, 4, 65, 190), 0, 0, SW, SH);
    sg.restore();

    // Weathered overgrown stone ledge cap
    tg.fillStyle = '#cad2c4';
    tg.fillRect(0, 0, TS, TS);
    tg.strokeStyle = 'rgba(34,54,32,0.38)';
    tg.lineWidth = 2;
    tg.strokeRect(0, TS * 0.5, TS, TS * 0.5);
    for (let k = 0; k < 22; k++) {
      const cx = rng() * TS, cy = rng() * TS, r = 10 + rng() * 24;
      const lg = tg.createRadialGradient(cx, cy, 1, cx, cy, r);
      lg.addColorStop(0, 'rgba(48, 86, 46, 0.34)');
      lg.addColorStop(1, 'rgba(48, 86, 46, 0)');
      tg.fillStyle = lg;
      tg.fillRect(cx - r, cy - r, r * 2, r * 2);
    }
    tg.save(); tg.globalCompositeOperation = 'overlay'; tg.globalAlpha = 0.45;
    tg.drawImage(valueNoiseCanvas(TS, 8, rng, 3, 70, 185), 0, 0, TS, TS);
    tg.restore();
  }

  // ---- Style-matched cover timber/panel texture ----
  wg.fillStyle = style === 'office' ? '#cfc4b8' : style === 'marble' ? '#c8c4bc' : '#dcd4c8';
  wg.fillRect(0, 0, TS, TS);
  const grainAlpha = style === 'office' ? 0.05 : 0.085;
  for (let k = 0; k < 140; k++) {
    const y = rng() * TS;
    const x = rng() * TS;
    const len = 50 + rng() * 180;
    wg.fillStyle = rng() > 0.45 ? `rgba(0,0,0,${grainAlpha})` : `rgba(255,255,255,${grainAlpha})`;
    wg.fillRect(x, y, len, 1 + rng() * 1.4);
    wg.fillRect(x - TS, y, len, 1 + rng() * 1.4);
  }
  wg.save(); wg.globalCompositeOperation = 'overlay'; wg.globalAlpha = 0.36;
  wg.drawImage(valueNoiseCanvas(TS, 4, rng, 3, 75, 182), 0, 0, TS, TS);
  wg.restore();

  return {
    side: finishTexture(sc, renderer),
    top: finishTexture(tc, renderer),
    wood: finishTexture(wc, renderer),
  };
}

/**
 * Breachable door leaf geometry centered vertically (y in [-h/2, +h/2]) so it drops
 * straight into the existing door InstancedMesh transform and syncDoors().
 * Combines a timber slab (UVs in [0..1, 0..0.92]) with 3D brushed-steel top breach cap,
 * dual-sided crash-bars and side reinforcement stiles (UVs in the top steel swatch).
 */
export function createDoorLeafGeometry(height) {
  const hh = height * 0.5;
  const p = [];
  const n = [];
  const u = [];
  const c = [];

  const pushV = (pt, nx, ny, nz, uv, col) => {
    p.push(pt[0], pt[1], pt[2]);
    n.push(nx, ny, nz);
    u.push(uv[0], uv[1]);
    c.push(col.r, col.g, col.b);
  };

  const tri = (a, b, d, uva, uvb, uvd, ca, cb, cd, want) => {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = d[0] - a[0], vy = d[1] - a[1], vz = d[2] - a[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len;
    ny /= len;
    nz /= len;
    if (nx * want[0] + ny * want[1] + nz * want[2] < 0) {
      pushV(a, -nx, -ny, -nz, uva, ca);
      pushV(d, -nx, -ny, -nz, uvd, cd);
      pushV(b, -nx, -ny, -nz, uvb, cb);
    } else {
      pushV(a, nx, ny, nz, uva, ca);
      pushV(b, nx, ny, nz, uvb, cb);
      pushV(d, nx, ny, nz, uvd, cd);
    }
  };

  const quad = (a, b, d, e, uva, uvb, uvd, uve, ca, cb, cd, ce, want) => {
    tri(a, b, d, uva, uvb, uvd, ca, cb, cd, want);
    tri(a, d, e, uva, uvd, uve, ca, cd, ce, want);
  };

  // Neutral steel swatch UV corners (CanvasTexture flipY=true -> v in [0.96, 0.99] hits top 12 px).
  const s00 = [0.1, 0.96];
  const s10 = [0.9, 0.96];
  const s11 = [0.9, 0.99];
  const s01 = [0.1, 0.99];

  const steelBox = (x0, y0, z0, x1, y1, z1, colTop, colSide, ao = 0.8, {
    bottom = true, front = true, back = true,
  } = {}) => {
    const lo = colSide.clone().multiplyScalar(ao);
    const bot = colSide.clone().multiplyScalar(0.68);
    // Top (+Y)
    quad([x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1], s00, s10, s11, s01, colTop, colTop, colTop, colTop, [0, 1, 0]);
    if (bottom) {
      quad([x0, y0, z1], [x1, y0, z1], [x1, y0, z0], [x0, y0, z0], s00, s10, s11, s01, bot, bot, bot, bot, [0, -1, 0]);
    }
    if (front) {
      quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], s00, s10, s11, s01, lo, lo, colSide, colSide, [0, 0, 1]);
    }
    if (back) {
      quad([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], s00, s10, s11, s01, lo, lo, colSide, colSide, [0, 0, -1]);
    }
    // +X and -X end faces
    quad([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], s00, s10, s11, s01, lo, lo, colSide, colSide, [1, 0, 0]);
    quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], s00, s10, s11, s01, lo, lo, colSide, colSide, [-1, 0, 0]);
  };

  // 1. Main timber slab (front and back faces mapped to lower 244 px timber panel, v in [0, 0.92]).
  const slabHi = new THREE.Color(1, 1, 1);
  const slabLo = new THREE.Color(0.76, 0.76, 0.76);
  quad(
    [-0.40, -hh, 0.06], [0.40, -hh, 0.06], [0.40, hh, 0.06], [-0.40, hh, 0.06],
    [0, 0], [1, 0], [1, 0.92], [0, 0.92],
    slabLo, slabLo, slabHi, slabHi, [0, 0, 1],
  );
  quad(
    [0.40, -hh, -0.06], [-0.40, -hh, -0.06], [-0.40, hh, -0.06], [0.40, hh, -0.06],
    [1, 0], [0, 0], [0, 0.92], [1, 0.92],
    slabLo, slabLo, slabHi, slabHi, [0, 0, -1],
  );

  // 2. Brushed-steel top breach cap flange.
  const capTop = new THREE.Color(0xcbd5e1);
  const capSide = new THREE.Color(0x8c96a6);
  steelBox(-0.40, hh - 0.08, -0.078, 0.40, hh + 0.02, 0.078, capTop, capSide, 0.86);

  // 3. Physical 3D horizontal crash-bar on both faces.
  const barTop = new THREE.Color(0xdbe2ec);
  const barFace = new THREE.Color(0x9aa4b2);
  steelBox(-0.28, -0.01, 0.06, 0.28, 0.06, 0.09, barTop, barFace, 0.85, { back: false });
  steelBox(-0.28, -0.01, -0.09, 0.28, 0.06, -0.06, barTop, barFace, 0.85, { front: false });

  // 4. Steel reinforcement stiles on left and right edges (butt cleanly against cap flange).
  const stileCol = new THREE.Color(0x5a6370);
  steelBox(-0.40, -hh, -0.068, -0.34, hh - 0.08, 0.068, stileCol, stileCol, 0.72, { bottom: false });
  steelBox(0.34, -hh, -0.068, 0.40, hh - 0.08, 0.068, stileCol, stileCol, 0.72, { bottom: false });

  // 5. Recessed dark armored vision-slit viewport frame in upper panel on both faces (28 tris).
  const slitGlass = new THREE.Color(0x181e28);
  const slitRimTop = new THREE.Color(0x9ca6b4);
  const slitRimFace = new THREE.Color(0x6d7786);
  for (const sgn of [1, -1]) {
    const wantZ = [0, 0, sgn];
    const zSlab = sgn * 0.06;
    const zGlass = sgn * 0.064;
    const zRim = sgn * 0.082;
    const zMin = Math.min(zSlab, zRim);
    const zMax = Math.max(zSlab, zRim);
    // Dark armored vision-slit glass backing.
    quad(
      [-0.20, 0.32, zGlass], [0.20, 0.32, zGlass], [0.20, 0.46, zGlass], [-0.20, 0.46, zGlass],
      s00, s10, s11, s01, slitGlass, slitGlass, slitGlass, slitGlass, wantZ,
    );
    // Top steel viewport brow (top + outer face).
    quad(
      [-0.22, 0.495, zMin], [0.22, 0.495, zMin], [0.22, 0.495, zMax], [-0.22, 0.495, zMax],
      s00, s10, s11, s01, slitRimTop, slitRimTop, slitRimTop, slitRimTop, [0, 1, 0],
    );
    quad(
      [-0.22, 0.46, zRim], [0.22, 0.46, zRim], [0.22, 0.495, zRim], [-0.22, 0.495, zRim],
      s00, s10, s11, s01, slitRimFace, slitRimFace, slitRimFace, slitRimFace, wantZ,
    );
    // Bottom steel viewport sill (top ledge + outer face).
    quad(
      [-0.22, 0.32, zMin], [0.22, 0.32, zMin], [0.22, 0.32, zMax], [-0.22, 0.32, zMax],
      s00, s10, s11, s01, slitRimTop, slitRimTop, slitRimTop, slitRimTop, [0, 1, 0],
    );
    quad(
      [-0.22, 0.285, zRim], [0.22, 0.285, zRim], [0.22, 0.32, zRim], [-0.22, 0.32, zRim],
      s00, s10, s11, s01, slitRimFace, slitRimFace, slitRimFace, slitRimFace, wantZ,
    );
    // Left & right vertical steel frame faces closing the armored viewport surround.
    quad(
      [-0.22, 0.32, zRim], [-0.195, 0.32, zRim], [-0.195, 0.46, zRim], [-0.22, 0.46, zRim],
      s00, s10, s11, s01, slitRimFace, slitRimFace, slitRimFace, slitRimFace, wantZ,
    );
    quad(
      [0.195, 0.32, zRim], [0.22, 0.32, zRim], [0.22, 0.46, zRim], [0.195, 0.46, zRim],
      s00, s10, s11, s01, slitRimFace, slitRimFace, slitRimFace, slitRimFace, wantZ,
    );
  }

  // 6. Dual-sided 3D steel latch escutcheon + lever handle on the right stile edge (20 tris).
  const escTop = new THREE.Color(0x687280);
  const escFace = new THREE.Color(0x4c5460);
  const levTop = new THREE.Color(0xb2bcc8);
  const levFace = new THREE.Color(0x8892a0);
  for (const sgn of [1, -1]) {
    const wantZ = [0, 0, sgn];
    const zStile = sgn * 0.068;
    const zEsc = sgn * 0.078;
    const zLev = sgn * 0.106;
    const ze0 = Math.min(zStile, zEsc), ze1 = Math.max(zStile, zEsc);
    const zl0 = Math.min(zEsc, zLev), zl1 = Math.max(zEsc, zLev);
    // Escutcheon backplate (top + outer face).
    quad(
      [0.344, 0.06, ze0], [0.392, 0.06, ze0], [0.392, 0.06, ze1], [0.344, 0.06, ze1],
      s00, s10, s11, s01, escTop, escTop, escTop, escTop, [0, 1, 0],
    );
    quad(
      [0.344, -0.11, zEsc], [0.392, -0.11, zEsc], [0.392, 0.06, zEsc], [0.344, 0.06, zEsc],
      s00, s10, s11, s01, escFace, escFace, escFace, escFace, wantZ,
    );
    // Protruding 3D horizontal lever handle (top + outer face + inner -X tip).
    quad(
      [0.285, -0.014, zl0], [0.374, -0.014, zl0], [0.374, -0.014, zl1], [0.285, -0.014, zl1],
      s00, s10, s11, s01, levTop, levTop, levTop, levTop, [0, 1, 0],
    );
    quad(
      [0.285, -0.042, zLev], [0.374, -0.042, zLev], [0.374, -0.014, zLev], [0.285, -0.014, zLev],
      s00, s10, s11, s01, levFace, levFace, levFace, levFace, wantZ,
    );
    quad(
      [0.285, -0.042, zl0], [0.285, -0.042, zl1], [0.285, -0.014, zl1], [0.285, -0.014, zl0],
      s00, s10, s11, s01, levFace, levFace, levFace, levFace, [-1, 0, 0],
    );
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(p), 3));
  g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(n), 3));
  g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(u), 2));
  g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(c), 3));
  g.computeBoundingSphere();
  return g;
}

// ---- Cover prop geometries (unit tile space: x,z in [-0.5, 0.5], y from 0) -------

/**
 * Thin (penetrable) cover: an AAA military timber shipping crate seated on 3 forklift
 * pallet skids with framed recessed plywood panels, 3D diagonal structural cross-braces,
 * vertical steel corner wrap straps, beveled recessed lid, plank seams, compact iron
 * corner L-cleats, center cross-batten and restrained amber bands (<= 280 tris, +0 DC).
 * All vertex colors stay strictly below 0.74 linear so bloom never triggers, while
 * preserving the RULE_PAPER_WALLS emissive pulse on thinCoverMat.
 */
export function createThinCoverGeometry(height) {
  const b = new GeoBuilder(1);
  const s = 0.5;
  const yBase = 0.11;
  const chamfer = 0.035;
  const rimW = 0.095;
  const rIn = s - rimW; // 0.405
  const sIn = s - chamfer; // 0.465
  const recessD = 0.055;
  const yEdge = height - chamfer;
  const yWell = height - recessD;
  const stileW = 0.085;
  const strapW = 0.030;
  const uIn = s - stileW; // 0.415
  const uStrap = s - strapW; // 0.470
  const sRec = s - 0.030; // 0.470 (recessed inner plywood panel)
  const sBrace = sRec + 0.020; // 0.490 (strictly inside +/-0.495)
  const railBot = 0.21;
  const railTop = yEdge - 0.11;
  const y1 = Math.max(railBot + 0.02, Math.min(railTop - 0.06, height * 0.68));
  const y2 = Math.max(y1 + 0.04, Math.min(railTop - 0.02, height * 0.78));

  const wood = new THREE.Color(PALETTE.coverWood).lerp(new THREE.Color(0.2, 0.2, 0.2), 0.32);
  const frameHi = wood.clone().multiplyScalar(1.04);
  const frameMid = wood.clone().multiplyScalar(0.92);
  const frameLo = wood.clone().multiplyScalar(0.60);
  const panelWood = wood.clone().multiplyScalar(0.80);
  const panelLo = wood.clone().multiplyScalar(0.56);
  const revealDark = wood.clone().multiplyScalar(0.38);
  const revealMid = wood.clone().multiplyScalar(0.54);
  const braceHi = wood.clone().multiplyScalar(1.02);
  const braceLo = wood.clone().multiplyScalar(0.76);
  const braceEdgeHi = wood.clone().multiplyScalar(1.12);
  const braceEdgeLo = wood.clone().multiplyScalar(0.52);
  const palletTop = wood.clone().multiplyScalar(0.46);
  const palletBot = wood.clone().multiplyScalar(0.24);
  const undersideAo = wood.clone().multiplyScalar(0.18);
  const rimTop = wood.clone().multiplyScalar(1.06);
  const rimChamfer = wood.clone().multiplyScalar(1.18);
  const recessWell = wood.clone().multiplyScalar(0.68);
  const recessWall = wood.clone().multiplyScalar(0.48);
  const seamDark = wood.clone().multiplyScalar(0.38);
  const strap = new THREE.Color(0x3a3d44);
  const strapLo = strap.clone().multiplyScalar(0.66);
  const strapTop = new THREE.Color(0x525864);
  const stripe = new THREE.Color(PALETTE.objective).lerp(wood, 0.25).multiplyScalar(0.76);

  // 1. Forklift pallet skid base (y in [0, 0.11]): 3 parallel dark-AO timber runners along Z
  //    plus shadowed underside deck plate so the crate visually sits on real pallet skids.
  const runners = [[-s, -0.38], [-0.07, 0.07], [0.38, s]];
  for (const [rx0, rx1] of runners) {
    b.quad([rx0, 0, s], [rx1, 0, s], [rx1, yBase, s], [rx0, yBase, s], palletBot, palletBot, palletTop, palletTop, [0, 0, 1]);
    b.quad([rx1, 0, -s], [rx0, 0, -s], [rx0, yBase, -s], [rx1, yBase, -s], palletBot, palletBot, palletTop, palletTop, [0, 0, -1]);
    b.quad([rx1, 0, s], [rx1, 0, -s], [rx1, yBase, -s], [rx1, yBase, s], palletBot, palletBot, palletTop, palletTop, [1, 0, 0]);
    b.quad([rx0, 0, -s], [rx0, 0, s], [rx0, yBase, s], [rx0, yBase, -s], palletBot, palletBot, palletTop, palletTop, [-1, 0, 0]);
  }
  b.quad([-s, yBase, s], [s, yBase, s], [s, yBase, -s], [-s, yBase, -s],
    undersideAo, undersideAo, undersideAo, undersideAo, [0, -1, 0]);

  // 2. Framed recessed side walls + 3D diagonal timber cross-braces + vertical steel corner straps.
  const hIn = railTop - railBot;
  const sinT = hIn / Math.hypot(2 * uIn - 0.10, hIn);
  const duBrace = Math.min(0.14, 0.085 / sinT);
  const uBL = -uIn;
  const uBR = -uIn + duBrace;
  const uTL = uIn - duBrace;
  const uTR = uIn;
  const sidesDef = [
    [0, 1, 1, 0], // +Z
    [0, -1, -1, 0], // -Z
    [1, 0, 0, -1], // +X
    [-1, 0, 0, 1], // -X
  ];
  for (const [nx, nz, ux, uz] of sidesDef) {
    const want = [nx, 0, nz];
    const pt = (u, y, depth) => [nx * depth + ux * u, y, nz * depth + uz * u];
    const faceRect = (u0, y0, u1, y1, depth, c0, c1) => b.quad(
      pt(u0, y0, depth), pt(u1, y0, depth), pt(u1, y1, depth), pt(u0, y1, depth),
      c0, c0, c1, c1, want,
    );
    // Vertical steel corner wrap straps + outer timber frame stiles + top/bottom horizontal rails.
    faceRect(-s, yBase, -uStrap, yEdge, s, strapLo, strap);
    faceRect(-uStrap, yBase, -uIn, yEdge, s, frameLo, frameHi);
    faceRect(uIn, yBase, uStrap, yEdge, s, frameLo, frameHi);
    faceRect(uStrap, yBase, s, yEdge, s, strapLo, strap);
    faceRect(-uIn, yBase, uIn, railBot, s, frameLo, frameMid);
    faceRect(-uIn, railTop, uIn, yEdge, s, frameMid, frameHi);

    // Inner shadow reveal walls framing the recessed plywood panel (s -> sRec).
    b.quad(pt(-uIn, railBot, sRec), pt(uIn, railBot, sRec), pt(uIn, railBot, s), pt(-uIn, railBot, s),
      revealDark, revealDark, frameMid, frameMid, [0, 1, 0]);
    b.quad(pt(-uIn, railTop, s), pt(uIn, railTop, s), pt(uIn, railTop, sRec), pt(-uIn, railTop, sRec),
      revealDark, revealDark, revealDark, revealDark, [0, -1, 0]);
    b.quad(pt(-uIn, railBot, s), pt(-uIn, railBot, sRec), pt(-uIn, railTop, sRec), pt(-uIn, railTop, s),
      revealDark, revealDark, revealMid, revealMid, [ux, 0, uz]);
    b.quad(pt(uIn, railBot, sRec), pt(uIn, railBot, s), pt(uIn, railTop, s), pt(uIn, railTop, sRec),
      revealDark, revealDark, revealMid, revealMid, [-ux, 0, -uz]);

    // Recessed inner plywood panel with restrained amber stripe band (y1..y2).
    faceRect(-uIn, railBot, uIn, y1, sRec, panelLo, panelWood);
    faceRect(-uIn, y1, uIn, y2, sRec, stripe, stripe);
    faceRect(-uIn, y2, uIn, railTop, sRec, panelWood, panelWood);

    // 3D diagonal structural timber cross-brace (~0.085m wide, 0.020m proud of panel).
    b.quad(
      pt(uBL, railBot, sBrace), pt(uBR, railBot, sBrace), pt(uTR, railTop, sBrace), pt(uTL, railTop, sBrace),
      braceLo, braceLo, braceHi, braceHi, want,
    );
    b.quad(
      pt(uBL, railBot, sRec), pt(uBL, railBot, sBrace), pt(uTL, railTop, sBrace), pt(uTL, railTop, sRec),
      braceEdgeHi, braceEdgeHi, braceEdgeHi, braceEdgeHi, [-ux * hIn, uTL - uBL, -uz * hIn],
    );
    b.quad(
      pt(uBR, railBot, sBrace), pt(uBR, railBot, sRec), pt(uTR, railTop, sRec), pt(uTR, railTop, sBrace),
      braceEdgeLo, braceEdgeLo, braceEdgeLo, braceEdgeLo, [ux * hIn, -(uTR - uBR), uz * hIn],
    );
  }

  // 3. 4 x 45-degree beveled outer chamfer strips (yEdge..height).
  b.quad([-s, yEdge, s], [s, yEdge, s], [sIn, height, sIn], [-sIn, height, sIn],
    rimChamfer, rimChamfer, rimChamfer, rimChamfer, [0, 1, 1]);
  b.quad([s, yEdge, -s], [-s, yEdge, -s], [-sIn, height, -sIn], [sIn, height, -sIn],
    rimChamfer, rimChamfer, rimChamfer, rimChamfer, [0, 1, -1]);
  b.quad([s, yEdge, s], [s, yEdge, -s], [sIn, height, -sIn], [sIn, height, sIn],
    rimChamfer, rimChamfer, rimChamfer, rimChamfer, [1, 1, 0]);
  b.quad([-s, yEdge, -s], [-s, yEdge, s], [-sIn, height, sIn], [-sIn, height, -sIn],
    rimChamfer, rimChamfer, rimChamfer, rimChamfer, [-1, 1, 0]);

  // 4 raised perimeter lid frame strips (y = height, +/-sIn to +/-rIn).
  const up = [0, 1, 0];
  const flatRect = (x0, z0, x1, z1, y, col) => b.quad(
    [x0, y, z0], [x1, y, z0], [x1, y, z1], [x0, y, z1], col, col, col, col, up,
  );
  flatRect(-sIn, -sIn, sIn, -rIn, height, rimTop);
  flatRect(-sIn, rIn, sIn, sIn, height, rimTop);
  flatRect(-sIn, -rIn, -rIn, rIn, height, rimTop);
  flatRect(rIn, -rIn, sIn, rIn, height, rimTop);

  // Recessed well drop-walls (height -> yWell).
  b.quad([-rIn, yWell, -rIn], [rIn, yWell, -rIn], [rIn, height, -rIn], [-rIn, height, -rIn],
    recessWall, recessWall, recessWall, recessWall, [0, 0, 1]);
  b.quad([rIn, yWell, rIn], [-rIn, yWell, rIn], [-rIn, height, rIn], [rIn, height, rIn],
    recessWall, recessWall, recessWall, recessWall, [0, 0, -1]);
  b.quad([-rIn, yWell, rIn], [-rIn, yWell, -rIn], [-rIn, height, -rIn], [-rIn, height, rIn],
    recessWall, recessWall, recessWall, recessWall, [1, 0, 0]);
  b.quad([rIn, yWell, -rIn], [rIn, yWell, rIn], [rIn, height, rIn], [rIn, height, -rIn],
    recessWall, recessWall, recessWall, recessWall, [-1, 0, 0]);

  // Recessed floor (y = yWell) with 2 dark plank seams (0.014 wide at z = +/-0.14) and 1 stenciled amber stripe.
  const wellStrip = (z0, z1, col) => flatRect(-rIn, z0, rIn, z1, yWell, col);
  wellStrip(-rIn, -0.147, recessWell);
  wellStrip(-0.147, -0.133, seamDark);
  wellStrip(-0.133, 0.133, recessWell);
  wellStrip(0.133, 0.147, seamDark);
  wellStrip(0.147, 0.16, recessWell);
  wellStrip(0.16, 0.25, stripe);
  wellStrip(0.25, rIn, recessWell);

  // 4 compact manifold iron L-bracket corner cleats (height..height+0.018, inset cleanly inside chamfer).
  const cOut = sIn - 0.003;
  const cIn = rIn + 0.004;
  const cArm = cOut - 0.13;
  const yCleat = height + 0.018;
  const cleatLo = strap.clone().multiplyScalar(0.72);
  for (const [sx, sz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
    const xOut = sx * cOut, xIn = sx * cIn, xArm = sx * cArm;
    const zOut = sz * cOut, zIn = sz * cIn, zArm = sz * cArm;
    // Two non-overlapping top quads forming the L-cleat cap.
    b.quad([xArm, yCleat, zIn], [xOut, yCleat, zIn], [xOut, yCleat, zOut], [xArm, yCleat, zOut],
      strapTop, strapTop, strapTop, strapTop, up);
    b.quad([xIn, yCleat, zArm], [xOut, yCleat, zArm], [xOut, yCleat, zIn], [xIn, yCleat, zIn],
      strapTop, strapTop, strapTop, strapTop, up);
    // 6 perimeter vertical walls (omitting buried internal corner seam & bottom face).
    b.quad([xArm, height, zOut], [xOut, height, zOut], [xOut, yCleat, zOut], [xArm, yCleat, zOut],
      cleatLo, cleatLo, strap, strap, [0, 0, sz]);
    b.quad([xOut, height, zArm], [xOut, height, zOut], [xOut, yCleat, zOut], [xOut, yCleat, zArm],
      cleatLo, cleatLo, strap, strap, [sx, 0, 0]);
    b.quad([xArm, height, zIn], [xArm, height, zOut], [xArm, yCleat, zOut], [xArm, yCleat, zIn],
      cleatLo, cleatLo, strap, strap, [-sx, 0, 0]);
    b.quad([xArm, height, zIn], [xIn, height, zIn], [xIn, yCleat, zIn], [xArm, yCleat, zIn],
      cleatLo, cleatLo, strap, strap, [0, 0, -sz]);
    b.quad([xIn, height, zArm], [xIn, height, zIn], [xIn, yCleat, zIn], [xIn, yCleat, zArm],
      cleatLo, cleatLo, strap, strap, [-sx, 0, 0]);
    b.quad([xIn, height, zArm], [xOut, height, zArm], [xOut, yCleat, zArm], [xIn, yCleat, zArm],
      cleatLo, cleatLo, strap, strap, [0, 0, -sz]);
  }

  // 1 center iron cross-batten inside the recessed well.
  b.box(-rIn, yWell, -0.032, rIn, yWell + 0.034, 0.032, strapTop, strap, 0.68);

  return b.build();
}

/**
 * Pure deterministic 4-connected clustering for TILE_THIN_COVER tiles.
 *
 * Groups adjacent penetrable cover tiles into multi-tile timber cargo assemblies,
 * assigns deterministic stepped cargo-shelf cells (tier 1, lowered by THIN_STEP_DROP)
 * on clusters of >= 4 tiles while keeping the full-height deck 4-connected, and returns
 * `{ clusters, cellTier, cellCluster }`.
 */
export function findThinCoverClusters(field) {
  const { w, h, tiles } = field;
  const n = w * h;
  const cellCluster = new Int32Array(n).fill(-1);
  const cellTier = new Uint8Array(n);
  const clusters = [];
  if (!tiles || w <= 0 || h <= 0) return { clusters, cellTier, cellCluster };

  const inBounds = (x, y) => x >= 0 && y >= 0 && x < w && y < h;
  const isThin = (x, y) => inBounds(x, y) && tiles[y * w + x] === TILE_THIN_COVER;
  const queue = [];

  for (let sy = 0; sy < h; sy++) {
    for (let sx = 0; sx < w; sx++) {
      const sIdx = sy * w + sx;
      if (tiles[sIdx] !== TILE_THIN_COVER || cellCluster[sIdx] !== -1) continue;
      const id = clusters.length;
      const cells = [];
      let x0 = sx, x1 = sx + 1, y0 = sy, y1 = sy + 1;
      cellCluster[sIdx] = id;
      queue.length = 0;
      queue.push(sIdx);
      let head = 0;
      while (head < queue.length) {
        const cur = queue[head++];
        const cx = cur % w;
        const cy = (cur / w) | 0;
        cells.push({ tx: cx, ty: cy, idx: cur });
        if (cx < x0) x0 = cx;
        if (cx + 1 > x1) x1 = cx + 1;
        if (cy < y0) y0 = cy;
        if (cy + 1 > y1) y1 = cy + 1;
        for (let d = 0; d < 4; d++) {
          const nx = cx + DX[d];
          const ny = cy + DZ[d];
          if (!isThin(nx, ny)) continue;
          const ni = ny * w + nx;
          if (cellCluster[ni] !== -1) continue;
          cellCluster[ni] = id;
          queue.push(ni);
        }
      }
      // Deterministic row-major cell order.
      cells.sort((a, b) => (a.ty - b.ty) || (a.tx - b.tx));
      const cw = x1 - x0;
      const ch = y1 - y0;
      const isRect = cells.length === cw * ch;
      const hash = ((Math.imul(x0, 73856093) ^ Math.imul(y0, 19349663) ^ Math.imul(cells.length, 83492791)) >>> 0);

      const stepCells = [];
      // Only step clusters that span >= 2 tiles in both axes and >= 4 cells total.
      if (cells.length >= 4 && cw >= 2 && ch >= 2) {
        const flipX = (hash & 1) !== 0;
        const remainConnected = (excludedSet) => {
          const high = [];
          for (let i = 0; i < cells.length; i++) {
            if (!excludedSet.has(cells[i].idx)) high.push(cells[i].idx);
          }
          if (high.length === 0) return false;
          const seen = new Set([high[0]]);
          const bfs = [high[0]];
          for (let q = 0; q < bfs.length; q++) {
            const c = bfs[q];
            const cx = c % w;
            const cy = (c / w) | 0;
            for (let d = 0; d < 4; d++) {
              const nx = cx + DX[d];
              const ny = cy + DZ[d];
              if (!inBounds(nx, ny)) continue;
              const ni = ny * w + nx;
              if (cellCluster[ni] !== id || excludedSet.has(ni) || seen.has(ni)) continue;
              seen.add(ni);
              bfs.push(ni);
            }
          }
          return seen.size === high.length;
        };

        // Prefer south-facing perimeter corners so the 48-deg north-up camera looks directly into the shelf.
        const scored = [];
        for (let i = 0; i < cells.length; i++) {
          const c = cells[i];
          let deg = 0;
          let touchesElbow = false;
          for (let d = 0; d < 4; d++) {
            const nx = c.tx + DX[d];
            const ny = c.ty + DZ[d];
            if (inBounds(nx, ny) && cellCluster[ny * w + nx] === id) {
              deg++;
              // Skip stepping tiles sitting inside a concave elbow where a neighbor extends past an exposed side of c.
              const pd1 = (d + 1) & 3;
              const pd2 = (d + 3) & 3;
              for (const pd of [pd1, pd2]) {
                if (!isThin(c.tx + DX[pd], c.ty + DZ[pd]) && isThin(nx + DX[pd], ny + DZ[pd])) {
                  touchesElbow = true;
                }
              }
            }
          }
          if (deg < 2 || deg > 3 || touchesElbow) continue;
          const southExposed = !isThin(c.tx, c.ty + 1) ? 1 : 0;
          const eastOrWestExposed = (!isThin(c.tx + 1, c.ty) || !isThin(c.tx - 1, c.ty)) ? 1 : 0;
          const xPref = flipX ? (x1 - 1 - c.tx) : (c.tx - x0);
          const yPref = c.ty - y0;
          const score = southExposed * 20 + eastOrWestExposed * 8 + yPref * 4 + xPref * 2 + (deg === 2 ? 3 : 0);
          scored.push({ cell: c, score });
        }
        scored.sort((a, b) => (b.score - a.score) || (b.cell.ty - a.cell.ty) || (a.cell.tx - b.cell.tx));

        const chosen = new Set();
        const maxSteps = cells.length >= 10 ? 2 : 1;
        for (let i = 0; i < scored.length && chosen.size < maxSteps; i++) {
          const cand = scored[i].cell;
          if (chosen.size === 1) {
            // Second stepped tile must be 4-adjacent to the first to form a clean loading bay.
            const first = stepCells[0];
            if (Math.abs(cand.tx - first.tx) + Math.abs(cand.ty - first.ty) !== 1) continue;
          }
          chosen.add(cand.idx);
          if (remainConnected(chosen)) {
            cellTier[cand.idx] = 1;
            stepCells.push(cand);
          } else {
            chosen.delete(cand.idx);
          }
        }
      }

      clusters.push({
        id,
        cells,
        stepCells,
        x0,
        y0,
        x1,
        y1,
        cw,
        ch,
        isRect,
        hash,
      });
    }
  }

  return { clusters, cellTier, cellCluster };
}

/**
 * Cluster-merged penetrable timber cargo assemblies for all TILE_THIN_COVER tiles.
 *
 * Replaces per-tile instanced 1x1 crates with 1 merged static BufferGeometry using
 * the existing thinCoverMat (+0 draw calls, ~45-65% fewer triangles per map):
 *   - Culls all buried interior walls & pallet skids between adjacent thin tiles;
 *   - Continuous outer-perimeter 45-deg chamfered rim, recessed timber deck well,
 *     and forklift pallet plinth matching exact THIN_COVER_GAP = 0.06 footprint;
 *   - Alternating 3D diagonal cross-braces forming X/Warren trusses across multi-tile walls;
 *   - Iron L-cleats at true outer convex corners only & continuous multi-tile steel straps
 *     with ratchet cam-lock buckles, strictly <= height (THIN_H = 1.45 m);
 *   - Recessed stepped loading shelves (-0.22 m) holding strapped supply half-crates
 *     on >= 4-tile clusters (zero extra occlusion).
 *
 * Returns `{ geometry, stats }` (geometry is null when the map has zero thin-cover tiles).
 */
export function buildThinCoverGeometry(field, sunVis = null, height = THIN_H, theme = null) {
  const { w, h, tiles } = field;
  const plan = findThinCoverClusters(field);
  const { clusters, cellTier, cellCluster } = plan;
  if (clusters.length === 0) {
    return {
      geometry: null,
      stats: { clusters: 0, tiles: 0, steppedCells: 0, tris: 0, maxY: 0 },
    };
  }

  const b = new GeoBuilder(1);
  const GAP = THIN_COVER_GAP;
  const yBase = 0.11;
  const chamfer = 0.035;
  const rimW = 0.095;
  const recessD = 0.052;
  const cleatLip = 0.014; // wood rim sits at height - cleatLip so steel corner cleats top out at exact height
  const stepH = Math.max(0.65, height - THIN_STEP_DROP);
  const up = [0, 1, 0];

  const inBounds = (x, y) => x >= 0 && y >= 0 && x < w && y < h;
  const isThin = (x, y) => inBounds(x, y) && tiles[y * w + x] === TILE_THIN_COVER;

  // Base linear timber/steel palette (all channels strictly <= 0.72 linear after tint).
  const woodHex = (theme && theme.coverWood) ? parseHexInt(theme.coverWood, PALETTE.coverWood) : PALETTE.coverWood;
  const woodBase = new THREE.Color(woodHex).lerp(new THREE.Color(0.2, 0.2, 0.2), 0.32);
  const strapBase = new THREE.Color(0x3a3d44);
  const strapTopBase = new THREE.Color(0x525864);
  const buckleBase = new THREE.Color(0x747e8c);
  const stripeBase = new THREE.Color(PALETTE.objective).lerp(woodBase, 0.25).multiplyScalar(0.76);
  const supplyOlive = new THREE.Color(0x4b5346);
  const supplyLid = new THREE.Color(0x636c5d);
  const supplyBand = new THREE.Color(0xa69b78);
  const sunCol = new THREE.Color(1, 1, 1);

  const clampCol = (c) => {
    if (c.r > 0.72) c.r = 0.72;
    if (c.g > 0.72) c.g = 0.72;
    if (c.b > 0.72) c.b = 0.72;
    return c;
  };
  const tintOf = (src, mult, tint) => clampCol(src.clone().multiplyScalar(mult).multiply(tint));

  const flatRect = (x0, z0, x1, z1, y, col) => {
    if (x1 - x0 <= 1e-5 || z1 - z0 <= 1e-5) return;
    b.quad([x0, y, z0], [x1, y, z0], [x1, y, z1], [x0, y, z1], col, col, col, col, up);
  };

  let totalTiles = 0;
  let steppedCells = 0;

  for (let ci = 0; ci < clusters.length; ci++) {
    const cl = clusters[ci];
    const alongX = cl.cw >= cl.ch;
    const clTone = 0.96 + ((cl.hash % 9) * 0.01); // 0.96..1.04 subtle per-cluster warmth/tone variety

    // Precompute per-cell tints & geometry bounds.
    const cellTint = new Map();
    for (let i = 0; i < cl.cells.length; i++) {
      const c = cl.cells[i];
      totalTiles++;
      if (cellTier[c.idx] === 1) steppedCells++;
      if (sunVis) {
        shadowTintFor(sunVis(c.tx + 0.5, c.ty + 0.5, height), sunCol);
      } else {
        sunCol.setRGB(1, 1, 1);
      }
      const bayVar = 0.985 + ((((c.tx * 31 + c.ty * 17 + cl.hash) >>> 0) % 4) * 0.01);
      cellTint.set(c.idx, sunCol.clone().multiplyScalar(clTone * bayVar));
    }

    // ---- 1. Per-cell exterior walls, pallet skids, step risers, top deck & outer cleats ----
    for (let i = 0; i < cl.cells.length; i++) {
      const { tx, ty, idx } = cl.cells[i];
      const tier = cellTier[idx];
      const tint = cellTint.get(idx);

      const frameHi = tintOf(woodBase, 1.04, tint);
      const frameMid = tintOf(woodBase, 0.92, tint);
      const frameLo = tintOf(woodBase, 0.60, tint);
      const panelWood = tintOf(woodBase, 0.80, tint);
      const panelLo = tintOf(woodBase, 0.56, tint);
      const revealDark = tintOf(woodBase, 0.36, tint);
      const revealMid = tintOf(woodBase, 0.52, tint);
      const braceHi = tintOf(woodBase, 1.02, tint);
      const braceLo = tintOf(woodBase, 0.74, tint);
      const braceEdgeHi = tintOf(woodBase, 1.12, tint);
      const braceEdgeLo = tintOf(woodBase, 0.50, tint);
      const palletTop = tintOf(woodBase, 0.46, tint);
      const palletBot = tintOf(woodBase, 0.24, tint);
      const undersideAo = tintOf(woodBase, 0.18, tint);
      const rimTop = tintOf(woodBase, 1.06, tint);
      const rimChamfer = tintOf(woodBase, 1.18, tint);
      const recessWell = tintOf(woodBase, 0.68, tint);
      const recessWall = tintOf(woodBase, 0.46, tint);
      const seamDark = tintOf(woodBase, 0.34, tint);
      const strap = tintOf(strapBase, 1.0, tint);
      const strapLo = tintOf(strapBase, 0.66, tint);
      const strapTop = tintOf(strapTopBase, 1.0, tint);
      const buckleCol = tintOf(buckleBase, 1.0, tint);
      const stripe = tintOf(stripeBase, 1.0, tint);

      const nW = isThin(tx - 1, ty);
      const nE = isThin(tx + 1, ty);
      const nN = isThin(tx, ty - 1);
      const nS = isThin(tx, ty + 1);

      const x0 = tx + (nW ? 0 : GAP);
      const x1 = tx + 1 - (nE ? 0 : GAP);
      const z0 = ty + (nN ? 0 : GAP);
      const z1 = ty + 1 - (nS ? 0 : GAP);

      // High-deck rim sits at height - cleatLip so outer-corner cleats & straps top out at exact `height`.
      const hRim = tier === 1 ? stepH : (height - cleatLip);
      const yEdge = hRim - chamfer;
      const yWell = hRim - (tier === 1 ? 0.036 : recessD);

      // Underside pallet shadow deck (visible through forklift openings; inset on any empty diagonal so it never pokes out).
      const hasEmpNW = nW && nN && !isThin(tx - 1, ty - 1);
      const hasEmpNE = nE && nN && !isThin(tx + 1, ty - 1);
      const hasEmpSW = nW && nS && !isThin(tx - 1, ty + 1);
      const hasEmpSE = nE && nS && !isThin(tx + 1, ty + 1);
      const ux0 = tx + (nW && !hasEmpNW && !hasEmpSW ? 0 : GAP);
      const ux1 = tx + 1 - (nE && !hasEmpNE && !hasEmpSE ? 0 : GAP);
      const uz0 = ty + (nN && !hasEmpNW && !hasEmpNE ? 0 : GAP);
      const uz1 = ty + 1 - (nS && !hasEmpSW && !hasEmpSE ? 0 : GAP);
      b.quad([ux0, yBase, uz1], [ux1, yBase, uz1], [ux1, yBase, uz0], [ux0, yBase, uz0],
        undersideAo, undersideAo, undersideAo, undersideAo, [0, -1, 0]);

      // Helper to emit one exposed exterior wall bay from (ax, az) -> (bx, bz) with outward normal (nx, nz).
      const emitExteriorWall = (ax, az, bx, bz, nx, nz) => {
        const span = Math.hypot(bx - ax, bz - az);
        if (span <= 1e-4) return;
        const ux = (bx - ax) / span;
        const uz = (bz - az) / span;
        const want = [nx, 0, nz];
        const pt = (t, y, inset) => [ax + ux * t - nx * inset, y, az + uz * t - nz * inset];
        const faceRect = (t0, y0f, t1, y1f, inset, c0, c1) => {
          if (t1 - t0 <= 1e-5 || y1f - y0f <= 1e-5) return;
          b.quad(pt(t0, y0f, inset), pt(t1, y0f, inset), pt(t1, y1f, inset), pt(t0, y1f, inset),
            c0, c0, c1, c1, want);
        };

        // Check neighbor continuity at start (t=0) and end (t=span) along tangent +/-u.
        const lTx = tx - Math.round(ux);
        const lTy = ty - Math.round(uz);
        const rTx = tx + Math.round(ux);
        const rTy = ty + Math.round(uz);
        const lSameWall = isThin(lTx, lTy) && !isThin(lTx + nx, lTy + nz);
        const rSameWall = isThin(rTx, rTy) && !isThin(rTx + nx, rTy + nz);
        const lOuterCorner = !isThin(lTx, lTy);
        const rOuterCorner = !isThin(rTx, rTy);

        // 1. Forklift pallet runners along exterior edge (outer ends + centered pier on wide bays).
        const runW = 0.13;
        const skidSpans = [];
        if (lOuterCorner) skidSpans.push([0, Math.min(runW, span * 0.25)]);
        if (rOuterCorner) skidSpans.push([Math.max(span - runW, span * 0.75), span]);
        if (!lOuterCorner && !rOuterCorner) {
          skidSpans.push([span * 0.5 - 0.08, span * 0.5 + 0.08]);
        } else if (span > 0.76) {
          skidSpans.push([span * 0.5 - 0.065, span * 0.5 + 0.065]);
        }
        for (let k = 0; k < skidSpans.length; k++) {
          const [s0, s1] = skidSpans[k];
          faceRect(s0, 0, s1, yBase, 0, palletBot, palletTop);
          // Inner recessed pallet runner cheeks for dark forklift pocket depth (omit outer faces coplanar with perpendicular wall).
          const depth = 0.12;
          if (s0 > 1e-4) {
            b.quad(pt(s0, 0, depth), pt(s0, 0, 0), pt(s0, yBase, 0), pt(s0, yBase, depth),
              palletBot, palletBot, palletTop, palletTop, [-ux, 0, -uz]);
          }
          if (s1 < span - 1e-4) {
            b.quad(pt(s1, 0, 0), pt(s1, 0, depth), pt(s1, yBase, depth), pt(s1, yBase, 0),
              palletBot, palletBot, palletTop, palletTop, [ux, 0, uz]);
          }
        }

        // 2. Outer vertical stiles / steel corner wrap straps / interior bay mullion seams.
        const strapW = 0.032;
        const lInset = lOuterCorner ? 0.085 : (lSameWall ? 0.048 : 0.064);
        const rInset = rOuterCorner ? 0.085 : (rSameWall ? 0.048 : 0.064);
        const tIn0 = lInset;
        const tIn1 = span - rInset;

        if (lOuterCorner) {
          faceRect(0, yBase, strapW, yEdge, 0, strapLo, strap);
          faceRect(strapW, yBase, tIn0, yEdge, 0, frameLo, frameHi);
        } else if (lSameWall) {
          faceRect(0, yBase, 0.008, yEdge, 0, seamDark, seamDark);
          faceRect(0.008, yBase, tIn0, yEdge, 0, frameLo, frameHi);
        } else {
          faceRect(0, yBase, tIn0, yEdge, 0, frameLo, frameHi);
        }

        if (rOuterCorner) {
          faceRect(tIn1, yBase, span - strapW, yEdge, 0, frameLo, frameHi);
          faceRect(span - strapW, yBase, span, yEdge, 0, strapLo, strap);
        } else if (rSameWall) {
          faceRect(tIn1, yBase, span - 0.008, yEdge, 0, frameLo, frameHi);
          faceRect(span - 0.008, yBase, span, yEdge, 0, seamDark, seamDark);
        } else {
          faceRect(tIn1, yBase, span, yEdge, 0, frameLo, frameHi);
        }

        // Top & bottom horizontal framing rails.
        const railBot = 0.21;
        const railTop = yEdge - 0.105;
        faceRect(tIn0, yBase, tIn1, railBot, 0, frameLo, frameMid);
        faceRect(tIn0, railTop, tIn1, yEdge, 0, frameMid, frameHi);

        // 3. Recessed plywood panel (0.030 m inset) with shadow reveals & penetrable-amber band.
        const rec = 0.030;
        const braceIns = 0.010; // 0.020 m proud of recessed panel, strictly inside outer face
        b.quad(pt(tIn0, railBot, rec), pt(tIn1, railBot, rec), pt(tIn1, railBot, 0), pt(tIn0, railBot, 0),
          revealDark, revealDark, frameMid, frameMid, up);
        b.quad(pt(tIn0, railTop, 0), pt(tIn1, railTop, 0), pt(tIn1, railTop, rec), pt(tIn0, railTop, rec),
          revealDark, revealDark, revealDark, revealDark, [0, -1, 0]);
        b.quad(pt(tIn0, railBot, 0), pt(tIn0, railBot, rec), pt(tIn0, railTop, rec), pt(tIn0, railTop, 0),
          revealDark, revealDark, revealMid, revealMid, [ux, 0, uz]);
        b.quad(pt(tIn1, railBot, rec), pt(tIn1, railBot, 0), pt(tIn1, railTop, 0), pt(tIn1, railTop, rec),
          revealDark, revealDark, revealMid, revealMid, [-ux, 0, -uz]);

        const y1s = Math.max(railBot + 0.02, Math.min(railTop - 0.08, hRim * 0.67));
        const y2s = Math.min(railTop - 0.02, y1s + 0.13);
        faceRect(tIn0, railBot, tIn1, y1s, rec, panelLo, panelWood);
        faceRect(tIn0, y1s, tIn1, y2s, rec, stripe, stripe);
        faceRect(tIn0, y2s, tIn1, railTop, rec, panelWood, panelWood);

        // 4. Alternating 3D diagonal cross-brace (forms X / Warren truss rhythm across multi-tile walls).
        const hIn = railTop - railBot;
        const wIn = tIn1 - tIn0;
        if (wIn > 0.30 && hIn > 0.30) {
          const sinT = hIn / Math.hypot(wIn, hIn);
          const du = Math.min(0.13, 0.082 / sinT);
          const flipDiag = ((tx + ty + cl.id) & 1) !== 0;
          const b0 = flipDiag ? (tIn1 - du) : tIn0;
          const b1 = flipDiag ? tIn1 : (tIn0 + du);
          const top0 = flipDiag ? tIn0 : (tIn1 - du);
          const top1 = flipDiag ? (tIn0 + du) : tIn1;
          b.quad(pt(b0, railBot, braceIns), pt(b1, railBot, braceIns), pt(top1, railTop, braceIns), pt(top0, railTop, braceIns),
            braceLo, braceLo, braceHi, braceHi, want);
          b.quad(pt(b0, railBot, rec), pt(b0, railBot, braceIns), pt(top0, railTop, braceIns), pt(top0, railTop, rec),
            braceEdgeHi, braceEdgeHi, braceEdgeHi, braceEdgeHi, [-ux * hIn, top0 - b0, -uz * hIn]);
          b.quad(pt(b1, railBot, braceIns), pt(b1, railBot, rec), pt(top1, railTop, rec), pt(top1, railTop, braceIns),
            braceEdgeLo, braceEdgeLo, braceEdgeLo, braceEdgeLo, [ux * hIn, -(top1 - b1), uz * hIn]);
        }
      };

      // Helper for internal vertical step riser wall where a full-height cell overlooks a stepped shelf.
      const emitStepRiser = (ax, az, bx, bz, nx, nz) => {
        const span = Math.hypot(bx - ax, bz - az);
        if (span <= 1e-4) return;
        const ux = (bx - ax) / span;
        const uz = (bz - az) / span;
        const want = [nx, 0, nz];
        const pt = (t, y) => [ax + ux * t, y, az + uz * t];
        const yBot = stepH - 0.04;
        const yTrim0 = yEdge - 0.055;
        b.quad(pt(0, yBot), pt(span, yBot), pt(span, yTrim0), pt(0, yTrim0),
          revealDark, revealDark, frameMid, frameMid, want);
        b.quad(pt(0, yTrim0), pt(span, yTrim0), pt(span, yEdge), pt(0, yEdge),
          strapLo, strapLo, strap, strap, want);
      };

      // Emit exposed outer walls (or internal step risers if tier 0 borders tier 1).
      if (!nS) emitExteriorWall(x0, z1, x1, z1, 0, 1);
      else if (tier === 0 && cellTier[(ty + 1) * w + tx] === 1) emitStepRiser(x0, z1, x1, z1, 0, 1);

      if (!nN) emitExteriorWall(x1, z0, x0, z0, 0, -1);
      else if (tier === 0 && cellTier[(ty - 1) * w + tx] === 1) emitStepRiser(x1, z0, x0, z0, 0, -1);

      if (!nE) emitExteriorWall(x1, z1, x1, z0, 1, 0);
      else if (tier === 0 && cellTier[ty * w + (tx + 1)] === 1) emitStepRiser(x1, z1, x1, z0, 1, 0);

      if (!nW) emitExteriorWall(x0, z0, x0, z1, -1, 0);
      else if (tier === 0 && cellTier[ty * w + (tx - 1)] === 1) emitStepRiser(x0, z0, x0, z1, -1, 0);

      // ---- 2. Unified watertight top chamfer, perimeter rim & recessed timber well ----
      const sameDeck = (nx, ny) => {
        if (!isThin(nx, ny)) return false;
        const nt = cellTier[ny * w + nx];
        return tier === 0 ? nt === 0 : true; // stepped shelf runs flush against adjacent high riser wall
      };
      const bW = !sameDeck(tx - 1, ty);
      const bE = !sameDeck(tx + 1, ty);
      const bN = !sameDeck(tx, ty - 1);
      const bS = !sameDeck(tx, ty + 1);

      const cx0 = x0 + (bW ? chamfer : 0);
      const cx1 = x1 - (bE ? chamfer : 0);
      const cz0 = z0 + (bN ? chamfer : 0);
      const cz1 = z1 - (bS ? chamfer : 0);

      const rx0 = x0 + (bW ? rimW : 0);
      const rx1 = x1 - (bE ? rimW : 0);
      const rz0 = z0 + (bN ? rimW : 0);
      const rz1 = z1 - (bS ? rimW : 0);

      // 45-deg beveled outer chamfer strips (emitted ONLY along rim boundaries).
      if (bS) {
        b.quad([x0, yEdge, z1], [x1, yEdge, z1], [cx1, hRim, cz1], [cx0, hRim, cz1],
          rimChamfer, rimChamfer, rimChamfer, rimChamfer, [0, 1, 1]);
      }
      if (bN) {
        b.quad([x1, yEdge, z0], [x0, yEdge, z0], [cx0, hRim, cz0], [cx1, hRim, cz0],
          rimChamfer, rimChamfer, rimChamfer, rimChamfer, [0, 1, -1]);
      }
      if (bE) {
        b.quad([x1, yEdge, z1], [x1, yEdge, z0], [cx1, hRim, cz0], [cx1, hRim, cz1],
          rimChamfer, rimChamfer, rimChamfer, rimChamfer, [1, 1, 0]);
      }
      if (bW) {
        b.quad([x0, yEdge, z0], [x0, yEdge, z1], [cx0, hRim, cz1], [cx0, hRim, cz0],
          rimChamfer, rimChamfer, rimChamfer, rimChamfer, [-1, 1, 0]);
      }

      // Perimeter top rim frame strips (y = hRim).
      if (bN) flatRect(cx0, cz0, cx1, rz0, hRim, rimTop);
      if (bS) flatRect(cx0, rz1, cx1, cz1, hRim, rimTop);
      if (bW) flatRect(cx0, rz0, rx0, rz1, hRim, rimTop);
      if (bE) flatRect(rx1, rz0, cx1, rz1, hRim, rimTop);

      // Inner recessed well drop walls along rim boundaries.
      if (bN) {
        b.quad([rx0, yWell, rz0], [rx1, yWell, rz0], [rx1, hRim, rz0], [rx0, hRim, rz0],
          recessWall, recessWall, recessWall, recessWall, [0, 0, 1]);
      }
      if (bS) {
        b.quad([rx1, yWell, rz1], [rx0, yWell, rz1], [rx0, hRim, rz1], [rx1, hRim, rz1],
          recessWall, recessWall, recessWall, recessWall, [0, 0, -1]);
      }
      if (bW) {
        b.quad([rx0, yWell, rz1], [rx0, yWell, rz0], [rx0, hRim, rz0], [rx0, hRim, rz1],
          recessWall, recessWall, recessWall, recessWall, [1, 0, 0]);
      }
      if (bE) {
        b.quad([rx1, yWell, rz0], [rx1, yWell, rz1], [rx1, hRim, rz1], [rx1, hRim, rz0],
          recessWall, recessWall, recessWall, recessWall, [-1, 0, 0]);
      }

      // Detect inner concave corners (empty-diagonal L/T corners on any tier, plus stepped-bay corners on tier 0).
      const concNW = !bW && !bN && !sameDeck(tx - 1, ty - 1);
      const concNE = !bE && !bN && !sameDeck(tx + 1, ty - 1);
      const concSW = !bW && !bS && !sameDeck(tx - 1, ty + 1);
      const concSE = !bE && !bS && !sameDeck(tx + 1, ty + 1);
      const gNW = concNW ? (isThin(tx - 1, ty - 1) ? 0 : GAP) : 0;
      const gNE = concNE ? (isThin(tx + 1, ty - 1) ? 0 : GAP) : 0;
      const gSW = concSW ? (isThin(tx - 1, ty + 1) ? 0 : GAP) : 0;
      const gSE = concSE ? (isThin(tx + 1, ty + 1) ? 0 : GAP) : 0;

      // Subdivide [rx0, rx1] x [rz0, rz1] aligned to neighbors' exact rim lines (GAP + rimW for empty diagonals, rimW for stepped).
      const xCuts = [rx0];
      if (concNW || concSW) xCuts.push(x0 + Math.max(gNW, gSW) + rimW);
      if (concNE || concSE) xCuts.push(x1 - Math.max(gNE, gSE) - rimW);
      xCuts.push(rx1);
      const zCuts = [rz0];
      if (concNW || concNE) zCuts.push(z0 + Math.max(gNW, gNE) + rimW);
      if (concSW || concSE) zCuts.push(z1 - Math.max(gSW, gSE) - rimW);
      zCuts.push(rz1);

      // Emit concave-corner return walls, mitered 45-deg chamfers, aligned L-rim caps & drop walls.
      const emitConcaveCorner = (sx, sz, g, px0, pz0, px1, pz1) => {
        const xEdge = sx > 0 ? px1 : px0;
        const zEdge = sz > 0 ? pz1 : pz0;
        const xWall = xEdge - sx * g;
        const zWall = zEdge - sz * g;
        const xCh = xWall - sx * chamfer;
        const zCh = zWall - sz * chamfer;
        const xRim = xWall - sx * rimW;
        const zRim = zWall - sz * rimW;

        // 1. When diagonal is empty (g = GAP), close the two 0.06 m vertical wall & pallet returns meeting at (xWall, zWall).
        if (g > 1e-5) {
          b.quad([xWall, yBase, zWall], [xWall, yBase, zEdge], [xWall, yEdge, zEdge], [xWall, yEdge, zWall],
            frameLo, frameLo, frameHi, frameHi, [sx, 0, 0]);
          b.quad([xWall, 0, zWall], [xWall, 0, zEdge], [xWall, yBase, zEdge], [xWall, yBase, zWall],
            palletBot, palletBot, palletTop, palletTop, [sx, 0, 0]);
          b.quad([xWall, yBase, zWall], [xEdge, yBase, zWall], [xEdge, yEdge, zWall], [xWall, yEdge, zWall],
            frameLo, frameLo, frameHi, frameHi, [0, 0, sz]);
          b.quad([xWall, 0, zWall], [xEdge, 0, zWall], [xEdge, yBase, zWall], [xWall, yBase, zWall],
            palletBot, palletBot, palletTop, palletTop, [0, 0, sz]);
          // Mitered 45-deg chamfer returns meeting neighbors cleanly at xEdge and zEdge.
          b.quad([xWall, yEdge, zWall], [xEdge, yEdge, zWall], [xEdge, hRim, zCh], [xCh, hRim, zCh],
            rimChamfer, rimChamfer, rimChamfer, rimChamfer, [0, 1, sz]);
          b.quad([xWall, yEdge, zWall], [xWall, yEdge, zEdge], [xCh, hRim, zEdge], [xCh, hRim, zCh],
            rimChamfer, rimChamfer, rimChamfer, rimChamfer, [sx, 1, 0]);
        } else {
          // Stepped-bay concave corner (g === 0): two mitered triangles close the 45-deg chamfer ends cleanly.
          b.tri([xEdge, yEdge, zEdge], [xEdge, hRim, zCh], [xCh, hRim, zCh],
            rimChamfer, rimChamfer, rimChamfer, [0, 1, sz]);
          b.tri([xEdge, yEdge, zEdge], [xCh, hRim, zEdge], [xCh, hRim, zCh],
            rimChamfer, rimChamfer, rimChamfer, [sx, 1, 0]);
        }

        // 2. Flat L-shaped concave rim cap at y = hRim meeting neighbors' rims flush.
        flatRect(Math.min(xRim, xCh), Math.min(zRim, zEdge), Math.max(xRim, xCh), Math.max(zRim, zEdge), hRim, rimTop);
        flatRect(Math.min(xCh, xEdge), Math.min(zRim, zCh), Math.max(xCh, xEdge), Math.max(zRim, zCh), hRim, rimTop);

        // 3. Inner recessed well drop walls facing the well.
        b.quad([xRim, yWell, zRim], [xRim, yWell, zEdge], [xRim, hRim, zEdge], [xRim, hRim, zRim],
          recessWall, recessWall, recessWall, recessWall, [-sx, 0, 0]);
        b.quad([xRim, yWell, zRim], [xEdge, yWell, zRim], [xEdge, hRim, zRim], [xRim, hRim, zRim],
          recessWall, recessWall, recessWall, recessWall, [0, 0, -sz]);

        // 4. Fill any extra well sliver if an opposite corner on the same side had a larger g (e.g. GAP vs 0).
        const xFar = sx > 0 ? px0 : px1;
        const zFar = sz > 0 ? pz0 : pz1;
        if (Math.abs(xRim - xFar) > 1e-5) {
          emitWellPatch(Math.min(xFar, xRim), pz0, Math.max(xFar, xRim), pz1);
        }
        if (Math.abs(zRim - zFar) > 1e-5) {
          emitWellPatch(Math.min(xRim, xEdge), Math.min(zFar, zRim), Math.max(xRim, xEdge), Math.max(zFar, zRim));
        }
      };

      // Emit concave-corner rim squares + drop walls, and recessed well floor patches with plank seams.
      const southAmberRow = tier === 0 && alongX && bS;
      const eastAmberCol = tier === 0 && !alongX && bE;
      const emitWellPatch = (px0, pz0, px1, pz1) => {
        if (px1 - px0 <= 1e-5 || pz1 - pz0 <= 1e-5) return;
        if (tier === 1) {
          flatRect(px0, pz0, px1, pz1, yWell, revealDark);
          return;
        }
        // Orient dark plank seams along the cluster's long axis (2 crisp seams per tile).
        if (alongX) {
          const bands = [
            [ty + 0.34, ty + 0.354, seamDark],
            [ty + 0.65, ty + 0.664, seamDark],
          ];
          if (southAmberRow) bands.push([z1 - rimW - 0.11, z1 - rimW - 0.025, stripe]);
          bands.sort((a, c) => a[0] - c[0]);
          let cur = pz0;
          for (let k = 0; k < bands.length; k++) {
            const [s0, s1, col] = bands[k];
            const a0 = Math.max(cur, s0);
            const a1 = Math.min(pz1, s1);
            if (a0 > cur) flatRect(px0, cur, px1, Math.min(pz1, a0), yWell, recessWell);
            if (a1 > a0) flatRect(px0, a0, px1, a1, yWell, col);
            if (a1 > cur) cur = a1;
          }
          if (cur < pz1) flatRect(px0, cur, px1, pz1, yWell, recessWell);
        } else {
          const bands = [
            [tx + 0.34, tx + 0.354, seamDark],
            [tx + 0.65, tx + 0.664, seamDark],
          ];
          if (eastAmberCol) bands.push([x1 - rimW - 0.11, x1 - rimW - 0.025, stripe]);
          bands.sort((a, c) => a[0] - c[0]);
          let cur = px0;
          for (let k = 0; k < bands.length; k++) {
            const [s0, s1, col] = bands[k];
            const a0 = Math.max(cur, s0);
            const a1 = Math.min(px1, s1);
            if (a0 > cur) flatRect(cur, pz0, Math.min(px1, a0), pz1, yWell, recessWell);
            if (a1 > a0) flatRect(a0, pz0, a1, pz1, yWell, col);
            if (a1 > cur) cur = a1;
          }
          if (cur < px1) flatRect(cur, pz0, px1, pz1, yWell, recessWell);
        }
      };

      for (let ix = 0; ix < xCuts.length - 1; ix++) {
        const px0 = xCuts[ix];
        const px1 = xCuts[ix + 1];
        if (px1 - px0 <= 1e-5) continue;
        for (let iz = 0; iz < zCuts.length - 1; iz++) {
          const pz0 = zCuts[iz];
          const pz1 = zCuts[iz + 1];
          if (pz1 - pz0 <= 1e-5) continue;
          const isNW = concNW && ix === 0 && iz === 0;
          const isNE = concNE && ix === xCuts.length - 2 && iz === 0;
          const isSW = concSW && ix === 0 && iz === zCuts.length - 2;
          const isSE = concSE && ix === xCuts.length - 2 && iz === zCuts.length - 2;
          if (isNW) emitConcaveCorner(-1, -1, gNW, px0, pz0, px1, pz1);
          else if (isNE) emitConcaveCorner(1, -1, gNE, px0, pz0, px1, pz1);
          else if (isSW) emitConcaveCorner(-1, 1, gSW, px0, pz0, px1, pz1);
          else if (isSE) emitConcaveCorner(1, 1, gSE, px0, pz0, px1, pz1);
          else emitWellPatch(px0, pz0, px1, pz1);
        }
      }

      // ---- 3. Outer convex corner iron L-cleats (tier 0 only; top exact y = height <= THIN_H) ----
      if (tier === 0) {
        const yCl0 = hRim;
        const yCl1 = height; // exact THIN_H ceiling
        const cleatLo = strapLo;
        const emitCornerCleat = (sx, sz) => {
          const xOut = sx < 0 ? (cx0 + 0.004) : (cx1 - 0.004);
          const xIn = sx < 0 ? (rx0 - 0.004) : (rx1 + 0.004);
          const xArm = sx < 0 ? (xOut + 0.14) : (xOut - 0.14);
          const zOut = sz < 0 ? (cz0 + 0.004) : (cz1 - 0.004);
          const zIn = sz < 0 ? (rz0 - 0.004) : (rz1 + 0.004);
          const zArm = sz < 0 ? (zOut + 0.14) : (zOut - 0.14);
          const xa0 = Math.min(xOut, xArm), xa1 = Math.max(xOut, xArm);
          const xb0 = Math.min(xOut, xIn), xb1 = Math.max(xOut, xIn);
          const za0 = Math.min(zOut, zIn), za1 = Math.max(zOut, zIn);
          const zb0 = Math.min(zIn, zArm), zb1 = Math.max(zIn, zArm);
          b.box(xa0, yCl0, za0, xa1, yCl1, za1, strapTop, strap, 0.75);
          b.box(xb0, yCl0, zb0, xb1, yCl1, zb1, strapTop, cleatLo, 0.75);
        };
        if (bW && bN) emitCornerCleat(-1, -1);
        if (bE && bN) emitCornerCleat(1, -1);
        if (bW && bS) emitCornerCleat(-1, 1);
        if (bE && bS) emitCornerCleat(1, 1);
      }

      // ---- 4. Stepped loading shelf slatted deck & strapped military supply half-crate (tier 1) ----
      if (tier === 1) {
        const sx0 = rx0 + 0.04;
        const sx1 = rx1 - 0.04;
        const sz0 = rz0 + 0.04;
        const sz1 = rz1 - 0.04;
        // 3 slatted pallet deck planks sitting in the recessed shelf.
        const ySlat1 = yWell + 0.016;
        for (let k = 0; k < 3; k++) {
          const frac = (k + 0.5) / 3;
          const pz = sz0 + (sz1 - sz0) * frac;
          b.box(sx0, yWell, pz - 0.085, sx1, ySlat1, pz + 0.085, panelWood, revealMid, 0.65);
        }
        // Compact strapped olive-drab supply half-crate nestled on the slatted shelf (y <= THIN_H - 0.06).
        const mcx = (sx0 + sx1) * 0.5 + ((cl.hash & 2) ? 0.03 : -0.03);
        const mcz = (sz0 + sz1) * 0.5 + ((cl.hash & 4) ? 0.02 : -0.02);
        const hwX = Math.min(0.27, (sx1 - sx0) * 0.37);
        const hwZ = Math.min(0.22, (sz1 - sz0) * 0.35);
        const yCase0 = ySlat1;
        const yCase1 = Math.min(height - 0.06, yCase0 + 0.175);
        const cBody = tintOf(supplyOlive, 1.0, tint);
        const cLid = tintOf(supplyLid, 1.0, tint);
        const cBand = tintOf(supplyBand, 1.0, tint);
        b.box(mcx - hwX, yCase0, mcz - hwZ, mcx + hwX, yCase1 - 0.025, mcz + hwZ, cBody, cBody, 0.55);
        b.box(mcx - hwX - 0.01, yCase1 - 0.025, mcz - hwZ - 0.01, mcx + hwX + 0.01, yCase1, mcz + hwZ + 0.01, cLid, cBody, 0.72);
        // Twin steel lashing straps & brushed-steel latch clasps across the half-crate.
        for (const sgn of [-1, 1]) {
          const px = mcx + sgn * hwX * 0.48;
          b.box(px - 0.022, yCase0, mcz - hwZ - 0.014, px + 0.022, yCase1 + 0.008, mcz + hwZ + 0.014, strapTop, strap, 0.72);
          b.box(px - 0.026, yCase1 + 0.004, mcz - 0.032, px + 0.026, yCase1 + 0.014, mcz + 0.032, buckleCol, strapTop, 0.8);
        }
        // Restrained sand/amber cargo stencil strip on the lid.
        b.box(mcx - hwX * 0.32, yCase1, mcz - 0.032, mcx + hwX * 0.32, yCase1 + 0.005, mcz + 0.032, cBand, cBand, 0.85);
      }
    }

    // ---- 5. Continuous multi-tile steel lashing straps & ratchet cam-lock buckles on tier-0 deck ----
    // Run straps perpendicular to the cluster's long axis across each continuous high-deck strip.
    const hRim0 = height - cleatLip;
    const yWell0 = hRim0 - recessD;
    const yStrapTop = height - 0.004;
    const yBuckleTop = height - 0.001;
    const strapHalfW = 0.028;

    const emitStrapSpanX = (zPos, txa, txb, tint) => {
      const tyRow = Math.floor(zPos);
      const gapL = isThin(txa - 1, tyRow) ? 0 : GAP;
      const gapR = isThin(txb + 1, tyRow) ? 0 : GAP;
      const bL = !(isThin(txa - 1, tyRow) && cellTier[tyRow * w + txa - 1] === 0);
      const bR = !(isThin(txb + 1, tyRow) && cellTier[tyRow * w + txb + 1] === 0);
      const xStart = txa + gapL + (bL ? chamfer : 0);
      const xEnd = txb + 1 - gapR - (bR ? chamfer : 0);
      const xWell0 = txa + gapL + (bL ? rimW : 0);
      const xWell1 = txb + 1 - gapR - (bR ? rimW : 0);
      if (xWell1 - xWell0 < 0.25) return;
      const st = tintOf(strapBase, 1.0, tint);
      const stTop = tintOf(strapTopBase, 1.0, tint);
      const bk = tintOf(buckleBase, 1.0, tint);
      // Well run + vertical inner drop-wall wraps + top rim wraps.
      b.box(xWell0, yWell0, zPos - strapHalfW, xWell1, yWell0 + 0.022, zPos + strapHalfW, stTop, st, 0.72);
      if (xWell0 > xStart + 0.005) {
        b.box(xStart, hRim0, zPos - strapHalfW, xWell0, yStrapTop, zPos + strapHalfW, stTop, st, 0.78);
        b.box(xWell0, yWell0 + 0.022, zPos - strapHalfW, xWell0 + 0.014, hRim0, zPos + strapHalfW, stTop, st, 0.68);
      }
      if (xEnd > xWell1 + 0.005) {
        b.box(xWell1, hRim0, zPos - strapHalfW, xEnd, yStrapTop, zPos + strapHalfW, stTop, st, 0.78);
        b.box(xWell1 - 0.014, yWell0 + 0.022, zPos - strapHalfW, xWell1, hRim0, zPos + strapHalfW, stTop, st, 0.68);
      }
      const midX = (xWell0 + xWell1) * 0.5;
      const yBk1 = Math.min(yBuckleTop, yWell0 + 0.042);
      b.box(midX - 0.055, yWell0 + 0.018, zPos - 0.044, midX + 0.055, yBk1, zPos + 0.044, bk, stTop, 0.75);
    };

    const emitStrapSpanZ = (xPos, tya, tyb, tint) => {
      const txCol = Math.floor(xPos);
      const gapN = isThin(txCol, tya - 1) ? 0 : GAP;
      const gapS = isThin(txCol, tyb + 1) ? 0 : GAP;
      const bN = !(isThin(txCol, tya - 1) && cellTier[(tya - 1) * w + txCol] === 0);
      const bS = !(isThin(txCol, tyb + 1) && cellTier[(tyb + 1) * w + txCol] === 0);
      const zStart = tya + gapN + (bN ? chamfer : 0);
      const zEnd = tyb + 1 - gapS - (bS ? chamfer : 0);
      const zWell0 = tya + gapN + (bN ? rimW : 0);
      const zWell1 = tyb + 1 - gapS - (bS ? rimW : 0);
      if (zWell1 - zWell0 < 0.25) return;
      const st = tintOf(strapBase, 1.0, tint);
      const stTop = tintOf(strapTopBase, 1.0, tint);
      const bk = tintOf(buckleBase, 1.0, tint);
      b.box(xPos - strapHalfW, yWell0, zWell0, xPos + strapHalfW, yWell0 + 0.022, zWell1, stTop, st, 0.72);
      if (zWell0 > zStart + 0.005) {
        b.box(xPos - strapHalfW, hRim0, zStart, xPos + strapHalfW, yStrapTop, zWell0, stTop, st, 0.78);
        b.box(xPos - strapHalfW, yWell0 + 0.022, zWell0, xPos + strapHalfW, hRim0, zWell0 + 0.014, stTop, st, 0.68);
      }
      if (zEnd > zWell1 + 0.005) {
        b.box(xPos - strapHalfW, hRim0, zWell1, xPos + strapHalfW, yStrapTop, zEnd, stTop, st, 0.78);
        b.box(xPos - strapHalfW, yWell0 + 0.022, zWell1 - 0.014, xPos + strapHalfW, hRim0, zWell1, stTop, st, 0.68);
      }
      const midZ = (zWell0 + zWell1) * 0.5;
      const yBk1 = Math.min(yBuckleTop, yWell0 + 0.042);
      b.box(xPos - 0.044, yWell0 + 0.018, midZ - 0.055, xPos + 0.044, yBk1, midZ + 0.055, bk, stTop, 0.75);
    };

    const pickStrapCoords = (a0, a1) => {
      // Place every strap strictly at a cell center (k + 0.5) so straps & buckles (±0.044 m)
      // never straddle an integer tile boundary or cantilever over a stepped shelf / notch.
      const span = a1 - a0;
      if (span <= 1) return [a0 + 0.5];
      if (span === 2) return [a0 + 0.5, a0 + 1.5];
      if (span === 3) return [a0 + 0.5, a1 - 0.5];
      return [a0 + 0.5, a0 + (span >> 1) + 0.5, a1 - 0.5];
    };

    if (alongX) {
      const xs = pickStrapCoords(cl.x0, cl.x1);
      for (let si = 0; si < xs.length; si++) {
        const xPos = xs[si];
        const txCol = Math.min(cl.x1 - 1, Math.max(cl.x0, Math.floor(xPos)));
        // Find contiguous tier-0 Y runs in this column belonging to this cluster.
        let ty = cl.y0;
        while (ty < cl.y1) {
          if (cellCluster[ty * w + txCol] === cl.id && cellTier[ty * w + txCol] === 0) {
            const tya = ty;
            while (ty + 1 < cl.y1 && cellCluster[(ty + 1) * w + txCol] === cl.id && cellTier[(ty + 1) * w + txCol] === 0) {
              ty++;
            }
            const repIdx = Math.floor((tya + ty) * 0.5) * w + txCol;
            emitStrapSpanZ(xPos, tya, ty, cellTint.get(repIdx));
          }
          ty++;
        }
      }
    } else {
      const zs = pickStrapCoords(cl.y0, cl.y1);
      for (let si = 0; si < zs.length; si++) {
        const zPos = zs[si];
        const tyRow = Math.min(cl.y1 - 1, Math.max(cl.y0, Math.floor(zPos)));
        let tx = cl.x0;
        while (tx < cl.x1) {
          if (cellCluster[tyRow * w + tx] === cl.id && cellTier[tyRow * w + tx] === 0) {
            const txa = tx;
            while (tx + 1 < cl.x1 && cellCluster[tyRow * w + tx + 1] === cl.id && cellTier[tyRow * w + tx + 1] === 0) {
              tx++;
            }
            const repIdx = tyRow * w + Math.floor((txa + tx) * 0.5);
            emitStrapSpanX(zPos, txa, tx, cellTint.get(repIdx));
          }
          tx++;
        }
      }
    }
  }

  const geometry = b.build();
  const posArr = geometry.attributes.position.array;
  let maxY = 0;
  for (let i = 1; i < posArr.length; i += 3) {
    if (posArr[i] > maxY) maxY = posArr[i];
  }
  return {
    geometry,
    stats: {
      clusters: clusters.length,
      tiles: totalTiles,
      steppedCells,
      tris: geometry.attributes.position.count / 3,
      maxY,
    },
  };
}

/**
 * Jersey barrier, exactly one tile long (so runs connect cleanly along x), built via
 * GeoBuilder (<= 180 tris, 0 extra draw calls):
 *   - Twin bottom forklift/drainage scupper notches with dark AO recesses;
 *   - Beveled precast end-cap joint grooves at x = +/-0.47..0.50;
 *   - Twin recessed top lifting pockets with 3D dark steel rebar U-arch lifting loops;
 *   - Crisp alternating weathered-ochre and dark charcoal hazard reflector blocks.
 */
export function createJerseyGeometry(height) {
  const b = new GeoBuilder(0.7);
  const xHalf = 0.5;
  const xGroove = 0.47;
  const zBase = 0.38;
  const zMid = 0.24;
  const zTop = 0.17;
  const zCrest = 0.125;
  const yFoot = 0.12;
  const yMid = 0.34;
  const yBevel = height - 0.036;
  const zAt = (y) => zMid + (zTop - zMid) * ((y - yMid) / (yBevel - yMid));
  const zSkirtAt = (y) => zBase + (zMid - zBase) * ((y - yFoot) / (yMid - yFoot));
  const up = [0, 1, 0];

  // Linear vertex colors strictly < 0.60 (zero accidental bloom).
  const base = new THREE.Color(PALETTE.coverConcrete);
  const cTop = base.clone().multiplyScalar(1.42);
  const cBevel = base.clone().multiplyScalar(1.28);
  const cHi = base.clone().multiplyScalar(1.12);
  const cMid = base.clone().multiplyScalar(0.95);
  const cFoot = base.clone().multiplyScalar(0.72);
  const cBot = base.clone().multiplyScalar(0.42);
  const cScupperWall = base.clone().multiplyScalar(0.28);
  const cScupperFloor = base.clone().multiplyScalar(0.22);
  const cJointSide = base.clone().multiplyScalar(0.52);
  const cJointTop = base.clone().multiplyScalar(0.62);
  const cEndCap = base.clone().multiplyScalar(0.68);
  const cEndBot = base.clone().multiplyScalar(0.40);
  const cPocketFloor = base.clone().multiplyScalar(0.32);
  const cPocketWall = base.clone().multiplyScalar(0.48);
  const cTieWall = base.clone().multiplyScalar(0.34);
  const cTieNut = new THREE.Color(0x6c7684);
  const cOchre = new THREE.Color(0xb8842e); // linear 0.479 < 0.60
  const cCharcoal = new THREE.Color(0x252931);
  const cRebarSide = new THREE.Color(0x4a525e);
  const cRebarTop = new THREE.Color(0x626b78);
  const cYokeSide = new THREE.Color(0x454e5a);
  const cYokeTop = new THREE.Color(0x76808e);
  const cPinTop = new THREE.Color(0x8d97a6); // linear 0.381 < 0.60

  const flatRect = (x0, z0, x1, z1, y, col) => b.quad(
    [x0, y, z0], [x1, y, z0], [x1, y, z1], [x0, y, z1], col, col, col, col, up,
  );

  // 1. Lower vertical foot (y in [0, yFoot]) split around 2 recessed forklift/drainage scuppers.
  const footSegs = [[-xHalf, -0.26], [-0.12, 0.12], [0.26, xHalf]];
  for (const [xa, xb] of footSegs) {
    b.quad([xa, 0, zBase], [xb, 0, zBase], [xb, yFoot, zBase], [xa, yFoot, zBase],
      cBot, cBot, cFoot, cFoot, [0, 0, 1]);
    b.quad([xb, 0, -zBase], [xa, 0, -zBase], [xa, yFoot, -zBase], [xb, yFoot, -zBase],
      cBot, cBot, cFoot, cFoot, [0, 0, -1]);
  }
  const notches = [[-0.26, -0.12], [0.12, 0.26]];
  for (const [nx0, nx1] of notches) {
    b.quad([nx0, 0, -zBase], [nx0, 0, zBase], [nx0, yFoot, zBase], [nx0, yFoot, -zBase],
      cScupperFloor, cScupperFloor, cScupperWall, cScupperWall, [1, 0, 0]);
    b.quad([nx1, 0, zBase], [nx1, 0, -zBase], [nx1, yFoot, -zBase], [nx1, yFoot, zBase],
      cScupperFloor, cScupperFloor, cScupperWall, cScupperWall, [-1, 0, 0]);
    flatRect(nx0, -zBase, nx1, zBase, 0.004, cScupperFloor);
  }

  // 2. Angled mid-skirt (yFoot..yMid) with 5 slanted ochre/charcoal hazard chevrons aimed at the 48-deg camera,
  //    plus upper flanks (yMid..yBevel) with twin chamfered form-tie bolt pockets + 45-deg beveled top spine.
  const yCh0 = 0.15;
  const yCh1 = 0.32;
  const zCh0 = zSkirtAt(yCh0);
  const zCh1 = zSkirtAt(yCh1);
  const slant = 0.065;
  const chXs = [-0.34, -0.204, -0.068, 0.068, 0.204, 0.34];
  const yTie0 = 0.54;
  const yTie1 = 0.62;
  const zTie0 = zAt(yTie0);
  const zTie1 = zAt(yTie1);
  const tieHalfW = 0.042;
  const tieIn = 0.014;
  for (const sgn of [1, -1]) {
    const wantLo = [0, 0.54, sgn * 0.84];
    const wantHi = [0, 0.12, sgn];
    const wantBev = [0, 1, sgn];
    // Thin lower/upper concrete strips framing the chevron skirt band cleanly (zero z-fighting).
    b.quad([-xGroove, yFoot, sgn * zBase], [xGroove, yFoot, sgn * zBase],
      [xGroove, yCh0, sgn * zCh0], [-xGroove, yCh0, sgn * zCh0], cFoot, cFoot, cFoot, cFoot, wantLo);
    b.quad([-xGroove, yCh1, sgn * zCh1], [xGroove, yCh1, sgn * zCh1],
      [xGroove, yMid, sgn * zMid], [-xGroove, yMid, sgn * zMid], cMid, cMid, cMid, cMid, wantLo);
    // Left & right concrete trapezoids flanking the slanted chevron bar.
    b.quad([-xGroove, yCh0, sgn * zCh0], [chXs[0], yCh0, sgn * zCh0],
      [chXs[0] + slant, yCh1, sgn * zCh1], [-xGroove, yCh1, sgn * zCh1], cFoot, cFoot, cMid, cMid, wantLo);
    b.quad([chXs[5], yCh0, sgn * zCh0], [xGroove, yCh0, sgn * zCh0],
      [xGroove, yCh1, sgn * zCh1], [chXs[5] + slant, yCh1, sgn * zCh1], cFoot, cFoot, cMid, cMid, wantLo);
    // 5 slanted parallelogram hazard chevrons (3 ochre, 2 charcoal).
    for (let k = 0; k < 5; k++) {
      const col = (k & 1) === 0 ? cOchre : cCharcoal;
      const x0 = chXs[k], x1 = chXs[k + 1];
      b.quad([x0, yCh0, sgn * zCh0], [x1, yCh0, sgn * zCh0],
        [x1 + slant, yCh1, sgn * zCh1], [x0 + slant, yCh1, sgn * zCh1], col, col, col, col, wantLo);
    }

    // Upper flank below and above the form-tie strip.
    b.quad([-xGroove, yMid, sgn * zMid], [xGroove, yMid, sgn * zMid],
      [xGroove, yTie0, sgn * zTie0], [-xGroove, yTie0, sgn * zTie0], cMid, cMid, cHi, cHi, wantHi);
    b.quad([-xGroove, yTie1, sgn * zTie1], [xGroove, yTie1, sgn * zTie1],
      [xGroove, yBevel, sgn * zTop], [-xGroove, yBevel, sgn * zTop], cHi, cHi, cHi, cHi, wantHi);
    // Concrete segments between the 2 recessed form-tie pockets (x = +/-0.26).
    for (const [xa, xb] of [[-xGroove, -0.26 - tieHalfW], [-0.26 + tieHalfW, 0.26 - tieHalfW], [0.26 + tieHalfW, xGroove]]) {
      b.quad([xa, yTie0, sgn * zTie0], [xb, yTie0, sgn * zTie0],
        [xb, yTie1, sgn * zTie1], [xa, yTie1, sgn * zTie1], cHi, cHi, cHi, cHi, wantHi);
    }
    for (const txP of [-0.26, 0.26]) {
      const xa = txP - tieHalfW, xb = txP + tieHalfW;
      const za0 = sgn * (zTie0 - tieIn);
      const za1 = sgn * (zTie1 - tieIn);
      // Dark recessed form-tie backplate (with recessed steel nut tint) + 2 vertical cheek walls + top/bottom soffits.
      b.quad([xa, yTie0, za0], [xb, yTie0, za0], [xb, yTie1, za1], [xa, yTie1, za1],
        cTieNut, cTieNut, cTieNut, cTieNut, wantHi);
      b.quad([xa, yTie0, sgn * zTie0], [xb, yTie0, sgn * zTie0], [xb, yTie0, za0], [xa, yTie0, za0],
        cTieWall, cTieWall, cTieWall, cTieWall, up);
      b.quad([xa, yTie1, za1], [xb, yTie1, za1], [xb, yTie1, sgn * zTie1], [xa, yTie1, sgn * zTie1],
        cTieWall, cTieWall, cTieWall, cTieWall, [0, -1, 0]);
      b.quad([xa, yTie0, sgn * zTie0], [xa, yTie0, za0], [xa, yTie1, za1], [xa, yTie1, sgn * zTie1],
        cTieWall, cTieWall, cTieWall, cTieWall, [1, 0, 0]);
      b.quad([xb, yTie0, za0], [xb, yTie0, sgn * zTie0], [xb, yTie1, sgn * zTie1], [xb, yTie1, za1],
        cTieWall, cTieWall, cTieWall, cTieWall, [-1, 0, 0]);
    }

    // Sculpted 45-degree beveled top spine (yBevel..height, zTop..zCrest).
    b.quad([-xGroove, yBevel, sgn * zTop], [xGroove, yBevel, sgn * zTop],
      [xGroove, height, sgn * zCrest], [-xGroove, height, sgn * zCrest],
      cBevel, cBevel, cTop, cTop, wantBev);
  }

  // 3. Top flat concrete crest framed cleanly around twin recessed lifting pockets (x = +/-0.26).
  const pHalfX = 0.07;
  const pHalfZ = 0.058;
  const yPocket = height - 0.04;
  flatRect(-xGroove, -zCrest, xGroove, -pHalfZ, height, cTop);
  flatRect(-xGroove, pHalfZ, xGroove, zCrest, height, cTop);
  flatRect(-xGroove, -pHalfZ, -0.26 - pHalfX, pHalfZ, height, cTop);
  flatRect(-0.26 + pHalfX, -pHalfZ, 0.26 - pHalfX, pHalfZ, height, cTop);
  flatRect(0.26 + pHalfX, -pHalfZ, xGroove, pHalfZ, height, cTop);

  // Helper: 4-face vertical steel rebar post (omits top/bottom caps buried in arch & pocket).
  const rebarPost = (x0, y0, z0, x1, y1, z1) => {
    const lo = cRebarSide.clone().multiplyScalar(0.68);
    b.quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], lo, lo, cRebarSide, cRebarSide, [0, 0, 1]);
    b.quad([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], lo, lo, cRebarSide, cRebarSide, [0, 0, -1]);
    b.quad([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], lo, lo, cRebarSide, cRebarSide, [1, 0, 0]);
    b.quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], lo, lo, cRebarSide, cRebarSide, [-1, 0, 0]);
  };

  for (const px of [-0.26, 0.26]) {
    const px0 = px - pHalfX, px1 = px + pHalfX;
    flatRect(px0, -pHalfZ, px1, pHalfZ, yPocket, cPocketFloor);
    b.quad([px0, yPocket, -pHalfZ], [px1, yPocket, -pHalfZ], [px1, height, -pHalfZ], [px0, height, -pHalfZ],
      cPocketFloor, cPocketFloor, cPocketWall, cPocketWall, [0, 0, 1]);
    b.quad([px1, yPocket, pHalfZ], [px0, yPocket, pHalfZ], [px0, height, pHalfZ], [px1, height, pHalfZ],
      cPocketFloor, cPocketFloor, cPocketWall, cPocketWall, [0, 0, -1]);
    b.quad([px0, yPocket, pHalfZ], [px0, yPocket, -pHalfZ], [px0, height, -pHalfZ], [px0, height, pHalfZ],
      cPocketFloor, cPocketFloor, cPocketWall, cPocketWall, [1, 0, 0]);
    b.quad([px1, yPocket, -pHalfZ], [px1, yPocket, pHalfZ], [px1, height, pHalfZ], [px1, height, -pHalfZ],
      cPocketFloor, cPocketFloor, cPocketWall, cPocketWall, [-1, 0, 0]);

    const rBar = 0.011;
    const archSpan = 0.044;
    const yArch0 = height - 0.008;
    const yArch1 = height + 0.012;
    b.box(px - archSpan, yArch0, -rBar, px + archSpan, yArch1, rBar, cRebarTop, cRebarSide, 0.72);
    rebarPost(px - archSpan, yPocket, -rBar, px - archSpan + rBar * 1.6, yArch0, rBar);
    rebarPost(px + archSpan - rBar * 1.6, yPocket, -rBar, px + archSpan, yArch0, rBar);
  }

  // 4. Beveled precast end-cap joint grooves (x = +/-0.47..0.50), watertight end caps, and steel pin-and-loop couplers.
  const gIn = 0.022;
  const yEndTop = height - gIn;
  const zEndCrest = zCrest - gIn * 0.6;
  const zEndTop = zTop - gIn;
  const zEndMid = zMid - gIn;
  for (const sgn of [1, -1]) {
    const xi = sgn * xGroove;
    const xo = sgn * xHalf;
    const wX = [sgn, 0, 0];
    b.quad([xi, yFoot, zBase], [xo, yFoot, zBase], [xo, yMid, zEndMid], [xi, yMid, zMid],
      cJointSide, cJointSide, cJointSide, cJointSide, [sgn, 0.35, 1]);
    b.quad([xi, yMid, zMid], [xo, yMid, zEndMid], [xo, yBevel, zEndTop], [xi, yBevel, zTop],
      cJointSide, cJointSide, cJointSide, cJointSide, [sgn, 0.2, 1]);
    b.quad([xi, height, zCrest], [xo, yEndTop, zEndCrest], [xo, yEndTop, -zEndCrest], [xi, height, -zCrest],
      cJointTop, cJointSide, cJointSide, cJointTop, [sgn, 1, 0]);
    b.quad([xi, yBevel, -zTop], [xo, yBevel, -zEndTop], [xo, yMid, -zEndMid], [xi, yMid, -zMid],
      cJointSide, cJointSide, cJointSide, cJointSide, [sgn, 0.2, -1]);
    b.quad([xi, yMid, -zMid], [xo, yMid, -zEndMid], [xo, yFoot, -zBase], [xi, yFoot, -zBase],
      cJointSide, cJointSide, cJointSide, cJointSide, [sgn, 0.35, -1]);
    // End-cap flat polygon at x = +/-0.50 (3 quads).
    b.quad([xo, 0, -zBase], [xo, 0, zBase], [xo, yFoot, zBase], [xo, yFoot, -zBase],
      cEndBot, cEndBot, cEndCap, cEndCap, wX);
    b.quad([xo, yFoot, -zBase], [xo, yFoot, zBase], [xo, yMid, zEndMid], [xo, yMid, -zEndMid],
      cEndCap, cEndCap, cEndCap, cEndCap, wX);
    b.quad([xo, yMid, -zEndMid], [xo, yMid, zEndMid], [xo, yEndTop, zEndCrest], [xo, yEndTop, -zEndCrest],
      cEndCap, cEndCap, cEndCap, cEndCap, wX);
    // Interlocking steel coupling yoke + vertical drop-pin head seated inside the end groove (within [-0.50, 0.50]).
    const cx0 = Math.min(sgn * 0.472, xo);
    const cx1 = Math.max(sgn * 0.472, xo);
    b.box(cx0, 0.46, -0.044, cx1, 0.62, 0.044, cYokeTop, cYokeSide, 0.72);
    const px0 = Math.min(sgn * 0.476, sgn * 0.498);
    const px1 = Math.max(sgn * 0.476, sgn * 0.498);
    b.box(px0, 0.62, -0.022, px1, 0.652, 0.022, cPinTop, cYokeTop, 0.80);
  }

  return b.build();
}

/**
 * Isolated low cover: two stacked military tactical field cases (hard, waist-high cover).
 * All vertex colors stay strictly below 0.45 linear (zero bloom, no objective amber).
 */
export function createCrateStackGeometry(height) {
  const b = new GeoBuilder(1);

  // Palette: deep olive drab polymer body, brushed-steel hardware, crisp sand/khaki stencil.
  // All colors stay strictly < 0.45 linear so bloom never triggers on any GPU tier.
  const body = new THREE.Color(0x4f564a);
  const bodyLo = body.clone().multiplyScalar(0.48);
  const bodyUpperLo = body.clone().multiplyScalar(0.54);
  const topRim = new THREE.Color(0x6c7366);
  const topChamfer = new THREE.Color(0x7c8475);
  const well = new THREE.Color(0x363b33);
  const wellWall = well.clone().multiplyScalar(0.72);
  const hwSide = new THREE.Color(0x3d444e);
  const hwTop = new THREE.Color(0x6c7584);
  const hwBright = new THREE.Color(0x96a0ad); // linear max 0.418 < 0.45
  const pocketDark = new THREE.Color(0x23262b);
  const stencil = new THREE.Color(0xa89f7c); // linear max 0.391 < 0.45
  const stencilSide = stencil.clone().multiplyScalar(0.74);

  const up = [0, 1, 0];
  const flatRect = (x0, z0, x1, z1, y, col) => b.quad(
    [x0, y, z0], [x1, y, z0], [x1, y, z1], [x0, y, z1], col, col, col, col, up,
  );

  // Helper: beveled rectangular case with chamfered perimeter rim and recessed lid well.
  const addCaseShell = (x0, z0, x1, z1, yBot, yTop, ch, inset, drop, loCol) => {
    const yEdge = yTop - ch;
    const yWell = yTop - drop;
    const x0In = x0 + ch, x1In = x1 - ch;
    const z0In = z0 + ch, z1In = z1 - ch;
    const wx0 = x0 + inset, wx1 = x1 - inset;
    const wz0 = z0 + inset, wz1 = z1 - inset;

    // 4 outer walls (yBot..yEdge) with base AO.
    b.quad([x0, yBot, z1], [x1, yBot, z1], [x1, yEdge, z1], [x0, yEdge, z1], loCol, loCol, body, body, [0, 0, 1]);
    b.quad([x1, yBot, z0], [x0, yBot, z0], [x0, yEdge, z0], [x1, yEdge, z0], loCol, loCol, body, body, [0, 0, -1]);
    b.quad([x1, yBot, z1], [x1, yBot, z0], [x1, yEdge, z0], [x1, yEdge, z1], loCol, loCol, body, body, [1, 0, 0]);
    b.quad([x0, yBot, z0], [x0, yBot, z1], [x0, yEdge, z1], [x0, yEdge, z0], loCol, loCol, body, body, [-1, 0, 0]);

    // 4 x 45-degree beveled top chamfer strips (yEdge..yTop).
    b.quad([x0, yEdge, z1], [x1, yEdge, z1], [x1In, yTop, z1In], [x0In, yTop, z1In],
      topChamfer, topChamfer, topChamfer, topChamfer, [0, 1, 1]);
    b.quad([x1, yEdge, z0], [x0, yEdge, z0], [x0In, yTop, z0In], [x1In, yTop, z0In],
      topChamfer, topChamfer, topChamfer, topChamfer, [0, 1, -1]);
    b.quad([x1, yEdge, z1], [x1, yEdge, z0], [x1In, yTop, z0In], [x1In, yTop, z1In],
      topChamfer, topChamfer, topChamfer, topChamfer, [1, 1, 0]);
    b.quad([x0, yEdge, z0], [x0, yEdge, z1], [x0In, yTop, z1In], [x0In, yTop, z0In],
      topChamfer, topChamfer, topChamfer, topChamfer, [-1, 1, 0]);

    // 4 flat top perimeter rim strips (y = yTop).
    flatRect(x0In, z0In, x1In, wz0, yTop, topRim);
    flatRect(x0In, wz1, x1In, z1In, yTop, topRim);
    flatRect(x0In, wz0, wx0, wz1, yTop, topRim);
    flatRect(wx1, wz0, x1In, wz1, yTop, topRim);

    // 4 recessed lid well drop-walls (yWell..yTop).
    b.quad([wx0, yWell, wz0], [wx1, yWell, wz0], [wx1, yTop, wz0], [wx0, yTop, wz0],
      wellWall, wellWall, wellWall, wellWall, [0, 0, 1]);
    b.quad([wx1, yWell, wz1], [wx0, yWell, wz1], [wx0, yTop, wz1], [wx1, yTop, wz1],
      wellWall, wellWall, wellWall, wellWall, [0, 0, -1]);
    b.quad([wx0, yWell, wz1], [wx0, yWell, wz0], [wx0, yTop, wz0], [wx0, yTop, wz1],
      wellWall, wellWall, wellWall, wellWall, [1, 0, 0]);
    b.quad([wx1, yWell, wz0], [wx1, yWell, wz1], [wx1, yTop, wz1], [wx1, yTop, wz0],
      wellWall, wellWall, wellWall, wellWall, [-1, 0, 0]);

    // Recessed lid well floor (y = yWell).
    flatRect(wx0, wz0, wx1, wz1, yWell, well);

    return { yEdge, yWell, wx0, wx1, wz0, wz1 };
  };

  // ---- 1. Lower hard case (x,z in [-0.43, 0.43], y in [0, h1]) ----
  const h1 = height * 0.58;
  const s1 = 0.43;
  const lo = addCaseShell(-s1, -s1, s1, s1, 0, h1, 0.028, 0.075, 0.032, bodyLo);

  // 2 raised reinforcement ribs inside the lower recessed lid well (clear of upper base).
  for (const rz of [-0.16, 0.16]) {
    b.box(lo.wx0 + 0.015, lo.yWell, rz - 0.022, lo.wx1 - 0.015, lo.yWell + 0.020, rz + 0.022, topRim, well, 0.85);
  }

  // 4 gunmetal corner bumper guards (+0.014 proud -> +/-0.444, within [-0.46, 0.46]).
  const cOut = s1 + 0.014;
  const cIn = s1 - 0.075;
  const yBumpTop = h1 - 0.006;
  for (const [sx, sz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
    const bx0 = Math.min(sx * cOut, sx * cIn);
    const bx1 = Math.max(sx * cOut, sx * cIn);
    const bz0 = Math.min(sz * cOut, sz * cIn);
    const bz1 = Math.max(sz * cOut, sz * cIn);
    b.box(bx0, 0, bz0, bx1, yBumpTop, bz1, hwTop, hwSide, 0.52);
  }

  // Horizontal mid-wall structural stiffener rib on N/S/E/W sides between corner bumpers.
  const yRib0 = h1 * 0.44;
  const yRib1 = h1 * 0.55;
  const ribOut = s1 + 0.014;
  b.box(-cIn, yRib0, s1, cIn, yRib1, ribOut, topRim, body, 0.72);
  b.box(-cIn, yRib0, -ribOut, cIn, yRib1, -s1, topRim, body, 0.72);
  b.box(s1, yRib0, -cIn, ribOut, yRib1, cIn, topRim, body, 0.72);
  b.box(-ribOut, yRib0, -cIn, -s1, yRib1, cIn, topRim, body, 0.72);

  // Twin brushed-steel toggle latches on N and S faces + lower south-face ID stencil plate (staying <= 0.456).
  const yLat0 = h1 * 0.62;
  const yLat1 = lo.yEdge - 0.008;
  const yClasp0 = yLat1 - 0.032;
  for (const lx of [-0.19, 0.19]) {
    // South face (+z)
    b.box(lx - 0.032, yLat0, s1, lx + 0.032, yLat1, s1 + 0.020, hwTop, hwSide, 0.62);
    b.box(lx - 0.024, yClasp0, s1 + 0.020, lx + 0.024, yLat1 - 0.006, s1 + 0.026, hwBright, hwTop, 0.72);
    // North face (-z)
    b.box(lx - 0.032, yLat0, -s1 - 0.020, lx + 0.032, yLat1, -s1, hwTop, hwSide, 0.62);
    b.box(lx - 0.024, yClasp0, -s1 - 0.026, lx + 0.024, yLat1 - 0.006, -s1 - 0.020, hwBright, hwTop, 0.72);
  }
  b.box(-0.08, h1 * 0.66, s1, 0.08, h1 * 0.82, s1 + 0.005, stencil, stencilSide, 0.85);
  // Twin brushed-steel tie-down D-rings seated on the exposed lower-case east shelf (x = +0.345, z = +/-0.20).
  for (const dz of [-0.20, 0.20]) {
    b.box(0.322, lo.yWell, dz - 0.036, 0.368, lo.yWell + 0.014, dz + 0.036, pocketDark, hwSide, 0.8);
    b.box(0.332, lo.yWell + 0.014, dz - 0.028, 0.358, lo.yWell + 0.034, dz + 0.028, hwBright, hwTop, 0.76);
  }

  // ---- 2. Upper offset tactical case (x in [-0.33, 0.27], z in [-0.27, 0.29], h1..height) ----
  const ux0 = -0.33, ux1 = 0.27;
  const uz0 = -0.27, uz1 = 0.29;
  const ucx = (ux0 + ux1) * 0.5; // -0.03
  const ucz = (uz0 + uz1) * 0.5; // +0.01
  // Reserve 0.012 at top for the proud straps & cam-lock buckles so max Y === height.
  const strapT = 0.012;
  const uTop = height - strapT;
  const strapTop = height - 0.003;
  // Seat bottom cleanly into the lower lid well (lo.yWell) so there is zero floating gap.
  const hi = addCaseShell(ux0, uz0, ux1, uz1, lo.yWell, uTop, 0.024, 0.062, 0.026, bodyUpperLo);

  // 3 molded reinforcement ridges inside the upper recessed lid well (north half/center band).
  for (const rz of [ucz - 0.145, ucz - 0.075, ucz - 0.005]) {
    b.box(hi.wx0 + 0.014, hi.yWell, rz - 0.013, hi.wx1 - 0.014, hi.yWell + 0.014, rz + 0.013, topRim, well, 0.85);
  }

  // Crisp 2-bar sand/khaki stencil mark inside upper lid well (south half).
  const stZ = ucz + 0.095;
  b.box(ucx - 0.095, hi.yWell, stZ - 0.044, ucx + 0.095, hi.yWell + 0.004, stZ + 0.044, pocketDark, pocketDark, 0.9);
  b.box(ucx - 0.082, hi.yWell + 0.004, stZ - 0.030, ucx + 0.082, hi.yWell + 0.008, stZ - 0.006, stencil, stencilSide, 0.9);
  b.box(ucx - 0.082, hi.yWell + 0.004, stZ + 0.008, ucx + 0.028, hi.yWell + 0.008, stZ + 0.030, stencil, stencilSide, 0.9);

  // 4 brushed-steel corner L-brace caps on upper case perimeter rim.
  const brSz = 0.068;
  for (const [cx0, cx1] of [[ux0 - 0.004, ux0 + brSz], [ux1 - brSz, ux1 + 0.004]]) {
    for (const [cz0, cz1] of [[uz0 - 0.004, uz0 + brSz], [uz1 - brSz, uz1 + 0.004]]) {
      b.box(cx0, uTop - 0.038, cz0, cx1, uTop + 0.008, cz1, hwBright, hwSide, 0.65);
    }
  }

  // 2 gunmetal tie-down straps wrapping across the lid with brushed-steel top cam-lock buckles (cresting at exact height) & south tension clasps.
  const strapHalfW = 0.0275;
  for (const sx of [ucx - 0.16, ucx + 0.16]) {
    b.box(sx - strapHalfW, uTop, uz0 - strapT, sx + strapHalfW, strapTop, uz1 + strapT, hwTop, hwSide, 0.78);
    b.box(sx - 0.034, strapTop - 0.004, ucz - 0.042, sx + 0.034, height, ucz + 0.042, hwBright, hwTop, 0.75);
    b.box(sx - strapHalfW, h1, uz1, sx + strapHalfW, uTop, uz1 + strapT, hwTop, hwSide, 0.58);
    b.box(sx - 0.030, h1 + 0.08, uz1 + strapT, sx + 0.030, h1 + 0.165, uz1 + strapT + 0.008, hwBright, hwTop, 0.72);
    b.box(sx - strapHalfW, h1, uz0 - strapT, sx + strapHalfW, uTop, uz0, hwTop, hwSide, 0.58);
  }

  // E/W recessed side carry handles on the upper case.
  const uhSpan = hi.yEdge - h1;
  const yH0 = h1 + uhSpan * 0.30;
  const yH1 = h1 + uhSpan * 0.66;
  const yBar0 = yH1 - 0.028;
  const yBar1 = yH1 - 0.006;
  for (const [sideX, dir] of [[ux1, 1], [ux0, -1]]) {
    const px0 = dir > 0 ? sideX : sideX - 0.004;
    const px1 = dir > 0 ? sideX + 0.004 : sideX;
    // Recessed dark handle pocket plate.
    b.box(px0, yH0, ucz - 0.10, px1, yH1, ucz + 0.10, pocketDark, pocketDark, 0.9);
    // Twin anchor brackets.
    const ax0 = dir > 0 ? sideX : sideX - 0.016;
    const ax1 = dir > 0 ? sideX + 0.016 : sideX;
    b.box(ax0, yH0 + 0.01, ucz - 0.095, ax1, yH1 - 0.006, ucz - 0.070, hwTop, hwSide, 0.7);
    b.box(ax0, yH0 + 0.01, ucz + 0.070, ax1, yH1 - 0.006, ucz + 0.095, hwTop, hwSide, 0.7);
    // Horizontal grab bar.
    const gx0 = dir > 0 ? sideX + 0.008 : sideX - 0.018;
    const gx1 = dir > 0 ? sideX + 0.018 : sideX - 0.008;
    b.box(gx0, yBar0, ucz - 0.082, gx1, yBar1, ucz + 0.082, hwTop, hwSide, 0.78);
  }

  return b.build();
}

/**
 * Deterministic topology planner for TILE_LOW_COVER tiles.
 *
 * Partitions every low-cover tile into:
 *   - `isolated`: 0 cardinal low-cover neighbours (tactical hard-case crate stacks);
 *   - `junctions`: tiles with low-cover neighbours on BOTH X and Z axes (L/T/X/2x2 piers);
 *   - `runs`: maximal 1D straight Jersey barricade spans (length >= 1 connecting into a
 *     junction, or length >= 2 standalone), with deterministic interior `sandbagBays`
 *     assigned on straight runs of >= 3 tiles.
 */
export function findLowCoverClusters(field) {
  const { w, h, tiles } = field;
  const n = w * h;
  const tileKind = new Uint8Array(n); // 0=none, 1=isolated, 2=run, 3=junction
  const runs = [];
  const junctions = [];
  const isolated = [];
  if (!tiles || w <= 0 || h <= 0) return { runs, junctions, isolated, tileKind };

  const inBounds = (x, y) => x >= 0 && y >= 0 && x < w && y < h;
  const isLow = (x, y) => inBounds(x, y) && tiles[y * w + x] === TILE_LOW_COVER;
  const axisOf = new Int8Array(n).fill(-1); // 0=X-run, 1=Z-run

  // Pass 1: classify every TILE_LOW_COVER tile.
  for (let ty = 0; ty < h; ty++) {
    for (let tx = 0; tx < w; tx++) {
      const idx = ty * w + tx;
      if (tiles[idx] !== TILE_LOW_COVER) continue;
      const l = isLow(tx - 1, ty);
      const r = isLow(tx + 1, ty);
      const u = isLow(tx, ty - 1);
      const d = isLow(tx, ty + 1);
      const hasX = l || r;
      const hasZ = u || d;
      const hash = ((Math.imul(tx, 73856093) ^ Math.imul(ty, 19349663) ^ 0x9e3779b9) >>> 0);
      if (!hasX && !hasZ) {
        tileKind[idx] = 1;
        isolated.push({ tx, ty, idx, hash });
      } else if (hasX && hasZ) {
        tileKind[idx] = 3;
        junctions.push({ tx, ty, idx, n: u, e: r, s: d, w: l, hash });
      } else {
        tileKind[idx] = 2;
        axisOf[idx] = hasZ ? 1 : 0;
      }
    }
  }

  // Pass 2: group straight run cells into maximal 1D runs in deterministic row-major order.
  const visited = new Uint8Array(n);
  for (let ty = 0; ty < h; ty++) {
    for (let tx = 0; tx < w; tx++) {
      const startIdx = ty * w + tx;
      if (tileKind[startIdx] !== 2 || visited[startIdx]) continue;
      const alongZ = axisOf[startIdx] === 1;
      const dx = alongZ ? 0 : 1;
      const dy = alongZ ? 1 : 0;
      let sx = tx, sy = ty;
      while (inBounds(sx - dx, sy - dy)) {
        const pi = (sy - dy) * w + (sx - dx);
        if (tileKind[pi] !== 2 || axisOf[pi] !== axisOf[startIdx]) break;
        sx -= dx;
        sy -= dy;
      }
      const cells = [];
      let cx = sx, cy = sy;
      while (inBounds(cx, cy)) {
        const ci = cy * w + cx;
        if (tileKind[ci] !== 2 || axisOf[ci] !== axisOf[startIdx]) break;
        visited[ci] = 1;
        cells.push({ tx: cx, ty: cy, idx: ci });
        cx += dx;
        cy += dy;
      }
      const first = cells[0];
      const last = cells[cells.length - 1];
      const bx = first.tx - dx, by = first.ty - dy;
      const ax = last.tx + dx, ay = last.ty + dy;
      const startJunction = inBounds(bx, by) && tileKind[by * w + bx] === 3;
      const endJunction = inBounds(ax, ay) && tileKind[ay * w + ax] === 3;
      const startFree = !startJunction;
      const endFree = !endJunction;
      const len = cells.length;
      const hash = ((Math.imul(first.tx, 73856093) ^ Math.imul(first.ty, 19349663) ^ Math.imul(len, 83492791)) >>> 0);

      // Assign deterministic interior tactical sandbag bolster bays on runs of >= 3 tiles.
      const sandbagBays = [];
      if (len >= 3) {
        if (len <= 5) {
          const innerCount = len - 2;
          sandbagBays.push(1 + (hash % innerCount));
        } else {
          const p1 = 1 + (hash % Math.max(1, Math.floor((len - 2) / 2)));
          const p2 = Math.min(len - 2, Math.max(p1 + 2, len - 2 - ((hash >>> 4) % 2)));
          sandbagBays.push(p1);
          if (p2 !== p1) sandbagBays.push(p2);
        }
      }

      runs.push({
        id: runs.length,
        alongZ,
        cells,
        x0: first.tx,
        y0: first.ty,
        x1: last.tx + 1,
        y1: last.ty + 1,
        startFree,
        endFree,
        startJunction,
        endJunction,
        len,
        sandbagBays,
        hash,
      });
    }
  }

  return { runs, junctions, isolated, tileKind };
}

/**
 * Run- and cluster-merged waist-high concrete Jersey barricade & tactical crate assembly
 * for all TILE_LOW_COVER tiles.
 *
 * Replaces per-tile `jerseyInst` + `crateInst` InstancedMeshes with ONE static BufferGeometry
 * reusing `lowCoverMat` (-1 DC on maps with lone crates like Outpost, +0 DC elsewhere;
 * ~45-60% fewer triangles on every built-in map):
 *   - Continuous precast Jersey flanks, skirts & beveled crests across straight runs
 *     with all buried interior end-caps culled and zero end-tile scale squash;
 *   - Bookended ochre/charcoal hazard chevrons ONLY at exposed free run ends;
 *   - Modular precast expansion grooves with a single shared brushed-steel interlocking
 *     pin-and-loop coupler per joint, plus recessed flush lifting-loop pockets (<= LOW_H);
 *   - Staggered chamfered burlap sandbag bolsters seated into recessed crest saddles on
 *     interior bays of >= 3-tile runs (strictly <= LOW_H = 0.90 m, bloom-safe);
 *   - Seamless 45-deg mitered precast junction piers for L-corners, T-junctions & X-crosses;
 *   - Lone tiles baked from `createCrateStackGeometry` with deterministic per-tile yaw & sunVis.
 *
 * Returns `{ geometry, stats }` (`geometry` is null when the map has zero low-cover tiles).
 */
export function buildLowCoverGeometry(field, sunVis = null, height = LOW_H, theme = null) {
  const plan = findLowCoverClusters(field);
  const { runs, junctions, isolated } = plan;
  const totalTiles = runs.reduce((acc, r) => acc + r.len, 0) + junctions.length + isolated.length;
  if (totalTiles === 0) {
    return {
      geometry: null,
      stats: { runs: 0, junctions: 0, loneCrates: 0, sandbagBays: 0, tiles: 0, tris: 0, maxY: 0 },
    };
  }

  const b = new GeoBuilder(0.7);
  const GAP = LOW_COVER_GAP;
  const zBase = 0.38;
  const zMid = 0.24;
  const zTop = 0.17;
  const zCrest = 0.125;
  const yFoot = 0.12;
  const yMid = 0.34;
  const yBevel = height - 0.036;
  const zSkirtAt = (y) => zBase + (zMid - zBase) * ((y - yFoot) / (yMid - yFoot));
  const zFlankAt = (y) => zMid + (zTop - zMid) * ((y - yMid) / (yBevel - yMid));
  const up = [0, 1, 0];

  // Base linear palette (strictly <= 0.60 linear after tint: zero bloom, faction-neutral).
  const stoneHex = (theme && theme.coverStone) ? parseHexInt(theme.coverStone, PALETTE.coverConcrete) : PALETTE.coverConcrete;
  const base = new THREE.Color(stoneHex);
  const cTopBase = base.clone().multiplyScalar(1.38);
  const cBevelBase = base.clone().multiplyScalar(1.24);
  const cHiBase = base.clone().multiplyScalar(1.10);
  const cMidBase = base.clone().multiplyScalar(0.94);
  const cFootBase = base.clone().multiplyScalar(0.72);
  const cBotBase = base.clone().multiplyScalar(0.42);
  const cScupperWallBase = base.clone().multiplyScalar(0.28);
  const cScupperFloorBase = base.clone().multiplyScalar(0.22);
  const cJointSideBase = base.clone().multiplyScalar(0.44);
  const cJointTopBase = base.clone().multiplyScalar(0.54);
  const cEndCapBase = base.clone().multiplyScalar(0.68);
  const cEndBotBase = base.clone().multiplyScalar(0.40);
  const cPocketFloorBase = base.clone().multiplyScalar(0.30);
  const cPocketWallBase = base.clone().multiplyScalar(0.46);
  const cTieWallBase = base.clone().multiplyScalar(0.32);
  const cTieNutBase = new THREE.Color(0x646e7c);
  const cOchreBase = new THREE.Color(0xb4802c);
  const cCharcoalBase = new THREE.Color(0x252931);
  const cRebarSideBase = new THREE.Color(0x464e5a);
  const cRebarTopBase = new THREE.Color(0x606976);
  const cYokeSideBase = new THREE.Color(0x424b56);
  const cYokeTopBase = new THREE.Color(0x747e8c);
  const cPinTopBase = new THREE.Color(0x8c96a4);
  // Tactical sandbag burlap palette (weathered khaki/olive, linear < 0.24).
  const cBagABase = new THREE.Color(0x6c6853);
  const cBagBBase = new THREE.Color(0x5d5a48);
  const cBagCBase = new THREE.Color(0x77715b);
  const cBagSeamBase = new THREE.Color(0x3a382d);

  const sunCol = new THREE.Color(1, 1, 1);
  const clampCol = (c) => {
    if (c.r > 0.59) c.r = 0.59;
    if (c.g > 0.59) c.g = 0.59;
    if (c.b > 0.59) c.b = 0.59;
    return c;
  };
  const tintOf = (src, tint, mult = 1) => clampCol(src.clone().multiplyScalar(mult).multiply(tint));
  const sampleSun = (wx, wz, tone) => {
    if (sunVis) shadowTintFor(sunVis(wx, wz, height), sunCol);
    else sunCol.setRGB(1, 1, 1);
    return sunCol.clone().multiplyScalar(tone);
  };

  let totalSandbagBays = 0;

  // ---- 1. Straight runs ----
  for (let ri = 0; ri < runs.length; ri++) {
    const run = runs[ri];
    const { alongZ, cells, startFree, endFree, len, sandbagBays, hash } = run;
    const uStartTile = alongZ ? cells[0].ty : cells[0].tx;
    const v0 = (alongZ ? cells[0].tx : cells[0].ty) + 0.5;
    const uMin = uStartTile + (startFree ? GAP : 0);
    const uMax = uStartTile + len - (endFree ? GAP : 0);
    const runTone = 0.95 + ((hash % 9) * 0.01);

    const pt = alongZ
      ? (u, y, dv) => [v0 + dv, y, u]
      : (u, y, dv) => [u, y, v0 + dv];
    const nrm = alongZ
      ? (nu, ny, nv) => [nv, ny, nu]
      : (nu, ny, nv) => [nu, ny, nv];

    const tileTints = cells.map((c) => sampleSun(c.tx + 0.5, c.ty + 0.5, runTone));
    const tintAtU = (u) => {
      const f = (u - (uStartTile + 0.5));
      if (f <= 0) return tileTints[0];
      if (f >= len - 1) return tileTints[len - 1];
      const i0 = Math.floor(f);
      return tileTints[i0].clone().lerp(tileTints[i0 + 1], f - i0);
    };

    const runQuad = (a, bPt, cPt, dPt, colA, colB, colC, colD, want) => {
      b.quad(a, bPt, cPt, dPt, colA, colB, colC, colD, want);
    };
    const runBox = (u0, y0, dv0, u1, y1, dv1, cTop, cSide, ao = 0.72) => {
      const lo = cSide.clone().multiplyScalar(ao);
      const hi = cSide;
      runQuad(pt(u0, y1, dv0), pt(u1, y1, dv0), pt(u1, y1, dv1), pt(u0, y1, dv1), cTop, cTop, cTop, cTop, up);
      runQuad(pt(u0, y0, dv1), pt(u1, y0, dv1), pt(u1, y1, dv1), pt(u0, y1, dv1), lo, lo, hi, hi, nrm(0, 0, 1));
      runQuad(pt(u1, y0, dv0), pt(u0, y0, dv0), pt(u0, y1, dv0), pt(u1, y1, dv0), lo, lo, hi, hi, nrm(0, 0, -1));
      runQuad(pt(u1, y0, dv1), pt(u1, y0, dv0), pt(u1, y1, dv0), pt(u1, y1, dv1), lo, lo, hi, hi, nrm(1, 0, 0));
      runQuad(pt(u0, y0, dv0), pt(u0, y0, dv1), pt(u0, y1, dv1), pt(u0, y1, dv0), lo, lo, hi, hi, nrm(-1, 0, 0));
    };

    // Modular precast interior joint positions (integer tile boundaries).
    const jointIdx = [];
    if (len === 2) {
      jointIdx.push(1);
    } else if (len === 3) {
      jointIdx.push(1, 2);
    } else if (len === 4) {
      jointIdx.push(2);
    } else if (len === 5) {
      jointIdx.push(2, 3);
    } else if (len >= 6) {
      for (let k = 2; k <= len - 2; k += 2) jointIdx.push(k);
    }
    const jointUs = jointIdx.map((k) => uStartTile + k);

    const endBevel = 0.03;
    const uBody0 = uMin + (startFree ? endBevel : 0);
    const uBody1 = uMax - (endFree ? endBevel : 0);
    const jointHalf = 0.022;

    const bodySegs = [];
    {
      let cur = uBody0;
      for (const uj of jointUs) {
        const j0 = uj - jointHalf;
        const j1 = uj + jointHalf;
        if (j0 > cur + 1e-4) bodySegs.push([cur, j0]);
        cur = j1;
      }
      if (uBody1 > cur + 1e-4) bodySegs.push([cur, uBody1]);
    }

    // ---- 1a. Lower vertical foot (y in [0, yFoot]) with realistic module scuppers ----
    const scupHalf = 0.075;
    for (let si = 0; si < bodySegs.length; si++) {
      const [s0, s1] = bodySegs[si];
      const segLen = s1 - s0;
      const scCenters = [];
      if (segLen >= 0.72) {
        if (segLen >= 1.75) {
          scCenters.push(s0 + segLen * 0.30, s0 + segLen * 0.70);
        } else {
          scCenters.push((s0 + s1) * 0.5);
        }
      }
      let cur = s0;
      for (const sc of scCenters) {
        const n0 = sc - scupHalf;
        const n1 = sc + scupHalf;
        if (n0 > cur + 1e-4) {
          const tA = tintAtU(cur), tB = tintAtU(n0);
          runQuad(pt(cur, 0, zBase), pt(n0, 0, zBase), pt(n0, yFoot, zBase), pt(cur, yFoot, zBase),
            tintOf(cBotBase, tA), tintOf(cBotBase, tB), tintOf(cFootBase, tB), tintOf(cFootBase, tA), nrm(0, 0, 1));
          runQuad(pt(n0, 0, -zBase), pt(cur, 0, -zBase), pt(cur, yFoot, -zBase), pt(n0, yFoot, -zBase),
            tintOf(cBotBase, tB), tintOf(cBotBase, tA), tintOf(cFootBase, tA), tintOf(cFootBase, tB), nrm(0, 0, -1));
        }
        const tS = tintAtU(sc);
        const scWall = tintOf(cScupperWallBase, tS);
        const scFloor = tintOf(cScupperFloorBase, tS);
        runQuad(pt(n0, 0, -zBase), pt(n0, 0, zBase), pt(n0, yFoot, zBase), pt(n0, yFoot, -zBase),
          scFloor, scFloor, scWall, scWall, nrm(1, 0, 0));
        runQuad(pt(n1, 0, zBase), pt(n1, 0, -zBase), pt(n1, yFoot, -zBase), pt(n1, yFoot, zBase),
          scFloor, scFloor, scWall, scWall, nrm(-1, 0, 0));
        runQuad(pt(n0, 0.004, -zBase), pt(n1, 0.004, -zBase), pt(n1, 0.004, zBase), pt(n0, 0.004, zBase),
          scFloor, scFloor, scFloor, scFloor, up);
        cur = n1;
      }
      if (s1 > cur + 1e-4) {
        const tA = tintAtU(cur), tB = tintAtU(s1);
        runQuad(pt(cur, 0, zBase), pt(s1, 0, zBase), pt(s1, yFoot, zBase), pt(cur, yFoot, zBase),
          tintOf(cBotBase, tA), tintOf(cBotBase, tB), tintOf(cFootBase, tB), tintOf(cFootBase, tA), nrm(0, 0, 1));
        runQuad(pt(s1, 0, -zBase), pt(cur, 0, -zBase), pt(cur, yFoot, -zBase), pt(s1, yFoot, -zBase),
          tintOf(cBotBase, tB), tintOf(cBotBase, tA), tintOf(cFootBase, tA), tintOf(cFootBase, tB), nrm(0, 0, -1));
      }
    }

    // ---- 1b. Angled mid-skirt (yFoot..yMid): bookended chevrons ONLY at free ends ----
    const yCh0 = 0.15;
    const yCh1 = 0.32;
    const zCh0 = zSkirtAt(yCh0);
    const zCh1 = zSkirtAt(yCh1);
    const chevSlant = 0.055;
    const chevBandW = 0.44;

    for (let si = 0; si < bodySegs.length; si++) {
      const [s0, s1] = bodySegs[si];
      const hasStartBookend = startFree && si === 0 && (s1 - s0) >= 0.62;
      const hasEndBookend = endFree && si === bodySegs.length - 1 && (s1 - s0) >= 0.62 &&
        (!hasStartBookend || (s1 - s0) >= 1.30);

      for (const sgn of [1, -1]) {
        const wantLo = nrm(0, 0.54, sgn * 0.84);
        if (!hasStartBookend && !hasEndBookend) {
          const tA = tintAtU(s0), tB = tintAtU(s1);
          runQuad(pt(s0, yFoot, sgn * zBase), pt(s1, yFoot, sgn * zBase),
            pt(s1, yMid, sgn * zMid), pt(s0, yMid, sgn * zMid),
            tintOf(cFootBase, tA), tintOf(cFootBase, tB), tintOf(cMidBase, tB), tintOf(cMidBase, tA), wantLo);
          continue;
        }
        const tS0 = tintAtU(s0), tS1 = tintAtU(s1);
        runQuad(pt(s0, yFoot, sgn * zBase), pt(s1, yFoot, sgn * zBase),
          pt(s1, yCh0, sgn * zCh0), pt(s0, yCh0, sgn * zCh0),
          tintOf(cFootBase, tS0), tintOf(cFootBase, tS1), tintOf(cFootBase, tS1), tintOf(cFootBase, tS0), wantLo);
        runQuad(pt(s0, yCh1, sgn * zCh1), pt(s1, yCh1, sgn * zCh1),
          pt(s1, yMid, sgn * zMid), pt(s0, yMid, sgn * zMid),
          tintOf(cMidBase, tS0), tintOf(cMidBase, tS1), tintOf(cMidBase, tS1), tintOf(cMidBase, tS0), wantLo);

        const zones = [];
        if (hasStartBookend) zones.push({ u0: s0 + 0.05, u1: s0 + 0.05 + chevBandW, sl: chevSlant });
        if (hasEndBookend) zones.push({ u0: s1 - 0.05 - chevBandW, u1: s1 - 0.05, sl: -chevSlant });

        let curBot = s0;
        let curTop = s0;
        for (const z of zones) {
          const zBot0 = z.u0;
          const zTop0 = z.u0 + z.sl;
          const tA = tintAtU(curBot), tB = tintAtU(zBot0);
          runQuad(pt(curBot, yCh0, sgn * zCh0), pt(zBot0, yCh0, sgn * zCh0),
            pt(zTop0, yCh1, sgn * zCh1), pt(curTop, yCh1, sgn * zCh1),
            tintOf(cFootBase, tA), tintOf(cFootBase, tB), tintOf(cMidBase, tB), tintOf(cMidBase, tA), wantLo);
          const step = (z.u1 - z.u0) / 3;
          for (let k = 0; k < 3; k++) {
            const x0 = z.u0 + k * step;
            const x1 = x0 + step;
            const tC = tintAtU((x0 + x1) * 0.5);
            const col = tintOf((k & 1) === 0 ? cOchreBase : cCharcoalBase, tC);
            runQuad(pt(x0, yCh0, sgn * zCh0), pt(x1, yCh0, sgn * zCh0),
              pt(x1 + z.sl, yCh1, sgn * zCh1), pt(x0 + z.sl, yCh1, sgn * zCh1),
              col, col, col, col, wantLo);
          }
          curBot = z.u1;
          curTop = z.u1 + z.sl;
        }
        const tA = tintAtU(curBot), tB = tintAtU(s1);
        runQuad(pt(curBot, yCh0, sgn * zCh0), pt(s1, yCh0, sgn * zCh0),
          pt(s1, yCh1, sgn * zCh1), pt(curTop, yCh1, sgn * zCh1),
          tintOf(cFootBase, tA), tintOf(cFootBase, tB), tintOf(cMidBase, tB), tintOf(cMidBase, tA), wantLo);
      }
    }

    // ---- 1c. Upper flank (yMid..yBevel) with sparse recessed form-tie bolt dimples ----
    const yTie0 = 0.54;
    const yTie1 = 0.61;
    const zTie0 = zFlankAt(yTie0);
    const zTie1 = zFlankAt(yTie1);
    const tieHalf = 0.036;
    const tieIn = 0.012;

    for (let si = 0; si < bodySegs.length; si++) {
      const [s0, s1] = bodySegs[si];
      const segLen = s1 - s0;
      const tieUs = [];
      if (segLen >= 0.72) {
        if (segLen >= 1.65) {
          tieUs.push(s0 + segLen * 0.28, s0 + segLen * 0.72);
        } else {
          tieUs.push((s0 + s1) * 0.5);
        }
      }
      const tS0 = tintAtU(s0), tS1 = tintAtU(s1);
      for (const sgn of [1, -1]) {
        const wantHi = nrm(0, 0.12, sgn);
        const wantBev = nrm(0, 1, sgn);
        runQuad(pt(s0, yMid, sgn * zMid), pt(s1, yMid, sgn * zMid),
          pt(s1, yTie0, sgn * zTie0), pt(s0, yTie0, sgn * zTie0),
          tintOf(cMidBase, tS0), tintOf(cMidBase, tS1), tintOf(cHiBase, tS1), tintOf(cHiBase, tS0), wantHi);
        runQuad(pt(s0, yTie1, sgn * zTie1), pt(s1, yTie1, sgn * zTie1),
          pt(s1, yBevel, sgn * zTop), pt(s0, yBevel, sgn * zTop),
          tintOf(cHiBase, tS0), tintOf(cHiBase, tS1), tintOf(cHiBase, tS1), tintOf(cHiBase, tS0), wantHi);

        let cur = s0;
        for (const tu of tieUs) {
          const xa = tu - tieHalf, xb = tu + tieHalf;
          if (xa > cur + 1e-4) {
            const tA = tintAtU(cur), tB = tintAtU(xa);
            runQuad(pt(cur, yTie0, sgn * zTie0), pt(xa, yTie0, sgn * zTie0),
              pt(xa, yTie1, sgn * zTie1), pt(cur, yTie1, sgn * zTie1),
              tintOf(cHiBase, tA), tintOf(cHiBase, tB), tintOf(cHiBase, tB), tintOf(cHiBase, tA), wantHi);
          }
          const tT = tintAtU(tu);
          const cNut = tintOf(cTieNutBase, tT);
          const cTW = tintOf(cTieWallBase, tT);
          const za0 = sgn * (zTie0 - tieIn);
          const za1 = sgn * (zTie1 - tieIn);
          runQuad(pt(xa, yTie0, za0), pt(xb, yTie0, za0), pt(xb, yTie1, za1), pt(xa, yTie1, za1),
            cNut, cNut, cNut, cNut, wantHi);
          runQuad(pt(xa, yTie0, sgn * zTie0), pt(xb, yTie0, sgn * zTie0), pt(xb, yTie0, za0), pt(xa, yTie0, za0),
            cTW, cTW, cTW, cTW, up);
          runQuad(pt(xa, yTie1, za1), pt(xb, yTie1, za1), pt(xb, yTie1, sgn * zTie1), pt(xa, yTie1, sgn * zTie1),
            cTW, cTW, cTW, cTW, [0, -1, 0]);
          runQuad(pt(xa, yTie0, sgn * zTie0), pt(xa, yTie0, za0), pt(xa, yTie1, za1), pt(xa, yTie1, sgn * zTie1),
            cTW, cTW, cTW, cTW, nrm(1, 0, 0));
          runQuad(pt(xb, yTie0, za0), pt(xb, yTie0, sgn * zTie0), pt(xb, yTie1, sgn * zTie1), pt(xb, yTie1, za1),
            cTW, cTW, cTW, cTW, nrm(-1, 0, 0));
          cur = xb;
        }
        if (s1 > cur + 1e-4) {
          const tA = tintAtU(cur), tB = tintAtU(s1);
          runQuad(pt(cur, yTie0, sgn * zTie0), pt(s1, yTie0, sgn * zTie0),
            pt(s1, yTie1, sgn * zTie1), pt(cur, yTie1, sgn * zTie1),
            tintOf(cHiBase, tA), tintOf(cHiBase, tB), tintOf(cHiBase, tB), tintOf(cHiBase, tA), wantHi);
        }

        runQuad(pt(s0, yBevel, sgn * zTop), pt(s1, yBevel, sgn * zTop),
          pt(s1, height, sgn * zCrest), pt(s0, height, sgn * zCrest),
          tintOf(cBevelBase, tS0), tintOf(cBevelBase, tS1), tintOf(cTopBase, tS1), tintOf(cTopBase, tS0), wantBev);
      }
    }

    // ---- 1d. Top flat crest (y = height), flush recessed lifting pockets & interior sandbag bolsters ----
    const pHalfU = 0.068;
    const pHalfV = 0.056;
    const yPocket = height - 0.036;
    const ySeat = height - LOW_SANDBAG_DROP;

    for (let si = 0; si < bodySegs.length; si++) {
      const [s0, s1] = bodySegs[si];
      const bayZones = [];
      for (const bk of sandbagBays) {
        const b0 = Math.max(s0 + 0.04, uStartTile + bk + 0.04);
        const b1 = Math.min(s1 - 0.04, uStartTile + bk + 0.96);
        if (b1 - b0 >= 0.72) bayZones.push({ k: bk, u0: b0, u1: b1 });
      }

      const normalPieces = [];
      let cur = s0;
      for (const bz of bayZones) {
        if (bz.u0 > cur + 1e-4) normalPieces.push([cur, bz.u0]);
        cur = bz.u1;
      }
      if (s1 > cur + 1e-4) normalPieces.push([cur, s1]);

      for (const [p0, p1] of normalPieces) {
        const pLen = p1 - p0;
        if (pLen < 0.65) {
          const tA = tintAtU(p0), tB = tintAtU(p1);
          runQuad(pt(p0, height, -zCrest), pt(p1, height, -zCrest),
            pt(p1, height, zCrest), pt(p0, height, zCrest),
            tintOf(cTopBase, tA), tintOf(cTopBase, tB), tintOf(cTopBase, tB), tintOf(cTopBase, tA), up);
          continue;
        }
        const pm = (p0 + p1) * 0.5;
        const pk0 = pm - pHalfU, pk1 = pm + pHalfU;
        const t0 = tintAtU(p0), t1 = tintAtU(p1), tm = tintAtU(pm);
        const cTop0 = tintOf(cTopBase, t0), cTop1 = tintOf(cTopBase, t1), cTopM = tintOf(cTopBase, tm);
        runQuad(pt(p0, height, -zCrest), pt(p1, height, -zCrest), pt(p1, height, -pHalfV), pt(p0, height, -pHalfV),
          cTop0, cTop1, cTop1, cTop0, up);
        runQuad(pt(p0, height, pHalfV), pt(p1, height, pHalfV), pt(p1, height, zCrest), pt(p0, height, zCrest),
          cTop0, cTop1, cTop1, cTop0, up);
        runQuad(pt(p0, height, -pHalfV), pt(pk0, height, -pHalfV), pt(pk0, height, pHalfV), pt(p0, height, pHalfV),
          cTop0, cTopM, cTopM, cTop0, up);
        runQuad(pt(pk1, height, -pHalfV), pt(p1, height, -pHalfV), pt(p1, height, pHalfV), pt(pk1, height, pHalfV),
          cTopM, cTop1, cTop1, cTopM, up);
        const cPF = tintOf(cPocketFloorBase, tm);
        const cPW = tintOf(cPocketWallBase, tm);
        runQuad(pt(pk0, yPocket, -pHalfV), pt(pk1, yPocket, -pHalfV), pt(pk1, yPocket, pHalfV), pt(pk0, yPocket, pHalfV),
          cPF, cPF, cPF, cPF, up);
        runQuad(pt(pk0, yPocket, -pHalfV), pt(pk1, yPocket, -pHalfV), pt(pk1, height, -pHalfV), pt(pk0, height, -pHalfV),
          cPF, cPF, cPW, cPW, nrm(0, 0, 1));
        runQuad(pt(pk1, yPocket, pHalfV), pt(pk0, yPocket, pHalfV), pt(pk0, height, pHalfV), pt(pk1, height, pHalfV),
          cPF, cPF, cPW, cPW, nrm(0, 0, -1));
        runQuad(pt(pk0, yPocket, pHalfV), pt(pk0, yPocket, -pHalfV), pt(pk0, height, -pHalfV), pt(pk0, height, pHalfV),
          cPF, cPF, cPW, cPW, nrm(1, 0, 0));
        runQuad(pt(pk1, yPocket, -pHalfV), pt(pk1, yPocket, pHalfV), pt(pk1, height, pHalfV), pt(pk1, height, -pHalfV),
          cPF, cPF, cPW, cPW, nrm(-1, 0, 0));
        // Flush steel rebar loop inside the pocket (strictly <= height).
        runBox(pm - 0.044, height - 0.016, -0.011, pm + 0.044, height - 0.002, 0.011,
          tintOf(cRebarTopBase, tm), tintOf(cRebarSideBase, tm), 0.72);
      }

      // Recessed saddle bays + 3 staggered chamfered tactical burlap sandbag bolsters (<= height).
      for (const bz of bayZones) {
        totalSandbagBays++;
        const tBay = tintAtU((bz.u0 + bz.u1) * 0.5);
        const cSeat = tintOf(cPocketFloorBase, tBay, 1.15);
        const cWall = tintOf(cPocketWallBase, tBay);
        const curbV = zCrest - 0.016;
        runQuad(pt(bz.u0, height, -zCrest), pt(bz.u1, height, -zCrest), pt(bz.u1, height, -curbV), pt(bz.u0, height, -curbV),
          tintOf(cTopBase, tBay), tintOf(cTopBase, tBay), tintOf(cTopBase, tBay), tintOf(cTopBase, tBay), up);
        runQuad(pt(bz.u0, height, curbV), pt(bz.u1, height, curbV), pt(bz.u1, height, zCrest), pt(bz.u0, height, zCrest),
          tintOf(cTopBase, tBay), tintOf(cTopBase, tBay), tintOf(cTopBase, tBay), tintOf(cTopBase, tBay), up);
        runQuad(pt(bz.u0, ySeat, -curbV), pt(bz.u1, ySeat, -curbV), pt(bz.u1, ySeat, curbV), pt(bz.u0, ySeat, curbV),
          cSeat, cSeat, cSeat, cSeat, up);
        runQuad(pt(bz.u0, ySeat, curbV), pt(bz.u0, ySeat, -curbV), pt(bz.u0, height, -curbV), pt(bz.u0, height, curbV),
          cSeat, cSeat, cWall, cWall, nrm(1, 0, 0));
        runQuad(pt(bz.u1, ySeat, -curbV), pt(bz.u1, ySeat, curbV), pt(bz.u1, height, curbV), pt(bz.u1, height, -curbV),
          cSeat, cSeat, cWall, cWall, nrm(-1, 0, 0));
        runQuad(pt(bz.u0, ySeat, -curbV), pt(bz.u1, ySeat, -curbV), pt(bz.u1, height, -curbV), pt(bz.u0, height, -curbV),
          cSeat, cSeat, cWall, cWall, nrm(0, 0, 1));
        runQuad(pt(bz.u1, ySeat, curbV), pt(bz.u0, ySeat, curbV), pt(bz.u0, height, curbV), pt(bz.u1, height, curbV),
          cSeat, cSeat, cWall, cWall, nrm(0, 0, -1));

        const addSandbag = (bu0, bu1, bvMid, halfV, yBot, yTop, baseCol) => {
          const yApex = Math.min(height, yTop);
          const chU = Math.min(0.048, (bu1 - bu0) * 0.18);
          const chV = halfV * 0.34;
          const yMidB = yBot + (yApex - yBot) * 0.56;
          const vA = bvMid - halfV, vB = bvMid + halfV;
          const viA = vA + chV, viB = vB - chV;
          const ui0 = bu0 + chU, ui1 = bu1 - chU;
          const cTop = tintOf(baseCol, tBay, 1.24);
          const cSide = tintOf(baseCol, tBay, 0.94);
          const cLo = tintOf(baseCol, tBay, 0.58);
          const cPinch = tintOf(cBagSeamBase, tBay, 1.0);
          runQuad(pt(bu0, yBot, vB), pt(bu1, yBot, vB), pt(bu1, yMidB, vB), pt(bu0, yMidB, vB), cLo, cLo, cSide, cSide, nrm(0, 0, 1));
          runQuad(pt(bu1, yBot, vA), pt(bu0, yBot, vA), pt(bu0, yMidB, vA), pt(bu1, yMidB, vA), cLo, cLo, cSide, cSide, nrm(0, 0, -1));
          runQuad(pt(bu1, yBot, vB), pt(bu1, yBot, vA), pt(bu1, yMidB, vA), pt(bu1, yMidB, vB), cPinch, cPinch, cPinch, cPinch, nrm(1, 0, 0));
          runQuad(pt(bu0, yBot, vA), pt(bu0, yBot, vB), pt(bu0, yMidB, vB), pt(bu0, yMidB, vA), cPinch, cPinch, cPinch, cPinch, nrm(-1, 0, 0));
          runQuad(pt(bu0, yMidB, vB), pt(bu1, yMidB, vB), pt(ui1, yApex, viB), pt(ui0, yApex, viB), cSide, cSide, cTop, cTop, nrm(0, 1, 1));
          runQuad(pt(bu1, yMidB, vA), pt(bu0, yMidB, vA), pt(ui0, yApex, viA), pt(ui1, yApex, viA), cSide, cSide, cTop, cTop, nrm(0, 1, -1));
          runQuad(pt(bu1, yMidB, vB), pt(bu1, yMidB, vA), pt(ui1, yApex, viA), pt(ui1, yApex, viB), cPinch, cPinch, cSide, cSide, nrm(1, 1, 0));
          runQuad(pt(bu0, yMidB, vA), pt(bu0, yMidB, vB), pt(ui0, yApex, viB), pt(ui0, yApex, viA), cPinch, cPinch, cSide, cSide, nrm(-1, 1, 0));
          runQuad(pt(ui0, yApex, viA), pt(ui1, yApex, viA), pt(ui1, yApex, viB), pt(ui0, yApex, viB), cTop, cTop, cTop, cTop, up);
        };

        const bm = (bz.u0 + bz.u1) * 0.5;
        const flip = ((hash + bz.k) & 1) ? 1 : -1;
        addSandbag(bz.u0 + 0.02, bm - 0.015, flip * 0.012, 0.145, ySeat, ySeat + 0.044, cBagABase);
        addSandbag(bm + 0.015, bz.u1 - 0.02, -flip * 0.012, 0.145, ySeat, ySeat + 0.044, cBagBBase);
        addSandbag(bm - 0.21, bm + 0.21, flip * 0.006, 0.132, ySeat + 0.014, height, cBagCBase);
      }
    }

    // ---- 1e. Interior modular expansion joints + SINGLE shared brushed-steel pin-and-loop coupler ----
    for (const uj of jointUs) {
      const j0 = uj - jointHalf;
      const j1 = uj + jointHalf;
      const tJ = tintAtU(uj);
      const cJS = tintOf(cJointSideBase, tJ);
      const cJT = tintOf(cJointTopBase, tJ);
      const cYTop = tintOf(cYokeTopBase, tJ);
      const cYSide = tintOf(cYokeSideBase, tJ);
      const cPin = tintOf(cPinTopBase, tJ);
      for (const sgn of [1, -1]) {
        runQuad(pt(j0, 0, sgn * zBase), pt(j1, 0, sgn * zBase), pt(j1, yFoot, sgn * zBase), pt(j0, yFoot, sgn * zBase),
          cJS, cJS, cJS, cJS, nrm(0, 0, sgn));
        runQuad(pt(j0, yFoot, sgn * zBase), pt(j1, yFoot, sgn * zBase), pt(j1, yMid, sgn * zMid), pt(j0, yMid, sgn * zMid),
          cJS, cJS, cJS, cJS, nrm(0, 0.54, sgn * 0.84));
        runQuad(pt(j0, yMid, sgn * zMid), pt(j1, yMid, sgn * zMid), pt(j1, yBevel, sgn * zTop), pt(j0, yBevel, sgn * zTop),
          cJS, cJS, cJS, cJS, nrm(0, 0.12, sgn));
        runQuad(pt(j0, yBevel, sgn * zTop), pt(j1, yBevel, sgn * zTop), pt(j1, height, sgn * zCrest), pt(j0, height, sgn * zCrest),
          cJT, cJT, cJT, cJT, nrm(0, 1, sgn));
      }
      // Framed concrete crest strips + recessed joint socket holding the exposed flush steel drop-pin (y === height).
      const pinWellV = 0.056;
      const yPinWell = height - 0.014;
      const cJW = tintOf(cPocketWallBase, tJ);
      const cJF = tintOf(cPocketFloorBase, tJ);
      runQuad(pt(j0, height, -zCrest), pt(j1, height, -zCrest), pt(j1, height, -pinWellV), pt(j0, height, -pinWellV),
        cJT, cJT, cJT, cJT, up);
      runQuad(pt(j0, height, pinWellV), pt(j1, height, pinWellV), pt(j1, height, zCrest), pt(j0, height, zCrest),
        cJT, cJT, cJT, cJT, up);
      runQuad(pt(j0, yPinWell, -pinWellV), pt(j1, yPinWell, -pinWellV), pt(j1, yPinWell, pinWellV), pt(j0, yPinWell, pinWellV),
        cJF, cJF, cJF, cJF, up);
      runQuad(pt(j0, yPinWell, -pinWellV), pt(j1, yPinWell, -pinWellV), pt(j1, height, -pinWellV), pt(j0, height, -pinWellV),
        cJF, cJF, cJW, cJW, nrm(0, 0, 1));
      runQuad(pt(j1, yPinWell, pinWellV), pt(j0, yPinWell, pinWellV), pt(j0, height, pinWellV), pt(j1, height, pinWellV),
        cJF, cJF, cJW, cJW, nrm(0, 0, -1));
      runQuad(pt(j0, yPinWell, pinWellV), pt(j0, yPinWell, -pinWellV), pt(j0, height, -pinWellV), pt(j0, height, pinWellV),
        cJF, cJF, cJW, cJW, nrm(1, 0, 0));
      runQuad(pt(j1, yPinWell, -pinWellV), pt(j1, yPinWell, pinWellV), pt(j1, height, pinWellV), pt(j1, height, -pinWellV),
        cJF, cJF, cJW, cJW, nrm(-1, 0, 0));

      const yC0 = 0.48, yC1 = 0.62;
      const zC = zFlankAt(yC0) + 0.016;
      runBox(uj - 0.042, yC0, -zC, uj + 0.042, yC1, zC, cYTop, cYSide, 0.72);
      runBox(uj - 0.018, yPinWell, -0.048, uj + 0.018, height, 0.048, cPin, cYTop, 0.78);
    }

    // ---- 1f. Watertight beveled end-caps ONLY at free run ends ----
    const gIn = 0.022;
    const yEndTop = height - gIn;
    const zEndCrest = zCrest - gIn * 0.6;
    const zEndTop = zTop - gIn;
    const zEndMid = zMid - gIn;
    const freeEnds = [];
    if (startFree) freeEnds.push({ uOut: uMin, uIn: uBody0, dir: -1 });
    if (endFree) freeEnds.push({ uOut: uMax, uIn: uBody1, dir: 1 });
    for (const fe of freeEnds) {
      const { uOut, uIn, dir } = fe;
      const tE = tintAtU(uOut);
      const cES = tintOf(cJointSideBase, tE);
      const cET = tintOf(cJointTopBase, tE);
      const cEC = tintOf(cEndCapBase, tE);
      const cEB = tintOf(cEndBotBase, tE);
      const wU = nrm(dir, 0, 0);
      runQuad(pt(uIn, 0, zBase), pt(uOut, 0, zBase), pt(uOut, yFoot, zBase), pt(uIn, yFoot, zBase),
        tintOf(cBotBase, tE), tintOf(cBotBase, tE), tintOf(cFootBase, tE), tintOf(cFootBase, tE), nrm(0, 0, 1));
      runQuad(pt(uOut, 0, -zBase), pt(uIn, 0, -zBase), pt(uIn, yFoot, -zBase), pt(uOut, yFoot, -zBase),
        tintOf(cBotBase, tE), tintOf(cBotBase, tE), tintOf(cFootBase, tE), tintOf(cFootBase, tE), nrm(0, 0, -1));
      runQuad(pt(uIn, yFoot, zBase), pt(uOut, yFoot, zBase), pt(uOut, yMid, zEndMid), pt(uIn, yMid, zMid),
        cES, cES, cES, cES, nrm(dir, 0.35, 1));
      runQuad(pt(uIn, yMid, zMid), pt(uOut, yMid, zEndMid), pt(uOut, yBevel, zEndTop), pt(uIn, yBevel, zTop),
        cES, cES, cES, cES, nrm(dir, 0.2, 1));
      runQuad(pt(uIn, height, zCrest), pt(uOut, yEndTop, zEndCrest), pt(uOut, yEndTop, -zEndCrest), pt(uIn, height, -zCrest),
        cET, cES, cES, cET, nrm(dir, 1, 0));
      runQuad(pt(uIn, yBevel, -zTop), pt(uOut, yBevel, -zEndTop), pt(uOut, yMid, -zEndMid), pt(uIn, yMid, -zMid),
        cES, cES, cES, cES, nrm(dir, 0.2, -1));
      runQuad(pt(uIn, yMid, -zMid), pt(uOut, yMid, -zEndMid), pt(uOut, yFoot, -zBase), pt(uIn, yFoot, -zBase),
        cES, cES, cES, cES, nrm(dir, 0.35, -1));
      runQuad(pt(uOut, 0, -zBase), pt(uOut, 0, zBase), pt(uOut, yFoot, zBase), pt(uOut, yFoot, -zBase),
        cEB, cEB, cEC, cEC, wU);
      runQuad(pt(uOut, yFoot, -zBase), pt(uOut, yFoot, zBase), pt(uOut, yMid, zEndMid), pt(uOut, yMid, -zEndMid),
        cEC, cEC, cEC, cEC, wU);
      runQuad(pt(uOut, yMid, -zEndMid), pt(uOut, yMid, zEndMid), pt(uOut, yEndTop, zEndCrest), pt(uOut, yEndTop, -zEndCrest),
        cEC, cEC, cEC, cEC, wU);
    }
  }

  // ---- 2. Seamless 45-deg mitered concrete junction piers (L-corners, T-junctions, X-crosses, 2x2) ----
  for (let ji = 0; ji < junctions.length; ji++) {
    const j = junctions[ji];
    const cx = j.tx + 0.5;
    const cz = j.ty + 0.5;
    const jTone = 0.96 + ((j.hash % 7) * 0.01);
    const tJ = sampleSun(cx, cz, jTone);
    const cTop = tintOf(cTopBase, tJ);
    const cBev = tintOf(cBevelBase, tJ);
    const cHi = tintOf(cHiBase, tJ);
    const cMid = tintOf(cMidBase, tJ);
    const cFoot = tintOf(cFootBase, tJ);
    const cBot = tintOf(cBotBase, tJ);
    const cPlateTop = tintOf(cYokeTopBase, tJ);
    const cPlateSide = tintOf(cYokeSideBase, tJ);

    // Emit exterior pier faces ONLY on unconnected cardinal sides (zero coplanar overlap with arms).
    const addPierRing = (r0, y0, r1, y1, col0, col1, nyHint) => {
      if (!j.s) b.quad([cx - r0, y0, cz + r0], [cx + r0, y0, cz + r0], [cx + r1, y1, cz + r1], [cx - r1, y1, cz + r1],
        col0, col0, col1, col1, [0, nyHint, 1]);
      if (!j.n) b.quad([cx + r0, y0, cz - r0], [cx - r0, y0, cz - r0], [cx - r1, y1, cz - r1], [cx + r1, y1, cz - r1],
        col0, col0, col1, col1, [0, nyHint, -1]);
      if (!j.e) b.quad([cx + r0, y0, cz + r0], [cx + r0, y0, cz - r0], [cx + r1, y1, cz - r1], [cx + r1, y1, cz + r1],
        col0, col0, col1, col1, [1, nyHint, 0]);
      if (!j.w) b.quad([cx - r0, y0, cz - r0], [cx - r0, y0, cz + r0], [cx - r1, y1, cz + r1], [cx - r1, y1, cz - r1],
        col0, col0, col1, col1, [-1, nyHint, 0]);
    };
    addPierRing(zBase, 0, zBase, yFoot, cBot, cFoot, 0);
    addPierRing(zBase, yFoot, zMid, yMid, cFoot, cMid, 0.54);
    addPierRing(zMid, yMid, zTop, yBevel, cMid, cHi, 0.12);
    addPierRing(zTop, yBevel, zCrest, height, cBev, cTop, 1.0);
    // Framed top cap around an open recessed socket holding the exposed flush brushed-steel corner tie-plate (y === height).
    const pCut = 0.088;
    const yCut = height - 0.014;
    const cCutF = tintOf(cPocketFloorBase, tJ);
    const cCutW = tintOf(cPocketWallBase, tJ);
    b.quad([cx - zCrest, height, cz - zCrest], [cx + zCrest, height, cz - zCrest],
      [cx + zCrest, height, cz - pCut], [cx - zCrest, height, cz - pCut], cTop, cTop, cTop, cTop, up);
    b.quad([cx - zCrest, height, cz + pCut], [cx + zCrest, height, cz + pCut],
      [cx + zCrest, height, cz + zCrest], [cx - zCrest, height, cz + zCrest], cTop, cTop, cTop, cTop, up);
    b.quad([cx - zCrest, height, cz - pCut], [cx - pCut, height, cz - pCut],
      [cx - pCut, height, cz + pCut], [cx - zCrest, height, cz + pCut], cTop, cTop, cTop, cTop, up);
    b.quad([cx + pCut, height, cz - pCut], [cx + zCrest, height, cz - pCut],
      [cx + zCrest, height, cz + pCut], [cx + pCut, height, cz + pCut], cTop, cTop, cTop, cTop, up);
    b.quad([cx - pCut, yCut, cz - pCut], [cx + pCut, yCut, cz - pCut],
      [cx + pCut, yCut, cz + pCut], [cx - pCut, yCut, cz + pCut], cCutF, cCutF, cCutF, cCutF, up);
    b.quad([cx - pCut, yCut, cz - pCut], [cx + pCut, yCut, cz - pCut],
      [cx + pCut, height, cz - pCut], [cx - pCut, height, cz - pCut], cCutF, cCutF, cCutW, cCutW, [0, 0, 1]);
    b.quad([cx + pCut, yCut, cz + pCut], [cx - pCut, yCut, cz + pCut],
      [cx - pCut, height, cz + pCut], [cx + pCut, height, cz + pCut], cCutF, cCutF, cCutW, cCutW, [0, 0, -1]);
    b.quad([cx - pCut, yCut, cz + pCut], [cx - pCut, yCut, cz - pCut],
      [cx - pCut, height, cz - pCut], [cx - pCut, height, cz + pCut], cCutF, cCutF, cCutW, cCutW, [1, 0, 0]);
    b.quad([cx + pCut, yCut, cz - pCut], [cx + pCut, yCut, cz + pCut],
      [cx + pCut, height, cz + pCut], [cx + pCut, height, cz - pCut], cCutF, cCutF, cCutW, cCutW, [-1, 0, 0]);
    b.box(cx - 0.082, yCut, cz - 0.082, cx + 0.082, height, cz + 0.082,
      cPlateTop, cPlateSide, 0.78);

    // Exact 45-deg mitered cardinal sleeves bridging the pier edges to every connected tile edge (+/-0.50).
    const arms = [];
    if (j.e) arms.push({ alongZ: false, uCenter: cx, dir: 1, uEdge: j.tx + 1 });
    if (j.w) arms.push({ alongZ: false, uCenter: cx, dir: -1, uEdge: j.tx });
    if (j.s) arms.push({ alongZ: true, uCenter: cz, dir: 1, uEdge: j.ty + 1 });
    if (j.n) arms.push({ alongZ: true, uCenter: cz, dir: -1, uEdge: j.ty });
    for (const arm of arms) {
      const aPt = arm.alongZ
        ? (u, y, dv) => [cx + dv, y, u]
        : (u, y, dv) => [u, y, cz + dv];
      const aNrm = arm.alongZ
        ? (nu, ny, nv) => [nv, ny, nu]
        : (nu, ny, nv) => [nu, ny, nv];
      const uAt = (r) => arm.uCenter + arm.dir * r;
      const uE = arm.uEdge;
      for (const sgn of [1, -1]) {
        b.quad(aPt(uAt(zBase), 0, sgn * zBase), aPt(uE, 0, sgn * zBase),
          aPt(uE, yFoot, sgn * zBase), aPt(uAt(zBase), yFoot, sgn * zBase),
          cBot, cBot, cFoot, cFoot, aNrm(0, 0, sgn));
        b.quad(aPt(uAt(zBase), yFoot, sgn * zBase), aPt(uE, yFoot, sgn * zBase),
          aPt(uE, yMid, sgn * zMid), aPt(uAt(zMid), yMid, sgn * zMid),
          cFoot, cFoot, cMid, cMid, aNrm(0, 0.54, sgn * 0.84));
        b.quad(aPt(uAt(zMid), yMid, sgn * zMid), aPt(uE, yMid, sgn * zMid),
          aPt(uE, yBevel, sgn * zTop), aPt(uAt(zTop), yBevel, sgn * zTop),
          cMid, cMid, cHi, cHi, aNrm(0, 0.12, sgn));
        b.quad(aPt(uAt(zTop), yBevel, sgn * zTop), aPt(uE, yBevel, sgn * zTop),
          aPt(uE, height, sgn * zCrest), aPt(uAt(zCrest), height, sgn * zCrest),
          cBev, cBev, cTop, cTop, aNrm(0, 1, sgn));
      }
      b.quad(aPt(uAt(zCrest), height, -zCrest), aPt(uE, height, -zCrest),
        aPt(uE, height, zCrest), aPt(uAt(zCrest), height, zCrest), cTop, cTop, cTop, cTop, up);
    }
  }

  // ---- 3. Isolated lone tiles: stacked military field cases baked into the same mesh (-1 DC on Outpost!) ----
  if (isolated.length > 0) {
    const crateBase = createCrateStackGeometry(height);
    const cPos = crateBase.attributes.position.array;
    const cNor = crateBase.attributes.normal.array;
    const cUv = crateBase.attributes.uv.array;
    const cCol = crateBase.attributes.color.array;
    const vCount = crateBase.attributes.position.count;
    for (let ii = 0; ii < isolated.length; ii++) {
      const iso = isolated[ii];
      const wx = iso.tx + 0.5;
      const wz = iso.ty + 0.5;
      // Bounded deterministic yaw (<= +/-0.09 rad tilt) keeps rotated case strictly within tile [0.01, 0.99].
      const yaw = ((((iso.hash % 100) / 100) - 0.5) * 0.18) + ((iso.hash & 1) ? Math.PI * 0.5 : 0);
      const cy = Math.cos(yaw);
      const sy = Math.sin(yaw);
      const tone = 0.92 + (((iso.hash >>> 8) % 15) * 0.01);
      const tint = sampleSun(wx, wz, tone);
      for (let v = 0; v < vCount; v++) {
        const i3 = v * 3;
        const i2 = v * 2;
        const lx = cPos[i3], ly = Math.min(height, cPos[i3 + 1]), lz = cPos[i3 + 2];
        const rx = lx * cy + lz * sy;
        const rz = -lx * sy + lz * cy;
        b.p.push(wx + rx, ly, wz + rz);
        const nx = cNor[i3], ny = cNor[i3 + 1], nz = cNor[i3 + 2];
        b.n.push(nx * cy + nz * sy, ny, -nx * sy + nz * cy);
        b.u.push(cUv[i2], cUv[i2 + 1]);
        b.c.push(
          Math.min(0.59, cCol[i3] * tint.r),
          Math.min(0.59, cCol[i3 + 1] * tint.g),
          Math.min(0.59, cCol[i3 + 2] * tint.b),
        );
      }
    }
    crateBase.dispose();
  }

  const geometry = b.build();
  const posArr = geometry.attributes.position.array;
  let maxY = 0;
  for (let i = 1; i < posArr.length; i += 3) {
    if (posArr[i] > maxY) maxY = posArr[i];
  }
  return {
    geometry,
    stats: {
      runs: runs.length,
      junctions: junctions.length,
      loneCrates: isolated.length,
      sandbagBays: totalSandbagBays,
      tiles: totalTiles,
      tris: geometry.attributes.position.count / 3,
      maxY,
    },
  };
}
