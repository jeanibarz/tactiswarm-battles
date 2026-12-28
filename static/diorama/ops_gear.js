/**
 * Procedural operator geometry baking primitives, anatomical head/body builders
 * and visor geometry builder (DOM-free, imported by ops_weapons.js and operators.js).
 */
import * as THREE from '../vendor/three.module.min.js';
import {
  TAU, THIGH, SHIN, HIP_W, SHOULDER_Y, NECK_Y, HEAD_SCALE, UARM, FARM, B_PELVIS, B_CHEST, B_HEAD, B_THIGH_L, B_SHIN_L, B_FOOT_L, B_THIGH_R, B_SHIN_R, B_FOOT_R, B_UARM_L, B_FARM_L, B_UARM_R, B_FARM_R, MID_RIPSTOP, MID_CORDURA, MID_KEVLAR, MID_TITANIUM, MID_SKIN, MID_KNIT, MID_SHEMAGH, MID_LEATHER, MID_RUBBER, MID_GUNMETAL, MID_STEEL, MID_WOOD, MID_POLYMER, MID_OPTIC, MID_CANVAS, MID_PATCH, COL, MAT_FATIGUE, MAT_SKIN, MAT_RUBBER, MAT_LEATHER, MAT_FDE, MAT_ARMOR, MAT_ALTYN, MAT_GUN, MAT_STEEL, MAT_OPTIC, clamp, PALETTE, lerp, smooth01,
} from './ops_constants.js?v=6';
import {
  WRIST_Y, armSurface, beltSide, buildBootLaces, buildBootSole, buildBootUpper, buildHand, buildJacketHem, buildKneePad, buildSleeve, buildTrouserLeg, legSurface, strapBand,
} from './ops_limbs.js?v=6';
import {
  CT_SHIRT, CT_TROUSERS, CT_WEB, HOLDS, T_STRAP, band, buildMantle, buildOutfit, buildThighPockets, onCloth, onFace, roundRect, softPad, trunkSurface,
} from './ops_torso.js?v=4';
import { SHIELDS, SLUNG_LENGTH, shieldParts } from './ops_shield.js?v=4';
import { HOOD_HEX, SKULL, buildHeadGlass, buildHeadgear, wearsHoodMask } from './ops_headgear.js?v=4';

// ---------------- Geometry baking (merged, vertex coloured, skinned, `pbr` attribute) ----------------
export const _m4 = new THREE.Matrix4();
export const _q = new THREE.Quaternion();
export const _e = new THREE.Euler();
export const _p = new THREE.Vector3();
export const _s = new THREE.Vector3();
export const _a = new THREE.Vector3();
export const _b = new THREE.Vector3();
export const _yAxis = new THREE.Vector3(0, 1, 0);
export const _tmpCol = new THREE.Color();
const PI_2 = Math.PI * 0.5;

export function inferMatId(rough, metal) {
  if (metal >= 0.85) return rough <= 0.15 ? MID_OPTIC : MID_STEEL;
  if (metal >= 0.55) return MID_GUNMETAL;
  if (metal >= 0.25) return MID_TITANIUM;
  if (rough >= 0.86) return MID_CORDURA;
  if (rough >= 0.80) return MID_RIPSTOP;
  if (rough >= 0.68) return MID_RUBBER;
  if (rough >= 0.60) return MID_SKIN;
  if (rough >= 0.54) return MID_LEATHER;
  return MID_KEVLAR;
}

// Adds `geom` to `list`, rigidly bound to `bone` (the part is authored in that bone's frame).
export function part(list, bone, geom, hex, glow, px, py, pz, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1, rough = 0.68, metal = 0.04, matId = -1, ao = 1.0) {
  const g = geom; // temporary geometry baked and disposed inside bake()
  _e.set(rx, ry, rz);
  _q.setFromEuler(_e);
  _p.set(px, py, pz);
  _s.set(sx, sy, sz);
  _m4.compose(_p, _q, _s);
  g.applyMatrix4(_m4);
  const mid = matId >= 0 ? matId : inferMatId(rough, metal);
  list.push({ g, hex, glow, rough, metal, bone, matId: mid, ao });
}

// Tapered cylinder between two points (a -> b), radius ra at a and rb at b.
export function limb(list, bone, ax, ay, az, bx, by, bz, ra, rb, hex, seg = 12, rough = 0.84, metal = 0.0, openEnded = true, matId = -1, ao = 1.0) {
  _a.set(ax, ay, az);
  _b.set(bx, by, bz);
  const len = _a.distanceTo(_b);
  const g = new THREE.CylinderGeometry(rb, ra, len, seg, 1, openEnded);
  _b.sub(_a).normalize();
  _q.setFromUnitVectors(_yAxis, _b);
  _p.set((ax + bx) * 0.5, (ay + by) * 0.5, (az + bz) * 0.5);
  _s.set(1, 1, 1);
  _m4.compose(_p, _q, _s);
  g.applyMatrix4(_m4);
  const mid = matId >= 0 ? matId : inferMatId(rough, metal);
  list.push({ g, hex, glow: 0, rough, metal, bone, matId: mid, ao });
}

// Anatomically sculpted lathe limb aligned from a -> b using [[t (0..1), rx, rz?, ox?, oz?, fAmp?, fN?, fPh?], ...] profile
// Because (0,1,0)->(0,-1,0) maps local +X to bone -X, ox > 0 shifts anterior (+X) and oz > 0 shifts right (+Z).
export function limbLathe(list, bone, ax, ay, az, bx, by, bz, profile, segs, hex, mat, matId, ao = 1.0) {
  _a.set(ax, ay, az);
  _b.set(bx, by, bz);
  const len = _a.distanceTo(_b);
  // Build radial rings directly with welded seam normals, asymmetric offsets & harmonic cloth folds
  const rings = profile.length;
  const pos = new Float32Array(rings * segs * 3);
  const idx = [];
  for (let r = 0; r < rings; r++) {
    const pt = profile[r];
    const y = (pt[0] - 0.5) * len;
    const rx = pt[1];
    const rz = pt.length > 2 ? pt[2] : rx;
    const ox = pt.length > 3 ? pt[3] : 0;
    const oz = pt.length > 4 ? pt[4] : 0;
    const fAmp = pt.length > 5 ? pt[5] : 0;
    const fN = pt.length > 6 ? pt[6] : 0;
    const fPh = pt.length > 7 ? pt[7] : 0;
    for (let c = 0; c < segs; c++) {
      const th = (c / segs) * TAU;
      const mod = fAmp !== 0 ? (1 + fAmp * Math.cos(fN * th + fPh)) : 1;
      const k = (r * segs + c) * 3;
      pos[k] = -ox + Math.cos(th) * rx * mod;
      pos[k + 1] = y;
      pos[k + 2] = oz + Math.sin(th) * rz * mod;
    }
  }
  for (let r = 0; r < rings - 1; r++) {
    for (let c = 0; c < segs; c++) {
      const c1 = (c + 1) % segs;
      const a0 = r * segs + c;
      const b0 = r * segs + c1;
      const a1 = a0 + segs;
      const b1 = b0 + segs;
      // Outward CCW winding around +Y (cos(th), sin(th) as y increases)
      idx.push(a0, a1, b0, b0, a1, b1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  _b.sub(_a).normalize();
  _q.setFromUnitVectors(_yAxis, _b);
  _p.set((ax + bx) * 0.5, (ay + by) * 0.5, (az + bz) * 0.5);
  _s.set(1, 1, 1);
  _m4.compose(_p, _q, _s);
  g.applyMatrix4(_m4);
  list.push({ g, hex, glow: 0, rough: mat[0], metal: mat[1], bone, matId, ao });
}

// Minimal 24-vertex, 44-triangle indexed chamfered box (welded outward normals, ~6.8x fewer tris than ExtrudeGeometry!)
export function chamferBox(w, h, d, bevel = 0.008, _bevelSegs = 1) {
  const b = Math.min(bevel, w * 0.36, h * 0.36, d * 0.36);
  const ix = Math.max(0.0004, w * 0.5 - b);
  const iy = Math.max(0.0004, h * 0.5 - b);
  const iz = Math.max(0.0004, d * 0.5 - b);
  const pos = [];
  const idx = [];
  const vid = (sx, sy, sz, ax) => ((sx > 0 ? 4 : 0) + (sy > 0 ? 2 : 0) + (sz > 0 ? 1 : 0)) * 3 + ax;
  for (let c = 0; c < 8; c++) {
    const sx = (c & 4) ? 1 : -1;
    const sy = (c & 2) ? 1 : -1;
    const sz = (c & 1) ? 1 : -1;
    pos.push(sx * (ix + b), sy * iy, sz * iz);
    pos.push(sx * ix, sy * (iy + b), sz * iz);
    pos.push(sx * ix, sy * iy, sz * (iz + b));
  }
  const pushTri = (a, b1, c1, nx, ny, nz) => {
    const ax = pos[a * 3], ay = pos[a * 3 + 1], az = pos[a * 3 + 2];
    const ux = pos[b1 * 3] - ax, uy = pos[b1 * 3 + 1] - ay, uz = pos[b1 * 3 + 2] - az;
    const vx = pos[c1 * 3] - ax, vy = pos[c1 * 3 + 1] - ay, vz = pos[c1 * 3 + 2] - az;
    const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
    if (cx * nx + cy * ny + cz * nz >= 0) idx.push(a, b1, c1);
    else idx.push(a, c1, b1);
  };
  const quad = (a, b1, c1, d1, nx, ny, nz) => {
    pushTri(a, b1, c1, nx, ny, nz);
    pushTri(a, c1, d1, nx, ny, nz);
  };
  for (const s of [-1, 1]) {
    quad(vid(s, -1, -1, 0), vid(s, 1, -1, 0), vid(s, 1, 1, 0), vid(s, -1, 1, 0), s, 0, 0);
    quad(vid(-1, s, -1, 1), vid(1, s, -1, 1), vid(1, s, 1, 1), vid(-1, s, 1, 1), 0, s, 0);
    quad(vid(-1, -1, s, 2), vid(1, -1, s, 2), vid(1, 1, s, 2), vid(-1, 1, s, 2), 0, 0, s);
  }
  for (const s1 of [-1, 1]) {
    for (const s2 of [-1, 1]) {
      quad(vid(-1, s1, s2, 1), vid(1, s1, s2, 1), vid(1, s1, s2, 2), vid(-1, s1, s2, 2), 0, s1, s2);
      quad(vid(s1, -1, s2, 0), vid(s1, 1, s2, 0), vid(s1, 1, s2, 2), vid(s1, -1, s2, 2), s1, 0, s2);
      quad(vid(s1, s2, -1, 0), vid(s1, s2, 1, 0), vid(s1, s2, 1, 1), vid(s1, s2, -1, 1), s1, s2, 0);
    }
  }
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      for (const sz of [-1, 1]) {
        pushTri(vid(sx, sy, sz, 0), vid(sx, sy, sz, 1), vid(sx, sy, sz, 2), sx, sy, sz);
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

// Drops the quads (index pairs of triangles) that `keep` rejects, and the vertices only they used.
function keepQuads(g, keep) {
  const src = g.index.array;
  const used = new Int32Array(g.attributes.position.count).fill(-1);
  const idx = [];
  let n = 0;
  for (let q = 0; q < src.length / 6; q++) {
    if (!keep(q)) continue;
    for (let k = 0; k < 6; k++) {
      const v = src[q * 6 + k];
      if (used[v] < 0) used[v] = n++;
      idx.push(used[v]);
    }
  }
  for (const name of Object.keys(g.attributes)) {
    const a = g.attributes[name];
    const out = new Float32Array(n * a.itemSize);
    used.forEach((to, v) => {
      if (to >= 0) for (let c = 0; c < a.itemSize; c++) out[to * a.itemSize + c] = a.array[v * a.itemSize + c];
    });
    g.setAttribute(name, new THREE.BufferAttribute(out, a.itemSize));
  }
  g.setIndex(idx);
  return g;
}

// Builds a smooth sculpted anatomical human head (brow ridge, deep orbital sockets, continuous nasal bridge & tip, cheekbones, jaw taper)
// Welds iu=0 and iu=segU so the center-front nose/forehead normal seam disappears completely.
export function evalHeadEllipsoid(phi, th, ryScale, radOffset = 0) {
  const sp = Math.sin(phi);
  const cp = Math.cos(phi);
  const ct = Math.cos(th);
  const st = Math.sin(th);
  let rx = SKULL[0];
  let rz = SKULL[2];
  if (cp < 0) {
    const jawT = clamp(-cp, 0, 1);
    rz *= 1.0 - 0.18 * jawT * jawT;
    if (ct > 0) rx *= 1.0 + 0.05 * (1 - jawT) - 0.08 * jawT * jawT;
  }
  let bump = 0;
  if (ct > 0.2) {
    const faceMask = smooth01((ct - 0.2) / 0.55);
    const brow = Math.exp(-Math.pow((phi - 1.32) / 0.11, 2)) * Math.exp(-Math.pow(st / 0.56, 2));
    const eyeL = Math.exp(-Math.pow((phi - 1.50) / 0.11, 2) - Math.pow((st - 0.32) / 0.15, 2));
    const eyeR = Math.exp(-Math.pow((phi - 1.50) / 0.11, 2) - Math.pow((st + 0.32) / 0.15, 2));
    const noseLen = smooth01((phi - 1.34) / 0.18) * (1.0 - smooth01((phi - 1.72) / 0.14));
    const noseProfile = noseLen * (0.45 + 0.72 * Math.exp(-Math.pow((phi - 1.66) / 0.12, 2)));
    const nose = noseProfile * Math.exp(-Math.pow(st / 0.145, 2));
    const cheek = Math.exp(-Math.pow((phi - 1.72) / 0.16, 2)) * Math.exp(-Math.pow((Math.abs(st) - 0.44) / 0.20, 2));
    const chin = Math.exp(-Math.pow((phi - 2.18) / 0.22, 2)) * Math.exp(-Math.pow(st / 0.36, 2));
    bump = faceMask * (0.014 * brow - 0.016 * (eyeL + eyeR) + 0.019 * nose + 0.008 * cheek + 0.010 * chin);
  }
  // Rounder than an ellipsoid above the brow, so a bare head is not egg-shaped
  const round = cp > 0 ? Math.pow(Math.max(sp, 1e-9), 1 - 0.28 * smooth01(cp / 0.5)) : sp;
  return [
    (rx + bump + radOffset) * round * ct,
    (SKULL[1] * ryScale + radOffset) * cp,
    (rz + bump * 0.25 + radOffset) * round * st,
  ];
}

// `slitOnly` keeps just the face area behind a balaclava's eye slit: the rest of the head can never be seen there.
export function buildAnatomicalHeadGeometry(ryScale = 1.11, slitOnly = false) {
  const segU = 56;
  const segV = 40;
  const pos = new Float32Array((segV + 1) * segU * 3);
  const vcol = new Float32Array((segV + 1) * segU * 3);
  const idx = [];
  for (let iv = 0; iv <= segV; iv++) {
    const phi = (iv / segV) * Math.PI;
    for (let iu = 0; iu < segU; iu++) {
      const th = (iu / segU) * TAU;
      const ct = Math.cos(th);
      const st = Math.sin(th);
      const p = evalHeadEllipsoid(phi, th, ryScale, 0);
      const k = (iv * segU + iu) * 3;
      pos[k] = p[0]; pos[k + 1] = p[1]; pos[k + 2] = p[2];
      // Subtle linear facial AO/tone shading (orbital sockets, lid crease, brow shadow, nose bridge highlight, warm cheeks, jaw shadow)
      let mr = 1.0; let mg = 1.0; let mb = 1.0;
      if (ct > 0.15) {
        const faceMask = smooth01((ct - 0.15) / 0.55);
        const eyeL = Math.exp(-Math.pow((phi - 1.50) / 0.11, 2) - Math.pow((st - 0.32) / 0.155, 2));
        const eyeR = Math.exp(-Math.pow((phi - 1.50) / 0.11, 2) - Math.pow((st + 0.32) / 0.155, 2));
        const socket = Math.min(1, eyeL + eyeR);
        const lidL = Math.exp(-Math.pow((phi - 1.43) / 0.055, 2) - Math.pow((st - 0.32) / 0.16, 2));
        const lidR = Math.exp(-Math.pow((phi - 1.43) / 0.055, 2) - Math.pow((st + 0.32) / 0.16, 2));
        const lid = Math.min(1, lidL + lidR);
        const browL = Math.exp(-Math.pow((phi - 1.335) / 0.055, 2) - Math.pow((st - 0.31) / 0.18, 2));
        const browR = Math.exp(-Math.pow((phi - 1.335) / 0.055, 2) - Math.pow((st + 0.31) / 0.18, 2));
        const browSh = Math.min(1, browL + browR);
        const glabella = Math.exp(-Math.pow((phi - 1.42) / 0.10, 2) - Math.pow(st / 0.12, 2));
        const noseHi = Math.exp(-Math.pow((phi - 1.56) / 0.16, 2) - Math.pow(st / 0.085, 2));
        const noseSide = Math.exp(-Math.pow((phi - 1.55) / 0.15, 2)) * Math.exp(-Math.pow((Math.abs(st) - 0.155) / 0.065, 2));
        const cheek = Math.exp(-Math.pow((phi - 1.66) / 0.14, 2)) * Math.exp(-Math.pow((Math.abs(st) - 0.40) / 0.22, 2));
        const shade = 1.0 - faceMask * (0.62 * socket + 0.24 * lid + 0.44 * browSh + 0.30 * glabella + 0.14 * noseSide) + faceMask * 0.08 * noseHi;
        const warmth = faceMask * cheek;
        const jawSh = clamp((-Math.cos(phi) - 0.35) / 0.65, 0, 1) * 0.18;
        mr = clamp(shade * (1.0 + 0.06 * warmth) - jawSh, 0.28, 1.08);
        mg = clamp(shade * (1.0 - 0.05 * socket - 0.02 * warmth) - jawSh * 1.05, 0.24, 1.04);
        mb = clamp(shade * (1.0 - 0.07 * socket - 0.06 * warmth) - jawSh * 1.08, 0.22, 1.02);
      }
      vcol[k] = mr; vcol[k + 1] = mg; vcol[k + 2] = mb;
    }
  }
  for (let iv = 0; iv < segV; iv++) {
    for (let iu = 0; iu < segU; iu++) {
      const iu1 = (iu + 1) % segU;
      const a0 = iv * segU + iu;
      const b0 = iv * segU + iu1;
      const a1 = (iv + 1) * segU + iu;
      const b1 = (iv + 1) * segU + iu1;
      // Outward CCW winding around +Y with th=0 at +X, phi=0 at +Y
      idx.push(a0, b0, a1, b0, b1, a1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.BufferAttribute(vcol, 3));
  g.setIndex(idx);
  g.computeVertexNormals(); // before culling, so the kept rim shades as part of the full head
  return slitOnly ? keepQuads(g, (q) => {
    const iv = Math.floor(q / segU);
    const phi = ((iv + 0.5) / segV) * Math.PI;
    const th = ((q % segU) + 0.5) / segU * TAU;
    return phi > 1.02 && phi < 2.02 && Math.cos(th) > 0.52;
  }) : g;
}

// Single conformal welded shell matching evalHeadEllipsoid (+0.0045 radial offset).
// mode: 'balaclava' (superellipse eye slit), 'hood' (closed, for a rubber hood mask), 'balaclava_lower' (unhelmeted lower/sides behind hair), 'hair' (crown + tapered sideburns + full occiput).
// `underHelmet` leaves out the crown, which a worn helmet hides completely.
export function buildBalaclavaShellGeometry(ryScale = 1.10, mode = 'balaclava', underHelmet = false) {
  const segU = 40;
  const segV = 26;
  const radOff = (mode === 'hair' ? 0.0065 : 0.0072) / HEAD_SCALE;
  const nVerts = (segV + 1) * segU;
  const vPhi = new Float32Array(nVerts);
  const vTh = new Float32Array(nVerts);
  const vInKept = new Uint8Array(nVerts);
  const vInEye = new Uint8Array(nVerts);
  const idx = [];
  const eyeCy = 0.014;
  const eyeRx = 0.54;
  const eyeRy = 0.028;
  const evalEyeDist = (thW, yOff) => (
    Math.abs(thW) < Math.PI * 0.5
      ? Math.pow(Math.abs(thW) / eyeRx, 3.0) + Math.pow(Math.abs(yOff - eyeCy) / eyeRy, 3.0)
      : 99.0
  );
  for (let iv = 0; iv <= segV; iv++) {
    const phi = (iv / segV) * Math.PI;
    for (let iu = 0; iu < segU; iu++) {
      const th = (iu / segU) * TAU;
      const vi = iv * segU + iu;
      vPhi[vi] = phi;
      vTh[vi] = th;
    }
  }
  const isHairQuad = (thW, yOff) => {
    const ath = Math.abs(thW);
    if (ath >= 1.40) return yOff >= -0.060;
    if (ath >= 1.02) {
      const sbT = (ath - 1.02) / 0.38;
      return yOff >= lerp(0.050, -0.058, smooth01(sbT));
    }
    const frontT = ath / 1.02;
    return yOff >= 0.056 - 0.012 * frontT * frontT;
  };
  for (let iv = 0; iv < segV; iv++) {
    const phiMid = ((iv + 0.5) / segV) * Math.PI;
    const yOff = SKULL[1] * ryScale * Math.cos(phiMid);
    for (let iu = 0; iu < segU; iu++) {
      let thMid = ((iu + 0.5) / segU) * TAU;
      if (thMid > Math.PI) thMid -= TAU;
      const inEyeSlit = mode !== 'hood' && evalEyeDist(thMid, yOff) < 1.0;
      const iu1 = (iu + 1) % segU;
      const a0 = iv * segU + iu;
      const b0 = iv * segU + iu1;
      const a1 = (iv + 1) * segU + iu;
      const b1 = (iv + 1) * segU + iu1;
      let keep = true;
      if (mode === 'balaclava') {
        keep = !inEyeSlit;
      } else if (mode === 'hair') {
        keep = isHairQuad(thMid, yOff);
      } else if (mode === 'balaclava_lower') {
        keep = !inEyeSlit && !isHairQuad(thMid, yOff);
      }
      if (underHelmet && yOff > 0.088) keep = false;
      if (!keep) {
        if (inEyeSlit) {
          vInEye[a0] = 1; vInEye[b0] = 1; vInEye[a1] = 1; vInEye[b1] = 1;
        }
        continue;
      }
      vInKept[a0] = 1; vInKept[b0] = 1; vInKept[a1] = 1; vInKept[b1] = 1;
      idx.push(a0, b0, a1, b0, b1, a1);
    }
  }
  // Snap balaclava eye-slit boundary vertices onto the exact smooth almond contour (zero sawtooth!)
  // Compact output to emit ONLY vertices referenced by kept triangles (zero dead zero-normal verts!).
  const maxRy = SKULL[1] * ryScale;
  const remap = new Int32Array(nVerts).fill(-1);
  let keptCount = 0;
  for (let vi = 0; vi < nVerts; vi++) {
    if (vInKept[vi]) remap[vi] = keptCount++;
  }
  const cPos = new Float32Array(keptCount * 3);
  const vcol = mode !== 'hair' ? new Float32Array(keptCount * 3) : null;
  for (let vi = 0; vi < nVerts; vi++) {
    const ni = remap[vi];
    if (ni < 0) continue;
    let phi = vPhi[vi];
    let th = vTh[vi];
    let hemSh = 1.0;
    if (mode !== 'hair' && vInEye[vi]) {
      hemSh = 0.58;
      let thW = th > Math.PI ? th - TAU : th;
      const yOff = maxRy * Math.cos(phi);
      const q = evalEyeDist(thW, yOff);
      if (q > 1e-4 && q < 4.0) {
        const s = Math.pow(q, -1.0 / 3.0);
        thW = clamp(thW * s, -Math.PI * 0.45, Math.PI * 0.45);
        const yNew = clamp(eyeCy + (yOff - eyeCy) * s, -maxRy * 0.95, maxRy * 0.95);
        phi = Math.acos(clamp(yNew / maxRy, -1, 1));
        th = thW < 0 ? thW + TAU : thW;
      }
    }
    const p = evalHeadEllipsoid(phi, th, ryScale, radOff);
    const k = ni * 3;
    cPos[k] = p[0]; cPos[k + 1] = p[1]; cPos[k + 2] = p[2];
    if (vcol) {
      vcol[k] = hemSh; vcol[k + 1] = hemSh; vcol[k + 2] = hemSh;
    }
  }
  for (let i = 0; i < idx.length; i++) idx[i] = remap[idx[i]];
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(cPos, 3));
  if (vcol) g.setAttribute('color', new THREE.BufferAttribute(vcol, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

// Extruded 2D polygon in XY centered in Z, with clean edge bevels (for ergonomic stocks, blades, crests).
export function extrudeXY(pts, depth, bevel = 0.005, bevelSegs = 1) {
  const sh = new THREE.Shape();
  sh.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) sh.lineTo(pts[i][0], pts[i][1]);
  sh.closePath();
  const b = Math.min(bevel, depth * 0.35);
  const id = Math.max(0.001, depth - b * 2);
  const g = new THREE.ExtrudeGeometry(sh, {
    depth: id,
    bevelEnabled: b > 0,
    bevelThickness: b,
    bevelSize: b,
    bevelSegments: bevelSegs,
    curveSegments: 2,
  });
  g.translate(0, 0, -id * 0.5);
  return g;
}

export function extrudeXYHole(pts, holePts, depth, bevel = 0.005, bevelSegs = 1) {
  const sh = new THREE.Shape();
  sh.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) sh.lineTo(pts[i][0], pts[i][1]);
  sh.closePath();
  const hole = new THREE.Path();
  hole.moveTo(holePts[0][0], holePts[0][1]);
  for (let i = 1; i < holePts.length; i++) hole.lineTo(holePts[i][0], holePts[i][1]);
  hole.closePath();
  sh.holes.push(hole);
  const b = Math.min(bevel, depth * 0.35);
  const id = Math.max(0.001, depth - b * 2);
  const g = new THREE.ExtrudeGeometry(sh, {
    depth: id,
    bevelEnabled: b > 0,
    bevelThickness: b,
    bevelSize: b,
    bevelSegments: bevelSegs,
    curveSegments: 2,
  });
  g.translate(0, 0, -id * 0.5);
  return g;
}

// Smooth curved tube along 3D control points (hoses, slings, cables, arched straps).
export function tubeArc(pts, r, tubSegs = 10, radSegs = 7, closed = false) {
  const vecs = pts.map((p) => new THREE.Vector3(p[0], p[1], p[2]));
  const curve = new THREE.CatmullRomCurve3(vecs, closed);
  return new THREE.TubeGeometry(curve, tubSegs, r, radSegs, closed);
}

// Lathe profile around +Y axis from [[r, y], ...] points.
export function latheY(profile, segs = 16, phiStart = 0, phiLength = TAU) {
  const vecs = profile.map((p) => new THREE.Vector2(Math.max(0, p[0]), p[1]));
  return new THREE.LatheGeometry(vecs, segs, phiStart, phiLength);
}

export function uvScaleForMat(matId) {
  switch (matId) {
    case MID_RIPSTOP: return 2.4;
    case MID_CORDURA: return 9.5;
    case MID_KEVLAR: return 5.0;
    case MID_TITANIUM: return 3.8;
    case MID_SKIN: return 5.5;
    case MID_KNIT: return 5.4;
    case MID_SHEMAGH: return 5.0;
    case MID_LEATHER: return 4.8;
    case MID_RUBBER: return 5.5;
    case MID_GUNMETAL: return 3.4;
    case MID_STEEL: return 3.6;
    case MID_WOOD: return 3.2;
    case MID_POLYMER: return 5.2;
    case MID_CANVAS: return 8.5;
    case MID_PATCH: return 5.2;
    default: return 4.5;
  }
}

const arr = (attribute) => (attribute ? attribute.array : null);

export function bake(list, skinned, uvGain = 1) {
  let n = 0;
  let ni = 0;
  for (let i = 0; i < list.length; i++) {
    n += list[i].g.attributes.position.count;
    ni += list[i].g.index ? list[i].g.index.count : list[i].g.attributes.position.count;
  }
  const index = n > 65535 ? new Uint32Array(ni) : new Uint16Array(ni);
  let io = 0;
  const pos = new Float32Array(n * 3);
  const nor = new Float32Array(n * 3);
  const col = new Float32Array(n * 3);
  const pbr = new Float32Array(n * 3);
  const texUv = new Float32Array(n * 2);
  const tan = new Float32Array(n * 3);
  const matIdAttr = new Float32Array(n);
  // Floats: from whole numbers, Direct3D compiles each soldier shader a second time, at its first draw.
  const skinIndex = skinned ? new Float32Array(n * 4) : null;
  const skinWeight = skinned ? new Float32Array(n * 4) : null;
  // Second bone of a vertex near a joint: rest offset into its frame (xyz) and its share (w).
  const joint = skinned ? new Float32Array(n * 4) : null;
  let o = 0;
  for (let i = 0; i < list.length; i++) {
    const { g, hex, glow: gl, rough, metal, bone, matId = 0, ao = 1.0, bone2 = null, uv: partGain = 1 } = list[i];
    const count = g.attributes.position.count;
    const pa = g.attributes.position.array;
    const na = g.attributes.normal.array;
    const vca = arr(g.attributes.color);
    const rma = arr(g.attributes.aRM); // optional roughness and metalness per vertex (worn paint)
    const cla = arr(g.attributes.aCloth); // optional position on the unrolled cloth (metres): the weave follows folds and seams
    const ja = skinned ? arr(g.attributes.aJoint) : null;
    const uvScale = uvScaleForMat(matId) * uvGain * partGain;
    _tmpCol.setHex(hex); // sRGB hex -> linear working space
    const aoLin = clamp(ao, 0.35, 1.0);
    const cr = _tmpCol.r * aoLin;
    const cg = _tmpCol.g * aoLin;
    const cb = _tmpCol.b * aoLin;
    const isScaledHead = skinned && bone === B_HEAD;
    const hScale = isScaledHead ? HEAD_SCALE : 1.0;
    for (let v = 0; v < count; v++) {
      const px = pa[v * 3] * hScale;
      const py = pa[v * 3 + 1] * hScale;
      const pz = pa[v * 3 + 2] * hScale;
      const nx = na[v * 3];
      const ny = na[v * 3 + 1];
      const nz = na[v * 3 + 2];
      const v3 = (o + v) * 3;
      const v2 = (o + v) * 2;
      pos[v3] = px; pos[v3 + 1] = py; pos[v3 + 2] = pz;
      nor[v3] = nx; nor[v3 + 1] = ny; nor[v3 + 2] = nz;
      if (vca) {
        col[v3] = cr * vca[v * 3]; col[v3 + 1] = cg * vca[v * 3 + 1]; col[v3 + 2] = cb * vca[v * 3 + 2];
      } else {
        col[v3] = cr; col[v3 + 1] = cg; col[v3 + 2] = cb;
      }
      pbr[v3] = gl; pbr[v3 + 1] = rma ? rma[v * 2] : rough; pbr[v3 + 2] = rma ? rma[v * 2 + 1] : metal;
      // Box-projected bone-local UV & orthogonal tangent (zero dFdx, zero swimming!)
      const ax = Math.abs(nx), ay = Math.abs(ny), az = Math.abs(nz);
      let u, tv, tx, ty, tz;
      if (cla) {
        u = cla[v * 2] * uvScale; tv = cla[v * 2 + 1] * uvScale;
        const h = Math.hypot(nx, nz) || 1;
        tx = -nz / h; ty = 0; tz = nx / h;
      } else if (ay >= ax && ay >= az) {
        u = px * uvScale; tv = pz * uvScale;
        tx = 1; ty = 0; tz = 0;
      } else if (ax >= az) {
        u = pz * uvScale; tv = py * uvScale;
        tx = 0; ty = 0; tz = 1;
      } else {
        u = px * uvScale; tv = py * uvScale;
        tx = 1; ty = 0; tz = 0;
      }
      // Gram-Schmidt orthogonalize tangent to vertex normal
      const ndt = nx * tx + ny * ty + nz * tz;
      tx -= nx * ndt; ty -= ny * ndt; tz -= nz * ndt;
      const tl = Math.hypot(tx, ty, tz) || 1;
      texUv[v2] = u; texUv[v2 + 1] = tv;
      tan[v3] = tx / tl; tan[v3 + 1] = ty / tl; tan[v3 + 2] = tz / tl;
      matIdAttr[o + v] = matId;
      if (skinned) {
        skinIndex[(o + v) * 4] = bone;
        skinWeight[(o + v) * 4] = 1;
        if (ja && ja[v * 4 + 3] > 0) {
          skinIndex[(o + v) * 4 + 1] = typeof bone2 === 'number' ? bone2 : bone2[v];
          joint[(o + v) * 4] = ja[v * 4];
          joint[(o + v) * 4 + 1] = ja[v * 4 + 1];
          joint[(o + v) * 4 + 2] = ja[v * 4 + 2];
          joint[(o + v) * 4 + 3] = ja[v * 4 + 3];
        }
      }
    }
    const ia = arr(g.index);
    const nIdx = ia ? ia.length : count;
    for (let k = 0; k < nIdx; k++) index[io + k] = o + (ia ? ia[k] : k);
    io += nIdx;
    o += count;
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setIndex(new THREE.BufferAttribute(index, 1));
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setAttribute('color', new THREE.BufferAttribute(col, 3));
  out.setAttribute('pbr', new THREE.BufferAttribute(pbr, 3));
  out.setAttribute('aTexUv', new THREE.BufferAttribute(texUv, 2));
  out.setAttribute('aTan', new THREE.BufferAttribute(tan, 3));
  out.setAttribute('aMatId', new THREE.BufferAttribute(matIdAttr, 1));
  if (skinned) {
    out.setAttribute('skinIndex', new THREE.BufferAttribute(skinIndex, 4));
    out.setAttribute('skinWeight', new THREE.BufferAttribute(skinWeight, 4));
    out.setAttribute('aJoint', new THREE.BufferAttribute(joint, 4));
  }
  out.computeBoundingSphere();
  return out;
}

// Whole body, every part authored in the frame of the bone that carries it (joint at the
// origin, limbs hanging along -Y). team 0/1, role 0 Breacher / 1 Smoker / 2 Scout. `lite` = low quality tier.
// `twoHolds`: also bake the hands for the raised shield; the result then has to go through `handsFor`.
export function buildBodyGeometry(team, role, helmet, backShield, lite = false, twoHolds = false) {
  const L = [];
  // team 1 = Blue (Counter-Terrorist / Defend), team 0 = Red (Terrorist / Attack)
  const isBlue = team === 1;
  // Use muted brick-oxblood cloth on Red mantle shoulder flashes instead of bright UI teamRed pink.
  const teamHex = isBlue ? PALETTE.teamBlue : COL.tCrimsonBright;
  const colFatigue = isBlue ? CT_SHIRT : COL.tFatigue;
  const colTrousers = isBlue ? CT_TROUSERS : COL.tTrousers;
  const colBoot = isBlue ? COL.boots : COL.tBoot;
  const colGlove = isBlue ? COL.gloves : COL.tGlove;
  const heavy = role === 0;
  const slim = role === 2;
  const bulk = heavy ? 1.09 : slim ? 0.94 : 1.0;
  const mp = (bone, geom, hex, glow, mat, px, py, pz, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1, matId = -1, ao = 1) =>
    part(L, bone, geom, hex, glow, px, py, pz, rx, ry, rz, sx, sy, sz, mat[0], mat[1], matId, ao);

  // ---- pelvis (origin = hip centre) — natural athletic hips, trouser seat, belt, holster, dump pouch & IFAK
  const colPouch = isBlue ? COL.pouch : COL.tPouch;
  const colRig = isBlue ? COL.ctVest : COL.tVest;
  const rigMid = isBlue ? MID_CORDURA : MID_CANVAS;
  const teamAccent = isBlue ? COL.ctAzure : COL.tCrimsonBright;
  const HEAD_C_RAW = 0.15;
  // Seat filling the gap between the two trouser legs when they spread (hidden while standing)
  mp(B_PELVIS, latheY([
    [0.0, -0.090], [0.050, -0.086], [0.098, -0.062], [0.130, -0.020], [0.132, 0.034], [0.120, 0.080],
  ], 12), colTrousers, 0, MAT_FATIGUE, -0.012, 0, 0, 0, 0, 0, 0.80, 1, 1.0, MID_RIPSTOP, 0.74);
  // CT tucks the combat shirt into the belt; T wears a short field jacket over it.
  const cloth = (hex, matId, ao) => ({ hex, glow: 0, rough: MAT_FATIGUE[0], metal: MAT_FATIGUE[1], matId, ao });
  // Empty belt knife sheath + retention keeper (sheathed handle is a pooled bone child hidden when dispW === 4)
  mp(B_PELVIS, chamferBox(0.042, 0.132, 0.022, 0.004), isBlue ? COL.gunDark : COL.tBoot, 0, isBlue ? MAT_RUBBER : MAT_LEATHER, 0.052, 0.052, -beltSide(bulk), 0, 0, -0.22, 1, 1, 1, isBlue ? MID_POLYMER : MID_LEATHER, 0.88);
  mp(B_PELVIS, new THREE.BoxGeometry(0.046, 0.018, 0.028), isBlue ? COL.pad : COL.tVest, 0, isBlue ? MAT_RUBBER : MAT_LEATHER, 0.052, 0.052, -beltSide(bulk), 0, 0, -0.22, 1, 1, 1, isBlue ? MID_RUBBER : MID_LEATHER, 0.86);
  buildOutfit(L, { team, role, bulk, lite, kit: { part, chamferBox } });

  // ---- chest (origin = waist pivot, shoulders at y = SHOULDER_Y)
  // Rounded tapered balaclava neck gaiter sealing inside scaled jaw (no flat lid in prone or tilted poses)
  const balaclavaHex = isBlue ? 0x171a1f : 0x191916;
  mp(B_CHEST, latheY([
    [0.082, NECK_Y - 0.088], [0.068, NECK_Y - 0.040], [0.056, NECK_Y - 0.004],
    [0.052, NECK_Y + 0.022], [0.036, NECK_Y + 0.036], [0.0, NECK_Y + 0.040],
  ], 12), balaclavaHex, 0, MAT_FATIGUE, 0.006, 0, 0, 0, 0, 0, 1, 1, 1, MID_KNIT, 0.80);

  // ---- head (origin = neck joint, authored at HEAD_C_RAW, scaled uniformly by HEAD_SCALE in bake())
  // Inner neck cylinder on B_HEAD nests inside chest gaiter to prevent chin/nape gaps in prone or steep pitch
  mp(B_HEAD, new THREE.CylinderGeometry(0.066, 0.062, 0.092, 10, 1, true), balaclavaHex, 0, MAT_FATIGUE, 0.008, 0.020, 0, 0, 0, 0, 1, 1, 1, MID_KNIT, 0.78);
  // Parametric sculpted human head (brow ridge, recessed sockets, continuous nasal bridge & tip, cheekbones, jaw taper)
  const skinBase = isBlue ? COL.skinBare : 0xb58565;
  const altyn = !isBlue && role === 0 && helmet; // nothing of the face shows behind the steel visor
  if (altyn) {
    mp(B_HEAD, buildBalaclavaShellGeometry(1.10, 'hood', true), balaclavaHex, 0, MAT_FATIGUE, 0.010, HEAD_C_RAW, 0, 0, 0, 0, 1, 1, 1, MID_KNIT, 0.80);
  } else if (wearsHoodMask(team, role, helmet)) {
    mp(B_HEAD, buildBalaclavaShellGeometry(1.10, 'hood', true), HOOD_HEX, 0, MAT_RUBBER, 0.010, HEAD_C_RAW, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER, 0.92);
  } else {
    mp(B_HEAD, buildAnatomicalHeadGeometry(1.10, true), skinBase, 0, MAT_SKIN, 0.010, HEAD_C_RAW, 0, 0, 0, 0, 1, 1, 1, MID_SKIN, helmet ? 0.70 : 0.86);
    // Single conformal welded balaclava shell (superellipse eye slit, full occiput coverage, zero square temple cutouts!)
    if (isBlue && !helmet) {
      mp(B_HEAD, buildBalaclavaShellGeometry(1.10, 'balaclava_lower'), balaclavaHex, 0, MAT_FATIGUE, 0.010, HEAD_C_RAW, 0, 0, 0, 0, 1, 1, 1, MID_KNIT, 0.86);
      mp(B_HEAD, buildBalaclavaShellGeometry(1.10, 'hair'), COL.hair, 0, MAT_FATIGUE, 0.010, HEAD_C_RAW, 0, 0, 0, 0, 1, 1, 1, MID_KNIT, 0.88);
    } else {
      mp(B_HEAD, buildBalaclavaShellGeometry(1.10, 'balaclava', helmet), balaclavaHex, 0, MAT_FATIGUE, 0.010, HEAD_C_RAW, 0, 0, 0, 0, 1, 1, 1, MID_KNIT, 0.86);
    }
  }
  buildHeadgear(L, team, role, helmet, { lite, face: (phi, th, off) => evalHeadEllipsoid(phi, th, 1.10, off), skinHex: skinBase });

  // ---- legs (one trouser leg from belt to boot, see ops_limbs.js)
  const kneel = (g, w) => { // hard pads over a knee or elbow ride midway between the two bones
    const n = g.attributes.position.count;
    const j = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) { j[i * 4 + 1] = w[0]; j[i * 4 + 3] = w[1]; }
    g.setAttribute('aJoint', new THREE.BufferAttribute(j, 4));
    return g;
  };
  const strapHex = isBlue ? COL.pad : COL.tBoot;
  const strapMat = isBlue ? MAT_RUBBER : MAT_LEATHER;
  const strapMid = isBlue ? MID_CORDURA : MID_LEATHER;
  for (const side of [0, 1]) {
    const th = side ? B_THIGH_R : B_THIGH_L;
    const sh = side ? B_SHIN_R : B_SHIN_L;
    const ft = side ? B_FOOT_R : B_FOOT_L;
    const sgn = side ? 1 : -1;
    const leg = legSurface(sgn, bulk, { folds: 0 }); // what straps and pads lie on
    buildTrouserLeg(L, side, legSurface(sgn, bulk, { holds: HOLDS.leg(side, isBlue) }), cloth(colTrousers, MID_RIPSTOP, 0.96), lite);
    if (!isBlue) buildJacketHem(L, side, bulk, cloth(colFatigue, MID_RIPSTOP, 0.92), lite);
    buildThighPockets(L, { side, bulk, hex: colTrousers, lite, part });
    if (side === 1) {
      // Drop-leg holster: two thigh straps on the cloth, shroud, and a hanger up to the belt (Red's runs under the jacket)
      for (const y of [-0.150, -0.205]) {
        mp(th, strapBand(leg, y + 0.012, y - 0.012, 0.0045, 16), strapHex, 0, strapMat, 0, 0, 0, 0, 0, 0, 1, 1, 1, strapMid, 0.92);
      }
      // the hanger comes out from under the belt
      const zTop = beltSide(bulk) - 0.013 - HIP_W;
      const zBot = 0.104;
      const drop = 0.188;
      const rx = Math.atan2(zTop - zBot, drop);
      if (isBlue) mp(th, chamferBox(0.044, Math.hypot(drop, zTop - zBot), 0.007, 0.002), strapHex, 0, strapMat, 0.022, 0.080 - 0.5 * drop, 0.5 * (zTop + zBot), rx, 0, 0, 1, 1, 1, strapMid, 0.88);
      mp(th, chamferBox(0.084, 0.092, 0.014, 0.003), isBlue ? COL.gunDark : COL.tBoot, 0, strapMat, 0.020, -0.156, 0.096, 0, 0, 0, 1, 1, 1, isBlue ? MID_POLYMER : MID_LEATHER, 0.88);
      mp(th, chamferBox(0.072, 0.142, 0.044, 0.011, 1), isBlue ? COL.gunDark : COL.tBoot, 0, strapMat, 0.022, -0.142, 0.110, 0, 0, 0, 1, 1, 1, isBlue ? MID_POLYMER : MID_LEATHER, 0.90);
    }
    if (isBlue || side === 1) {
      // Knee pad sewn into the trousers (CT) or strapped over one knee (T)
      mp(sh, buildKneePad(sgn, bulk, isBlue ? 0.86 : 0.98, isBlue ? 0.013 : 0.017), isBlue ? COL.pad : COL.tVest, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
      L[L.length - 1].bone2 = th;
      if (!isBlue) mp(sh, strapBand(leg, -THIGH - 0.066, -THIGH - 0.084, 0.0045, 14, 0, TAU, THIGH), strapHex, 0, strapMat, 0, 0, 0, 0, 0, 0, 1, 1, 1, strapMid, 0.90);
    }
    // Laced combat boot: one upper from toe to shaft (the ankle bends), welted lug sole, tongue, laces, heel pull
    mp(ft, buildBootUpper(sgn), colBoot, 0, MAT_LEATHER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_LEATHER, 1.0);
    L[L.length - 1].bone2 = sh;
    mp(ft, buildBootSole(sgn), isBlue ? COL.pad : 0x241d18, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER, 0.80);
    const lacing = buildBootLaces();
    mp(ft, lacing.tongue, isBlue ? COL.pad : COL.tVest, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_CORDURA);
    for (const g of lacing.laces) mp(ft, g, isBlue ? 0x3a424c : 0x6b5c45, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_CORDURA);
    mp(sh, new THREE.BoxGeometry(0.007, 0.034, 0.016), strapHex, 0, strapMat, -0.062, 0.060 - SHIN, 0, 0, 0, 0, 1, 1, 1, strapMid);
  }

  // ---- arms (one sleeve from shoulder to cuff, glove gauntlet, hand closed around the gun)
  for (const side of [0, 1]) {
    const ua = side ? B_UARM_R : B_UARM_L;
    const fa = side ? B_FARM_R : B_FARM_L;
    const sgn = side ? 1 : -1;
    const arm = armSurface(sgn, bulk, { folds: 0 });
    buildSleeve(L, side, armSurface(sgn, bulk, { holds: HOLDS.arm(isBlue, heavy) }), cloth(colFatigue, MID_RIPSTOP, 0.97), lite);
    // CT: loop-panel armband and azure flash. T: wrapped crimson ID cloth.
    if (isBlue) {
      mp(ua, strapBand(arm, -0.088, -0.162, 0.0035, 16), COL.ctVest, 0, MAT_ARMOR, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_CORDURA);
      mp(ua, chamferBox(0.068, 0.048, 0.016, 0.004), COL.ctAzure, 0, MAT_FATIGUE, 0.002, -0.122, sgn * 0.069 * bulk, 0, 0, 0, 1, 1, 1, MID_PATCH);
    } else {
      mp(ua, strapBand(arm, -0.096, -0.156, 0.0045, 16), COL.tCrimsonBright, 0, MAT_FATIGUE, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_PATCH);
      mp(ua, strapBand(arm, -0.144, -0.160, 0.0062, 16), COL.tCrimson, 0, MAT_FATIGUE, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_PATCH);
    }
    if (isBlue) {
      const elbow = onCloth(arm, -UARM + 0.004, Math.PI - sgn * 0.70); // the elbow points down and out
      const pad = (w, h, r, o) => mp(ua, kneel(softPad(elbow, roundRect(w, h, r, lite ? { step: 0.05, corner: 1 } : { step: 0.016 }), o), [UARM, 0.40]), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
      pad(0.078, 0.108, 0.022, { t: 0.010, edge: 0.004, puff: 0.004 });
      L[L.length - 1].bone2 = fa;
      if (!lite) pad(0.050, 0.066, 0.016, { t: 0.016, edge: 0.005, puff: 0.004 });
      L[L.length - 1].bone2 = fa;
    }
    // Gauntlet over the sleeve: rolled lip, wrist strap, straight into the hand
    limbLathe(L, fa, 0, -FARM + 0.112, 0, 0, WRIST_Y - 0.004, 0, [
      [0.00, 0.043, 0.042], [0.05, 0.0495, 0.048], [0.16, 0.0505, 0.049], [0.45, 0.044, 0.042], [0.52, 0.0415, 0.040], [0.80, 0.0385, 0.036], [1.00, 0.035, 0.031], [1.02, 0.012, 0.010],
    ], 12, colGlove, MAT_LEATHER, MID_LEATHER, 0.94);
    mp(fa, new THREE.CylinderGeometry(0.0435, 0.0420, 0.018, 12, 1, true), COL.pad, 0, MAT_RUBBER, 0, -FARM + 0.080, 0, 0, 0, 0, 1, 1, 0.96, MID_CORDURA, 0.9);
    if (side === 0 && isBlue) {
      // CT left-forearm Garmin Foretrex wrist GPS unit
      mp(fa, chamferBox(0.042, 0.054, 0.036, 0.007), COL.gunDark, 0, MAT_GUN, 0.016, -FARM + 0.128, -0.036, 0, 0, 0, 1, 1, 1, MID_POLYMER);
      mp(fa, chamferBox(0.026, 0.034, 0.008, 0.002), COL.opticTint, 0.25, MAT_OPTIC, 0.018, -FARM + 0.128, -0.053, 0, 0, 0, 1, 1, 1, MID_OPTIC);
    }
    // A breacher without a shield on the back carries extra hands for the raised shield (and pistol); `handsFor` picks one
    for (const hold of twoHolds && role === 0 && !backShield ? (side ? ['gun', 'shield', 'pistol'] : ['gun', 'shield']) : [null]) {
      const from = L.length;
      for (const g of buildHand(side, lite, role, hold === 'pistol' ? 'pistol' : hold === 'shield')) mp(fa, g, colGlove, 0, MAT_LEATHER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_LEATHER);
      for (let i = from; i < L.length; i++) L[i].hold = hold && `${side ? 'right' : 'left'} ${hold}`;
    }
  }

  // ---- role kit (carried by chest / upper arms / head — ZERO floating wing pauldrons! Clear in all stances!)
  if (role === 0) {
    // Breacher: low-profile curved ballistic neck collar (clears posed helmet in plant_ar_stand!), flush shoulder armor caps
    mp(B_CHEST, new THREE.CylinderGeometry(0.098, 0.116, 0.056, 18, 1, true), colRig, 0, MAT_ARMOR, 0.006, NECK_Y - 0.070, 0, 0, 0, 0, 1, 1, 1, rigMid, 0.90);
    mp(B_CHEST, new THREE.TorusGeometry(0.098, 0.006, 4, 14), COL.pad, 0, MAT_RUBBER, 0.006, NECK_Y - 0.043, 0, Math.PI / 2, 0, 0, 1, 1, 1, MID_RUBBER);
    if (backShield) {
      const bx = -0.262;
      const top = 0.425;
      // The same shield as the raised one, face outward and upright. Both teams' are SLUNG_LENGTH tall: a longer one
      // reaches the heels of a sprinter.
      const S = SHIELDS[team];
      const size = SLUNG_LENGTH / (S.hi - S.lo);
      const place = (g) => g.translate(-S.x + S.t, -S.hi, 0).scale(size, size, size).rotateY(Math.PI).translate(bx, top, 0);
      for (const p of shieldParts(team, lite, { bone: B_CHEST, place, handles: false })) L.push(p);
      // Shared helper for oriented strap segment in chest space (BoxGeometry: 12 tris)
      const strap = (ax, ay, az, ex, ey, ez, thick, width, hex, mat, mid) => {
        const dx = ex - ax, dy = ey - ay, dz = ez - az;
        const len = Math.hypot(dx, dy, dz);
        _a.set(0, 1, 0);
        _b.set(dx, dy, dz).normalize();
        _q.setFromUnitVectors(_a, _b);
        _e.setFromQuaternion(_q);
        const g = new THREE.BoxGeometry(thick, len, width);
        mp(B_CHEST, g, hex, 0, mat, (ax + ex) * 0.5, (ay + ey) * 0.5, (az + ez) * 0.5, _e.x, _e.y, _e.z, 1, 1, 1, mid);
      };
      // Retention harness: twin over-shoulder straps (strictly below y=0.355 for head clearance), waist straps & steel buckles
      const sCol = isBlue ? COL.pad : COL.tBoot;
      const sMat = isBlue ? MAT_ARMOR : MAT_LEATHER;
      const sMid = isBlue ? MID_CORDURA : MID_CANVAS;
      // Molded padded carrier cradle locking stowed shield flush against the rear plate
      mp(B_CHEST, chamferBox(0.084, 0.20, 0.20, 0.010), sCol, 0, sMat, -0.204, 0.170, 0, 0, 0, 0, 1, 1, 1, sMid, 0.86);
      for (const sz of [-1, 1]) {
        strap(-0.091, 0.308, sz * 0.108, bx + 0.004, 0.300, sz * 0.145, 0.014, 0.036, sCol, sMat, sMid);
        mp(B_CHEST, new THREE.BoxGeometry(0.022, 0.032, 0.042), COL.steel, 0, MAT_STEEL, -0.244, 0.312, sz * 0.145, 0, 0, 0.18, 1, 1, 1, MID_STEEL);
        strap(-0.076, 0.068, sz * 0.180 * bulk, bx + 0.004, 0.060, sz * 0.152, 0.014, 0.032, sCol, sMat, sMid);
        mp(B_CHEST, new THREE.BoxGeometry(0.024, 0.026, 0.038), COL.steel, 0, MAT_STEEL, -0.178, 0.058, sz * 0.164, 0, 0, 0, 1, 1, 1, MID_STEEL);
      }
    } else {
      // Compact stowed Halligan tucked behind rear plate (no T-bar spike above right shoulder when shield is drawn!)
      limb(L, B_CHEST, -0.207, 0.02, -0.105, -0.235, 0.24, 0.125, 0.013, 0.013, COL.steel, 10, MAT_STEEL[0], MAT_STEEL[1], true, MID_STEEL);
      limb(L, B_CHEST, -0.215, 0.09, -0.03, -0.229, 0.19, 0.06, 0.019, 0.019, COL.gunDark, 10, MAT_STEEL[0], MAT_STEEL[1], true, MID_GUNMETAL);
      mp(B_CHEST, chamferBox(0.038, 0.038, 0.096, 0.007), COL.steel, 0, MAT_STEEL, -0.237, 0.236, 0.125, 0.55, 0, 0, 1, 1, 1, MID_STEEL);
      mp(B_CHEST, chamferBox(0.034, 0.064, 0.044, 0.006), COL.steel, 0, MAT_STEEL, -0.211, 0.02, -0.105, 0.55, 0, 0, 1, 1, 1, MID_STEEL);
      mp(B_CHEST, chamferBox(0.074, 0.112, 0.152, 0.012), colPouch, 0, MAT_ARMOR, -0.219, 0.06, 0.075, 0, 0, 0, 1, 1, 1, rigMid);
      mp(B_CHEST, chamferBox(0.018, 0.034, 0.044, 0.004), COL.steel, 0, MAT_STEEL, -0.257, 0.075, 0.075, 0, 0, 0, 1, 1, 1, MID_STEEL);
    }
    // Curved ballistic shin greaves (cleared of stacked shin folds)
    for (const side of [0, 1]) {
      const sh = side ? B_SHIN_R : B_SHIN_L;
      mp(sh, new THREE.CylinderGeometry(0.089, 0.085, 0.19, 12, 1, true, Math.PI * 0.5 - 0.95, 1.9), colRig, 0, MAT_ARMOR, 0.008, -0.190, 0, 0, 0, 0, 1, 1, 1, rigMid);
      mp(sh, chamferBox(0.022, 0.17, 0.024, 0.005), COL.gunDark, 0, MAT_GUN, 0.095, -0.190, 0, 0, 0, 0.02, 1, 1, 1, MID_GUNMETAL);
      for (const y of [-0.130, -0.245]) {
        mp(sh, strapBand(legSurface(side ? 1 : -1, bulk), y - THIGH + 0.011, y - THIGH - 0.011, 0.006, 14, PI_2 - 0.6, Math.PI + 1.2, THIGH), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_CORDURA, 0.86);
      }
    }
    // Snug trapezius yoke on B_CHEST (preserves br > sm + 0.10 span) + arm-parented outer deltoid cap (zero shelf gap when aiming!)
    for (const sz of [-1, 1]) {
      mp(B_CHEST, new THREE.SphereGeometry(0.102, 28, 14, 0, TAU, 0, Math.PI * 0.54), colRig, 0, MAT_ARMOR, -0.006, SHOULDER_Y + 0.010, sz * 0.214, sz * 0.30, 0, 0, 1.12, 0.64, 1.08, rigMid, 0.96);
      // Arm-borne deltoid cap + lower curved brassard hugging sleeve flush across arm swings
      const ua = sz > 0 ? B_UARM_R : B_UARM_L;
      const startAng = sz > 0 ? -0.92 : Math.PI - 0.92;
      mp(ua, new THREE.SphereGeometry(0.085 * bulk, 24, 12, 0, TAU, 0, Math.PI * 0.55), colRig, 0, MAT_ARMOR, 0, 0.014, sz * 0.012, sz * 0.34, 0, 0, 1.08, 0.68, 1.05, rigMid, 0.95);
      mp(ua, new THREE.CylinderGeometry(0.0835 * bulk, 0.076 * bulk, 0.130, 24, 1, true, startAng, 1.84), colRig, 0, MAT_ARMOR, 0, -0.056, 0, 0, 0, 0, 1, 1, 1, rigMid, 0.96);
      mp(ua, new THREE.TorusGeometry(0.0690 * bulk, 0.006, 8, 28), COL.pad, 0, MAT_RUBBER, 0, -0.118, 0, Math.PI / 2, 0, 0, 1, 1, 1, MID_RUBBER);
    }
    // breaching charge with its strap and detonator on the right side of the vest
    const c4 = onCloth(trunkSurface(bulk, 0), 0.080, 1.30);
    const brick = onFace(c4(0, 0, 0.010, [0, 0, 0]), -(PI_2 - 0.18));
    mp(B_CHEST, softPad(brick, roundRect(0.088, 0.104, 0.010), { t: 0.042, edge: 0.005, puff: 0.002 }), COL.fde, 0, MAT_FDE, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_POLYMER);
    mp(B_CHEST, softPad((u, v, d, o) => brick(u, v - 0.012, d + 0.001, o), roundRect(0.094, 0.024, 0.002), { t: 0.044, edge: 0.0015 }), isBlue ? COL.pad : T_STRAP, 0, MAT_ARMOR, 0, 0, 0, 0, 0, 0, 1, 1, 1, rigMid);
    const det = brick(0.012, 0.030, 0.050, [0, 0, 0]);
    mp(B_CHEST, chamferBox(0.030, 0.026, 0.018, 0.004), COL.gunDark, 0, MAT_GUN, det[0], det[1], det[2], 0, -(PI_2 - 0.18), 0, 1, 1, 1, MID_POLYMER);
    const led = brick(0.012, 0.034, 0.060, [0, 0, 0]);
    mp(B_CHEST, new THREE.SphereGeometry(0.0042, 8, 6), PALETTE.objective, 0.25, MAT_OPTIC, led[0], led[1], led[2], 0, 0, 0, 1, 1, 1, MID_OPTIC);
  } else if (role === 1) {
    // Smoker: two fog generators in a padded back pouch, their steel valves standing out of the top
    const tankRz = 0.20;
    const tilt = new THREE.Matrix4().makeRotationZ(tankRz).setPosition(isBlue ? -0.212 : -0.188, 0.150, 0);
    const back = (g, hex, mat, mid, ao = 1) => mp(B_CHEST, g.applyMatrix4(tilt), hex, 0, mat, 0, 0, 0, 0, 0, 0, 1, 1, 1, mid, ao);
    const rearFace = (x, y, z = 0) => (u, v, d, o) => { o[0] = x - d; o[1] = y + v; o[2] = z + u; return o; };
    const round = (k) => (lite ? Math.round(k / 2) : k);
    for (const sz of [-1, 1]) {
      const z = sz * 0.097;
      const tank = latheY([[0, -0.170], [0.046, -0.168], [0.060, -0.154], [0.063, -0.138], [0.063, 0.150], [0.060, 0.176], [0.049, 0.196], [0.032, 0.208], [0.026, 0.212], [0.026, 0.226], [0, 0.226]], round(28));
      back(tank.translate(0, 0, z), isBlue ? 0x353c43 : 0x3d4034, MAT_ARMOR, MID_GUNMETAL);
      // dull brushed-steel valve body (keeps overhead Smoker twin-cap silhouette) with dark rubberized hand wheel
      back(new THREE.CylinderGeometry(0.0250, 0.0285, 0.022, round(20)).translate(0, 0.232, z), 0x838b92, MAT_GUN, MID_STEEL);
      back(new THREE.CylinderGeometry(0.0135, 0.0150, 0.034, round(16)).translate(0, 0.258, z), 0x8a9299, MAT_GUN, MID_STEEL);
      back(new THREE.TorusGeometry(0.0235, 0.0052, 6, round(20)).rotateX(PI_2).translate(0, 0.280, z), isBlue ? COL.gunDark : 0x3e322c, MAT_RUBBER, MID_RUBBER);
      for (let k = 0; k < 3; k++) back(new THREE.BoxGeometry(0.044, 0.005, 0.006).rotateY((k * Math.PI) / 3).translate(0, 0.280, z), 0x7b8289, MAT_GUN, MID_GUNMETAL);
      // it ends in a regulator on the chest
      const chestOut = isBlue ? 0.036 : 0.012;
      const port = onCloth(trunkSurface(bulk, 0), 0.196, sz * 0.66)(0, 0, chestOut, [0, 0, 0]);
      mp(B_CHEST, chamferBox(0.026, 0.040, 0.036, 0.005), COL.gunDark, 0, MAT_GUN, port[0], port[1] - 0.012, port[2], 0, -sz * 0.45, 0, 1, 1, 1, MID_POLYMER);
      mp(B_CHEST, new THREE.CylinderGeometry(0.0125, 0.0135, 0.018, lite ? 8 : 14), 0x9aa3ab, 0, MAT_STEEL, port[0] + 0.008, port[1] + 0.014, port[2], 0, 0, 0, 1, 1, 1, MID_STEEL);
      // hose from the valve over the outer shoulder to the grenade rack: seen from above it tells the Smoker from the Scout
      const top = new THREE.Vector3(-0.004, 0.252, z + sz * 0.016).applyMatrix4(tilt);
      mp(B_CHEST, tubeArc([
        [top.x, top.y, top.z], [top.x + 0.010, top.y - 0.010, sz * 0.170], [-0.150, 0.340, sz * 0.206], [-0.060, 0.346, sz * 0.231], [0.030, 0.338, sz * 0.222], [0.090, 0.300, sz * 0.176], [port[0] + 0.004, 0.250, sz * 0.128], [port[0] + 0.010, port[1] + 0.016, port[2]],
      ], 0.0095, lite ? 10 : 34, lite ? 5 : 9), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
    }
    // quilted pouch around both, with compression straps and a tool pocket
    const pouchHex = isBlue ? COL.ctVest : COL.tVest;
    const wrap = (y, h, off, t) => {
      const r = 0.0655 + off;
      const n = lite ? 6 : 16;
      const half = []; // from the front of one tank around its outer side to the middle of the back
      for (let k = 0; k <= n; k++) { const a = lerp(-1.15, PI_2 + 0.35, k / n); half.push([-Math.sin(a), Math.cos(a)]); }
      const near = half.map(([x, z]) => [[x * r, y, 0.097 + z * r], [x, 0, z]]);
      near.push([[-r * 0.99, y, 0], [-1, 0, 0]]);
      for (const [x, z] of [...half].reverse()) near.push([[x * r, y, -0.097 - z * r], [x, 0, -z]]);
      return band(near, h, t);
    };
    back(wrap(-0.002, 0.336, 0.000, 0.008), pouchHex, MAT_ARMOR, rigMid, 0.95);
    back(chamferBox(0.096, 0.322, 0.194, 0.010, 1).translate(-0.014, -0.004, 0), pouchHex, MAT_ARMOR, rigMid, 0.75);
    // identification strip round the top, webbing below it
    back(wrap(0.128, 0.040, 0.0085, 0.003), teamAccent, MAT_FATIGUE, MID_PATCH);
    for (const y of [-0.128, 0.076]) back(wrap(y, 0.028, 0.0085, 0.003), isBlue ? CT_WEB : T_STRAP, MAT_ARMOR, rigMid, 0.95);
    back(softPad(rearFace(-0.072, -0.052), roundRect(0.124, 0.118, 0.012), { t: 0.030, edge: 0.008, puff: 0.005 }), colPouch, MAT_ARMOR, rigMid, 0.95);
    back(softPad(rearFace(-0.072, -0.012), roundRect(0.132, 0.050, 0.008), { t: 0.036, edge: 0.005, puff: 0.005 }), colPouch, MAT_ARMOR, rigMid, 1);
    back(softPad(rearFace(-0.112, -0.064), roundRect(0.070, 0.030, 0.003), { t: 0.004, edge: 0.0015 }), teamAccent, MAT_FATIGUE, MID_PATCH);
    // frame bar joining the necks
    back(chamferBox(0.018, 0.020, 0.176, 0.004).translate(0.004, 0.214, 0), COL.gunDark, MAT_GUN, MID_GUNMETAL);
  } else {
    // Scout: scarf-like camouflage mantle over the shoulders, a soft recon pack with a roll under it, a hydration hose, a radio mast
    const mantleCol = isBlue ? COL.scoutDrab : COL.tScoutBurlap;
    const mantleMid = isBlue ? MID_RIPSTOP : MID_CANVAS;
    const mantle = buildMantle(bulk, lite);
    mp(B_CHEST, mantle.cloth, mantleCol, 0, MAT_FATIGUE, 0, 0, 0, 0, 0, 0, 1, 1, 1, mantleMid);
    for (const g of mantle.flashes) mp(B_CHEST, g, teamHex, 0, MAT_FATIGUE, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_PATCH);
    const rear = (x, y, z = 0) => (u, v, d, o) => { o[0] = x - d - 0.5 * u * u; o[1] = y + v; o[2] = z + u; return o; };
    const sewn = (pl, w, h, r, t, hex, puff, mid = rigMid, sink = 0.004) => mp(B_CHEST, softPad(pl, roundRect(w, h, r, lite ? { step: 0.07, corner: 1 } : { corner: 4 }), { t, sink, edge: Math.min(0.018, t * 0.45), puff, fills: lite ? 1 : 3 }), hex, 0, mid === MID_PATCH ? MAT_FATIGUE : MAT_ARMOR, 0, 0, 0, 0, 0, 0, 1, 1, 1, mid);
    const packHex = isBlue ? COL.ctVest : COL.tPouch;
    sewn(rear(-0.142, 0.165), 0.232, 0.252, 0.034, 0.088, packHex, 0.008, rigMid, 0.045); // its sides reach the back of the wearer
    sewn(rear(-0.226, 0.105), 0.176, 0.104, 0.018, 0.034, colPouch, 0.006);
    sewn(rear(-0.226, 0.143), 0.184, 0.040, 0.010, 0.040, colPouch, 0.004);
    sewn(rear(-0.146, 0.268), 0.226, 0.062, 0.022, 0.094, packHex, 0.004, rigMid, 0.045);
    sewn(rear(-0.240, 0.250), 0.150, 0.030, 0.003, 0.005, teamAccent, 0, MID_PATCH);
    // compression straps with buckles, down the pack
    for (const sz of [-1, 1]) {
      const z = sz * 0.074;
      mp(B_CHEST, band([[[-0.160, 0.303, z], [-0.2, 1, 0]], [[-0.205, 0.304, z], [-0.4, 1, 0]], [[-0.240, 0.292, z], [-1, 0.8, 0]], [[-0.2445, 0.262, z], [-1, 0, 0]], [[-0.2400, 0.200, z], [-1, 0, 0]], [[-0.2400, 0.160, z], [-1, 0, 0]]], 0.022, 0.003), isBlue ? CT_WEB : T_STRAP, 0, MAT_ARMOR, 0, 0, 0, 0, 0, 0, 1, 1, 1, rigMid);
      mp(B_CHEST, chamferBox(0.008, 0.026, 0.030, 0.003), COL.gunDark, 0, MAT_GUN, -0.244, 0.200, z, 0, 0, 0, 1, 1, 1, MID_POLYMER);
    }
    // sleeping mat or net rolled up under the pack
    const roll = new THREE.CylinderGeometry(0.041, 0.041, 0.262, lite ? 12 : 26, 1);
    mp(B_CHEST, roll, mantleCol, 0, MAT_FATIGUE, -0.196, 0.004, 0, Math.PI / 2, 0, 0, 1, 1, 1, mantleMid, 0.92);
    for (const sz of [-1, 1]) {
      mp(B_CHEST, new THREE.CylinderGeometry(0.0430, 0.0430, 0.018, lite ? 12 : 26, 1, true), isBlue ? CT_WEB : T_STRAP, 0, MAT_ARMOR, -0.196, 0.004, sz * 0.078, Math.PI / 2, 0, 0, 1, 1, 1, rigMid);
    }
    mp(B_CHEST, chamferBox(0.050, 0.054, 0.076, 0.008), COL.gunDark, 0, MAT_GUN, -0.236, 0.255, 0.0, 0, 0, 0, 1, 1, 1, MID_POLYMER);
    mp(B_CHEST, new THREE.CylinderGeometry(0.011, 0.011, 0.012, 12), teamAccent, 0.28, MAT_OPTIC, -0.262, 0.262, 0.018, 0, 0, Math.PI / 2, 1, 1, 1, MID_OPTIC);
    mp(B_CHEST, tubeArc([
      [-0.190, 0.290, 0.070], [-0.130, 0.340, 0.100], [-0.020, 0.358, 0.120], [0.070, 0.330, 0.116], [0.130, 0.262, 0.104], [0.150, 0.215, 0.098],
    ], 0.0085, lite ? 10 : 28, lite ? 5 : 8), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
    // Flexible bowed matte-black whip antenna + spring collar + machined steel loading-coil sleeve + micro IFF tip collar
    mp(B_CHEST, new THREE.CylinderGeometry(0.022, 0.028, 0.048, 10), COL.gunDark, 0, MAT_GUN, -0.257, 0.295, -0.118, 0, 0, 0, 1, 1, 1, MID_GUNMETAL);
    mp(B_CHEST, new THREE.CylinderGeometry(0.015, 0.019, 0.034, 8), COL.steel, 0, MAT_STEEL, -0.263, 0.328, -0.122, 0.08, 0, 0.18, 1, 1, 1, MID_STEEL);
    limb(L, B_CHEST, -0.265, 0.335, -0.123, -0.326, 0.525, -0.160, 0.012, 0.010, COL.gunDark, 10, MAT_RUBBER[0], MAT_RUBBER[1], true, MID_RUBBER);
    // Machined steel loading-coil sleeve (y=0.52..0.58, non-glowing linearLum=0.181 > 0.15 for top-down mast read!)
    limb(L, B_CHEST, -0.326, 0.520, -0.160, -0.347, 0.582, -0.172, 0.017, 0.017, 0x6e7782, 12, MAT_STEEL[0], MAT_STEEL[1], true, MID_STEEL);
    limb(L, B_CHEST, -0.347, 0.578, -0.172, -0.419, 0.870, -0.212, 0.0095, 0.006, COL.gunDark, 10, MAT_RUBBER[0], MAT_RUBBER[1], true, MID_RUBBER);
    const tipBeacon = isBlue ? 0x2b8ec9 : 0xd14a56;
    mp(B_CHEST, new THREE.CylinderGeometry(0.0065, 0.0085, 0.028, 8), tipBeacon, 0.22, MAT_OPTIC, -0.421, 0.876, -0.213, -0.14, 0, 0.24, 1, 1, 1, MID_OPTIC);
    mp(B_CHEST, new THREE.SphereGeometry(0.0075, 8, 6), COL.gunDark, 0, MAT_RUBBER, -0.425, 0.892, -0.215, 0, 0, 0, 1, 1, 1, MID_RUBBER);
  }
  const spans = [];
  let at = 0;
  for (const p of L) {
    const count = p.g.index ? p.g.index.count : p.g.attributes.position.count;
    if (p.hold) spans.push({ hold: p.hold, from: at, to: at + count });
    at += count;
  }
  const g = bake(L, true);
  if (spans.length) g.userData.hands = spans;
  return g;
}

/** The same body, sharing its vertices, with one left and one right hand: each for the 'gun' or the 'shield' hold. */
export function handsFor(body, left, right) {
  const spans = body.userData.hands;
  if (!spans) return body;
  const src = body.index.array;
  const keep = [];
  let at = 0;
  for (const s of spans) if (s.hold !== `left ${left}` && s.hold !== `right ${right}`) { keep.push(src.subarray(at, s.from)); at = s.to; }
  keep.push(src.subarray(at));
  const index = new src.constructor(keep.reduce((n, a) => n + a.length, 0));
  let o = 0;
  for (const a of keep) { index.set(a, o); o += a.length; }
  const g = new THREE.BufferGeometry();
  g.setIndex(new THREE.BufferAttribute(index, 1));
  for (const name of Object.keys(body.attributes)) g.setAttribute(name, body.attributes[name]);
  if (body.boundingSphere) g.boundingSphere = body.boundingSphere.clone();
  return g;
}

export function buildVisorGeometry(team, role, helmet) {
  const parts = buildHeadGlass(team, role, helmet);
  if (parts.length === 0) return null;
  let n = 0; let ni = 0;
  for (const pt of parts) {
    n += pt.g.attributes.position.count;
    ni += pt.g.index ? pt.g.index.count : pt.g.attributes.position.count;
  }
  const pos = new Float32Array(n * 3);
  const nor = new Float32Array(n * 3);
  const col = new Float32Array(n * 3);
  const pbr = new Float32Array(n * 3);
  const rim = new Float32Array(n * 2); // [rimEdge, baseAlpha]
  const sIdx = new Float32Array(n * 4);
  const sWt = new Float32Array(n * 4);
  const idx = new Uint16Array(ni);
  let o = 0; let io = 0;
  for (const pt of parts) {
    const { g, hex, rimEdge, alpha } = pt;
    const pa = g.attributes.position;
    const na = g.attributes.normal;
    _tmpCol.setHex(hex);
    for (let v = 0; v < pa.count; v++) {
      const k = (o + v) * 3;
      pos[k] = pa.getX(v) * HEAD_SCALE; pos[k + 1] = pa.getY(v) * HEAD_SCALE; pos[k + 2] = pa.getZ(v) * HEAD_SCALE;
      nor[k] = na.getX(v); nor[k + 1] = na.getY(v); nor[k + 2] = na.getZ(v);
      col[k] = _tmpCol.r; col[k + 1] = _tmpCol.g; col[k + 2] = _tmpCol.b;
      pbr[k] = 0.0; pbr[k + 1] = 0.08; pbr[k + 2] = 0.15;
      rim[(o + v) * 2] = rimEdge; rim[(o + v) * 2 + 1] = alpha;
      sIdx[(o + v) * 4] = B_HEAD; sWt[(o + v) * 4] = 1;
    }
    const ia = g.index;
    const nI = ia ? ia.count : pa.count;
    for (let k = 0; k < nI; k++) idx[io + k] = o + (ia ? ia.getX(k) : k);
    io += nI; o += pa.count;
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setIndex(new THREE.BufferAttribute(idx, 1));
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setAttribute('color', new THREE.BufferAttribute(col, 3));
  out.setAttribute('pbr', new THREE.BufferAttribute(pbr, 3));
  out.setAttribute('aVisor', new THREE.BufferAttribute(rim, 2));
  out.setAttribute('skinIndex', new THREE.BufferAttribute(sIdx, 4));
  out.setAttribute('skinWeight', new THREE.BufferAttribute(sWt, 4));
  out.computeBoundingSphere();
  return out;
}
