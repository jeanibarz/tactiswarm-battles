/**
 * How a killed soldier falls: a small physics skeleton (16 points joined by bones of fixed length) that starts from the
 * pose and speed the soldier had, loses its muscle tone, and falls under gravity against the floor and the walls.
 * Position-based dynamics in fixed steps, so the fall is the same at every frame rate. No DOM.
 */
import * as THREE from '../vendor/three.module.min.js';
import {
  BODY_SCALE, THIGH, SHIN, ANKLE_H, HIP_W, SPINE, SHOULDER_Y, SHOULDER_W, NECK_Y, HEAD_C, HEAD_TOP, UARM, FARM, N_BONES,
  B_PELVIS, B_CHEST, B_HEAD, B_THIGH_L, B_SHIN_L, B_FOOT_L, B_THIGH_R, B_SHIN_R, B_FOOT_R, B_UARM_L, B_FARM_L, B_UARM_R, B_FARM_R,
  clamp, smooth01,
} from './ops_constants.js?v=6';
import { setBoneXY, setBoneYX } from './ops_pose_ik.js?v=10';

const dist = (x, y, z = 0) => Math.sqrt(x * x + y * y + z * z); // several times faster than the built-in hypot
// Points: hips, waist (chest pivot), shoulders, head centre, then elbow + palm and knee + ankle + toe of each side.
const HL = 0, HR = 1, WA = 2, SL = 3, SR = 4, HD = 5, EL = 6, PL = 7, ER = 8, PR = 9, KL = 10, AL = 11, TL = 12, KR = 13, AR = 14, TR = 15;
export const POINTS = 16;
export const STEP = 1 / 240;
const H2 = STEP * STEP;
const G = 9.81;
const BLEND = 0.3; // seconds in which bone roll moves from the live pose to the one the points imply
const SLACK = 12; // energy (times two, joules) a step may add, so that a free arm still falls off a body at rest
const BRAKE = 6; // of a body faster than a walk, per second
const LIFT = 0.05 * STEP;
const LONGEST = 3.2; // seconds after which a body is at rest whatever it does

// Kilograms with clothes, armour and gear; the points carry the mass of what surrounds them.
const MASS = [10, 10, 15, 13, 13, 6.5, 2.4, 1.6, 2.4, 1.6, 6.5, 3.2, 1.1, 6.5, 3.2, 1.1];
const W = MASS.map((m) => 1 / m);
const TOTAL = MASS.reduce((a, b) => a + b);
// Height of each point when it touches the floor (metres; the floor is drawn at 0.04): half the limb's thickness there.
const RADIUS = [0.10, 0.10, 0.145, 0.10, 0.10, 0.119, 0.075, 0.066, 0.075, 0.066, 0.087, 0.078, 0.047, 0.087, 0.078, 0.047];
const GRIP = [0.55, 0.55, 0.55, 0.55, 0.55, 0.5, 0.45, 0.45, 0.45, 0.45, 0.6, 0.85, 0.95, 0.6, 0.85, 0.95]; // friction
const WALL_R = 0.13;
const PARENT = [WA, WA, -1, WA, WA, WA, SL, EL, SR, ER, HL, KL, AL, HR, KR, AR];

const L = BODY_SCALE;
const TOE = dist(0.18, ANKLE_H) * L;
const RODS = [ // bones: fixed lengths
  [HL, HR, 2 * HIP_W * L], [HL, WA, dist(HIP_W, SPINE) * L], [HR, WA, dist(HIP_W, SPINE) * L],
  [SL, SR, 2 * SHOULDER_W * L], [SL, WA, dist(SHOULDER_W, SHOULDER_Y) * L], [SR, WA, dist(SHOULDER_W, SHOULDER_Y) * L],
  [SL, EL, UARM * L], [EL, PL, FARM * L], [SR, ER, UARM * L], [ER, PR, FARM * L],
  [HL, KL, THIGH * L], [KL, AL, SHIN * L], [AL, TL, TOE], [HR, KR, THIGH * L], [KR, AR, SHIN * L], [AR, TR, TOE],
];
const REACH = [ // joint stops as shortest and longest distance between two points
  [HL, AL, 0.24, 9], [HR, AR, 0.24, 9], [SL, PL, 0.17, 9], [SR, PR, 0.17, 9], // knee and elbow fold no further
  [KL, TL, 0.47, 0.628], [KR, TR, 0.47, 0.628], // ankle
  [KL, KR, 0.17, 0.95], [AL, AR, 0.15, 9], [KL, AR, 0.13, 9], [KR, AL, 0.13, 9], [PL, PR, 0.10, 9],
];
const SPLAY = [[AL, AR, 0.42], [KL, KR, 0.30]]; // how far apart limp feet and knees come to lie, times `splay`
// Muscle tone: pairs held at the distance they had at death by a spring that dies away. [a, b, group]
const LEG = 0, TRUNK = 1, ARM = 2, LOOSE = 3;
const TONE = [
  [HL, AL, LEG], [HR, AR, LEG], [HL, KR, LEG], [HR, KL, LEG],
  [HL, SL, TRUNK], [HR, SR, TRUNK], [HL, SR, TRUNK], [HR, SL, TRUNK], [HD, SL, LOOSE], [HD, SR, LOOSE], [KL, SL, LOOSE], [KR, SR, LOOSE],
  [SL, PL, ARM], [SR, PR, ARM], [EL, HL, ARM], [ER, HR, ARM],
];
const TONE_K = [17000, 9000, 420, 3000]; // newton per metre at the moment of death
const LIMP_K = [0, 260, 0, 0]; // what a limp body keeps: the spine never folds freely

export function makeRagdoll() {
  return {
    x: new Float64Array(POINTS * 3), p: new Float64Array(POINTS * 3), v: new Float64Array(POINTS * 3),
    rest: new Float64Array(TONE.length), roll: Array.from({ length: N_BONES }, () => new THREE.Quaternion()),
    t: 0, still: 0, atRest: false, landed: -1, down: -1, toneLeg: 0.12, toneTrunk: 0.18, kneeL: 0, kneeR: 0, headYaw: 0, headSide: 1, splay: 1, feet: false, gone: 0,
    pushX: 0, pushZ: 0, low: new Float64Array(5), back: 0.155, waist: 0.145, seat: 0.145, front: 0.155, ox: 0, oz: 0,
  };
}

const _q = new THREE.Quaternion();
const _qi = new THREE.Quaternion();
const _m = new THREE.Vector3();
const _pel = new Float64Array(9); // forward, up, right
const _che = new Float64Array(9);
const _n = new Float64Array(3);
const _c = new Float64Array(3);
const _a = new Float64Array(3);
const _fade = new Float64Array(4);

function triFrame(x, a, b, base, out) {
  const A = a * 3, B = b * 3, C = base * 3;
  let rx = x[B] - x[A], ry = x[B + 1] - x[A + 1], rz = x[B + 2] - x[A + 2];
  let l = dist(rx, ry, rz) || 1; rx /= l; ry /= l; rz /= l;
  const s = base === WA && a === HL ? 1 : -1; // up runs hips -> waist, but waist -> shoulders
  const ux = s * (x[C] - (x[A] + x[B]) / 2), uy = s * (x[C + 1] - (x[A + 1] + x[B + 1]) / 2), uz = s * (x[C + 2] - (x[A + 2] + x[B + 2]) / 2);
  let fx = uy * rz - uz * ry, fy = uz * rx - ux * rz, fz = ux * ry - uy * rx;
  l = dist(fx, fy, fz) || 1; fx /= l; fy /= l; fz /= l;
  out[0] = fx; out[1] = fy; out[2] = fz;
  out[3] = ry * fz - rz * fy; out[4] = rz * fx - rx * fz; out[5] = rx * fy - ry * fx;
  out[6] = rx; out[7] = ry; out[8] = rz;
}
const NK = NECK_Y / SHOULDER_Y;
function neckOf(x, out) {
  for (let k = 0; k < 3; k++) out[k] = x[WA * 3 + k] * (1 - NK) + (x[SL * 3 + k] + x[SR * 3 + k]) * 0.5 * NK;
}

function rod(x, a, b, len, soft) {
  const A = a * 3, B = b * 3;
  const dx = x[B] - x[A], dy = x[B + 1] - x[A + 1], dz = x[B + 2] - x[A + 2];
  const d = dist(dx, dy, dz);
  if (d < 1e-6) return;
  const k = (d - len) / (d * (W[a] + W[b] + soft));
  const ka = k * W[a], kb = k * W[b];
  x[A] += dx * ka; x[A + 1] += dy * ka; x[A + 2] += dz * ka;
  x[B] -= dx * kb; x[B + 1] -= dy * kb; x[B + 2] -= dz * kb;
}
// A joint at its stop: turns point `a` about joint `j` until it moved by `amount` along an axis, and turns the part of the
// trunk it hangs on (three points from `t`) the other way.
function bend(x, a, j, t, f, o, amount, share) {
  const A = a * 3, J = j * 3;
  const rx = x[A] - x[J], ry = x[A + 1] - x[J + 1], rz = x[A + 2] - x[J + 2];
  const k = amount / (rx * rx + ry * ry + rz * rz || 1);
  const wx = (ry * f[o + 2] - rz * f[o + 1]) * k, wy = (rz * f[o] - rx * f[o + 2]) * k, wz = (rx * f[o + 1] - ry * f[o]) * k;
  x[A] += (wy * rz - wz * ry) * (1 - share); x[A + 1] += (wz * rx - wx * rz) * (1 - share); x[A + 2] += (wx * ry - wy * rx) * (1 - share);
  for (const q of t) {
    const Q = q * 3;
    const qx = x[Q] - x[J], qy = x[Q + 1] - x[J + 1], qz = x[Q + 2] - x[J + 2];
    x[Q] -= (wy * qz - wz * qy) * share; x[Q + 1] -= (wz * qx - wx * qz) * share; x[Q + 2] -= (wx * qy - wy * qx) * share;
  }
}
// The same for a joint `j` (and its twin `j2`) between two bones: both far ends go one way, the joint the other way, by
// their masses. `g` is how much longer the bone to `a` is than the one to `b`. Neither moves nor turns the body.
function fold(x, a, j, j2, b, g, f, o, amount) {
  const gj = -(1 + g) / 2;
  const s = amount / (W[a] + g * g * W[b] + gj * gj * (W[j] + W[j2]));
  const ka = s * W[a], kb = s * g * W[b], kj = s * gj * W[j], kk = s * gj * W[j2];
  for (let k = 0; k < 3; k++) {
    x[a * 3 + k] += f[o + k] * ka; x[b * 3 + k] += f[o + k] * kb;
    x[j * 3 + k] += f[o + k] * kj; x[j2 * 3 + k] += f[o + k] * kk;
  }
}
const LEVER = THIGH / SPINE;
const HIPS = [HL, HR, WA];
const CHEST = [SL, SR, WA];
const along = (x, a, b, f, o) => (x[a * 3] - x[b * 3]) * f[o] + (x[a * 3 + 1] - x[b * 3 + 1]) * f[o + 1] + (x[a * 3 + 2] - x[b * 3 + 2]) * f[o + 2];
const outside = (v, lo, hi) => (v < lo ? lo - v : v > hi ? hi - v : 0);

// Unit vector along `v` at right angles to `u`, into `_a`.
function across(vx, vy, vz, ux, uy, uz) {
  const d = vx * ux + vy * uy + vz * uz;
  vx -= d * ux; vy -= d * uy; vz -= d * uz;
  const l = dist(vx, vy, vz) || 1;
  _a[0] = vx / l; _a[1] = vy / l; _a[2] = vz / l;
}
function legStops(x, hip, knee, ankle, toe, side, firm) {
  // hip: how far the thigh goes back, across, out and up
  const len = THIGH * L;
  const f6 = 0.6 * firm;
  let e = outside(along(x, knee, hip, _pel, 0), -0.50 * len, 9);
  if (e) fold(x, knee, HL, HR, WA, LEVER, _pel, 0, e * f6);
  e = outside(along(x, knee, hip, _pel, 6) * side, -0.30 * len, 0.50 * len);
  if (e) fold(x, knee, HL, HR, WA, LEVER, _pel, 6, e * f6 * side);
  e = outside(along(x, knee, hip, _pel, 3), -9, 0.62 * len);
  if (e) bend(x, knee, hip, HIPS, _pel, 3, e * f6, 0.4);
  // knee: a hinge across the thigh that bends one way; the whole leg may turn in or out at the hip
  const H = hip * 3, K = knee * 3, A = ankle * 3, T = toe * 3;
  let ux = x[H] - x[K], uy = x[H + 1] - x[K + 1], uz = x[H + 2] - x[K + 2];
  let l = dist(ux, uy, uz) || 1; ux /= l; uy /= l; uz /= l;
  const t = side * 0.3;
  across(_pel[6] - _pel[0] * t, _pel[7] - _pel[1] * t, _pel[8] - _pel[2] * t, ux, uy, uz);
  _n[0] = uy * _a[2] - uz * _a[1]; _n[1] = uz * _a[0] - ux * _a[2]; _n[2] = ux * _a[1] - uy * _a[0]; // front of the thigh
  const ahead = along(x, ankle, knee, _n, 0);
  if (ahead > -0.03) fold(x, ankle, knee, knee, hip, 1, _n, 0, (-0.03 - ahead) * f6);
  const room = 0.05 + 0.6 * Math.max(0, -ahead);
  e = outside(along(x, ankle, knee, _a, 0), -room, room);
  if (e) fold(x, ankle, knee, knee, hip, 1, _a, 0, e * f6);
  // foot: the toes stay in front of the shin
  ux = x[K] - x[A]; uy = x[K + 1] - x[A + 1]; uz = x[K + 2] - x[A + 2];
  l = dist(ux, uy, uz) || 1; ux /= l; uy /= l; uz /= l;
  across(_a[0], _a[1], _a[2], ux, uy, uz);
  _n[0] = uy * _a[2] - uz * _a[1]; _n[1] = uz * _a[0] - ux * _a[2]; _n[2] = ux * _a[1] - uy * _a[0];
  const ts = outside(along(x, toe, ankle, _a, 0), -0.07, 0.07) * firm * 0.5;
  const tf = Math.max(0, 0.07 - along(x, toe, ankle, _n, 0)) * firm * 0.5;
  for (let k = 0; k < 3; k++) x[T + k] += _a[k] * ts + _n[k] * tf;
}

function armStops(x, sh, el, palm, side, firm) {
  const len = UARM * L;
  let e = outside(along(x, el, sh, _che, 0), -0.55 * len, 9);
  if (e) bend(x, el, sh, CHEST, _che, 0, e * 0.6 * firm, 0.12);
  e = outside(along(x, el, sh, _che, 6) * side, -0.35 * len, 9);
  if (e) bend(x, el, sh, CHEST, _che, 6, e * 0.6 * firm * side, 0.12);
  offTorso(x, el, 0.19);
  offTorso(x, palm, 0.20);
}
const TRUNK4 = [HL, HR, SL, SR];
// Keeps an arm out of the trunk (a capsule from the hips to the neck).
function offTorso(x, a, r) {
  const A = a * 3;
  const bx = (x[0] + x[3]) / 2, by = (x[1] + x[4]) / 2, bz = (x[2] + x[5]) / 2;
  neckOf(x, _n);
  const dx = _n[0] - bx, dy = _n[1] - by, dz = _n[2] - bz;
  const u = clamp(((x[A] - bx) * dx + (x[A + 1] - by) * dy + (x[A + 2] - bz) * dz) / (dx * dx + dy * dy + dz * dz || 1), 0, 1);
  const ex = x[A] - bx - dx * u, ey = x[A + 1] - by - dy * u, ez = x[A + 2] - bz - dz * u;
  const d = dist(ex, ey, ez);
  if (d >= r || d < 1e-5) return;
  const k = Math.min(r - d, 0.006) / d;
  x[A] += ex * k; x[A + 1] += ey * k; x[A + 2] += ez * k;
  const h = -k * MASS[a] * (1 - u) * 0.5, s = -k * MASS[a] * u * 0.5; // the trunk gives way by its share
  for (const b of TRUNK4) {
    const w = (b <= HR ? h : s) * W[b];
    x[b * 3] += ex * w; x[b * 3 + 1] += ey * w; x[b * 3 + 2] += ez * w;
  }
}

function trunkStops(x, firm) {
  // chest against pelvis: bends forward easily, little backward, some sideways and in twist
  const len = SHOULDER_Y * L;
  const mx = (x[SL * 3] + x[SR * 3]) / 2 - x[WA * 3], my = (x[SL * 3 + 1] + x[SR * 3 + 1]) / 2 - x[WA * 3 + 1], mz = (x[SL * 3 + 2] + x[SR * 3 + 2]) / 2 - x[WA * 3 + 2];
  const f = mx * _pel[0] + my * _pel[1] + mz * _pel[2];
  const s = mx * _pel[6] + my * _pel[7] + mz * _pel[8];
  const u = mx * _pel[3] + my * _pel[4] + mz * _pel[5];
  const ef = outside(f, -0.30 * len, 0.80 * len), es = outside(s, -0.42 * len, 0.42 * len), eu = outside(u, 0.45 * len, 9);
  if (ef || es || eu) {
    for (let k = 0; k < 3; k++) {
      const c = (ef * _pel[k] + es * _pel[6 + k] + eu * _pel[3 + k]) * 0.25 * firm;
      x[SL * 3 + k] += c; x[SR * 3 + k] += c; x[HL * 3 + k] += c * 0.6; x[HR * 3 + k] += c * 0.6; x[WA * 3 + k] -= c * 1.8;
    }
  }
  const tw = outside(along(x, SR, SL, _pel, 0) / (2 * SHOULDER_W * L), -0.55, 0.55);
  if (tw) {
    const c = tw * SHOULDER_W * L * 0.2 * firm, d = tw * HIP_W * L * 0.2 * firm;
    for (let k = 0; k < 3; k++) {
      x[SR * 3 + k] += c * _pel[k]; x[SL * 3 + k] -= c * _pel[k];
      x[HR * 3 + k] -= d * _pel[k]; x[HL * 3 + k] += d * _pel[k];
    }
  }
  // head on the neck
  neckOf(x, _n);
  const D = HD * 3;
  let hx = x[D] - _n[0], hy = x[D + 1] - _n[1], hz = x[D + 2] - _n[2];
  const hl = HEAD_C * L;
  const hf = clamp(hx * _che[0] + hy * _che[1] + hz * _che[2], -0.50 * hl, 0.70 * hl);
  const hs = clamp(hx * _che[6] + hy * _che[7] + hz * _che[8], -0.55 * hl, 0.55 * hl);
  const hu = Math.sqrt(Math.max(0.2 * hl * hl, hl * hl - hf * hf - hs * hs));
  for (let k = 0; k < 3; k++) {
    const want = _n[k] + _che[k] * hf + _che[6 + k] * hs + _che[3 + k] * hu;
    const c = want - x[D + k];
    x[D + k] += c * 0.8; x[SL * 3 + k] -= c * 0.25; x[SR * 3 + k] -= c * 0.25; x[WA * 3 + k] += c * 0.09;
  }
}

function floor(r, a, radius) {
  const A = a * 3, x = r.x, p = r.p;
  const deep = radius - x[A + 1];
  if (deep <= 0) return false;
  x[A + 1] += r.t < 0.12 ? Math.min(deep, 0.02) : deep; // a living toe may start a little under the floor
  // friction: a point that is pressed down does not slide until it is pulled hard enough
  const dx = x[A] - p[A], dz = x[A + 2] - p[A + 2];
  const d = dist(dx, dz);
  const hold = GRIP[a] * Math.min(deep, 0.004);
  const k = d <= hold ? 1 : hold / d;
  x[A] -= dx * k; x[A + 2] -= dz * k;
  return true;
}

function walls(r, a, solid) {
  const A = a * 3, x = r.x;
  const wx = x[A] + r.ox, wz = x[A + 2] + r.oz;
  const top = 0.02;
  if (solid(wx, wz)) { // inside a wall (a gun arm round a corner): back towards the hips
    const hx = (x[0] + x[3]) / 2 - x[A], hz = (x[2] + x[5]) / 2 - x[A + 2];
    const l = dist(hx, hz) || 1;
    x[A] += (hx / l) * top; x[A + 2] += (hz / l) * top;
    return;
  }
  if (solid(wx + WALL_R, wz)) x[A] -= Math.min(top, wx + WALL_R - Math.floor(wx + WALL_R));
  else if (solid(wx - WALL_R, wz)) x[A] += Math.min(top, Math.floor(wx - WALL_R) + 1 - (wx - WALL_R));
  if (solid(wx, wz + WALL_R)) x[A + 2] -= Math.min(top, wz + WALL_R - Math.floor(wz + WALL_R));
  else if (solid(wx, wz - WALL_R)) x[A + 2] += Math.min(top, Math.floor(wz - WALL_R) + 1 - (wz - WALL_R));
}

// Muscles and joints can neither move nor turn the body as a whole: takes out what their corrections added to both.
// On entry `_c` is minus the sum of mass times position before the corrections; p + v * STEP is where a point was then.
function unmoved(r) {
  const { x, p, v } = r;
  let cx = 0, cy = 0, cz = 0;
  for (let a = 0; a < POINTS; a++) { const A = a * 3; cx += MASS[a] * x[A]; cy += MASS[a] * x[A + 1]; cz += MASS[a] * x[A + 2]; }
  const mx = (cx + _c[0]) / TOTAL, my = (cy + _c[1]) / TOTAL, mz = (cz + _c[2]) / TOTAL;
  cx = cx / TOTAL - mx; cy = cy / TOTAL - my; cz = cz / TOTAL - mz;
  let lx = 0, ly = 0, lz = 0, xx = 0, yy = 0, zz = 0, xy = 0, xz = 0, yz = 0;
  for (let a = 0; a < POINTS; a++) {
    const A = a * 3, m = MASS[a];
    x[A] -= mx; x[A + 1] -= my; x[A + 2] -= mz;
    const rx = x[A] - cx, ry = x[A + 1] - cy, rz = x[A + 2] - cz;
    const dx = x[A] - p[A] - v[A] * STEP, dy = x[A + 1] - p[A + 1] - v[A + 1] * STEP, dz = x[A + 2] - p[A + 2] - v[A + 2] * STEP;
    lx += m * (ry * dz - rz * dy); ly += m * (rz * dx - rx * dz); lz += m * (rx * dy - ry * dx);
    xx += m * (ry * ry + rz * rz); yy += m * (rx * rx + rz * rz); zz += m * (rx * rx + ry * ry);
    xy -= m * rx * ry; xz -= m * rx * rz; yz -= m * ry * rz;
  }
  // turn = inverse of the inertia matrix times the angular momentum
  const a1 = yy * zz - yz * yz, a2 = xz * yz - xy * zz, a3 = xy * yz - xz * yy;
  const det = xx * a1 + xy * a2 + xz * a3;
  if (!(det > 1e-6)) return;
  const wx = (a1 * lx + a2 * ly + a3 * lz) / det;
  const wy = (a2 * lx + (xx * zz - xz * xz) * ly + (xy * xz - xx * yz) * lz) / det;
  const wz = (a3 * lx + (xy * xz - xx * yz) * ly + (xx * yy - xy * xy) * lz) / det;
  for (let a = 0; a < POINTS; a++) {
    const A = a * 3;
    const rx = x[A] - cx, ry = x[A + 1] - cy, rz = x[A + 2] - cz;
    x[A] -= wy * rz - wz * ry; x[A + 1] -= wz * rx - wx * rz; x[A + 2] -= wx * ry - wy * rx;
  }
}

function nudge(r, a, dx, dz) {
  r.v[a * 3] += dx; r.v[a * 3 + 2] += dz; r.x[a * 3] += dx * STEP; r.x[a * 3 + 2] += dz * STEP;
}
function buckle(r, hip, knee, ankle, fx, fz, rate) {
  const dv = rate * STEP;
  nudge(r, knee, fx * dv, fz * dv);
  const h = -dv * 0.5 * MASS[knee] * W[hip], a = -dv * 0.5 * MASS[knee] * W[ankle];
  nudge(r, hip, fx * h, fz * h); nudge(r, ankle, fx * a, fz * a);
}

// The trunk is thicker over the pack or the armour than on its side.
const thick = (f, side, back, front) => side + (f > 0 ? (back - side) * f : (front - side) * -f);

function step(r, solid) {
  const { x, p, v } = r;
  const t = r.t;
  triFrame(x, HL, HR, WA, _pel);
  // A limp body never balances. Until the trunk is low it keeps tipping the way it was hit, harder the longer it takes;
  // hips propped up on the knees roll to one side.
  const hipY = (x[1] + x[4]) / 2;
  const top = (x[SL * 3 + 1] + x[SR * 3 + 1]) / 2;
  const bed = r.seat - 0.145; // lying on a shield
  const tip = Math.max(x[WA * 3 + 1], hipY) > 0.36 + bed || top > 0.48 + bed ? 2.6 * (1 + 3 * t) * STEP : 0;
  const propped = r.down >= 0 || x[WA * 3 + 1] < 0.55;
  const roll = propped && hipY > 0.33 + bed && t > 0.3 ? r.headSide * 5 * STEP : 0;
  const rollX = _pel[6] * roll, rollZ = _pel[8] * roll;
  let before = 0;
  _c.fill(0);
  // Legs that give way under a running body still brake it.
  let brakeX = 0, brakeZ = 0;
  if (r.feet && r.down < 0) {
    for (let a = 0; a < POINTS; a++) { brakeX += MASS[a] * v[a * 3]; brakeZ += MASS[a] * v[a * 3 + 2]; }
    const k = BRAKE * STEP / TOTAL * Math.max(0, 1 - 1.2 / Math.max(1.2, dist(brakeX, brakeZ) / TOTAL));
    brakeX *= k; brakeZ *= k;
  }
  for (let a = 0; a < POINTS; a++) {
    const A = a * 3;
    v[A] -= brakeX; v[A + 1] -= G * STEP; v[A + 2] -= brakeZ;
    if (tip && (a === SL || a === SR || a === HD || a === WA)) { v[A] += r.pushX * tip; v[A + 2] += r.pushZ * tip; }
    if (roll && (a <= WA || a === KL || a === KR)) { v[A] += rollX; v[A + 2] += rollZ; }
    before += MASS[a] * (v[A] * v[A] + v[A + 1] * v[A + 1] + v[A + 2] * v[A + 2]);
    for (let k = 0; k < 3; k++) { p[A + k] = x[A + k]; x[A + k] += v[A + k] * STEP; _c[k] -= MASS[a] * x[A + k]; }
  }
  // Knees give way: a straight leg would otherwise carry a folded body like a post.
  if (hipY > 0.42) {
    const l = dist(_pel[6], _pel[8]) || 1;
    const fx = _pel[8] / l, fz = -_pel[6] / l; // level, to the front of the hips
    buckle(r, HL, KL, AL, fx, fz, r.kneeL); buckle(r, HR, KR, AR, fx, fz, r.kneeR);
  }
  _fade[LEG] = Math.exp(-t / r.toneLeg); _fade[TRUNK] = _fade[LOOSE] = Math.exp(-t / r.toneTrunk); _fade[ARM] = Math.exp(-t / 0.12);
  for (let i = 0; i < TONE.length; i++) {
    const g = TONE[i][2];
    const k = TONE_K[g] * _fade[g] + LIMP_K[g];
    if (k > 1) rod(x, TONE[i][0], TONE[i][1], r.rest[i], 1 / (k * H2));
  }
  const firm = smooth01(t / 0.2); // a live pose slightly past a joint stop is eased back, not snapped
  for (let it = 0; it < 3; it++) {
    triFrame(x, HL, HR, WA, _pel);
    triFrame(x, SL, SR, WA, _che);
    trunkStops(x, firm);
    legStops(x, HL, KL, AL, TL, -1, firm);
    legStops(x, HR, KR, AR, TR, 1, firm);
    armStops(x, SL, EL, PL, -1, firm);
    armStops(x, SR, ER, PR, 1, firm);
    for (const l of REACH) {
      const a = l[0], b = l[1], lo = l[2], hi = l[3];
      const d = dist(x[a * 3] - x[b * 3], x[a * 3 + 1] - x[b * 3 + 1], x[a * 3 + 2] - x[b * 3 + 2]);
      if (d < lo) rod(x, a, b, lo, 0.2); else if (d > hi) rod(x, a, b, hi, 0.2);
    }
    for (const l of RODS) rod(x, l[0], l[1], l[2], 0);
  }
  // Limp legs fall apart, until the body lies there.
  if (t > 0.3 && (r.down < 0 || t - r.down < 0.15)) for (const l of SPLAY) {
    const a = l[0] * 3, b = l[1] * 3;
    if (dist(x[a] - x[b], x[a + 1] - x[b + 1], x[a + 2] - x[b + 2]) < l[2] * r.splay) rod(x, l[0], l[1], l[2] * r.splay, 4);
  }
  if (r.down < 0) unmoved(r); // on the floor its reactions go into the floor
  // A dead body does not lift itself: with a leg folded under it, joint stops that disagree would push it up.
  if (r.down >= 0 && t - r.down > 0.2) for (let a = 0; a <= HD; a++) x[a * 3 + 1] = Math.min(x[a * 3 + 1], p[a * 3 + 1] + LIFT);
  let touch = 0;
  for (let a = 0; a < POINTS; a++) {
    if (r.gone & (1 << a)) continue;
    const rad = a > SR ? RADIUS[a] : Math.min(r.low[a], a <= HR ? thick(_pel[1], 0.095, r.seat, 0.15) : a === WA ? thick(_che[1], 0.12, r.waist, r.front)
      : thick(_che[1], 0.095, r.back, r.front));
    if (floor(r, a, rad)) touch |= 1 << a;
    walls(r, a, solid);
  }
  if (!(r.gone & (1 << HD))) { // crown of the helmet
    neckOf(x, _n);
    const s = HEAD_TOP / HEAD_C;
    const y = _n[1] + (x[HD * 3 + 1] - _n[1]) * s;
    if (y < 0.07) x[HD * 3 + 1] += Math.min(0.02, (0.07 - y) / s);
  }
  r.feet = (touch & ((1 << AL) | (1 << TL) | (1 << KL) | (1 << AR) | (1 << TR) | (1 << KR))) !== 0;
  let after = 0;
  for (let a = 0; a < POINTS; a++) {
    const A = a * 3;
    for (let k = 0; k < 3; k++) v[A + k] = (x[A + k] - p[A + k]) / STEP;
    if ((touch & (1 << a)) && v[A + 1] > 0.25) v[A + 1] = 0.25; // flesh does not bounce
    after += MASS[a] * (v[A] * v[A] + v[A + 1] * v[A + 1] + v[A + 2] * v[A + 2]);
  }
  // Joints, floor and walls only ever take energy out. Where their corrections disagree they would add some.
  const keep = Math.min(1, Math.sqrt((before + SLACK) / Math.max(after, 1e-9))) * (1 - 0.35 * STEP);
  // A limp body on the floor has nothing to move it: what is left of the motion dies within a second.
  // Parts still in the air may sink at a walking pace, so that no arm or leg stops halfway.
  const most = r.down < 0 ? 12 : Math.max(0.05, 7 * Math.exp(-(t - r.down) / 0.24));
  let fast = 0;
  for (let a = 0; a < POINTS; a++) {
    const A = a * 3;
    const s = dist(v[A], v[A + 1], v[A + 2]) * keep;
    const room = x[A + 1] > RADIUS[a] + 0.05 && v[A + 1] < 0 ? Math.max(most, 1.1) : most;
    const k = s > room ? (keep * room) / s : keep;
    v[A] *= k; v[A + 1] *= k; v[A + 2] *= k;
    if (s > room && r.down >= 0) for (let c = 0; c < 3; c++) x[A + c] = p[A + c] + v[A + c] * STEP; // corrections move it no faster either
    fast = Math.max(fast, Math.min(s, room));
  }
  // Flesh and cloth resist: each part is dragged along by the one it hangs on.
  const drag = 9 * STEP;
  for (let a = POINTS - 1; a >= 0; a--) {
    const b = PARENT[a];
    if (b < 0) continue;
    const wb = MASS[a] / (MASS[a] + MASS[b]);
    for (let k = 0; k < 3; k++) {
      const d = (v[a * 3 + k] - v[b * 3 + k]) * drag;
      v[a * 3 + k] -= d * (1 - wb); v[b * 3 + k] += d * wb;
    }
  }
  r.t = t + STEP;
  if (r.landed < 0 && x[WA * 3 + 1] < 0.34 + bed && (x[SL * 3 + 1] + x[SR * 3 + 1]) / 2 < 0.42 + bed) r.landed = r.t;
  const low = (x[1] + x[4]) / 2 < 0.27 + bed && !tip;
  if (r.down < 0 && low) r.down = r.t;
  if (r.down >= 0 && !low && r.t < 2) r.down = Math.max(r.down, r.t - 0.35); // knocked up again, or still to topple
  r.still = fast < 0.14 ? r.still + STEP : 0;
  if ((r.t > 0.7 && r.still > 0.12 && !tip) || r.t > LONGEST) {
    r.atRest = true;
    if (r.landed < 0) r.landed = r.t; // propped up between walls: this is as low as it gets
  }
  // A limp head rolls onto a cheek or an ear.
  const flat = _che[1];
  const want = r.headSide * (flat < -0.35 ? 1.25 : 0.55);
  if (r.t > 0.12) r.headYaw += (want - r.headYaw) * (1 - Math.exp(-(r.landed >= 0 ? 6 : 2.5) * STEP));
}

/** Runs the fall up to `age` seconds after death. */
export function advance(r, age, solid) {
  while (!r.atRest && r.t < age - 1e-9) step(r, solid);
}

/** Reads the points off a posed skeleton. `ox`, `oz` is where the corpse group stands. */
export function startFrom(r, bones, ox, oz) {
  const at = (a, bone, y = 0, x = 0) => {
    _m.set(x, y, 0).applyMatrix4(bones[bone].matrixWorld);
    r.x[a * 3] = _m.x - ox; r.x[a * 3 + 1] = _m.y; r.x[a * 3 + 2] = _m.z - oz;
  };
  at(HL, B_THIGH_L); at(HR, B_THIGH_R); at(WA, B_CHEST); at(SL, B_UARM_L); at(SR, B_UARM_R); at(HD, B_HEAD, HEAD_C);
  at(EL, B_FARM_L); at(PL, B_FARM_L, -FARM); at(ER, B_FARM_R); at(PR, B_FARM_R, -FARM);
  at(KL, B_SHIN_L); at(AL, B_FOOT_L); at(TL, B_FOOT_L, -ANKLE_H, 0.18); at(KR, B_SHIN_R); at(AR, B_FOOT_R); at(TR, B_FOOT_R, -ANKLE_H, 0.18);
  r.ox = ox; r.oz = oz;
  for (let a = 0; a <= SR; a++) r.low[a] = Math.max(0.1, r.x[a * 3 + 1]); // someone shot while lying does not rise onto their armour
  r.v.fill(0);
  r.toneLeg = 0.13; r.toneTrunk = 0.22;
  r.t = 0; r.still = 0; r.atRest = false; r.landed = r.down = -1; r.gone = 0; r.feet = false; r.pushX = r.pushZ = r.kneeL = r.kneeR = r.headYaw = 0;
  for (let i = 0; i < TONE.length; i++) {
    const a = TONE[i][0] * 3, b = TONE[i][1] * 3;
    r.rest[i] = dist(r.x[a] - r.x[b], r.x[a + 1] - r.x[b + 1], r.x[a + 2] - r.x[b + 2]);
  }
}

/** Adds to the speed of point `a`. */
export function push(r, a, vx, vy, vz) { r.v[a * 3] += vx; r.v[a * 3 + 1] += vy; r.v[a * 3 + 2] += vz; }

function limb(bone, x, a, b, fx, fy, fz) {
  const A = a * 3, B = b * 3;
  setBoneYX(bone, x[A] / L, x[A + 1] / L, x[A + 2] / L, x[A] - x[B], x[A + 1] - x[B + 1], x[A + 2] - x[B + 2], fx, fy, fz);
}
/** Places the 13 bones (parent space: body units around the corpse group). */
export function poseBones(r, bones) {
  const x = r.x;
  triFrame(x, HL, HR, WA, _pel);
  triFrame(x, SL, SR, WA, _che);
  const P = _pel, C = _che;
  setBoneXY(bones[B_PELVIS], (x[0] + x[3]) / 2 / L, (x[1] + x[4]) / 2 / L, (x[2] + x[5]) / 2 / L, P[0], P[1], P[2], P[3], P[4], P[5]);
  setBoneXY(bones[B_CHEST], x[WA * 3] / L, x[WA * 3 + 1] / L, x[WA * 3 + 2] / L, C[0], C[1], C[2], C[3], C[4], C[5]);
  neckOf(x, _n);
  const cy = Math.cos(r.headYaw), sy = Math.sin(r.headYaw);
  setBoneYX(bones[B_HEAD], _n[0] / L, _n[1] / L, _n[2] / L, x[HD * 3] - _n[0], x[HD * 3 + 1] - _n[1], x[HD * 3 + 2] - _n[2],
    C[0] * cy + C[6] * sy, C[1] * cy + C[7] * sy, C[2] * cy + C[8] * sy);
  for (let s = 0; s < 2; s++) {
    const side = s ? 1 : -1;
    const h = s ? HR : HL, k = s ? KR : KL, a = s ? AR : AL, t = s ? TR : TL;
    // knee cap: the way the knee bends, or with a straight leg the way the toes point
    const H = h * 3, K = k * 3, A = a * 3, T = t * 3;
    const ux = x[H] - x[A], uy = x[H + 1] - x[A + 1], uz = x[H + 2] - x[A + 2];
    const u2 = ux * ux + uy * uy + uz * uz || 1;
    const q = ((x[K] - x[A]) * ux + (x[K + 1] - x[A + 1]) * uy + (x[K + 2] - x[A + 2]) * uz) / u2;
    let bx = x[K] - x[A] - ux * q, by = x[K + 1] - x[A + 1] - uy * q, bz = x[K + 2] - x[A + 2] - uz * q;
    const w = smooth01((dist(bx, by, bz) - 0.02) / 0.08) * 6;
    bx = bx * w + (x[T] - x[A]) + P[0] * 0.1; by = by * w + (x[T + 1] - x[A + 1]) + P[1] * 0.1; bz = bz * w + (x[T + 2] - x[A + 2]) + P[2] * 0.1;
    limb(bones[s ? B_THIGH_R : B_THIGH_L], x, h, k, bx, by, bz);
    limb(bones[s ? B_SHIN_R : B_SHIN_L], x, k, a, bx, by, bz);
    // the toe point is the tip of the sole: turn back to the direction of the foot itself
    let dx = x[T] - x[A], dy = x[T + 1] - x[A + 1], dz = x[T + 2] - x[A + 2];
    const dl = dist(dx, dy, dz) || 1; dx /= dl; dy /= dl; dz /= dl;
    let sx = x[K] - x[A], sy2 = x[K + 1] - x[A + 1], sz = x[K + 2] - x[A + 2];
    const sd = sx * dx + sy2 * dy + sz * dz; sx -= sd * dx; sy2 -= sd * dy; sz -= sd * dz;
    const sl = dist(sx, sy2, sz) || 1; sx /= sl; sy2 /= sl; sz /= sl;
    setBoneXY(bones[s ? B_FOOT_R : B_FOOT_L], x[A] / L, x[A + 1] / L, x[A + 2] / L,
      dx * 0.18 + sx * ANKLE_H, dy * 0.18 + sy2 * ANKLE_H, dz * 0.18 + sz * ANKLE_H, x[K] - x[A], x[K + 1] - x[A + 1], x[K + 2] - x[A + 2]);
    limb(bones[s ? B_UARM_R : B_UARM_L], x, s ? SR : SL, s ? ER : EL, C[0], C[1], C[2]);
    limb(bones[s ? B_FARM_R : B_FARM_L], x, s ? ER : EL, s ? PR : PL, C[0] - side * C[6] * 0.2, C[1] - side * C[7] * 0.2, C[2] - side * C[8] * 0.2);
  }
  const w = 1 - smooth01(r.t / BLEND);
  if (w > 0) for (let b = 0; b < N_BONES; b++) bones[b].quaternion.premultiply(_q.identity().slerp(r.roll[b], w));
}
/** Remembers how each live bone was rolled, so that nothing twists in the first picture after death. */
export function keepRoll(r, bones, live) {
  for (const q of r.roll) q.identity();
  poseBones(r, bones);
  for (let b = 0; b < N_BONES; b++) {
    live[b].getWorldQuaternion(_q);
    r.roll[b].copy(_q).multiply(_qi.copy(bones[b].quaternion).invert());
  }
}
export const PT = { HL, HR, WA, SL, SR, HD, EL, PL, ER, PR, KL, AL, TL, KR, AR, TR };
