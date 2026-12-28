/**
 * Shared constants, palette tables, math helpers and pure pose/impact evaluators
 * for the 2.5D operator rig (flat module imported by ops_*.js and operators.js).
 */
import * as THREE from '../vendor/three.module.min.js';
import { PALETTE, HDR, setOverlay } from './common.js?v=25';

export const TAU = Math.PI * 2;
export const HUD_TOP_PX = 9 + 13 * 0.5; // uOffset.y + uSize.y / 2: top of the bars above the anchor, css px
export const BODY_SCALE = 1.1;
export const SIDEARM_SCALE = 0.76; // knives: authored geometry -> service size
export const SIDEARM_SCALE_BY_TEAM = [0.535, 0.605]; // X length: Makarov PM (~162 mm) / Glock 19 (~186 mm)
export const SIDEARM_SCALE_YZ_BY_TEAM = [0.625, 0.605]; // Y/Z height & width: Makarov PM (~127 x 34 mm grip-fitted) / Glock 19 (~136 x 32 mm incl. sights/light)
export const LONG_GUN_WIDEN = 1.18;
export const WEAPON_MUZZLE_BY_TEAM = [
  [0.62, 0.58, 0.80, 0.200 * SIDEARM_SCALE_BY_TEAM[0], 0.35 * SIDEARM_SCALE],
  [0.62, 0.58, 0.80, 0.200 * SIDEARM_SCALE_BY_TEAM[1], 0.35 * SIDEARM_SCALE],
];
export const WEAPON_MUZZLE = [0.62, 0.58, 0.80, 0.200 * SIDEARM_SCALE_BY_TEAM[1], 0.35 * SIDEARM_SCALE]; // grip-relative, before weapon scale (default pistol = Glock 19)
export function weaponMuzzle(w, team = 1) {
  const row = WEAPON_MUZZLE_BY_TEAM[team === 0 ? 0 : 1];
  return row[w] ?? WEAPON_MUZZLE[w];
}
export const WEAPON_BORE_Y = 0.05; // bore axis above the grip, before weapon scale
export const WEAPON_SUPPORT = [0.27, 0.31, 0.38, 0.025, 0.0]; // support-hand position along the barrel, before weapon scale
export const WEAPON_SUPPORT_Y = [-0.012, 0.006, 0.006, -0.015, -0.015]; // support palm height: just under the forend
export const WEAPON_SCALE = 1.08;
// Reload anchors in the weapon frame, indexed [team][weapon]. MAG: where the hand holds the magazine
// base. CHARGE: charging handle / slide [forward, up, right, stroke].
const PIS0 = SIDEARM_SCALE_BY_TEAM[0];
const PIS1 = SIDEARM_SCALE_BY_TEAM[1];
const PIS0_Y = SIDEARM_SCALE_YZ_BY_TEAM[0];
const PIS1_Y = SIDEARM_SCALE_YZ_BY_TEAM[1];
export const WEAPON_MAG_GRIP = [
  [null, [0.179, -0.124], [0.143, -0.068], [-0.029 * PIS0, -0.086 * PIS0_Y], null],
  [null, [0.135, -0.127], [0.130, -0.104], [-0.030 * PIS1, -0.094 * PIS1_Y], null],
];
// Lowest corner of a seated rifle magazine, for floor clearance during rolls: [team][weapon] = [forward, up].
export const WEAPON_MAG_BOTTOM = [
  [null, [0.151, -0.155], [0.112, -0.088]],
  [null, [0.110, -0.153], [0.097, -0.123]],
];
export const WEAPON_CHARGE = [
  [null, [0.122, 0.064, 0.042, 0.062], [0.122, 0.064, 0.042, 0.062], [0.012 * PIS0, 0.056 * PIS0_Y, -0.024 * PIS0_Y, 0.068 * PIS0], null],
  [null, [-0.044, 0.080, -0.028, 0.070], [-0.044, 0.080, -0.028, 0.070], [0.012 * PIS1, 0.056 * PIS1_Y, -0.024 * PIS1_Y, 0.068 * PIS1], null],
];
export const RECOIL_AMP = [1.0, 0.42, 0.78, 0.34, 0.0];
export const RECOIL_DECAY = [12, 19, 14, 26, 16];
export const RECOIL_PITCH = [0.17, 0.11, 0.15, 0.26, 0];
export const RECOIL_KICK = [0.095, 0.065, 0.085, 0.055, 0];
export const BURST_AMP = [0.12, 0.38, 0.28, 0.22, 0];
export const BURST_CLIMB = [0.03, 0.065, 0.055, 0.045, 0];
export const BURST_DECAY = [2.8, 4.2, 3.0, 5.5, 4.5];
export const BURST_SPAN = [0.0, 0.19, 0.0, 0.32, 0]; // matches sim fire_cd (AR/AK 3t=0.15s auto, Pistol 5t=0.25s rapid; pump SG/DMR recover)
export const ARM_IK_MAX = 0.550; // < UARM + FARM (0.560): prevents full-extension arm lock & floating grip
export const DRAW_TICKS = [8, 8, 8, 5, 4];
export const MELEE_TICKS = 6;
// Tunables that depend on the light rig / post owned by other slices.
export const RIM_GAIN = 0.28; // subtle team rim (grazing shoulder/helmet silhouette only, zero neon outline)
export const CONE_Y = 0.03;
export const CONE_STRENGTH = 0.26; // near-field cone colour (x team colour), max-blended over the floor
export const CONE_STRENGTH_XRAY = 0.18;

// Skeleton: bone indices and segment lengths (body units, before BODY_SCALE).
export const B_PELVIS = 0;
export const B_CHEST = 1;
export const B_HEAD = 2;
export const B_THIGH_L = 3;
export const B_SHIN_L = 4;
export const B_FOOT_L = 5;
export const B_THIGH_R = 6;
export const B_SHIN_R = 7;
export const B_FOOT_R = 8;
export const B_UARM_L = 9;
export const B_FARM_L = 10;
export const B_UARM_R = 11;
export const B_FARM_R = 12;
export const N_BONES = 13;
export const THIGH = 0.4;
export const SHIN = 0.4;
export const ANKLE_H = 0.075; // ankle joint above the sole
export const HIP_W = 0.105; // hip joint, half width
export const SPINE = 0.19; // hip centre -> chest pivot (waist)
export const SHOULDER_Y = 0.29; // chest pivot -> shoulder line
export const SHOULDER_W = 0.225;
export const NECK_Y = 0.365;
export const HEAD_SCALE = 0.72; // adult head-group scale about B_HEAD origin (neck joint)
export const HEAD_C = 0.15 * HEAD_SCALE; // neck joint -> head centre
export const HEAD_TOP = 0.367 * HEAD_SCALE; // neck joint -> top of the tallest helmet (0.264 before BODY_SCALE)
export const UARM = 0.28;
export const FARM = 0.28; // elbow -> palm centre

// Postures (pelvis height above the ground, body units)
export const H_STAND = 0.860;
export const H_DUCK = 0.6; // crouch-walk
export const H_KNEEL = 0.455; // one knee down
export const H_PRONE = 0.145;
export const PRONE_X = -0.3; // prone pelvis sits this far behind the simulated position (head just ahead of it)
export const PRONE_DOWN_S = 0.4; // sim: 8 ticks to drop prone
export const PRONE_UP_S = 0.5; // sim: 10 ticks to get back up
export const STANCE_REACH = 0.72; // ground distance a planted foot covers under the hip (longer strides fly)
export const TOE_PIVOT = 0.15; // ball-of-foot pivot ahead of the ankle on the sole (body units)
export const LEG_REACH = (THIGH + SHIN) * 0.95; // target leg length before the pelvis yields
export const ROLL_START = 0.16; // trailing distance behind the hip where heel rise begins
export const ROLL_SPAN = 0.26; // trailing span over which heel rise reaches full pitch
export const ROLL_MAX = 0.78; // max trailing-foot toe-pivot pitch (rad)
export const PELVIS_DROP_MAX = 0.10; // max reach-driven pelvis drop (body units)

// Role-differentiated standing ready stances (0 = Breacher, 1 = Smoker, 2 = Scout) & calm idle
export const IDLE_IN_TAU = 0.7; // slow calm-idle ease-in time constant (s)
export const IDLE_OUT_TAU = 0.035; // fast ease-out time constant (s): <0.05 within ~0.11 s (<0.2 s w/ 20 Hz tick latency)
export const ROLE_FOOT_HALF_W = [0.035, 0.0, -0.02]; // standing half-width delta (world units, added to 0.12)
export const ROLE_FOOT_STAGGER = [-0.02, 0.0, 0.025]; // standing fore/aft stagger delta (world units)
export const ROLE_BLADE_DELTA = [-0.14, 0.0, 0.14]; // standing torso blade angle delta (rad, added to 0.42)
export const ROLE_HIP_SHIFT = [0.012, 0.026, 0.016]; // per-id lateral pelvis weight-shift amplitude (body units)
export const ROLE_WEAP_X = [-0.012, 0.0, 0.015]; // standing ready weapon fore/aft offset (body units)
export const ROLE_WEAP_Y = [-0.008, 0.0, 0.024]; // standing ready weapon vertical offset (body units)
export const ROLE_WEAP_PITCH = [-0.045, 0.0, 0.028]; // standing ready weapon pitch offset (rad)
export const ROLE_WEAP_ROLL = [0.035, 0.0, -0.025]; // standing ready weapon cant offset (rad)
export const IDLE_SWAY_Z = [0.024, 0.032, 0.028]; // calm-idle pelvis lateral sway amplitude (body units)
export const IDLE_HEAD_YAW = [0.28, 0.34, 0.4]; // calm-idle head-check yaw amplitude (rad, capped <= 0.45)
export const IDLE_WEAP_PITCH_BASE = [-0.068, -0.055, -0.04]; // calm-idle low-ready weapon pitch centre (rad)
export const IDLE_HEAD_YAW_CAP = 0.45;
export const IDLE_WEAP_YAW_CAP = 0.16;
export const IDLE_WEAP_PITCH_MIN = -0.16;
export const IDLE_WEAP_PITCH_MAX = 0.06;

// Material ID classes for procedural PBR micro-detail DataTextures (1 fetch per pixel)
export const MID_RIPSTOP = 0;   // CT/T combat shirt & trousers ripstop weave + cloth folds
export const MID_CORDURA = 1;   // heavy 1000D nylon plate carrier / MOLLE pouches
export const MID_KEVLAR = 2;    // matte pebbled ballistic composite helmet shell
export const MID_TITANIUM = 3;  // hammered/scuffed Altyn titanium / improvised bolted steel
export const MID_SKIN = 4;      // warm human skin with fine pore grain & subtle SSS
export const MID_KNIT = 5;      // ribbed knit wool balaclava / watch cap
export const MID_SHEMAGH = 6;   // woven diagonal keffiyeh / shemagh scarf
export const MID_LEATHER = 7;   // pebbled leather boots & tactical hard-knuckle gloves
export const MID_RUBBER = 8;    // vulcanized matte rubber soles / gaskets / pads / grips
export const MID_GUNMETAL = 9;  // parkerized directional brushed firearm receiver
export const MID_STEEL = 10;    // machined bare steel pivots, bolts, rails, blades
export const MID_WOOD = 11;     // oiled walnut shotgun / AK / SVD furniture
export const MID_POLYMER = 12;  // matte FDE / polymer stocks, grips, pouches
export const MID_OPTIC = 13;    // dark glossy anti-reflective lens / subtle strobe
export const MID_CANVAS = 14;   // weathered irregular slub canvas Chicom rig / burlap
export const MID_PATCH = 15;    // fuzzy Velcro loop / crisp team IFF armband tape

export const COL = {
  // Neutral / legacy-referenced handles
  fatigue: 0x3b4450,
  vest: 0x262b33,
  // CT (Blue / Defend): authentic RAID / GIGN deep navy-charcoal + crisp azure IFF accents
  ctFatigue: 0x4d5663,
  ctVest: 0x20262e,
  ctTrousers: 0x3f4752,
  ctHelmet: 0x2a3544,
  ctAzure: 0x2583c4,
  ctAzureDark: 0x185684,
  ctHeadsetOd: 0x5c6348, // olive-drab Peltor ComTac active headset cups
  ctHeadsetPad: 0x1b1e22,
  // T (Red / Attack): gritty insurgent / paramilitary khaki-olive, weathered brick-oxblood cloth bands (distinct from bright arterial blood)
  tFatigue: 0x82775a,
  tVest: 0x3f3327,
  tTrousers: 0x625b48,
  tAltyn: 0x433b35,
  tCrimson: 0x5c2320,
  tCrimsonBright: 0x6f2d26,
  tShemagh: 0x542420,
  tShemaghDark: 0x2d1513,
  // Shared tactical gear
  pouch: 0x232830,
  tPouch: 0x554938,
  trousers: 0x323b47,
  pad: 0x1d2126,
  boots: 0x232830,
  gloves: 0x29303a,
  head: 0xbc8c72,
  gun: 0x424a54,
  gunDark: 0x1c2025,
  gunPark: 0x3a424d,
  gunAnod: 0x586270,
  gunPoly: 0x30363f,
  gunRubber: 0x242830,
  wood: 0x6b4323,
  woodDark: 0x472a14,
  bakelite: 0x6e311a,
  fde: 0x827358,
  steel: 0x7f8996,
  shieldSteel: 0x333d49,
  canister: 0x525b66,
  shellRed: 0x8c281c,
  brass: 0x9c7b32,
  chemlight: 0x9c862a,
  carabinerBlue: 0x1f6ea3,
  opticCyan: 0x38bdf8,
  opticTint: 0x162938,
  ifakRed: 0xb82028,
  ifakWhite: 0xdcdcdc,
  tBoot: 0x3d2e22,
  tGlove: 0x3b2e23,
  brightSteel: 0xcad3dc,
  scoutDrab: 0x323834,
  tScoutBurlap: 0x5f5542,
  hair: 0x1d1814,
  skinBare: 0xc49173,
  skinShadow: 0x8f614c,
  eyeWhite: 0xd2c9bf,
  eyeDark: 0x1f1916,
  balaclava: 0x181b20,
  linerDark: 0x14171b,
};

// Per-vertex PBR pairs: [roughness, metalness]
export const MAT_FATIGUE = [0.90, 0.00];
export const MAT_SKIN = [0.62, 0.00];
export const MAT_WOOD = [0.56, 0.02];
export const MAT_RUBBER = [0.70, 0.02];
export const MAT_LEATHER = [0.58, 0.04];
export const MAT_FDE = [0.62, 0.04];
export const MAT_ARMOR = [0.90, 0.02];
export const MAT_ALTYN = [0.56, 0.32];
export const MAT_KEVLAR = [0.66, 0.06];
export const MAT_GUN = [0.34, 0.78];
export const MAT_GUN_PARK = [0.38, 0.38];
export const MAT_GUN_ANOD = [0.32, 0.55];
export const MAT_GUN_POLY = [0.60, 0.04];
export const MAT_STEEL = [0.22, 0.90];
export const MAT_OPTIC = [0.10, 0.86];

export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}
export function lerp(a, b, t) {
  return a + (b - a) * t;
}
export function smooth01(t) {
  t = clamp(t, 0, 1);
  return t * t * (3 - 2 * t);
}
export function wrapPi(a) {
  a = (a + Math.PI) % TAU;
  if (a < 0) a += TAU;
  return a - Math.PI;
}
export function approachAngle(cur, target, k) {
  return cur + wrapPi(target - cur) * k;
}

export const FLINCH_NONE = 0;
export const FLINCH_ARMOR_GRAZE = 1;
export const FLINCH_ARMOR_BREAK = 2;
export const FLINCH_FLESH_HEAVY = 3;
export const FLINCH_SHIELD_SHATTER = 4;

// Pure impact classifier (writes into optional `out` scratch object for 0 hot-path allocations).
export function classifyRigImpact(hpDrop, arDrop, curArmor, prevArmor, prevShieldHp, curShieldHp, hitKind, out = null) {
  const hpd = hpDrop > 0 ? hpDrop : 0;
  const ard = arDrop > 0 ? arDrop : 0;
  const cAr = curArmor > 0 ? curArmor : 0;
  const pAr = prevArmor > 0 ? prevArmor : 0;
  const pSh = prevShieldHp > 0 ? prevShieldHp : 0;
  const cSh = curShieldHp > 0 ? curShieldHp : 0;
  const hk = hitKind | 0;
  let kind = FLINCH_NONE;
  let severity = 0;
  if (pSh > 0.5 && cSh <= 0.5) {
    kind = FLINCH_SHIELD_SHATTER;
    severity = 1.0;
  } else if (pAr > 0.5 && cAr <= 0.5 && ard > 0.5) {
    kind = FLINCH_ARMOR_BREAK;
    severity = clamp(0.75 + (hpd + ard) / 80, 0.75, 1.0);
  } else if (hpd >= 18 || hk === 4 || (hpd > 0.5 && cAr <= 0.5)) {
    kind = FLINCH_FLESH_HEAVY;
    severity = clamp(0.55 + hpd / 55, 0.55, 1.0);
  } else if (ard > 0.5 && cAr > 0.5) {
    kind = FLINCH_ARMOR_GRAZE;
    severity = clamp(0.4 + ard / 45, 0.4, 0.85);
  } else if (hpd > 0.5) {
    kind = FLINCH_FLESH_HEAVY;
    severity = clamp(0.45 + hpd / 60, 0.45, 0.85);
  }
  if (out) {
    out.kind = kind;
    out.severity = severity;
    return out;
  }
  return { kind, severity };
}

export const THROW_SMOKE = 0;
export const THROW_FLASH = 1;
export const THROW_HE = 2;
export const THROW_DUR = 0.56;

export const BLIND_PH_WRAP = 100 * TAU;

export function classifyThrowKind(flKind) {
  if (flKind === 'he') return THROW_HE;
  if (flKind === 'flash') return THROW_FLASH;
  return THROW_SMOKE;
}

// Pure 4-beat biomechanical throw evaluator over THROW_DUR (writes into optional `out` for 0 hot-path allocations).
export function evalThrowPhase(throwT, throwKind, crouched, out = null) {
  const o = out || {
    u: 0, env: 0, p1: 0, p2: 0, p3: 0, p4: 0,
    pYaw: 0, pRoll: 0, px: 0, py: 0,
    cYaw: 0, cPitch: 0, cRoll: 0,
    underhand: 0, heGain: 1,
  };
  const active = throwT >= 0 && throwT < THROW_DUR;
  const u = active ? clamp(throwT / THROW_DUR, 0, 1) : (throwT >= THROW_DUR ? 1 : 0);
  const env = active ? smooth01(u / 0.12) * (1 - smooth01((u - 0.78) / 0.22)) : 0;
  const isHe = (throwKind | 0) === THROW_HE;
  const isSmoke = (throwKind | 0) === THROW_SMOKE;
  const c = crouched ? 1 : 0;
  const heGain = isHe ? 1.15 : 1.0;
  const underhand = isSmoke ? (c > 0.5 ? 1.0 : 0.45) : 0;

  const p1 = active ? smooth01(u / 0.14) * (1 - smooth01((u - 0.14) / 0.08)) : 0;
  const p2 = active ? smooth01((u - 0.14) / 0.16) * (1 - smooth01((u - 0.36) / 0.10)) : 0;
  const p3 = active ? smooth01((u - 0.36) / 0.14) * (1 - smooth01((u - 0.62) / 0.14)) : 0;
  const p4 = active ? smooth01((u - 0.58) / 0.14) * (1 - smooth01((u - 0.80) / 0.20)) : 0;

  o.u = u;
  o.env = env;
  o.p1 = p1;
  o.p2 = p2;
  o.p3 = p3;
  o.p4 = p4;
  o.underhand = underhand;
  o.heGain = heGain;

  if (env <= 0) {
    o.pYaw = 0; o.pRoll = 0; o.px = 0; o.py = 0;
    o.cYaw = 0; o.cPitch = 0; o.cRoll = 0;
    return o;
  }

  o.pYaw = (-0.05 * p1 + 0.24 * p2 - 0.18 * p3 - 0.10 * p4) * heGain * env;
  o.pRoll = (-0.02 * p1 + (0.08 + 0.04 * underhand) * p2 - 0.08 * p3 - 0.04 * p4) * heGain * env;
  o.px = (-0.015 * p1 - 0.045 * p2 + 0.055 * p3 + 0.030 * p4) * heGain * env;
  o.py = (-0.025 * p1 - (0.038 + 0.025 * underhand) * p2 - 0.048 * p3 - 0.025 * p4) * heGain * env;
  o.cYaw = (-0.10 * p1 + 0.56 * p2 - 0.46 * p3 - 0.24 * p4) * heGain * env;
  o.cPitch = (0.08 * p1 + (-0.14 + 0.18 * underhand) * p2 + 0.22 * p3 + 0.14 * p4) * heGain * env;
  o.cRoll = (-0.04 * p1 + (0.16 + 0.12 * underhand) * p2 - 0.15 * p3 - 0.07 * p4) * heGain * env;
  return o;
}

// Pure flash-blind onset, disorientation & recovery evaluator (writes into optional `out` for 0 hot-path allocations).
export function evalBlindReaction(blindOnsetT, blindRecT, blindK, blindPh, out = null) {
  const o = out || { onset: 0, rec: 0, shake: 0, browWipe: 0, sway: 0, tremor: 0 };
  const onset = (blindOnsetT >= 0 && blindOnsetT < 0.42) ? flEnv(blindOnsetT, 9.5, 0.30, 0.035) : 0;
  const rec = (blindRecT >= 0 && blindRecT < 0.55) ? smooth01(blindRecT / 0.08) * (1 - smooth01((blindRecT - 0.36) / 0.19)) : 0;
  const shake = rec > 0 ? Math.sin(blindRecT * 24.0) * rec : 0;
  const browWipe = (blindRecT >= 0 && blindRecT < 0.28) ? smooth01(blindRecT / 0.06) * (1 - smooth01((blindRecT - 0.12) / 0.16)) : 0;
  const bk = blindK > 0 ? blindK : 0;
  const sway = bk * (Math.sin(blindPh) * 0.72 + Math.sin(blindPh * 2.35) * 0.28);
  const tremor = bk * Math.sin(blindPh * 1.68 + 0.9);
  o.onset = onset;
  o.rec = rec;
  o.shake = shake;
  o.browWipe = browWipe;
  o.sway = sway;
  o.tremor = tremor;
  return o;
}

export const _thPhase = {
  u: 0, env: 0, p1: 0, p2: 0, p3: 0, p4: 0,
  pYaw: 0, pRoll: 0, px: 0, py: 0,
  cYaw: 0, cPitch: 0, cRoll: 0,
  underhand: 0, heGain: 1,
};
export const _blReact = { onset: 0, rec: 0, shake: 0, browWipe: 0, sway: 0, tremor: 0 };

export const WORK_NONE = 0;
export const WORK_PLANT = 1;
export const WORK_DEFUSE = 2;

// Pure objective work pose evaluator: differentiates planting (keypad + final arming press)
// vs defusing (tight urgent brace + probe-and-tug strokes). Writes into optional `out` (0 allocs).
export function evalObjectiveWorkPose(workKind, workPh, prog, fuseUrg, aid, out = null) {
  const o = out || {
    cPitch: 0, cYaw: 0, cRoll: 0,
    hPitch: 0, hYaw: 0, hRoll: 0,
    lx: 0.26, ly: 0.08, lz: -0.08,
    rx: 0.26, ry: 0.08, rz: 0.08,
    lPoleZ: -0.5, rPoleZ: 0.5, pressK: 0,
  };
  const wk = workKind | 0;
  const ph = Number.isFinite(workPh) ? workPh : 0;
  const a = Number.isFinite(aid) ? (aid | 0) : 0;
  if (wk === WORK_PLANT) {
    const p = Number.isFinite(prog) ? clamp(prog, 0, 1) : 0;
    const pressK = smooth01((p - 0.80) / 0.16);
    const tap = smooth01(Math.sin(ph) * 1.4);
    const g = smooth01((Math.sin(ph * 0.28 + a * 1.7) - 0.72) / 0.22) * (1 - 0.75 * pressK);
    const s = idHash(a, 9) > 0.5 ? 1 : -1;
    o.cPitch = clamp(0.30 + 0.06 * p + 0.06 * pressK, 0, 0.44);
    o.cYaw = -0.04 * Math.sin(ph * 0.5);
    o.cRoll = -0.03;
    o.hPitch = 0.34 - 0.18 * g + 0.05 * pressK;
    o.hYaw = clamp(s * 0.42 * g, -0.48, 0.48);
    o.hRoll = clamp(-s * 0.06 * g, -0.14, 0.14);
    o.lx = 0.25;
    o.ly = 0.075 + 0.010 * Math.sin(ph * 0.5) - 0.010 * pressK;
    o.lz = -0.095;
    o.rx = 0.28 + 0.022 * tap;
    o.ry = 0.095 + 0.032 * tap * (1 - 0.7 * pressK) - 0.025 * pressK;
    o.rz = 0.055 + 0.026 * Math.cos(ph * 0.7) * (1 - 0.6 * pressK);
    o.lPoleZ = -0.50;
    o.rPoleZ = 0.50;
    o.pressK = pressK;
    return o;
  }
  if (wk === WORK_DEFUSE) {
    const u = Number.isFinite(fuseUrg) ? clamp(fuseUrg, 0, 1) : 0;
    const sPh = Math.sin(ph);
    const tug = sPh > 0 ? sPh * sPh * sPh : 0;
    const g = smooth01((Math.sin(ph * 0.45 + a * 2.1) - 0.78) / 0.18) * (0.65 + 0.35 * u);
    o.cPitch = clamp(0.38 + 0.05 * u, 0, 0.44);
    o.cYaw = 0.035 * Math.sin(ph * 0.8);
    o.cRoll = 0.05 * Math.sin(ph * 0.6);
    o.hPitch = 0.40 - 0.26 * g;
    o.hYaw = clamp(0.24 * Math.sin(ph * 0.9) * g, -0.48, 0.48);
    o.hRoll = clamp(0.05 * Math.cos(ph * 0.9) * g, -0.14, 0.14);
    o.lx = 0.28;
    o.ly = 0.068 + 0.006 * Math.sin(ph * 0.9);
    o.lz = -0.075 + 0.008 * Math.sin(ph * 1.1);
    o.rx = 0.26 - 0.035 * tug;
    o.ry = 0.088 + 0.038 * tug + 0.005 * u * Math.sin(ph * 3.1);
    o.rz = 0.075 + 0.024 * Math.sin(ph * 1.5);
    o.lPoleZ = -0.58;
    o.rPoleZ = 0.58;
    o.pressK = 0;
    return o;
  }
  o.cPitch = 0; o.cYaw = 0; o.cRoll = 0;
  o.hPitch = 0; o.hYaw = 0; o.hRoll = 0;
  o.lx = 0.26; o.ly = 0.08; o.lz = -0.08;
  o.rx = 0.26; o.ry = 0.08; o.rz = 0.08;
  o.lPoleZ = -0.5; o.rPoleZ = 0.5; o.pressK = 0;
  return o;
}

// Pure field-medic triage pose evaluator (medic dressing strokes vs wounded patient relief).
// Writes into optional `out` (0 allocs).
export function evalMedicTriagePose(healPh, patientMode, aid, out = null) {
  const o = out || {
    cPitch: 0, cRoll: 0, hPitch: 0, hYaw: 0, hRoll: 0,
    dressX: 0, dressY: 0, dressZ: 0, braceY: 0, reliefK: 0,
  };
  const ph = Number.isFinite(healPh) ? healPh : 0;
  const a = Number.isFinite(aid) ? (aid | 0) : 0;
  if (patientMode) {
    const s06 = Math.sin(ph * 0.6);
    o.reliefK = 0.5 + 0.5 * s06;
    o.cPitch = 0.06 + 0.02 * s06;
    o.cRoll = 0.035 * s06;
    o.hPitch = 0.05 + 0.02 * s06;
    o.hYaw = 0;
    o.hRoll = 0.02 * s06;
    o.dressX = 0;
    o.dressY = 0;
    o.dressZ = 0;
    o.braceY = 0;
    return o;
  }
  const sPh = Math.sin(ph);
  const cPh = Math.cos(ph);
  const cHalf = Math.cos(ph * 0.5);
  o.cPitch = 0.24 + 0.03 * sPh;
  o.cRoll = -0.06 + 0.015 * cHalf;
  o.hPitch = 0.18 + 0.02 * sPh;
  o.hYaw = 0.05 * Math.sin(ph * 0.4 + a);
  o.hRoll = -0.03;
  o.dressX = 0.024 * cPh;
  o.dressY = 0.032 * sPh;
  o.dressZ = 0.018 * cHalf;
  o.braceY = -0.025 * (0.5 + 0.5 * sPh);
  o.reliefK = 0;
  return o;
}

export const _workPose = {
  cPitch: 0, cYaw: 0, cRoll: 0,
  hPitch: 0, hYaw: 0, hRoll: 0,
  lx: 0.26, ly: 0.08, lz: -0.08,
  rx: 0.26, ry: 0.08, rz: 0.08,
  lPoleZ: -0.5, rPoleZ: 0.5, pressK: 0,
};
export const _medicPose = {
  cPitch: 0, cRoll: 0, hPitch: 0, hYaw: 0, hRoll: 0,
  dressX: 0, dressY: 0, dressZ: 0, braceY: 0, reliefK: 0,
};
export const _healerByPatient = new Int8Array(32).fill(-1);

export function flEnv(t, decay, fadeStart, attack = 0.04) {
  return smooth01(t / attack) * Math.exp(-decay * Math.max(0, t - attack)) * (1 - smooth01((t - fadeStart) / 0.12));
}
// Pure deterministic integer hash -> [0, 1) for per-agent stance and calm-idle variation.
export function idHash(aid, salt) {
  let h = (Math.imul((aid | 0) + 1, 0x9e3779b1) ^ Math.imul((salt | 0) + 1, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
// Pre-allocated scratch for calm-idle evaluation (pure function of nowSec, aid, role; zero per-frame allocs).
// Layout: [0] pz, [1] py, [2] pYaw, [3] pRoll, [4] cYaw, [5] cRoll,
//         [6] hYaw, [7] hPitch, [8] hRoll, [9] wYaw, [10] wPitch, [11] wRoll, [12] gy, [13] gz.
export const _idle = new Float64Array(14);
export function evalCalmIdle(tNow, aid, role, out) {
  const r = clamp(role | 0, 0, 2);
  // 1. Slow asymmetric weight shift (period 5.5..9.0 s)
  const swayT = 5.5 + idHash(aid, 10) * 3.5;
  const swayPh = idHash(aid, 11) * TAU;
  const swSign = idHash(aid, 12) < 0.5 ? -1 : 1;
  const swA = (TAU / swayT) * tNow + swayPh;
  const sw = (Math.sin(swA) + 0.28 * Math.sin(2 * swA + 0.7 * swSign)) / 1.28;

  // 2. Desynchronised head checks (period 4.0..7.0 s, smooth glance left/right, |yaw| <= 0.45 rad)
  const headT = 4.0 + idHash(aid, 20) * 3.0;
  const headPh = idHash(aid, 21) * TAU;
  const headModPh = idHash(aid, 22) * TAU;
  const headScale = 0.88 + 0.12 * idHash(aid, 23);
  const hA = (TAU / headT) * tNow + headPh;
  const hSin = Math.sin(hA);
  const hShape = hSin * (0.45 + 0.55 * Math.abs(hSin));
  const hMod = 0.82 + 0.18 * Math.sin(hA * 0.5 + headModPh);
  const hYaw = clamp(hShape * hMod * IDLE_HEAD_YAW[r] * headScale, -IDLE_HEAD_YAW_CAP, IDLE_HEAD_YAW_CAP);
  const hPitch = 0.025 * Math.abs(hShape) - 0.012 * Math.sin(swA * 0.7);
  const hRoll = hYaw * 0.18;

  // 3. Weapon low-ready drift (hard-capped: |yaw| <= 0.16 rad, pitch in [-0.16, +0.06] rad)
  const weapT = 4.8 + idHash(aid, 30) * 3.2;
  const weapPh = idHash(aid, 31) * TAU;
  const wA = (TAU / weapT) * tNow + weapPh;
  const wYaw = clamp(hYaw * 0.22 + 0.035 * Math.sin(wA * 0.85 + 1.1), -IDLE_WEAP_YAW_CAP, IDLE_WEAP_YAW_CAP);
  const wPitch = clamp(
    IDLE_WEAP_PITCH_BASE[r] + 0.02 * Math.sin(wA) + 0.008 * Math.cos(swA),
    IDLE_WEAP_PITCH_MIN,
    IDLE_WEAP_PITCH_MAX,
  );
  const wRoll = 0.045 * Math.sin(wA + 0.5) - 0.03 * sw;
  const gy = -0.016 * (0.55 + 0.45 * Math.sin(wA));
  const gz = 0.012 * sw;

  out[0] = sw * IDLE_SWAY_Z[r];
  out[1] = -0.006 * sw * sw;
  out[2] = sw * 0.035;
  out[3] = sw * 0.042;
  out[4] = -sw * 0.022;
  out[5] = -sw * 0.026;
  out[6] = hYaw;
  out[7] = hPitch;
  out[8] = hRoll;
  out[9] = wYaw;
  out[10] = wPitch;
  out[11] = wRoll;
  out[12] = gy;
  out[13] = gz;
}


export const EV_RUSH = 1, EV_VAULT = 2, EV_PRONE_ROLL = 3, EV_SLIDE = 4, EV_CROUCH_ROLL = 5, EV_DIVE = 6;
export const EV_DUR = [0, 11, 6, 6, 8, 7, 7];
export const SH_SCALE = 0.9;
export const SH_HX = 0.50;
export const SH_HY = 0.05;
export const SH_HZ = -0.07; // left side of rear handle bar z in [-0.13, +0.13] for natural elbow flexion
export const _shEul = new THREE.Euler(0, 0, 0, 'XYZ');
export const _shOff = new THREE.Vector3();
export const _vMag = new THREE.Vector3();
export const _qMagInv = new THREE.Quaternion();
export const FALL_WALL_OFFSETS = [0.52, -0.52, 1.04, -1.04, 1.56, -1.56, 2.08, -2.08, 2.60, -2.60, Math.PI];

// Expressive death choreography classes (V3D-4)
export const DC_STD = 0;
export const DC_SG = 1;
export const DC_DMR = 2;
export const DC_MELEE = 3;
export const DC_HEADSHOT = 4;
export const DC_HE = 5;
export const DC_PRONE = 6;
export const DC_FLANK = 7;
export const DC_NAMES = ['std', 'sg', 'dmr', 'melee', 'headshot', 'he', 'prone', 'flank'];

export function corpseSeed(agentId, x, y) {
  let h = (Math.imul((agentId | 0) + 1, 0x9e3779b1) ^ Math.imul(Math.round(x * 4) | 0, 0x85ebca6b) ^ Math.imul(Math.round(y * 4) | 0, 0xc2b2ae35)) >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d) >>> 0;
  h ^= h >>> 15;
  return h >>> 0;
}


export { PALETTE, HDR, setOverlay };
