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
import { PALETTE } from './common.js?v=7';
import { TILE_WALL, TILE_DOOR, WALL_H, valueNoiseCanvas, speckleCanvas } from './env_bake.js?v=7';

const CHAMFER = 0.09;
const PARAPET = 0.24; // parapet width on roofed blocks
const ROOF_DROP = 0.2; // roof slab sits this far below the parapet top
const SIDE_UV = 1 / 3.2; // board-formed texture spans 3.2 m x 1.6 m
const TOP_UV = 1 / 2.56;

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

/** Door leaf orientation: true when the wall runs east-west (leaf spans x). */
export function doorIsHorizontal(tiles, w, h, tx, ty) {
  const solid = (x, y) => x >= 0 && y >= 0 && x < w && y < h && (tiles[y * w + x] === TILE_WALL || tiles[y * w + x] === TILE_DOOR);
  const lr = solid(tx - 1, ty) || solid(tx + 1, ty);
  const ud = solid(tx, ty - 1) && solid(tx, ty + 1);
  return lr && !ud;
}

/**
 * Builds the merged wall geometry for a map.
 * Returns { sides, tops } BufferGeometries (either may be empty).
 */
export function buildWallGeometry(field) {
  const { w, h, tiles, wallH, block } = field;
  const sides = new GeoBuilder(SIDE_UV, 1 / 1.6);
  const tops = new GeoBuilder(TOP_UV);

  // Squint test: caps must sit well below operators and sites in value, and the
  // faces the camera sees must not sink to black. Scaled here rather than in the
  // shared PALETTE (linear multipliers: caps down, sides up and slightly warmer
  // to cancel the sky tint they pick up in shadow).
  const cSide = new THREE.Color(PALETTE.wallSide).multiplyScalar(1.9).multiply(new THREE.Color(1.22, 1.0, 0.8));
  const cCap = new THREE.Color(PALETTE.wallCap).multiplyScalar(0.5);
  const cTrim = new THREE.Color(PALETTE.wallTrim).multiplyScalar(0.62);
  const cRoof = new THREE.Color(0x4b5058);
  const cRoofAo = cRoof.clone().multiplyScalar(0.55);
  const cInner = cSide.clone().multiplyScalar(0.7);
  const cFrame = new THREE.Color(0x565c65);
  const cFrameTop = new THREE.Color(PALETTE.wallTrim).multiplyScalar(0.55);
  const shade = (k) => cSide.clone().multiplyScalar(k);

  const hAt = (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? 0 : wallH[y * w + x]);
  const isBlock = (x, y) => x >= 0 && y >= 0 && x < w && y < h && block[y * w + x] === 1;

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
        const ym = Math.min(yb + 0.55, yEdge);
        // A wall sticking out next to either end makes that end a concave corner.
        const latAx = Math.sign(ax - bx), latAz = Math.sign(az - bz);
        const endA = hAt(tx + DX[d] + latAx, ty + DZ[d] + latAz) > yb + 0.3 ? 0.58 : 1;
        const endB = hAt(tx + DX[d] - latAx, ty + DZ[d] - latAz) > yb + 0.3 ? 0.58 : 1;
        const base = 0.46;
        const mid = 0.9;
        sides.quad(
          [ax, yb, az], [bx, yb, bz], [bx, ym, bz], [ax, ym, az],
          shade(base * endA), shade(base * endB), shade(mid * endB), shade(mid * endA), want,
        );
        if (yEdge > ym + 1e-4) {
          sides.quad(
            [ax, ym, az], [bx, ym, bz], [bx, yEdge, bz], [ax, yEdge, az],
            shade(mid * endA), shade(mid * endB), shade(endB), shade(endA), want,
          );
        }
        // Chamfer: from the edge line up to the (inset) top vertices.
        const prev = (d + 3) % 4;
        const next = (d + 1) % 4;
        const tax = ax - DX[d] * c + (exp[prev] ? -DX[prev] * c : 0);
        const taz = az - DZ[d] * c + (exp[prev] ? -DZ[prev] * c : 0);
        const tbx = bx - DX[d] * c + (exp[next] ? -DX[next] * c : 0);
        const tbz = bz - DZ[d] * c + (exp[next] ? -DZ[next] * c : 0);
        tops.quad(
          [ax, yEdge, az], [bx, yEdge, bz], [tbx, yTop, tbz], [tax, yTop, taz],
          cTrim, cTrim, cTrim, cTrim, [DX[d], 1, DZ[d]],
        );
      }

      // ---- Concave-corner fillers (close the chamfer ends of the two neighbours).
      for (let k = 0; k < 4; k++) {
        const sx = k === 0 || k === 3 ? -1 : 1; // NW, NE, SE, SW
        const sz = k < 2 ? -1 : 1;
        if (Math.abs(hAt(tx + sx, ty) - H) > 1e-3 || Math.abs(hAt(tx, ty + sz) - H) > 1e-3) continue;
        if (hAt(tx + sx, ty + sz) >= H - 1e-3) continue;
        const cx = tx + (sx > 0 ? 1 : 0);
        const cz = ty + (sz > 0 ? 1 : 0);
        tops.tri([cx - sx * c, yTop, cz], [cx, yTop, cz], [cx, yEdge, cz], cTrim, cTrim, cTrim, [0, 0, sz]);
        tops.tri([cx, yEdge, cz], [cx, yTop, cz], [cx, yTop, cz - sz * c], cTrim, cTrim, cTrim, [sx, 0, 0]);
      }

      // ---- Top. 4x4 vertex grid: the outer ring is inset where the edge is chamfered.
      const xs = [tx, tx + PARAPET, tx + 1 - PARAPET, tx + 1];
      const zs = [ty, ty + PARAPET, ty + 1 - PARAPET, ty + 1];
      const gx = (i, j) => (i === 0 && exp[3] ? xs[0] + c : i === 3 && exp[1] ? xs[3] - c : xs[i]);
      const gz = (i, j) => (j === 0 && exp[0] ? zs[0] + c : j === 3 && exp[2] ? zs[3] - c : zs[j]);
      const up = [0, 1, 0];
      if (!block[ty * w + tx]) {
        tops.quad(
          [gx(0, 0), yTop, gz(0, 0)], [gx(3, 0), yTop, gz(3, 0)], [gx(3, 3), yTop, gz(3, 3)], [gx(0, 3), yTop, gz(0, 3)],
          cCap, cCap, cCap, cCap, up,
        );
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
          const col = (vi, vj) => (isRoof ? (vertexDark(vi, vj) ? cRoofAo : cRoof) : cCap);
          tops.quad(
            [gx(i, j), y, gz(i, j)], [gx(i + 1, j), y, gz(i + 1, j)],
            [gx(i + 1, j + 1), y, gz(i + 1, j + 1)], [gx(i, j + 1), y, gz(i, j + 1)],
            col(i, j), col(i + 1, j), col(i + 1, j + 1), col(i, j + 1), up,
          );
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
    }
  }

  // ---- Door frames: jambs + a slim lintel beam. Static, so they survive a breach;
  //      the lintel is narrow so the doorway floor stays visible from above.
  for (let ty = 0; ty < h; ty++) {
    for (let tx = 0; tx < w; tx++) {
      if (tiles[ty * w + tx] !== TILE_DOOR) continue;
      const horiz = doorIsHorizontal(tiles, w, h, tx, ty);
      const J = 0.1; // jamb thickness
      const D0 = 0.3, D1 = 0.7; // frame depth across the wall
      const yL = WALL_H - 0.22;
      if (horiz) {
        tops.box(tx, 0, ty + D0, tx + J, WALL_H, ty + D1, cFrameTop, cFrame, 0.5);
        tops.box(tx + 1 - J, 0, ty + D0, tx + 1, WALL_H, ty + D1, cFrameTop, cFrame, 0.5);
        tops.box(tx + J, yL, ty + 0.38, tx + 1 - J, WALL_H, ty + 0.62, cFrameTop, cFrame, 0.8);
      } else {
        tops.box(tx + D0, 0, ty, tx + D1, WALL_H, ty + J, cFrameTop, cFrame, 0.5);
        tops.box(tx + D0, 0, ty + 1 - J, tx + D1, WALL_H, ty + 1, cFrameTop, cFrame, 0.5);
        tops.box(tx + 0.38, yL, ty + J, tx + 0.62, WALL_H, ty + 1 - J, cFrameTop, cFrame, 0.8);
      }
    }
  }

  return { sides: sides.build(), tops: tops.build() };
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
    const tone = 196 + Math.floor(rng() * 48);
    g.fillStyle = `rgb(${tone},${tone},${tone})`;
    g.fillRect(0, y, W, bh);
    // Wood-grain streaks pressed into the concrete (wrapped in x so it tiles).
    for (let k = 0; k < 26; k++) {
      const sx = rng() * W;
      const sy = y + 2 + rng() * (bh - 4);
      const len = 40 + rng() * 180;
      g.fillStyle = rng() > 0.5 ? 'rgba(0,0,0,0.085)' : 'rgba(255,255,255,0.075)';
      g.fillRect(sx, sy, len, 1);
      g.fillRect(sx - W, sy, len, 1);
    }
    // Butt joint between two boards of the same course.
    const jx = rng() * W;
    g.fillStyle = 'rgba(0,0,0,0.3)';
    g.fillRect(jx, y + 1, 1.5, bh - 2);
    // Course seam: a dark line with a light fin of grout below it.
    g.fillStyle = 'rgba(0,0,0,0.38)';
    g.fillRect(0, y, W, 1.5);
    g.fillStyle = 'rgba(255,255,255,0.14)';
    g.fillRect(0, y + 1.5, W, 1);
  }
  // Tie holes on a 0.8 m grid.
  for (let row = 0; row < 2; row++) {
    for (let col = 0; col < 4; col++) {
      const x = (col + 0.5) * (W / 4);
      const y = (row + 0.5) * (Hh / 2);
      g.fillStyle = 'rgba(0,0,0,0.5)';
      g.beginPath();
      g.arc(x, y, 3.2, 0, Math.PI * 2);
      g.fill();
      g.strokeStyle = 'rgba(255,255,255,0.2)';
      g.lineWidth = 1;
      g.beginPath();
      g.arc(x, y + 0.6, 4.2, 0.1 * Math.PI, 0.9 * Math.PI);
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
  g.save();
  g.globalCompositeOperation = 'overlay';
  g.globalAlpha = 0.5;
  g.drawImage(valueNoiseCanvas(S, 5, rng, 4, 70, 186), 0, 0);
  g.globalAlpha = 0.28;
  g.drawImage(speckleCanvas(S, rng, 80), 0, 0);
  g.restore();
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

/** Door leaf: muted steel-framed timber door (no amber: amber is for objectives). */
export function createDoorLeafTexture(renderer) {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 128;
  const g = c.getContext('2d');
  g.fillStyle = '#8a7763';
  g.fillRect(0, 0, 128, 128);
  for (let x = 0; x < 128; x += 21) {
    g.fillStyle = (x / 21) % 2 === 0 ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.08)';
    g.fillRect(x, 0, 20, 128);
    g.fillStyle = 'rgba(0,0,0,0.35)';
    g.fillRect(x + 20, 0, 1.5, 128);
  }
  // Steel edge frame, kick plate and a push bar.
  g.strokeStyle = '#484d56';
  g.lineWidth = 9;
  g.strokeRect(4, 4, 120, 120);
  g.fillStyle = '#5a606a';
  g.fillRect(8, 96, 112, 24);
  g.fillStyle = '#aab1ba';
  g.fillRect(22, 58, 84, 7);
  g.fillStyle = 'rgba(0,0,0,0.4)';
  g.fillRect(22, 65, 84, 2);
  return finishTexture(c, renderer, false);
}

// ---- Cover prop geometries (unit tile space: x,z in [-0.5, 0.5], y from 0) -------

/**
 * Thin (penetrable) cover: a plywood hoarding crate with an amber band, the only
 * amber on architecture. Sides reach the tile edge so neighbours merge into one
 * larger crate; free edges are inset per instance.
 */
export function createThinCoverGeometry(height) {
  const b = new GeoBuilder(1);
  const wood = new THREE.Color(PALETTE.coverWood).lerp(new THREE.Color(0.2, 0.2, 0.2), 0.3);
  const woodLo = wood.clone().multiplyScalar(0.5);
  const amber = new THREE.Color(PALETTE.objective);
  // Amber-marked, not amber: the lid is plain timber with one painted stripe.
  const lid = wood.clone().multiplyScalar(0.8);
  const stripe = amber.clone().multiplyScalar(0.8);
  const y1 = height * 0.66;
  const y2 = height * 0.82;
  const s = 0.5;
  const ring = [[-s, s, s, s, 0, 0, 1], [s, -s, -s, -s, 0, 0, -1], [s, s, s, -s, 1, 0, 0], [-s, -s, -s, s, -1, 0, 0]];
  for (const [xa, za, xb, zb, nx, ny, nz] of ring) {
    const want = [nx, ny, nz];
    b.quad([xa, 0, za], [xb, 0, zb], [xb, y1, zb], [xa, y1, za], woodLo, woodLo, wood, wood, want);
    b.quad([xa, y1, za], [xb, y1, zb], [xb, y2, zb], [xa, y2, za], amber, amber, amber, amber, want);
    b.quad([xa, y2, za], [xb, y2, zb], [xb, height, zb], [xa, height, za], wood, wood, wood, wood, want);
  }
  const up = [0, 1, 0];
  const strip = (z0, z1, col) => b.quad([-s, height, z0], [s, height, z0], [s, height, z1], [-s, height, z1], col, col, col, col, up);
  strip(-s, 0.2, lid);
  strip(0.2, 0.34, stripe);
  strip(0.34, s, lid);
  return b.build();
}

/** Jersey barrier, exactly one tile long (so runs connect), running along x. */
export function createJerseyGeometry(height) {
  const xHalf = 0.5;
  const zBase = 0.38;
  const zMid = 0.24;
  const zTop = 0.17;
  const yFoot = 0.12;
  const yMid = 0.34;
  const shape = new THREE.Shape();
  shape.moveTo(-zBase, 0);
  shape.lineTo(zBase, 0);
  shape.lineTo(zBase, yFoot);
  shape.lineTo(zMid, yMid);
  shape.lineTo(zTop, height);
  shape.lineTo(-zTop, height);
  shape.lineTo(-zMid, yMid);
  shape.lineTo(-zBase, yFoot);
  shape.closePath();
  const geo = new THREE.ExtrudeGeometry(shape, { depth: xHalf * 2, bevelEnabled: false, steps: 1 });
  geo.translate(0, 0, -xHalf);
  geo.rotateY(Math.PI / 2);
  const flat = geo.index ? geo.toNonIndexed() : geo;
  flat.computeVertexNormals();
  const pos = flat.attributes.position;
  const nor = flat.attributes.normal;
  const colors = new Float32Array(pos.count * 3);
  const uv = new Float32Array(pos.count * 2);
  const base = new THREE.Color(PALETTE.coverConcrete);
  const tmp = new THREE.Color();
  for (let i = 0; i < pos.count; i++) {
    const py = pos.getY(i);
    const k = py > height - 0.01 ? 1.35 : py > yMid - 0.01 ? 0.95 : py > 0.01 ? 0.72 : 0.42;
    tmp.copy(base).multiplyScalar(k);
    colors[i * 3] = tmp.r;
    colors[i * 3 + 1] = tmp.g;
    colors[i * 3 + 2] = tmp.b;
    const flatTop = Math.abs(nor.getY(i)) > 0.6;
    uv[i * 2] = pos.getX(i) * 0.7;
    uv[i * 2 + 1] = (flatTop ? pos.getZ(i) : py) * 0.7;
  }
  flat.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  flat.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  return flat;
}

/** Isolated low cover: two stacked field crates (reads as hard, waist-high cover). */
export function createCrateStackGeometry(height) {
  const b = new GeoBuilder(1);
  const body = new THREE.Color(0x5d6258);
  const bodyTop = new THREE.Color(0x7b8174);
  const batten = new THREE.Color(0x45493f);
  const battenTop = new THREE.Color(0x646a5c);
  const h1 = height * 0.6;
  // Lower crate with corner battens and a rim.
  b.box(-0.42, 0, -0.42, 0.42, h1, 0.42, bodyTop, body, 0.5);
  for (const [sx, sz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
    b.box(sx * 0.44 - 0.05, 0, sz * 0.44 - 0.05, sx * 0.44 + 0.05, h1 + 0.01, sz * 0.44 + 0.05, battenTop, batten, 0.5);
  }
  // Upper, smaller crate, slightly off-centre.
  b.box(-0.34, h1, -0.26, 0.26, height, 0.3, bodyTop, body, 0.75);
  b.box(-0.36, height - 0.07, -0.28, 0.28, height + 0.01, -0.2, battenTop, batten, 1);
  b.box(-0.36, height - 0.07, 0.24, 0.28, height + 0.01, 0.32, battenTop, batten, 1);
  return b.build();
}
