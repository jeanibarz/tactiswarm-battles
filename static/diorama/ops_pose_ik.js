/**
 * Zero-allocation pose solver, two-bone IK, orthonormal torso framing,
 * body-to-world transform and world-planted foot gait (DOM-free).
 */
import * as THREE from '../vendor/three.module.min.js';
import {
  BODY_SCALE, THIGH, SHIN, HIP_W, SPINE, SHOULDER_Y, SHOULDER_W, NECK_Y, HEAD_TOP,
  UARM, FARM, H_STAND, STANCE_REACH,
  B_PELVIS, B_CHEST, B_HEAD, B_THIGH_L, B_SHIN_L, B_FOOT_L,
  B_THIGH_R, B_SHIN_R, B_FOOT_R, B_UARM_L, B_FARM_L, B_UARM_R, B_FARM_R,
  ROLE_FOOT_HALF_W, ROLE_FOOT_STAGGER,
  clamp, lerp, smooth01, idHash,
} from './ops_constants.js?v=4';
import { _m4, _p } from './ops_gear.js?v=10';

export const _qEv = new THREE.Quaternion();
export const _qYaw = new THREE.Quaternion();
export const _evAxis = new THREE.Vector3();
export const _evAnchor = new Float64Array(3);
export function bodyToWorld(rig, bx, by, bz, ax, az, out) {
  _p.set(bx * BODY_SCALE, by * BODY_SCALE, bz * BODY_SCALE).applyQuaternion(rig.body.quaternion);
  out[0] = ax + rig.body.position.x + _p.x;
  out[1] = rig.body.position.y + _p.y;
  out[2] = az + rig.body.position.z + _p.z;
}
export const _evPiv = new THREE.Vector3();

// ---------------- Pose solver (no allocation: module-level scratch) ----------------
export const _vx = new THREE.Vector3();
export const _vy = new THREE.Vector3();
export const _vz = new THREE.Vector3();
export const _hit = { ang: NaN, kind: 0, weapon: -1, dist: 6.0 };
export const _killEv = {
  found: false,
  weapon: -1,
  isHe: false,
  isHeadshot: false,
  isFlank: false,
  isMelee: false,
  isBackstab: false,
  helmetBreak: false,
  killerId: -1,
};
export const _corpsePalms = new Float64Array(6);
export const _corpseToes = new Float64Array(6);
export const _cLowX = new Float64Array(9);
export const _cLowG = new Float64Array(9);
export const _cUpX = new Float64Array(10);
export const _cUpG = new Float64Array(10);
export function pushContactPoint(xs, gs, i, cY, sY, cT, sT, pad, px, py, pz) {
  const rx = cY * px + sY * pz;
  xs[i] = BODY_SCALE * (cT * rx + sT * py);
  gs[i] = BODY_SCALE * (-sT * rx + cT * py) - pad;
  return i + 1;
}
export const _agById = new Array(32).fill(null);

// Edge-triggered shoulder-PTT radio-key gesture (the palm in front of the box that pttSeat in ops_torso.js places).
export const PTT_DUR = 0.56;
export const PTT_COOLDOWN = 1.2;
export const PTT_LOCAL_X = 0.156;
export const PTT_LOCAL_Y = 0.278;
export const PTT_LOCAL_Z = -0.115;
export const _pttEntry = new Array(32).fill(null);
export const _pttSeen = new Uint8Array(32);

// Smooth envelope (0..1): raise 0..0.14 s, hold 0.14..0.38 s, return 0.38..0.56 s.
export function evalPttEnvelope(pttT) {
  if (!(pttT >= 0) || pttT >= PTT_DUR) return 0;
  if (pttT < 0.14) return smooth01(pttT / 0.14);
  if (pttT <= 0.38) return 1;
  return 1 - smooth01((pttT - 0.38) / (PTT_DUR - 0.38));
}

// Keep the highest positive-ttl radio callout per valid integer agent id (0..31).
export function collectPttCallouts(frame, out) {
  out.fill(null);
  const callouts = frame && frame.radio_callouts;
  if (!Array.isArray(callouts)) return;
  for (let i = 0; i < callouts.length; i++) {
    const co = callouts[i];
    if (!co) continue;
    const ttl = Number(co.ttl);
    if (!(ttl > 0)) continue;
    const rawId = co.agent_id;
    if (typeof rawId !== 'number' || !Number.isInteger(rawId) || rawId < 0 || rawId >= 32) continue;
    const prev = out[rawId];
    if (!prev || ttl > Number(prev.ttl)) out[rawId] = co;
  }
}

// Edge-trigger on new (code, label) onset or ttl jumping up; always updates seen snapshot so
// changes arriving during cooldown or an in-flight envelope cannot fire late while decaying.
export function stepPttState(m, co, allowTrigger) {
  if (!co) {
    // Clearing the seen callout leaves m.pttT (and m.pttCd) untouched so an active gesture
    // finishes its 0.56 s envelope smoothly if the callout expires or drops out mid-play.
    m.pttHas = false;
    m.pttCode = -1;
    m.pttLabel = '';
    m.pttTtl = 0;
    return false;
  }
  const code = (co.code === undefined || co.code === null) ? -1 : (co.code | 0);
  const label = (co.label === undefined || co.label === null) ? '' : String(co.label);
  const ttl = Number(co.ttl);
  const isFresh = !m.pttHas || code !== m.pttCode || label !== m.pttLabel || ttl > m.pttTtl;
  m.pttHas = true;
  m.pttCode = code;
  m.pttLabel = label;
  m.pttTtl = ttl;
  if (allowTrigger && isFresh && m.pttCd <= 0 && !(m.pttT >= 0 && m.pttT < PTT_DUR)) {
    m.pttT = 0;
    m.pttCd = PTT_COOLDOWN;
    return true;
  }
  return false;
}

export function setBoneYX(obj, px, py, pz, yx, yy, yz, hx, hy, hz) {
  _vy.set(yx, yy, yz).normalize();
  _vx.set(hx, hy, hz);
  _vz.crossVectors(_vx, _vy);
  if (_vz.lengthSq() < 1e-8) _vz.set(_vy.y, -_vy.x, 0.0001).cross(_vy);
  _vz.normalize();
  _vx.crossVectors(_vy, _vz);
  _m4.makeBasis(_vx, _vy, _vz);
  obj.quaternion.setFromRotationMatrix(_m4);
  obj.position.set(px, py, pz);
}

// Places `obj` at p with its +X axis exactly along x and its +Y axis as close to the hint as possible.
export function setBoneXY(obj, px, py, pz, xx, xy, xz, hx, hy, hz) {
  _vx.set(xx, xy, xz).normalize();
  _vy.set(hx, hy, hz);
  _vz.crossVectors(_vx, _vy);
  if (_vz.lengthSq() < 1e-8) _vz.set(0, 0, 1);
  _vz.normalize();
  _vy.crossVectors(_vz, _vx);
  _m4.makeBasis(_vx, _vy, _vz);
  obj.quaternion.setFromRotationMatrix(_m4);
  obj.position.set(px, py, pz);
}

// Orthonormal frame from yaw (about +Y, turning +X toward +Z), forward pitch and roll to the right.
// Writes forward, up, right into `out` (9 numbers).
export const _frPelvis = new Float64Array(9);
export const _frChest = new Float64Array(9);
export const _frHead = new Float64Array(9);
export function frame(out, yaw, pitch, roll) {
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  const cr = Math.cos(roll);
  const sr = Math.sin(roll);
  // pitch about Z, then roll about the pitched forward axis
  const fx = cp, fy = -sp;
  const ux = sp * cr, uy = cp * cr, uz = sr;
  const rx = -sp * sr, ry = -cp * sr, rz = cr;
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  out[0] = fx * cy; out[1] = fy; out[2] = fx * sy;
  out[3] = ux * cy - uz * sy; out[4] = uy; out[5] = ux * sy + uz * cy;
  out[6] = rx * cy - rz * sy; out[7] = ry; out[8] = rx * sy + rz * cy;
}

// Two-bone IK. Root a, target t, segment lengths l1 / l2, pole hint h (where the middle joint
// bends toward). Writes the middle joint into _ik[0..2] and the reachable end into _ik[3..5];
// _ik[6] is how far the target was out of reach.
export const _ik = new Float64Array(7);
export function ik2(ax, ay, az, tx, ty, tz, l1, l2, hx, hy, hz) {
  let dx = tx - ax;
  let dy = ty - ay;
  let dz = tz - az;
  let d = Math.hypot(dx, dy, dz);
  if (d < 1e-5) {
    dx = 0; dy = -1; dz = 0; d = 1e-5;
  } else {
    const inv = 1 / d;
    dx *= inv; dy *= inv; dz *= inv;
  }
  const dc = clamp(d, Math.abs(l1 - l2) + 0.03, (l1 + l2) * 0.998);
  const along = (l1 * l1 - l2 * l2 + dc * dc) / (2 * dc);
  const h = Math.sqrt(Math.max(0, l1 * l1 - along * along));
  const dot = hx * dx + hy * dy + hz * dz;
  let px = hx - dot * dx;
  let py = hy - dot * dy;
  let pz = hz - dot * dz;
  let pl = Math.hypot(px, py, pz);
  if (pl < 1e-5) {
    px = dy; py = -dx; pz = 0; pl = Math.hypot(px, py) || 1;
  }
  const k = h / pl;
  _ik[0] = ax + dx * along + px * k;
  _ik[1] = ay + dy * along + py * k;
  _ik[2] = az + dz * along + pz * k;
  _ik[3] = ax + dx * dc;
  _ik[4] = ay + dy * dc;
  _ik[5] = az + dz * dc;
  _ik[6] = Math.max(0, d - dc);
}

/**
 * Pose inputs, all in the body frame. `applyPose` reads them and places the 13 bones.
 * Torso: pelvis position + yaw/pitch/roll, chest and head yaw/pitch/roll (absolute).
 * Limbs: ankle and palm targets, toe direction, knee and elbow poles.
 */
export function makePose() {
  return {
    px: 0, py: H_STAND, pz: 0, pYaw: 0, pPitch: 0, pRoll: 0,
    cYaw: 0, cPitch: 0, cRoll: 0, hYaw: 0, hPitch: 0, hRoll: 0,
    // feet: [L, R] x (ankle xyz, toe dir xyz, knee pole xyz)
    foot: new Float64Array(18),
    // hands: [L, R] x (palm xyz, elbow pole xyz)
    hand: new Float64Array(12),
    // outputs of solveTorso
    hip: new Float64Array(6), shoulder: new Float64Array(6), chest: new Float64Array(3), neck: new Float64Array(3),
    headTop: 0,
  };
}

// Torso joints from the torso angles (needed before the hand targets can be chosen).
export function solveTorso(P) {
  frame(_frPelvis, P.pYaw, P.pPitch, P.pRoll);
  frame(_frChest, P.cYaw, P.cPitch, P.cRoll);
  frame(_frHead, P.hYaw, P.hPitch, P.hRoll);
  const f = _frPelvis;
  for (let s = 0; s < 2; s++) {
    const w = s ? HIP_W : -HIP_W;
    P.hip[s * 3] = P.px + f[6] * w;
    P.hip[s * 3 + 1] = P.py + f[7] * w;
    P.hip[s * 3 + 2] = P.pz + f[8] * w;
  }
  const cx = P.px + f[3] * SPINE;
  const cy = P.py + f[4] * SPINE;
  const cz = P.pz + f[5] * SPINE;
  P.chest[0] = cx; P.chest[1] = cy; P.chest[2] = cz;
  const c = _frChest;
  for (let s = 0; s < 2; s++) {
    const w = s ? SHOULDER_W : -SHOULDER_W;
    P.shoulder[s * 3] = cx + c[3] * SHOULDER_Y + c[6] * w;
    P.shoulder[s * 3 + 1] = cy + c[4] * SHOULDER_Y + c[7] * w;
    P.shoulder[s * 3 + 2] = cz + c[5] * SHOULDER_Y + c[8] * w;
  }
  P.neck[0] = cx + c[3] * NECK_Y;
  P.neck[1] = cy + c[4] * NECK_Y;
  P.neck[2] = cz + c[5] * NECK_Y;
  P.headTop = P.neck[1] + _frHead[4] * HEAD_TOP;
}

// Optional per-frame weapon-aligned forearm/wrist roll hint (zero-alloc; default weight 0 leaves corpses unchanged)
export const _farmHint = new Float64Array(8);

// Places every bone. Call after solveTorso and after the limb targets are set.
export function applyPose(bones, P) {
  const f = _frPelvis;
  const c = _frChest;
  const h = _frHead;
  setBoneXY(bones[B_PELVIS], P.px, P.py, P.pz, f[0], f[1], f[2], f[3], f[4], f[5]);
  setBoneXY(bones[B_CHEST], P.chest[0], P.chest[1], P.chest[2], c[0], c[1], c[2], c[3], c[4], c[5]);
  setBoneXY(bones[B_HEAD], P.neck[0], P.neck[1], P.neck[2], h[0], h[1], h[2], h[3], h[4], h[5]);
  for (let s = 0; s < 2; s++) {
    const o = s * 9;
    const hx = P.hip[s * 3], hy = P.hip[s * 3 + 1], hz = P.hip[s * 3 + 2];
    const kx = P.foot[o + 6], ky = P.foot[o + 7], kz = P.foot[o + 8];
    ik2(hx, hy, hz, P.foot[o], P.foot[o + 1], P.foot[o + 2], THIGH, SHIN, kx, ky, kz);
    const jx = _ik[0], jy = _ik[1], jz = _ik[2];
    const ex = _ik[3], ey = _ik[4], ez = _ik[5];
    setBoneYX(bones[s ? B_THIGH_R : B_THIGH_L], hx, hy, hz, hx - jx, hy - jy, hz - jz, kx, ky, kz);
    setBoneYX(bones[s ? B_SHIN_R : B_SHIN_L], jx, jy, jz, jx - ex, jy - ey, jz - ez, kx, ky, kz);
    // foot: toe direction, sole away from the shin
    setBoneXY(bones[s ? B_FOOT_R : B_FOOT_L], ex, ey, ez, P.foot[o + 3], P.foot[o + 4], P.foot[o + 5], jx - ex, jy - ey, jz - ez);
  }
  for (let s = 0; s < 2; s++) {
    const o = s * 6;
    const sx = P.shoulder[s * 3], sy = P.shoulder[s * 3 + 1], sz = P.shoulder[s * 3 + 2];
    ik2(sx, sy, sz, P.hand[o], P.hand[o + 1], P.hand[o + 2], UARM, FARM, P.hand[o + 3], P.hand[o + 4], P.hand[o + 5]);
    const jx = _ik[0], jy = _ik[1], jz = _ik[2];
    setBoneYX(bones[s ? B_UARM_R : B_UARM_L], sx, sy, sz, sx - jx, sy - jy, sz - jz, c[0], c[1], c[2]);
    const ho = s * 4;
    const hw = _farmHint[ho + 3];
    const xh = hw > 0 ? lerp(c[0], _farmHint[ho], hw) : c[0];
    const yh = hw > 0 ? lerp(c[1], _farmHint[ho + 1], hw) : c[1];
    const zh = hw > 0 ? lerp(c[2], _farmHint[ho + 2], hw) : c[2];
    setBoneYX(bones[s ? B_FARM_R : B_FARM_L], jx, jy, jz, jx - _ik[3], jy - _ik[4], jz - _ik[5], xh, yh, zh);
  }
}


// ---- gait: world-planted feet
// A foot is either planted (fixed in the world, so it cannot slide) or in the air on its way
// to where the body will need it. While moving, a cycle phase schedules the swings; the
// faster the operator, the shorter the ground contact (a run has flight phases). Standing
// still, a foot steps back under the hip only when it has drifted away from its rest spot.
export function footRest(m, s, kneel, wx, wz, out, absLat = 0, role = 1, aid = 0, leanW = 0, crouchW = 0, brakeW = 0) {
  const cl = Math.cos(m.legYaw);
  const sl = Math.sin(m.legYaw);
  // kneel: support (left) foot forward, trigger-side (right) knee down with the foot behind
  const still = 1 - clamp(m.speed / 0.6, 0, 1);
  const standStill = (1 - kneel) * still;
  const rIdx = clamp(role | 0, 0, 2);
  const roleHalfW = standStill > 0 ? (ROLE_FOOT_HALF_W[rIdx] + (idHash(aid, 1) - 0.5) * 0.01) * standStill : 0;
  const roleStag = standStill > 0 ? (ROLE_FOOT_STAGGER[rIdx] + (idHash(aid, 2) - 0.5) * 0.014) * standStill : 0;
  const lStand = leanW * standStill;
  const lKneel = leanW * kneel * still;
  const lMove = leanW * (1 - still);
  const brPlant = brakeW * (1 - kneel);
  const crouchMove = crouchW * (1 - kneel) * (1 - still);
  const fwd = kneel * (s ? -0.37 : 0.27) + standStill * (s ? -0.085 : 0.075) + (s ? -roleStag : roleStag)
    + 0.035 * (s ? 1 : -1) * lStand + 0.010 * Math.abs(lStand)
    + (s === 0 ? 0.03 * Math.abs(lKneel) : 0)
    + brPlant * (s ? -0.10 : 0.22);
  const side = (s ? 1 : -1) * (
    0.12 + roleHalfW - 0.025 * clamp(m.speed / 5, 0, 1)
    + 0.045 * Math.abs(lStand) + 0.055 * Math.abs(lKneel) + 0.035 * Math.abs(lMove)
    + 0.045 * absLat * (1 - kneel) + 0.045 * crouchMove + 0.055 * brPlant
  ) + lStand * 0.085 + lKneel * 0.095 + lMove * 0.055;
  out[0] = wx + cl * fwd - sl * side;
  out[1] = wz + sl * fwd + cl * side;
}
const _rest = new Float64Array(2);
export function plantFeet(m, kneel, wx, wz, absLat = 0, role = 1, aid = 0, leanW = 0, crouchW = 0, brakeW = 0) {
  for (let s = 0; s < 2; s++) {
    footRest(m, s, kneel, wx, wz, _rest, absLat, role, aid, leanW, crouchW, brakeW);
    m.ftx[s] = _rest[0];
    m.ftz[s] = _rest[1];
    m.fty[s] = 0;
    m.fmode[s] = 0;
    m.froll[s] = 0;
    m.fsw[s] = 0;
    m.fswW[s] = 0;
  }
  m.pelDrop = 0;
}
// How people move, by speed in m/s: gait cycles (two steps) a second, and the metres one foot stays on the ground under the
// body. From 2.5 to 3.6 m/s these are the means of 115 runners (Front. Physiol. 2022, 1044363: 279, 250 and 228 ms on the
// ground, 92, 111 and 122 ms in the air); 4.5 continues that trend (2.9 steps a second, 200 ms on the ground, 145 in the air;
// the formulas of Malisoux and others 2023 give 3.0, 182 to 195 and 133 to 146).
// Near a sprint, field players take 4 steps a second (J. Hum. Kinet. 49, 65). The leg reaches STANCE_REACH in a walk.
const WALK_CONTACT = STANCE_REACH * BODY_SCALE;
const GAIT = [
  [0.3, 0.62, WALK_CONTACT], [0.8, 0.80, WALK_CONTACT], [1.5, 1.0, WALK_CONTACT], [2.5, 1.35, 0.70], [3.06, 1.385, 0.765],
  [3.6, 1.43, 0.82], [4.5, 1.45, 0.90], [5.5, 1.62, 0.90], [6.5, 1.87, WALK_CONTACT], [7.2, 2.0, WALK_CONTACT], [10, 2.3, WALK_CONTACT],
];
function gaitAt(speed, column) {
  for (let i = 1; i < GAIT.length; i++) {
    const a = GAIT[i - 1], b = GAIT[i];
    if (speed <= b[0]) return lerp(a[column], b[column], clamp((speed - a[0]) / (b[0] - a[0]), 0, 1));
  }
  return GAIT[GAIT.length - 1][column];
}
export const gaitCadence = (speed) => gaitAt(speed, 1);
const DUTY_MIN = 0.19; // least share of the cycle one foot is on the ground
export function stepGait(m, kneel, wx, wz, dt, kFast, absLat = 0, role = 1, aid = 0, leanW = 0, crouchW = 0, brakeW = 0) {
  const sp = m.speed;
  const moving = sp > 0.3;
  // Shorter, quicker steps when crouched, going backward or sideways, and behind a shield
  const quick = 1 + 0.35 * m.backW + 0.35 * absLat * (1 - m.backW) * (1 - crouchW) + 0.42 * crouchW + 0.14 * m.shieldK;
  const cyc = gaitCadence(sp) * quick;
  const stride = sp / cyc;
  const duty = clamp(gaitAt(sp, 2) / Math.max(stride, 1e-3), DUTY_MIN, 0.62);
  m.gduty = duty;
  let vxn = 0;
  let vzn = 0;
  if (moving) {
    vxn = m.vx / sp;
    vzn = m.vz / sp;
    m.gph = (m.gph + cyc * dt) % 1;
  }
  for (let s = 0; s < 2; s++) {
    footRest(m, s, kneel, wx, wz, _rest, absLat, role, aid, leanW, crouchW, brakeW);
    let mode = m.fmode[s];
    if (moving) {
      const q = (m.gph + (s ? 0.5 : 0)) % 1;
      // A foot that has just left the ground holds its swing if the duty factor then creeps up past
      // its phase (the speed ripples when positions arrive 20 times a second): no second toe-off.
      // Only early in the swing, so a phase that wraps past the end of a swing still lands.
      const held = mode === 1 && q < duty && q >= duty - 0.1 && m.fsw[s] < 0.5;
      if (q >= duty || held) {
        // swing progress never runs backward within one swing, for the same reason
        const sw = mode === 1 ? Math.max(m.fsw[s], held ? 0 : (q - duty) / (1 - duty)) : (q - duty) / (1 - duty);
        m.fsw[s] = sw;
        if (mode !== 1) {
          mode = 1;
          m.fsx[s] = m.ftx[s] - wx; // a gait swing starts from here, seen from the body: the leg travels with it
          m.fsz[s] = m.ftz[s] - wz;
          m.fs0[s] = Math.min(sw, 0.8);
        }
        const u = clamp((sw - m.fs0[s]) / (1 - m.fs0[s]), 0, 1);
        // Touch down a little ahead of the hip. A cubic path: the foot first falls behind the body, so it does
        // not snap forward, and reaches only a little past its landing spot (further out, the leg would be too short to come down).
        const lead = ((sp * duty) / cyc) * 0.42;
        const air = (1 - duty) / cyc;
        const u2 = u * u, u3 = u2 * u;
        const h0 = 2 * u3 - 3 * u2 + 1, h1 = 1 - h0;
        const push = ((u3 - 2 * u2 + u) * 0.3 + (u3 - u2) * lerp(0.8, 0.1, clamp((sp - 1.5) / 1.5, 0, 1))) * air;
        m.ftx[s] = wx + m.fsx[s] * h0 + (_rest[0] - wx + vxn * lead) * h1 - m.vx * push;
        m.ftz[s] = wz + m.fsz[s] * h0 + (_rest[1] - wz + vzn * lead) * h1 - m.vz * push;
        // The heel comes up behind first and is highest before the foot passes the hip; then the shin swings out low to land.
        const peak = lerp(0.5, 0.36, clamp((sp - 1.5) / 2.5, 0, 1));
        const arc = sw < peak ? Math.sin((Math.PI / 2) * (sw / peak)) : 0.5 + 0.5 * Math.cos(Math.PI * ((sw - peak) / (1 - peak)));
        m.fty[s] = (0.05 + 0.056 * Math.min(sp, 7) * (1 - 0.35 * m.backW) + 0.028 * absLat) * (1 - 0.45 * crouchW) * arc * smooth01(u * 4);
      } else {
        mode = 0;
        m.fsw[s] = 0;
        m.fty[s] += (0 - m.fty[s]) * kFast;
        if (m.fty[s] < 0.018) m.fty[s] = 0;
      }
    } else {
      if (mode === 1) {
        mode = 2;
        m.fsx[s] = m.ftx[s];
        m.fsz[s] = m.ftz[s];
        m.fs0[s] = 0;
      } else if (mode === 0) {
        // one foot at a time, unless this one is far off (a sharp turn on the spot: both pivot)
        const off = Math.hypot(m.ftx[s] - _rest[0], m.ftz[s] - _rest[1]);
        if (off > 0.13 && (m.fmode[1 - s] !== 2 || off > 0.3)) {
          mode = 2;
          m.fsx[s] = m.ftx[s];
          m.fsz[s] = m.ftz[s];
          m.fs0[s] = 0;
        }
      }
      if (mode === 2) {
        const u = Math.min(1, m.fs0[s] + dt / 0.17);
        m.fs0[s] = u;
        const e = smooth01(u);
        m.ftx[s] = lerp(m.fsx[s], _rest[0], e);
        m.ftz[s] = lerp(m.fsz[s], _rest[1], e);
        m.fty[s] = Math.max(m.fty[s] * (1 - kFast), 0.085 * Math.sin(Math.PI * u));
        if (u >= 1) mode = 0;
      } else {
        m.fty[s] += (0 - m.fty[s]) * kFast;
        if (m.fty[s] < 0.018) m.fty[s] = 0;
      }
    }
    m.fmode[s] = mode;
  }
}
