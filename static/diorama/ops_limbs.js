/**
 * Clothed limbs of the operators: trouser legs, sleeves, boots and gloved hands (DOM-free).
 *
 * A leg or a sleeve is one continuous tube authored straight, then cut at the knee or elbow so
 * each half lives in the frame of its own bone. Rings near a joint also carry a second bone and a
 * blend weight (`aJoint`, see OPS_SKIN_*_GLSL in ops_materials.js), so the cloth bends instead of
 * breaking. Both halves repeat the ring at the cut with mirrored weights, which keeps it closed.
 */
import * as THREE from '../vendor/three.module.min.js';
import {
  TAU, THIGH, SHIN, ANKLE_H, HIP_W, UARM, FARM,
  B_PELVIS, B_SHIN_L, B_THIGH_L, B_FOOT_L, B_UARM_L, B_FARM_L, B_THIGH_R, B_SHIN_R, B_FOOT_R, B_UARM_R, B_FARM_R,
  clamp, lerp, smooth01,
} from './ops_constants.js?v=4';
import { FOLDS, FOLD_STEP } from './ops_folds.js?v=1';

/** Cloth width that holds one repeat of the ripstop weave (uvScaleForMat), so the weave closes at a seam. */
export const CLOTH_TILE = 1 / 2.4;

const PI = Math.PI;
const wrapPi = (a) => a - TAU * Math.round(a / TAU);

// Smooth (Hermite) lookup in rows of [y, v1, v2, ...], y descending.
function sampleRows(rows, y, out) {
  const n = rows.length;
  let i = 0;
  while (i < n - 2 && y < rows[i + 1][0]) i++;
  const a = rows[i];
  const b = rows[i + 1];
  const p = rows[Math.max(0, i - 1)];
  const q = rows[Math.min(n - 1, i + 2)];
  const h = b[0] - a[0];
  const t = clamp((y - a[0]) / h, 0, 1);
  const t2 = t * t;
  const t3 = t2 * t;
  for (let k = 1; k < a.length; k++) {
    const ma = i > 0 ? (b[k] - p[k]) / (b[0] - p[0]) : (b[k] - a[k]) / h;
    const mb = i < n - 2 ? (q[k] - a[k]) / (q[0] - a[0]) : (b[k] - a[k]) / h;
    out[k - 1] = (2 * t3 - 3 * t2 + 1) * a[k] + (t3 - 2 * t2 + t) * h * ma + (-2 * t3 + 3 * t2) * b[k] + (t3 - t2) * h * mb;
  }
  return out;
}

const decoded = {};
const AROUND = [[-3, 0], [3, 0], [0, -3], [0, 3], [-2, -2], [2, 2], [-2, 2], [2, -2]];
function foldData(name) {
  if (!decoded[name]) {
    const m = FOLDS[name];
    const h = Int8Array.from(atob(m.data), (c) => c.charCodeAt(0));
    // Creases are darker and ridges lighter: how far each cell lies below or above the cloth around it.
    const rel = new Float32Array(h.length);
    for (let r = 0; r < m.rows; r++) {
      for (let c = 0; c < m.cols; c++) {
        let sum = 0;
        for (const [dr, dc] of AROUND) sum += h[clamp(r + dr, 0, m.rows - 1) * m.cols + ((c + dc + m.cols) % m.cols)];
        rel[r * m.cols + c] = h[r * m.cols + c] - sum / AROUND.length;
      }
    }
    decoded[name] = { ...m, h, rel };
  }
  return decoded[name];
}

/** How far simulated cloth stands off its smooth shape at height y and angle th (0 front, +PI/2 outer side), in metres. */
export function foldAt(name, y, th) {
  const m = foldData(name);
  const r = clamp((m.top - y) / (m.top - m.bottom), 0, 1) * (m.rows - 1);
  const c = ((th / TAU) % 1 + 1) % 1 * m.cols;
  const r0 = Math.min(m.rows - 2, Math.floor(r));
  const c0 = Math.floor(c) % m.cols;
  const c1 = (c0 + 1) % m.cols;
  const u = c - Math.floor(c);
  const a = r0 * m.cols;
  const b = a + m.cols;
  _rel = lerp(lerp(m.rel[a + c0], m.rel[a + c1], u), lerp(m.rel[b + c0], m.rel[b + c1], u), r - r0);
  return FOLD_STEP * lerp(lerp(m.h[a + c0], m.h[a + c1], u), lerp(m.h[b + c0], m.h[b + c1], u), r - r0);
}
let _rel = 0;
/** Brightness of the cloth where foldAt was asked last; `k` = how strong the folds are there. */
export const foldTone = (k) => clamp(1 + k * _rel * (_rel < 0 ? 0.024 : 0.010), 0.5, 1.14);

// Flattens the folds where something holds the cloth: `holds` = [y, halfHeight, squeeze, th, halfAngle].
function held(holds, y, th, out) {
  let k = 1;
  let inward = 0;
  for (let i = 0; i < holds.length; i++) {
    const c = holds[i];
    const t = Math.max(0, Math.abs(y - c[0]) - c[1]) / 0.012;
    let g = Math.exp(-t * t);
    if (c.length > 3) {
      const d = Math.max(0, Math.abs(wrapPi(th - c[3])) - c[4]) / 0.25;
      g *= Math.exp(-d * d);
    }
    k *= 1 - g;
    inward += c[2] * g;
  }
  out[0] = k;
  out[1] = inward;
  return out;
}

// Trouser leg, thigh frame: rows of [y, front, back, outer, inner, squareness of the inner side].
const LEG_ROWS = [
  [0.090, 0.112, 0.119, 0.066, 0.108, 0.42],
  [0.030, 0.116, 0.127, 0.074, 0.109, 0.44],
  [-0.030, 0.114, 0.128, 0.081, 0.108, 0.52],
  [-0.085, 0.108, 0.117, 0.086, 0.104, 0.76],
  [-0.150, 0.102, 0.106, 0.087, 0.096, 0.96],
  [-0.230, 0.096, 0.096, 0.086, 0.087, 1],
  [-0.310, 0.090, 0.086, 0.081, 0.079, 1],
  [-0.370, 0.087, 0.077, 0.077, 0.075, 1],
  [-0.410, 0.086, 0.074, 0.076, 0.074, 1],
  [-0.460, 0.078, 0.078, 0.076, 0.074, 1],
  [-0.520, 0.073, 0.084, 0.077, 0.075, 1],
  [-0.590, 0.072, 0.081, 0.077, 0.075, 1],
  [-0.650, 0.074, 0.078, 0.076, 0.075, 1],
  [-0.690, 0.075, 0.075, 0.075, 0.074, 1],
  [-0.708, 0.068, 0.066, 0.067, 0.066, 1],
  [-0.722, 0.053, 0.052, 0.052, 0.052, 1],
];
const ladder = (from, to, n) => Array.from({ length: n + 1 }, (_, i) => (i === n ? to : lerp(from, to, i / n))); // the joint rings must be exact
const LEG_Y = {
  fine: { thigh: [0.085, 0.060, 0.035, ...ladder(0.012, -0.400, 46)], shin: [...ladder(-0.409, -0.700, 32), -0.708, -0.716, -0.721] },
  lite: {
    thigh: [0.085, 0.040, 0.000, -0.032, -0.060, -0.088, -0.116, -0.145, -0.178, -0.212, -0.246, -0.278, -0.308, -0.334, -0.358, -0.380, -0.400],
    shin: [-0.418, -0.438, -0.460, -0.486, -0.514, -0.542, -0.568, -0.590, -0.607, -0.623, -0.640, -0.656, -0.672, -0.690, -0.706, -0.720],
  },
};

const _row = new Float64Array(8);
const _cr = new Float64Array(2);

/**
 * Trouser surface: point and shade at height y (thigh frame) and angle th (0 front, +Z at PI/2).
 * `inner` overrides how square the inner side is, `holds` lists places where straps or pads flatten the folds
 * and `folds` scales them (0 = the smooth shape, for gear that lies on the cloth).
 */
export function legSurface(sgn, bulk, { inner = 0, holds = [], folds = 1 } = {}) {
  const row = [];
  let rowY = NaN; // the row is looked up once per ring
  return (y, th, out, off = 0) => {
    const c = Math.cos(th);
    const s = Math.sin(th);
    const ph = Math.atan2(s * sgn, c);
    if (y !== rowY) sampleRows(LEG_ROWS, rowY = y, row);
    held(holds, y, ph, _cr);
    // the left leg is not a mirror copy of the right one
    const k0 = folds * _cr[0] * smooth01((0.045 - y) / 0.05) * smooth01((y + 0.716) / 0.02)
      * clamp(0.50 + 0.34 * Math.sin(15 * y + 2 * ph + 1.4 * sgn) + 0.26 * Math.sin(23 * y - 3 * ph + 2.6 * sgn), 0.08, 1); // calm and crumpled areas
    const h = k0 === 0 ? 0 : k0 * foldAt('leg', y, sgn > 0 ? ph : ph + 2.2);
    const d = h - _cr[1] * folds + off;
    const hip = smooth01((y + 0.12) / 0.14);
    const outer = s * sgn > 0;
    const rx = (c > 0 ? row[0] : row[1]) + d;
    const rz = (outer ? row[2] * lerp(1, bulk, hip) : row[3]) + d;
    // The inner side is squared off near the hips so both legs meet in one seat, not two pipes.
    const k = outer ? 1 : (inner || row[4]);
    out[0] = Math.sign(c) * Math.pow(Math.abs(c), k) * rx;
    out[1] = Math.sign(s) * Math.pow(Math.abs(s), k) * rz;
    out[2] = k0 === 0 ? 1 : foldTone(k0);
    return out;
  };
}

// Sleeve, upper-arm frame: rows of [y, elbow side (-X), inside (+X), z].
const ARM_ROWS = [
  [0.049, 0.002, 0.002, 0.002], // closed, so nothing shows through on top of the shoulder
  [0.046, 0.018, 0.018, 0.018],
  [0.038, 0.040, 0.040, 0.038],
  [0.018, 0.061, 0.061, 0.058],
  [-0.020, 0.072, 0.071, 0.068],
  [-0.080, 0.071, 0.070, 0.067],
  [-0.145, 0.066, 0.066, 0.063],
  [-0.205, 0.060, 0.061, 0.058],
  [-0.255, 0.0565, 0.0565, 0.0565],
  [-0.305, 0.0565, 0.0565, 0.0565], // round at the elbow: the two halves roll against each other there
  [-0.345, 0.055, 0.055, 0.054],
  [-0.400, 0.051, 0.052, 0.050],
  [-0.445, 0.044, 0.045, 0.043],
  [-0.480, 0.036, 0.036, 0.035],
  [-0.500, 0.030, 0.030, 0.029],
];
const ARM_Y = {
  fine: { upper: [0.049, 0.0465, 0.042, 0.036, 0.028, 0.018, ...ladder(0.009, -0.280, 34)], fore: ladder(-0.2875, -0.496, 26) },
  lite: {
    upper: [0.049, 0.038, 0.018, -0.010, -0.038, -0.066, -0.102, -0.168, -0.192, -0.215, -0.236, -0.255, -0.280],
    fore: [-0.296, -0.314, -0.336, -0.360, -0.384, -0.406, -0.426, -0.446, -0.470, -0.496],
  },
};

/** Sleeve surface in the upper-arm frame; same arguments as legSurface. */
export function armSurface(sgn, bulk, { holds = [], folds = 1 } = {}) {
  const row = [];
  let rowY = NaN;
  return (y, th, out, off = 0) => {
    const c = Math.cos(th);
    const s = Math.sin(th);
    if (y !== rowY) sampleRows(ARM_ROWS, rowY = y, row);
    held(holds, y, th, _cr);
    const k = lerp(1, bulk, smooth01((y + UARM) / 0.12));
    const k0 = folds * _cr[0] * smooth01((0.03 - y) / 0.05) * smooth01((y + 0.470) / 0.03) * smooth01((Math.abs(y + UARM) - 0.002) / 0.018)
      * clamp(0.60 + 0.34 * Math.sin(21 * y + 2 * th + sgn) + 0.24 * Math.sin(34 * y - 3 * th + 2 * sgn), 0.1, 1);
    const h = k0 === 0 ? 0 : k0 * foldAt('arm', y, sgn > 0 ? th : -th - 0.35);
    const d = h - _cr[1] * folds + off;
    const shoulder = smooth01((y - 0.005) / 0.04); // the cap leans in toward the neck
    out[0] = c * ((c > 0 ? row[1] : row[0]) * k + d) - 0.003 * shoulder;
    out[1] = s * (row[2] * k + d) - 0.014 * sgn * shoulder;
    out[2] = k0 === 0 ? 1 : foldTone(k0);
    return out;
  };
}

// Weight of the other bone at distance d from the cut (0.5 at the cut, 0 beyond `reach`).
const cutWeight = (d, reach) => 0.5 * (1 - smooth01(Math.abs(d) / reach));
export const KNEE_REACH = 0.105;
export const ELBOW_REACH = 0.065;
/** How much cloth at height y (thigh frame) follows the pelvis instead of the thigh. */
export const hipWeight = (y) => smooth01((y + 0.125) / 0.165);

const _pt = new Float64Array(3);

/** Smooth normals of a tube whose last column repeats the first one. */
export function closeSeam(g, cols) {
  g.computeVertexNormals();
  const n = g.attributes.normal;
  for (let i = 0; i + cols <= n.count; i += cols) {
    const j = i + cols - 1;
    const x = n.getX(i) + n.getX(j);
    const y = n.getY(i) + n.getY(j);
    const z = n.getZ(i) + n.getZ(j);
    const l = Math.hypot(x, y, z) || 1;
    n.setXYZ(i, x / l, y / l, z / l);
    n.setXYZ(j, x / l, y / l, z / l);
  }
  return g;
}

// One straight tube over `ys`, cut at y = -lenA into a part for each bone.
function jointedTube(list, { surf, ys, cut, lenA, segs: around, boneA, boneB, reach, lap = 0, top, base }) {
  const rings = ys.length;
  const segs = around + 1; // the last column repeats the first, so the weave does not smear across the seam
  const pos = new Float32Array(rings * segs * 3);
  const shade = new Float32Array(rings * segs);
  const uv = new Float32Array(rings * segs * 2);
  const idx = [];
  for (let r = 0; r < rings; r++) {
    for (let c = 0; c < segs; c++) {
      surf(ys[r], ((c % around) / around) * TAU, _pt);
      const k = r * segs + c;
      pos[k * 3] = _pt[0];
      pos[k * 3 + 1] = ys[r];
      pos[k * 3 + 2] = _pt[1];
      shade[k] = _pt[2];
      uv[k * 2] = (c / around) * CLOTH_TILE;
      uv[k * 2 + 1] = ys[r];
    }
    if (r === 0) continue;
    for (let c = 0; c < around; c++) {
      const a0 = (r - 1) * segs + c;
      idx.push(a0, a0 + 1, a0 + segs, a0 + 1, a0 + 1 + segs, a0 + segs);
    }
  }
  const whole = new THREE.BufferGeometry();
  whole.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  whole.setIndex(idx);
  closeSeam(whole, segs);
  const nor = whole.attributes.normal.array;
  for (const lower of [false, true]) {
    const r0 = lower ? cut : 0;
    const r1 = lower ? rings - 1 : cut + (lap > 0 ? 1 : 0); // `lap`: the upper half runs on inside the lower one
    const nV = (r1 - r0 + 1) * segs;
    const shift = lower ? lenA : 0;
    const p = pos.slice(r0 * segs * 3, (r1 + 1) * segs * 3);
    const col = new Float32Array(nV * 3);
    const joint = new Float32Array(nV * 4);
    const bone2 = new Uint8Array(nV);
    for (let v = 0; v < nV; v++) {
      const y = p[v * 3 + 1];
      const s = shade[r0 * segs + v];
      col[v * 3] = s; col[v * 3 + 1] = s; col[v * 3 + 2] = s;
      p[v * 3 + 1] = y + shift;
      let w = cutWeight(y + lenA, reach);
      if (!lower && y < -lenA - 1e-6) {
        w = 1 - w;
        const k = 1 - lap / Math.hypot(p[v * 3], p[v * 3 + 2]);
        p[v * 3] *= k;
        p[v * 3 + 2] *= k;
      }
      if (w > 0) {
        bone2[v] = lower ? boneA : boneB;
        joint[v * 4 + 1] = lower ? -lenA : lenA;
      } else if (!lower && top) {
        w = top.weight(y);
        bone2[v] = top.bone;
        joint[v * 4 + 2] = top.z;
      }
      joint[v * 4 + 3] = w;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(p, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(nor.slice(r0 * segs * 3, (r1 + 1) * segs * 3), 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.setAttribute('aJoint', new THREE.BufferAttribute(joint, 4));
    g.setAttribute('aCloth', new THREE.BufferAttribute(uv.slice(r0 * segs * 2, (r1 + 1) * segs * 2), 2));
    g.setIndex(idx.slice(r0 * around * 6, r1 * around * 6).map((i) => i - r0 * segs));
    list.push({ ...base, g, bone: lower ? boneB : boneA, bone2 });
  }
  whole.dispose();
}

export function buildTrouserLeg(list, side, surf, base, lite) {
  const ys = lite ? LEG_Y.lite : LEG_Y.fine;
  jointedTube(list, {
    surf,
    ys: [...ys.thigh, ...ys.shin],
    cut: ys.thigh.length - 1,
    lenA: THIGH,
    segs: lite ? 16 : 48,
    boneA: side ? B_THIGH_R : B_THIGH_L,
    boneB: side ? B_SHIN_R : B_SHIN_L,
    reach: KNEE_REACH,
    top: { bone: B_PELVIS, z: side ? HIP_W : -HIP_W, weight: hipWeight },
    base,
  });
}

export function buildSleeve(list, side, surf, base, lite) {
  const ys = lite ? ARM_Y.lite : ARM_Y.fine;
  jointedTube(list, {
    surf,
    ys: [...ys.upper, ...ys.fore],
    cut: ys.upper.length - 1,
    lenA: UARM,
    segs: lite ? 14 : 40,
    boneA: side ? B_UARM_R : B_UARM_L,
    boneB: side ? B_FARM_R : B_FARM_L,
    reach: ELBOW_REACH,
    lap: 0.004, // the forearm rolls, so the corners of the two rings do not line up
    base,
  });
}

/** Strap lying on a cloth surface between two heights (surface frame), `off` proud of it. `shift` moves it to the bone frame. */
export function strapBand(surf, yTop, yBot, off, segs = 16, th0 = 0, span = TAU, shift = 0) {
  const full = span >= TAU - 1e-6;
  const n = full ? segs : segs + 1;
  const rows = yTop - yBot > 0.03 ? 3 : 2;
  const pos = new Float32Array(n * rows * 3);
  const idx = [];
  for (let r = 0; r < rows; r++) {
    const y = lerp(yTop, yBot, r / (rows - 1));
    for (let c = 0; c < n; c++) {
      surf(y, th0 + (c / segs) * span, _pt, off);
      const k = (r * n + c) * 3;
      pos[k] = _pt[0]; pos[k + 1] = y + shift; pos[k + 2] = _pt[1];
    }
    if (r === 0) continue;
    for (let c = 0; c < segs; c++) {
      const c1 = full ? (c + 1) % n : c + 1;
      const a = (r - 1) * n;
      idx.push(a + c, a + c1, a + c + n, a + c1, a + c1 + n, a + c + n);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/**
 * Padded panel sewn over the knee: it copies the trouser surface, so it bends with it.
 * Authored in the shin frame; the thigh is the second bone.
 */
export function buildKneePad(sgn, bulk, wide, thick) {
  const surf = legSurface(sgn, bulk, { folds: 0 });
  const nu = 6;
  const ys = [0.058, 0.050, 0.022, 0.016, 0.010, -0.026, -0.032, -0.038, -0.066, -0.074];
  const pos = [];
  const joint = [];
  const col = [];
  const idx = [];
  ys.forEach((y, r) => {
    const v = (y + 0.008) / 0.066;
    const groove = r === 3 || r === 6; // flex grooves across the pad
    const half = wide * (1 - 0.30 * Math.pow(Math.abs(v), 3));
    const d = y; // distance from the knee
    const share = d > 0 ? 1 - cutWeight(d, KNEE_REACH) : cutWeight(d, KNEE_REACH);
    for (let c = 0; c <= nu; c++) {
      const e = (c / nu) * 2 - 1;
      const rim = c === 0 || c === nu || r === 0 || r === ys.length - 1;
      surf(y - THIGH, e * half, _pt, rim ? 0.0015 : (groove ? 0.45 : 1) * thick * (1 - 0.35 * e * e));
      pos.push(_pt[0], y, _pt[1]);
      joint.push(0, -THIGH, 0, share);
      const s = rim ? 0.6 : (groove ? 0.45 : 1);
      col.push(s, s, s);
      if (r === 0 || c === nu) continue;
      const a = (r - 1) * (nu + 1) + c;
      idx.push(a, a + 1, a + nu + 1, a + 1, a + nu + 2, a + nu + 1);
    }
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('aJoint', new THREE.Float32BufferAttribute(joint, 4));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/** Distance from the spine to gear worn on the side of the belt; keeps the same stand-off for every build. */
export const beltSide = (bulk) => 0.1175 + 0.0675 * bulk;

/**
 * Lower edge of a short field jacket. In front, one shell per leg, offset from the trousers and skinned like
 * them, so cloth never pokes through a raised thigh and the fronts part like vents. The back stays with the pelvis.
 */
export function buildJacketHem(list, side, bulk, base, lite) {
  const sgn = side ? 1 : -1;
  const surf = legSurface(sgn, bulk, { inner: 0.36, folds: 0.45 }); // square, so the two halves meet as one jacket
  const segs = lite ? 14 : 36;
  const n = segs + 1;
  const rows = [[0.066, -0.002], [0.034, 0.005], [-0.002, 0.010], [-0.036, 0.013], [-0.070, 0.016], [-0.092, 0.017], [-0.096, 0.011], [-0.080, 0.001]];
  const pos = [];
  const col = [];
  const joint = [];
  const idx = [];
  rows.forEach(([y0, off], r) => {
    for (let c = 0; c < n; c++) {
      const ph = lerp(-1.25, PI + 1.25, c / segs); // open on the inner side, between the legs
      const drop = smooth01((0.05 - y0) / 0.10);
      const wave = drop * (0.0035 * Math.cos(5 * ph + 0.8) + 0.0020 * Math.cos(9 * ph + 2.1));
      const y = y0 + drop * 0.005 * Math.cos(3 * ph + 0.5);
      // Behind, the jacket is one panel hanging from the hips: it leaves the thigh and runs on to the spine.
      const back = smooth01((ph - 0.55 * PI) / (0.35 * PI));
      surf(y, sgn * Math.min(ph, PI), _pt, off + (r < rows.length - 1 ? wave + 0.014 * back * drop : 0));
      const across = Math.max(0, ph - PI) / 1.25;
      pos.push(_pt[0] * (1 - 0.03 * across * across), y, lerp(_pt[1], -sgn * (HIP_W + 0.003), across));
      const s = r >= 6 ? 0.5 : (r === 5 ? 0.82 : 1) * lerp(1, _pt[2], 0.6);
      col.push(s, s, s);
      joint.push(0, 0, sgn * HIP_W, lerp(hipWeight(y), 1, back));
      if (r === 0 || c === segs) continue;
      const a = (r - 1) * n + c;
      if (sgn > 0) idx.push(a, a + 1, a + n, a + 1, a + n + 1, a + n);
      else idx.push(a, a + n, a + 1, a + 1, a + n, a + n + 1);
    }
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setAttribute('aJoint', new THREE.Float32BufferAttribute(joint, 4));
  g.setIndex(idx);
  g.computeVertexNormals();
  list.push({ ...base, g, bone: side ? B_THIGH_R : B_THIGH_L, bone2: B_PELVIS });
}

// ---- boots (foot frame: ankle at the origin, toe along +X, ground at y = -ANKLE_H)

// Half-width of the footprint at x; the inner edge is straighter than the outer one.
const PRINT_ROWS = [
  [0.196, 0.011, 0.008], [0.188, 0.026, 0.019], [0.170, 0.039, 0.030], [0.140, 0.048, 0.039], [0.100, 0.049, 0.043],
  [0.050, 0.043, 0.038], [0.005, 0.036, 0.034], [-0.030, 0.036, 0.035], [-0.052, 0.030, 0.029], [-0.062, 0.021, 0.021], [-0.068, 0.010, 0.010],
];
const PRINT_X = [0.196, 0.188, 0.168, 0.136, 0.098, 0.052, 0.008, -0.028, -0.052, -0.066];

// Upper: rows of [y, front x, heel x, width scale, roundness toward a plain ellipse].
const BOOT_ROWS = [
  [0.112, 0.060, -0.062, 1.00, 1],
  [0.066, 0.061, -0.063, 1.00, 1],
  [0.030, 0.064, -0.060, 1.00, 0.95],
  [0.006, 0.080, -0.060, 1.00, 0.70],
  [-0.012, 0.112, -0.062, 0.98, 0.35],
  [-0.024, 0.146, -0.064, 0.97, 0.10],
  [-0.034, 0.172, -0.065, 0.96, 0],
  [-0.045, 0.186, -0.066, 0.97, 0],
  [-0.056, 0.189, -0.066, 0.98, 0],
];
const SHAFT_HALF_Z = 0.056;

function printPoint(i, sgn, out) {
  // i walks toe -> outer side -> heel -> inner side
  const m = PRINT_X.length;
  const outer = i < m;
  const x = PRINT_X[outer ? i : 2 * m - 1 - i];
  sampleRows(PRINT_ROWS, x, _row);
  out[0] = x;
  out[1] = (outer ? _row[0] : -_row[1]) * sgn;
  return out;
}

const _pp = new Float64Array(2);

export function buildBootUpper(sgn) {
  const n = PRINT_X.length * 2;
  const pos = [];
  const col = [];
  const joint = [];
  const idx = [];
  BOOT_ROWS.forEach(([y, fx, hx, wz, round], r) => {
    for (let i = 0; i < n; i++) {
      printPoint(i, sgn, _pp);
      const u = (_pp[0] + 0.068) / 0.264; // 0 heel, 1 toe
      let x = lerp(hx, fx, u);
      let z = _pp[1] * wz;
      const a = Math.acos(clamp(2 * u - 1, -1, 1));
      const ex = (hx + fx) * 0.5 + Math.cos(a) * (fx - hx) * 0.5;
      const ez = Math.sign(_pp[1]) * Math.max(Math.sin(a), 0.12) * SHAFT_HALF_Z;
      x = lerp(x, ex, round);
      z = lerp(z, ez, round);
      // The toe box and instep narrow as they rise
      if (round < 0.9 && x > 0.05) z *= lerp(1, 0.78, smooth01((y + 0.05) / 0.06) * smooth01((x - 0.05) / 0.07));
      pos.push(x, y, z);
      const seam = r === 0 ? 0.70 : (y < -0.05 ? 0.72 : 1);
      const crease = 1 - 0.30 * Math.exp(-(((x - 0.112) / 0.012) ** 2)) * smooth01((y + 0.040) / 0.02);
      col.push(seam * crease, seam * crease, seam * crease);
      joint.push(0, -SHIN, 0, smooth01((y + 0.012) / 0.085));
    }
    if (r === 0) return;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const a = (r - 1) * n + i;
      const b = (r - 1) * n + j;
      if (sgn > 0) idx.push(a, b, a + n, b, b + n, a + n);
      else idx.push(a, a + n, b, b, a + n, b + n);
    }
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setAttribute('aJoint', new THREE.Float32BufferAttribute(joint, 4));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

// Welted rubber outsole: overhanging welt, notched tread edge, raised shank in front of the heel, toe spring.
export function buildBootSole(sgn) {
  const n = PRINT_X.length * 2;
  const pos = [];
  const idx = [];
  const rows = [[-0.054, 1.00], [-0.057, 1.07], [-0.064, 1.07], [-ANKLE_H, 1.03]];
  rows.forEach(([y, k], r) => {
    for (let i = 0; i < n; i++) {
      printPoint(i, sgn, _pp);
      const x = 0.064 + (_pp[0] - 0.064) * (1 + (k - 1) * 0.45);
      let yy = y;
      let z = _pp[1] * k;
      const toe = smooth01((x - 0.120) / 0.085);
      if (r >= 2) yy += 0.013 * toe * toe;
      if (r === 3) {
        if (x > -0.012 && x < 0.030) yy += 0.006; // shank
        if (i % 2) z *= 0.93; // lugs
      }
      pos.push(x, yy, z);
    }
    if (r === 0) return;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const a = (r - 1) * n + i;
      const b = (r - 1) * n + j;
      if (sgn > 0) idx.push(a, b, a + n, b, b + n, a + n);
      else idx.push(a, a + n, b, b, a + n, b + n);
    }
  });
  const base = 3 * n;
  const m = PRINT_X.length;
  for (let i = 0; i < m - 1; i++) {
    const o0 = base + i;
    const o1 = base + i + 1;
    const i0 = base + 2 * m - 1 - i;
    const i1 = i0 - 1;
    if (sgn > 0) idx.push(o0, o1, i0, o1, i1, i0);
    else idx.push(o0, i0, o1, o1, i0, i1);
  }
  const g0 = new THREE.BufferGeometry();
  g0.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g0.setIndex(idx);
  const g = g0.toNonIndexed(); // hard edges: rubber, not cloth
  g.computeVertexNormals();
  g0.dispose();
  return g;
}

// Height of the instep above the ankle joint at x, on the centre line.
function instepAt(x) {
  for (let i = 0; i < BOOT_ROWS.length - 1; i++) {
    const a = BOOT_ROWS[i];
    const b = BOOT_ROWS[i + 1];
    if (a[0] <= 0.030 && x >= a[1] && x <= b[1]) return lerp(a[0], b[0], (x - a[1]) / (b[1] - a[1]));
  }
  return 0.03;
}

/** Tongue strip and crossed laces following the instep. */
export function buildBootLaces() {
  const tongue = { pos: [], idx: [] };
  const xs = [0.066, 0.080, 0.096, 0.112, 0.126];
  xs.forEach((x, i) => {
    const y = instepAt(x);
    const h = 0.014 - i * 0.001;
    tongue.pos.push(x - 0.003, y - 0.0015, -h, x + 0.0015, y + 0.0030, 0, x - 0.003, y - 0.0015, h);
    if (i === 0) return;
    const a = (i - 1) * 3;
    for (const k of [0, 1]) tongue.idx.push(a + k, a + k + 1, a + k + 3, a + k + 1, a + k + 4, a + k + 3);
  });
  const t = new THREE.BufferGeometry();
  t.setAttribute('position', new THREE.Float32BufferAttribute(tongue.pos, 3));
  t.setIndex(tongue.idx);
  t.computeVertexNormals();
  const laces = [];
  for (let k = 0; k < 5; k++) {
    const x = 0.070 + k * 0.0125;
    const g = new THREE.BoxGeometry(0.0050, 0.0040, 0.040 - k * 0.0022);
    g.rotateY(k % 2 ? 0.14 : -0.14);
    g.rotateZ(Math.atan2(instepAt(x + 0.006) - instepAt(x - 0.006), 0.012));
    g.translate(x + 0.001, instepAt(x) + 0.0042, 0);
    laces.push(g);
  }
  return { tongue: t, laces };
}

// ---- gloved hands

// Tube through `pts` with one radius per point, closed at the tip. `flat` squashes it across `wide`.
export function digit(pts, radii, sides = 6, flat = 1, wide = null) {
  const n = pts.length;
  const pos = [];
  const idx = [];
  const P = pts.map((p) => new THREE.Vector3(p[0], p[1], p[2]));
  const t = new THREE.Vector3();
  const u = new THREE.Vector3();
  const v = new THREE.Vector3();
  for (let i = 0; i < n; i++) {
    t.subVectors(P[Math.min(n - 1, i + 1)], P[Math.max(0, i - 1)]).normalize();
    if (i === 0 && wide) u.set(wide[0], wide[1], wide[2]);
    else if (i === 0) {
      u.set(Math.abs(t.y) < 0.8 ? 0 : 1, Math.abs(t.y) < 0.8 ? 1 : 0, 0);
    }
    u.addScaledVector(t, -u.dot(t)).normalize();
    v.crossVectors(t, u);
    for (let k = 0; k < sides; k++) {
      const a = (k / sides) * TAU;
      const c = Math.cos(a) * radii[i];
      const s = Math.sin(a) * radii[i] * flat;
      pos.push(P[i].x + u.x * c + v.x * s, P[i].y + u.y * c + v.y * s, P[i].z + u.z * c + v.z * s);
    }
    if (i === 0) continue;
    for (let k = 0; k < sides; k++) {
      const k1 = (k + 1) % sides;
      const a = (i - 1) * sides + k;
      const b = (i - 1) * sides + k1;
      idx.push(a, b, a + sides, b, b + sides, a + sides);
    }
  }
  t.subVectors(P[n - 1], P[n - 2]).normalize().multiplyScalar(radii[n - 1] * 0.55).add(P[n - 1]);
  pos.push(t.x, t.y, t.z);
  const tip = n * sides;
  for (let k = 0; k < sides; k++) idx.push((n - 1) * sides + k, (n - 1) * sides + ((k + 1) % sides), tip);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

// The gun as each forearm sees it while aiming (barrel, up, right): near constant in every stance,
// so the hands can be modelled around the gun and placed with one fixed rotation.
function gunFrame(bx, by, bz, ux, uy, uz, right = 0) {
  const x = new THREE.Vector3(bx, by, bz).normalize();
  const z = new THREE.Vector3().crossVectors(x, new THREE.Vector3(ux, uy, uz)).normalize();
  const y = new THREE.Vector3().crossVectors(z, x);
  return new THREE.Matrix4().makeBasis(x, y, z).setPosition(z.x * right, z.y * right - FARM, z.z * right);
}
// Left hand under the fore-end. The three classes reach a different distance, which turns the wrist
// (measured in the standing and crouched aim, nearer to standing). The last number moves the hand to the right.
const SUPPORT_FRAME = [
  gunFrame(0.685, -0.655, 0.325, -0.553, -0.162, 0.817), // shotgun
  gunFrame(0.690, -0.630, 0.350, -0.600, -0.250, 0.755, 0.0015), // rifle
  gunFrame(0.645, -0.655, 0.390, -0.690, -0.290, 0.660, 0.0030), // marksman rifle
];
const GRIP_FRAME = gunFrame(0.76, -0.645, 0.07, -0.32, -0.46, -0.83); // right hand, on the pistol grip
// Behind the raised shield, between the standing and the crouched measurement: the left forearm rises a little
// towards the upright bar (first axis: forward, second: along the bar), the right one runs along the shotgun.
const BAR_FRAME = gunFrame(-0.175, -0.985, 0, 0.985, -0.175, 0);
const HIP_FRAME = gunFrame(0.080, -0.983, -0.155, 0.995, 0.080, 0);
// Pistol behind the raised shield sits higher and flatter (wPitch -0.08 vs shotgun -0.35), turning the forearm ~15°.
const HIP_PISTOL_FRAME = gunFrame(-0.138, -0.990, -0.016, 0.990, -0.138, 0);
export const WRIST_Y = -FARM + 0.056;

// Gloved finger, thumb or palm: `digit` through a smoothed path, with a round tip and darker creases at the joints.
function gloved(pts, radii, lite, { sides = 12, flat = 1, wide = null, creases = true } = {}) {
  if (lite) return digit(pts, radii, 6, flat, wide);
  const n = pts.length;
  const SUB = 4;
  const P = [];
  const R = [];
  const shade = [];
  const at = (a, i) => a[Math.max(0, Math.min(n - 1, i))];
  const spline = (a, b, c, d, t) => b + 0.5 * t * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a)));
  for (let i = 0; i + 1 < n; i++) for (let k = 0; k < SUB; k++) {
    const t = k / SUB;
    P.push([0, 1, 2].map((c) => spline(at(pts, i - 1)[c], pts[i][c], pts[i + 1][c], at(pts, i + 2)[c], t)));
    const joint = creases && i > 0 && k === 0;
    R.push(spline(at(radii, i - 1), radii[i], radii[i + 1], at(radii, i + 2), t) * (joint ? 1.05 : 1));
    shade.push(joint ? 0.66 : k === 2 ? 1.1 : 1);
  }
  // Fingertip: a half sphere
  const end = pts[n - 1];
  const r = radii[n - 1];
  const d = new THREE.Vector3(end[0] - pts[n - 2][0], end[1] - pts[n - 2][1], end[2] - pts[n - 2][2]).normalize();
  for (const [f, k] of [[0, 1], [0.45, 0.89], [0.78, 0.62], [0.94, 0.32]]) {
    P.push([end[0] + d.x * r * f, end[1] + d.y * r * f, end[2] + d.z * r * f]);
    R.push(r * k);
    shade.push(1);
  }
  const g = digit(P, R, sides, flat, wide);
  const col = new Float32Array(g.attributes.position.count * 3).fill(1);
  shade.forEach((v, i) => col.fill(v, i * sides * 3, (i + 1) * sides * 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return g;
}

/**
 * Right (1) hand closed on the pistol grip, index in the trigger guard; left (0) hand wrapped around the fore-end.
 * `shield`: the hold behind a raised shield — true/'shield' for the left fist round the bar or right hand on the
 * shotgun hip hold, 'pistol' for the right hand on a raised-shield pistol.
 * `role`: the class, which sets the long gun and so the angle of the left wrist.
 * Coordinates are along the barrel, up and right of the palm bone. The long guns share one fore-end size, so one
 * grip fits all: underside at y 0.012-0.019, side walls at z +-0.028. The pistol grip is about 0.019 to each side.
 */
export function buildHand(side, lite = false, role = 1, shield = false) {
  const M = shield === 'pistol' && side ? HIP_PISTOL_FRAME : shield ? (side ? HIP_FRAME : BAR_FRAME) : side ? GRIP_FRAME : SUPPORT_FRAME[role];
  const wrist = new THREE.Vector3(0, WRIST_Y, 0).applyMatrix4(M.clone().invert());
  const w = [wrist.x, wrist.y, wrist.z];
  const parts = [];
  const add = (...a) => parts.push(gloved(...a).applyMatrix4(M));
  if (side) {
    // Palm on the right of the grip, web of the thumb high behind it
    add([w, [-0.028, 0.004, 0.0310], [-0.016, 0.009, 0.0320], [-0.006, 0.011, 0.0325]], [0.033, 0.036, 0.0385, 0.0375], lite, { sides: 16, flat: 0.42, wide: [0, 1, 0], creases: false });
    for (let f = 0; f < 3; f++) {
      const y = 0.0165 - f * 0.0188;
      const s = [1, 0.98, 0.88][f];
      add([[0.004, y + 0.004, 0.0335], [0.0205, y + 0.001, 0.0295], [0.0270, y, 0.0060], [0.0215, y, -0.0190], [0.0040, y, -0.0285], [-0.0080 * s, y - 0.001, -0.0275]],
        [0.0116, 0.0118 * s, 0.0106 * s, 0.0103 * s, 0.0097 * s, 0.0086 * s], lite);
    }
    // Index finger through the trigger guard, its tip on the trigger
    add([[0.002, 0.034, 0.0325], [0.024, 0.0430, 0.0335], [0.0460, 0.0450, 0.0285], [0.0590, 0.0435, 0.0130], [0.0585, 0.0425, -0.0010]], [0.0116, 0.0114, 0.0104, 0.0096, 0.0084], lite);
    for (let f = 0; f < 4; f++) add([[0.0030, 0.0330 - f * 0.0180, 0.0420], [0.0130, 0.0320 - f * 0.0180, 0.0425], [0.0225, 0.0310 - f * 0.0180, 0.0365]], [0.0070, 0.0098, 0.0070], lite, { sides: 10, flat: 0.8, wide: [0, 1, 0], creases: false }); // knuckles
    add([[-0.026, 0.008, 0.0230], [-0.0390, 0.030, 0.0110], [-0.0360, 0.0470, -0.0080], [-0.0150, 0.0510, -0.0260], [0.0060, 0.0490, -0.0290], [0.0200, 0.0465, -0.0275]], [0.0190, 0.0172, 0.0142, 0.0120, 0.0108, 0.0090], lite);
  } else if (shield) {
    // Fist round an upright bar of 33 mm at the origin: `turn` runs from the palm (0) over the front to the fingertips
    const on = (turn, r, y) => { const a = turn * PI / 180; return [r * Math.sin(a), y, -r * Math.cos(a)]; };
    add([w, [-0.030, -0.001, -0.0220], [-0.012, 0.000, -0.0320], [0.004, 0.001, -0.0325]], [0.033, 0.037, 0.0405, 0.0390], lite, { sides: 16, flat: 0.42, wide: [0, 1, 0], creases: false });
    for (let f = 0; f < 4; f++) {
      const y = 0.0300 - f * 0.0190;
      const s = [0.97, 1, 0.98, 0.88][f];
      const r = 0.0165 + 0.0098 * s;
      add([on(8, 0.0345, y + 0.001), on(52, 0.0335, y), on(100, r + 0.0015, y - 0.0005), on(146, r, y - 0.001), on(192, r, y - 0.001), on(226, r + 0.0010, y - 0.001)],
        [0.0114, 0.0118 * s, 0.0108 * s, 0.0104 * s, 0.0099 * s, 0.0086 * s], lite);
      add([on(4, 0.0420, y + 0.001), on(18, 0.0435, y + 0.001), on(36, 0.0400, y)], [0.0070, 0.0098, 0.0070], lite, { sides: 10, flat: 0.8, wide: [0, 1, 0], creases: false }); // knuckles
    }
    // Thumb over the top finger, closing the ring from the other side
    add([[-0.034, 0.012, -0.0180], [-0.0330, 0.0300, 0.0000], [-0.0220, 0.0400, 0.0200], [-0.0020, 0.0420, 0.0325], [0.0170, 0.0380, 0.0330]], [0.0200, 0.0168, 0.0140, 0.0122, 0.0100], lite);
  } else {
    // Palm under the fore-end, four fingers up the right wall, thumb up the left one
    add([w, [-0.012, -0.0010, -0.0200], [0.001, 0.0030, -0.0060], [0.004, 0.0050, 0.0040]], [0.033, 0.038, 0.0405, 0.0395], lite, { sides: 16, flat: 0.42, wide: [1, 0, 0], creases: false });
    // The arm comes from behind, so the fingers lean forward; each one is bent a little differently
    for (let f = 0; f < 4; f++) {
      const x = 0.0310 - f * 0.0188;
      const s = [0.93, 1, 0.96, 0.82][f];
      const o = [0.0010, 0, 0.0008, 0.0016][f];
      add([[x - 0.002, 0.0000, 0.0170], [x, 0.0040, 0.0375], [x + 0.004, 0.0270 * s, 0.0415 + o], [x + 0.008, 0.0470 * s, 0.0390 + o], [x + 0.0095 - f * 0.0008, 0.0610 * s, 0.0325 + o]],
        [0.0116, 0.0120 * s, 0.0110 * s, 0.0106 * s, 0.0094 * s], lite);
    }
    for (let f = 0; f < 4; f++) add([[0.0300 - f * 0.0188, -0.0060, 0.0300], [0.0310 - f * 0.0188, -0.0010, 0.0420], [0.0330 - f * 0.0188, 0.0110, 0.0450]], [0.0070, 0.0098, 0.0070], lite, { sides: 10, flat: 0.8, wide: [1, 0, 0], creases: false }); // knuckles
    add([[-0.031, -0.0080, -0.0270], [-0.0170, 0.0060, -0.0400], [-0.0020, 0.0260, -0.0425], [0.0110, 0.0440, -0.0400], [0.0220, 0.0560, -0.0360]], [0.0205, 0.0190, 0.0152, 0.0128, 0.0100], lite);
    add([[-0.014, -0.0040, -0.0200], [0.0080, 0.0040, -0.0320], [0.0260, 0.0100, -0.0350], [0.0390, 0.0120, -0.0300]], [0.0230, 0.0215, 0.0165, 0.0090], lite, { flat: 0.62, wide: [0.5, 0.86, 0], creases: false }); // web of the thumb, up to the index finger
  }
  return parts;
}
