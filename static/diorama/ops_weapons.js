/**
 * Procedural weapon, attachment, magazine, canister, popped helmet and ballistic
 * shield geometry builders (DOM-free, imported by operators.js).
 */
import * as THREE from '../vendor/three.module.min.js';
import {
  TAU, MID_KEVLAR, MID_TITANIUM, MID_GUNMETAL, MID_STEEL, MID_WOOD, MID_POLYMER, MID_OPTIC, MID_RUBBER, MID_LEATHER, MID_CORDURA, MID_CANVAS, MID_PATCH, COL, MAT_WOOD, MAT_RUBBER, MAT_LEATHER, MAT_FDE, MAT_ARMOR, MAT_ALTYN, MAT_KEVLAR, MAT_GUN, MAT_GUN_PARK, MAT_GUN_ANOD, MAT_GUN_POLY, MAT_STEEL, MAT_OPTIC, MAT_FATIGUE, THROW_FLASH, THROW_HE,
} from './ops_constants.js?v=1';
import {
  part, limb, chamferBox, extrudeXY, extrudeXYHole, tubeArc, latheY, bake, makeConcaveLinerLathe, solidArc, domeBand,
} from './ops_gear.js?v=1';

// Shared Makarov PM slide finish (keeps static/dropped and rigged slide bit-for-bit identical)
const MAKAROV_SLIDE_BODY_COL = 0x3b4450;
const MAKAROV_SLIDE_RIB_COL = 0x4e5968;

function appendPumpForendParts(L, team) {
  const isCT = team === 1;
  const stockMat = isCT ? MAT_GUN_POLY : MAT_WOOD;
  const pumpCol = isCT ? COL.gunRubber : COL.wood;
  const pumpDark = isCT ? COL.gunPark : COL.woodDark;
  const pumpMid = isCT ? MID_RUBBER : MID_WOOD;
  // Slightly flattened vertically around mag tube (y=-0.008, r=0.028) so top clears barrel bottom (y=0.0244)
  part(L, 0, new THREE.CylinderGeometry(0.049, 0.049, 0.180, 14), pumpCol, 0, 0.340, -0.012, 0, 0, 0, -Math.PI / 2, 0.68, 1, 1, stockMat[0], stockMat[1], pumpMid);
  for (let k = -2; k <= 2; k++) {
    part(L, 0, new THREE.CylinderGeometry(0.054, 0.054, 0.015, 14), pumpDark, 0, 0.340 + k * 0.029, -0.012, 0, 0, 0, -Math.PI / 2, 0.66, 1, 1, stockMat[0], stockMat[1], pumpMid);
  }
}

function appendPistolSlideParts(P, isT) {
  if (!isT) {
    P(chamferBox(0.258, 0.038, 0.042, 0.007), COL.gunAnod, 0, MAT_GUN_ANOD, 0.095, 0.051, 0, 0, 0, 0, MID_GUNMETAL);
    P(chamferBox(0.250, 0.012, 0.032, 0.004), COL.steel, 0, MAT_GUN_ANOD, 0.095, 0.071, 0, 0, 0, 0, MID_GUNMETAL);
    P(chamferBox(0.050, 0.018, 0.006, 0.001), COL.linerDark, 0, MAT_RUBBER, 0.098, 0.057, 0.020, 0, 0, 0, MID_RUBBER);
    for (const sx of [-0.018, -0.008, 0.002, 0.012, 0.022]) {
      P(chamferBox(0.004, 0.028, 0.045, 0.001), COL.gunPark, 0, MAT_GUN_PARK, sx, 0.050, 0, 0, 0, 0, MID_GUNMETAL);
    }
    P(chamferBox(0.012, 0.009, 0.009, 0.002), COL.gunPark, 0, MAT_GUN_PARK, 0.210, 0.080, 0, 0, 0, 0, MID_GUNMETAL);
    P(chamferBox(0.004, 0.004, 0.005, 0.001), 0x7fdba4, 0.08, MAT_OPTIC, 0.205, 0.081, 0, 0, 0, 0, MID_OPTIC);
    P(chamferBox(0.010, 0.009, 0.024, 0.002), COL.gunPark, 0, MAT_GUN_PARK, -0.020, 0.080, 0, 0, 0, 0, MID_GUNMETAL);
    for (const sz of [-1, 1]) {
      P(chamferBox(0.004, 0.004, 0.004, 0.001), 0x7fdba4, 0.06, MAT_OPTIC, -0.025, 0.081, sz * 0.008, 0, 0, 0, MID_OPTIC);
    }
  } else {
    P(chamferBox(0.244, 0.036, 0.038, 0.010), MAKAROV_SLIDE_BODY_COL, 0, MAT_GUN_PARK, 0.092, 0.049, 0, 0, 0, 0, MID_GUNMETAL);
    P(chamferBox(0.238, 0.010, 0.026, 0.004), MAKAROV_SLIDE_RIB_COL, 0, MAT_STEEL, 0.092, 0.068, 0, 0, 0, 0, MID_STEEL);
    P(chamferBox(0.044, 0.016, 0.005, 0.001), COL.linerDark, 0, MAT_RUBBER, 0.092, 0.055, 0.018, 0, 0, 0, MID_RUBBER);
    for (const sx of [-0.016, -0.007, 0.002, 0.011]) {
      P(chamferBox(0.004, 0.026, 0.041, 0.001), COL.gunPark, 0, MAT_GUN_PARK, sx, 0.049, 0, 0, 0, 0, MID_GUNMETAL);
    }
    P(chamferBox(0.010, 0.008, 0.008, 0.002), 0x9c7b32, 0.04, MAT_OPTIC, 0.204, 0.077, 0, 0, 0, 0, MID_OPTIC);
    P(chamferBox(0.010, 0.008, 0.020, 0.002), COL.gunPark, 0, MAT_GUN_PARK, -0.018, 0.076, 0, 0, 0, 0, MID_GUNMETAL);
  }
}

export function buildWeaponGeometry(w, team, includeMag = true, includeBolt = true, includeSlide = true) {
  const L = [];
  const isCT = team === 1;
  const isT = team === 0;
  const lensCol = isT ? 0x1e241d : COL.opticTint;
  const P = (geom, hex, glow, mat, px, py, pz, rx = 0, ry = 0, rz = 0, mid = -1) =>
    part(L, 0, geom, hex, glow, px, py, pz, rx, ry, rz, 1, 1, 1, mat[0], mat[1], mid);
  if (w < 3) {
    // Ergonomic pistol grip + beveled trigger guard
    P(extrudeXY([[-0.030, 0.015], [0.020, 0.015], [0.002, -0.102], [-0.044, -0.095]], 0.042, 0.006, 1), isT ? COL.bakelite : COL.gunPoly, 0, isT ? MAT_WOOD : MAT_GUN_POLY, -0.004, 0, 0, 0, 0, 0, isT ? MID_WOOD : MID_RUBBER);
    P(chamferBox(0.066, 0.015, 0.030, 0.003), COL.gunPark, 0, MAT_GUN_PARK, 0.044, -0.038, 0, 0, 0, 0, MID_GUNMETAL);
  }
  if (w === 0) {
    // SG: CT Benelli M4 parkerized charcoal tactical vs T oiled-walnut classic M870/trench pump shotgun
    const stockCol = isCT ? COL.gunPoly : COL.wood;
    const stockMid = isCT ? MID_POLYMER : MID_WOOD;
    const stockMat = isCT ? MAT_GUN_POLY : MAT_WOOD;
    // Trigger-guard front vertical strut + curved trigger shoe (seals 3.5 mm gap up into receiver plate)
    P(new THREE.BoxGeometry(0.012, 0.028, 0.024), COL.gunPark, 0, MAT_GUN_PARK, 0.071, -0.026, 0, 0, 0, 0, MID_GUNMETAL);
    P(extrudeXY([
      [0.042, -0.016], [0.050, -0.016], [0.044, -0.024], [0.046, -0.0295], [0.039, -0.0295], [0.037, -0.023],
    ], 0.008, 0, 0), COL.steel, 0, MAT_STEEL, 0, 0, 0, 0, 0, 0, MID_STEEL);
    P(chamferBox(0.305, 0.112, 0.094, 0.010), COL.gunPark, 0, MAT_GUN_PARK, 0.070, 0.036, 0, 0, 0, 0, MID_GUNMETAL);
    P(chamferBox(0.282, 0.026, 0.070, 0.005), COL.gunAnod, 0, MAT_GUN_ANOD, 0.070, 0.096, 0, 0, 0, 0, MID_GUNMETAL);
    // Brushed bolt carrier / ejection port
    P(chamferBox(0.088, 0.034, 0.016, 0.004), COL.steel, 0, MAT_STEEL, 0.090, 0.056, 0.050, 0, 0, 0, MID_STEEL);
    P(chamferBox(0.110, 0.014, 0.054, 0.003), COL.steel, 0, MAT_STEEL, 0.085, -0.020, 0, 0, 0, 0, MID_STEEL);
    P(new THREE.CylinderGeometry(0.036, 0.038, 0.48, 14, 1, true), COL.steel, 0, MAT_STEEL, 0.44, 0.062, 0, 0, 0, -Math.PI / 2, MID_STEEL);
    // Heat shield: EXACT pinned 32-tri / 34-vert sleeve along barrel around y=0.062 (do not change segs/radius!)
    P(new THREE.CylinderGeometry(0.046, 0.046, 0.32, 16, 1, true, -Math.PI * 0.65, Math.PI * 1.3), COL.gunPark, 0, MAT_GUN_PARK, 0.385, 0.062, 0, -Math.PI / 2, 0, -Math.PI / 2, MID_GUNMETAL);
    P(new THREE.CylinderGeometry(0.043, 0.043, 0.054, 12, 1, true), COL.steel, 0, MAT_STEEL, 0.695, 0.062, 0, 0, 0, -Math.PI / 2, MID_STEEL);
    P(new THREE.TorusGeometry(0.037, 0.0065, 6, 14), COL.steel, 0, MAT_STEEL, 0.720, 0.062, 0, 0, Math.PI / 2, 0, MID_STEEL);
    P(new THREE.CylinderGeometry(0.031, 0.031, 0.008, 12), COL.linerDark, 0, MAT_RUBBER, 0.713, 0.062, 0, 0, 0, -Math.PI / 2, MID_RUBBER);
    P(new THREE.CylinderGeometry(0.028, 0.028, 0.40, 12, 1, true), COL.gunPark, 0, MAT_GUN_PARK, 0.40, -0.008, 0, 0, 0, -Math.PI / 2, MID_GUNMETAL);
    P(new THREE.CylinderGeometry(0.031, 0.029, 0.022, 12), COL.gunPark, 0, MAT_GUN_PARK, 0.604, -0.008, 0, 0, 0, -Math.PI / 2, MID_GUNMETAL);
    P(chamferBox(0.032, 0.098, 0.066, 0.006), COL.gunAnod, 0, MAT_GUN_ANOD, 0.56, 0.026, 0, 0, 0, 0, MID_GUNMETAL);
    P(chamferBox(0.022, 0.022, 0.034, 0.004), COL.steel, 0, MAT_STEEL, 0.56, -0.032, 0, 0, 0, 0, MID_STEEL);
    P(chamferBox(0.38, 0.016, 0.036, 0.003), COL.steel, 0, MAT_STEEL, 0.42, 0.104, 0, 0, 0, 0, MID_STEEL);
    // Ribbed pump forend (matte charcoal polymer Benelli CT vs warm oiled-walnut M870 T!)
    if (includeMag) {
      appendPumpForendParts(L, team);
    }
    // Weaponlight tucked flush into mag tube and barrel clamp (zero floating gap, 0 extra tris)
    P(new THREE.CylinderGeometry(0.018, 0.018, 0.092, 10, 1, false), COL.gunPark, 0, MAT_GUN_PARK, 0.53, -0.038, 0.030, 0, 0, -Math.PI / 2, MID_GUNMETAL);
    P(new THREE.CylinderGeometry(0.014, 0.014, 0.010, 10), 0xd8d0c0, 0.15, MAT_OPTIC, 0.578, -0.038, 0.030, 0, 0, -Math.PI / 2, MID_OPTIC);
    // Buttstock (CT Benelli M4 collapsible w/ cheek comb vs T curved walnut stock)
    P(chamferBox(0.028, 0.112, 0.088, 0.006), COL.steel, 0, MAT_STEEL, -0.056, 0.026, 0, 0, 0, 0, MID_STEEL);
    if (isCT) {
      P(new THREE.CylinderGeometry(0.022, 0.022, 0.16, 10, 1, true), COL.gunAnod, 0, MAT_GUN_ANOD, -0.14, 0.042, 0, 0, 0, -Math.PI / 2, MID_GUNMETAL);
      P(chamferBox(0.112, 0.088, 0.068, 0.010), COL.gunPoly, 0, MAT_GUN_POLY, -0.20, 0.020, 0, 0, 0, 0, MID_POLYMER);
    } else {
      P(extrudeXY([
        [-0.064, 0.066], [-0.064, -0.020], [-0.236, -0.064], [-0.236, 0.052], [-0.125, 0.048],
      ], 0.072, 0.012, 1), stockCol, 0, stockMat, 0, 0, 0, 0, 0, 0, stockMid);
    }
    P(chamferBox(0.032, 0.124, 0.078, 0.008), COL.gunRubber, 0, MAT_RUBBER, -0.246, -0.006, 0, 0, 0, 0, MID_RUBBER);
    // Aimpoint micro-dot (CT only — zero Frankenstein walnut+Aimpoint!) w/ dark anti-reflective glass lens + 4 12ga side-saddle shells
    if (isCT) {
      P(chamferBox(0.056, 0.034, 0.042, 0.006), COL.gunPark, 0, MAT_GUN_PARK, 0.05, 0.125, 0, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.012, 0.022, 0.028, 0.002), lensCol, 0.04, MAT_OPTIC, 0.078, 0.128, 0, 0, 0, 0, MID_OPTIC);
    }
    for (let k = 0; k < 4; k++) {
      const sx = -0.01 + k * 0.048;
      P(new THREE.CylinderGeometry(0.015, 0.015, 0.054, 10, 1, false), COL.shellRed, 0, MAT_FDE, sx, 0.038, 0.056, 0, 0, 0, MID_POLYMER);
      P(new THREE.CylinderGeometry(0.016, 0.016, 0.018, 10, 1, false), COL.brass, 0, MAT_STEEL, sx, 0.070, 0.056, 0, 0, 0, MID_STEEL);
    }
    P(new THREE.SphereGeometry(0.012, 8, 6), COL.brass, 0.08, MAT_STEEL, 0.65, 0.108, 0, 0, 0, 0, MID_STEEL);
  } else if (w === 1) {
    if (isT) {
      // T: Authentic AK-74M / AKS-74U insurgent carbine (ribbed stamped receiver, dust-cover ribs, side dovetail, molded bakelite mag ribs, folding stock)
      P(chamferBox(0.350, 0.086, 0.074, 0.009), COL.gunPark, 0, MAT_GUN_PARK, 0.082, 0.046, 0, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.310, 0.034, 0.068, 0.007), COL.gunAnod, 0, MAT_GUN_ANOD, 0.074, 0.084, 0, 0, 0, 0, MID_GUNMETAL);
      // Stamped dust-cover top ribs & left-side optics dovetail mounting rail
      for (const rxOff of [-0.018, 0.056, 0.130]) {
        P(chamferBox(0.020, 0.010, 0.056, 0.002), COL.gunPark, 0, MAT_GUN_PARK, rxOff, 0.102, 0, 0, 0, 0, MID_GUNMETAL);
      }
      P(chamferBox(0.112, 0.026, 0.014, 0.002), COL.gunAnod, 0, MAT_STEEL, 0.052, 0.052, -0.040, 0, 0, 0, MID_STEEL);
      // Side charging handle (baked only on static/dropped/clatter AK; animated boltMesh on rigged AK)
      if (includeBolt) {
        P(chamferBox(0.036, 0.018, 0.034, 0.004), COL.steel, 0, MAT_STEEL, 0.145, 0.068, 0.048, 0, 0, 0, MID_STEEL);
        P(new THREE.BoxGeometry(0.072, 0.022, 0.008), COL.gunAnod, 0, MAT_STEEL, 0.125, 0.068, 0.037, 0, 0, 0, MID_STEEL);
      }
      // Trigger-guard front vertical strut + trigger shoe (seals floating bar into receiver)
      P(new THREE.BoxGeometry(0.012, 0.052, 0.024), COL.gunPark, 0, MAT_GUN_PARK, 0.076, -0.014, 0, 0, 0, 0, MID_GUNMETAL);
      P(new THREE.BoxGeometry(0.009, 0.028, 0.010), COL.steel, 0, MAT_STEEL, 0.046, -0.020, 0, 0, 0, -0.20, MID_STEEL);
      P(chamferBox(0.064, 0.030, 0.046, 0.005), COL.gunPark, 0, MAT_GUN_PARK, 0.236, 0.102, 0, 0, 0, 0, MID_GUNMETAL);
      // Oiled-walnut upper & lower ribbed AK handguard + sealed gas-tube seam, retainer cap & exposed gas tube
      P(chamferBox(0.244, 0.062, 0.070, 0.009), COL.wood, 0, MAT_WOOD, 0.375, 0.035, 0, 0, 0, 0, MID_WOOD);
      P(chamferBox(0.208, 0.042, 0.056, 0.007), COL.woodDark, 0, MAT_WOOD, 0.361, 0.081, 0, 0, 0, 0, MID_WOOD);
      P(chamferBox(0.218, 0.016, 0.060, 0.002), COL.gunPark, 0, MAT_GUN_PARK, 0.366, 0.063, 0, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.018, 0.074, 0.064, 0.003), COL.gunPark, 0, MAT_GUN_PARK, 0.472, 0.052, 0, 0, 0, 0, MID_GUNMETAL);
      P(new THREE.CylinderGeometry(0.015, 0.015, 0.098, 8), COL.gunPark, 0, MAT_GUN_PARK, 0.514, 0.082, 0, 0, 0, -Math.PI / 2, MID_GUNMETAL);
      // Barrel + front gas block + hooded AK front sight ears + iconic slant brake!
      P(new THREE.CylinderGeometry(0.021, 0.022, 0.28, 12, 1, true), COL.steel, 0, MAT_STEEL, 0.610, 0.052, 0, 0, 0, -Math.PI / 2, MID_STEEL);
      P(chamferBox(0.042, 0.062, 0.036, 0.005), COL.gunPark, 0, MAT_GUN_PARK, 0.560, 0.072, 0, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.034, 0.076, 0.028, 0.004), COL.gunPark, 0, MAT_GUN_PARK, 0.695, 0.082, 0, 0, 0, 0, MID_GUNMETAL);
      P(new THREE.CylinderGeometry(0.028, 0.026, 0.068, 12), COL.gunPark, 0, MAT_GUN_PARK, 0.755, 0.052, 0, 0, 0, -Math.PI / 2, MID_GUNMETAL);
      P(new THREE.CylinderGeometry(0.017, 0.017, 0.006, 8), COL.linerDark, 0, MAT_RUBBER, 0.788, 0.052, 0, 0, 0, -Math.PI / 2, MID_RUBBER);
      // Iconic curved ribbed 30rd bakelite AK magazine + 2 aligned molded rib strips
      if (includeMag) {
        P(extrudeXY([
          [0.125, -0.008], [0.198, -0.008], [0.220, -0.105], [0.268, -0.228],
          [0.194, -0.246], [0.146, -0.118],
        ], 0.052, 0.007, 1), COL.bakelite, 0, MAT_FDE, 0, 0, 0, 0, 0, 0, MID_POLYMER);
        for (const rzOff of [-0.015, 0.015]) {
          P(chamferBox(0.014, 0.195, 0.060, 0.002), 0x4e2111, 0, MAT_FDE, 0.192 + rzOff * 0.9, -0.124, 0, 0, 0, 0.295, MID_POLYMER);
        }
        P(chamferBox(0.066, 0.022, 0.050, 0.004), COL.gunPark, 0, MAT_GUN_PARK, 0.230, -0.238, 0, 0, 0, 0.24, MID_GUNMETAL);
      }
      // Rear folding-stock hinge trunnion + stamped-steel open triangle frame
      P(chamferBox(0.028, 0.078, 0.048, 0.004), COL.gunPark, 0, MAT_GUN_PARK, -0.096, 0.042, 0, 0, 0, 0, MID_GUNMETAL);
      P(extrudeXYHole([
        [-0.098, 0.078], [-0.262, 0.072], [-0.262, -0.048], [-0.098, 0.012],
      ], [
        [-0.122, 0.058], [-0.240, 0.054], [-0.240, -0.020], [-0.122, 0.022],
      ], 0.024, 0.003, 1), COL.gunPark, 0, MAT_GUN_PARK, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.026, 0.132, 0.048, 0.006), COL.gunRubber, 0, MAT_RUBBER, -0.266, 0.010, 0, 0, 0, 0, MID_RUBBER);
      // Taped compact light tucked flush into side of handguard (0 extra tris)
      P(new THREE.CylinderGeometry(0.016, 0.016, 0.084, 10, 1, false), COL.gunPark, 0, MAT_GUN_PARK, 0.44, 0.030, 0.045, 0, 0, -Math.PI / 2, MID_GUNMETAL);
      P(new THREE.CylinderGeometry(0.013, 0.013, 0.010, 10), 0x8a8272, 0.06, MAT_OPTIC, 0.484, 0.030, 0.045, 0, 0, -Math.PI / 2, MID_OPTIC);
    } else {
      // CT / Neutral: HK416 / Sig MCX anodized-charcoal carbine (Picatinny rail, M-LOK handguard, dark-glass EOTech + G33, PMAG, SOPMOD stock!)
      P(chamferBox(0.324, 0.068, 0.078, 0.008), COL.gunAnod, 0, MAT_GUN_ANOD, 0.090, 0.068, 0, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.244, 0.058, 0.072, 0.007), COL.gunPark, 0, MAT_GUN_PARK, 0.075, 0.012, 0, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.076, 0.022, 0.015, 0.003), COL.steel, 0, MAT_STEEL, 0.080, 0.072, 0.044, 0, 0, 0, MID_STEEL);
      P(chamferBox(0.030, 0.024, 0.060, 0.004), COL.steel, 0, MAT_STEEL, -0.066, 0.096, 0, 0, 0, 0, MID_STEEL);
      P(chamferBox(0.018, 0.044, 0.068, 0.004), COL.steel, 0, MAT_STEEL, -0.048, 0.044, 0, 0, 0, 0, MID_STEEL);
      P(chamferBox(0.088, 0.044, 0.078, 0.006), COL.gunPark, 0, MAT_GUN_PARK, 0.140, -0.024, 0, 0, 0, 0, MID_GUNMETAL);
      // Trigger-guard front strut, lower bridge & trigger shoe (closes gap to magwell)
      P(new THREE.BoxGeometry(0.012, 0.050, 0.024), COL.gunPark, 0, MAT_GUN_PARK, 0.094, -0.018, 0, 0, 0, 0, MID_GUNMETAL);
      P(new THREE.BoxGeometry(0.028, 0.011, 0.026), COL.gunPark, 0, MAT_GUN_PARK, 0.084, -0.038, 0, 0, 0, 0, MID_GUNMETAL);
      P(new THREE.BoxGeometry(0.009, 0.028, 0.010), COL.steel, 0, MAT_STEEL, 0.046, -0.020, 0, 0, 0, -0.20, MID_STEEL);
      // Handguard-to-receiver barrel-nut lock collar
      P(chamferBox(0.036, 0.086, 0.088, 0.006), COL.gunAnod, 0, MAT_GUN_ANOD, 0.242, 0.052, 0, 0, 0, 0, MID_GUNMETAL);
      P(new THREE.CylinderGeometry(0.042, 0.042, 0.30, 14, 1, true), COL.gunPark, 0, MAT_GUN_PARK, 0.39, 0.052, 0, 0, 0, -Math.PI / 2, MID_GUNMETAL);
      P(new THREE.CylinderGeometry(0.020, 0.020, 0.32, 10, 1, false), COL.gunAnod, 0, MAT_STEEL, 0.385, 0.052, 0, 0, 0, -Math.PI / 2, MID_STEEL);
      P(chamferBox(0.32, 0.018, 0.040, 0.003), COL.gunAnod, 0, MAT_GUN_ANOD, 0.38, 0.098, 0, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.28, 0.018, 0.084, 0.004), COL.gunPark, 0, MAT_GUN_PARK, 0.39, 0.052, 0, 0, 0, 0, MID_GUNMETAL);
      // Foregrip + flush-mounted PEQ-15 w/ rail clamp saddle + Surefire light (dark glossy glass)
      P(extrudeXY([[0.32, 0.015], [0.46, 0.015], [0.415, -0.042], [0.355, -0.022]], 0.040, 0.006, 1), COL.gunRubber, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, MID_RUBBER);
      P(new THREE.BoxGeometry(0.068, 0.014, 0.046), COL.gunPark, 0, MAT_GUN_PARK, 0.448, 0.101, 0, 0, 0, 0, MID_GUNMETAL);
      P(new THREE.BoxGeometry(0.016, 0.010, 0.008), COL.gunAnod, 0, MAT_STEEL, 0.448, 0.101, -0.026, 0, 0, 0, MID_STEEL);
      P(chamferBox(0.096, 0.036, 0.062, 0.006), COL.fde, 0, MAT_FDE, 0.448, 0.122, 0.006, 0, 0, 0, MID_POLYMER);
      P(new THREE.CylinderGeometry(0.008, 0.008, 0.012, 8), lensCol, 0.06, MAT_OPTIC, 0.498, 0.122, 0.022, 0, 0, -Math.PI / 2, MID_OPTIC);
      P(new THREE.CylinderGeometry(0.008, 0.008, 0.012, 8), COL.ifakRed, 0.08, MAT_OPTIC, 0.498, 0.122, -0.008, 0, 0, -Math.PI / 2, MID_OPTIC);
      P(new THREE.CylinderGeometry(0.017, 0.017, 0.088, 10, 1, false), COL.gunPark, 0, MAT_GUN_PARK, 0.44, 0.052, 0.056, 0, 0, -Math.PI / 2, MID_GUNMETAL);
      P(new THREE.CylinderGeometry(0.013, 0.013, 0.010, 10), 0xd8d0c0, 0.14, MAT_OPTIC, 0.486, 0.052, 0.056, 0, 0, -Math.PI / 2, MID_OPTIC);
      // Curved charcoal PMAG w/ brass ammo strip + aligned rubber floorplate
      if (includeMag) {
        P(extrudeXY([
          [0.106, -0.038], [0.180, -0.038], [0.194, -0.118], [0.228, -0.222],
          [0.158, -0.238], [0.122, -0.125],
        ], 0.052, 0.007, 1), COL.gunPoly, 0, MAT_GUN_POLY, 0, 0, 0, 0, 0, 0, MID_POLYMER);
        P(chamferBox(0.024, 0.060, 0.056, 0.003), COL.brass, 0, MAT_STEEL, 0.168, -0.145, 0, 0, 0, 0.28, MID_STEEL);
        P(chamferBox(0.064, 0.026, 0.050, 0.004), COL.gunRubber, 0, MAT_RUBBER, 0.194, -0.230, 0, 0, 0, 0.225, MID_RUBBER);
      }
      // Barrel + birdcage flash hider
      P(new THREE.CylinderGeometry(0.021, 0.021, 0.21, 12, 1, true), COL.steel, 0, MAT_STEEL, 0.635, 0.052, 0, 0, 0, -Math.PI / 2, MID_STEEL);
      P(latheY([
        [0.026, -0.04], [0.033, -0.03], [0.033, -0.01], [0.027, 0.0], [0.031, 0.015], [0.031, 0.04], [0.022, 0.04],
      ], 12), COL.steel, 0, MAT_STEEL, 0.755, 0.052, 0, 0, 0, -Math.PI / 2, MID_STEEL);
      P(new THREE.CylinderGeometry(0.017, 0.017, 0.006, 8), COL.linerDark, 0, MAT_RUBBER, 0.793, 0.052, 0, 0, 0, -Math.PI / 2, MID_RUBBER);
      // Buffer tube + sleek charcoal polymer SOPMOD stock
      P(new THREE.CylinderGeometry(0.024, 0.024, 0.18, 10, 1, true), COL.gunAnod, 0, MAT_GUN_ANOD, -0.14, 0.052, 0, 0, 0, -Math.PI / 2, MID_GUNMETAL);
      P(extrudeXY([
        [-0.105, 0.072], [-0.250, 0.072], [-0.250, -0.042], [-0.205, -0.042], [-0.115, 0.020],
      ], 0.064, 0.009, 1), COL.gunPoly, 0, MAT_GUN_POLY, 0, 0, 0, 0, 0, 0, MID_POLYMER);
      P(chamferBox(0.028, 0.122, 0.070, 0.007), COL.gunRubber, 0, MAT_RUBBER, -0.258, 0.014, 0, 0, 0, 0, MID_RUBBER);
      // G33 magnifier w/ front & rear dark-glass lenses + EOTech EXPS3 hood
      P(latheY([
        [0.024, -0.048], [0.029, -0.038], [0.027, 0.035], [0.031, 0.048],
      ], 12), COL.gunPark, 0, MAT_GUN_PARK, -0.006, 0.146, 0, 0, 0, -Math.PI / 2, MID_GUNMETAL);
      P(new THREE.CylinderGeometry(0.020, 0.020, 0.006, 10), lensCol, 0.05, MAT_OPTIC, -0.051, 0.146, 0, 0, 0, -Math.PI / 2, MID_OPTIC);
      P(new THREE.CylinderGeometry(0.026, 0.026, 0.006, 10), lensCol, 0.05, MAT_OPTIC, 0.039, 0.146, 0, 0, 0, -Math.PI / 2, MID_OPTIC);
      P(chamferBox(0.034, 0.034, 0.042, 0.005), COL.steel, 0, MAT_STEEL, -0.006, 0.114, 0, 0, 0, 0, MID_STEEL);
      P(chamferBox(0.116, 0.024, 0.054, 0.005), COL.gunAnod, 0, MAT_GUN_ANOD, 0.100, 0.116, 0, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.090, 0.015, 0.058, 0.004), COL.gunPark, 0, MAT_GUN_PARK, 0.100, 0.168, 0, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.090, 0.044, 0.012, 0.003), COL.gunPark, 0, MAT_GUN_PARK, 0.100, 0.145, 0.024, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.090, 0.044, 0.012, 0.003), COL.gunPark, 0, MAT_GUN_PARK, 0.100, 0.145, -0.024, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.010, 0.034, 0.036, 0.002), lensCol, 0.06, MAT_OPTIC, 0.142, 0.145, 0, 0, 0, 0, MID_OPTIC);
      P(chamferBox(0.020, 0.046, 0.020, 0.004), COL.gunPark, 0, MAT_GUN_PARK, 0.515, 0.122, 0, 0, 0, 0, MID_GUNMETAL);
    }
  } else if (w === 2) {
    // DMR: CT Suppressed SR-25/HK417 vs T SVD Dragunov w/ oiled-walnut thumbhole stock & offset PSO-1 optic!
    const stockCol = isT ? COL.wood : COL.gunPoly;
    const stockMat = isT ? MAT_WOOD : MAT_GUN_POLY;
    const stockMid = isT ? MID_WOOD : MID_POLYMER;
    P(chamferBox(0.386, 0.066, 0.078, 0.009), COL.gunAnod, 0, MAT_GUN_ANOD, 0.090, 0.068, 0, 0, 0, 0, MID_GUNMETAL);
    P(chamferBox(0.326, 0.056, 0.072, 0.008), COL.gunPark, 0, MAT_GUN_PARK, 0.080, 0.016, 0, 0, 0, 0, MID_GUNMETAL);
    if (isT) {
      // Classic SVD Dragunov left-side dovetail optic rail + flat AK-style bolt handle
      P(chamferBox(0.145, 0.024, 0.014, 0.002), COL.gunAnod, 0, MAT_STEEL, 0.040, 0.052, -0.042, 0, 0, 0, MID_STEEL);
      P(chamferBox(0.026, 0.014, 0.030, 0.003), COL.steel, 0, MAT_STEEL, 0.115, 0.068, 0.048, 0, 0, 0, MID_STEEL);
    } else {
      P(chamferBox(0.022, 0.018, 0.064, 0.004), COL.steel, 0, MAT_STEEL, 0.04, 0.072, 0.062, 0, -0.32, 0, MID_STEEL);
      P(new THREE.SphereGeometry(0.018, 8, 6), COL.gunPark, 0, MAT_STEEL, 0.024, 0.068, 0.094, 0, 0, 0, MID_STEEL);
    }
    // Trigger-guard front strut + trigger shoe
    P(new THREE.BoxGeometry(0.012, 0.056, 0.024), COL.gunPark, 0, MAT_GUN_PARK, 0.082, -0.016, 0, 0, 0, 0, MID_GUNMETAL);
    P(new THREE.BoxGeometry(0.009, 0.028, 0.010), COL.steel, 0, MAT_STEEL, 0.046, -0.020, 0, 0, 0, -0.20, MID_STEEL);
    // Buttstock (skeletonized walnut SVD thumbhole w/ angled leather cheek riser vs precision SR-25 charcoal stock)
    if (isT) {
      P(extrudeXYHole([
        [-0.065, 0.066], [-0.246, 0.058], [-0.246, -0.056], [-0.205, -0.056],
        [-0.148, -0.036], [-0.095, -0.024], [-0.065, -0.014], [-0.058, 0.022],
      ], [
        [-0.094, 0.036], [-0.206, 0.034], [-0.206, -0.024], [-0.145, -0.014], [-0.094, -0.002],
      ], 0.056, 0.006, 1), stockCol, 0, stockMat, 0, 0, 0, 0, 0, 0, stockMid);
      P(chamferBox(0.118, 0.026, 0.062, 0.007), COL.tBoot, 0, MAT_LEATHER, -0.152, 0.072, 0, 0, 0, 0.045, MID_LEATHER);
      P(new THREE.BoxGeometry(0.016, 0.040, 0.064), COL.gunPark, 0, MAT_GUN_PARK, -0.152, 0.058, 0, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.026, 0.128, 0.064, 0.007), COL.gunRubber, 0, MAT_RUBBER, -0.256, 0.002, 0, 0, 0, 0, MID_RUBBER);
    } else {
      P(extrudeXY([
        [-0.065, 0.066], [-0.246, 0.058], [-0.246, -0.052], [-0.195, -0.052], [-0.105, -0.018], [-0.065, 0.002],
      ], 0.064, 0.009, 1), stockCol, 0, stockMat, 0, 0, 0, 0, 0, 0, stockMid);
      P(chamferBox(0.124, 0.040, 0.068, 0.010), COL.gunRubber, 0, MAT_RUBBER, -0.145, 0.076, 0, 0, 0, 0, MID_RUBBER);
      P(chamferBox(0.030, 0.128, 0.070, 0.007), COL.gunRubber, 0, MAT_RUBBER, -0.258, 0.008, 0, 0, 0, 0, MID_RUBBER);
    }
    // Handguard (faceted slotted walnut SVD + ferrules vs fluted M-LOK steel SR-25 + top Picatinny rail)
    if (isT) {
      P(chamferBox(0.41, 0.068, 0.058, 0.010), COL.wood, 0, MAT_WOOD, 0.48, 0.052, 0, 0, 0, 0, MID_WOOD);
      for (const sx of [0.36, 0.47, 0.58]) {
        P(new THREE.BoxGeometry(0.072, 0.012, 0.060), COL.linerDark, 0, MAT_RUBBER, sx, 0.062, 0, 0, 0, 0, MID_RUBBER);
      }
      P(new THREE.BoxGeometry(0.020, 0.076, 0.064), COL.gunPark, 0, MAT_GUN_PARK, 0.278, 0.052, 0, 0, 0, 0, MID_GUNMETAL);
      P(new THREE.BoxGeometry(0.020, 0.076, 0.064), COL.gunPark, 0, MAT_GUN_PARK, 0.684, 0.052, 0, 0, 0, 0, MID_GUNMETAL);
    } else {
      P(new THREE.CylinderGeometry(0.038, 0.038, 0.42, 14, 1, true), COL.gunPark, 0, MAT_GUN_PARK, 0.48, 0.052, 0, 0, 0, -Math.PI / 2, MID_GUNMETAL);
      P(chamferBox(0.40, 0.016, 0.038, 0.003), COL.gunAnod, 0, MAT_GUN_ANOD, 0.47, 0.094, 0, 0, 0, 0, MID_GUNMETAL);
    }
    P(new THREE.CylinderGeometry(0.019, 0.019, 0.42, 8, 1, false), COL.gunAnod, 0, MAT_STEEL, 0.48, 0.052, 0, 0, 0, -Math.PI / 2, MID_STEEL);
    P(chamferBox(0.046, 0.062, 0.044, 0.006), COL.steel, 0, MAT_STEEL, 0.72, 0.064, 0, 0, 0, 0, MID_STEEL);
    P(new THREE.CylinderGeometry(0.020, 0.022, 0.28, 12, 1, true), COL.steel, 0, MAT_STEEL, 0.82, 0.052, 0, 0, 0, -Math.PI / 2, MID_STEEL);
    // Suppressor w/ thermal wrap (burlap olive T vs FDE CT!)
    P(latheY([
      [0.034, -0.125], [0.045, -0.115], [0.045, 0.112], [0.040, 0.125], [0.0, 0.125],
    ], 16), COL.gunPark, 0, MAT_GUN_PARK, 1.05, 0.052, 0, 0, 0, -Math.PI / 2, MID_GUNMETAL);
    P(new THREE.CylinderGeometry(0.020, 0.020, 0.006, 8), COL.linerDark, 0, MAT_RUBBER, 1.174, 0.052, 0, 0, 0, -Math.PI / 2, MID_RUBBER);
    P(new THREE.CylinderGeometry(0.047, 0.047, 0.112, 14, 1, true), isT ? COL.tScoutBurlap : COL.fde, 0, MAT_FATIGUE, 1.03, 0.052, 0, 0, 0, -Math.PI / 2, isT ? MID_CANVAS : MID_CORDURA);
    for (const rxOff of [0.955, 1.115, 1.158]) {
      P(new THREE.CylinderGeometry(0.048, 0.048, 0.016, 14, 1, true), COL.gunPark, 0, MAT_GUN_PARK, rxOff, 0.052, 0, 0, 0, -Math.PI / 2, MID_GUNMETAL);
    }
    // Optic: T left-offset olive-grey PSO-1 on dovetail side-mount + rubber eyepiece cup vs CT SR-25 LPVO + dual rings + canted RMR
    const scZ = isT ? -0.012 : 0.0;
    const bellR = isT ? 0.044 : 0.040;
    if (isT) {
      P(extrudeXY([
        [-0.010, 0.048], [0.110, 0.048], [0.092, 0.140], [0.024, 0.140],
      ], 0.020, 0.003, 1), 0x45493b, 0, MAT_GUN_PARK, 0, 0, -0.036, 0, 0, 0, MID_GUNMETAL);
      P(new THREE.CylinderGeometry(0.031, 0.040, 0.044, 12, 1, true), COL.gunRubber, 0, MAT_RUBBER, -0.042, 0.155, scZ, 0, 0, -Math.PI / 2, MID_RUBBER);
    } else {
      for (const rxOff of [0.02, 0.20]) {
        P(chamferBox(0.028, 0.066, 0.052, 0.006), COL.gunAnod, 0, MAT_GUN_ANOD, rxOff, 0.118, 0, 0, 0, 0, MID_GUNMETAL);
      }
      // Canted RMR tucked flush onto forward scope ring (0 extra tris, eliminates 6.1 mm air gap)
      P(chamferBox(0.044, 0.030, 0.032, 0.005), COL.gunPark, 0, MAT_GUN_PARK, 0.205, 0.126, 0.042, 0.72, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.012, 0.018, 0.022, 0.002), lensCol, 0.05, MAT_OPTIC, 0.228, 0.128, 0.044, 0.72, 0, 0, MID_OPTIC);
    }
    P(latheY([
      [0.040, -0.155], [0.038, -0.095], [0.030, -0.065], [0.030, 0.055],
      [0.036, 0.105], [bellR, 0.155], [bellR, 0.208],
    ], 16), isT ? 0x4b5140 : COL.gunPark, 0, MAT_GUN_PARK, 0.135, 0.155, scZ, 0, 0, -Math.PI / 2, MID_GUNMETAL);
    P(new THREE.CylinderGeometry(0.017, 0.017, 0.040, 10), COL.gunAnod, 0, MAT_GUN_ANOD, 0.11, 0.198, scZ, 0, 0, 0, MID_GUNMETAL);
    P(new THREE.CylinderGeometry(0.016, 0.016, 0.036, 10), COL.gunAnod, 0, MAT_GUN_ANOD, 0.11, 0.155, scZ + 0.044, Math.PI / 2, 0, 0, MID_GUNMETAL);
    P(new THREE.TorusGeometry(bellR, 0.006, 6, 16), COL.gunAnod, 0, MAT_GUN_ANOD, 0.340, 0.155, scZ, 0, Math.PI / 2, 0, MID_GUNMETAL);
    // Dark glossy coated objective & rear ocular glass fitted cleanly inside slim anodized scope rims
    P(new THREE.CylinderGeometry(bellR - 0.006, bellR - 0.006, 0.012, 16), lensCol, 0.05, MAT_OPTIC, 0.338, 0.155, scZ, 0, 0, -Math.PI / 2, MID_OPTIC);
    P(new THREE.CylinderGeometry(0.032, 0.032, 0.008, 10), lensCol, 0.05, MAT_OPTIC, -0.021, 0.155, scZ, 0, 0, -Math.PI / 2, MID_OPTIC);
    // Magazine: curved 10rd stamped-steel SVD vs straight 20rd SR-25 box mag
    if (includeMag) {
      if (isT) {
        P(extrudeXY([
          [0.128, -0.008], [0.204, -0.008], [0.214, -0.098], [0.140, -0.106],
        ], 0.046, 0.005, 1), COL.gunPark, 0, MAT_GUN_PARK, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
        P(new THREE.BoxGeometry(0.080, 0.016, 0.054), COL.gunRubber, 0, MAT_RUBBER, 0.177, -0.104, 0, 0, 0, -0.08, MID_RUBBER);
      } else {
        P(chamferBox(0.086, 0.128, 0.054, 0.007), COL.gunPark, 0, MAT_GUN_PARK, 0.16, -0.058, 0, 0, 0, 0, MID_GUNMETAL);
        P(new THREE.BoxGeometry(0.092, 0.018, 0.060), COL.gunRubber, 0, MAT_RUBBER, 0.16, -0.122, 0, 0, 0, 0, MID_RUBBER);
        P(new THREE.BoxGeometry(0.012, 0.105, 0.060), COL.gunAnod, 0, MAT_STEEL, 0.140, -0.056, 0, 0, 0, 0, MID_STEEL);
        P(new THREE.BoxGeometry(0.012, 0.105, 0.060), COL.gunAnod, 0, MAT_STEEL, 0.180, -0.056, 0, 0, 0, 0, MID_STEEL);
      }
    }
    // Folded bipod (CT SR-25 only — keeps classic sleek SVD silhouette and weapon_max_tris <= 1900!)
    if (!isT) {
      P(new THREE.BoxGeometry(0.068, 0.022, 0.046), COL.gunPark, 0, MAT_GUN_PARK, 0.505, 0.009, 0, 0, 0, 0, MID_GUNMETAL);
      P(new THREE.BoxGeometry(0.032, 0.026, 0.096), COL.gunPark, 0, MAT_GUN_PARK, 0.505, -0.004, 0, 0, 0, 0, MID_GUNMETAL);
      for (const sz of [-1, 1]) {
        P(new THREE.CylinderGeometry(0.011, 0.011, 0.22, 8), COL.steel, 0, MAT_STEEL, 0.60, -0.004, sz * 0.042, 0, 0, -Math.PI / 2, MID_STEEL);
        P(new THREE.CylinderGeometry(0.016, 0.014, 0.026, 8), COL.gunRubber, 0, MAT_RUBBER, 0.70, -0.004, sz * 0.042, 0, 0, -Math.PI / 2, MID_RUBBER);
      }
    }
  } else if (w === 3) {
    // Scaled-down realistic sidearms (grip anchored at origin): CT Glock 19 w/ compact X300U vs T Makarov PM w/ walnut scales
    if (!isT) {
      // Swept ergonomic polymer grip w/ beavertail & finger relief
      P(extrudeXY([
        [-0.044, 0.028], [0.020, 0.028], [0.022, 0.008], [0.006, -0.094],
        [-0.046, -0.088], [-0.032, 0.008], [-0.052, 0.024],
      ], 0.038, 0.006, 1), COL.gunPoly, 0, MAT_GUN_POLY, 0, 0, 0, 0, 0, 0, MID_POLYMER);
      if (includeMag) {
        P(chamferBox(0.056, 0.014, 0.042, 0.003), COL.gunPark, 0, MAT_GUN_PARK, -0.020, -0.098, 0, 0, 0, 0.16, MID_POLYMER);
      }
      // Contoured trigger guard loop + trigger shoe (no thin square wire gap)
      P(extrudeXY([
        [0.018, 0.006], [0.072, 0.006], [0.078, -0.022], [0.064, -0.034], [0.016, -0.034],
        [0.014, -0.024], [0.056, -0.024], [0.064, -0.014], [0.060, -0.004], [0.018, -0.004],
      ], 0.016, 0.002, 1), COL.gunPoly, 0, MAT_GUN_POLY, 0, 0, 0, 0, 0, 0, MID_POLYMER);
      P(chamferBox(0.007, 0.020, 0.007, 0.002), COL.gunPark, 0, MAT_GUN_PARK, 0.042, -0.014, 0, 0, 0, -0.22, MID_GUNMETAL);
      // Polymer dust cover / rail frame (overlaps slide base cleanly with zero light gap)
      P(chamferBox(0.246, 0.030, 0.040, 0.005), COL.gunPoly, 0, MAT_GUN_POLY, 0.098, 0.026, 0, 0, 0, 0, MID_POLYMER);
      // Tapered beveled steel slide + top deck + recessed right ejection port (split to buildPistolSlideGeometry when rigged)
      if (includeSlide) {
        P(chamferBox(0.258, 0.038, 0.042, 0.007), COL.gunAnod, 0, MAT_GUN_ANOD, 0.095, 0.051, 0, 0, 0, 0, MID_GUNMETAL);
        P(chamferBox(0.250, 0.012, 0.032, 0.004), COL.steel, 0, MAT_GUN_ANOD, 0.095, 0.071, 0, 0, 0, 0, MID_GUNMETAL);
        P(chamferBox(0.050, 0.018, 0.006, 0.001), COL.linerDark, 0, MAT_RUBBER, 0.098, 0.057, 0.020, 0, 0, 0, MID_RUBBER);
      }
      // Stationary exposed steel barrel hood (revealed when slide locks back / blows back)
      P(chamferBox(0.046, 0.014, 0.005, 0.001), COL.steel, 0, MAT_STEEL, 0.100, 0.057, 0.018, 0, 0, 0, MID_STEEL);
      if (includeSlide) {
        // Rear slide cocking serrations
        for (const sx of [-0.018, -0.008, 0.002, 0.012, 0.022]) {
          P(chamferBox(0.004, 0.028, 0.045, 0.001), COL.gunPark, 0, MAT_GUN_PARK, sx, 0.050, 0, 0, 0, 0, MID_GUNMETAL);
        }
      }
      // Barrel tip + dark bore face
      P(new THREE.CylinderGeometry(0.0115, 0.0115, 0.020, 10), COL.steel, 0, MAT_STEEL, 0.224, 0.051, 0, 0, 0, -Math.PI / 2, MID_STEEL);
      P(new THREE.CylinderGeometry(0.007, 0.007, 0.004, 8), COL.linerDark, 0, MAT_RUBBER, 0.233, 0.051, 0, 0, 0, -Math.PI / 2, MID_RUBBER);
      // Compact X300U weaponlight clamped flush against bottom of dust cover
      P(chamferBox(0.092, 0.028, 0.036, 0.005), COL.gunRubber, 0, MAT_RUBBER, 0.172, 0.005, 0, 0, 0, 0, MID_GUNMETAL);
      P(new THREE.CylinderGeometry(0.013, 0.013, 0.026, 10), COL.gunAnod, 0, MAT_GUN_ANOD, 0.214, 0.005, 0, 0, 0, -Math.PI / 2, MID_GUNMETAL);
      P(new THREE.CylinderGeometry(0.010, 0.010, 0.004, 10), 0xd5d2c8, 0.08, MAT_OPTIC, 0.226, 0.005, 0, 0, 0, -Math.PI / 2, MID_OPTIC);
      if (includeSlide) {
        // Low-profile tritium night sights (subtle glow <= 0.08, no oversized glowing stud)
        P(chamferBox(0.012, 0.009, 0.009, 0.002), COL.gunPark, 0, MAT_GUN_PARK, 0.210, 0.080, 0, 0, 0, 0, MID_GUNMETAL);
        P(chamferBox(0.004, 0.004, 0.005, 0.001), 0x7fdba4, 0.08, MAT_OPTIC, 0.205, 0.081, 0, 0, 0, 0, MID_OPTIC);
        P(chamferBox(0.010, 0.009, 0.024, 0.002), COL.gunPark, 0, MAT_GUN_PARK, -0.020, 0.080, 0, 0, 0, 0, MID_GUNMETAL);
        for (const sz of [-1, 1]) {
          P(chamferBox(0.004, 0.004, 0.004, 0.001), 0x7fdba4, 0.06, MAT_OPTIC, -0.025, 0.081, sz * 0.008, 0, 0, 0, MID_OPTIC);
        }
      }
    } else {
      // T Makarov PM: metal backstrap + contoured oiled walnut grip panels + spur hammer + rounded blued slide
      P(extrudeXY([[-0.036, 0.028], [0.016, 0.028], [0.002, -0.088], [-0.044, -0.082]], 0.028, 0.004, 1), COL.gunDark, 0, MAT_GUN, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
      P(extrudeXY([[-0.028, 0.020], [0.012, 0.020], [0.000, -0.080], [-0.038, -0.076]], 0.038, 0.005, 1), COL.woodDark, 0, MAT_WOOD, 0, 0, 0, 0, 0, 0, MID_WOOD);
      if (includeMag) {
        P(chamferBox(0.046, 0.012, 0.034, 0.003), COL.gunDark, 0, MAT_STEEL, -0.020, -0.092, 0, 0, 0, 0.14, MID_STEEL);
      }
      // Rounded Makarov teardrop trigger guard + trigger shoe
      P(extrudeXY([
        [0.016, 0.006], [0.064, 0.006], [0.070, -0.018], [0.058, -0.030], [0.016, -0.030],
        [0.014, -0.021], [0.052, -0.021], [0.059, -0.011], [0.054, -0.003], [0.016, -0.003],
      ], 0.013, 0.002, 1), COL.gunDark, 0, MAT_GUN, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
      P(chamferBox(0.006, 0.018, 0.006, 0.002), COL.steel, 0, MAT_STEEL, 0.038, -0.012, 0, 0, 0, -0.20, MID_STEEL);
      // Dust cover + rounded parkerized-steel slide (bore face aligned w/ WEAPON_MUZZLE[3]=0.235) + top rib + spur hammer
      P(chamferBox(0.212, 0.030, 0.032, 0.005), COL.gunDark, 0, MAT_GUN, 0.091, 0.026, 0, 0, 0, 0, MID_GUNMETAL);
      if (includeSlide) {
        appendPistolSlideParts(P, true);
      }
      P(chamferBox(0.022, 0.018, 0.014, 0.003), COL.steel, 0, MAT_STEEL, -0.032, 0.050, 0, 0, 0, 0.55, MID_STEEL);
      P(chamferBox(0.040, 0.012, 0.004, 0.001), COL.steel, 0, MAT_STEEL, 0.094, 0.055, 0.016, 0, 0, 0, MID_STEEL);
      // Barrel bushing + dark bore (face at x=0.235 matching shared WEAPON_MUZZLE[3])
      P(new THREE.CylinderGeometry(0.0105, 0.0105, 0.020, 10), COL.steel, 0, MAT_STEEL, 0.223, 0.049, 0, 0, 0, -Math.PI / 2, MID_STEEL);
      P(new THREE.CylinderGeometry(0.0065, 0.0065, 0.004, 8), COL.linerDark, 0, MAT_RUBBER, 0.233, 0.049, 0, 0, 0, -Math.PI / 2, MID_RUBBER);
    }
  } else {
    // Combat knives: distinct CT single-edged angular Tanto vs T clipped-point Bowie (sleek ~8.5 mm spine, readable at 48 deg ortho!)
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
  return bake(L, false);
}

// Animated AK-74M right-side charging handle & carrier slide plate in weapon-local coordinates.
export function buildAkBoltHandleGeometry() {
  const L = [];
  const P = (geom, hex, glow, mat, px, py, pz, rx = 0, ry = 0, rz = 0, mid = -1) =>
    part(L, 0, geom, hex, glow, px, py, pz, rx, ry, rz, 1, 1, 1, mat[0], mat[1], mid);
  P(chamferBox(0.036, 0.018, 0.034, 0.004), COL.steel, 0, MAT_STEEL, 0.145, 0.068, 0.048, 0, 0, 0, MID_STEEL);
  P(new THREE.BoxGeometry(0.072, 0.022, 0.008), COL.gunAnod, 0, MAT_STEEL, 0.125, 0.068, 0.037, 0, 0, 0, MID_STEEL);
  return bake(L, false);
}

// Animated Glock 19 (team=1) / Makarov PM (team=0) upper slide in weapon-local coordinates (reuses rig.boltMesh).
export function buildPistolSlideGeometry(team) {
  const L = [];
  const P = (geom, hex, glow, mat, px, py, pz, rx = 0, ry = 0, rz = 0, mid = -1) =>
    part(L, 0, geom, hex, glow, px, py, pz, rx, ry, rz, 1, 1, 1, mat[0], mat[1], mid);
  appendPistolSlideParts(P, team === 0);
  return bake(L, false);
}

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

// Sliding shotgun pump forend geometry in weapon-local coordinates (seated offset = (0,0,0)).
// Reuses bake() so pbr/aTexUv/aTan/aMatId match dropWeaponMat with zero extra shader programs.
export function buildPumpForendGeometry(team) {
  const L = [];
  appendPumpForendParts(L, team);
  return bake(L, false);
}

// Detachable reload magazine geometry in weapon-local coordinates (seated offset = (0,0,0)).
// Reuses bake() so pbr/aTexUv/aTan/aMatId match dropWeaponMat with zero extra shader programs.
export function buildMagGeometry(w, team) {
  const L = [];
  const isT = team === 0;
  const P = (geom, hex, glow, mat, px, py, pz, rx = 0, ry = 0, rz = 0, mid = -1) =>
    part(L, 0, geom, hex, glow, px, py, pz, rx, ry, rz, 1, 1, 1, mat[0], mat[1], mid);
  if (w === 1) {
    if (isT) {
      P(extrudeXY([
        [0.125, -0.008], [0.198, -0.008], [0.220, -0.105], [0.268, -0.228],
        [0.194, -0.246], [0.146, -0.118],
      ], 0.052, 0.007, 1), COL.bakelite, 0, MAT_FDE, 0, 0, 0, 0, 0, 0, MID_POLYMER);
      for (const rzOff of [-0.015, 0.015]) {
        P(chamferBox(0.014, 0.195, 0.060, 0.002), 0x4e2111, 0, MAT_FDE, 0.192 + rzOff * 0.9, -0.124, 0, 0, 0, 0.295, MID_POLYMER);
      }
      P(chamferBox(0.066, 0.022, 0.050, 0.004), COL.gunPark, 0, MAT_GUN_PARK, 0.230, -0.238, 0, 0, 0, 0.24, MID_GUNMETAL);
    } else {
      P(extrudeXY([
        [0.106, -0.038], [0.180, -0.038], [0.194, -0.118], [0.228, -0.222],
        [0.158, -0.238], [0.122, -0.125],
      ], 0.052, 0.007, 1), COL.gunPoly, 0, MAT_GUN_POLY, 0, 0, 0, 0, 0, 0, MID_POLYMER);
      P(chamferBox(0.024, 0.060, 0.056, 0.003), COL.brass, 0, MAT_STEEL, 0.168, -0.145, 0, 0, 0, 0.28, MID_STEEL);
      P(chamferBox(0.064, 0.026, 0.050, 0.004), COL.gunRubber, 0, MAT_RUBBER, 0.194, -0.230, 0, 0, 0, 0.225, MID_RUBBER);
    }
  } else if (w === 2) {
    if (isT) {
      P(extrudeXY([
        [0.128, -0.008], [0.204, -0.008], [0.214, -0.098], [0.140, -0.106],
      ], 0.046, 0.005, 1), COL.gunPark, 0, MAT_GUN_PARK, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
      P(new THREE.BoxGeometry(0.080, 0.016, 0.054), COL.gunRubber, 0, MAT_RUBBER, 0.177, -0.104, 0, 0, 0, -0.08, MID_RUBBER);
    } else {
      P(chamferBox(0.086, 0.128, 0.054, 0.007), COL.gunPark, 0, MAT_GUN_PARK, 0.16, -0.058, 0, 0, 0, 0, MID_GUNMETAL);
      P(new THREE.BoxGeometry(0.092, 0.018, 0.060), COL.gunRubber, 0, MAT_RUBBER, 0.16, -0.122, 0, 0, 0, 0, MID_RUBBER);
      P(new THREE.BoxGeometry(0.012, 0.105, 0.060), COL.gunAnod, 0, MAT_STEEL, 0.140, -0.056, 0, 0, 0, 0, MID_STEEL);
      P(new THREE.BoxGeometry(0.012, 0.105, 0.060), COL.gunAnod, 0, MAT_STEEL, 0.180, -0.056, 0, 0, 0, 0, MID_STEEL);
    }
  } else if (w === 3) {
    if (!isT) {
      P(chamferBox(0.032, 0.090, 0.022, 0.002), COL.steel, 0, MAT_STEEL, -0.013, -0.052, 0, 0, 0, 0.156, MID_STEEL);
      P(chamferBox(0.056, 0.014, 0.042, 0.003), COL.gunPark, 0, MAT_GUN_PARK, -0.020, -0.098, 0, 0, 0, 0.16, MID_POLYMER);
    } else {
      P(chamferBox(0.026, 0.084, 0.018, 0.002), COL.steel, 0, MAT_STEEL, -0.014, -0.048, 0, 0, 0, 0.140, MID_STEEL);
      P(chamferBox(0.046, 0.012, 0.034, 0.003), COL.gunDark, 0, MAT_STEEL, -0.020, -0.092, 0, 0, 0, 0.14, MID_STEEL);
    }
  }
  return bake(L, false);
}

// Popped-off 3D helmet prop matching realistic matte slate-graphite CT RAID helmet & battered dark-iron T Altyn shell.
// Local origin at helmet base rim (y = 0), dome rises above y = 0.

export function buildPoppedHelmetGeometry(team) {
  const L = [];
  const isBlue = team === 1;
  const P = (geom, hex, glow, mat, px, py, pz, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1, mid = -1) =>
    part(L, 0, geom, hex, glow, px, py, pz, rx, ry, rz, sx, sy, sz, mat[0], mat[1], mid);
  // Shared concave interior suspension pads & crossed matte nylon chinstrap webbing
  const pushLinerAndStraps = (padCol, rimY, sx, sz) => {
    P(makeConcaveLinerLathe([
      [0.172, rimY + 0.016], [0.146, rimY + 0.095], [0.064, rimY + 0.156],
    ], 12), COL.linerDark, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, sx, 1.0, sz, MID_RUBBER);
    // Contoured crown foam ring
    P(new THREE.TorusGeometry(0.082, 0.015, 4, 10), padCol, 0, MAT_RUBBER, 0, 0.110, 0, Math.PI / 2, 0, 0, 1, 1, 1, MID_RUBBER);
    // 5 tilted wall-hugging foam wedge pads
    for (let k = 0; k < 5; k++) {
      const a = (k / 5) * TAU;
      P(new THREE.BoxGeometry(0.044, 0.052, 0.052), padCol, 0, MAT_RUBBER, Math.cos(a) * 0.118, 0.068, Math.sin(a) * 0.114, 0, -a, -0.34, 1, 1, 1, MID_RUBBER);
    }
    // Crossed matte nylon chinstrap webbing + chin cup
    P(new THREE.BoxGeometry(0.024, 0.006, 0.304), COL.pad, 0, MAT_ARMOR, 0.018, 0.032, 0, 0, 0.18, 0, 1, 1, 1, MID_CORDURA);
    P(new THREE.BoxGeometry(0.024, 0.006, 0.304), COL.pad, 0, MAT_ARMOR, -0.018, 0.030, 0, 0, -0.18, 0, 1, 1, 1, MID_CORDURA);
    P(new THREE.BoxGeometry(0.054, 0.014, 0.058), isBlue ? COL.ctVest : COL.tBoot, 0, isBlue ? MAT_ARMOR : MAT_LEATHER, 0.0, 0.034, 0.0, 0, 0, 0, 1, 1, 1, isBlue ? MID_CORDURA : MID_LEATHER);
  };
  if (isBlue) {
    // CT RAID high-cut matte slate-graphite ballistic shell + concave liner + foam pads + chinstrap webbing
    const ctProf = [
      [0.194, 0.002], [0.190, 0.036], [0.180, 0.088], [0.156, 0.138],
      [0.118, 0.174], [0.068, 0.194], [0.0, 0.200],
    ];
    P(latheY(ctProf, 14), COL.ctHelmet, 0, MAT_KEVLAR, 0, 0.0, 0, 0, 0, 0, 1.07, 1.0, 1.02, MID_KEVLAR);
    P(domeBand(ctProf, 0.042, 0.082, 0.005, Math.PI * 0.5 + 0.68, TAU - 1.36, 12), COL.ctAzure, 0, MAT_FATIGUE, 0, 0.0, 0, 0, 0, 0, 1.07, 1.0, 1.02, MID_PATCH);
    pushLinerAndStraps(0x353b45, 0.010, 1.04, 1.00);
    P(new THREE.TorusGeometry(0.190, 0.012, 4, 14), COL.pad, 0, MAT_RUBBER, 0, 0.016, 0, Math.PI / 2, 0, 0, 1.07, 1.02, 1.0, MID_RUBBER);
    P(new THREE.BoxGeometry(0.044, 0.062, 0.068), COL.gunDark, 0, MAT_GUN, 0.206, 0.086, 0, 0, 0, -0.25, 1, 1, 1, MID_GUNMETAL);
    P(new THREE.BoxGeometry(0.054, 0.068, 0.112), COL.ctVest, 0, MAT_ARMOR, -0.186, 0.070, 0, 0, 0, 0.22, 1, 1, 1, MID_CORDURA);
    for (const sz of [-1, 1]) {
      P(new THREE.BoxGeometry(0.146, 0.022, 0.020), COL.gunDark, 0, MAT_GUN, 0.012, 0.050, sz * 0.196, 0, 0, 0, 1, 1, 1, MID_POLYMER);
      P(new THREE.CylinderGeometry(0.022, 0.022, 0.018, 8), COL.steel, 0, MAT_STEEL, 0.046, 0.054, sz * 0.198, Math.PI / 2, 0, 0, 1, 1, 1, MID_STEEL);
    }
    P(new THREE.BoxGeometry(0.118, 0.014, 0.086), COL.ctVest, 0, MAT_FATIGUE, -0.020, 0.194, 0, 0, 0, 0, 1, 1, 1, MID_PATCH);
    P(new THREE.BoxGeometry(0.042, 0.016, 0.032), COL.ctAzure, 0, MAT_OPTIC, -0.032, 0.205, 0, 0, 0, 0, 1, 1, 1, MID_OPTIC);
  } else {
    // T battered dark-iron Altyn titanium shell + lowered dorsal rib + concave liner + foam pads + chinstrap webbing
    const tProf = [
      [0.192, 0.002], [0.196, 0.038], [0.194, 0.080], [0.184, 0.130],
      [0.160, 0.172], [0.120, 0.204], [0.068, 0.222], [0.0, 0.228],
    ];
    P(latheY(tProf, 14), COL.tAltyn, 0, MAT_ALTYN, 0, 0.0, 0, 0, 0, 0, 1.08, 1.0, 1.04, MID_TITANIUM);
    P(domeBand(tProf, 0.050, 0.086, 0.005, Math.PI * 0.5 + 0.95, TAU - 1.90, 12), COL.tCrimson, 0, MAT_FATIGUE, 0, 0.0, 0, 0, 0, 0, 1.08, 1.0, 1.04, MID_PATCH);
    pushLinerAndStraps(0x3b342e, 0.014, 1.05, 1.01);
    P(new THREE.TorusGeometry(0.195, 0.014, 4, 14), COL.pad, 0, MAT_RUBBER, 0, 0.016, 0, Math.PI / 2, 0, 0, 1.08, 1.04, 1.0, MID_RUBBER);
    P(new THREE.CylinderGeometry(0.208, 0.214, 0.058, 10, 1, true, Math.PI * 0.5 - 0.90, 1.80), COL.tAltyn, 0, MAT_ALTYN, 0.004, 0.098, 0, 0, 0, 0, 1, 1, 1, MID_TITANIUM);
    // Match lowered hammered titanium dorsal rib + narrow muted crimson spine paint stripe
    P(extrudeXY([
      [-0.174, 0.145], [-0.132, 0.222], [0.088, 0.226], [0.154, 0.166], [0.122, 0.138], [-0.140, 0.132],
    ], 0.034, 0.005, 1), COL.tAltyn, 0, MAT_ALTYN, -0.004, 0, 0, 0, 0, 0, 1, 1, 1, MID_TITANIUM);
    P(new THREE.BoxGeometry(0.206, 0.012, 0.014), 0x7e1924, 0, MAT_FATIGUE, -0.024, 0.232, 0, 0, 0, 0.02, 1, 1, 1, MID_PATCH);
    P(new THREE.CylinderGeometry(0.192, 0.206, 0.080, 12, 1, true, Math.PI * 0.5 + 1.05, TAU - 2.10), COL.tVest, 0, MAT_ARMOR, -0.008, 0.036, 0, 0, 0, 0, 1, 1, 1, MID_CANVAS);
    for (const sz of [-1, 1]) {
      P(new THREE.CylinderGeometry(0.026, 0.026, 0.024, 8), COL.steel, 0, MAT_STEEL, 0.036, 0.096, sz * 0.202, Math.PI / 2, 0, 0, 1, 1, 1, MID_STEEL);
    }
  }
  return bake(L, false);
}

// Watertight curved ballistic slab around +Y, centered on +X (a = 0), +a toward +Z.
// Outward normals duplicated per face group (outer, inner, top, bottom, aLo wall, aHi wall).
// Optional ySlope shifts y by ySlope * Math.abs(a) for flush curved shield chevrons.

export function buildShieldChassisGeometry(team) {
  const L = [];
  const isCT = team === 1;
  const P = (geom, hex, glow, mat, px, py, pz, rx = 0, ry = 0, rz = 0, mid = -1) =>
    part(L, 0, geom, hex, glow, px, py, pz, rx, ry, rz, 1, 1, 1, mat[0], mat[1], mid);
  if (isCT) {
    const bodyCol = 0x1e252e;
    const rIn = 0.592, rOut = 0.626;
    const arcHalf = 0.90;
    const vpHalf = 0.43;
    // 4 watertight composite slabs forming closed thickness & all 4 viewport aperture walls
    P(solidArc(rIn, rOut, -0.52, 0.16, -arcHalf, arcHalf, 20), bodyCol, 0, MAT_KEVLAR, 0, 0, 0, 0, 0, 0, MID_KEVLAR);
    P(solidArc(rIn, rOut, 0.40, 0.54, -arcHalf, arcHalf, 20), bodyCol, 0, MAT_KEVLAR, 0, 0, 0, 0, 0, 0, MID_KEVLAR);
    P(solidArc(rIn, rOut, 0.158, 0.402, -arcHalf, -vpHalf, 6), bodyCol, 0, MAT_KEVLAR, 0, 0, 0, 0, 0, 0, MID_KEVLAR);
    P(solidArc(rIn, rOut, 0.158, 0.402, vpHalf, arcHalf, 6), bodyCol, 0, MAT_KEVLAR, 0, 0, 0, 0, 0, 0, MID_KEVLAR);
    // Wrapped rubber perimeter edge bumpers
    P(solidArc(0.584, 0.636, 0.522, 0.562, -0.918, 0.918, 20), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, MID_RUBBER);
    P(solidArc(0.584, 0.636, -0.556, -0.506, -0.918, 0.918, 20), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, MID_RUBBER);
    for (const sz of [-1, 1]) {
      const a0 = sz > 0 ? 0.886 : -0.918;
      const a1 = sz > 0 ? 0.918 : -0.886;
      P(solidArc(0.584, 0.636, -0.51, 0.525, a0, a1, 2), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, MID_RUBBER);
    }
    // Recessed rubber aperture gasket lining the glazing cutout
    P(solidArc(0.594, 0.628, 0.392, 0.404, -0.434, 0.434, 12), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, MID_RUBBER);
    P(solidArc(0.594, 0.628, 0.156, 0.168, -0.434, 0.434, 12), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, MID_RUBBER);
    for (const sz of [-1, 1]) {
      const a0 = sz > 0 ? 0.422 : -0.434;
      const a1 = sz > 0 ? 0.434 : -0.422;
      P(solidArc(0.594, 0.628, 0.166, 0.394, a0, a1, 1), COL.pad, 0, MAT_RUBBER, 0, 0, 0, 0, 0, 0, MID_RUBBER);
    }
    // Flush bolted steel viewport bezel seated directly on rOut
    P(solidArc(0.622, 0.642, 0.392, 0.432, -0.468, 0.468, 14), COL.gunDark, 0, MAT_GUN, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
    P(solidArc(0.622, 0.642, 0.128, 0.168, -0.468, 0.468, 14), COL.gunDark, 0, MAT_GUN, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
    for (const sz of [-1, 1]) {
      const a0 = sz > 0 ? 0.426 : -0.468;
      const a1 = sz > 0 ? 0.468 : -0.426;
      P(solidArc(0.622, 0.642, 0.168, 0.392, a0, a1, 2), COL.gunDark, 0, MAT_GUN, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
    }
    for (let bi = -2; bi <= 2; bi++) {
      const ba = bi * 0.175;
      const bx = 0.644 * Math.cos(ba);
      const bz = 0.644 * Math.sin(ba);
      for (const by of [0.148, 0.412]) {
        P(new THREE.CylinderGeometry(0.011, 0.012, 0.016, 6), COL.steel, 0, MAT_STEEL, bx, by, bz, 0, -ba, Math.PI / 2, MID_STEEL);
      }
    }
    // Molded curved stiffener rib + refined RAID/GIGN stencil stripe & flush curved chevron wings
    P(solidArc(0.624, 0.634, -0.175, -0.140, -0.885, 0.885, 16), COL.gunDark, 0, MAT_GUN, 0, 0, 0, 0, 0, 0, MID_GUNMETAL);
    P(solidArc(0.625, 0.630, 0.452, 0.494, -0.58, 0.58, 14), 0x1f6aa0, 0, MAT_FATIGUE, 0, 0, 0, 0, 0, 0, MID_PATCH);
    P(solidArc(0.624, 0.630, -0.320, -0.295, -0.42, 0.0, 6, -0.095), 0x1f6aa0, 0, MAT_FATIGUE, 0, 0, 0, 0, 0, 0, MID_PATCH);
    P(solidArc(0.624, 0.630, -0.320, -0.295, 0.0, 0.42, 6, -0.095), 0x1f6aa0, 0, MAT_FATIGUE, 0, 0, 0, 0, 0, 0, MID_PATCH);
    // Shrouded dual LED floodlight bar w/ brow hood & recessed neutral optics (back face x=0.601 seals flush on curved r=0.626 slab)
    P(chamferBox(0.056, 0.036, 0.29, 0.007), COL.gunDark, 0, MAT_GUN, 0.629, 0.102, 0, 0, 0, 0, MID_GUNMETAL);
    P(chamferBox(0.069, 0.008, 0.28, 0.002), COL.pad, 0, MAT_RUBBER, 0.6355, 0.120, 0, 0, 0, 0, MID_RUBBER);
    for (const sz of [-1, 1]) {
      P(new THREE.CylinderGeometry(0.017, 0.017, 0.012, 12), COL.steel, 0, MAT_STEEL, 0.654, 0.100, sz * 0.088, 0, 0, -Math.PI / 2, MID_STEEL);
      P(new THREE.CylinderGeometry(0.013, 0.013, 0.008, 12), 0xdbe6ef, 0.18, MAT_OPTIC, 0.657, 0.100, sz * 0.088, 0, 0, -Math.PI / 2, MID_OPTIC);
    }
  } else {
    // T improvised 3-panel bent welded steel plate (flat center + +/-32 deg wings, folded flanges, twin rebar!)
    const px0 = 0.585;
    const halfW = 0.285;
    const vpHalfW = 0.62 * Math.sin(0.38); // 0.230
    const cheekW = 0.058;
    const wingAng = 32 * Math.PI / 180;
    const wingLen = 0.318;
    const wingCx = px0 - (wingLen * 0.5) * Math.sin(wingAng);
    const wingCz = halfW + (wingLen * 0.5) * Math.cos(wingAng);
    P(chamferBox(0.026, 0.68, halfW * 2 + 0.008, 0.004), COL.tAltyn, 0, MAT_ALTYN, px0, -0.18, 0, 0, 0, 0, MID_TITANIUM);
    P(chamferBox(0.026, 0.14, halfW * 2 + 0.008, 0.004), COL.tAltyn, 0, MAT_ALTYN, px0, 0.47, 0, 0, 0, 0, MID_TITANIUM);
    // Top & bottom welded flange lips on center panel
    P(chamferBox(0.046, 0.018, halfW * 2 + 0.012, 0.003), COL.gunDark, 0, MAT_STEEL, px0 - 0.011, 0.538, 0, 0, 0, 0, MID_STEEL);
    P(chamferBox(0.046, 0.018, halfW * 2 + 0.012, 0.003), COL.gunDark, 0, MAT_STEEL, px0 - 0.011, -0.518, 0, 0, 0, 0, MID_STEEL);
    for (const sz of [-1, 1]) {
      P(chamferBox(0.026, 0.24, cheekW, 0.004), COL.tAltyn, 0, MAT_ALTYN, px0, 0.28, sz * (vpHalfW + cheekW * 0.5 - 0.001), 0, 0, 0, MID_TITANIUM);
      // Angled welded steel wings (+/-32 deg swept aft)
      P(chamferBox(0.024, 1.06, wingLen, 0.004), COL.tAltyn, 0, MAT_ALTYN, wingCx, 0.01, sz * wingCz, 0, -sz * wingAng, 0, MID_TITANIUM);
      // Mitered corner weld-seam channel + 5 subtle stitch beads
      P(chamferBox(0.036, 1.06, 0.036, 0.005), 0x322d2a, 0, MAT_ALTYN, px0 + 0.001, 0.01, sz * halfW, 0, -sz * (wingAng * 0.5), 0, MID_TITANIUM);
      for (const wy of [-0.42, -0.21, 0.0, 0.21, 0.42]) {
        P(chamferBox(0.040, 0.032, 0.016, 0.004), COL.steel, 0, MAT_STEEL, px0 + 0.003, wy, sz * halfW, 0, -sz * (wingAng * 0.5), 0, MID_STEEL);
      }
      // Outer folded return flange lip
      const ox = px0 - wingLen * Math.sin(wingAng);
      const oz = halfW + wingLen * Math.cos(wingAng);
      P(chamferBox(0.044, 1.06, 0.018, 0.003), COL.gunDark, 0, MAT_STEEL, ox, 0.01, sz * oz, 0, -sz * wingAng, 0, MID_STEEL);
      // Flush wing gusset straps
      for (const wy of [-0.26, 0.18]) {
        P(chamferBox(0.010, 0.036, wingLen * 0.92, 0.002), COL.steel, 0, MAT_STEEL, wingCx + 0.013 * Math.cos(wingAng), wy, sz * (wingCz + 0.013 * Math.sin(wingAng)), 0, -sz * wingAng, 0, MID_STEEL);
      }
      // Angle-iron vertical viewport rail
      P(chamferBox(0.038, 0.270, 0.022, 0.003), COL.gunDark, 0, MAT_GUN, px0 + 0.007, 0.28, sz * (vpHalfW + 0.002), 0, 0, 0, MID_GUNMETAL);
      // Twin welded rebar vertical bars inside slit
      P(new THREE.CylinderGeometry(0.0085, 0.0085, 0.256, 8), 0x5c534c, 0, MAT_ALTYN, px0 + 0.015, 0.28, sz * 0.088, 0, 0, 0, MID_STEEL);
    }
    // Angle-iron top/bottom viewport rails + 8 seated hex rivets
    for (const wy of [0.156, 0.404]) {
      P(chamferBox(0.038, 0.022, 0.486, 0.003), COL.gunDark, 0, MAT_GUN, px0 + 0.007, wy, 0, 0, 0, 0, MID_GUNMETAL);
      for (const bz of [-0.18, -0.06, 0.06, 0.18]) {
        P(new THREE.CylinderGeometry(0.0085, 0.009, 0.014, 6), COL.steel, 0, MAT_STEEL, px0 + 0.027, wy, bz, 0, 0, Math.PI / 2, MID_STEEL);
      }
    }
    // Horizontal cross-tie rebar welded across twin vertical bars
    P(new THREE.CylinderGeometry(0.007, 0.007, 0.464, 6), 0x4c4540, 0, MAT_ALTYN, px0 + 0.021, 0.28, 0, Math.PI / 2, 0, 0, MID_STEEL);
    // Slim flush front gusset straps + seated rivets
    for (const wy of [-0.40, -0.14]) {
      P(chamferBox(0.010, 0.036, halfW * 1.95, 0.002), COL.steel, 0, MAT_STEEL, px0 + 0.015, wy, 0, 0, 0, 0, MID_STEEL);
      for (const bz of [-0.21, -0.07, 0.07, 0.21]) {
        P(new THREE.CylinderGeometry(0.0085, 0.009, 0.014, 6), COL.brightSteel, 0, MAT_STEEL, px0 + 0.022, wy, bz, 0, 0, Math.PI / 2, MID_STEEL);
      }
    }
    // Tight C-clamped flank flashlight (soft warm lens glow 0.18)
    P(chamferBox(0.022, 0.042, 0.042, 0.004), COL.steel, 0, MAT_STEEL, 0.604, 0.112, 0.216, 0, 0, 0, MID_STEEL);
    P(new THREE.CylinderGeometry(0.015, 0.015, 0.082, 10), COL.gunDark, 0, MAT_GUN, 0.620, 0.112, 0.216, 0, 0, -Math.PI / 2, MID_GUNMETAL);
    P(new THREE.CylinderGeometry(0.011, 0.011, 0.008, 10), 0xd8c8a8, 0.18, MAT_OPTIC, 0.660, 0.112, 0.216, 0, 0, -Math.PI / 2, MID_OPTIC);
    // Subtle weathered crimson stencil slash + secondary dash on upper brow
    P(chamferBox(0.004, 0.044, 0.34, 0.001), 0x7b2029, 0, MAT_FATIGUE, px0 + 0.014, 0.472, -0.06, 0, 0, 0, MID_CANVAS);
    P(chamferBox(0.004, 0.044, 0.048, 0.001), 0x7b2029, 0, MAT_FATIGUE, px0 + 0.014, 0.472, 0.145, 0, 0, 0, MID_CANVAS);
    // Rear steel weldment mounting plate tying handle & forearm cradle to center panel
    P(chamferBox(0.010, 0.36, 0.22, 0.002), COL.gunDark, 0, MAT_STEEL, 0.568, -0.06, 0, 0, 0, 0, MID_STEEL);
  }
  // Shared ergonomic rear padded grip handle (z in [-0.13, +0.13] matches SH_HX/SH_HY/SH_HZ!) & contoured forearm cradle
  // Brackets sized strictly behind inner face so ZERO geometry pokes through T or CT front plates!
  const brLen = isCT ? 0.104 : 0.084;
  const brCx = isCT ? 0.548 : 0.538;
  const brPadX = isCT ? 0.592 : 0.568;
  P(new THREE.CylinderGeometry(0.019, 0.019, 0.26, 12), COL.gloves, 0, MAT_RUBBER, 0.50, 0.05, 0, Math.PI / 2, 0, 0, MID_RUBBER);
  for (const sz of [-1, 1]) {
    // TorusGeometry defaults to wrapping around +Z, matching the handle axis directly (no ry turn)
    P(new THREE.TorusGeometry(0.021, 0.004, 5, 10), COL.pad, 0, MAT_RUBBER, 0.50, 0.05, sz * 0.055, 0, 0, 0, MID_RUBBER);
    P(chamferBox(brLen, 0.032, 0.030, 0.006), COL.gunDark, 0, MAT_GUN, brCx, 0.05, sz * 0.11, 0, 0, 0, MID_GUNMETAL);
    P(chamferBox(0.014, 0.054, 0.046, 0.003), COL.gunDark, 0, MAT_GUN, brPadX, 0.05, sz * 0.11, 0, 0, 0, MID_GUNMETAL);
  }
  P(chamferBox(0.050, 0.25, 0.172, 0.014), COL.pad, 0, MAT_RUBBER, isCT ? 0.570 : 0.556, -0.175, 0, 0, 0, 0, MID_RUBBER);
  for (const sz of [-1, 1]) {
    P(chamferBox(0.038, 0.24, 0.036, 0.009), COL.pad, 0, MAT_RUBBER, 0.530, -0.175, sz * 0.088, 0, -sz * 0.24, 0, MID_RUBBER);
  }
  P(chamferBox(0.046, 0.030, 0.22, 0.006), COL.boots, 0, MAT_RUBBER, 0.514, -0.11, 0, 0, 0, 0.12, MID_RUBBER);
  P(chamferBox(0.046, 0.030, 0.22, 0.006), COL.boots, 0, MAT_RUBBER, 0.514, -0.24, 0, 0, 0, -0.12, MID_RUBBER);
  P(chamferBox(0.022, 0.040, 0.046, 0.004), COL.steel, 0, MAT_STEEL, 0.489, -0.175, 0, 0, 0, 0, MID_STEEL);
  return bake(L, false);
}

