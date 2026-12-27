/**
 * Procedural weapon, attachment, magazine, canister, popped helmet and ballistic
 * shield geometry builders (DOM-free, imported by operators.js).
 */
import * as THREE from '../vendor/three.module.min.js';
import {
  MID_TITANIUM, MID_GUNMETAL, MID_STEEL, MID_WOOD, MID_RUBBER, MID_CANVAS, MID_PATCH, COL, MAT_WOOD, MAT_RUBBER, MAT_ALTYN, MAT_GUN, MAT_GUN_PARK, MAT_GUN_ANOD, MAT_GUN_POLY, MAT_STEEL, MAT_FATIGUE, THROW_FLASH, THROW_HE, SIDEARM_SCALE,
} from './ops_constants.js?v=4';
import {
  part, chamferBox, extrudeXY, bake,
} from './ops_gear.js?v=10';
import { buildGun, releaseGuns } from './ops_guns.js?v=4';
import { shieldParts } from './ops_shield.js?v=3';
import { HEAD_M, HEAD_Y, looseHelmetParts } from './ops_headgear.js?v=3';

const WEAPON_UV = 2.2; // finer finish grain than body gear

// Sidearms and knives are authored oversize; one factor brings every baked part to service size.
function scaleSidearm(L) {
  for (const p of L) p.g.scale(SIDEARM_SCALE, SIDEARM_SCALE, SIDEARM_SCALE);
}

// Whole gun, or the gun without the parts the game animates on their own (magazine or fore-end, bolt handle, slide).
export { releaseGuns };
export function buildWeaponGeometry(w, team, includeMag = true, includeBolt = true, includeSlide = true, lite = false) {
  if (w < 4) {
    return buildGun(w, team, ['body', includeMag && 'mag', includeBolt && 'bolt', includeSlide && 'slide'].filter(Boolean), lite);
  }
  const L = [];
  const isT = team === 0;
  const P = (geom, hex, glow, mat, px, py, pz, rx = 0, ry = 0, rz = 0, mid = -1) =>
    part(L, 0, geom, hex, glow, px, py, pz, rx, ry, rz, 1, 1, 1, mat[0], mat[1], mid);
  {
    // Combat knives: distinct CT single-edged angular Tanto vs T clipped-point Bowie (sleek ~6.5 mm spine once scaled, readable at 48 deg ortho!)
    if (!isT) {
      // Skull-crusher pommel welded 8 mm into grip (fixes floating 3-6 mm gap, 0 extra tris)
      P(extrudeXY([[-0.098, 0.0], [-0.058, 0.022], [-0.058, -0.022]], 0.026, 0.003, 1), COL.gunAnod, 0, MAT_GUN_ANOD, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.132, 0.044, 0.034, 0.008), COL.gunRubber, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, MID_RUBBER);
      P(chamferBox(0.016, 0.047, 0.038, 0.004), COL.gunPoly, 0, MAT_GUN_POLY, -0.030, 0, 0, 0, 0, 0, MID_RUBBER);
      P(chamferBox(0.016, 0.047, 0.038, 0.004), COL.gunPoly, 0, MAT_GUN_POLY, 0.026, 0, 0, 0, 0, 0, MID_RUBBER);
      P(chamferBox(0.018, 0.098, 0.044, 0.004), COL.gunPark, 0, MAT_GUN_PARK, 0.068, -0.004, 0, 0, 0, 0, MID_GUNMETAL);
      // Angular chisel-tip Tanto spine + lower grind + visible steel edge bevels + spine jimping ramp
      P(extrudeXY([
        [0.076, 0.034], [0.292, 0.034], [0.354, 0.030], [0.308, -0.002], [0.076, -0.002],
      ], 0.0065, 0.001, 1), COL.gunAnod, 0, MAT_STEEL, 0, 0, 0, 0, 0, 0, MID_STEEL);
      P(extrudeXY([
        [0.076, -0.002], [0.308, -0.002], [0.354, 0.030], [0.302, -0.034], [0.076, -0.036],
      ], 0.004, 0.0008, 1), COL.brightSteel, 0, MAT_STEEL, 0, 0, 0, 0, 0, 0, MID_STEEL);
      P(new THREE.BoxGeometry(0.224, 0.004, 0.0042), COL.brightSteel, 0, MAT_STEEL, 0.190, -0.0365, 0, 0, 0, 0, MID_STEEL);
      P(new THREE.BoxGeometry(0.0825, 0.004, 0.0042), COL.brightSteel, 0, MAT_STEEL, 0.328, -0.002, 0, 0, 0, 0.8885, MID_STEEL);
      P(new THREE.BoxGeometry(0.044, 0.006, 0.009), COL.gunPark, 0, MAT_GUN_PARK, 0.100, 0.036, 0, 0, 0, 0, MID_GUNMETAL);
    } else {
      P(chamferBox(0.024, 0.048, 0.040, 0.006), COL.brass, 0, MAT_STEEL, -0.076, 0, 0, 0, 0, 0, MID_STEEL);
      P(chamferBox(0.128, 0.042, 0.034, 0.008), COL.woodDark, 0, MAT_WOOD, -0.004, 0, 0, 0, 0, 0, MID_WOOD);
      for (let k = 0; k < 4; k++) {
        P(chamferBox(0.016, 0.046, 0.039, 0.004), COL.tScoutBurlap, 0, MAT_FATIGUE, -0.046 + k * 0.028, 0, 0, 0, 0, 0, MID_CANVAS);
      }
      P(chamferBox(0.020, 0.126, 0.046, 0.005), COL.brass, 0, MAT_STEEL, 0.068, 0, 0, 0, 0, 0, MID_STEEL);
      // Classic concave clip-point Bowie spine + deep curved belly + flush fuller channel
      P(extrudeXY([
        [0.076, 0.032], [0.228, 0.032], [0.268, 0.020], [0.312, 0.010], [0.362, 0.014], [0.312, -0.006], [0.076, -0.006],
      ], 0.0065, 0.001, 1), COL.shieldSteel, 0, MAT_STEEL, 0, 0, 0, 0, 0, 0, MID_STEEL);
      P(extrudeXY([
        [0.076, -0.006], [0.312, -0.006], [0.362, 0.014], [0.318, -0.026], [0.258, -0.042], [0.168, -0.042], [0.076, -0.036],
      ], 0.004, 0.0008, 1), COL.brightSteel, 0, MAT_STEEL, 0, 0, 0, 0, 0, 0, MID_STEEL);
      // Machined bright edge bevel strips along straight edge, belly and clipped tip (overhead specular read)
      const bowieEdgePts = [
        [0.076, -0.036], [0.168, -0.042], [0.258, -0.042], [0.318, -0.026], [0.362, 0.014],
      ];
      for (let i = 0; i < bowieEdgePts.length - 1; i++) {
        const [x0, y0] = bowieEdgePts[i];
        const [x1, y1] = bowieEdgePts[i + 1];
        const dx = x1 - x0, dy = y1 - y0;
        P(new THREE.BoxGeometry(Math.hypot(dx, dy), 0.004, 0.0042), COL.brightSteel, 0, MAT_STEEL, 0.5 * (x0 + x1), 0.5 * (y0 + y1), 0, 0, 0, Math.atan2(dy, dx), MID_STEEL);
      }
      P(new THREE.BoxGeometry(0.132, 0.010, 0.0072), COL.gunPark, 0, MAT_GUN_PARK, 0.168, 0.014, 0, 0, 0, 0, MID_GUNMETAL);
    }
  }
  scaleSidearm(L);
  return bake(L, false, WEAPON_UV);
}

// AK bolt handle on its carrier, in the weapon frame.
export const buildAkBoltHandleGeometry = (lite = false) => buildGun(1, 0, ['bolt'], lite);

// Slide of the Glock 19 (team 1) or Makarov PM (team 0), in the weapon frame.
export const buildPistolSlideGeometry = (team, lite = false) => buildGun(3, team, ['slide'], lite);

// Holstered pistol grip & slide (mounted on B_THIGH_R holster, hidden when dispW === 3).
export function buildHolsteredPistolGeometry(team) {
  const L = [];
  const isBlue = team === 1;
  const P = (geom, hex, glow, mat, px, py, pz, rx = 0, ry = 0, rz = 0, mid = -1) =>
    part(L, 0, geom, hex, glow, px, py, pz, rx, ry, rz, 1, 1, 1, mat[0], mat[1], mid);
  P(chamferBox(0.038, 0.060, 0.028, 0.005), isBlue ? COL.gunDark : COL.woodDark, 0, isBlue ? MAT_RUBBER : MAT_WOOD, -0.018, 0.074, 0.010, 0, 0, 0.28, isBlue ? MID_RUBBER : MID_WOOD);
  P(chamferBox(0.072, 0.026, 0.028, 0.005), COL.gun, 0, MAT_GUN, 0.004, 0.090, 0.010, 0, 0, -0.18, MID_GUNMETAL);
  return bake(L, false);
}

// Sheathed knife handle & guard (mounted on B_PELVIS cross-draw sheath, hidden when dispW === 4).
export function buildSheathedKnifeGeometry(team) {
  const L = [];
  const isBlue = team === 1;
  const P = (geom, hex, glow, mat, px, py, pz, rx = 0, ry = 0, rz = 0, mid = -1) =>
    part(L, 0, geom, hex, glow, px, py, pz, rx, ry, rz, 1, 1, 1, mat[0], mat[1], mid);
  P(chamferBox(0.030, 0.074, 0.022, 0.005), isBlue ? COL.gloves : COL.woodDark, 0, isBlue ? MAT_RUBBER : MAT_WOOD, 0, 0.092, 0, 0, 0, 0, isBlue ? MID_RUBBER : MID_WOOD);
  P(new THREE.BoxGeometry(0.044, 0.014, 0.026), isBlue ? COL.gunDark : COL.brass, 0, isBlue ? MAT_GUN : MAT_STEEL, 0, 0.056, 0, 0, 0, 0, isBlue ? MID_GUNMETAL : MID_STEEL);
  return bake(L, false);
}

// Held throwable utility canisters (0 = M18 smoke, 1 = M84 flash, 2 = M67 HE), origin at palm grip.
export function buildThrowCanisterGeometry(kind) {
  const L = [];
  const P = (geom, hex, glow, mat, px, py, pz, rx = 0, ry = 0, rz = 0, mid = -1) =>
    part(L, 0, geom, hex, glow, px, py, pz, rx, ry, rz, 1, 1, 1, mat[0], mat[1], mid);
  if (kind === THROW_FLASH) {
    P(new THREE.CylinderGeometry(0.026, 0.026, 0.112, 8), COL.gun, 0, MAT_GUN, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
    P(new THREE.CylinderGeometry(0.028, 0.028, 0.016, 8), COL.steel, 0, MAT_STEEL, 0, 0.050, 0, 0, 0, 0, MID_STEEL);
    P(new THREE.CylinderGeometry(0.028, 0.028, 0.016, 8), COL.steel, 0, MAT_STEEL, 0, -0.050, 0, 0, 0, 0, MID_STEEL);
  } else if (kind === THROW_HE) {
    P(new THREE.SphereGeometry(0.040, 8, 6), 0x4c543e, 0, MAT_ALTYN, 0, 0, 0, 0, 0, 0, MID_TITANIUM);
    P(new THREE.CylinderGeometry(0.012, 0.014, 0.024, 8), COL.steel, 0, MAT_STEEL, 0, 0.042, 0, 0, 0, 0, MID_STEEL);
    P(new THREE.BoxGeometry(0.010, 0.052, 0.012), COL.gunDark, 0, MAT_GUN, 0.036, 0.006, 0, 0, 0, -0.30, MID_GUNMETAL);
  } else {
    P(new THREE.CylinderGeometry(0.032, 0.032, 0.118, 8), COL.canister, 0, MAT_GUN, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
    P(new THREE.CylinderGeometry(0.033, 0.033, 0.018, 8), COL.gunDark, 0, MAT_GUN, 0, 0.052, 0, 0, 0, 0, MID_GUNMETAL);
    P(new THREE.CylinderGeometry(0.0335, 0.0335, 0.024, 8, 1, true), 0xc8a93c, 0, MAT_FATIGUE, 0, 0.012, 0, 0, 0, 0, MID_PATCH);
  }
  return bake(L, false);
}

// Shotgun fore-end (pump), in the weapon frame.
export const buildPumpForendGeometry = (team, lite = false) => buildGun(0, team, ['mag'], lite);

// Magazine moved by the reload hand, in the weapon frame. A pistol's also carries the body its grip hides.
export const buildMagGeometry = (w, team, lite = false) => buildGun(w, team, ['mag', 'magBody'], lite);

// Helmet knocked off a head: the same shell and fittings as the worn one, plus liner pads and a hanging chin strap.
// World metres, standing on its rim at y = 0. Built once per page; callers get their own copy to dispose of.
const poppedHelmets = new Map();
export function buildPoppedHelmetGeometry(team, role = 1, lite = false) {
  const key = `${team}/${role}/${lite}`;
  if (!poppedHelmets.has(key)) poppedHelmets.set(key, makePoppedHelmet(team, role, lite));
  return poppedHelmets.get(key).clone();
}
function makePoppedHelmet(team, role, lite) {
  const list = looseHelmetParts(team, role, lite);
  for (const { g } of list) g.translate(0, -HEAD_Y, 0).scale(HEAD_M, HEAD_M, HEAD_M);
  // Lean it until its lowest points in front and behind are level, so it does not balance on one of them
  let bottom = Infinity;
  for (const { g } of list) { g.computeBoundingBox(); bottom = Math.min(bottom, g.boundingBox.min.y); }
  const under = []; // x, y of the points that can touch the floor
  for (const { g } of list) { const v = g.attributes.position.array; for (let i = 0; i < v.length; i += 3) if (v[i + 1] < bottom + 0.12) under.push(v[i], v[i + 1]); }
  const lowest = (tilt, side) => {
    const c = Math.cos(tilt), s = Math.sin(tilt);
    let low = Infinity;
    for (let i = 0; i < under.length; i += 2) if (under[i] * side > 0) low = Math.min(low, under[i] * s + under[i + 1] * c);
    return low;
  };
  let a = -0.6, b = 0.6;
  for (let k = 0; k < 14; k++) { const m = (a + b) / 2; if (lowest(m, 1) < lowest(m, -1)) a = m; else b = m; }
  const tilt = (a + b) / 2, low = Math.min(lowest(tilt, 1), lowest(tilt, -1));
  for (const { g } of list) g.rotateZ(tilt).translate(0, -low, 0);
  return bake(list, false);
}

/** The raised ballistic shield as one mesh; its pane is `buildShieldPane`. */
export const buildShieldChassisGeometry = (team, lite = false) => bake(shieldParts(team, lite), false);
