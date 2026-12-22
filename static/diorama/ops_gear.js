/**
 * Procedural operator geometry baking primitives, anatomical head/body builders
 * and visor geometry builder (DOM-free, imported by ops_weapons.js and operators.js).
 */
import * as THREE from '../vendor/three.module.min.js';
import {
  TAU, BODY_SCALE, THIGH, SHIN, ANKLE_H, HIP_W, SPINE, SHOULDER_Y, SHOULDER_W, NECK_Y, HEAD_C, HEAD_TOP, UARM, FARM, B_PELVIS, B_CHEST, B_HEAD, B_THIGH_L, B_SHIN_L, B_FOOT_L, B_THIGH_R, B_SHIN_R, B_FOOT_R, B_UARM_L, B_FARM_L, B_UARM_R, B_FARM_R, MID_RIPSTOP, MID_CORDURA, MID_KEVLAR, MID_TITANIUM, MID_SKIN, MID_KNIT, MID_SHEMAGH, MID_LEATHER, MID_RUBBER, MID_GUNMETAL, MID_STEEL, MID_WOOD, MID_POLYMER, MID_OPTIC, MID_CANVAS, MID_PATCH, COL, MAT_FATIGUE, MAT_SKIN, MAT_WOOD, MAT_RUBBER, MAT_LEATHER, MAT_FDE, MAT_ARMOR, MAT_ALTYN, MAT_KEVLAR, MAT_GUN, MAT_GUN_PARK, MAT_GUN_ANOD, MAT_GUN_POLY, MAT_STEEL, MAT_OPTIC, clamp, PALETTE, lerp, smooth01,
} from './ops_constants.js?v=1';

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

// Anatomically sculpted lathe limb aligned from a -> b using [[t (0..1), rx, rz?], ...] profile
export function limbLathe(list, bone, ax, ay, az, bx, by, bz, profile, segs, hex, mat, matId, ao = 1.0) {
  _a.set(ax, ay, az);
  _b.set(bx, by, bz);
  const len = _a.distanceTo(_b);
  // Build radial rings directly with smooth welded normals & elliptical cross-section (muscular tone!)
  const rings = profile.length;
  const cols = segs + 1;
  const pos = new Float32Array(rings * cols * 3);
  const idx = [];
  for (let r = 0; r < rings; r++) {
    const pt = profile[r];
    const y = (pt[0] - 0.5) * len;
    const rx = pt[1];
    const rz = pt.length > 2 ? pt[2] : rx;
    for (let c = 0; c <= segs; c++) {
      const th = (c / segs) * TAU;
      const k = (r * cols + c) * 3;
      pos[k] = Math.cos(th) * rx;
      pos[k + 1] = y;
      pos[k + 2] = Math.sin(th) * rz;
    }
  }
  for (let r = 0; r < rings - 1; r++) {
    for (let c = 0; c < segs; c++) {
      const a0 = r * cols + c;
      const b0 = a0 + 1;
      const a1 = a0 + cols;
      const b1 = a1 + 1;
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

// Builds a smooth sculpted anatomical human head (brow ridge, deep orbital sockets, continuous nasal bridge & tip, cheekbones, jaw taper)
// Welds iu=0 and iu=segU so the center-front nose/forehead normal seam disappears completely.
export function evalHeadEllipsoid(phi, th, ryScale, radOffset = 0) {
  const sp = Math.sin(phi);
  const cp = Math.cos(phi);
  const ct = Math.cos(th);
  const st = Math.sin(th);
  let rx = 0.146;
  let rz = 0.136;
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
  return [
    (rx + bump + radOffset) * sp * ct,
    (0.146 * ryScale + radOffset) * cp,
    (rz + bump * 0.25 + radOffset) * sp * st,
  ];
}

export function buildAnatomicalHeadGeometry(ryScale = 1.11) {
  const segU = 28;
  const segV = 20;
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
  g.computeVertexNormals();
  return g;
}

// Single conformal welded shell matching evalHeadEllipsoid (+0.0045 radial offset).
// mode: 'balaclava' (superellipse eye slit), 'balaclava_lower' (unhelmeted lower/sides behind hair), 'hair' (crown + tapered sideburns + full occiput).
export function buildBalaclavaShellGeometry(ryScale = 1.10, mode = 'balaclava') {
  const segU = 24;
  const segV = 14;
  const radOff = mode === 'hair' ? 0.0065 : 0.0072;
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
    const yOff = 0.146 * ryScale * Math.cos(phiMid);
    for (let iu = 0; iu < segU; iu++) {
      let thMid = ((iu + 0.5) / segU) * TAU;
      if (thMid > Math.PI) thMid -= TAU;
      const inEyeSlit = evalEyeDist(thMid, yOff) < 1.0;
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
  const maxRy = 0.146 * ryScale;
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

// Curved offset helmet shell band built from exact dome radial profile (zero z-fighting!)
export function domeBand(profile, yLo, yHi, radOffset, phiStart, phiLen, segs = 24) {
  const sampleR = (y) => {
    for (let i = 0; i < profile.length - 1; i++) {
      const [r0, y0] = profile[i];
      const [r1, y1] = profile[i + 1];
      if (y >= y0 && y <= y1) {
        const t = (y - y0) / Math.max(1e-5, y1 - y0);
        return lerp(r0, r1, t);
      }
    }
    return profile[0][0];
  };
  const yMid = (yLo + yHi) * 0.5;
  return latheY([
    [sampleR(yLo) + radOffset, yLo],
    [sampleR(yMid) + radOffset, yMid],
    [sampleR(yHi) + radOffset, yHi],
  ], segs, phiStart, phiLen);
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
    case MID_CORDURA: return 5.2;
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
    case MID_CANVAS: return 4.8;
    case MID_PATCH: return 5.2;
    default: return 4.5;
  }
}

export function bake(list, skinned) {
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
  const skinIndex = skinned ? new Uint16Array(n * 4) : null;
  const skinWeight = skinned ? new Float32Array(n * 4) : null;
  let o = 0;
  for (let i = 0; i < list.length; i++) {
    const { g, hex, glow: gl, rough, metal, bone, matId = 0, ao = 1.0 } = list[i];
    const pa = g.attributes.position;
    const na = g.attributes.normal;
    const vca = g.attributes.color;
    const uvScale = uvScaleForMat(matId);
    _tmpCol.setHex(hex); // sRGB hex -> linear working space
    const aoLin = clamp(ao, 0.35, 1.0);
    const cr = _tmpCol.r * aoLin;
    const cg = _tmpCol.g * aoLin;
    const cb = _tmpCol.b * aoLin;
    for (let v = 0; v < pa.count; v++) {
      const px = pa.getX(v);
      const py = pa.getY(v);
      const pz = pa.getZ(v);
      const nx = na.getX(v);
      const ny = na.getY(v);
      const nz = na.getZ(v);
      const v3 = (o + v) * 3;
      const v2 = (o + v) * 2;
      pos[v3] = px; pos[v3 + 1] = py; pos[v3 + 2] = pz;
      nor[v3] = nx; nor[v3 + 1] = ny; nor[v3 + 2] = nz;
      if (vca) {
        col[v3] = cr * vca.getX(v); col[v3 + 1] = cg * vca.getY(v); col[v3 + 2] = cb * vca.getZ(v);
      } else {
        col[v3] = cr; col[v3 + 1] = cg; col[v3 + 2] = cb;
      }
      pbr[v3] = gl; pbr[v3 + 1] = rough; pbr[v3 + 2] = metal;
      // Box-projected bone-local UV & orthogonal tangent (zero dFdx, zero swimming!)
      const ax = Math.abs(nx), ay = Math.abs(ny), az = Math.abs(nz);
      let u, tv, tx, ty, tz;
      if (ay >= ax && ay >= az) {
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
      }
    }
    const ia = g.index;
    const nIdx = ia ? ia.count : pa.count;
    for (let k = 0; k < nIdx; k++) index[io + k] = o + (ia ? ia.getX(k) : k);
    io += nIdx;
    o += pa.count;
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
  }
  out.computeBoundingSphere();
  return out;
}

// Whole body, every part authored in the frame of the bone that carries it (joint at the
// origin, limbs hanging along -Y). team 0/1, role 0 Breacher / 1 Smoker / 2 Scout.
export function buildBodyGeometry(team, role, helmet, backShield) {
  const L = [];
  // team 1 = Blue (Counter-Terrorist / Defend), team 0 = Red (Terrorist / Attack)
  const isBlue = team === 1;
  const teamHex = isBlue ? PALETTE.teamBlue : PALETTE.teamRed;
  const teamEdge = isBlue ? PALETTE.teamBlueEdge : PALETTE.teamRedEdge;
  const teamDeep = isBlue ? PALETTE.teamBlueDeep : PALETTE.teamRedDeep;
  const colFatigue = isBlue ? COL.ctFatigue : COL.tFatigue;
  const colVest = isBlue ? COL.ctVest : COL.tVest;
  const colTrousers = isBlue ? COL.ctTrousers : COL.tTrousers;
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
  const teamAccentDeep = isBlue ? COL.ctAzureDark : COL.tCrimson;
  // Full athletic Crye G3 / Gorka hip & trouser seat volume (smooth transition into thighs)
  mp(B_PELVIS, latheY([
    [0.148, -0.084], [0.162, -0.036], [0.164, 0.034], [0.152, 0.105], [0.142, 0.175], [0.134, 0.228],
  ], 18), colTrousers, 0, MAT_FATIGUE, 0, 0, 0, 0, 0, 0, 0.88, 1, 1.24 * bulk, MID_RIPSTOP, 0.88);
  // Gusseted combat trouser crotch bridging upper thighs cleanly (saves 124 tris vs sphere)
  mp(B_PELVIS, chamferBox(0.178, 0.128, 0.280 * bulk, 0.032, 1), colTrousers, 0, MAT_FATIGUE, 0, -0.024, 0, 0, 0, 0, 1, 1, 1, MID_RIPSTOP, 0.82);
  // Tactical belt (black rig belt for CT, worn leather/web belt for T)
  mp(B_PELVIS, latheY([
    [0.149, 0.046], [0.163, 0.060], [0.163, 0.108], [0.149, 0.122],
  ], 20), isBlue ? COL.pad : COL.tBoot, 0, isBlue ? MAT_RUBBER : MAT_LEATHER, 0, 0, 0, 0, 0, 0, 0.90, 1, 1.26 * bulk, isBlue ? MID_CORDURA : MID_LEATHER, 0.90);
  // Belt buckle (AustriAlpin Cobra buckle CT vs brass prong frame buckle T)
  mp(B_PELVIS, chamferBox(0.036, 0.056, 0.080, 0.007), isBlue ? COL.gunDark : COL.brass, 0, isBlue ? MAT_GUN : MAT_STEEL, 0.145, 0.084, 0, 0, 0, 0, 1, 1, 1, isBlue ? MID_GUNMETAL : MID_STEEL);
  mp(B_PELVIS, chamferBox(0.018, 0.034, 0.038, 0.004), isBlue ? COL.steel : COL.gunDark, 0, MAT_STEEL, 0.158, 0.084, 0, 0, 0, 0, 1, 1, 1, MID_STEEL);
  // Hanging tactical clip / carabiner on left hip belt (anodized blue CT, brass/steel T)
  mp(B_PELVIS, chamferBox(0.022, 0.048, 0.024, 0.005), isBlue ? COL.carabinerBlue : COL.brass, 0, MAT_STEEL, 0.108, 0.062, -0.156 * bulk, 0, 0, 0.16, 1, 1, 1, MID_STEEL);
  // Folded dump pouch (left hip) + belt-loop anchor for drop-leg holster (right hip) + cross-draw knife sheath (left front belt)
  mp(B_PELVIS, chamferBox(0.114, 0.128, 0.066, 0.016, 1), colPouch, 0, MAT_ARMOR, -0.048, 0.030, -0.194 * bulk, 0, 0, 0, 1, 1, 1, rigMid, 0.88);
  mp(B_PELVIS, chamferBox(0.098, 0.032, 0.062, 0.008), isBlue ? COL.pad : COL.tBoot, 0, isBlue ? MAT_RUBBER : MAT_LEATHER, -0.048, 0.088, -0.194 * bulk, 0, 0, 0, 1, 1, 1, isBlue ? MID_RUBBER : MID_LEATHER);
  mp(B_PELVIS, chamferBox(0.056, 0.062, 0.018, 0.004), isBlue ? COL.pad : COL.tBoot, 0, isBlue ? MAT_RUBBER : MAT_LEATHER, 0.032, 0.066, 0.194 * bulk, 0, 0, 0, 1, 1, 1, isBlue ? MID_CORDURA : MID_LEATHER, 0.86);
  // Empty belt knife sheath + retention keeper (sheathed handle is a pooled bone child hidden when dispW === 4)
  mp(B_PELVIS, chamferBox(0.042, 0.132, 0.022, 0.004), isBlue ? COL.gunDark : COL.tBoot, 0, isBlue ? MAT_RUBBER : MAT_LEATHER, 0.052, 0.052, -0.196 * bulk, 0, 0, -0.22, 1, 1, 1, isBlue ? MID_POLYMER : MID_LEATHER, 0.88);
  mp(B_PELVIS, new THREE.BoxGeometry(0.046, 0.018, 0.028), isBlue ? COL.pad : COL.tVest, 0, isBlue ? MAT_RUBBER : MAT_LEATHER, 0.052, 0.052, -0.196 * bulk, 0, 0, -0.22, 1, 1, 1, isBlue ? MID_RUBBER : MID_LEATHER, 0.86);
  // Lower-back trauma IFAK medical pouch + crisp cross
  mp(B_PELVIS, chamferBox(0.068, 0.098, 0.152 * bulk, 0.016, 1), colPouch, 0, MAT_ARMOR, -0.148, 0.056, 0, 0, 0, 0, 1, 1, 1, rigMid, 0.88);
  mp(B_PELVIS, chamferBox(0.012, 0.054, 0.020, 0.002), COL.ifakRed, 0, MAT_FATIGUE, -0.180, 0.056, 0, 0, 0, 0, 1, 1, 1, MID_PATCH);
  mp(B_PELVIS, chamferBox(0.014, 0.020, 0.054, 0.002), COL.ifakWhite, 0, MAT_FATIGUE, -0.181, 0.056, 0, 0, 0, 0, 1, 1, 1, MID_PATCH);

  // ---- chest (origin = waist pivot, shoulders at y = SHOULDER_Y)
  // Athletic tapered torso core sized strictly inside the plate carrier vest (zero side clip!)
  mp(B_CHEST, latheY([
    [0.128, -0.020], [0.144, 0.048], [0.156, 0.140], [0.164, 0.235],
    [0.148, 0.292], [0.124, 0.326], [0.090, 0.348],
  ], 20), colFatigue, 0, MAT_FATIGUE, 0, 0, 0, 0, 0, 0, 0.86, 1, 1.18 * bulk, MID_RIPSTOP, 0.92);
  // Sculpted trapezius yoke connecting torso naturally to neck & shoulder caps
  mp(B_CHEST, new THREE.CapsuleGeometry(0.088 * bulk, 0.255 * bulk, 4, 12), colFatigue, 0, MAT_FATIGUE, -0.004, SHOULDER_Y - 0.005, 0, Math.PI / 2, 0, 0, 0.98, 1.0, 0.88, MID_RIPSTOP, 0.92);
  // Layered plate carrier (CT sleek black Cordura) / Chicom flak vest (T weathered olive-tan canvas)
  mp(B_CHEST, latheY([
    [0.158, 0.026], [0.170, 0.048], [0.178, 0.145], [0.178, 0.242], [0.166, 0.282], [0.142, 0.296],
  ], 20), colRig, 0, MAT_ARMOR, 0.004, 0, 0, 0, 0, 0, heavy ? 0.98 : 0.92, 1, 1.26 * bulk, rigMid, 0.94);
  // Beveled swimmer-cut SAPI ballistic plates (front & back)
  const sapiShape = [
    [-0.128 * bulk, -0.088], [0.128 * bulk, -0.088],
    [0.128 * bulk, 0.024], [0.088 * bulk, 0.098],
    [-0.088 * bulk, 0.098], [-0.128 * bulk, 0.024],
  ];
  mp(B_CHEST, extrudeXY(sapiShape, 0.048, 0.011, 1), colRig, 0, MAT_ARMOR, 0.152, 0.172, 0, 0, Math.PI / 2, 0, 1, 1, 1, rigMid, 0.94);
  mp(B_CHEST, extrudeXY(sapiShape, 0.048, 0.011, 1), colRig, 0, MAT_ARMOR, -0.148, 0.174, 0, 0, Math.PI / 2, 0, 1, 1, 1, rigMid, 0.92);
  // Horizontal MOLLE webbing strips (CT) / stitched canvas cross-straps (T), cleared of mag pouches
  for (let r = 1; r < 3; r++) {
    mp(B_CHEST, new THREE.BoxGeometry(0.010, 0.015, 0.232 * bulk), isBlue ? COL.pad : COL.tBoot, 0, isBlue ? MAT_RUBBER : MAT_LEATHER, heavy ? 0.183 : 0.178, 0.102 + r * 0.044, 0, 0, 0, 0, 1, 1, 1, isBlue ? MID_CORDURA : MID_CANVAS, 0.80);
  }
  // Faction torso identity: CT sleek side cummerbund plates vs T draped crimson keffiyeh/shemagh scarf!
  if (isBlue) {
    for (const sz of [-1, 1]) {
      mp(B_CHEST, chamferBox(0.186, 0.114, 0.036, 0.010, 1), COL.ctVest, 0, MAT_ARMOR, 0.004, 0.116, sz * 0.214 * bulk, 0, 0, 0, 1, 1, 1, MID_CORDURA, 0.88);
      mp(B_CHEST, chamferBox(0.156, 0.022, 0.014, 0.004), COL.ctAzureDark, 0, MAT_FATIGUE, 0.004, 0.116, sz * (0.232 * bulk), 0, 0, 0, 1, 1, 1, MID_PATCH);
    }
  } else {
    // Rich woven crimson keffiyeh/shemagh neck wrap + draped asymmetric front tail!
    mp(B_CHEST, latheY([
      [0.132, NECK_Y - 0.104], [0.126, NECK_Y - 0.068], [0.112, NECK_Y - 0.032], [0.094, NECK_Y - 0.002],
    ], 18), COL.tShemagh, 0, MAT_FATIGUE, 0.006, 0, 0, 0, 0, 0, 1.06, 1.0, 1.16, MID_SHEMAGH, 0.96);
    mp(B_CHEST, new THREE.TorusGeometry(0.110, 0.028, 6, 14), COL.tShemagh, 0, MAT_FATIGUE, 0.008, NECK_Y - 0.056, 0, Math.PI / 2 + 0.14, 0, 0, 1, 1, 1, MID_SHEMAGH, 0.98);
    mp(B_CHEST, new THREE.TorusGeometry(0.118, 0.020, 5, 14), COL.tCrimson, 0, MAT_FATIGUE, 0.004, NECK_Y - 0.078, 0, Math.PI / 2 - 0.08, 0, 0, 1.05, 1.08, 1.0, MID_SHEMAGH, 0.90);
    // Loose draped triangular shemagh tail hugging upper-right chest slope from neck wrap (clears admin pouch, IFF patch & flare!)
    const tailG = extrudeXY([
      [-0.030, 0.032], [0.030, 0.032], [0.018, -0.026], [0.0, -0.032], [-0.020, -0.024],
    ], 0.014, 0.004, 1);
    tailG.rotateX(-0.36);
    mp(B_CHEST, tailG, COL.tShemagh, 0, MAT_FATIGUE, 0.158, 0.264, 0.116, 0, Math.PI / 2, 0, 1, 1, 1, MID_SHEMAGH, 0.94);
  }
  // Upper chest admin pouch + team IFF patch + anodized blue carabiner (CT) / amber chemlight (both) + 3 mag pouches w/ visible metal mags!
  mp(B_CHEST, chamferBox(0.044, 0.076, 0.156 * bulk, 0.012, 1), colPouch, 0, MAT_ARMOR, heavy ? 0.179 : 0.172, 0.228, 0, 0, 0, 0, 1, 1, 1, rigMid, 0.92);
  mp(B_CHEST, chamferBox(0.014, 0.036, 0.094 * bulk, 0.003), teamAccent, 0, MAT_FATIGUE, heavy ? 0.201 : 0.194, 0.242, 0, 0, 0, 0, 1, 1, 1, MID_PATCH);
  // Iconic anodized blue climbing carabiner (CT, straight from reference photo!) vs taped crimson flare (T)
  if (isBlue) {
    mp(B_CHEST, new THREE.TorusGeometry(0.022, 0.006, 6, 12), COL.carabinerBlue, 0, MAT_STEEL, 0.200, 0.170, 0.118 * bulk, 0, Math.PI / 2, 0.15, 0.72, 1.18, 1.0, MID_STEEL);
    mp(B_CHEST, new THREE.CylinderGeometry(0.008, 0.008, 0.088, 8), COL.chemlight, 0, MAT_FDE, 0.184, 0.222, -0.096 * bulk, 0.06, 0, 0.04, 1, 1, 1, MID_POLYMER);
  } else {
    mp(B_CHEST, new THREE.CylinderGeometry(0.012, 0.012, 0.094, 10), COL.tCrimsonBright, 0, MAT_FDE, 0.190, 0.184, 0.120 * bulk, 0.18, 0, 0.22, 1, 1, 1, MID_POLYMER);
    mp(B_CHEST, new THREE.CylinderGeometry(0.013, 0.013, 0.018, 10), COL.gunDark, 0, MAT_RUBBER, 0.190, 0.214, 0.120 * bulk, 0.18, 0, 0.22, 1, 1, 1, MID_RUBBER);
  }
  // Double-stack magazine pouches with VISIBLE metallic / bakelite magazines protruding!
  for (let k = -1; k <= 1; k++) {
    const mx = (heavy ? 0.190 : 0.186) - (k !== 0 ? 0.012 : 0);
    const mry = -k * 0.20;
    const py = 0.080 + (k === 0 ? 0.012 : 0);
    const pz = k * 0.086 * bulk;
    mp(B_CHEST, chamferBox(0.062, 0.104, 0.072, 0.012, 1), colPouch, 0, MAT_ARMOR, mx, py, pz, 0, mry, 0, 1, 1, 1, rigMid, 0.88);
    // Protruding magazine top (matte gunmetal STANAG CT vs warm curved bakelite AK T!)
    mp(B_CHEST, chamferBox(0.040, 0.056, 0.050, 0.005), isBlue ? COL.gun : COL.bakelite, 0, isBlue ? MAT_GUN : MAT_FDE, mx + 0.002, py + 0.056, pz, 0, mry, isBlue ? 0 : -0.16, 1, 1, 1, isBlue ? MID_GUNMETAL : MID_POLYMER);
    mp(B_CHEST, new THREE.TorusGeometry(0.015, 0.0035, 5, 10), COL.pad, 0, MAT_RUBBER, mx + 0.006, py + 0.086, pz, 0, Math.PI / 2 + mry, 0, 1, 1, 1, MID_RUBBER);
  }
  // PRC-152 radio + whip antenna + shoulder PTT + coiled comms wire (CT) / field handset (T)
  mp(B_CHEST, chamferBox(0.050, 0.122, 0.058, 0.009), COL.gunDark, 0, MAT_GUN, 0.114, 0.145, -0.176 * bulk, 0, 0, 0, 1, 1, 1, MID_GUNMETAL);
  mp(B_CHEST, new THREE.CylinderGeometry(0.005, 0.007, 0.115, 8), COL.gunDark, 0, MAT_RUBBER, 0.114, 0.255, -0.184 * bulk, 0, 0, 0.08, 1, 1, 1, MID_RUBBER);
  mp(B_CHEST, chamferBox(0.040, 0.046, 0.040, 0.007), COL.gun, 0, MAT_GUN, 0.126, 0.264, -0.132 * bulk, 0, 0, 0, 1, 1, 1, MID_GUNMETAL);
  mp(B_CHEST, tubeArc([
    [0.114, 0.202, -0.176 * bulk],
    [0.122, 0.214, -0.182 * bulk],
    [0.132, 0.222, -0.172 * bulk],
    [0.128, 0.232, -0.152 * bulk],
    [0.126, 0.244, -0.132 * bulk],
  ], 0.005, 8, 4), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
  // Clean 2-point tactical sling (NO duplicate closing control point!)
  mp(B_CHEST, tubeArc([
    [0.01, 0.308, 0.108],
    [0.145, 0.265, 0.078],
    [0.205, 0.165, -0.02],
    [0.180, 0.088, -0.135 * bulk],
    [0.01, 0.072, -0.198 * bulk],
    [-0.172, 0.155, -0.08],
    [-0.145, 0.265, 0.06],
  ], 0.013, 24, 6, true), isBlue ? COL.pad : COL.tVest, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_CORDURA);
  mp(B_CHEST, chamferBox(0.026, 0.042, 0.044, 0.005), COL.steel, 0, MAT_STEEL, 0.202, 0.198, 0.022 * bulk, 0.65, 0, 0.12, 1, 1, 1, MID_STEEL);
  // Shoulder straps + crisp top-visible team IFF flashes (overhead 2.5D squint-test readability!)
  for (const sz of [-1, 1]) {
    mp(B_CHEST, chamferBox(0.214, 0.038, 0.072, 0.010, 1), colRig, 0, MAT_ARMOR, 0, 0.304, sz * 0.108, 0, 0, 0, 1, 1, 1, rigMid, 0.90);
    // Low-profile flush team IFF shoulder patch (exact PALETTE team color for 2.5D squint-test readability!)
    mp(B_CHEST, chamferBox(0.108, 0.010, 0.068, 0.004), teamHex, 0, MAT_FATIGUE, -0.022, 0.319, sz * 0.114, 0, 0, 0, 1, 1, 1, MID_PATCH);
  }
  // Upper-back horizontal team IFF morale/unit patch
  mp(B_CHEST, chamferBox(0.018, 0.048, 0.162 * bulk, 0.004), teamAccent, 0, MAT_FATIGUE, -0.175, 0.246, 0, 0, 0, 0, 1, 1, 1, MID_PATCH);
  // Smooth balaclava neck gaiter sealing cleanly up inside head shell (all variants wear a lower balaclava)
  const balaclavaHex = isBlue ? 0x171a1f : 0x191916;
  mp(B_CHEST, new THREE.CylinderGeometry(0.074, 0.090, 0.146, 12, 1, false), balaclavaHex, 0, MAT_FATIGUE, 0.006, NECK_Y - 0.018, 0, 0, 0, 0, 1, 1, 1, MID_KNIT, 0.80);

  // ---- head (origin = neck joint, centre at y = HEAD_C)
  // Parametric sculpted human head (brow ridge, recessed sockets, continuous nasal bridge & tip, cheekbones, jaw taper)
  const skinBase = isBlue ? COL.skinBare : 0xb58565;
  mp(B_HEAD, buildAnatomicalHeadGeometry(1.10), skinBase, 0, MAT_SKIN, 0.010, HEAD_C, 0, 0, 0, 0, 1, 1, 1, MID_SKIN, 0.96);
  // Stern realistic recessed almond eyes + skull-hugging focused eyebrows anchored directly to evalHeadEllipsoid
  for (const sz of [-1, 1]) {
    const ep = evalHeadEllipsoid(1.50, sz * 0.32, 1.10, 0);
    const ex = 0.010 + ep[0];
    const ey = HEAD_C + ep[1];
    const ez = ep[2];
    const eYaw = -sz * 0.36;
    const nx = Math.cos(eYaw);
    const nz = -Math.sin(eYaw);
    // Warm off-white shaded sclera aligned tangent to real face triangle chord (headX=0.1346 at eye center!)
    const scX = ex + 0.0094;
    const scY = ey - 0.0016;
    const scR = 0.0150;
    const scDepth = scR * 0.30;
    mp(B_HEAD, new THREE.SphereGeometry(scR, 8, 6), 0xd4cdc0, 0, MAT_SKIN, scX, scY, ez, 0, eYaw, 0, 0.30, 0.40, 1.02, MID_SKIN, 0.88);
    // Crisp dark-slate/hazel iris disc seated flush on sclera front (fills vertical aperture, zero floating dot!)
    const irX = scX + nx * (scDepth + 0.0005);
    const irZ = ez + nz * (scDepth + 0.0005);
    mp(B_HEAD, new THREE.CircleGeometry(0.0058, 10), isBlue ? 0x2f4354 : 0x3e2c1e, 0, [0.22, 0.06], irX, scY, irZ, 0, Math.PI / 2 + eYaw, 0, 1, 1, 1, MID_SKIN, 0.92);
    // Inner dark pupil flush on front of iris
    const puX = scX + nx * (scDepth + 0.00085);
    const puZ = ez + nz * (scDepth + 0.00085);
    mp(B_HEAD, new THREE.CircleGeometry(0.0026, 8), 0x0d0b0a, 0, [0.16, 0.04], puX, scY, puZ, 0, Math.PI / 2 + eYaw, 0, 1, 1, 1, MID_SKIN, 0.95);
    // Tangent-aligned dark upper eyelid fold / lashline hugging top edge of sclera (focused stern gaze!)
    const tZ = Math.cos(eYaw);
    const tX = Math.sin(eYaw);
    const lidSpan = 0.0142 * sz;
    mp(B_HEAD, tubeArc([
      [scX + nx * (scDepth * 0.72) - tX * lidSpan, scY + 0.0032, ez + nz * (scDepth * 0.72) - tZ * lidSpan],
      [scX + nx * (scDepth + 0.0014), scY + 0.0046, ez + nz * (scDepth + 0.0014)],
      [scX + nx * (scDepth * 0.70) + tX * lidSpan, scY + 0.0024, ez + nz * (scDepth * 0.70) + tZ * lidSpan],
    ], 0.0024, 4, 3), 0x1b1512, 0, MAT_SKIN, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_SKIN, 0.70);
    // Sculpted stern lower/darker eyebrows hugging evalHeadEllipsoid ridge (proud of chord, angled sternly inward)
    const b0 = evalHeadEllipsoid(1.456, sz * 0.16, 1.10, 0.0066);
    const b1 = evalHeadEllipsoid(1.434, sz * 0.31, 1.10, 0.0066);
    const b2 = evalHeadEllipsoid(1.438, sz * 0.47, 1.10, 0.0056);
    mp(B_HEAD, tubeArc([
      [0.010 + b0[0], HEAD_C + b0[1], b0[2]],
      [0.010 + b1[0], HEAD_C + b1[1], b1[2]],
      [0.010 + b2[0], HEAD_C + b2[1], b2[2]],
    ], 0.0048, 4, 4), 0x1b1512, 0, MAT_FATIGUE, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_KNIT, 0.78);
  }
  // Single conformal welded balaclava shell (superellipse eye slit, full occiput coverage, zero square temple cutouts!)
  if (isBlue && !helmet) {
    mp(B_HEAD, buildBalaclavaShellGeometry(1.10, 'balaclava_lower'), balaclavaHex, 0, MAT_FATIGUE, 0.010, HEAD_C, 0, 0, 0, 0, 1, 1, 1, MID_KNIT, 0.86);
    mp(B_HEAD, buildBalaclavaShellGeometry(1.10, 'hair'), COL.hair, 0, MAT_FATIGUE, 0.010, HEAD_C, 0, 0, 0, 0, 1, 1, 1, MID_KNIT, 0.88);
  } else {
    mp(B_HEAD, buildBalaclavaShellGeometry(1.10, 'balaclava'), balaclavaHex, 0, MAT_FATIGUE, 0.010, HEAD_C, 0, 0, 0, 0, 1, 1, 1, MID_KNIT, 0.86);
  }

  if (helmet) {
    if (isBlue) {
      // CT (Blue) RAID/GIGN matte slate-graphite ballistic helmet (dome-matched azure ID band offset +0.005: ZERO z-fighting!)
      const ctProf = [
        [0.196, 0.024], [0.192, 0.052], [0.180, 0.102], [0.156, 0.148],
        [0.118, 0.182], [0.068, 0.200], [0.0, 0.206],
      ];
      mp(B_HEAD, latheY(ctProf, 20), COL.ctHelmet, 0, MAT_KEVLAR, -0.004, HEAD_C + 0.012, 0, 0, 0, 0, 1.07, 1.0, 1.02, MID_KEVLAR, 0.98);
      // Rolled black rubber edge trim hugging shell rim
      mp(B_HEAD, new THREE.TorusGeometry(0.193, 0.012, 6, 18), COL.pad, 0, MAT_RUBBER, -0.004, HEAD_C + 0.033, 0, Math.PI / 2, 0, 0, 1.07, 1.02, 1.0, MID_RUBBER);
      // Dome-matched azure IFF side/rear band (+0.005 outward: zero z-fighting, instant 2.5D top-down read!)
      mp(B_HEAD, domeBand(ctProf, 0.048, 0.088, 0.005, Math.PI * 0.5 + 0.68, TAU - 1.36, 16), COL.ctAzure, 0, MAT_FATIGUE, -0.004, HEAD_C + 0.012, 0, 0, 0, 0, 1.07, 1.0, 1.02, MID_PATCH);
      // Crown Velcro loop panel + Hel-Star strobe with azure ID cap
      mp(B_HEAD, chamferBox(0.132, 0.018, 0.098, 0.006), COL.ctVest, 0, MAT_FATIGUE, -0.022, HEAD_C + 0.198, 0, 0, 0, 0, 1, 1, 1, MID_PATCH);
      mp(B_HEAD, chamferBox(0.062, 0.024, 0.052, 0.006), COL.gunDark, 0, MAT_GUN, -0.032, HEAD_C + 0.206, 0, 0, 0, 0, 1, 1, 1, MID_GUNMETAL);
      mp(B_HEAD, chamferBox(0.044, 0.018, 0.036, 0.004), COL.ctAzure, 0.10, MAT_OPTIC, -0.032, HEAD_C + 0.218, 0, 0, 0, 0, 1, 1, 1, MID_OPTIC);
      // Rear counterweight battery pack + coiled power cable
      mp(B_HEAD, chamferBox(0.054, 0.070, 0.116, 0.011), COL.ctVest, 0, MAT_ARMOR, -0.188, HEAD_C + 0.072, 0, 0, 0, 0.20, 1, 1, 1, MID_CORDURA);
      mp(B_HEAD, tubeArc([
        [-0.184, HEAD_C + 0.094, 0.054], [-0.155, HEAD_C + 0.054, 0.142], [-0.06, HEAD_C + 0.025, 0.172],
      ], 0.007, 8, 5), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
      // Role-authentic CT front hardware: Breacher = riot visor rain-seal gasket + machined steel side pivot brackets/ratchet knobs!
      // Smoker/Scout = Wilcox L4G24 NVG shroud + dual PVS-31 binoculars (or monocular thermal)!
      if (role === 0) {
        // Watertight stepped riot-visor rain-seal brow gasket & top flange bridging helmet dome (x~0.180) -> visor top (x~0.226)
        mp(B_HEAD, solidArc(0.172, 0.215, -0.012, 0.012, -1.02, 1.02, 14), COL.pad, 0, MAT_RUBBER, -0.004, HEAD_C + 0.088, 0, 0, 0, 0, 1.07, 1.0, 1.02, MID_RUBBER);
        // Steel clamping rail seated flush along the helmet front dome junction
        mp(B_HEAD, new THREE.TorusGeometry(0.193, 0.007, 5, 12, 2.04), COL.steel, 0, MAT_STEEL, -0.004, HEAD_C + 0.098, 0, Math.PI / 2, 0, -1.02, 1.07, 1.02, 1.0, MID_STEEL);
        // Machined steel side pivot brackets, ratchet tension knobs & visor side arms meeting visor glass edge flush
        for (const sz of [-1, 1]) {
          mp(B_HEAD, new THREE.CylinderGeometry(0.028, 0.028, 0.024, 10), COL.steel, 0, MAT_STEEL, 0.046, HEAD_C + 0.056, sz * 0.204, Math.PI / 2, 0, 0, 1, 1, 1, MID_STEEL);
          mp(B_HEAD, new THREE.CylinderGeometry(0.015, 0.015, 0.032, 8), COL.gunDark, 0, MAT_GUN, 0.046, HEAD_C + 0.056, sz * 0.210, Math.PI / 2, 0, 0, 1, 1, 1, MID_GUNMETAL);
          mp(B_HEAD, chamferBox(0.090, 0.022, 0.014, 0.004), COL.steel, 0, MAT_STEEL, 0.086, HEAD_C + 0.056, sz * 0.194, 0, sz * 0.24, 0, 1, 1, 1, MID_STEEL);
        }
      } else {
        // Wilcox L4G24 NVG shroud (flush with helmet front) + articulated dovetail arm + compact stowed PVS-31 binoculars
        mp(B_HEAD, chamferBox(0.032, 0.058, 0.064, 0.006), COL.gunDark, 0, MAT_GUN, 0.194, HEAD_C + 0.098, 0, 0, 0, -0.28, 1, 1, 1, MID_GUNMETAL);
        limb(L, B_HEAD, 0.198, HEAD_C + 0.106, 0, 0.214, HEAD_C + 0.140, 0, 0.012, 0.011, COL.steel, 6, MAT_STEEL[0], MAT_STEEL[1], true, MID_STEEL);
        mp(B_HEAD, chamferBox(0.028, 0.022, 0.078, 0.005), COL.steel, 0, MAT_STEEL, 0.214, HEAD_C + 0.142, 0, 0, 0, -0.34, 1, 1, 1, MID_STEEL);
        for (const sz of [-1, 1]) {
          mp(B_HEAD, new THREE.CylinderGeometry(0.016, 0.019, 0.068, 10), COL.gunDark, 0, MAT_GUN, 0.220, HEAD_C + 0.148, sz * 0.029, 0, 0, -0.94, 1, 1, 1, MID_GUNMETAL);
          mp(B_HEAD, new THREE.CylinderGeometry(0.018, 0.018, 0.012, 10), COL.steel, 0, MAT_STEEL, 0.244, HEAD_C + 0.166, sz * 0.029, 0, 0, -0.94, 1, 1, 1, MID_STEEL);
          mp(B_HEAD, new THREE.CylinderGeometry(0.013, 0.013, 0.008, 10), COL.opticTint, 0.14, MAT_OPTIC, 0.249, HEAD_C + 0.170, sz * 0.029, 0, 0, -0.94, 1, 1, 1, MID_OPTIC);
        }
        if (role === 1) {
          // Matte rubber lower respirator seal gasket moved out of transparent visor shader!
          mp(B_HEAD, new THREE.TorusGeometry(0.167, 0.0055, 5, 18, 1.64), COL.pad, 0, MAT_RUBBER, 0.012, HEAD_C - 0.038, 0, Math.PI / 2, 0, -0.82, 1, 1, 1, MID_RUBBER);
        } else if (role === 2) {
          // Matte polymer tactical dust-goggle frame + tangent-aligned side posts on CT Scout
          mp(B_HEAD, new THREE.TorusGeometry(0.166, 0.006, 5, 14, 1.48), COL.gunDark, 0, MAT_RUBBER, 0.014, HEAD_C + 0.041, 0, Math.PI / 2, 0, -0.74, 1, 1, 1, MID_RUBBER);
          mp(B_HEAD, new THREE.TorusGeometry(0.166, 0.006, 5, 14, 1.48), COL.gunDark, 0, MAT_RUBBER, 0.014, HEAD_C - 0.017, 0, Math.PI / 2, 0, -0.74, 1, 1, 1, MID_RUBBER);
          for (const sz of [-1, 1]) {
            mp(B_HEAD, chamferBox(0.015, 0.062, 0.013, 0.003), COL.gunDark, 0, MAT_RUBBER, 0.014 + 0.166 * Math.cos(0.74), HEAD_C + 0.012, sz * 0.166 * Math.sin(0.74), 0, -sz * 0.74, 0, 1, 1, 1, MID_RUBBER);
          }
        }
      }
      // Side ARC rails + slim oval OD-green Peltor ComTac active headset cups + swivel yokes + boom mic!
      for (const sz of [-1, 1]) {
        mp(B_HEAD, chamferBox(0.150, 0.024, 0.020, 0.004), COL.gunDark, 0, MAT_GUN, 0.014, HEAD_C + 0.052, sz * 0.196, 0, 0, 0, 1, 1, 1, MID_POLYMER);
        // Dual curved steel wire mounting hangers from ARC rail into swivel yoke clamp
        mp(B_HEAD, tubeArc([
          [-0.020, HEAD_C + 0.044, sz * 0.200], [-0.020, HEAD_C + 0.016, sz * 0.188], [-0.020, HEAD_C + 0.004, sz * 0.174],
        ], 0.0035, 5, 4), COL.steel, 0, MAT_STEEL, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_STEEL);
        mp(B_HEAD, tubeArc([
          [0.012, HEAD_C + 0.044, sz * 0.200], [0.012, HEAD_C + 0.016, sz * 0.188], [0.012, HEAD_C + 0.004, sz * 0.174],
        ], 0.0035, 5, 4), COL.steel, 0, MAT_STEEL, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_STEEL);
        // Contoured slim oval OD-green Peltor ComTac earcup tilted to hug skull + swivel yoke collar
        mp(B_HEAD, new THREE.CylinderGeometry(0.039, 0.043, 0.036, 12), COL.ctHeadsetOd, 0, MAT_FDE, -0.006, HEAD_C - 0.010, sz * 0.160, Math.PI / 2, 0, -sz * 0.10, 0.84, 0.82, 1.06, MID_POLYMER);
        mp(B_HEAD, new THREE.TorusGeometry(0.040, 0.009, 5, 12), COL.ctHeadsetPad, 0, MAT_RUBBER, -0.006, HEAD_C - 0.010, sz * 0.145, 0, sz * 0.10, 0, 0.84, 1.06, 1.0, MID_RUBBER);
        mp(B_HEAD, chamferBox(0.044, 0.014, 0.012, 0.003), COL.gunDark, 0, MAT_STEEL, -0.004, HEAD_C + 0.004, sz * 0.175, 0, 0, -sz * 0.10, 1, 1, 1, MID_STEEL);
      }
      // Boom mic routed cleanly OUTSIDE cheek + tucked low along jaw edge
      mp(B_HEAD, tubeArc([
        [-0.002, HEAD_C - 0.020, -0.172], [0.095, HEAD_C - 0.072, -0.168], [0.176, HEAD_C - 0.082, -0.068],
      ], 0.006, 8, 5), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
      mp(B_HEAD, new THREE.CapsuleGeometry(0.010, 0.014, 3, 6), 0x101216, 0, MAT_FATIGUE, 0.180, HEAD_C - 0.082, -0.064, Math.PI / 2, 0, 0.35, 1, 1, 1, MID_KNIT);
      // Worn helmet chinstrap webbing + chin cup (tucked inside skirt to hug jawline flush!)
      for (const sz of [-1, 1]) {
        const x0 = 0.012, y0 = HEAD_C + 0.008, z0 = sz * 0.134;
        const x1 = 0.072, y1 = HEAD_C - 0.126, z1 = sz * 0.022;
        const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
        const len = Math.hypot(dx, dy, dz);
        _a.set(0, 1, 0);
        _b.set(dx, dy, dz).normalize();
        _q.setFromUnitVectors(_a, _b);
        _e.setFromQuaternion(_q);
        mp(B_HEAD, new THREE.BoxGeometry(0.014, len, 0.007), COL.ctVest, 0, MAT_ARMOR, 0.5 * (x0 + x1), 0.5 * (y0 + y1), 0.5 * (z0 + z1), _e.x, _e.y, _e.z, 1, 1, 1, MID_CORDURA);
      }
      mp(B_HEAD, new THREE.BoxGeometry(0.032, 0.012, 0.062), COL.ctVest, 0, MAT_ARMOR, 0.072, HEAD_C - 0.128, 0, 0, 0, 0.18, 1, 1, 1, MID_CORDURA);
    } else if (role === 0) {
      // T Breacher: Battered hammered dark-iron Altyn/Rys-T titanium assault helmet + bolted visor frame w/ armored slit!
      const tProf = [
        [0.194, -0.022], [0.198, 0.014], [0.195, 0.056], [0.184, 0.106],
        [0.160, 0.150], [0.120, 0.182], [0.068, 0.200], [0.0, 0.208],
      ];
      mp(B_HEAD, latheY(tProf, 20), COL.tAltyn, 0, MAT_ALTYN, -0.004, HEAD_C + 0.002, 0, 0, 0, 0, 1.08, 1.0, 1.04, MID_TITANIUM, 0.98);
      mp(B_HEAD, new THREE.TorusGeometry(0.196, 0.014, 6, 18), COL.pad, 0, MAT_RUBBER, -0.004, HEAD_C - 0.018, 0, Math.PI / 2, 0, 0, 1.08, 1.04, 1.0, MID_RUBBER);
      // Dome-matched weathered crimson ID tape arc on rear/sides (+0.005 outward: zero z-fighting!)
      mp(B_HEAD, domeBand(tProf, 0.052, 0.088, 0.005, Math.PI * 0.5 + 0.95, TAU - 1.90, 16), COL.tCrimson, 0, MAT_FATIGUE, -0.004, HEAD_C + 0.002, 0, 0, 0, 0, 1.08, 1.0, 1.04, MID_PATCH);
      // Iconic bolted lowered Altyn armored titanium face-shield frame with crisp slightly higher eye slit!
      mp(B_HEAD, new THREE.CylinderGeometry(0.214, 0.218, 0.044, 16, 1, true, Math.PI * 0.5 - 0.92, 1.84), COL.tAltyn, 0, MAT_ALTYN, 0.006, HEAD_C + 0.078, 0, 0, 0, 0, 1.04, 1.0, 1.02, MID_TITANIUM);
      mp(B_HEAD, new THREE.CylinderGeometry(0.216, 0.212, 0.068, 16, 1, true, Math.PI * 0.5 - 0.92, 1.84), COL.tAltyn, 0, MAT_ALTYN, 0.006, HEAD_C - 0.060, 0, 0, 0, 0, 1.04, 1.0, 1.02, MID_TITANIUM);
      for (const sz of [-1, 1]) {
        mp(B_HEAD, chamferBox(0.068, 0.062, 0.022, 0.005), COL.tAltyn, 0, MAT_ALTYN, 0.130, HEAD_C + 0.012, sz * 0.172, 0, -sz * 0.65, 0, 1, 1, 1, MID_TITANIUM);
        mp(B_HEAD, new THREE.CylinderGeometry(0.026, 0.026, 0.024, 10), COL.steel, 0, MAT_STEEL, 0.036, HEAD_C + 0.064, sz * 0.204, Math.PI / 2, 0, 0, 1, 1, 1, MID_STEEL);
      }
      for (const ang of [-0.52, 0, 0.52]) {
        mp(B_HEAD, new THREE.CylinderGeometry(0.008, 0.008, 0.012, 6), COL.steel, 0, MAT_STEEL, 0.006 + Math.cos(ang) * 0.222, HEAD_C + 0.068, Math.sin(ang) * 0.218, 0, -ang, Math.PI / 2, 1, 1, 1, MID_STEEL);
        mp(B_HEAD, new THREE.CylinderGeometry(0.008, 0.008, 0.012, 6), COL.steel, 0, MAT_STEEL, 0.006 + Math.cos(ang) * 0.220, HEAD_C - 0.052, Math.sin(ang) * 0.216, 0, -ang, Math.PI / 2, 1, 1, 1, MID_STEEL);
      }
      // Low-profile hammered titanium dorsal rib + tiny side steel rivets + narrow muted crimson spine stripe
      mp(B_HEAD, extrudeXY([
        [-0.174, 0.128], [-0.132, 0.200], [0.088, 0.204], [0.154, 0.146], [0.122, 0.118], [-0.140, 0.112],
      ], 0.034, 0.005, 1), COL.tAltyn, 0, MAT_ALTYN, -0.005, HEAD_C + 0.012, 0, 0, 0, 0, 1, 1, 1, MID_TITANIUM);
      for (const rxOff of [-0.085, 0.0, 0.075]) {
        for (const sz of [-1, 1]) {
          mp(B_HEAD, new THREE.CylinderGeometry(0.004, 0.004, 0.008, 6), COL.steel, 0, MAT_STEEL, -0.005 + rxOff, HEAD_C + 0.186, sz * 0.019, Math.PI / 2, 0, 0, 1, 1, 1, MID_STEEL);
        }
      }
      mp(B_HEAD, extrudeXY([
        [-0.120, 0.201], [0.082, 0.205], [0.086, 0.214], [-0.124, 0.210],
      ], 0.014, 0.003, 1), 0x7e1924, 0, MAT_FATIGUE, -0.005, HEAD_C + 0.012, 0, 0, 0, 0, 1, 1, 1, MID_PATCH);
      // Rear ballistic nape curtain + short rubber whip antenna w/ base boot collar seated on dome
      mp(B_HEAD, new THREE.CylinderGeometry(0.194, 0.208, 0.088, 12, 1, true, Math.PI * 0.5 + 1.05, TAU - 2.10), COL.tVest, 0, MAT_ARMOR, -0.010, HEAD_C - 0.028, 0, 0, 0, 0, 1, 1, 1, MID_CANVAS);
      mp(B_HEAD, new THREE.CylinderGeometry(0.013, 0.019, 0.028, 8), COL.gunDark, 0, MAT_RUBBER, -0.061, HEAD_C + 0.118, -0.177, 0.16, 0, 0.12, 1, 1, 1, MID_RUBBER);
      mp(B_HEAD, new THREE.CylinderGeometry(0.005, 0.010, 0.175, 8), COL.pad, 0, MAT_RUBBER, -0.068, HEAD_C + 0.178, -0.168, 0.16, 0, 0.12, 1, 1, 1, MID_RUBBER);
    } else if (role === 1) {
      // T Smoker: weathered Soviet SSh-68 steel pot helmet (flared skirt, contoured dorsal ridge) + GP-5 rubber gas mask goggles
      const sProf = [
        [0.204, -0.018], [0.194, 0.008], [0.190, 0.034], [0.180, 0.084],
        [0.156, 0.136], [0.118, 0.176], [0.066, 0.196], [0.0, 0.204],
      ];
      mp(B_HEAD, latheY(sProf, 20), 0x45493b, 0, MAT_ALTYN, -0.004, HEAD_C + 0.028, 0, 0, 0, 0, 1.06, 1.0, 1.02, MID_TITANIUM, 0.96);
      mp(B_HEAD, domeBand(sProf, 0.046, 0.082, 0.005, Math.PI * 0.5 + 0.95, TAU - 1.90, 16), COL.tCrimson, 0, MAT_FATIGUE, -0.004, HEAD_C + 0.028, 0, 0, 0, 0, 1.06, 1.0, 1.02, MID_PATCH);
      // Dome-conforming riveted steel dorsal ridge comb + worn crimson center paint strip (authentic T silhouette, zero toy fin)
      mp(B_HEAD, extrudeXY([
        [-0.146, 0.148], [-0.114, 0.184], [-0.068, 0.204], [0.0, 0.210],
        [0.068, 0.204], [0.114, 0.184], [0.146, 0.148], [0.112, 0.132], [-0.112, 0.132],
      ], 0.026, 0.004, 1), 0x3b3e33, 0, MAT_ALTYN, -0.004, HEAD_C + 0.028, 0, 0, 0, 0, 1, 1, 1, MID_TITANIUM);
      mp(B_HEAD, extrudeXY([
        [-0.104, 0.192], [-0.064, 0.212], [0.0, 0.218], [0.064, 0.212],
        [0.104, 0.192], [0.064, 0.200], [0.0, 0.204], [-0.064, 0.200],
      ], 0.013, 0.002, 1), COL.tShemagh, 0, MAT_FATIGUE, -0.004, HEAD_C + 0.028, 0, 0, 0, 0, 1, 1, 1, MID_PATCH);
      for (const [rxOff, ryOff] of [[-0.088, 0.190], [-0.030, 0.202], [0.030, 0.202], [0.088, 0.190]]) {
        for (const sz of [-1, 1]) {
          mp(B_HEAD, new THREE.CylinderGeometry(0.004, 0.004, 0.006, 6), COL.steel, 0, MAT_STEEL, -0.004 + rxOff, HEAD_C + 0.028 + ryOff, sz * 0.018, Math.PI / 2, 0, 0, 1, 1, 1, MID_STEEL);
        }
      }
      // Matte aged-olive rubber GP-5 goggle block + thick lens barrels + darkened steel crimping rings + SSh-68 headstrap
      mp(B_HEAD, chamferBox(0.032, 0.074, 0.164, 0.009), 0x252822, 0, MAT_RUBBER, 0.150, HEAD_C + 0.008, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
      mp(B_HEAD, new THREE.CylinderGeometry(0.194, 0.197, 0.020, 20, 1, true, Math.PI * 0.5 + 0.62, TAU - 1.24), 0x252822, 0, MAT_RUBBER, -0.004, HEAD_C + 0.052, 0, 0, 0, 0, 1.06, 1.0, 1.02, MID_RUBBER);
      for (const sz of [-1, 1]) {
        const x0 = 0.146, y0 = HEAD_C + 0.016, z0 = sz * 0.078;
        const x1 = 0.092, y1 = HEAD_C + 0.048, z1 = sz * 0.160;
        const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
        const len = Math.hypot(dx, dy, dz);
        _a.set(0, 1, 0);
        _b.set(dx, dy, dz).normalize();
        _q.setFromUnitVectors(_a, _b);
        _e.setFromQuaternion(_q);
        mp(B_HEAD, new THREE.BoxGeometry(0.012, len, 0.016), 0x252822, 0, MAT_RUBBER, 0.5 * (x0 + x1), 0.5 * (y0 + y1), 0.5 * (z0 + z1), _e.x, _e.y, _e.z, 1, 1, 1, MID_RUBBER);
      }
      for (const sz of [-1, 1]) {
        mp(B_HEAD, new THREE.CylinderGeometry(0.038, 0.041, 0.030, 12), 0x252822, 0, MAT_RUBBER, 0.156, HEAD_C + 0.010, sz * 0.049, 0, -sz * 0.24, Math.PI / 2, 1, 1, 1, MID_RUBBER);
        mp(B_HEAD, new THREE.TorusGeometry(0.036, 0.0065, 5, 12), 0x4d5358, 0, MAT_STEEL, 0.168, HEAD_C + 0.010, sz * 0.050, 0, Math.PI / 2 - sz * 0.24, 0, 1, 1, 1, MID_STEEL);
      }
    } else {
      // T Scout: Low-profile battered olive-charcoal steel ballistic dome wrapped with crimson keffiyeh band + riveted steel spine comb + wrap-around dust goggles!
      // Keeps insurgent/paramilitary look (zero NVGs/ARC rails/ComTacs) while clearly reading as helmeted (matches popped helmet + Red=crest cue).
      const scProf = [
        [0.180, 0.022], [0.178, 0.056], [0.168, 0.104], [0.146, 0.146],
        [0.112, 0.176], [0.064, 0.194], [0.0, 0.200],
      ];
      mp(B_HEAD, latheY(scProf, 16), 0x45483b, 0, MAT_ALTYN, 0.002, HEAD_C + 0.022, 0, 0, 0, 0, 1.04, 1.0, 1.01, MID_TITANIUM, 0.96);
      // Low-profile dome-conforming riveted steel spine comb + muted crimson scrim strip (preserves Red=crest cue, zero brick fin)
      mp(B_HEAD, extrudeXY([
        [-0.132, 0.152], [-0.098, 0.186], [-0.056, 0.204], [0.0, 0.210],
        [0.056, 0.204], [0.098, 0.186], [0.132, 0.152], [0.096, 0.136], [-0.096, 0.136],
      ], 0.024, 0.004, 1), 0x3b3e33, 0, MAT_ALTYN, 0.002, HEAD_C + 0.022, 0, 0, 0, 0, 1, 1, 1, MID_TITANIUM);
      mp(B_HEAD, extrudeXY([
        [-0.092, 0.194], [-0.052, 0.212], [0.0, 0.218], [0.052, 0.212],
        [0.092, 0.194], [0.052, 0.201], [0.0, 0.205], [-0.052, 0.201],
      ], 0.012, 0.002, 1), COL.tShemagh, 0, MAT_FATIGUE, 0.002, HEAD_C + 0.022, 0, 0, 0, 0, 1, 1, 1, MID_PATCH);
      for (const [rxOff, ryOff] of [[-0.070, 0.193], [0.0, 0.202], [0.070, 0.193]]) {
        for (const sz of [-1, 1]) {
          mp(B_HEAD, new THREE.CylinderGeometry(0.004, 0.004, 0.006, 6), COL.steel, 0, MAT_STEEL, 0.002 + rxOff, HEAD_C + 0.022 + ryOff, sz * 0.017, Math.PI / 2, 0, 0, 1, 1, 1, MID_STEEL);
        }
      }
      // Flatter wrapped crimson keffiyeh scrim band & distinct olive cloth tape above it (zero z-fighting!)
      mp(B_HEAD, domeBand(scProf, 0.048, 0.082, 0.006, 0, TAU, 16), COL.tShemagh, 0, MAT_FATIGUE, 0.002, HEAD_C + 0.022, 0, 0, 0, 0, 1.04, 1.0, 1.01, MID_SHEMAGH, 0.94);
      mp(B_HEAD, new THREE.TorusGeometry(0.172, 0.009, 5, 16), 0x3b352c, 0, MAT_FATIGUE, 0.002, HEAD_C + 0.118, 0, Math.PI / 2 + 0.02, 0, 0, 1.04, 1.0, 1.0, MID_KNIT, 0.92);
      // Contoured burlap scrim veil hugging helmet rim (softer MID_RIPSTOP weave kills vertical stripe noise!)
      mp(B_HEAD, latheY([
        [0.162, -0.066], [0.166, -0.036], [0.174, -0.004], [0.178, 0.028], [0.176, 0.042],
      ], 16, Math.PI * 0.5 + 0.66, TAU - 1.32), 0x544b3b, 0, MAT_FATIGUE, -0.006, HEAD_C - 0.002, 0, 0, 0, 0, 1.05, 1.0, 1.02, MID_RIPSTOP, 0.90);
      // Tangent-aligned dark-polymer dust-goggle frame hugging brow/cheeks + slim V-bridge + elastic strap
      mp(B_HEAD, new THREE.TorusGeometry(0.168, 0.0065, 5, 14, 1.40), COL.gunDark, 0, MAT_RUBBER, 0.010, HEAD_C + 0.038, 0, Math.PI / 2, 0, -0.70, 1.02, 1.0, 1.0, MID_RUBBER);
      mp(B_HEAD, new THREE.TorusGeometry(0.168, 0.0065, 5, 14, 1.40), COL.gunDark, 0, MAT_RUBBER, 0.010, HEAD_C - 0.010, 0, Math.PI / 2, 0, -0.70, 1.02, 1.0, 1.0, MID_RUBBER);
      mp(B_HEAD, chamferBox(0.010, 0.022, 0.009, 0.003), COL.gunDark, 0, MAT_RUBBER, 0.010 + 0.168 * 1.02, HEAD_C + 0.002, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
      for (const sz of [-1, 1]) {
        const ga = 0.70;
        mp(B_HEAD, chamferBox(0.012, 0.042, 0.016, 0.004), COL.gunDark, 0, MAT_RUBBER, 0.010 + 0.168 * 1.02 * Math.cos(ga), HEAD_C + 0.014, sz * 0.168 * Math.sin(ga), 0, -sz * ga, 0, 1, 1, 1, MID_RUBBER);
      }
      mp(B_HEAD, new THREE.CylinderGeometry(0.168, 0.168, 0.032, 16, 1, true, Math.PI * 0.5 + 0.70, TAU - 1.40), COL.pad, 0, MAT_RUBBER, 0.008, HEAD_C + 0.014, 0, 0, 0, 0, 1.03, 1.0, 1.01, MID_RUBBER);
    }
    if (!isBlue) {
      // Worn T helmet chinstrap webbing + leather chin cup (tucked inside skirt to hug jawline flush!)
      const csZ = role === 2 ? 0.128 : 0.140;
      for (const sz of [-1, 1]) {
        const x0 = 0.012, y0 = HEAD_C + 0.008, z0 = sz * csZ;
        const x1 = 0.072, y1 = HEAD_C - 0.126, z1 = sz * 0.022;
        const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
        const len = Math.hypot(dx, dy, dz);
        _a.set(0, 1, 0);
        _b.set(dx, dy, dz).normalize();
        _q.setFromUnitVectors(_a, _b);
        _e.setFromQuaternion(_q);
        mp(B_HEAD, new THREE.BoxGeometry(0.014, len, 0.007), COL.tBoot, 0, MAT_LEATHER, 0.5 * (x0 + x1), 0.5 * (y0 + y1), 0.5 * (z0 + z1), _e.x, _e.y, _e.z, 1, 1, 1, MID_LEATHER);
      }
      mp(B_HEAD, new THREE.BoxGeometry(0.032, 0.012, 0.062), COL.tBoot, 0, MAT_LEATHER, 0.072, HEAD_C - 0.128, 0, 0, 0, 0.18, 1, 1, 1, MID_LEATHER);
    }
  } else {
    // Minimal matte-polymer shooting-glass brow frame + slim bridge + side temples on bare-head CT (clears eyes cleanly!)
    if (isBlue) {
      mp(B_HEAD, new THREE.TorusGeometry(0.162, 0.0034, 5, 14, 1.38), COL.gunDark, 0, MAT_RUBBER, 0.014, HEAD_C + 0.036, 0, Math.PI / 2, 0, -0.69, 1, 1, 1, MID_RUBBER);
      mp(B_HEAD, new THREE.BoxGeometry(0.008, 0.014, 0.009), COL.gunDark, 0, MAT_RUBBER, 0.174, HEAD_C + 0.030, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
      for (const sz of [-1, 1]) {
        // Connect brow-frame outer corner flush back to temple/earcup (zero backward rotation gap!)
        const gx0 = 0.014 + 0.162 * Math.cos(0.69);
        const gz0 = sz * 0.162 * Math.sin(0.69);
        limb(L, B_HEAD, gx0, HEAD_C + 0.035, gz0, 0.004, HEAD_C + 0.029, sz * 0.150, 0.0032, 0.0032, COL.gunDark, 6, MAT_RUBBER[0], MAT_RUBBER[1], true, MID_RUBBER);
      }
    }
    // UNHELMETED BARE HEAD — unmistakable knit balaclava / bare hair + stern exposed eyes + headset (ZERO blindfold, ZERO helmet dup!)
    for (const sz of [-1, 1]) {
      mp(B_HEAD, new THREE.CylinderGeometry(0.044, 0.046, 0.038, 12), isBlue ? COL.ctHeadsetOd : COL.pad, 0, isBlue ? MAT_FDE : MAT_RUBBER, -0.006, HEAD_C - 0.008, sz * 0.148, Math.PI / 2, 0, 0, 1, 1, 1, isBlue ? MID_POLYMER : MID_RUBBER);
      mp(B_HEAD, new THREE.CylinderGeometry(0.028, 0.028, 0.010, 10), COL.gunDark, 0, MAT_STEEL, -0.006, HEAD_C - 0.008, sz * 0.167, Math.PI / 2, 0, 0, 1, 1, 1, MID_STEEL);
    }
    mp(B_HEAD, new THREE.TorusGeometry(0.158, 0.011, 5, 16, Math.PI), COL.pad, 0, MAT_RUBBER, -0.006, HEAD_C + 0.014, 0, 0, Math.PI / 2, 0, 1, 1, 1, MID_RUBBER);
    mp(B_HEAD, tubeArc([
      [-0.002, HEAD_C - 0.020, -0.168], [0.092, HEAD_C - 0.070, -0.164], [0.174, HEAD_C - 0.080, -0.064],
    ], 0.006, 8, 5), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
    mp(B_HEAD, new THREE.CapsuleGeometry(0.009, 0.012, 3, 6), 0x101216, 0, MAT_FATIGUE, 0.178, HEAD_C - 0.080, -0.060, Math.PI / 2, 0, 0.35, 1, 1, 1, MID_KNIT);
  }

  // ---- legs (muscular limbLathe thighs/calves, natural knee joint, laced combat boots!)
  for (const side of [0, 1]) {
    const th = side ? B_THIGH_R : B_THIGH_L;
    const sh = side ? B_SHIN_R : B_SHIN_L;
    const ft = side ? B_FOOT_R : B_FOOT_L;
    const sgn = side ? 1 : -1;
    // Muscular quad/hamstring thigh overlapping knee joint cleanly (zero V-kink gap)
    limbLathe(L, th, 0, 0.028, 0, 0, -THIGH - 0.024, 0, [
      [0.0, 0.112, 0.110], [0.22, 0.118, 0.114], [0.52, 0.108, 0.104],
      [0.80, 0.092, 0.088], [1.0, 0.074, 0.072],
    ], 16, colTrousers, MAT_FATIGUE, MID_RIPSTOP, 0.90);
    // Cargo pocket on outer thigh (both sides) + drop-leg rig strap (right thigh)
    mp(th, chamferBox(0.090, 0.142, 0.048, 0.012, 1), colTrousers, 0, MAT_FATIGUE, 0.014, -0.18, sgn * 0.096, 0, 0, 0, 1, 1, 1, MID_RIPSTOP, 0.88);
    if (side === 1) {
      mp(th, new THREE.CylinderGeometry(0.114, 0.106, 0.032, 14, 1, true), isBlue ? COL.pad : COL.tBoot, 0, isBlue ? MAT_RUBBER : MAT_LEATHER, 0.002, -0.17, 0.0, 0, 0, 0, 1.02, 1.0, 1.08, isBlue ? MID_CORDURA : MID_LEATHER);
      // Drop-leg Safariland/Kydex (CT) or leather (T) hanger strap bridging belt loop -> shroud flush across all role bulks
      const zStrapTop = 0.194 * bulk - HIP_W;
      const zStrapBot = 0.102;
      const dyS = 0.200;
      const dzS = zStrapTop - zStrapBot;
      const strapLen = Math.hypot(dyS, dzS);
      const strapRx = Math.atan2(dzS, dyS);
      mp(th, new THREE.BoxGeometry(0.048, strapLen, 0.012), isBlue ? COL.pad : COL.tBoot, 0, isBlue ? MAT_RUBBER : MAT_LEATHER, 0.022, -0.052, 0.5 * (zStrapTop + zStrapBot), strapRx, 0, 0, 1, 1, 1, isBlue ? MID_CORDURA : MID_LEATHER, 0.88);
      mp(th, chamferBox(0.084, 0.092, 0.014, 0.003), isBlue ? COL.gunDark : COL.tBoot, 0, isBlue ? MAT_RUBBER : MAT_LEATHER, 0.020, -0.156, 0.102, 0, 0, 0, 1, 1, 1, isBlue ? MID_POLYMER : MID_LEATHER, 0.88);
      mp(th, chamferBox(0.072, 0.142, 0.044, 0.011, 1), isBlue ? COL.gunDark : COL.tBoot, 0, isBlue ? MAT_RUBBER : MAT_LEATHER, 0.022, -0.142, 0.112, 0, 0, 0, 1, 1, 1, isBlue ? MID_POLYMER : MID_LEATHER, 0.90);
    }
    // Knee sphere + hard-shell Crye/tactical knee pad (CT both knees; T asymmetric single strapped pad!)
    mp(sh, new THREE.SphereGeometry(0.083, 12, 8), colTrousers, 0, MAT_FATIGUE, 0, 0, 0, 0, 0, 0, 1.06, 1.08, 1.0, MID_RIPSTOP, 0.88);
    if (isBlue || side === 1) {
      mp(sh, new THREE.CylinderGeometry(0.082, 0.078, 0.112, 14, 1, true, Math.PI * 0.5 - 0.80, 1.60), COL.pad, 0, MAT_RUBBER, 0.008, -0.016, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
      mp(sh, chamferBox(0.032, 0.082, 0.086, 0.012, 1), isBlue ? COL.boots : COL.tBoot, 0, MAT_RUBBER, 0.076, -0.016, 0, 0, 0, 0, 1, 1, 1, MID_POLYMER);
    }
    // Gastrocnemius calf muscle tapering cleanly to ankle cuff
    limbLathe(L, sh, 0, 0.008, 0, 0, -SHIN + 0.09, 0, [
      [0.0, 0.078, 0.076], [0.30, 0.086, 0.080], [0.65, 0.076, 0.072], [1.0, 0.064, 0.062],
    ], 12, colTrousers, MAT_FATIGUE, MID_RIPSTOP, 0.90);
    // Bloused ankle cuff + boot shaft with leather sheen
    limbLathe(L, sh, 0, -SHIN + 0.125, 0, 0, -SHIN, 0, [
      [0.0, 0.074, 0.074], [0.35, 0.068, 0.068], [1.0, 0.066, 0.066],
    ], 12, colBoot, MAT_LEATHER, MID_LEATHER, 0.86);
    // Contoured tactical Salomon/Lowa combat boot (CT black / T weathered brown suede) with sculpted XZ sole, arch shank & toe rocker
    mp(ft, new THREE.SphereGeometry(0.066, 10, 6), colBoot, 0, MAT_LEATHER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_LEATHER, 0.86);
    mp(ft, chamferBox(0.194, 0.074, 0.104, 0.018, 1), colBoot, 0, MAT_LEATHER, 0.062, -ANKLE_H + 0.044, 0, 0, 0, 0, 1, 1, 1, MID_LEATHER);
    {
      const soleG = extrudeXY([
        [-0.044, -0.028], [-0.020, -0.046], [0.024, -0.042],
        [0.095, -0.050], [0.166, -0.045], [0.198, -0.020],
        [0.198,  0.020], [0.166,  0.045], [0.095,  0.050],
        [0.024,  0.042], [-0.020,  0.046], [-0.044,  0.028],
      ], 0.024, 0.003, 1);
      soleG.rotateX(Math.PI / 2);
      soleG.translate(0, -0.060, 0);
      const spAttr = soleG.attributes.position;
      for (let vi = 0; vi < spAttr.count; vi++) {
        const vx = spAttr.getX(vi);
        let vy = spAttr.getY(vi);
        if (vx > 0.012 && vx < 0.070 && vy < -0.064) {
          vy += 0.009 * Math.sin(((vx - 0.012) / 0.058) * Math.PI);
        }
        if (vx > 0.145) {
          const rt = (vx - 0.145) / 0.058;
          vy += 0.011 * rt * rt;
        }
        spAttr.setY(vi, vy);
      }
      soleG.computeVertexNormals();
      mp(ft, soleG, isBlue ? COL.pad : 0x241d18, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER, 0.74);
    }
    mp(ft, new THREE.SphereGeometry(0.058, 10, 6), colBoot, 0, MAT_LEATHER, 0.160, -ANKLE_H + 0.044, 0, 0, 0, 0, 1.16, 0.72, 0.95, MID_LEATHER);
    // Raised instep lacing tongue ridge
    mp(ft, chamferBox(0.112, 0.024, 0.046, 0.006), isBlue ? COL.pad : COL.tVest, 0, MAT_RUBBER, 0.088, -ANKLE_H + 0.078, 0, 0, 0, -0.34, 1, 1, 1, MID_CORDURA);
  }

  // ---- arms (muscular limbLathe upper/forearm, Velcro MOLLE sleeve panel / crimson armband, elastic cuff, sculpted glove + thumb!)
  for (const side of [0, 1]) {
    const ua = side ? B_UARM_R : B_UARM_L;
    const fa = side ? B_FARM_R : B_FARM_L;
    const sgn = side ? 1 : -1;
    // Deltoid shoulder cap blending into torso
    mp(ua, new THREE.SphereGeometry(0.084 * bulk, 12, 10), colFatigue, 0, MAT_FATIGUE, 0, 0, 0, 0, 0, 0, 1.0, 1.06, 0.96, MID_RIPSTOP, 0.92);
    limbLathe(L, ua, 0, -0.01, 0, 0, -UARM - 0.022, 0, [
      [0.0, 0.082 * bulk, 0.080 * bulk], [0.28, 0.078 * bulk, 0.076 * bulk],
      [0.58, 0.074 * bulk, 0.072 * bulk], [1.0, 0.060, 0.058],
    ], 16, colFatigue, MAT_FATIGUE, MID_RIPSTOP, 0.92);
    // CT: woven black MOLLE/Velcro upper-arm pocket + crisp azure IFF patch (straight from reference photo!)
    // T: wrapped crimson insurgent ID armband cloth tape!
    if (isBlue) {
      mp(ua, new THREE.CylinderGeometry(0.080 * bulk, 0.077 * bulk, 0.088, 16, 1, true), COL.ctVest, 0, MAT_ARMOR, 0, -0.125, 0, 0, 0, 0, 1, 1, 1, MID_CORDURA);
      mp(ua, chamferBox(0.068, 0.048, 0.016, 0.004), COL.ctAzure, 0, MAT_FATIGUE, 0.0, -0.122, sgn * 0.080 * bulk, 0, 0, 0, 1, 1, 1, MID_PATCH);
    } else {
      mp(ua, new THREE.CylinderGeometry(0.083 * bulk, 0.080 * bulk, 0.068, 16, 1, true), COL.tCrimsonBright, 0, MAT_FATIGUE, 0, -0.126, 0, 0, 0, 0, 1, 1, 1, MID_PATCH);
      mp(ua, new THREE.TorusGeometry(0.082 * bulk, 0.005, 5, 16), COL.tCrimson, 0, MAT_FATIGUE, 0, -0.158, 0, Math.PI / 2, 0, 0, 1, 1, 1, MID_PATCH);
    }
    // Elbow crease & armored pad (CT both, T subtle cloth fold)
    mp(fa, new THREE.SphereGeometry(0.068, 12, 8), colFatigue, 0, MAT_FATIGUE, 0, 0, 0, 0, 0, 0, 1.06, 1.10, 1.0, MID_RIPSTOP, 0.86);
    if (isBlue) {
      mp(fa, chamferBox(0.040, 0.076, 0.080, 0.014, 1), COL.pad, 0, MAT_RUBBER, -0.028, -0.010, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
    }
    // Muscular forearm tapering to gathered elastic wrist cuff!
    limbLathe(L, fa, 0, 0.008, 0, 0, -FARM + 0.07, 0, [
      [0.0, 0.063, 0.060], [0.28, 0.065, 0.061], [0.72, 0.056, 0.054], [0.92, 0.058, 0.056], [1.0, 0.048, 0.046],
    ], 16, colFatigue, MAT_FATIGUE, MID_RIPSTOP, 0.90);
    // Elastic gathered wrist cuff ring + leather/Nomex glove gauntlet
    mp(fa, new THREE.TorusGeometry(0.051, 0.009, 6, 14), colFatigue, 0, MAT_FATIGUE, 0, -FARM + 0.082, 0, Math.PI / 2, 0, 0, 1, 1, 1, MID_RIPSTOP, 0.78);
    limb(L, fa, 0, -FARM + 0.082, 0, 0, -FARM + 0.024, 0, 0.050, 0.050, colGlove, 14, MAT_LEATHER[0], MAT_LEATHER[1], true, MID_LEATHER, 0.88);
    if (side === 0 && isBlue) {
      // CT left-forearm Garmin Foretrex wrist GPS unit
      mp(fa, chamferBox(0.042, 0.054, 0.036, 0.007), COL.gunDark, 0, MAT_GUN, 0.018, -FARM + 0.095, -0.040, 0, 0, 0, 1, 1, 1, MID_POLYMER);
      mp(fa, chamferBox(0.026, 0.034, 0.008, 0.002), COL.opticTint, 0.25, MAT_OPTIC, 0.020, -FARM + 0.095, -0.057, 0, 0, 0, 1, 1, 1, MID_OPTIC);
    }
    // Sculpted hard-knuckle tactical glove (palm + knuckle ridge + curled finger mass + articulated thumb!)
    mp(fa, chamferBox(0.072, 0.082, 0.052, 0.016, 1), colGlove, 0, MAT_LEATHER, 0.004, -FARM - 0.006, 0, 0, 0, 0, 1, 1, 1, MID_LEATHER);
    mp(fa, chamferBox(0.038, 0.026, 0.056, 0.008, 1), COL.pad, 0, MAT_RUBBER, 0.024, -FARM + 0.014, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
    mp(fa, chamferBox(0.044, 0.048, 0.028, 0.009, 1), colGlove, 0, MAT_LEATHER, 0.020, -FARM - 0.012, sgn * 0.034, 0, 0, -0.25, 1, 1, 1, MID_LEATHER);
  }

  // ---- role kit (carried by chest / upper arms / head — ZERO floating wing pauldrons! Clear in all stances!)
  if (role === 0) {
    // Breacher: low-profile curved ballistic neck collar (clears posed helmet in plant_ar_stand!), flush shoulder armor caps
    mp(B_CHEST, new THREE.CylinderGeometry(0.098, 0.116, 0.056, 18, 1, true), colRig, 0, MAT_ARMOR, 0.006, NECK_Y - 0.070, 0, 0, 0, 0, 1, 1, 1, rigMid, 0.90);
    mp(B_CHEST, new THREE.TorusGeometry(0.098, 0.006, 6, 18), COL.pad, 0, MAT_RUBBER, 0.006, NECK_Y - 0.043, 0, Math.PI / 2, 0, 0, 1, 1, 1, MID_RUBBER);
    if (backShield) {
      const rz = 0.24;
      const sx = -Math.sin(rz);
      const cy = Math.cos(rz);
      const bx = -0.242;
      const by = 0.176;
      // Place local shield-frame part (lx, ly, lz) rotated by rz around (bx, by, 0).
      // Apply local rx/ry/dr BEFORE the shield Z tilt so angled wings hinge in the shield plane!
      const bp = (geom, hex, mat, lx, ly, lz, rx = 0, ry = 0, dr = 0, mid = -1) => {
        if (rx !== 0) geom.rotateX(rx);
        if (ry !== 0) geom.rotateY(ry);
        if (dr !== 0) geom.rotateZ(dr);
        mp(B_CHEST, geom, hex, 0, mat, bx + cy * lx + sx * ly, by - sx * lx + cy * ly, lz, 0, 0, rz, 1, 1, 1, mid);
      };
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
      if (isBlue) {
        // CT curved stowed composite VANT/GIGN plate (watertight low-seg solidArc shells, recessed rear glazing)
        const rIn = 0.778, rOut = 0.810, aH = 0.28, aV = 0.135;
        const offX = -0.794; // shifts arc front face to lx ~ 0
        bp(solidArc(rIn, rOut, -0.24, 0.04, -aH, aH, 4).translate(offX, 0, 0), COL.shieldSteel, MAT_STEEL, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
        bp(solidArc(rIn, rOut, 0.15, 0.24, -aH, aH, 4).translate(offX, 0, 0), COL.shieldSteel, MAT_STEEL, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
        bp(solidArc(rIn, rOut, 0.04, 0.15, -aH, -aV, 1).translate(offX, 0, 0), COL.shieldSteel, MAT_STEEL, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
        bp(solidArc(rIn, rOut, 0.04, 0.15, aV, aH, 1).translate(offX, 0, 0), COL.shieldSteel, MAT_STEEL, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
        bp(new THREE.BoxGeometry(0.014, 0.114, 0.22), 0x2d3b46, MAT_OPTIC, -0.008, 0.095, 0, 0, 0, 0, MID_OPTIC);
        // Bright steel top lip (y >= 0.40, span_z >= 0.44 for top-down silhouette contract)
        bp(solidArc(rIn - 0.006, rOut + 0.008, 0.238, 0.268, -aH, aH, 4).translate(offX, 0, 0), COL.brightSteel, MAT_STEEL, 0, 0, 0, 0, 0, 0, MID_STEEL);
        bp(solidArc(rIn - 0.004, rOut + 0.004, -0.260, -0.238, -aH, aH, 3).translate(offX, 0, 0), COL.pad, MAT_RUBBER, 0, 0, 0, 0, 0, 0, MID_RUBBER);
        bp(new THREE.BoxGeometry(0.012, 0.040, 0.30), 0x1f6aa0, MAT_FATIGUE, -0.022, 0.195, 0, 0, 0, 0, MID_PATCH);
      } else {
        // T stowed 3-panel welded steel plate (flat center + +/-22 deg wings swept toward -lx handle side, matching deployed T & stowed CT)
        const wingAng = 22 * Math.PI / 180;
        const wingLen = 0.106;
        const wLx = -(wingLen * 0.5) * Math.sin(wingAng) + 0.002;
        const wLz = 0.130 + (wingLen * 0.5) * Math.cos(wingAng);
        bp(new THREE.BoxGeometry(0.028, 0.28, 0.27), COL.tAltyn, MAT_ALTYN, 0, -0.10, 0, 0, 0, 0, MID_TITANIUM);
        bp(new THREE.BoxGeometry(0.028, 0.09, 0.27), COL.tAltyn, MAT_ALTYN, 0, 0.195, 0, 0, 0, 0, MID_TITANIUM);
        for (const sz of [-1, 1]) {
          bp(new THREE.BoxGeometry(0.028, 0.11, 0.042), COL.tAltyn, MAT_ALTYN, 0, 0.095, sz * 0.114, 0, 0, 0, MID_TITANIUM);
          bp(new THREE.BoxGeometry(0.026, 0.48, wingLen), COL.tAltyn, MAT_ALTYN, wLx, 0.0, sz * wLz, 0, -sz * wingAng, 0, MID_TITANIUM);
          bp(new THREE.BoxGeometry(0.038, 0.032, wingLen + 0.010), COL.brightSteel, MAT_STEEL, wLx, 0.252, sz * wLz, 0, -sz * wingAng, 0, MID_STEEL);
        }
        bp(new THREE.BoxGeometry(0.012, 0.112, 0.196), 0x2a333b, MAT_OPTIC, -0.004, 0.095, 0, 0, 0, 0, MID_OPTIC);
        bp(new THREE.CylinderGeometry(0.007, 0.007, 0.116, 6), COL.steel, MAT_STEEL, -0.016, 0.095, 0, 0, 0, 0, MID_STEEL);
        bp(new THREE.BoxGeometry(0.040, 0.032, 0.274), COL.brightSteel, MAT_STEEL, 0, 0.252, 0, 0, 0, 0, MID_STEEL);
        bp(new THREE.BoxGeometry(0.008, 0.036, 0.19), 0x7b2029, MAT_FATIGUE, -0.017, 0.195, -0.02, 0, 0, 0, MID_CANVAS);
      }
      // Shared rear carry handle + mounting brackets + foam pad (outward-facing -lx so readable behind back)
      bp(new THREE.CylinderGeometry(0.010, 0.010, 0.14, 6), COL.gloves, MAT_RUBBER, -0.056, 0.01, 0, Math.PI / 2, 0, 0, MID_RUBBER);
      for (const sz of [-1, 1]) {
        bp(new THREE.BoxGeometry(0.042, 0.018, 0.018), COL.gunDark, MAT_GUN, -0.036, 0.01, sz * 0.06, 0, 0, 0, MID_GUNMETAL);
      }
      bp(new THREE.BoxGeometry(0.024, 0.13, 0.11), COL.pad, MAT_RUBBER, -0.032, -0.14, 0, 0, 0, 0, MID_RUBBER);
      // Retention harness: twin over-shoulder straps (strictly below y=0.355 for head clearance), waist straps & steel buckles
      const sCol = isBlue ? COL.pad : COL.tBoot;
      const sMat = isBlue ? MAT_ARMOR : MAT_LEATHER;
      const sMid = isBlue ? MID_CORDURA : MID_CANVAS;
      // Molded padded carrier cradle locking stowed shield flush against rear SAPI plate
      mp(B_CHEST, chamferBox(0.056, 0.20, 0.20, 0.010), sCol, 0, sMat, -0.200, 0.170, 0, 0, 0, 0, 1, 1, 1, sMid, 0.86);
      for (const sz of [-1, 1]) {
        strap(-0.070, 0.308, sz * 0.108, bx + cy * 0.01 + sx * 0.15, by - sx * 0.01 + cy * 0.15, sz * 0.145, 0.014, 0.036, sCol, sMat, sMid);
        mp(B_CHEST, new THREE.BoxGeometry(0.022, 0.032, 0.042), COL.steel, 0, MAT_STEEL, -0.252, 0.312, sz * 0.145, 0, 0, 0.18, 1, 1, 1, MID_STEEL);
        strap(-0.055, 0.068, sz * 0.180 * bulk, bx + cy * 0.01 + sx * -0.10, by - sx * 0.01 + cy * -0.10, sz * 0.152, 0.014, 0.032, sCol, sMat, sMid);
        mp(B_CHEST, new THREE.BoxGeometry(0.024, 0.026, 0.038), COL.steel, 0, MAT_STEEL, -0.186, 0.058, sz * 0.164, 0, 0, 0, 1, 1, 1, MID_STEEL);
      }
      // Center chest tie-down webbing inside shield gap
      bp(new THREE.BoxGeometry(0.016, 0.028, 0.295), sCol, sMat, 0.024, 0.14, 0, 0, 0, 0, sMid);
    } else {
      // Compact stowed Halligan tucked behind rear plate (no T-bar spike above right shoulder when shield is drawn!)
      limb(L, B_CHEST, -0.186, 0.02, -0.105, -0.214, 0.24, 0.125, 0.013, 0.013, COL.steel, 10, MAT_STEEL[0], MAT_STEEL[1], true, MID_STEEL);
      limb(L, B_CHEST, -0.194, 0.09, -0.03, -0.208, 0.19, 0.06, 0.019, 0.019, COL.gunDark, 10, MAT_STEEL[0], MAT_STEEL[1], true, MID_GUNMETAL);
      mp(B_CHEST, chamferBox(0.038, 0.038, 0.096, 0.007), COL.steel, 0, MAT_STEEL, -0.216, 0.236, 0.125, 0.55, 0, 0, 1, 1, 1, MID_STEEL);
      mp(B_CHEST, chamferBox(0.034, 0.064, 0.044, 0.006), COL.steel, 0, MAT_STEEL, -0.190, 0.02, -0.105, 0.55, 0, 0, 1, 1, 1, MID_STEEL);
      mp(B_CHEST, chamferBox(0.074, 0.112, 0.152, 0.012), colPouch, 0, MAT_ARMOR, -0.198, 0.06, 0.075, 0, 0, 0, 1, 1, 1, rigMid);
      mp(B_CHEST, chamferBox(0.018, 0.034, 0.044, 0.004), COL.steel, 0, MAT_STEEL, -0.236, 0.075, 0.075, 0, 0, 0, 1, 1, 1, MID_STEEL);
    }
    // Chest 12ga shell placard (red shells + brass bases!) lowered cleanly below team IFF patch
    for (let k = -2; k <= 2; k++) {
      const z = k * 0.044;
      mp(B_CHEST, new THREE.CylinderGeometry(0.017, 0.017, 0.048, 12, 1, false), COL.shellRed, 0, MAT_FDE, 0.214, 0.158, z, 0, 0, 0, 1, 1, 1, MID_POLYMER);
      mp(B_CHEST, new THREE.CylinderGeometry(0.0185, 0.0185, 0.018, 12, 1, false), COL.brass, 0, MAT_STEEL, 0.214, 0.189, z, 0, 0, 0, 1, 1, 1, MID_STEEL);
    }
    // Curved ballistic shin greaves
    for (const side of [0, 1]) {
      const sh = side ? B_SHIN_R : B_SHIN_L;
      mp(sh, new THREE.CylinderGeometry(0.088, 0.076, 0.21, 14, 1, true, Math.PI * 0.5 - 0.95, 1.9), colRig, 0, MAT_ARMOR, 0.008, -0.195, 0, 0, 0, 0, 1, 1, 1, rigMid);
      mp(sh, chamferBox(0.022, 0.19, 0.024, 0.005), COL.gunDark, 0, MAT_GUN, 0.088, -0.195, 0, 0, 0, 0.04, 1, 1, 1, MID_GUNMETAL);
      mp(sh, new THREE.CylinderGeometry(0.078, 0.078, 0.024, 14, 1, true), COL.pad, 0, MAT_RUBBER, 0, -0.205, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
    }
    // Snug trapezius yoke on B_CHEST (preserves br > sm + 0.10 span) + arm-parented outer deltoid cap (zero shelf gap when aiming!)
    for (const sz of [-1, 1]) {
      mp(B_CHEST, new THREE.SphereGeometry(0.102, 12, 7, 0, TAU, 0, Math.PI * 0.54), colRig, 0, MAT_ARMOR, -0.006, SHOULDER_Y + 0.010, sz * 0.214, sz * 0.30, 0, 0, 1.12, 0.64, 1.08, rigMid, 0.96);
      mp(B_CHEST, chamferBox(0.086, 0.008, 0.068, 0.003), teamAccent, 0, MAT_FATIGUE, -0.006, SHOULDER_Y + 0.066, sz * 0.222, sz * 0.30, 0, 0, 1, 1, 1, MID_PATCH);
      // Arm-borne deltoid cap + lower curved brassard hugging sleeve flush across arm swings
      const ua = sz > 0 ? B_UARM_R : B_UARM_L;
      const startAng = sz > 0 ? -0.92 : Math.PI - 0.92;
      mp(ua, new THREE.SphereGeometry(0.094 * bulk, 12, 6, 0, TAU, 0, Math.PI * 0.55), colRig, 0, MAT_ARMOR, 0, 0.014, sz * 0.012, sz * 0.34, 0, 0, 1.08, 0.68, 1.05, rigMid, 0.95);
      mp(ua, new THREE.CylinderGeometry(0.093 * bulk, 0.088 * bulk, 0.130, 14, 1, true, startAng, 1.84), colRig, 0, MAT_ARMOR, 0, -0.056, 0, 0, 0, 0, 1, 1, 1, rigMid, 0.96);
      mp(ua, new THREE.TorusGeometry(0.086 * bulk, 0.007, 6, 14), COL.pad, 0, MAT_RUBBER, 0, -0.118, 0, Math.PI / 2, 0, 0, 1, 1, 1, MID_RUBBER);
    }
    // Lower-right breaching C4 charge + retention strap/buckle + amber det-cap
    mp(B_CHEST, chamferBox(0.070, 0.074, 0.096, 0.012), COL.fde, 0, MAT_FDE, 0.125, 0.065, 0.175 * bulk, 0, -0.35, 0, 1, 1, 1, MID_POLYMER);
    mp(B_CHEST, new THREE.BoxGeometry(0.074, 0.016, 0.106), isBlue ? COL.pad : COL.tBoot, 0, isBlue ? MAT_RUBBER : MAT_LEATHER, 0.122, 0.065, 0.172 * bulk, 0, -0.35, 0, 1, 1, 1, isBlue ? MID_CORDURA : MID_CANVAS, 0.84);
    mp(B_CHEST, new THREE.BoxGeometry(0.016, 0.024, 0.020), COL.steel, 0, MAT_STEEL, 0.156, 0.065, 0.186 * bulk, 0, -0.35, 0, 1, 1, 1, MID_STEEL);
    mp(B_CHEST, chamferBox(0.022, 0.022, 0.030, 0.005), PALETTE.objective, 0.25, MAT_OPTIC, 0.152, 0.095, 0.195 * bulk, 0, -0.35, 0, 1, 1, 1, MID_OPTIC);
    if (helmet) {
      const bz = isBlue ? 0.168 : 0.172;
      const by = HEAD_C + 0.124;
      const bRx = -0.48; // flush to dome slope (zero gap above ARC rail!)
      mp(B_HEAD, chamferBox(0.036, 0.024, 0.032, 0.005), COL.gunDark, 0, MAT_GUN, 0.045, by, bz, bRx, 0, 0, 1, 1, 1, MID_GUNMETAL);
      mp(B_HEAD, chamferBox(0.024, 0.018, 0.020, 0.004), PALETTE.objective, 0.35, MAT_OPTIC, 0.045, by + 0.007, bz + 0.014, bRx, 0, 0, 1, 1, 1, MID_OPTIC);
    }
  } else if (role === 1) {
    // Smoker: 3 chest M18 canisters seated below admin pouch / IFF patch w/ elastic loops, striker spoons & safety pull rings
    const m18Zs = [-0.066, 0.0, 0.066];
    const m18X = 0.228;
    const m18Y = 0.156;
    for (let k = 0; k < 3; k++) {
      const z = m18Zs[k];
      mp(B_CHEST, new THREE.CylinderGeometry(0.028, 0.028, 0.098, 12), isBlue ? COL.canister : 0x464a3e, 0, MAT_GUN, m18X, m18Y, z, 0, 0, 0, 1, 1, 1, MID_GUNMETAL);
      mp(B_CHEST, new THREE.CylinderGeometry(0.0305, 0.0305, 0.020, 12, 1, true), teamAccent, 0, MAT_FATIGUE, m18X, m18Y - 0.007, z, 0, 0, 0, 1, 1, 1, MID_PATCH);
      mp(B_CHEST, new THREE.CylinderGeometry(0.0315, 0.0315, 0.016, 12, 1, true), COL.gunDark, 0, MAT_GUN, m18X, m18Y + 0.039, z, 0, 0, 0, 1, 1, 1, MID_GUNMETAL);
      mp(B_CHEST, new THREE.BoxGeometry(0.056, 0.024, 0.064), isBlue ? COL.pad : COL.tBoot, 0, isBlue ? MAT_RUBBER : MAT_LEATHER, m18X - 0.022, m18Y - 0.009, z, 0, 0, 0, 1, 1, 1, isBlue ? MID_CORDURA : MID_CANVAS, 0.85);
      mp(B_CHEST, new THREE.BoxGeometry(0.008, 0.066, 0.014), COL.steel, 0, MAT_STEEL, m18X + 0.029, m18Y + 0.015, z + 0.010, 0, 0, 0.08, 1, 1, 1, MID_STEEL);
      mp(B_CHEST, new THREE.TorusGeometry(0.010, 0.0022, 4, 8), COL.brass, 0, MAT_STEEL, m18X + 0.006, m18Y + 0.053, z - 0.022, 0, Math.PI / 2, 0, 1, 1, 1, MID_STEEL);
    }
    const tankRz = 0.28;
    const tSx = -Math.sin(tankRz);
    const tCy = Math.cos(tankRz);
    const tx = -0.228;
    const ty = 0.242;
    const tz = 0.148;
    for (const sz of [-1, 1]) {
      mp(B_CHEST, new THREE.CapsuleGeometry(0.068, 0.22, 4, 12), isBlue ? 0x3c434d : 0x3e4437, 0, MAT_GUN, tx, ty, sz * tz, 0, 0, tankRz, 1, 1, 1, MID_GUNMETAL);
      // Protective rubber neck skirt seated flush on tank dome shoulder + machined pewter valve collar embedded into dome apex
      mp(B_CHEST, new THREE.CylinderGeometry(0.056, 0.065, 0.022, 12, 1, true), COL.gunDark, 0, MAT_RUBBER, tx + tSx * 0.146, ty + tCy * 0.146, sz * tz, 0, 0, tankRz, 1, 1, 1, MID_RUBBER);
      mp(B_CHEST, new THREE.CylinderGeometry(0.026, 0.036, 0.030, 12), 0x7c848c, 0, MAT_STEEL, tx + tSx * 0.180, ty + tCy * 0.180, sz * tz, 0, 0, tankRz, 1, 1, 1, MID_STEEL);
      mp(B_CHEST, new THREE.CylinderGeometry(0.073, 0.073, 0.056, 12, 1, true), teamAccent, 0, MAT_FATIGUE, tx + tSx * 0.06, ty + tCy * 0.06, sz * tz, 0, 0, tankRz, 1, 1, 1, MID_PATCH);
      mp(B_CHEST, new THREE.CylinderGeometry(0.074, 0.074, 0.024, 12, 1, true), COL.gunDark, 0, MAT_RUBBER, tx - tSx * 0.08, ty - tCy * 0.08, sz * tz, 0, 0, tankRz, 1, 1, 1, MID_RUBBER);
      mp(B_CHEST, new THREE.CylinderGeometry(0.018, 0.022, 0.026, 10), COL.brass, 0, MAT_STEEL, tx + tSx * 0.204, ty + tCy * 0.204, sz * tz, 0, 0, tankRz, 1, 1, 1, MID_STEEL);
      // Curved feed hose looped tightly over outer shoulder ridge into chest plate / M18 rig manifold (preserves sm >= sc + 0.05 span!)
      mp(B_CHEST, tubeArc([
        [tx + tSx * 0.206, ty + tCy * 0.206, sz * tz],
        [-0.145, 0.348, sz * 0.236],
        [0.025, 0.308, sz * 0.230],
        [0.148, 0.252, sz * 0.128],
        [0.168, 0.212, sz * 0.068],
      ], 0.012, 12, 5), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
    }
    mp(B_CHEST, chamferBox(0.048, 0.038, 0.296, 0.008), COL.gunDark, 0, MAT_GUN, -0.224, 0.235, 0, 0, 0, 0, 1, 1, 1, MID_GUNMETAL);
    mp(B_CHEST, new THREE.CylinderGeometry(0.026, 0.026, 0.024, 10), COL.brass, 0, MAT_STEEL, -0.224, 0.262, 0, 0, 0, 0, 1, 1, 1, MID_STEEL);
    // CBRN gas mask respirator (CT Avon FM53 twin cheek canisters vs T Soviet GP-5 snout + side olive canister & corrugated hose!)
    mp(B_HEAD, chamferBox(0.072, 0.066, 0.090, 0.016), COL.pad, 0, MAT_RUBBER, 0.146, HEAD_C - 0.068, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
    mp(B_HEAD, new THREE.CylinderGeometry(0.022, 0.022, 0.016, 12), isBlue ? COL.steel : COL.brass, 0, MAT_STEEL, 0.186, HEAD_C - 0.072, 0, 0, 0, Math.PI / 2, 1, 1, 1, MID_STEEL);
    if (isBlue) {
      for (const sz of [-1, 1]) {
        mp(B_HEAD, new THREE.CylinderGeometry(0.035, 0.037, 0.056, 14), COL.pad, 0, MAT_RUBBER, 0.125, HEAD_C - 0.075, sz * 0.082, 0, -sz * 0.55, -0.35, 1, 1, 1, MID_RUBBER);
        mp(B_HEAD, new THREE.CylinderGeometry(0.038, 0.039, 0.014, 14, 1, true), COL.ctAzure, 0, MAT_FATIGUE, 0.125, HEAD_C - 0.075, sz * 0.082, 0, -sz * 0.55, -0.35, 1, 1, 1, MID_PATCH);
      }
    } else {
      // Vintage Soviet olive filter canister tucked snugly under jawline + corrugated breathing hose
      mp(B_HEAD, new THREE.CylinderGeometry(0.037, 0.037, 0.072, 16), 0x4b533b, 0, MAT_ALTYN, 0.134, HEAD_C - 0.086, -0.068, 0.22, 0.42, -0.36, 1, 1, 1, MID_TITANIUM);
      mp(B_HEAD, new THREE.CylinderGeometry(0.039, 0.039, 0.014, 16, 1, true), COL.tCrimsonBright, 0, MAT_FATIGUE, 0.134, HEAD_C - 0.086, -0.068, 0.22, 0.42, -0.36, 1, 1, 1, MID_PATCH);
      mp(B_HEAD, tubeArc([
        [0.140, HEAD_C - 0.088, -0.024],
        [0.135, HEAD_C - 0.114, -0.046],
        [0.131, HEAD_C - 0.104, -0.066],
      ], 0.013, 10, 6), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
    }
  } else {
    // Scout: draped hood-mantle (burlap/shemagh on T!), low-profile recon pack, curved hydration hose, VHF blade antenna
    const mantleCol = isBlue ? COL.scoutDrab : COL.tScoutBurlap;
    const mantleMid = isBlue ? MID_RIPSTOP : MID_CANVAS;
    mp(B_CHEST, new THREE.CylinderGeometry(0.114, 0.134, 0.074, 16, 1, true), mantleCol, 0, MAT_FATIGUE, -0.012, NECK_Y - 0.04, 0, 0, 0, 0, 1, 1, 1, mantleMid);
    mp(B_CHEST, new THREE.CylinderGeometry(0.136, 0.228, 0.138, 16, 1, true, Math.PI * 0.5 + 0.42, TAU - 0.84), mantleCol, 0, MAT_FATIGUE, -0.015, NECK_Y - 0.058, 0, 0, 0, 0, 0.92, 1, 1.16, mantleMid);
    mp(B_CHEST, new THREE.CylinderGeometry(0.136, 0.178, 0.088, 16, 1, true, Math.PI * 0.5 + 0.68, TAU - 1.36), mantleCol, 0, MAT_FATIGUE, -0.018, NECK_Y - 0.068, 0, 0, 0, 0, 0.90, 1, 0.98, mantleMid);
    for (const sz of [-1, 1]) {
      mp(B_CHEST, chamferBox(0.148, 0.028, 0.068, 0.010), mantleCol, 0, MAT_FATIGUE, -0.012, SHOULDER_Y + 0.044, sz * 0.168, sz * 0.34, 0, -0.06, 1, 1, 1, mantleMid);
      mp(B_CHEST, chamferBox(0.092, 0.010, 0.058, 0.003), teamHex, 0, MAT_FATIGUE, -0.015, SHOULDER_Y + 0.056, sz * 0.180, sz * 0.34, 0, -0.06, 1, 1, 1, MID_PATCH);
    }
    for (const side of [0, 1]) {
      const ua = side ? B_UARM_R : B_UARM_L;
      const sgn = side ? 1 : -1;
      mp(ua, new THREE.CylinderGeometry(0.084 * bulk, 0.088 * bulk, 0.048, 12, 1, true), mantleCol, 0, MAT_FATIGUE, 0, -0.065, 0, 0, 0, 0, 1, 1, 1, mantleMid);
      mp(ua, chamferBox(0.054, 0.074, 0.026, 0.006), colFatigue, 0, MAT_FATIGUE, -0.032, -0.095, sgn * 0.074, sgn * 0.25, 0, 0.2, 1, 1, 1, MID_RIPSTOP);
    }
    mp(B_CHEST, chamferBox(0.116, 0.248, 0.252, 0.018, 1), colRig, 0, MAT_ARMOR, -0.19, 0.165, 0, 0, 0, 0, 1, 1, 1, rigMid);
    mp(B_CHEST, chamferBox(0.048, 0.112, 0.194, 0.012), colPouch, 0, MAT_ARMOR, -0.255, 0.11, 0, 0, 0, 0, 1, 1, 1, rigMid);
    mp(B_CHEST, chamferBox(0.124, 0.050, 0.258, 0.010), teamAccent, 0, MAT_FATIGUE, -0.19, 0.256, 0, 0, 0, 0, 1, 1, 1, MID_PATCH);
    mp(B_CHEST, chamferBox(0.056, 0.054, 0.088, 0.010), COL.gunDark, 0, MAT_GUN, -0.228, 0.255, 0.085, 0, 0, 0, 1, 1, 1, MID_GUNMETAL);
    mp(B_CHEST, new THREE.CylinderGeometry(0.016, 0.016, 0.016, 12), teamAccent, 0.28, MAT_OPTIC, -0.258, 0.255, 0.085, 0, 0, Math.PI / 2, 1, 1, 1, MID_OPTIC);
    mp(B_CHEST, tubeArc([
      [-0.18, 0.28, 0.095], [-0.05, 0.34, 0.115], [0.06, 0.33, 0.115], [0.175, 0.22, 0.105],
    ], 0.012, 12, 6), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, 1, 1, 1, MID_RUBBER);
    mp(B_CHEST, new THREE.CylinderGeometry(0.046, 0.046, 0.26, 14, 1, false), mantleCol, 0, MAT_FATIGUE, -0.21, 0.025, 0, Math.PI / 2, 0, 0, 1, 1, 1, mantleMid);
    // Flexible bowed matte-black whip antenna + spring collar + machined steel loading-coil sleeve + micro IFF tip collar
    mp(B_CHEST, new THREE.CylinderGeometry(0.022, 0.028, 0.048, 10), COL.gunDark, 0, MAT_GUN, -0.236, 0.295, -0.118, 0, 0, 0, 1, 1, 1, MID_GUNMETAL);
    mp(B_CHEST, new THREE.CylinderGeometry(0.015, 0.019, 0.034, 8), COL.steel, 0, MAT_STEEL, -0.242, 0.328, -0.122, 0.08, 0, 0.18, 1, 1, 1, MID_STEEL);
    limb(L, B_CHEST, -0.244, 0.335, -0.123, -0.305, 0.525, -0.160, 0.012, 0.010, COL.gunDark, 10, MAT_RUBBER[0], MAT_RUBBER[1], true, MID_RUBBER);
    // Machined steel loading-coil sleeve (y=0.52..0.58, non-glowing linearLum=0.181 > 0.15 for top-down mast read!)
    limb(L, B_CHEST, -0.305, 0.520, -0.160, -0.326, 0.582, -0.172, 0.017, 0.017, 0x6e7782, 12, MAT_STEEL[0], MAT_STEEL[1], true, MID_STEEL);
    limb(L, B_CHEST, -0.326, 0.578, -0.172, -0.398, 0.870, -0.212, 0.0095, 0.006, COL.gunDark, 10, MAT_RUBBER[0], MAT_RUBBER[1], true, MID_RUBBER);
    const tipBeacon = isBlue ? 0x2b8ec9 : 0xd14a56;
    mp(B_CHEST, new THREE.CylinderGeometry(0.0065, 0.0085, 0.028, 8), tipBeacon, 0.22, MAT_OPTIC, -0.400, 0.876, -0.213, -0.14, 0, 0.24, 1, 1, 1, MID_OPTIC);
    mp(B_CHEST, new THREE.SphereGeometry(0.0075, 8, 6), COL.gunDark, 0, MAT_RUBBER, -0.404, 0.892, -0.215, 0, 0, 0, 1, 1, 1, MID_RUBBER);
    if (helmet) {
      // Helmet-mounted tactical camera/lamp + rail bracket (tangent-flush on dome, never floats on bare skull!)
      const camX = isBlue ? 0.088 : 0.082;
      const camY = HEAD_C + (isBlue ? 0.082 : 0.086);
      const camZ = isBlue ? 0.166 : 0.156;
      const camYaw = -0.44;
      mp(B_HEAD, chamferBox(0.080, 0.044, 0.044, 0.008), COL.gunDark, 0, MAT_GUN, camX, camY, camZ, 0, camYaw, 0, 1, 1, 1, MID_GUNMETAL);
      mp(B_HEAD, new THREE.CylinderGeometry(0.015, 0.015, 0.018, 12), COL.opticTint, 0.22, MAT_OPTIC,
        camX + Math.cos(camYaw) * 0.042, camY, camZ - Math.sin(camYaw) * 0.042, 0, camYaw, -Math.PI / 2, 1, 1, 1, MID_OPTIC);
      mp(B_HEAD, new THREE.BoxGeometry(0.046, 0.024, 0.020), COL.gunDark, 0, MAT_GUN, camX - 0.010, camY - 0.012, camZ - 0.020, 0, camYaw, 0, 1, 1, 1, MID_GUNMETAL);
    }
    if (helmet && isBlue) {
      mp(B_HEAD, new THREE.CylinderGeometry(0.196, 0.184, 0.082, 14, 1, true, Math.PI * 0.5 + 0.78, TAU - 1.56), mantleCol, 0, MAT_FATIGUE, -0.006, HEAD_C + 0.004, 0, 0, 0, 0, 1.06, 1.0, 1.01, mantleMid);
    }
  }
  return bake(L, true);
}

// Weapons: grip at origin, barrel/blade along +X, butt at about x = -0.24 for rifles.
// Faction-authentic real-world silhouettes (zero extra draw calls!):
//   CT (team 1): Benelli M4, HK416/MCX, SR-25/HK417, Glock 19/P226, Tactical Tanto
//   T  (team 0): Walnut M870, AK-74M/AKS-74U, SVD Dragunov, Blued Makarov/CZ-75, Bowie Knife
//   team === -1 produces a neutral dropped-weapon variant.

export function makeConcaveLinerLathe(profile, segs = 12) {
  const g = latheY(profile, segs);
  const ia = g.index;
  if (ia) {
    const arr = ia.array;
    for (let i = 0; i < arr.length; i += 3) {
      const tmp = arr[i + 1];
      arr[i + 1] = arr[i + 2];
      arr[i + 2] = tmp;
    }
    ia.needsUpdate = true;
  }
  g.computeVertexNormals();
  return g;
}


export function solidArc(rIn, rOut, yLo, yHi, aLo, aHi, segs = 12, ySlope = 0) {
  const pos = [];
  const nor = [];
  const idx = [];
  const pushQuad = (a, b, c, d, nx, ny, nz) => {
    const base = pos.length / 3;
    pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2], d[0], d[1], d[2]);
    for (let k = 0; k < 4; k++) nor.push(nx, ny, nz);
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  };
  const pt = (r, y, a) => [r * Math.cos(a), y + ySlope * Math.abs(a), r * Math.sin(a)];
  for (let i = 0; i < segs; i++) {
    const a0 = aLo + ((aHi - aLo) * i) / segs;
    const a1 = aLo + ((aHi - aLo) * (i + 1)) / segs;
    const o00 = pt(rOut, yLo, a0), o10 = pt(rOut, yHi, a0);
    const o01 = pt(rOut, yLo, a1), o11 = pt(rOut, yHi, a1);
    const i00 = pt(rIn, yLo, a0), i10 = pt(rIn, yHi, a0);
    const i01 = pt(rIn, yLo, a1), i11 = pt(rIn, yHi, a1);
    const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
    const bOut = pos.length / 3;
    pos.push(...o00, ...o10, ...o11, ...o01);
    nor.push(c0, 0, s0, c0, 0, s0, c1, 0, s1, c1, 0, s1);
    idx.push(bOut, bOut + 1, bOut + 2, bOut, bOut + 2, bOut + 3);
    const bIn = pos.length / 3;
    pos.push(...i00, ...i11, ...i10, ...i01);
    nor.push(-c0, 0, -s0, -c1, 0, -s1, -c0, 0, -s0, -c1, 0, -s1);
    idx.push(bIn, bIn + 1, bIn + 2, bIn, bIn + 3, bIn + 1);
    const aMid = 0.5 * (a0 + a1);
    const tSgn = aMid < 0 ? -1 : 1;
    const rMid = 0.5 * (rIn + rOut);
    const snT = -ySlope * tSgn / rMid;
    const tnInv = 1 / Math.hypot(snT, 1);
    const tx = -Math.sin(aMid) * snT * tnInv;
    const ty = tnInv;
    const tz = Math.cos(aMid) * snT * tnInv;
    pushQuad(o10, i10, i11, o11, tx, ty, tz);
    pushQuad(o00, o01, i01, i00, -tx, -ty, -tz);
    if (i === 0) pushQuad(i00, i10, o10, o00, s0, 0, -c0);
    if (i === segs - 1) pushQuad(i01, o01, o11, i11, -s1, 0, c1);
  }
  const g = new THREE.BufferGeometry();
  g.setIndex(idx);
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  return g;
}

// Consolidated ballistic shield chassis (+X forward), single baked mesh per team.
// CT: solid curved VANT/GIGN composite shield | T: 3-panel flanged welded steel plate w/ angled wings & twin rebar!

export function buildVisorGeometry(team, role, helmet) {
  const isBlue = team === 1;
  const parts = [];
  const pushV = (g, hex, rimEdge, alpha, px = 0, py = 0, pz = 0, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) => {
    _e.set(rx, ry, rz); _q.setFromEuler(_e); _p.set(px, py, pz); _s.set(sx, sy, sz);
    _m4.compose(_p, _q, _s); g.applyMatrix4(_m4);
    parts.push({ g, hex, rimEdge, alpha });
  };
  if (isBlue && helmet && role === 0) {
    // CT Breacher: sleek clear curved polycarbonate riot face-shield visor with subtle beveled edge (no thick white border!)
    pushV(new THREE.CylinderGeometry(0.214, 0.216, 0.214, 20, 2, true, Math.PI * 0.5 - 1.00, 2.00), 0xc4d8eb, 0.0, 0.10, 0.006, HEAD_C - 0.022, 0, 0, 0, 0, 1.03, 1.0, 1.02);
    // Subtle dark-tinted beveled bottom edge lip & slim side edge bevels
    pushV(new THREE.CylinderGeometry(0.215, 0.215, 0.007, 20, 1, true, Math.PI * 0.5 - 1.00, 2.00), 0x8ca0b2, 0.18, 0.28, 0.006, HEAD_C - 0.128, 0, 0, 0, 0, 1.03, 1.0, 1.02);
    for (const sz of [-1, 1]) {
      const a = sz * 1.00;
      pushV(new THREE.CylinderGeometry(0.0025, 0.0025, 0.214, 6), 0x687a8c, 0.14, 0.24, 0.006 + Math.cos(a) * 0.220, HEAD_C - 0.022, Math.sin(a) * 0.219);
    }
  } else if (isBlue && helmet && role === 1) {
    // CT Smoker: panoramic curved clear-smoke Avon FM53 respirator visor (matte gasket moved to body geometry)
    pushV(new THREE.CylinderGeometry(0.168, 0.166, 0.088, 22, 1, true, Math.PI * 0.5 - 0.82, 1.64), 0x8ea9bf, 0.12, 0.22, 0.012, HEAD_C + 0.006, 0);
  } else if (isBlue && helmet && role === 2) {
    // CT Scout: low-profile curved ballistic tactical goggles
    pushV(new THREE.CylinderGeometry(0.164, 0.164, 0.058, 20, 1, true, Math.PI * 0.5 - 0.74, 1.48), 0x92aec6, 0.10, 0.22, 0.014, HEAD_C + 0.012, 0);
  } else if (isBlue && !helmet) {
    // CT bare head: slim clear ballistic shooting glasses fitted tightly under matte-polymer brow frame
    pushV(new THREE.CylinderGeometry(0.160, 0.160, 0.034, 18, 1, true, Math.PI * 0.5 - 0.68, 1.36), 0x9cb8d0, 0.08, 0.14, 0.014, HEAD_C + 0.018, 0);
  } else if (!isBlue && helmet && role === 0) {
    // T Breacher: Altyn / Rys-T dark smoked armored slit polycarbonate glass
    pushV(new THREE.CylinderGeometry(0.208, 0.208, 0.048, 20, 1, true, Math.PI * 0.5 - 0.76, 1.52), 0x25282a, 0.20, 0.68, 0.008, HEAD_C + 0.012, 0, 0, 0, 0, 1.03, 1.0, 1.02);
  } else if (!isBlue && helmet && role === 1) {
    // T Smoker: darkened circular Soviet GP-5 / PMK glass eye lenses cleanly inside steel bezels
    for (const sz of [-1, 1]) {
      pushV(new THREE.CircleGeometry(0.034, 14), 0x232d27, 0.18, 0.72, 0.171, HEAD_C + 0.010, sz * 0.050, 0, Math.PI / 2 - sz * 0.24, 0);
    }
  } else if (!isBlue && helmet && role === 2) {
    // T Scout: dark amber wrap-around ballistic dust goggle lens locked strictly inside frame rings
    pushV(new THREE.CylinderGeometry(0.166, 0.165, 0.046, 18, 1, true, Math.PI * 0.5 - 0.68, 1.36), 0x3a2a1c, 0.14, 0.52, 0.010, HEAD_C + 0.014, 0, 0, 0, 0, 1.02, 1.0, 1.0);
  }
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
  const sIdx = new Uint16Array(n * 4);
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
      pos[k] = pa.getX(v); pos[k + 1] = pa.getY(v); pos[k + 2] = pa.getZ(v);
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
