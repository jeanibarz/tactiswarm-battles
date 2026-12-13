/**
 * Operators slice of the 2.5D diorama: operator miniatures, procedural animation,
 * corpses (downed pool), ground decals, see-through silhouettes, constant-pixel HUD
 * bars (OVERLAY_LAYER) and team vision cones.
 *
 * Design notes
 * - Each miniature is ONE skinned mesh (pelvis, chest, head, two-segment arms and legs,
 *   feet; 13 rigid bones) plus a weapon mesh, sharing one per-rig MeshStandardMaterial
 *   patched with a team fresnel rim, an HDR visor glow (vertex attribute `glow`) and a
 *   white hit flash. Uniform objects are created up front so updates never recompile.
 * - Bones are not a hierarchy. Every frame the pose is solved in the body frame (below) and
 *   each bone is placed directly: the torso from a few angles, the limbs by two-bone IK
 *   toward foot and hand targets. Feet are planted in world space and only move during a
 *   swing, so they never slide; both hands follow the weapon.
 * - Postures (stand, kneel, crouch-walk, prone, crawl, dive and get-up) are target sets
 *   blended by smoothed weights, so every transition is continuous.
 * - Team read: helmet/shoulders/visor/arm bands in team colour, Blue = round dome, Red =
 *   crest (grayscale cue), solid vs dashed ground ring, team rim light.
 * - Motion is derived renderer-side from displayed positions, keyed by agent id, and
 *   reset on any discontinuity (rewind, scrub jump, round start, teleport).
 * - Vision cones never stack: they are max-blended (MaxEquation) over the floor, so
 *   overlapping teammates read as one lit area (no stencil, works without post).
 *
 * Body frame: +X forward (aim), +Y up, +Z right. rotation.y = -aim maps +X to
 * (cos aim, 0, sin aim) in world, matching sim aim. "L" is the -Z side (support hand),
 * "R" the +Z side (trigger hand).
 */
import * as THREE from '../vendor/three.module.min.js';
import { PALETTE, HDR, setOverlay } from './common.js?v=9';

const TAU = Math.PI * 2;
const HUD_TOP_PX = 9 + 13 * 0.5; // uOffset.y + uSize.y / 2: top of the bars above the anchor, css px
const BODY_SCALE = 1.1;
const WEAPON_MUZZLE = [0.66, 0.78, 1.17]; // grip-relative, before weapon scale
const WEAPON_BORE_Y = 0.05; // bore axis above the grip, before weapon scale
const WEAPON_SUPPORT = [0.4, 0.37, 0.43]; // support-hand position along the barrel, before weapon scale
const WEAPON_SCALE = 1.08;
const RECOIL_AMP = [1.0, 0.42, 0.78];
// Tunables that depend on the light rig / post owned by other slices.
const RIM_GAIN = 0.9; // team rim (grazing band only), x team colour
const CONE_Y = 0.03;
const CONE_STRENGTH = 0.26; // near-field cone colour (x team colour), max-blended over the floor
const CONE_STRENGTH_XRAY = 0.18;

// Skeleton: bone indices and segment lengths (body units, before BODY_SCALE).
const B_PELVIS = 0;
const B_CHEST = 1;
const B_HEAD = 2;
const B_THIGH_L = 3;
const B_SHIN_L = 4;
const B_FOOT_L = 5;
const B_THIGH_R = 6;
const B_SHIN_R = 7;
const B_FOOT_R = 8;
const B_UARM_L = 9;
const B_FARM_L = 10;
const B_UARM_R = 11;
const B_FARM_R = 12;
const N_BONES = 13;
const THIGH = 0.4;
const SHIN = 0.4;
const ANKLE_H = 0.075; // ankle joint above the sole
const HIP_W = 0.105; // hip joint, half width
const SPINE = 0.19; // hip centre -> chest pivot (waist)
const SHOULDER_Y = 0.29; // chest pivot -> shoulder line
const SHOULDER_W = 0.225;
const NECK_Y = 0.365;
const HEAD_C = 0.15; // neck joint -> head centre
const HEAD_TOP = 0.35; // neck joint -> top of the helmet
const UARM = 0.28;
const FARM = 0.28; // elbow -> palm centre

// Postures (pelvis height above the ground, body units)
const H_STAND = 0.845;
const H_DUCK = 0.6; // crouch-walk
const H_KNEEL = 0.455; // one knee down
const H_PRONE = 0.145;
const PRONE_X = -0.3; // prone pelvis sits this far behind the simulated position (head just ahead of it)
const PRONE_DOWN_S = 0.4; // sim: 8 ticks to drop prone
const PRONE_UP_S = 0.5; // sim: 10 ticks to get back up
const STANCE_REACH = 0.72; // ground distance a planted foot covers under the hip (longer strides fly)

const COL = {
  fatigue: 0x68717e,
  vest: 0x464e59,
  pouch: 0x353b44,
  trousers: 0x565e6a,
  pad: 0x2c3138,
  boots: 0x1f2328,
  gloves: 0x24282e,
  head: 0x8a8079,
  gun: 0x5f6875,
  gunDark: 0x24282e,
  wood: 0x6a4a30,
  steel: 0x6f7884,
  canister: 0xc4cad2,
};

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}
function lerp(a, b, t) {
  return a + (b - a) * t;
}
function smooth01(t) {
  t = clamp(t, 0, 1);
  return t * t * (3 - 2 * t);
}
function wrapPi(a) {
  a = (a + Math.PI) % TAU;
  if (a < 0) a += TAU;
  return a - Math.PI;
}
function approachAngle(cur, target, k) {
  return cur + wrapPi(target - cur) * k;
}

// ---------------- Geometry baking (merged, vertex coloured, skinned, `glow` attribute) ----------------
const _m4 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _yAxis = new THREE.Vector3(0, 1, 0);
const _tmpCol = new THREE.Color();

// Adds `geom` to `list`, rigidly bound to `bone` (the part is authored in that bone's frame).
function part(list, bone, geom, hex, glow, px, py, pz, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) {
  const g = geom; // kept indexed: skinning runs per vertex
  _e.set(rx, ry, rz);
  _q.setFromEuler(_e);
  _p.set(px, py, pz);
  _s.set(sx, sy, sz);
  _m4.compose(_p, _q, _s);
  g.applyMatrix4(_m4);
  list.push({ g, hex, glow, bone });
}

// Tapered cylinder between two points (a -> b), radius ra at a and rb at b.
function limb(list, bone, ax, ay, az, bx, by, bz, ra, rb, hex, seg = 8) {
  _a.set(ax, ay, az);
  _b.set(bx, by, bz);
  const len = _a.distanceTo(_b);
  const g = new THREE.CylinderGeometry(rb, ra, len, seg, 1);
  _b.sub(_a).normalize();
  _q.setFromUnitVectors(_yAxis, _b);
  _p.set((ax + bx) * 0.5, (ay + by) * 0.5, (az + bz) * 0.5);
  _s.set(1, 1, 1);
  _m4.compose(_p, _q, _s);
  g.applyMatrix4(_m4);
  list.push({ g, hex, glow: 0, bone });
}

function bake(list, skinned) {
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
  const glow = new Float32Array(n);
  const skinIndex = skinned ? new Uint16Array(n * 4) : null;
  const skinWeight = skinned ? new Float32Array(n * 4) : null;
  let o = 0;
  for (let i = 0; i < list.length; i++) {
    const { g, hex, glow: gl, bone } = list[i];
    const pa = g.attributes.position;
    const na = g.attributes.normal;
    _tmpCol.setHex(hex); // sRGB hex -> linear working space
    for (let v = 0; v < pa.count; v++) {
      pos[(o + v) * 3] = pa.getX(v);
      pos[(o + v) * 3 + 1] = pa.getY(v);
      pos[(o + v) * 3 + 2] = pa.getZ(v);
      nor[(o + v) * 3] = na.getX(v);
      nor[(o + v) * 3 + 1] = na.getY(v);
      nor[(o + v) * 3 + 2] = na.getZ(v);
      col[(o + v) * 3] = _tmpCol.r;
      col[(o + v) * 3 + 1] = _tmpCol.g;
      col[(o + v) * 3 + 2] = _tmpCol.b;
      glow[o + v] = gl;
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
  out.setAttribute('glow', new THREE.BufferAttribute(glow, 1));
  if (skinned) {
    out.setAttribute('skinIndex', new THREE.BufferAttribute(skinIndex, 4));
    out.setAttribute('skinWeight', new THREE.BufferAttribute(skinWeight, 4));
  }
  out.computeBoundingSphere();
  return out;
}

// Whole body, every part authored in the frame of the bone that carries it (joint at the
// origin, limbs hanging along -Y). team 0/1, role 0 Breacher / 1 Smoker / 2 Scout.
function buildBodyGeometry(team, role, helmet, backShield) {
  const L = [];
  // team 1 = Blue (Counter-Terrorist / Defend), team 0 = Red (Terrorist / Attack)
  const isBlue = team === 1;
  const teamHex = isBlue ? PALETTE.teamBlue : PALETTE.teamRed;
  const teamEdge = isBlue ? PALETTE.teamBlueEdge : PALETTE.teamRedEdge;
  const teamDeep = isBlue ? PALETTE.teamBlueDeep : PALETTE.teamRedDeep;
  const heavy = role === 0;
  const slim = role === 2;
  const bulk = heavy ? 1.1 : slim ? 0.93 : 1.0;

  // ---- pelvis (origin = hip centre)
  part(L, B_PELVIS, new THREE.CapsuleGeometry(0.115, 0.13, 3, 8), COL.trousers, 0, 0, -0.005, 0, Math.PI / 2, 0, 0, 0.95, 1, 1);
  part(L, B_PELVIS, new THREE.CylinderGeometry(0.15, 0.155, 0.075, 10), COL.pouch, 0, 0, 0.085, 0, 0, 0, 0, 0.9, 1, 1.2 * bulk);
  part(L, B_PELVIS, new THREE.CylinderGeometry(0.128, 0.142, 0.13, 10), COL.fatigue, 0, 0, 0.165, 0, 0, 0, 0, 0.86, 1, 1.16 * bulk);
  // belt kit: dump pouch on the left hip, holster on the right thigh line
  part(L, B_PELVIS, new THREE.BoxGeometry(0.11, 0.11, 0.06), COL.pouch, 0, -0.04, 0.05, -0.19 * bulk);
  part(L, B_PELVIS, new THREE.BoxGeometry(0.07, 0.13, 0.05), COL.gunDark, 0, 0.03, -0.02, 0.19 * bulk);

  // ---- chest (origin = waist pivot, shoulders at y = SHOULDER_Y)
  part(L, B_CHEST, new THREE.CapsuleGeometry(0.15, 0.12, 3, 10), COL.fatigue, 0, 0, 0.165, 0, 0, 0, 0, 0.84, 1, 1.3 * bulk);
  part(L, B_CHEST, new THREE.CylinderGeometry(0.17, 0.158, 0.25, 10), COL.vest, 0, 0.005, 0.15, 0, 0, 0, 0, heavy ? 0.98 : 0.9, 1, 1.24 * bulk);
  part(L, B_CHEST, new THREE.BoxGeometry(0.045, 0.2, 0.25 * bulk), COL.pouch, 0, 0.155, 0.17, 0); // front plate
  part(L, B_CHEST, new THREE.BoxGeometry(0.045, 0.2, 0.24 * bulk), COL.pouch, 0, -0.15, 0.175, 0); // back plate
  for (let k = -1; k <= 1; k++) {
    part(L, B_CHEST, new THREE.BoxGeometry(0.06, 0.1, 0.075), COL.pad, 0, 0.19, 0.075, k * 0.09 * bulk);
  }
  // shoulder straps + pads (team colour, top-visible)
  const shR = heavy ? 0.118 : slim ? 0.092 : 0.102;
  for (const sz of [-1, 1]) {
    part(L, B_CHEST, new THREE.BoxGeometry(0.2, 0.035, 0.06), COL.vest, 0, 0, 0.3, sz * 0.105);
    part(L, B_CHEST, new THREE.SphereGeometry(shR, 9, 6), teamHex, 0, -0.005, SHOULDER_Y + 0.03, sz * (SHOULDER_W + 0.012), 0, 0, 0, 1.08, 0.74, 1.05);
  }
  part(L, B_CHEST, new THREE.CylinderGeometry(0.062, 0.075, 0.09, 8), COL.head, 0, 0.005, NECK_Y - 0.035, 0);
  if (heavy) part(L, B_CHEST, new THREE.CylinderGeometry(0.1, 0.105, 0.06, 10), COL.vest, 0, 0.005, NECK_Y - 0.05, 0); // neck guard

  // ---- head (origin = neck joint, centre at y = HEAD_C)
  part(L, B_HEAD, new THREE.SphereGeometry(0.148, 10, 7), COL.head, 0, 0.012, HEAD_C, 0, 0, 0, 0, 1.02, 1.06, 0.96);
  if (helmet) {
    part(L, B_HEAD, new THREE.SphereGeometry(0.182, 12, 7, 0, TAU, 0, Math.PI * 0.58), teamHex, 0, 0, HEAD_C + 0.02, 0, 0, 0, 0, 1.07, 0.98, 1.0);
    if (isBlue) {
      // low rim band keeps the dome round and clean
      part(L, B_HEAD, new THREE.TorusGeometry(0.178, 0.018, 5, 14), teamDeep, 0, 0, HEAD_C + 0.035, 0, Math.PI / 2, 0, 0, 1.07, 1.0, 1);
    } else {
      part(L, B_HEAD, new THREE.BoxGeometry(0.36, 0.085, 0.066), teamEdge, 0, -0.015, HEAD_C + 0.2, 0);
      part(L, B_HEAD, new THREE.BoxGeometry(0.08, 0.07, 0.25), teamDeep, 0, -0.14, HEAD_C + 0.12, 0);
    }
    // ear protection / comms
    for (const sz of [-1, 1]) {
      part(L, B_HEAD, new THREE.CylinderGeometry(0.055, 0.055, 0.05, 8), COL.gunDark, 0, 0, HEAD_C - 0.01, sz * 0.158, Math.PI / 2, 0, 0);
    }
  } else {
    part(L, B_HEAD, new THREE.SphereGeometry(0.162, 10, 6, 0, TAU, 0, Math.PI * 0.44), teamDeep, 0, 0, HEAD_C + 0.025, 0, 0, 0, 0, 1.05, 0.92, 1.0);
    part(L, B_HEAD, new THREE.BoxGeometry(0.13, 0.025, 0.2), teamDeep, 0, 0.17, HEAD_C + 0.07, 0); // cap brim
    if (!isBlue) part(L, B_HEAD, new THREE.BoxGeometry(0.28, 0.05, 0.058), teamEdge, 0, 0, HEAD_C + 0.175, 0);
  }
  // visor / goggles: HDR team glow, wraps the front of the head
  const vg = new THREE.CylinderGeometry(0.158, 0.158, 0.062, 10, 1, true, Math.PI * 0.5 - 0.95, 1.9);
  part(L, B_HEAD, vg, teamEdge, 1, 0.02, HEAD_C + 0.005, 0, 0, 0, 0, 1.0, 1, 1.0);
  part(L, B_HEAD, new THREE.BoxGeometry(0.05, 0.05, 0.11), COL.head, 0, 0.13, HEAD_C - 0.075, 0); // jaw / balaclava

  // ---- legs (thigh origin = hip joint, shin origin = knee, foot origin = ankle)
  for (const side of [0, 1]) {
    const th = side ? B_THIGH_R : B_THIGH_L;
    const sh = side ? B_SHIN_R : B_SHIN_L;
    const ft = side ? B_FOOT_R : B_FOOT_L;
    const sgn = side ? 1 : -1;
    part(L, th, new THREE.SphereGeometry(0.098, 8, 5), COL.trousers, 0, 0, 0, 0);
    limb(L, th, 0, -0.02, 0, 0, -THIGH, 0, 0.098, 0.074, COL.trousers);
    part(L, th, new THREE.BoxGeometry(0.075, 0.12, 0.05), COL.pouch, 0, 0.015, -0.17, sgn * 0.09); // thigh rig
    part(L, sh, new THREE.SphereGeometry(0.077, 7, 4), COL.trousers, 0, 0, 0, 0);
    part(L, sh, new THREE.BoxGeometry(0.06, 0.13, 0.125), COL.pad, 0, 0.055, -0.015, 0); // knee pad
    limb(L, sh, 0, -0.02, 0, 0, -SHIN + 0.09, 0, 0.074, 0.058, COL.trousers);
    limb(L, sh, 0, -SHIN + 0.12, 0, 0, -SHIN, 0, 0.066, 0.064, COL.boots);
    part(L, ft, new THREE.SphereGeometry(0.066, 6, 4), COL.boots, 0, 0, 0, 0);
    part(L, ft, new THREE.BoxGeometry(0.2, 0.078, 0.112), COL.boots, 0, 0.065, -ANKLE_H + 0.039, 0);
    part(L, ft, new THREE.SphereGeometry(0.058, 7, 4), COL.boots, 0, 0.16, -ANKLE_H + 0.042, 0, 0, 0, 0, 1.1, 0.72, 0.96); // toe cap
    part(L, ft, new THREE.BoxGeometry(0.07, 0.03, 0.118), COL.pad, 0, -0.03, -ANKLE_H + 0.015, 0); // heel
  }

  // ---- arms (upper arm origin = shoulder, forearm origin = elbow, palm at y = -FARM)
  for (const side of [0, 1]) {
    const ua = side ? B_UARM_R : B_UARM_L;
    const fa = side ? B_FARM_R : B_FARM_L;
    part(L, ua, new THREE.SphereGeometry(0.076 * bulk, 8, 5), COL.fatigue, 0, 0, 0, 0);
    limb(L, ua, 0, -0.01, 0, 0, -UARM, 0, 0.07 * bulk, 0.058, COL.fatigue);
    limb(L, ua, 0, -0.1, 0, 0, -0.16, 0, 0.076 * bulk, 0.072 * bulk, teamHex); // team arm band
    part(L, fa, new THREE.SphereGeometry(0.06, 7, 4), COL.fatigue, 0, 0, 0, 0);
    part(L, fa, new THREE.BoxGeometry(0.05, 0.09, 0.09), COL.pad, 0, -0.04, -0.01, 0); // elbow pad
    limb(L, fa, 0, -0.01, 0, 0, -FARM + 0.07, 0, 0.058, 0.047, COL.fatigue);
    limb(L, fa, 0, -FARM + 0.08, 0, 0, -FARM + 0.03, 0, 0.05, 0.05, COL.gloves);
    part(L, fa, new THREE.SphereGeometry(0.056, 7, 5), COL.gloves, 0, 0, -FARM, 0, 0, 0, 0, 1.0, 1.15, 0.9);
  }

  // ---- role kit (carried by the chest)
  if (role === 0) {
    // Breacher: slung ballistic shield on the back when it is not deployed, shell loops in front
    if (backShield) {
      part(L, B_CHEST, new THREE.BoxGeometry(0.06, 0.5, 0.42), COL.steel, 0, -0.215, 0.14, 0);
      part(L, B_CHEST, new THREE.BoxGeometry(0.066, 0.075, 0.43), teamHex, 0, -0.217, 0.31, 0);
      part(L, B_CHEST, new THREE.BoxGeometry(0.064, 0.09, 0.2), COL.gunDark, 0, -0.218, 0.2, 0); // view slit
    }
    for (let k = -2; k <= 2; k++) {
      part(L, B_CHEST, new THREE.CylinderGeometry(0.018, 0.018, 0.06, 6), 0xb5482f, 0, 0.19, 0.205, k * 0.045);
    }
  } else if (role === 1) {
    // Smoker: smoke canisters on the chest + a fat canister pack on the back
    for (let k = 0; k < 3; k++) {
      part(L, B_CHEST, new THREE.CylinderGeometry(0.04, 0.04, 0.12, 10), COL.canister, 0, 0.195, 0.2, -0.105 + k * 0.105);
    }
    part(L, B_CHEST, new THREE.CylinderGeometry(0.088, 0.088, 0.31, 10), COL.canister, 0, -0.2, 0.17, 0, Math.PI / 2, 0, 0);
    part(L, B_CHEST, new THREE.CylinderGeometry(0.092, 0.092, 0.05, 10), teamHex, 0, -0.2, 0.17, 0, Math.PI / 2, 0, 0);
    part(L, B_CHEST, new THREE.CylinderGeometry(0.03, 0.03, 0.05, 8), COL.gunDark, 0, -0.2, 0.17, 0.175, Math.PI / 2, 0, 0); // valve
  } else {
    // Scout: small pack, whip antenna with a glowing tip, side optic on the helmet
    part(L, B_CHEST, new THREE.BoxGeometry(0.12, 0.24, 0.26), COL.vest, 0, -0.19, 0.17, 0);
    part(L, B_CHEST, new THREE.BoxGeometry(0.124, 0.05, 0.265), teamHex, 0, -0.19, 0.25, 0);
    limb(L, B_CHEST, -0.21, 0.27, -0.1, -0.27, 0.86, -0.13, 0.014, 0.01, COL.gunDark, 6);
    part(L, B_CHEST, new THREE.SphereGeometry(0.038, 8, 6), teamEdge, 1, -0.27, 0.88, -0.13);
    part(L, B_HEAD, new THREE.BoxGeometry(0.1, 0.06, 0.055), COL.gunDark, 0, 0.1, HEAD_C + 0.1, 0.15);
  }
  return bake(L, true);
}

// Weapons: grip at origin, barrel along +X, butt at about x = -0.24.
// 0 SG (short, fat, pump), 1 AR (mid, mag + optic), 2 DMR (long, big scope, bipod).
function buildWeaponGeometry(w, team) {
  const L = [];
  const glint = team === 1 ? PALETTE.teamBlueEdge : PALETTE.teamRedEdge;
  const P = (geom, hex, glow, px, py, pz, rx, ry, rz) => part(L, 0, geom, hex, glow, px, py, pz, rx, ry, rz);
  // pistol grip + trigger guard (all three)
  P(new THREE.BoxGeometry(0.05, 0.11, 0.045), COL.gunDark, 0, -0.01, -0.045, 0, 0, 0, 0.25);
  if (w === 0) {
    P(new THREE.BoxGeometry(0.3, 0.12, 0.1), COL.gunDark, 0, 0.07, 0.04, 0);
    P(new THREE.CylinderGeometry(0.042, 0.042, 0.46, 10), COL.gun, 0, 0.44, 0.06, 0, 0, 0, -Math.PI / 2);
    P(new THREE.CylinderGeometry(0.034, 0.034, 0.36, 8), COL.gunDark, 0, 0.39, -0.015, 0, 0, 0, -Math.PI / 2);
    P(new THREE.BoxGeometry(0.17, 0.095, 0.125), COL.wood, 0, 0.4, -0.015, 0); // pump
    P(new THREE.BoxGeometry(0.2, 0.1, 0.075), COL.wood, 0, -0.14, 0.005, 0, 0, 0, -0.1); // stock
    P(new THREE.BoxGeometry(0.03, 0.12, 0.08), COL.gunDark, 0, -0.245, -0.005, 0);
    P(new THREE.BoxGeometry(0.022, 0.035, 0.022), COL.gunDark, 0, 0.64, 0.105, 0); // bead sight
  } else if (w === 1) {
    P(new THREE.BoxGeometry(0.32, 0.11, 0.08), COL.gunDark, 0, 0.09, 0.045, 0);
    P(new THREE.BoxGeometry(0.3, 0.085, 0.085), COL.gun, 0, 0.39, 0.05, 0); // handguard
    P(new THREE.CylinderGeometry(0.022, 0.022, 0.2, 8), COL.gunDark, 0, 0.63, 0.05, 0, 0, 0, -Math.PI / 2);
    P(new THREE.BoxGeometry(0.06, 0.05, 0.05), COL.gunDark, 0, 0.75, 0.05, 0); // muzzle brake
    P(new THREE.BoxGeometry(0.075, 0.19, 0.055), COL.gunDark, 0, 0.14, -0.085, 0, 0, 0, 0.22); // magazine
    P(new THREE.BoxGeometry(0.19, 0.08, 0.06), COL.gun, 0, -0.14, 0.03, 0); // stock
    P(new THREE.BoxGeometry(0.03, 0.12, 0.07), COL.gunDark, 0, -0.245, 0.015, 0);
    P(new THREE.BoxGeometry(0.11, 0.06, 0.055), COL.gunDark, 0, 0.1, 0.135, 0); // optic
    P(new THREE.BoxGeometry(0.012, 0.04, 0.04), glint, 0.6, 0.16, 0.135, 0);
    P(new THREE.BoxGeometry(0.02, 0.05, 0.02), COL.gunDark, 0, 0.5, 0.115, 0); // front sight
  } else {
    P(new THREE.BoxGeometry(0.38, 0.105, 0.078), COL.gunDark, 0, 0.09, 0.045, 0);
    P(new THREE.CylinderGeometry(0.038, 0.038, 0.42, 10), COL.gun, 0, 0.48, 0.05, 0, 0, 0, -Math.PI / 2);
    P(new THREE.CylinderGeometry(0.02, 0.02, 0.3, 8), COL.gunDark, 0, 0.84, 0.05, 0, 0, 0, -Math.PI / 2);
    P(new THREE.CylinderGeometry(0.042, 0.042, 0.22, 10), COL.gunDark, 0, 1.06, 0.05, 0, 0, 0, -Math.PI / 2); // suppressor
    P(new THREE.CylinderGeometry(0.05, 0.05, 0.36, 12), COL.gunDark, 0, 0.12, 0.15, 0, 0, 0, -Math.PI / 2); // scope
    P(new THREE.CylinderGeometry(0.044, 0.044, 0.02, 12), glint, 1, 0.305, 0.15, 0, 0, 0, -Math.PI / 2);
    P(new THREE.BoxGeometry(0.21, 0.11, 0.065), COL.gun, 0, -0.14, 0.02, 0); // stock
    P(new THREE.BoxGeometry(0.03, 0.13, 0.07), COL.gunDark, 0, -0.25, 0.01, 0);
    P(new THREE.BoxGeometry(0.08, 0.12, 0.055), COL.gunDark, 0, 0.16, -0.055, 0); // magazine
    P(new THREE.BoxGeometry(0.2, 0.02, 0.02), COL.gunDark, 0, 0.6, -0.005, 0.04); // folded bipod
    P(new THREE.BoxGeometry(0.2, 0.02, 0.02), COL.gunDark, 0, 0.6, -0.005, -0.04);
  }
  return bake(L, false);
}

// ---------------- Pose solver (no allocation: module-level scratch) ----------------
const _vx = new THREE.Vector3();
const _vy = new THREE.Vector3();
const _vz = new THREE.Vector3();

// Places `obj` at p with its +Y axis exactly along y and its +X axis as close to the hint as possible.
function setBoneYX(obj, px, py, pz, yx, yy, yz, hx, hy, hz) {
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
function setBoneXY(obj, px, py, pz, xx, xy, xz, hx, hy, hz) {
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
const _frPelvis = new Float64Array(9);
const _frChest = new Float64Array(9);
const _frHead = new Float64Array(9);
function frame(out, yaw, pitch, roll) {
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
const _ik = new Float64Array(7);
function ik2(ax, ay, az, tx, ty, tz, l1, l2, hx, hy, hz) {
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
function makePose() {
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
function solveTorso(P) {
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

// Places every bone. Call after solveTorso and after the limb targets are set.
function applyPose(bones, P) {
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
    setBoneYX(bones[s ? B_FARM_R : B_FARM_L], jx, jy, jz, jx - _ik[3], jy - _ik[4], jz - _ik[5], c[0], c[1], c[2]);
  }
}

// ---------------- Materials ----------------
function makeRigMaterial(rimHex, rimGain, dead) {
  const u = {
    uRim: { value: new THREE.Color(rimHex).multiplyScalar(rimGain) },
    uFlash: { value: 0 },
    uDead: { value: dead ? 1 : 0 },
    uGlow: { value: HDR.teamGlow },
  };
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0.08 });
  m.userData.u = u;
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uRim = u.uRim;
    sh.uniforms.uFlash = u.uFlash;
    sh.uniforms.uDead = u.uDead;
    sh.uniforms.uGlow = u.uGlow;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float glow;\nvarying float vGlow;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGlow = glow;')
      // Every vertex follows exactly one bone (see bake): one bone-matrix fetch instead of
      // the stock four-influence blend. This matters most where vertex shading runs on the
      // CPU (software WebGL, as in the headless test gates).
      .replace('#include <skinbase_vertex>', '#ifdef USE_SKINNING\nmat4 opsBone = bindMatrixInverse * getBoneMatrix(skinIndex.x) * bindMatrix;\n#endif')
      .replace('#include <skinnormal_vertex>', '#ifdef USE_SKINNING\nobjectNormal = (opsBone * vec4(objectNormal, 0.0)).xyz;\n#endif')
      .replace('#include <skinning_vertex>', '#ifdef USE_SKINNING\ntransformed = (opsBone * vec4(transformed, 1.0)).xyz;\n#endif');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform vec3 uRim;\nuniform float uFlash;\nuniform float uDead;\nuniform float uGlow;\nvarying float vGlow;')
      .replace('#include <color_fragment>', [
        '#include <color_fragment>',
        'float opsLum = dot(diffuseColor.rgb, vec3(0.2126, 0.7152, 0.0722));',
        'diffuseColor.rgb = mix(diffuseColor.rgb, vec3(opsLum) * 0.95, uDead * 0.6);',
        'vec3 opsBase = diffuseColor.rgb;',
        'diffuseColor.rgb = mix(diffuseColor.rgb, vec3(1.0), uFlash);',
      ].join('\n'))
      .replace('#include <emissivemap_fragment>', [
        '#include <emissivemap_fragment>',
        'totalEmissiveRadiance += opsBase * vGlow * uGlow * (1.0 - uDead * 0.9) + vec3(uFlash * 1.4);',
      ].join('\n'))
      .replace('#include <lights_fragment_begin>', [
        '#include <lights_fragment_begin>',
        // ortho camera: view dir is constant, so a plain fresnel lights whole sideways faces.
        // Keep only the grazing band (true silhouette edges of the rounded parts).
        // The rounded limbs of the articulated rig have grazing edges everywhere: favour the
        // edges that face up the screen (a back light), so the gear stays readable.
        'float opsRim = smoothstep(0.64, 0.97, 1.0 - saturate(dot(normal, geometryViewDir)));',
        'opsRim *= 0.22 + 0.78 * smoothstep(-0.15, 0.75, normal.y);',
        'totalEmissiveRadiance += uRim * opsRim * (1.0 - uDead);',
      ].join('\n'));
  };
  m.customProgramCacheKey = () => 'opsRigV2';
  return m;
}

const DECAL_VS = `
varying vec2 vQ;
void main() {
  vQ = vec2(position.x, -position.y); // world (dx, dz) offsets
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;
const DECAL_FS = `
uniform vec3 uTeam;
uniform float uDashed;
uniform float uRing;
uniform float uAim;
uniform float uNotch;
uniform vec3 uStatusCol;
uniform float uStatus;
uniform float uReload;
uniform float uSelect;
uniform vec3 uSelectCol;
uniform float uTime;
uniform float uShadowR;
uniform float uShadowA;
uniform float uShadowLen;
uniform float uShadowOff;
varying vec2 vQ;
vec4 over(vec4 acc, vec3 c, float a) {
  return vec4(c * a + acc.rgb * (1.0 - a), a + acc.a * (1.0 - a));
}
float band(float r, float aw, float r0, float r1) {
  return smoothstep(r0 - aw, r0 + aw, r) * (1.0 - smoothstep(r1 - aw, r1 + aw, r));
}
void main() {
  float r = length(vQ);
  float aw = max(fwidth(r), 1e-4) * 0.75;
  float ang = atan(vQ.y, vQ.x);
  vec4 acc = vec4(0.0);
  // 1. contact shadow blob: round under the feet, stretched back along the body when prone
  vec2 fwd = vec2(cos(uAim), sin(uAim));
  vec2 sq = vec2((dot(vQ, fwd) + uShadowOff) / uShadowLen, dot(vQ, vec2(-fwd.y, fwd.x)));
  float sh = uShadowA * (1.0 - smoothstep(0.08, uShadowR, length(sq)));
  acc = over(acc, vec3(0.0), sh);
  // 2. team ring: solid (Blue) or dashed (Red), facing notch toward aim
  float ring = band(r, aw, 0.56, 0.665);
  float dashF = fract(ang / 6.2831853 * 14.0 + 0.25);
  float dash = smoothstep(0.0, 0.06, dashF) * (1.0 - smoothstep(0.5, 0.56, dashF));
  ring *= mix(1.0, dash, uDashed);
  float da = abs(mod(ang - uAim + 3.14159265, 6.2831853) - 3.14159265);
  float nt = clamp((r - 0.62) / 0.28, 0.0, 1.0);
  float notch = (1.0 - smoothstep(0.30 * (1.0 - nt) - 0.02, 0.30 * (1.0 - nt) + 0.02, da)) * band(r, aw, 0.6, 0.9) * uNotch;
  acc = over(acc, uTeam, clamp(ring * uRing + notch * 0.95, 0.0, 1.0));
  // 3. status ring (blind / suppressed / in cover)
  float st = band(r, aw, 0.95, 1.01) * uStatus;
  acc = over(acc, uStatusCol, st);
  // 4. reload arc: drains clockwise from north
  if (uReload >= 0.0) {
    float t = fract(atan(vQ.x, -vQ.y) / 6.2831853 + 1.0);
    float rb = band(r, aw, 1.06, 1.13);
    float on = 1.0 - smoothstep(uReload - 0.004, uReload + 0.004, t);
    acc = over(acc, vec3(0.0), rb * 0.55);
    acc = over(acc, vec3(0.92, 0.94, 0.97), rb * on * 0.95);
  }
  // 5. selection / follow reticle: four rotating brackets
  if (uSelect > 0.0) {
    float a2 = ang + uTime * 0.9;
    float seg = abs(fract(a2 / 6.2831853 * 4.0) - 0.5);
    float br = band(r, aw, 1.2, 1.28) * (1.0 - smoothstep(0.17, 0.2, seg));
    acc = over(acc, uSelectCol, br * uSelect);
  }
  gl_FragColor = acc;
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const SIL_VS = `
#include <common>
#include <skinning_pars_vertex>
varying vec3 vN;
void main() {
  // one bone per vertex (see bake)
  mat4 opsBone = bindMatrixInverse * getBoneMatrix(skinIndex.x) * bindMatrix;
  vec3 objectNormal = (opsBone * vec4(normal, 0.0)).xyz;
  vec3 transformed = (opsBone * vec4(position, 1.0)).xyz;
  vN = normalize(normalMatrix * objectNormal);
  // Silhouettes are drawn before any operator body (see matSil), so only the environment can
  // hide them. The small pull toward the camera keeps a limb that rests on the floor from
  // counting as hidden by it.
  vec4 mv = modelViewMatrix * vec4(transformed, 1.0);
  mv.z += 0.14;
  gl_Position = projectionMatrix * mv;
}`;
const SIL_FS = `
uniform vec3 uColor;
varying vec3 vN;
void main() {
  float rim = 1.0 - abs(normalize(vN).z);
  float a = 0.05 + 0.27 * rim * rim; // limbs overlap and add up
  gl_FragColor = vec4(uColor * a, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const HUD_VS = `
uniform vec2 uViewport;
uniform float uDpr;
uniform vec2 uSize;
uniform vec2 uOffset;
varying vec2 vPx;
void main() {
  vec4 c = projectionMatrix * modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0);
  vec2 ndc = c.xy / c.w;
  vec2 px = floor((ndc * 0.5 + 0.5) * uViewport + 0.5);
  vec2 local = (position.xy + 0.5) * uSize; // css px, origin bottom-left
  px += (uOffset - uSize * 0.5 + local) * uDpr;
  vPx = local;
  gl_Position = vec4(px / uViewport * 2.0 - 1.0, 0.0, 1.0);
}`;
const HUD_FS = `
uniform vec3 uTeam;
uniform float uHp;
uniform float uHpLag;
uniform float uArmor;
uniform float uArmorLag;
uniform float uHasArmor;
uniform float uRole;
uniform float uSmokes;
uniform float uHuman;
uniform float uLow;
varying vec2 vPx;
float box(vec2 p, vec2 a, vec2 b) {
  return step(a.x, p.x) * step(p.x, b.x) * step(a.y, p.y) * step(p.y, b.y);
}
void main() {
  vec2 p = vPx;
  vec4 col = vec4(0.0);
  // backing panel
  float back = box(p, vec2(6.0, 3.0), vec2(31.0, 11.0));
  col = mix(col, vec4(0.006, 0.008, 0.012, 0.86), back);
  // human: gold frame
  float frame = box(p, vec2(5.0, 2.0), vec2(32.0, 12.0)) * (1.0 - back);
  col = mix(col, vec4(0.98, 0.78, 0.05, 1.0), frame * uHuman);
  // HP row (3 px): team fill, white delayed-damage chunk, dark empty
  float bw = 23.0;
  float hpRow = box(p, vec2(7.0, 7.0), vec2(30.0, 10.0));
  float x = (p.x - 7.0) / bw;
  vec3 empty = vec3(0.045, 0.05, 0.06);
  vec3 hpC = x < uHp ? uTeam * (1.0 + 0.6 * uLow) : (x < uHpLag ? vec3(1.0) : empty);
  col = mix(col, vec4(hpC, 1.0), hpRow);
  // Armor row (2 px): steel
  float arRow = box(p, vec2(7.0, 4.0), vec2(30.0, 6.0)) * uHasArmor;
  vec3 arC = x < uArmor ? vec3(0.62, 0.66, 0.72) : (x < uArmorLag ? vec3(1.0) : empty);
  col = mix(col, vec4(arC, 1.0), arRow);
  // role glyph: Breacher square, Smoker circle, Scout diamond
  vec2 q = p - vec2(2.5, 7.0);
  float g;
  if (uRole < 0.5) g = step(max(abs(q.x), abs(q.y)), 2.3);
  else if (uRole < 1.5) g = step(length(q), 2.6);
  else g = step(abs(q.x) + abs(q.y), 3.0);
  float gOut;
  if (uRole < 0.5) gOut = step(max(abs(q.x), abs(q.y)), 3.3);
  else if (uRole < 1.5) gOut = step(length(q), 3.6);
  else gOut = step(abs(q.x) + abs(q.y), 4.2);
  col = mix(col, vec4(0.006, 0.008, 0.012, 0.9), gOut * (1.0 - g) * (1.0 - back));
  col = mix(col, vec4(uTeam, 1.0), g);
  // smoke pips under the bars
  for (int k = 0; k < 3; k++) {
    float on = step(float(k) + 0.5, uSmokes);
    float pip = box(p, vec2(7.0 + float(k) * 4.0, 0.0), vec2(9.0 + float(k) * 4.0, 2.0));
    col = mix(col, vec4(0.8, 0.83, 0.87, 1.0), pip * on);
  }
  if (col.a < 0.01) discard;
  gl_FragColor = vec4(col.rgb * col.a, col.a);
  #include <colorspace_fragment>
}`;

const CONE_VS = `
attribute float aT;
varying float vT;
varying vec2 vXZ;
void main() {
  vT = aT;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vXZ = wp.xz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;
const CONE_FS = `
uniform vec3 uColor;
uniform vec2 uOrigin;
uniform float uRange;
uniform float uStrength;
varying float vT;
varying vec2 vXZ;
void main() {
  float d = length(vXZ - uOrigin);
  float t = max(vT, 1e-3);
  float edgeDist = d * (1.0 / t - 1.0);
  float nearF = smoothstep(0.5, 2.2, d);
  float farF = 1.0 - smoothstep(uRange * 0.12, uRange * 1.0, d);
  float body = nearF * mix(0.18, 1.0, farF * farF);
  float aw = max(fwidth(edgeDist), 1e-4);
  // soft line where the view is stopped by a wall (far end of each ray)
  float edge = (1.0 - smoothstep(0.0, 0.12 + aw, edgeDist)) * nearF * mix(0.35, 1.0, farF);
  float a = uStrength * max(body * 0.55, edge * 0.9);
  // Max blending (see material): overlapping teammates never add up, the floor shows through
  gl_FragColor = vec4(uColor * a, 0.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const STAIN_FS = `
uniform float uA;
uniform vec3 uTeam;
uniform float uDashed;
varying vec2 vQ;
void main() {
  float r = length(vQ * vec2(1.0, 1.0));
  float a = uA * (1.0 - smoothstep(0.15, 0.95, r)) * 0.55;
  float aw = max(fwidth(r), 1e-4);
  float ang = atan(vQ.y, vQ.x);
  float ring = smoothstep(0.9 - aw, 0.9 + aw, r) * (1.0 - smoothstep(0.98 - aw, 0.98 + aw, r));
  float dashF = fract(ang / 6.2831853 * 16.0);
  ring *= mix(1.0, step(dashF, 0.5), uDashed);
  vec3 c = uTeam * 0.5;
  float ra = ring * 0.32 * uA;
  vec4 acc = vec4(0.0, 0.0, 0.0, a);
  acc = vec4(c * ra + acc.rgb * (1.0 - ra), ra + acc.a * (1.0 - ra));
  gl_FragColor = acc;
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

/**
 * @param {object} o
 * @param {THREE.Scene} o.scene
 * @param {THREE.WebGLRenderer} o.renderer
 * @param {Function} o.trackGeom
 * @param {Function} o.trackMat
 * @param {number} o.maxOperators
 * @param {number} o.maxDowned
 * @param {number} o.maxCones
 * @param {number} o.maxRays
 */
export function createOperators(o) {
  const { scene, renderer, camera, trackGeom, trackMat } = o;
  const MAX_OPS = o.maxOperators;
  const MAX_DOWNED = o.maxDowned;
  const MAX_CONES = o.maxCones;
  const MAX_RAYS = o.maxRays;
  const castShadows = Boolean(renderer.shadowMap && renderer.shadowMap.enabled);

  // team index 0 = Red (Terrorist / Attack), team index 1 = Blue (Counter-Terrorist / Defend)
  const teamCol = [new THREE.Color(PALETTE.teamRed), new THREE.Color(PALETTE.teamBlue)];
  const teamEdgeCol = [new THREE.Color(PALETTE.teamRedEdge), new THREE.Color(PALETTE.teamBlueEdge)];
  const goldCol = new THREE.Color(0xfde047);
  const whiteCol = new THREE.Color(0xffffff);
  const fireCol = new THREE.Color(PALETTE.fireCore);
  const blindCol = new THREE.Color(0xffffff);

  // ---- shared geometries
  const bodyCache = new Map();
  function bodyGeom(team, role, helmet, backShield) {
    const key = `${team}|${role}|${helmet ? 1 : 0}|${backShield ? 1 : 0}`;
    let g = bodyCache.get(key);
    if (!g) {
      g = trackGeom(buildBodyGeometry(team, role, helmet, backShield));
      bodyCache.set(key, g);
    }
    return g;
  }
  const weaponGeoms = [0, 1].map((team) => [0, 1, 2].map((w) => trackGeom(buildWeaponGeometry(w, team))));
  const decalGeom = trackGeom(new THREE.PlaneGeometry(2.8, 2.8));
  const hudGeom = trackGeom(new THREE.PlaneGeometry(1, 1));
  const stainGeom = trackGeom(new THREE.PlaneGeometry(2.2, 2.2));

  // Deployed ballistic shield (+X forward at theta = PI/2), neutral smoked glass, team visor strip
  const shieldArcHalf = 0.92;
  const shieldPlateGeom = trackGeom(new THREE.CylinderGeometry(0.62, 0.62, 1.08, 14, 1, true, Math.PI * 0.5 - shieldArcHalf, shieldArcHalf * 2));
  const shieldRimGeom = trackGeom(new THREE.CylinderGeometry(0.635, 0.635, 0.08, 14, 1, true, Math.PI * 0.5 - 0.94, 1.88));
  const shieldStrutGeom = trackGeom(new THREE.BoxGeometry(0.07, 1.08, 0.07));
  const shieldVisorGeom = trackGeom(new THREE.CylinderGeometry(0.632, 0.632, 0.13, 10, 1, true, Math.PI * 0.5 - 0.42, 0.84));
  const matShieldGlass = trackMat(new THREE.MeshStandardMaterial({
    color: 0x8a97a6,
    roughness: 0.18,
    metalness: 0.3,
    transparent: true,
    opacity: 0.5,
    side: THREE.DoubleSide,
    depthWrite: false,
  }));
  const matShieldFrame = trackMat(new THREE.MeshStandardMaterial({ color: 0x7c8794, roughness: 0.35, metalness: 0.8, side: THREE.DoubleSide }));
  const matShieldVisor = [0, 1].map((t) => trackMat(new THREE.MeshBasicMaterial({
    color: teamEdgeCol[t].clone().multiplyScalar(HDR.teamGlow),
    side: THREE.DoubleSide,
  })));

  // Corpse materials (desaturated, no rim) shared per team
  const matDead = [0, 1].map((t) => trackMat(makeRigMaterial(t === 1 ? PALETTE.teamBlue : PALETTE.teamRed, 0, true)));

  // See-through silhouettes (drawn only where something nearer hides the operator).
  // An articulated body hides parts of itself (a knee in front of the far ankle, the weapon
  // in front of the chest), which must not light up. So the silhouettes are queued with the
  // opaque objects (transparent: false, blended by hand) and ordered after the environment
  // but before every operator body: the depth buffer they test against holds walls and cover
  // only.
  const ORDER_SIL = 1;
  const ORDER_BODY = 2;
  const matSil = [0, 1].map((t) => trackMat(new THREE.ShaderMaterial({
    uniforms: { uColor: { value: teamCol[t].clone().multiplyScalar(1.15) } },
    vertexShader: SIL_VS,
    fragmentShader: SIL_FS,
    transparent: false,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor, // premultiplied output
    blendDst: THREE.OneMinusSrcAlphaFactor,
    depthWrite: false,
    depthFunc: THREE.GreaterDepth,
  })));

  // Shared HUD viewport uniforms
  const hudViewport = { value: new THREE.Vector2(1, 1) };
  const hudDpr = { value: 1 };
  const _vp = new THREE.Vector2();

  // ---- per-agent-id motion state
  const motion = [];
  for (let i = 0; i < 32; i++) {
    motion.push({
      init: false, x: 0, y: 0, vx: 0, vz: 0, speed: 0,
      torsoYaw: 0, legYaw: 0, turnRate: 0, strideSign: 1,
      crouchK: 0, proneK: 0, moveK: 0, sprintK: 0, leanK: 0,
      vaultP: 0, reloadK: 0, shieldK: 0, blindK: 0,
      // gait: cycle phase, duty factor, crawl phase and the two feet (0 = left, 1 = right)
      gph: 0, gduty: 0.6, crawlPh: 0,
      ftx: new Float64Array(2), ftz: new Float64Array(2), fty: new Float64Array(2), // ankle ground point (world) + lift
      fsx: new Float64Array(2), fsz: new Float64Array(2), fs0: new Float64Array(2), // swing start
      fmode: new Uint8Array(2), // 0 planted, 1 gait swing, 2 settling step
      recoilT: 9, recoilAmp: 0, flinchT: 9, fdx: 0, fdz: 0,
      hpLag: 1, armorLag: 1, lagHold: 0, hpPrev: -1, armorPrev: -1, alivePrev: false,
      team: 0, role: 1, weapon: 1, helmet: false, aim: 0,
      // world muzzle position of the last displayed pose (read by muzzleOf)
      mzx: 0, mzy: 1, mzz: 0, mzOk: false,
    });
  }
  function resetMotion(m) {
    m.init = false;
    m.recoilT = 9;
    m.flinchT = 9;
    m.hpPrev = -1;
    m.armorPrev = -1;
    m.mzOk = false;
  }
  function resetAllMotion() {
    for (let i = 0; i < 32; i++) resetMotion(motion[i]);
  }

  // ---- skeletons
  const identity = new THREE.Matrix4();
  const skeletons = []; // each owns a GPU bone texture once rendered: freed in dispose()
  function makeSkeleton(parent) {
    const bones = [];
    const inverses = [];
    for (let b = 0; b < N_BONES; b++) {
      const bone = new THREE.Bone();
      parent.add(bone);
      bones.push(bone);
      inverses.push(new THREE.Matrix4()); // parts are authored in bone space: bind pose = identity
    }
    const skeleton = new THREE.Skeleton(bones, inverses);
    skeletons.push(skeleton);
    return { bones, skeleton };
  }
  function makeSkinned(geometry, material, skeleton) {
    const mesh = new THREE.SkinnedMesh(geometry, material);
    mesh.bind(skeleton, identity);
    mesh.frustumCulled = false; // the bind-pose bounds say nothing about the posed body
    return mesh;
  }
  const pose = makePose();

  // ---- operator rigs
  const pool = [];
  for (let i = 0; i < MAX_OPS; i++) {
    const root = new THREE.Group();
    root.visible = false;

    const mat = trackMat(makeRigMaterial(PALETTE.teamBlue, 0.55, false));

    const decalU = {
      uTeam: { value: new THREE.Color() },
      uDashed: { value: 0 },
      uRing: { value: 0.8 },
      uAim: { value: 0 },
      uNotch: { value: 1 },
      uStatusCol: { value: new THREE.Color() },
      uStatus: { value: 0 },
      uReload: { value: -1 },
      uSelect: { value: 0 },
      uSelectCol: { value: new THREE.Color(0xffffff) },
      uTime: { value: 0 },
      uShadowR: { value: 0.62 },
      uShadowA: { value: 0.5 },
      uShadowLen: { value: 1 },
      uShadowOff: { value: 0 },
    };
    const decalMat = trackMat(new THREE.ShaderMaterial({
      uniforms: decalU,
      vertexShader: DECAL_VS,
      fragmentShader: DECAL_FS,
      transparent: true,
      depthWrite: false,
      premultipliedAlpha: true,
    }));
    const decal = new THREE.Mesh(decalGeom, decalMat);
    decal.rotation.x = -Math.PI / 2;
    decal.position.y = 0.06;
    decal.renderOrder = 3;
    root.add(decal);

    // Body frame: yawed to the aim, lifted during a vault. Bones, weapon and shield live in it.
    const body = new THREE.Group();
    body.scale.setScalar(BODY_SCALE);
    root.add(body);
    const { bones, skeleton } = makeSkeleton(body);
    const skin = makeSkinned(bodyGeom(0, 1, true, false), mat, skeleton);
    skin.renderOrder = ORDER_BODY;
    root.add(skin);
    const sil = makeSkinned(skin.geometry, matSil[0], skeleton);
    sil.renderOrder = ORDER_SIL;
    root.add(sil);

    const weapon = new THREE.Mesh(weaponGeoms[0][1], mat);
    weapon.renderOrder = ORDER_BODY;
    weapon.scale.setScalar(WEAPON_SCALE);
    body.add(weapon);

    const shieldGroup = new THREE.Group();
    shieldGroup.scale.setScalar(0.9);
    shieldGroup.visible = false;
    const shieldPlate = new THREE.Mesh(shieldPlateGeom, matShieldGlass);
    shieldPlate.renderOrder = 10;
    const rimTop = new THREE.Mesh(shieldRimGeom, matShieldFrame);
    rimTop.position.y = 0.52;
    const rimBot = new THREE.Mesh(shieldRimGeom, matShieldFrame);
    rimBot.position.y = -0.52;
    const shieldVisor = new THREE.Mesh(shieldVisorGeom, matShieldVisor[0]);
    shieldVisor.position.y = 0.26;
    const ex = 0.62 * Math.cos(shieldArcHalf);
    const ez = 0.62 * Math.sin(shieldArcHalf);
    const strutL = new THREE.Mesh(shieldStrutGeom, matShieldFrame);
    strutL.position.set(ex, 0, -ez);
    const strutR = new THREE.Mesh(shieldStrutGeom, matShieldFrame);
    strutR.position.set(ex, 0, ez);
    rimTop.renderOrder = rimBot.renderOrder = shieldVisor.renderOrder = ORDER_BODY;
    strutL.renderOrder = strutR.renderOrder = ORDER_BODY;
    shieldGroup.add(shieldPlate, rimTop, rimBot, shieldVisor, strutL, strutR);
    body.add(shieldGroup);

    // Barrel spread wedge (root space, from the muzzle)
    const wedgePos = new Float32Array(9);
    const wedgeGeom = trackGeom(new THREE.BufferGeometry());
    wedgeGeom.setAttribute('position', new THREE.BufferAttribute(wedgePos, 3));
    const wedgeMat = trackMat(new THREE.MeshBasicMaterial({
      color: 0xfff3d6,
      transparent: true,
      opacity: 0.1,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    }));
    const wedge = new THREE.Mesh(wedgeGeom, wedgeMat);
    wedge.frustumCulled = false;
    root.add(wedge);

    if (castShadows) {
      skin.castShadow = true;
      weapon.castShadow = true;
    }

    // Constant-pixel HUD bars (overlay layer, never post-processed)
    const hudU = {
      uViewport: hudViewport,
      uDpr: hudDpr,
      uSize: { value: new THREE.Vector2(33, 13) },
      uOffset: { value: new THREE.Vector2(-1, 9) },
      uTeam: { value: new THREE.Color() },
      uHp: { value: 1 },
      uHpLag: { value: 1 },
      uArmor: { value: 0 },
      uArmorLag: { value: 0 },
      uHasArmor: { value: 0 },
      uRole: { value: 0 },
      uSmokes: { value: 0 },
      uHuman: { value: 0 },
      uLow: { value: 0 },
    };
    const hudMat = trackMat(new THREE.ShaderMaterial({
      uniforms: hudU,
      vertexShader: HUD_VS,
      fragmentShader: HUD_FS,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      premultipliedAlpha: true,
      toneMapped: false,
    }));
    // World-height proxy just above the pixel-sized bars: radio bubbles (diorama3d.js 9b)
    // sit at hudSprite.position.y + 1.25, so they never cover the bars at any zoom.
    const hudTop = new THREE.Object3D();
    const hud = new THREE.Mesh(hudGeom, hudMat);
    hud.frustumCulled = false;
    hud.renderOrder = 30;
    hud.position.y = 2.0;
    setOverlay(hud);
    root.add(hud);

    scene.add(root);
    pool.push({
      root, mat, decal, decalU, body, bones, skin, sil,
      weapon, shieldGroup, shieldVisor, wedge, wedgeGeom, wedgePos, wedgeMat,
      hud, hudU,
      // radio bubbles (diorama3d.js) read rig.hudSprite.position.y as a world height
      hudSprite: hudTop,
      aid: -1, geomKey: -1, team: -1, wIdx: -1,
    });
  }

  // ---- corpses (round-persistent downed pool)
  const corpses = [];
  for (let i = 0; i < MAX_DOWNED; i++) {
    const group = new THREE.Group();
    group.visible = false;
    const stainU = {
      uA: { value: 0 },
      uTeam: { value: new THREE.Color() },
      uDashed: { value: 0 },
    };
    const stainMat = trackMat(new THREE.ShaderMaterial({
      uniforms: stainU,
      vertexShader: DECAL_VS,
      fragmentShader: STAIN_FS,
      transparent: true,
      depthWrite: false,
      premultipliedAlpha: true,
    }));
    const stain = new THREE.Mesh(stainGeom, stainMat);
    stain.rotation.x = -Math.PI / 2;
    stain.position.y = 0.05;
    stain.renderOrder = 2;
    group.add(stain);
    const yawGroup = new THREE.Group();
    group.add(yawGroup);
    const pivot = new THREE.Group();
    yawGroup.add(pivot);
    const body = new THREE.Group();
    body.scale.setScalar(BODY_SCALE);
    pivot.add(body);
    const { bones, skeleton } = makeSkeleton(body);
    const skin = makeSkinned(bodyGeom(0, 1, true, false), matDead[0], skeleton);
    skin.renderOrder = ORDER_BODY;
    group.add(skin);
    if (castShadows) skin.castShadow = true;
    scene.add(group);
    corpses.push({
      active: false, agentId: -1, group, yawGroup, pivot, body, bones, skin,
      stain, stainU, born: 0, animate: false, laidDown: false, pendingDir: false, fallAng: 0, aim: 0, done: false,
    });
  }

  let lastTick = -1;
  let lastCont = false;
  let clockSec = 0;

  function setupCorpse(slot, agentId, x, y, aim, team, animate) {
    const m = motion[agentId & 31];
    const t = team === 1 ? 1 : 0;
    slot.active = true;
    slot.agentId = agentId;
    slot.group.visible = true;
    slot.group.position.set(x, 0, y);
    slot.aim = aim || 0;
    slot.fallAng = slot.aim + Math.PI; // default: fall backwards
    slot.animate = animate;
    slot.born = clockSec;
    slot.done = !animate;
    // Killed while lying prone (and on screen): no fall. The body stays where it lay, face
    // down along its aim, and only goes limp. The corpse pivots at its feet, so those go to
    // where the prone body's feet were.
    slot.laidDown = Boolean(animate && m.init && m.proneK > 0.5);
    let back = 0;
    if (slot.laidDown) {
      back = (0.8 - PRONE_X) * BODY_SCALE;
      slot.fallAng = slot.aim;
      slot.group.position.set(x - Math.cos(slot.aim) * back, 0, y - Math.sin(slot.aim) * back);
    }
    slot.stain.position.set(Math.cos(slot.aim) * back, 0.05, Math.sin(slot.aim) * back);
    slot.skin.geometry = bodyGeom(t, clamp(m.role | 0, 0, 2), m.helmet, m.role === 0);
    slot.skin.material = matDead[t];
    slot.stainU.uTeam.value.copy(teamCol[t]);
    slot.stainU.uDashed.value = 1 - t;
    poseCorpse(slot);
  }

  // Limp body in its own upright frame: k = 0 as it is hit, 1 once it has gone slack.
  // Limbs only splay sideways and along the body, so they never dig into the floor whether
  // the body ends on its back or on its front.
  function poseCorpseBones(slot, k) {
    const P = pose;
    P.px = 0; P.py = lerp(H_STAND, 0.8, k); P.pz = 0;
    P.pYaw = 0.12 * k; P.pPitch = -0.04 * k; P.pRoll = 0;
    P.cYaw = -0.22 * k; P.cPitch = -0.1 * k; P.cRoll = 0.1 * k;
    P.hYaw = 0.55 * k; P.hPitch = -0.15 * k; P.hRoll = 0.3 * k;
    solveTorso(P);
    const F = P.foot;
    // left leg: nearly straight, toes fallen outward
    F[0] = 0; F[1] = ANKLE_H; F[2] = -0.12 - 0.13 * k;
    F[3] = 1 - 0.6 * k; F[4] = 0; F[5] = -0.9 * k;
    F[6] = 0.6; F[7] = 0.1; F[8] = -0.8 * k;
    // right leg: knee bent out to the side
    F[9] = 0; F[10] = ANKLE_H + 0.24 * k; F[11] = 0.12 + 0.1 * k;
    F[12] = 1 - 0.6 * k; F[13] = 0; F[14] = 0.9 * k;
    F[15] = 1 - 0.8 * k; F[16] = 0.1; F[17] = 1.2 * k;
    const S = P.shoulder;
    const H = P.hand;
    // left arm flung out and up, right arm slack by the side
    H[0] = S[0] + 0.03; H[1] = S[1] + lerp(-0.5, 0.14, k); H[2] = S[2] - 0.08 - 0.4 * k;
    H[3] = -0.2; H[4] = -0.5 * (1 - k) - 0.1; H[5] = -1;
    H[6] = S[3] + 0.02; H[7] = S[4] + lerp(-0.5, -0.36, k); H[8] = S[5] + 0.08 + 0.3 * k;
    H[9] = -0.2; H[10] = -0.4; H[11] = 1;
    applyPose(slot.bones, P);
  }

  function poseCorpse(slot) {
    const T = slot.animate && !slot.laidDown ? clamp((clockSec - slot.born) / 0.55, 0, 1.4) : 1.4;
    let th;
    if (T < 0.72) {
      const u = T / 0.72;
      th = (Math.PI / 2) * u * u;
    } else if (T < 1.0) {
      th = Math.PI / 2 - 0.13 * Math.sin(Math.PI * (T - 0.72) / 0.28);
    } else {
      th = Math.PI / 2;
    }
    if (clockSec - slot.born > 2.2 || !slot.animate) slot.done = true;
    const k = th / (Math.PI / 2);
    slot.yawGroup.rotation.y = -slot.fallAng;
    // The body twists as it falls so it lands flat on its back or on its front, never on its side.
    const rel = wrapPi(slot.aim - slot.fallAng);
    const flat = Math.abs(rel) > Math.PI / 2 ? Math.PI * Math.sign(rel || 1) : 0;
    slot.body.rotation.y = -(rel + wrapPi(flat - rel) * smooth01(k * 1.3));
    // knees buckle a little at the start, body ends resting on the floor
    slot.pivot.rotation.z = -th;
    slot.pivot.position.y = 0.21 * k - 0.06 * Math.sin(Math.PI * clamp(k, 0, 1));
    poseCorpseBones(slot, smooth01(k));
    slot.stainU.uA.value = slot.animate ? clamp((clockSec - slot.born - 0.35) / 1.6, 0, 1) : 1;
  }

  function findCorpse(agentId) {
    for (let i = 0; i < MAX_DOWNED; i++) {
      if (corpses[i].active && corpses[i].agentId === agentId) return corpses[i];
    }
    return null;
  }

  function recordDowned(agentId, x, y, aim, team, animateOpt, frame) {
    if (agentId === undefined || agentId === null) return;
    if (findCorpse(agentId)) return;
    let slot = null;
    for (let i = 0; i < MAX_DOWNED; i++) {
      if (!corpses[i].active) { slot = corpses[i]; break; }
    }
    if (!slot) slot = corpses[0];
    const m = motion[agentId & 31];
    const animate = animateOpt !== undefined ? animateOpt : (lastCont && m.alivePrev);
    setupCorpse(slot, agentId, x, y, aim, team, animate);
    if (frame) {
      resolveFallDir(slot, frame, x, y);
    } else {
      slot.pendingDir = true;
    }
  }

  // Hit direction: the tracer of this tick that ends closest to (x, y). Returns angle or NaN.
  function hitDirAt(frame, x, y) {
    const trs = frame && frame.tracers;
    if (!trs || !trs.length) return NaN;
    let best = 1.6 * 1.6;
    let ang = NaN;
    for (let i = 0; i < trs.length; i++) {
      const tr = trs[i];
      const dx = tr.x1 - x;
      const dy = tr.y1 - y;
      const d2 = dx * dx + dy * dy;
      if (d2 < best) {
        best = d2;
        ang = Math.atan2(tr.y1 - tr.y0, tr.x1 - tr.x0);
      }
    }
    return ang;
  }

  function resolveFallDir(slot, frame, x, y) {
    slot.pendingDir = false;
    const a = hitDirAt(frame, x, y);
    if (!Number.isNaN(a) && !slot.laidDown) slot.fallAng = a;
    poseCorpse(slot);
  }

  function clearDowned() {
    for (let i = 0; i < MAX_DOWNED; i++) {
      corpses[i].active = false;
      corpses[i].agentId = -1;
      corpses[i].group.visible = false;
    }
    resetAllMotion();
  }

  function reconcileDowned(agentByIdSlot) {
    for (let i = 0; i < MAX_DOWNED; i++) {
      const slot = corpses[i];
      if (!slot.active) continue;
      const ag = (slot.agentId >= 0 && slot.agentId < 32) ? agentByIdSlot[slot.agentId] : null;
      if (!ag || (Boolean(ag.alive) && !ag.downed)) {
        slot.active = false;
        slot.agentId = -1;
        slot.group.visible = false;
      }
    }
  }

  // Shots: prefer frame.events 'shot' (carry the shooter id), else match tracers to the nearest
  // same-team operator within ~1 tile of the tracer origin.
  const shotThisTick = new Uint8Array(32);
  function triggerRecoil(m, weapon) {
    m.recoilT = 0;
    m.recoilAmp = RECOIL_AMP[clamp(weapon | 0, 0, 2)];
  }
  function processTick(frame, agents, nAgents) {
    shotThisTick.fill(0);
    let usedEvents = false;
    const evs = frame.events;
    if (Array.isArray(evs)) {
      for (let i = 0; i < evs.length; i++) {
        const e = evs[i];
        if (!e || e.kind !== 'shot') continue;
        usedEvents = true;
        const id = e.id;
        if (id >= 0 && id < 32 && !shotThisTick[id]) {
          shotThisTick[id] = 1;
          triggerRecoil(motion[id], e.weapon);
        }
      }
    }
    if (!usedEvents) {
      const trs = frame.tracers || [];
      for (let t = 0; t < trs.length; t++) {
        const tr = trs[t];
        let best = 1.25 * 1.25;
        let bestId = -1;
        for (let i = 0; i < nAgents; i++) {
          const ag = agents[i];
          if (!ag.alive || ag.downed || (ag.team || 0) !== (tr.team || 0)) continue;
          const dx = ag.x - tr.x0;
          const dy = ag.y - tr.y0;
          const d2 = dx * dx + dy * dy;
          if (d2 < best) { best = d2; bestId = ag.id ?? i; }
        }
        if (bestId >= 0 && bestId < 32 && !shotThisTick[bestId]) {
          shotThisTick[bestId] = 1;
          triggerRecoil(motion[bestId], tr.weapon ?? 1);
        }
      }
    }
    // Hits: HP/armor drops since the previous tick
    for (let i = 0; i < nAgents; i++) {
      const ag = agents[i];
      const aid = ag.id ?? i;
      if (aid < 0 || aid >= 32) continue;
      const m = motion[aid];
      if (m.hpPrev < 0) continue;
      const drop = (m.hpPrev + m.armorPrev) - ((ag.hp || 0) + (ag.armor || 0));
      if (drop > 0.5) {
        m.flinchT = 0;
        const a = hitDirAt(frame, ag.x, ag.y);
        const ang = Number.isNaN(a) ? (ag.aim || 0) + Math.PI : a;
        m.fdx = Math.cos(ang);
        m.fdz = Math.sin(ang);
      }
    }
  }

  /**
   * Per-frame bookkeeping that must run before anything reads corpses: tick continuity,
   * shot/hit detection, corpse creation (falls animate only on a live alive->dead step).
   */
  function beginFrame(frame, agents, nAgents, tick, agentByIdSlot, doReconcile, nowSec) {
    clockSec = nowSec;
    const newTick = tick !== lastTick;
    const cont = lastTick >= 0 && tick >= lastTick && tick - lastTick <= 4;
    if (doReconcile) reconcileDowned(agentByIdSlot);
    if (newTick) {
      if (!cont) resetAllMotion();
      else processTick(frame, agents, nAgents);
    }
    for (let i = 0; i < MAX_DOWNED; i++) {
      if (corpses[i].active && corpses[i].pendingDir) {
        resolveFallDir(corpses[i], frame, corpses[i].group.position.x, corpses[i].group.position.z);
      }
    }
    for (let i = 0; i < nAgents; i++) {
      const ag = agents[i];
      const aid = ag.id ?? i;
      if (aid < 0 || aid >= 32) continue;
      const m = motion[aid];
      const alive = Boolean(ag.alive) && !ag.downed;
      if (alive) {
        m.team = ag.team || 0;
        m.role = ag.role ?? 1;
        m.weapon = (ag.weapon === 0 || ag.weapon === 1 || ag.weapon === 2) ? ag.weapon : (ag.role ?? 1);
        m.helmet = Boolean(ag.has_helmet);
      } else if (!findCorpse(aid)) {
        if (!m.alivePrev && m.hpPrev < 0) {
          m.team = ag.team || 0;
          m.role = ag.role ?? m.role;
          if (ag.weapon === 0 || ag.weapon === 1 || ag.weapon === 2) m.weapon = ag.weapon;
          m.helmet = Boolean(ag.has_helmet);
        }
        recordDowned(aid, ag.x, ag.y, ag.aim || 0, ag.team || 0, newTick && cont && m.alivePrev, frame);
      }
    }
    if (newTick) {
      for (let i = 0; i < nAgents; i++) {
        const ag = agents[i];
        const aid = ag.id ?? i;
        if (aid < 0 || aid >= 32) continue;
        const m = motion[aid];
        m.alivePrev = Boolean(ag.alive) && !ag.downed;
        m.hpPrev = ag.hp || 0;
        m.armorPrev = ag.armor || 0;
      }
      lastTick = tick;
      lastCont = cont;
    }
  }

  // ---- vision cones
  const conePool = [];
  for (let i = 0; i < MAX_CONES; i++) {
    const positions = new Float32Array(MAX_RAYS * 9);
    const ts = new Float32Array(MAX_RAYS * 3);
    for (let r = 0; r < MAX_RAYS; r++) {
      ts[r * 3] = 0;
      ts[r * 3 + 1] = 1;
      ts[r * 3 + 2] = 1;
    }
    const geom = trackGeom(new THREE.BufferGeometry());
    const posAttr = new THREE.BufferAttribute(positions, 3);
    posAttr.setUsage(THREE.DynamicDrawUsage);
    geom.setAttribute('position', posAttr);
    geom.setAttribute('aT', new THREE.BufferAttribute(ts, 1));
    geom.setDrawRange(0, 0);
    const u = {
      uColor: { value: new THREE.Color() },
      uOrigin: { value: new THREE.Vector2() },
      uRange: { value: 26 },
      uStrength: { value: 0.2 },
    };
    const mat = trackMat(new THREE.ShaderMaterial({
      uniforms: u,
      vertexShader: CONE_VS,
      fragmentShader: CONE_FS,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.CustomBlending,
      blendEquation: THREE.MaxEquation,
      blendEquationAlpha: THREE.MaxEquation,
      side: THREE.DoubleSide,
    }));
    const mesh = new THREE.Mesh(geom, mat);
    mesh.frustumCulled = false;
    mesh.visible = false;
    mesh.position.y = CONE_Y;
    mesh.renderOrder = 1; // before contact shadows / corpse stains, so max blending never erases them
    scene.add(mesh);
    conePool.push({ mesh, geom, posAttr, positions, u });
  }

  function updateCone(slot, ag, fovDeg, visRange, isXray) {
    const rays = ag.rays;
    const ox = ag.x;
    const oz = ag.y;
    const pos = slot.positions;
    let tri = 0;
    let ptr = 0;
    if (rays && rays.length >= 2) {
      const count = Math.min(rays.length - 1, MAX_RAYS);
      for (let r = 0; r < count; r++) {
        const r0 = rays[r];
        const r1 = rays[r + 1];
        pos[ptr++] = ox; pos[ptr++] = 0; pos[ptr++] = oz;
        pos[ptr++] = r0[0]; pos[ptr++] = 0; pos[ptr++] = r0[1];
        pos[ptr++] = r1[0]; pos[ptr++] = 0; pos[ptr++] = r1[1];
      }
      tri = count;
    } else {
      const segs = 16;
      const fov = (fovDeg || 100) + (ag.role === 2 ? 20 : 0);
      const half = (fov * Math.PI) / 360;
      const range = visRange || 26;
      for (let s = 0; s < segs; s++) {
        const a0 = ag.aim - half + (2 * half * s) / segs;
        const a1 = ag.aim - half + (2 * half * (s + 1)) / segs;
        pos[ptr++] = ox; pos[ptr++] = 0; pos[ptr++] = oz;
        pos[ptr++] = ox + Math.cos(a0) * range; pos[ptr++] = 0; pos[ptr++] = oz + Math.sin(a0) * range;
        pos[ptr++] = ox + Math.cos(a1) * range; pos[ptr++] = 0; pos[ptr++] = oz + Math.sin(a1) * range;
      }
      tri = segs;
    }
    slot.posAttr.needsUpdate = true;
    slot.geom.setDrawRange(0, tri * 3);
    const t = ag.team === 1 ? 1 : 0;
    slot.u.uColor.value.copy(teamCol[t]);
    slot.u.uOrigin.value.set(ox, oz);
    slot.u.uRange.value = visRange || 26;
    slot.u.uStrength.value = isXray ? CONE_STRENGTH_XRAY : CONE_STRENGTH;
    slot.mesh.visible = tri > 0;
  }

  // ---- gait: world-planted feet
  // A foot is either planted (fixed in the world, so it cannot slide) or in the air on its way
  // to where the body will need it. While moving, a cycle phase schedules the swings; the
  // faster the operator, the shorter the ground contact (a run has flight phases). Standing
  // still, a foot steps back under the hip only when it has drifted away from its rest spot.
  function footRest(m, s, kneel, wx, wz, out) {
    const cl = Math.cos(m.legYaw);
    const sl = Math.sin(m.legYaw);
    // kneel: support (left) foot forward, trigger-side (right) knee down with the foot behind
    const still = 1 - clamp(m.speed / 0.6, 0, 1);
    const fwd = kneel * (s ? -0.37 : 0.27) + (1 - kneel) * still * (s ? -0.085 : 0.075);
    const side = (s ? 1 : -1) * (0.12 - 0.025 * clamp(m.speed / 5, 0, 1));
    out[0] = wx + cl * fwd - sl * side;
    out[1] = wz + sl * fwd + cl * side;
  }
  const _rest = new Float64Array(2);
  function plantFeet(m, kneel, wx, wz) {
    for (let s = 0; s < 2; s++) {
      footRest(m, s, kneel, wx, wz, _rest);
      m.ftx[s] = _rest[0];
      m.ftz[s] = _rest[1];
      m.fty[s] = 0;
      m.fmode[s] = 0;
    }
  }
  function stepGait(m, kneel, wx, wz, dt, kFast) {
    const sp = m.speed;
    const moving = sp > 0.3;
    const cyc = 0.8 + 0.17 * Math.min(sp, 9); // gait cycles per second
    const stride = sp / cyc;
    const duty = clamp((STANCE_REACH * BODY_SCALE) / Math.max(stride, 1e-3), 0.2, 0.62);
    m.gduty = duty;
    let vxn = 0;
    let vzn = 0;
    if (moving) {
      vxn = m.vx / sp;
      vzn = m.vz / sp;
      m.gph = (m.gph + cyc * dt) % 1;
    }
    for (let s = 0; s < 2; s++) {
      footRest(m, s, kneel, wx, wz, _rest);
      let mode = m.fmode[s];
      if (moving) {
        const q = (m.gph + (s ? 0.5 : 0)) % 1;
        if (q >= duty) {
          const sw = (q - duty) / (1 - duty);
          if (mode !== 1) {
            mode = 1;
            m.fsx[s] = m.ftx[s];
            m.fsz[s] = m.ftz[s];
            m.fs0[s] = Math.min(sw, 0.8);
          }
          const u = clamp((sw - m.fs0[s]) / (1 - m.fs0[s]), 0, 1);
          // touch down a little ahead of the hip, where the body will be by then
          const tRem = ((1 - sw) * (1 - duty)) / cyc;
          const lead = ((sp * duty) / cyc) * 0.42;
          const e = smooth01(u);
          m.ftx[s] = lerp(m.fsx[s], _rest[0] + m.vx * tRem + vxn * lead, e);
          m.ftz[s] = lerp(m.fsz[s], _rest[1] + m.vz * tRem + vzn * lead, e);
          m.fty[s] = (0.06 + 0.038 * Math.min(sp, 7.5)) * Math.sin(Math.PI * sw) * smooth01(u * 4);
        } else {
          mode = 0;
          m.fty[s] += (0 - m.fty[s]) * kFast;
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
          m.fty[s] = Math.max(m.fty[s] * (1 - kFast), 0.07 * Math.sin(Math.PI * u));
          if (u >= 1) mode = 0;
        } else {
          m.fty[s] += (0 - m.fty[s]) * kFast;
        }
      }
      m.fmode[s] = mode;
    }
  }

  /** World muzzle position of a displayed operator, for effects. Returns false if unknown. */
  function muzzleOf(agentId, out) {
    if (!(agentId >= 0 && agentId < 32)) return false;
    const m = motion[agentId];
    if (!m.init || !m.mzOk) return false;
    out[0] = m.mzx;
    out[1] = m.mzy;
    out[2] = m.mzz;
    return true;
  }

  // ---- per-frame operator update

  /**
   * @returns the human-controlled agent (or null)
   */
  function update(frame, c) {
    const { agents, nAgents, dt, nowSec, viewMode, isVisibleInView, rigByIdSlot } = c;
    clockSec = nowSec;
    renderer.getDrawingBufferSize(_vp);
    hudViewport.value.copy(_vp);
    hudDpr.value = renderer.getPixelRatio();
    // css px per world unit of HEIGHT (ortho, camera pitched 48 deg: vertical shrinks by cos)
    const cssH = _vp.y / Math.max(1e-3, hudDpr.value);
    const pxPerUnit = cssH * camera.zoom / Math.max(1e-3, camera.top - camera.bottom);
    const pxPerUnitY = pxPerUnit * Math.cos(48 * Math.PI / 180);
    // radio bubble: centre at +1.25 world, 1.35 world units tall (screen-facing sprite)
    const hudLiftWorld = Math.max(0, (HUD_TOP_PX + 2 + 0.6 * pxPerUnit) / Math.max(1e-3, pxPerUnitY) - 1.25);

    let humanAgent = null;
    let coneUsed = 0;
    const kFast = 1 - Math.exp(-18 * dt);
    const kMed = 1 - Math.exp(-10 * dt);
    const kSlow = 1 - Math.exp(-7 * dt);
    const P = pose;

    for (let i = 0; i < MAX_OPS; i++) {
      const rig = pool[i];
      if (i >= nAgents) {
        rig.root.visible = false;
        continue;
      }
      const ag = agents[i];
      const alive = Boolean(ag.alive) && !ag.downed;
      if (!alive || !isVisibleInView(ag.x, ag.y, ag.team)) {
        rig.root.visible = false;
        // positions are not tracked while hidden: restart motion state on reappearance
        const hid = ag.id ?? i;
        if (hid >= 0 && hid < 32) motion[hid].init = false;
        continue;
      }
      const aid = ag.id ?? i;
      const m = motion[aid & 31];
      const isHuman = c.humanActive && c.humanIdx >= 0 && (i === c.humanIdx || ag.id === c.humanIdx);
      if (isHuman) humanAgent = ag;
      if (aid >= 0 && aid < 32) rigByIdSlot[aid] = rig;

      const team = ag.team === 1 ? 1 : 0;
      const role = clamp(ag.role ?? 1, 0, 2);
      const wIdx = (ag.weapon === 0 || ag.weapon === 1 || ag.weapon === 2) ? ag.weapon : role;
      const helmet = Boolean(ag.has_helmet);
      const shieldUp = Boolean(ag.shield_up);
      const backShield = role === 0 && !shieldUp && (ag.shield_hp ?? 1) > 0;
      const aim = ag.aim || 0;
      // `prone` is the sim's effective state; during a posture shift the body is on its way to the other one
      const wantProne = Boolean(ag.prone) !== Boolean(ag.posture_shift);

      // Geometry/material variants: swapped only on change (no recompiles)
      const gk = team * 12 + role * 4 + (helmet ? 2 : 0) + (backShield ? 1 : 0);
      if (gk !== rig.geomKey) {
        rig.geomKey = gk;
        rig.skin.geometry = bodyGeom(team, role, helmet, backShield);
        rig.sil.geometry = rig.skin.geometry;
      }
      if (rig.team !== team || rig.wIdx !== wIdx) {
        rig.weapon.geometry = weaponGeoms[team][wIdx];
        rig.wIdx = wIdx;
      }
      if (rig.team !== team) {
        rig.team = team;
        rig.mat.userData.u.uRim.value.copy(teamCol[team]).multiplyScalar(RIM_GAIN);
        rig.sil.material = matSil[team];
        rig.shieldVisor.material = matShieldVisor[team];
        rig.decalU.uTeam.value.copy(teamCol[team]).multiplyScalar(1.1);
        rig.decalU.uDashed.value = 1 - team;
        rig.hudU.uTeam.value.copy(teamCol[team]);
      }

      // ---- motion state (renderer-side, from displayed positions)
      if (rig.aid !== aid) {
        rig.aid = aid;
        m.init = false;
      }
      const jump = m.init ? Math.hypot(ag.x - m.x, ag.y - m.y) : 0;
      const fresh = !m.init || jump > 2.5;
      if (fresh) {
        m.init = true;
        m.x = ag.x; m.y = ag.y; m.vx = 0; m.vz = 0; m.speed = 0;
        m.torsoYaw = aim; m.legYaw = aim; m.turnRate = 0;
        m.crouchK = ag.crouched ? 1 : 0;
        // Start from the posture the operator is in, not the one it is shifting to, so one first
        // seen mid-dive or mid-get-up (fog reveal, replay seek) still plays the rest of the move.
        m.proneK = ag.prone ? 1 : 0;
        m.moveK = 0; m.sprintK = 0;
        m.leanK = clamp(ag.lean || 0, -1, 1);
        m.vaultP = 0; m.reloadK = 0; m.shieldK = shieldUp ? 1 : 0; m.blindK = 0;
        m.gph = (aid * 0.37) % 1; m.crawlPh = 0;
        m.hpLag = clamp((ag.hp || 0) / Math.max(1, ag.max_hp || 100), 0, 1);
        m.armorLag = (ag.max_armor || 0) > 0 ? clamp((ag.armor || 0) / ag.max_armor, 0, 1) : 0;
        m.lagHold = 0;
      }
      const dxp = ag.x - m.x;
      const dzp = ag.y - m.y;
      m.x = ag.x;
      m.y = ag.y;
      const kv = 1 - Math.exp(-dt / 0.13);
      m.vx += (dxp / dt - m.vx) * kv;
      m.vz += (dzp / dt - m.vz) * kv;
      m.speed = Math.hypot(m.vx, m.vz);
      const sp = m.speed;

      // Torso follows aim; legs follow movement (clamped relative to torso, backpedal aware)
      const prevTorso = m.torsoYaw;
      m.torsoYaw = approachAngle(m.torsoYaw, aim, kFast);
      const tr = wrapPi(m.torsoYaw - prevTorso) / dt;
      m.turnRate += (tr - m.turnRate) * kMed;
      let legTarget = m.torsoYaw;
      m.strideSign = 1;
      if (sp > 0.35) {
        const moveAng = Math.atan2(m.vz, m.vx);
        let rel = wrapPi(moveAng - m.torsoYaw);
        if (Math.abs(rel) > 1.95) {
          rel = wrapPi(rel + Math.PI);
          m.strideSign = -1;
        }
        legTarget = m.torsoYaw + clamp(rel, -1.15, 1.15);
      }
      m.legYaw = approachAngle(m.legYaw, legTarget, kMed);

      // Pose blends (including B10 channeling kneel when calm & shield-down inside an active site)
      let inSiteChan = false;
      if (!ag.vaulting && !shieldUp && ag.last_act !== 1 && ag.last_act !== 2 && sp <= 2.05) {
        const sa = frame.site_a;
        const sb = frame.site_b;
        const inA = sa && Math.hypot(ag.x - sa[0], ag.y - sa[1]) <= (sa[2] || 3.5);
        const inB = sb && Math.hypot(ag.x - sb[0], ag.y - sb[1]) <= (sb[2] || 3.5);
        const armedSite = frame.armed_site === 1 ? 1 : frame.armed_site === 2 ? 2 : frame.site_a_armed ? 1 : frame.site_b_armed ? 2 : 0;
        if (armedSite === 0 && team === 0 && ((inA && (frame.site_a_prog || 0) > 0) || (inB && (frame.site_b_prog || 0) > 0))) {
          inSiteChan = true;
        } else if (armedSite === 1 && team === 1 && inA && (frame.defuse_prog || 0) > 0) {
          inSiteChan = true;
        } else if (armedSite === 2 && team === 1 && inB && (frame.defuse_prog || 0) > 0) {
          inSiteChan = true;
        }
      }
      const crouch = (Boolean(ag.crouched) || inSiteChan) && !ag.vaulting;
      m.crouchK += ((crouch ? 1 : 0) - m.crouchK) * kMed;
      // the dive and the get-up last exactly as long as the sim's posture shift
      if (wantProne && !ag.vaulting) m.proneK = Math.min(1, m.proneK + dt / PRONE_DOWN_S);
      else m.proneK = Math.max(0, m.proneK - dt / PRONE_UP_S);
      m.moveK += (clamp((sp - 0.25) / 0.8, 0, 1) - m.moveK) * kMed;
      m.sprintK += (((ag.last_act === 1 && sp > 3.2) ? 1 : 0) - m.sprintK) * kMed;
      const leanTarget = (!ag.vaulting && !shieldUp) ? clamp(ag.lean || 0, -1, 1) : 0;
      m.leanK += (leanTarget - m.leanK) * kFast;
      if (ag.vaulting) m.vaultP = Math.min(1, m.vaultP + dt * 3.2);
      else m.vaultP = Math.max(0, m.vaultP - dt * 4.5);
      const reloadProg = clamp(ag.reload_frac ?? ag.reload_prog ?? 0, 0, 1);
      const reloading = Boolean(ag.reloading) || reloadProg > 0.005;
      m.reloadK += ((reloading ? 1 : 0) - m.reloadK) * kMed;
      m.shieldK += ((shieldUp ? 1 : 0) - m.shieldK) * kMed;
      const blind = (ag.blind_ticks || 0) > 0;
      m.blindK += ((blind ? 1 : 0) - m.blindK) * kSlow;
      m.recoilT += dt;
      m.flinchT += dt;

      const tNow = nowSec;
      const cK = m.crouchK;
      const pk = m.proneK;
      const pe = smooth01(pk); // prone weight
      const peH = 1 - (1 - pk) * (1 - pk); // the hips drop first...
      const peP = smooth01((pk - 0.12) / 0.8); // ...then the chest goes down
      const mvK = m.moveK;
      const spr = m.sprintK * (1 - pe);
      const run = clamp(sp / 4.5, 0, 1);
      const kneel = cK * (1 - mvK) * (1 - pe);
      const up = 1 - pe; // weight of everything that only makes sense on the feet
      const vs = Math.sin(m.vaultP * Math.PI);
      const lift = vs * 1.0;

      if (fresh) plantFeet(m, kneel, ag.x, ag.y);
      stepGait(m, kneel, ag.x, ag.y, dt, kFast);
      if (pk > 0.5) m.crawlPh = (m.crawlPh + (sp * dt) / 0.95) % 1;
      const gp = m.gph * TAU;
      const sg = Math.sin(gp);
      const crawl = clamp(sp / 0.5, 0, 1) * pe;
      const cph = m.crawlPh * TAU;
      const scr = Math.sin(cph) * crawl;

      const cy = Math.cos(m.torsoYaw);
      const sy = Math.sin(m.torsoYaw);
      const relLeg = clamp(wrapPi(m.legYaw - m.torsoYaw), -1.2, 1.2);
      const fwd = sp > 0.01 ? (m.vx * cy + m.vz * sy) / Math.max(sp, 1e-3) : 0;
      const blindWob = m.blindK * (Math.sin(tNow * 3.1 + aid) * 0.35 + Math.sin(tNow * 7.3 + aid * 2) * 0.12);
      const breath = Math.sin(tNow * 1.9 + aid * 1.7);
      const kick = m.recoilT < 0.6 ? m.recoilAmp * Math.exp(-m.recoilT * 16) : 0;
      let flP = 0; // flinch: pitch, roll, shove
      let flR = 0;
      let flX = 0;
      let flZ = 0;
      if (m.flinchT < 0.7) {
        const f = Math.exp(-m.flinchT * 11);
        const lx = m.fdx * cy + m.fdz * sy;
        const lz = -m.fdx * sy + m.fdz * cy;
        flP = lx * 0.3 * f;
        flR = lz * 0.3 * f;
        flX = lx * 0.07 * f;
        flZ = lz * 0.07 * f;
      }

      // ---- torso
      // Vertical bob: lowest in the middle of each foot's ground contact (twice per cycle)
      const bob = -(0.012 + 0.009 * Math.min(sp, 7.2)) * mvK * up * Math.cos(2 * gp - m.gduty * Math.PI);
      const hUp = H_STAND - 0.03 * run - 0.05 * spr + 0.004 * breath * (1 - mvK);
      const hLow = lerp(H_KNEEL, H_DUCK, mvK);
      P.px = lerp(-0.03 * kneel + flX, PRONE_X, pe);
      P.py = lerp(lerp(hUp, hLow, cK) + bob, H_PRONE, peH);
      P.pz = (m.leanK * 0.14 - 0.022 * sg * mvK + flZ) * up;
      P.pYaw = (relLeg * 0.55 - 0.13 * sg * mvK) * up - 0.1 * scr;
      P.pPitch = lerp(lerp(0.03 + 0.05 * run * fwd + 0.1 * spr, lerp(0.05, 0.3, mvK), cK) + 0.3 * vs, 1.47, peP);
      P.pRoll = 0.04 * sg * mvK * up;
      const roll = clamp(m.turnRate * 0.045, -0.16, 0.16) + m.blindK * Math.sin(tNow * 5.2 + aid) * 0.16 + m.leanK * 0.2094 + flR;
      // bladed firing stance: support shoulder forward; squared up behind a shield or at a sprint
      const blade = 0.42 * (1 - m.sprintK) * (1 - m.shieldK) * (1 - 0.4 * pe);
      P.cYaw = blade + (0.11 + 0.14 * spr) * sg * mvK * up + 0.12 * scr + blindWob * 0.4;
      P.cPitch = lerp(lerp(0.05 + 0.09 * run * fwd + 0.27 * spr + 0.012 * breath, lerp(0.2, 0.48, mvK), cK) + 0.3 * vs, 1.2, peP)
        + flP - kick * 0.05;
      P.cRoll = roll * (1 - 0.7 * pe);
      P.hYaw = blindWob * 0.8;
      P.hPitch = lerp(0.07 + 0.08 * spr + 0.1 * cK, 0.2, pe) + 0.35 * m.blindK + flP * 0.5;
      P.hRoll = roll * 0.4 * up;
      solveTorso(P);

      // ---- feet
      const F = P.foot;
      const legW = smooth01((pk - 0.2) / 0.7); // legs kick back into the prone position
      const cr = Math.cos(relLeg);
      const sr = Math.sin(relLeg);
      for (let s = 0; s < 2; s++) {
        const o = s * 9;
        const dxw = (m.ftx[s] - ag.x) / BODY_SCALE;
        const dzw = (m.ftz[s] - ag.y) / BODY_SCALE;
        let ax = dxw * cy + dzw * sy;
        let ay = ANKLE_H + m.fty[s];
        let az = -dxw * sy + dzw * cy;
        // toes drop while the foot is in the air (heel kick); the kneeling foot rests on its toes
        let tp = clamp(m.fty[s] * 3.2, 0, 1.0);
        let kx = cr;
        let ky = 0.3;
        let kz = sr;
        if (s === 1 && kneel > 0.001) {
          const kn = kneel * (m.fmode[1] === 0 ? 1 : 0.5);
          tp = Math.max(tp, 1.15 * kn);
          ay += 0.03 * kn;
          kx = lerp(kx, 0.55, kn);
          ky = lerp(ky, -1, kn);
          kz = lerp(kz, 0.1, kn);
        }
        if (vs > 0.001) {
          // hurdle: lead leg tucked forward, trail leg folded back
          ax = lerp(ax, s ? -0.28 : 0.3, vs);
          ay = lerp(ay, P.py - (s ? 0.36 : 0.5), vs);
          az = lerp(az, s ? 0.12 : -0.12, vs);
          tp = lerp(tp, s ? 0.9 : 0.2, vs);
        }
        const ctp = Math.cos(tp);
        let tx = cr * ctp;
        let ty = -Math.sin(tp);
        let tz = sr * ctp;
        if (legW > 0) {
          // prone: legs trail flat behind, toes out; the crawl draws one knee up at a time
          const sgn = s ? 1 : -1;
          const pull = Math.max(0, s ? -scr : scr);
          ax = lerp(ax, P.px - 0.75 + 0.27 * pull, legW);
          ay = lerp(ay, 0.05, legW);
          az = lerp(az, sgn * (0.17 + 0.17 * pull), legW);
          tx = lerp(tx, -0.8, legW);
          ty = lerp(ty, -0.12, legW);
          tz = lerp(tz, sgn * 0.58, legW);
          kx = lerp(kx, 0.3, legW);
          ky = lerp(ky, 0.08, legW);
          kz = lerp(kz, sgn, legW);
        }
        F[o] = ax; F[o + 1] = ay; F[o + 2] = az;
        F[o + 3] = tx; F[o + 4] = ty; F[o + 5] = tz;
        F[o + 6] = kx; F[o + 7] = ky; F[o + 8] = kz;
      }

      // ---- weapon: blend of the aimed, sprint (high port), shield (lowered) and prone holds
      const S = P.shoulder;
      const C = P.chest;
      const wSpr = spr * (1 - m.shieldK);
      const wSh = m.shieldK * up;
      const aimBob = 0.012 * mvK * Math.sin(2 * gp + 0.6) + 0.005 * breath;
      let gx = S[3] + 0.245;
      let gy = S[4] - 0.1 + aimBob;
      let gz = S[5] - 0.115;
      let wYaw = 0.012 * Math.sin(tNow * 1.3 + aid * 2.1) * (1 - mvK);
      let wPitch = 0.01 * breath;
      let wRoll = 0;
      if (wSpr > 0.001) {
        gx = lerp(gx, C[0] + 0.17 + 0.03 * sg, wSpr);
        gy = lerp(gy, C[1] + 0.1 + 0.03 * Math.sin(2 * gp), wSpr);
        gz = lerp(gz, C[2] + 0.13, wSpr);
        wYaw = lerp(wYaw, -0.95 + 0.08 * sg, wSpr);
        wPitch = lerp(wPitch, 0.4, wSpr);
      }
      if (wSh > 0.001) {
        gx = lerp(gx, C[0] + 0.16, wSh);
        gy = lerp(gy, C[1] + 0.03, wSh);
        gz = lerp(gz, C[2] + 0.25, wSh);
        wYaw = lerp(wYaw, 0.18, wSh);
        wPitch = lerp(wPitch, -0.35, wSh);
      }
      if (pe > 0.001) {
        gx = lerp(gx, PRONE_X + 0.7 + 0.03 * scr, pe);
        gy = lerp(gy, 0.215, pe);
        gz = lerp(gz, 0.085, pe);
        wYaw = lerp(wYaw, 0.06 * scr, pe);
        wPitch = lerp(wPitch, 0, pe);
      }
      // reload: muzzle up, canted, pulled in; blind: sagging; recoil: kick back and up
      wPitch += 0.55 * m.reloadK - 0.45 * m.blindK + kick * 0.11;
      wYaw += 0.2 * m.reloadK;
      wRoll += 0.45 * m.reloadK;
      gx -= 0.05 * m.reloadK;
      gy -= 0.03 * m.reloadK;
      const cwp = Math.cos(wPitch);
      const swp = Math.sin(wPitch);
      const cwy = Math.cos(wYaw);
      const swy = Math.sin(wYaw);
      const fx = cwp * cwy;
      const fy = swp;
      const fz = cwp * swy;
      // up = pitched up vector rolled about the barrel (roll > 0 cants the top to the right)
      const u0x = -swp * cwy;
      const u0y = cwp;
      const u0z = -swp * swy;
      const crw = Math.cos(wRoll);
      const srw = Math.sin(wRoll);
      const ux = u0x * crw + (fy * u0z - fz * u0y) * srw;
      const uy = u0y * crw + (fz * u0x - fx * u0z) * srw;
      const uz = u0z * crw + (fx * u0y - fy * u0x) * srw;
      gx -= fx * kick * 0.07;
      gy -= fy * kick * 0.07;
      gz -= fz * kick * 0.07;
      setBoneXY(rig.weapon, gx, gy, gz, fx, fy, fz, ux, uy, uz);

      // ---- hands follow the weapon
      const H = P.hand;
      const ws = WEAPON_SCALE;
      // trigger hand on the grip
      H[6] = gx - ux * 0.05 * ws;
      H[7] = gy - uy * 0.05 * ws;
      H[8] = gz - uz * 0.05 * ws;
      H[9] = lerp(-0.25, 0.1, pe);
      H[10] = lerp(-0.75, -1, pe);
      H[11] = lerp(0.6, 0.5, pe);
      // support hand under the barrel
      const sup = WEAPON_SUPPORT[wIdx] * ws;
      let lx = gx + fx * sup - ux * 0.015 * ws;
      let ly = gy + fy * sup - uy * 0.015 * ws;
      let lz = gz + fz * sup - uz * 0.015 * ws;
      if (m.reloadK > 0.001) {
        // magazine change: the hand drops from the magazine well and comes back up
        const cyc = wIdx === 0 ? 0.5 - 0.5 * Math.cos(reloadProg * TAU * 5) : Math.sin(Math.PI * clamp((reloadProg - 0.08) / 0.7, 0, 1));
        const down = (0.14 + 0.14 * cyc) * ws;
        const k = m.reloadK * (1 - smooth01((reloadProg - 0.85) / 0.15));
        lx = lerp(lx, gx + fx * 0.13 * ws - ux * down, k);
        ly = lerp(ly, gy + fy * 0.13 * ws - uy * down, k);
        lz = lerp(lz, gz + fz * 0.13 * ws - uz * down, k);
      }
      if (wSh > 0.001) {
        // the support arm carries the shield
        lx = lerp(lx, C[0] + 0.36, wSh);
        ly = lerp(ly, C[1] + 0.16, wSh);
        lz = lerp(lz, C[2] - 0.1, wSh);
      }
      if (m.blindK > 0.001) {
        // shielding the eyes
        const k = m.blindK * up * (1 - wSh);
        lx = lerp(lx, P.neck[0] + 0.19, k);
        ly = lerp(ly, P.neck[1] + 0.15, k);
        lz = lerp(lz, P.neck[2] - 0.03, k);
      }
      H[0] = lx; H[1] = ly; H[2] = lz;
      H[3] = lerp(0.05, 0.1, pe);
      H[4] = lerp(-0.9, -1, pe);
      H[5] = lerp(-0.42, -0.5, pe);
      applyPose(rig.bones, P);

      rig.body.position.y = lift;
      rig.body.rotation.y = -m.torsoYaw;
      rig.mat.userData.u.uFlash.value = m.flinchT < 0.3 ? 0.85 * Math.exp(-m.flinchT * 20) : 0;
      rig.shieldGroup.visible = m.shieldK > 0.05 || shieldUp;
      rig.shieldGroup.position.set(P.px + 0.08, P.py + 0.24, P.pz);
      rig.shieldGroup.scale.setScalar(0.9 * Math.max(0.05, m.shieldK));

      // muzzle in root space (relative to the operator) and in the world
      const mzl = WEAPON_MUZZLE[wIdx] * ws;
      const mbx = gx + fx * mzl + ux * WEAPON_BORE_Y * ws;
      const mby = gy + fy * mzl + uy * WEAPON_BORE_Y * ws;
      const mbz = gz + fz * mzl + uz * WEAPON_BORE_Y * ws;
      const mrx = (mbx * cy - mbz * sy) * BODY_SCALE;
      const mry = mby * BODY_SCALE + lift;
      const mrz = (mbx * sy + mbz * cy) * BODY_SCALE;
      m.mzx = ag.x + mrx;
      m.mzy = mry;
      m.mzz = ag.y + mrz;
      m.mzOk = true;

      // ---- ground decal
      const du = rig.decalU;
      du.uAim.value = Math.atan2(sy, cy);
      du.uTime.value = tNow;
      // contact shadow: a round blob under the feet, stretched back under a prone body
      du.uShadowR.value = lerp(0.62, 0.5, pe) + lift * 0.25;
      du.uShadowA.value = 0.55 / (1 + lift * 0.8);
      du.uShadowLen.value = 1 + 0.8 * pe;
      du.uShadowOff.value = 0.36 * pe;
      if (isHuman) {
        du.uTeam.value.copy(goldCol);
        du.uRing.value = 0.75 + 0.25 * Math.sin(tNow * 8);
      } else {
        du.uTeam.value.copy(teamCol[team]).multiplyScalar(1.1);
        du.uRing.value = 0.82;
      }
      const suppression = ag.suppression || 0;
      if (blind) {
        du.uStatusCol.value.copy(blindCol).multiplyScalar(1.4);
        du.uStatus.value = 0.7 + 0.3 * Math.sin(tNow * 30);
      } else if (suppression > 0.15) {
        du.uStatusCol.value.copy(fireCol);
        du.uStatus.value = clamp(0.12 + suppression * 0.35, 0, 0.45) * (0.75 + 0.25 * Math.sin(tNow * 25 + i));
      } else if (ag.in_cover) {
        du.uStatusCol.value.copy(teamEdgeCol[team]);
        du.uStatus.value = 0.38;
      } else {
        du.uStatus.value = 0;
      }
      du.uReload.value = reloading ? 1 - reloadProg : -1;
      const followed = c.followAgentId !== null && c.followAgentId !== undefined && c.followAgentId === aid;
      du.uSelect.value = followed ? 1 : 0;
      du.uSelectCol.value.copy(whiteCol);

      // ---- barrel spread wedge (root space, from the muzzle, along the aim)
      if (!reloading && m.shieldK < 0.5 && m.blindK < 0.5 && wSpr < 0.5) {
        const sprd = clamp(ag.spread_rad ?? 0.045, 0.006, 0.45);
        const wLen = wIdx === 2 ? 4.8 : wIdx === 0 ? 2.8 : 3.6;
        const a = m.torsoYaw;
        const wp = rig.wedgePos;
        wp[0] = mrx; wp[1] = mry; wp[2] = mrz;
        wp[3] = mrx + Math.cos(a - sprd) * wLen; wp[4] = mry; wp[5] = mrz + Math.sin(a - sprd) * wLen;
        wp[6] = mrx + Math.cos(a + sprd) * wLen; wp[7] = mry; wp[8] = mrz + Math.sin(a + sprd) * wLen;
        rig.wedgeGeom.attributes.position.needsUpdate = true;
        rig.wedgeMat.opacity = sprd < 0.0524 ? 0.12 : 0.07;
        rig.wedge.visible = true;
      } else {
        rig.wedge.visible = false;
      }

      // ---- HUD bars with delayed-damage chunk
      const maxHp = Math.max(1, ag.max_hp || 100);
      const hpF = clamp((ag.hp || 0) / maxHp, 0, 1);
      const maxAr = ag.max_armor || 0;
      const arF = maxAr > 0 ? clamp((ag.armor || 0) / maxAr, 0, 1) : 0;
      if (hpF < m.hpLag - 1e-4 || arF < m.armorLag - 1e-4) {
        if (m.lagHold <= 0) m.lagHold = 0.45;
      }
      if (m.lagHold > 0) {
        m.lagHold -= dt;
      } else {
        m.hpLag = Math.max(hpF, m.hpLag - dt * 0.9);
        m.armorLag = Math.max(arF, m.armorLag - dt * 0.9);
      }
      if (hpF > m.hpLag) m.hpLag = hpF;
      if (arF > m.armorLag) m.armorLag = arF;
      const hu = rig.hudU;
      hu.uHp.value = hpF;
      hu.uHpLag.value = m.hpLag;
      hu.uArmor.value = arF;
      hu.uArmorLag.value = m.armorLag;
      hu.uHasArmor.value = maxAr > 0 ? 1 : 0;
      hu.uRole.value = role;
      hu.uSmokes.value = Math.min(3, ag.smoke_ammo ?? ag.smokes ?? 0);
      hu.uHuman.value = isHuman ? 1 : 0;
      hu.uLow.value = hpF < 0.3 ? 0.5 + 0.5 * Math.sin(tNow * 9) : 0;
      // the bars ride just above the helmet, whatever the posture
      rig.hud.position.y = P.headTop * BODY_SCALE + lift + 0.16;
      rig.hudSprite.position.y = rig.hud.position.y + hudLiftWorld;

      rig.root.position.set(ag.x, 0, ag.y);
      rig.root.visible = true;

      // ---- vision cone
      const showCone = viewMode === 'xray' || (viewMode === 'blue' && ag.team === 1) || (viewMode === 'red' && ag.team === 0);
      if (showCone && coneUsed < MAX_CONES) {
        updateCone(conePool[coneUsed++], ag, c.fovDeg, c.visRange, viewMode === 'xray');
      }
    }
    for (let i = coneUsed; i < MAX_CONES; i++) conePool[i].mesh.visible = false;

    // corpses: advance falls
    for (let i = 0; i < MAX_DOWNED; i++) {
      const s = corpses[i];
      if (s.active && !s.done) poseCorpse(s);
    }
    return humanAgent;
  }

  // Geometries and materials are tracked by the caller; the bone textures are ours.
  function dispose() {
    for (let i = 0; i < skeletons.length; i++) skeletons[i].dispose();
  }

  return { beginFrame, update, recordDowned, clearDowned, reconcileDowned, muzzleOf, dispose };
}
