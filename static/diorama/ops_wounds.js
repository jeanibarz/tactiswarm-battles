/**
 * Per-soldier wound, hole and bandage history derived from replay or live ticks.
 * Pure module: no renderer, no random calls, no wall clock.
 */
import {
  BODY_SCALE,
  B_PELVIS, B_CHEST, B_HEAD,
  B_THIGH_L, B_SHIN_L, B_FOOT_L,
  B_THIGH_R, B_SHIN_R, B_FOOT_R,
  B_UARM_L, B_FARM_L, B_UARM_R, B_FARM_R,
  N_BONES,
  SPINE, SHOULDER_Y, SHOULDER_W, NECK_Y, HIP_W, THIGH, SHIN, UARM,
  clamp, wrapPi, idHash,
} from './ops_constants.js?v=4';
import { classifyBallisticHit } from './vfx_blood_decals.js?v=7';

export const BLOOD_SLOTS = 4;
export const HOLE_SLOTS = 6;

export const BONE_REST = Object.freeze(Array.from({ length: N_BONES }, (_, b) => {
  switch (b) {
    case B_PELVIS: return Object.freeze([0, 0, 0]);
    case B_CHEST: return Object.freeze([0, SPINE, 0]);
    case B_HEAD: return Object.freeze([0, SPINE + NECK_Y, 0]);
    case B_THIGH_L: return Object.freeze([0, 0, -HIP_W]);
    case B_SHIN_L: return Object.freeze([0, -THIGH, -HIP_W]);
    case B_FOOT_L: return Object.freeze([0, -(THIGH + SHIN), -HIP_W]);
    case B_THIGH_R: return Object.freeze([0, 0, HIP_W]);
    case B_SHIN_R: return Object.freeze([0, -THIGH, HIP_W]);
    case B_FOOT_R: return Object.freeze([0, -(THIGH + SHIN), HIP_W]);
    case B_UARM_L: return Object.freeze([0, SPINE + SHOULDER_Y, -SHOULDER_W]);
    case B_FARM_L: return Object.freeze([0, SPINE + SHOULDER_Y - UARM, -SHOULDER_W]);
    case B_UARM_R: return Object.freeze([0, SPINE + SHOULDER_Y, SHOULDER_W]);
    case B_FARM_R: return Object.freeze([0, SPINE + SHOULDER_Y - UARM, SHOULDER_W]);
    default: return Object.freeze([0, 0, 0]);
  }
}));

const TICK_S = 0.05;
const HP_DROP_EPS = 0.5;
const NEAR_HIT_M2 = 0.75 * 0.75;
const FAR_HIT_M2 = 1.6 * 1.6;
const HE_RANGE_M2 = 7.0 * 7.0;
const HOLE_MIN_SEP_BU = 0.035 / BODY_SCALE;
const HOLE_MIN_SEP_BU2 = HOLE_MIN_SEP_BU * HOLE_MIN_SEP_BU;
const BLOOD_MAX_R_BU = 0.165 / BODY_SCALE;
const BLOOD_STACK_ADD_BU = 0.035 / BODY_SCALE;
const BLOOD_BUDGET_AREA_BU2 = 0.150 / (BODY_SCALE * BODY_SCALE);
const BLOOD_MIN_NEW_R_BU = 0.070 / BODY_SCALE;
const BLOOD_MIN_NEW_AREA_BU2 = Math.PI * BLOOD_MIN_NEW_R_BU * BLOOD_MIN_NEW_R_BU;
const BLOOD_BREAK_R_BU = 0.095 / BODY_SCALE;
const BLOOD_CUT1_R_BU = 0.090 / BODY_SCALE;
const BLOOD_CUT2_R_BU = 0.115 / BODY_SCALE;
const BLOOD_CUT3_R_BU = 0.145 / BODY_SCALE;
const BLOOD_HE_R_BU = 0.088 / BODY_SCALE;
const UARM_LIMIT_BU = 0.095;
const FARM_LIMIT_BU = 0.070;
const SHIN_LIMIT_BU = 0.13;
const RUN_MIN_BU = 0.100 / BODY_SCALE;
const RUN_SPAN_BU = 0.180 / BODY_SCALE;
const WRAP_HALF_W_BU = 0.045 / BODY_SCALE;
const WRAP_DUR_S = 1.2;
const WRAP_SEEP_MAX = 0.75;
const REWET_S = 0.15;
const DRY_START_S = 8.0;
const DRY_SPAN_S = 52.0;
const ARMBAND_LO = -0.165;
const ARMBAND_HI = -0.085;
const HOLSTER_LO = -0.220;
const WRAP_LEFT_THIGH_Y = -0.22;
const WRAP_RIGHT_THIGH_Y = -0.265;
const HEAL_TICKS_NEEDED = 8;
const HEAL_RATE = 0.75; // TS_HEAL_RATE per living Smoker in sim/tactiswarm_core.c
const NEW_ROUND_HP_MARGIN = 5;
const MAX_LIVE_SLOTS = 32;
const HOLE_CAP_ADD = 0.5;
const HOLE_STACK_ADD = 0.1;
const EMPTY_EVENTS = Object.freeze([]);

// Event kind tags.
const EV_HOLE = 0;
const EV_BLOOD = 1;
const EV_WRAP = 2;
const EV_DEATH = 3;

// Blood anchor category bitmask (front sleeve caps carry both limb and collar on kits without shoulder armour).
const CAT_LIMB = 1;
const CAT_COLLAR = 2;

function normXZ(x, z) {
  const l = Math.hypot(x, z) || 1;
  return [x / l, z / l];
}

function holeAnc(x, y, z, w) {
  const n = normXZ(x, z);
  return { x, y, z, w, nx: n[0], nz: n[1] };
}

function bloodAnc(bone, x, y, z, w, cat) {
  const n = normXZ(x, z);
  return { bone, x, y, z, w, cat, nx: n[0], nz: n[1] };
}

// Per-kit anchors verified against all six body meshes (incl. both Breacher backShield states) and weighted by anatomical likelihood * seen^2.
const HOLE_TABLES = [
  // T0 R0 (Red Breacher)
  [
    holeAnc(0.086, 0.294, -0.276, 0.0105),
    holeAnc(0.072, 0.341, -0.239, 0.0084),
    holeAnc(0.170, 0.113, -0.146, 0.0037),
    holeAnc(0.084, 0.300, 0.276, 0.1127),
    holeAnc(0.147, 0.250, 0.139, 0.0917),
    holeAnc(0.170, 0.114, 0.146, 0.0301),
    holeAnc(0.189, 0.056, -0.006, 0.0141),
    holeAnc(-0.080, 0.294, -0.293, 0.0188),
    holeAnc(-0.073, 0.341, -0.253, 0.0179),
    holeAnc(-0.014, 0.295, -0.317, 0.0149),
    holeAnc(0.002, 0.295, 0.317, 0.0786),
    holeAnc(-0.075, 0.342, 0.249, 0.0923),
    holeAnc(-0.086, 0.296, 0.288, 0.0923),
    holeAnc(-0.144, 0.295, 0.010, 0.0384),
  ],
  // T0 R1 (Red Smoker)
  [
    holeAnc(0.184, 0.158, -0.026, 0.0043),
    holeAnc(0.151, 0.115, -0.127, 0.0035),
    holeAnc(0.161, 0.061, -0.075, 0.0023),
    holeAnc(0.174, 0.136, 0.085, 0.0088),
    holeAnc(0.058, 0.096, 0.207, 0.0063),
    holeAnc(0.155, 0.065, 0.089, 0.0023),
    holeAnc(0.169, 0.061, -0.005, 0.0020),
    holeAnc(-0.192, 0.051, -0.166, 0.0235),
    holeAnc(-0.046, 0.296, -0.152, 0.0120),
    holeAnc(-0.048, 0.154, -0.172, 0.0078),
    holeAnc(-0.187, 0.052, 0.168, 0.1045),
    holeAnc(-0.060, 0.294, 0.168, 0.0607),
    holeAnc(-0.052, 0.121, 0.163, 0.0386),
    holeAnc(-0.297, 0.120, 0.003, 0.0576),
    holeAnc(-0.275, 0.202, -0.024, 0.0544),
    holeAnc(-0.294, 0.126, -0.054, 0.0499),
    holeAnc(-0.274, 0.202, 0.048, 0.0544),
  ],
  // T0 R2 (Red Scout)
  [
    holeAnc(0.049, 0.339, -0.140, 0.0251),
    holeAnc(0.184, 0.158, -0.025, 0.0074),
    holeAnc(0.116, 0.196, -0.115, 0.0062),
    holeAnc(0.094, 0.186, 0.143, 0.0178),
    holeAnc(0.165, 0.203, 0.049, 0.0103),
    holeAnc(0.053, 0.098, 0.199, 0.0050),
    holeAnc(-0.072, 0.338, -0.126, 0.0477),
    holeAnc(-0.052, 0.068, -0.183, 0.0384),
    holeAnc(-0.068, 0.234, -0.180, 0.0327),
    holeAnc(-0.067, 0.204, 0.185, 0.0413),
    holeAnc(-0.060, 0.086, 0.151, 0.0301),
    holeAnc(-0.269, 0.145, -0.068, 0.0695),
    holeAnc(-0.263, 0.087, -0.067, 0.0695),
    holeAnc(-0.232, 0.295, -0.056, 0.0619),
    holeAnc(-0.232, 0.295, 0.048, 0.0656),
    holeAnc(-0.260, 0.159, 0.083, 0.0656),
    holeAnc(-0.263, 0.102, 0.067, 0.0656),
  ],
  // T1 R0 (Blue Breacher)
  [
    holeAnc(0.086, 0.294, -0.276, 0.0447),
    holeAnc(0.072, 0.341, -0.239, 0.0367),
    holeAnc(0.140, 0.294, -0.036, 0.0234),
    holeAnc(0.069, 0.338, 0.249, 0.0353),
    holeAnc(0.077, 0.275, 0.284, 0.0198),
    holeAnc(0.147, 0.250, 0.139, 0.0177),
    holeAnc(0.191, 0.059, 0.003, 0.0064),
    holeAnc(-0.073, 0.341, -0.253, 0.0517),
    holeAnc(-0.080, 0.294, -0.293, 0.0517),
    holeAnc(-0.014, 0.295, -0.317, 0.0405),
    holeAnc(-0.075, 0.342, 0.249, 0.0411),
    holeAnc(-0.086, 0.296, 0.288, 0.0411),
    holeAnc(0.002, 0.295, 0.317, 0.0287),
    holeAnc(-0.067, 0.070, -0.220, 0.0358),
    holeAnc(-0.141, 0.295, 0.026, 0.0294),
  ],
  // T1 R1 (Blue Smoker)
  [
    holeAnc(0.061, 0.065, -0.208, 0.0266),
    holeAnc(0.138, 0.294, -0.059, 0.0206),
    holeAnc(0.175, 0.057, -0.116, 0.0059),
    holeAnc(0.058, 0.111, 0.217, 0.0035),
    holeAnc(0.191, 0.059, 0.003, 0.0039),
    holeAnc(-0.216, 0.051, -0.166, 0.0506),
    holeAnc(-0.065, 0.071, -0.206, 0.0409),
    holeAnc(-0.097, 0.293, -0.128, 0.0398),
    holeAnc(-0.211, 0.052, 0.168, 0.0586),
    holeAnc(-0.041, 0.340, 0.113, 0.0455),
    holeAnc(-0.056, 0.211, 0.178, 0.0311),
    holeAnc(-0.319, 0.112, 0.010, 0.0965),
    holeAnc(-0.318, 0.126, -0.054, 0.0929),
    holeAnc(-0.074, 0.338, 0.005, 0.0656),
  ],
  // T1 R2 (Blue Scout)
  [
    holeAnc(0.049, 0.339, -0.140, 0.0365),
    holeAnc(0.099, 0.345, -0.038, 0.0307),
    holeAnc(0.060, 0.065, -0.198, 0.0266),
    holeAnc(0.084, 0.293, 0.161, 0.0136),
    holeAnc(0.104, 0.338, 0.043, 0.0120),
    holeAnc(0.057, 0.112, 0.207, 0.0056),
    holeAnc(0.141, 0.294, -0.031, 0.0214),
    holeAnc(-0.072, 0.338, -0.126, 0.0682),
    holeAnc(-0.057, 0.065, -0.199, 0.0493),
    holeAnc(-0.080, 0.302, 0.175, 0.0553),
    holeAnc(-0.067, 0.204, 0.185, 0.0311),
    holeAnc(0.015, 0.119, 0.217, 0.0128),
    holeAnc(-0.254, 0.161, -0.064, 0.1023),
    holeAnc(-0.263, 0.087, -0.067, 0.1023),
    holeAnc(-0.099, 0.338, -0.093, 0.0718),
    holeAnc(-0.259, 0.159, 0.064, 0.0983),
    holeAnc(-0.263, 0.102, 0.067, 0.0983),
    holeAnc(-0.232, 0.295, 0.048, 0.0864),
  ],
];

// Avoids armbands (uarm y -0.165..-0.085), right holster, inner limb sides, patches and head.
const BLOOD_TABLES = [
  // T0 R0 (Red Breacher)
  [
    bloodAnc(B_CHEST, 0.156, 0.251, -0.120, 0.0064, CAT_COLLAR),
    bloodAnc(B_CHEST, 0.096, 0.329, -0.215, 0.0056, CAT_COLLAR),
    bloodAnc(B_CHEST, 0.002, 0.278, 0.320, 0.0615, CAT_COLLAR),
    bloodAnc(B_CHEST, 0.068, 0.294, 0.293, 0.0595, CAT_COLLAR),
    bloodAnc(B_CHEST, -0.103, 0.327, -0.237, 0.0113, CAT_COLLAR),
    bloodAnc(B_CHEST, -0.012, 0.328, -0.295, 0.0089, CAT_COLLAR),
    bloodAnc(B_CHEST, -0.010, 0.338, 0.283, 0.0461, CAT_COLLAR),
    bloodAnc(B_UARM_L, 0.094, 0.030, -0.026, 0.0465, CAT_LIMB),
    bloodAnc(B_UARM_L, 0.066, 0.025, -0.073, 0.0423, CAT_LIMB),
    bloodAnc(B_UARM_L, -0.014, 0.025, -0.096, 0.0128, CAT_LIMB),
    bloodAnc(B_UARM_L, 0.063, -0.232, 0.003, 0.0199, CAT_LIMB),
    bloodAnc(B_UARM_L, 0.003, -0.240, -0.059, 0.0058, CAT_LIMB),
    bloodAnc(B_UARM_R, 0.056, -0.001, 0.089, 0.1268, CAT_LIMB),
    bloodAnc(B_UARM_R, 0.087, 0.025, 0.048, 0.0923, CAT_LIMB),
    bloodAnc(B_UARM_R, 0.014, 0.025, 0.096, 0.1314, CAT_LIMB),
    bloodAnc(B_UARM_R, -0.041, -0.004, 0.097, 0.1134, CAT_LIMB),
    bloodAnc(B_UARM_R, 0.025, -0.232, 0.054, 0.0634, CAT_LIMB),
    bloodAnc(B_UARM_R, -0.021, -0.257, 0.054, 0.0706, CAT_LIMB),
    bloodAnc(B_FARM_L, 0.051, -0.082, -0.022, 0.0072, CAT_LIMB),
    bloodAnc(B_FARM_L, -0.053, -0.114, 0.006, 0.0022, CAT_LIMB),
    bloodAnc(B_FARM_R, 0.054, -0.093, -0.003, 0.0245, CAT_LIMB),
    bloodAnc(B_FARM_R, 0.060, -0.037, -0.003, 0.0184, CAT_LIMB),
    bloodAnc(B_THIGH_L, 0.092, -0.296, -0.007, 0.0298, CAT_LIMB),
    bloodAnc(B_THIGH_L, 0.098, -0.206, 0.004, 0.0242, CAT_LIMB),
    bloodAnc(B_THIGH_L, 0.079, -0.161, -0.082, 0.0170, CAT_LIMB),
    bloodAnc(B_THIGH_L, 0.032, -0.095, -0.101, 0.0093, CAT_LIMB),
    bloodAnc(B_THIGH_L, -0.039, -0.281, -0.094, 0.0045, CAT_LIMB),
    bloodAnc(B_THIGH_L, -0.089, -0.287, -0.004, 0.0026, CAT_LIMB),
    bloodAnc(B_THIGH_R, 0.078, -0.225, 0.079, 0.0579, CAT_LIMB),
    bloodAnc(B_THIGH_R, 0.092, -0.331, -0.007, 0.0360, CAT_LIMB),
    bloodAnc(B_THIGH_R, 0.025, -0.289, 0.100, 0.0676, CAT_LIMB),
    bloodAnc(B_THIGH_R, -0.044, -0.309, 0.089, 0.0300, CAT_LIMB),
    bloodAnc(B_THIGH_R, -0.070, -0.225, 0.086, 0.0232, CAT_LIMB),
    bloodAnc(B_SHIN_L, -0.034, -0.197, -0.069, 0.0094, CAT_LIMB),
    bloodAnc(B_SHIN_L, -0.037, -0.267, -0.070, 0.0094, CAT_LIMB),
    bloodAnc(B_SHIN_L, -0.074, -0.294, -0.003, 0.0125, CAT_LIMB),
    bloodAnc(B_SHIN_L, 0.023, -0.285, -0.073, 0.0078, CAT_LIMB),
    bloodAnc(B_SHIN_R, -0.038, -0.197, 0.071, 0.0360, CAT_LIMB),
    bloodAnc(B_SHIN_R, -0.032, -0.294, 0.069, 0.0328, CAT_LIMB),
    bloodAnc(B_SHIN_R, -0.076, -0.297, 0.003, 0.0306, CAT_LIMB),
    bloodAnc(B_SHIN_R, 0.035, -0.285, 0.067, 0.0212, CAT_LIMB),
    bloodAnc(B_PELVIS, -0.093, 0.018, -0.203, 0.0023, 0),
  ],
  // T0 R1 (Red Smoker)
  [
    bloodAnc(B_CHEST, 0.033, 0.325, 0.156, 0.0522, CAT_COLLAR),
    bloodAnc(B_CHEST, 0.071, 0.280, 0.167, 0.0043, CAT_COLLAR),
    bloodAnc(B_CHEST, -0.070, 0.338, -0.042, 0.0101, CAT_COLLAR),
    bloodAnc(B_CHEST, -0.009, 0.229, -0.194, 0.0008, CAT_COLLAR),
    bloodAnc(B_CHEST, -0.025, 0.338, 0.099, 0.0461, CAT_COLLAR),
    bloodAnc(B_CHEST, -0.038, 0.318, 0.162, 0.0447, CAT_COLLAR),
    bloodAnc(B_UARM_L, 0.071, -0.022, 0.007, 0.0442, CAT_LIMB | CAT_COLLAR),
    bloodAnc(B_UARM_L, 0.065, -0.062, -0.027, 0.0361, CAT_LIMB | CAT_COLLAR),
    bloodAnc(B_UARM_L, -0.015, -0.022, -0.068, 0.0033, CAT_LIMB),
    bloodAnc(B_UARM_L, -0.072, -0.022, 0.004, 0.0078, CAT_LIMB),
    bloodAnc(B_UARM_L, 0.061, -0.223, -0.006, 0.0187, CAT_LIMB),
    bloodAnc(B_UARM_L, 0.014, -0.269, -0.054, 0.0041, CAT_LIMB),
    bloodAnc(B_UARM_L, -0.060, -0.232, 0.006, 0.0089, CAT_LIMB),
    bloodAnc(B_UARM_R, 0.036, -0.022, 0.059, 0.1087, CAT_LIMB | CAT_COLLAR),
    bloodAnc(B_UARM_R, 0.016, 0.031, 0.034, 0.1068, CAT_LIMB | CAT_COLLAR),
    bloodAnc(B_UARM_R, -0.066, -0.019, 0.028, 0.0312, CAT_LIMB),
    bloodAnc(B_UARM_R, 0.049, -0.257, 0.029, 0.0501, CAT_LIMB),
    bloodAnc(B_UARM_R, -0.021, -0.257, 0.054, 0.0490, CAT_LIMB),
    bloodAnc(B_FARM_L, -0.053, -0.114, 0.006, 0.0356, CAT_LIMB),
    bloodAnc(B_FARM_L, -0.055, -0.021, 0.012, 0.0300, CAT_LIMB),
    bloodAnc(B_FARM_R, 0.060, -0.037, -0.003, 0.0092, CAT_LIMB),
    bloodAnc(B_FARM_R, 0.054, -0.093, -0.003, 0.0092, CAT_LIMB),
    bloodAnc(B_THIGH_L, 0.092, -0.296, -0.007, 0.0363, CAT_LIMB),
    bloodAnc(B_THIGH_L, 0.079, -0.161, -0.082, 0.0235, CAT_LIMB),
    bloodAnc(B_THIGH_L, 0.032, -0.095, -0.100, 0.0192, CAT_LIMB),
    bloodAnc(B_THIGH_L, -0.028, -0.281, -0.098, 0.0123, CAT_LIMB),
    bloodAnc(B_THIGH_L, -0.131, -0.061, -0.057, 0.0047, CAT_LIMB),
    bloodAnc(B_THIGH_R, 0.078, -0.225, 0.079, 0.0735, CAT_LIMB),
    bloodAnc(B_THIGH_R, 0.104, -0.146, 0.012, 0.0420, CAT_LIMB),
    bloodAnc(B_THIGH_R, 0.041, -0.304, 0.092, 0.0832, CAT_LIMB),
    bloodAnc(B_THIGH_R, -0.044, -0.309, 0.089, 0.0431, CAT_LIMB),
    bloodAnc(B_THIGH_R, -0.070, -0.225, 0.086, 0.0329, CAT_LIMB),
    bloodAnc(B_SHIN_L, -0.037, -0.267, -0.070, 0.0189, CAT_LIMB),
    bloodAnc(B_SHIN_L, -0.034, -0.197, -0.069, 0.0151, CAT_LIMB),
    bloodAnc(B_SHIN_L, -0.077, -0.267, -0.003, 0.0172, CAT_LIMB),
    bloodAnc(B_SHIN_L, 0.027, -0.279, -0.073, 0.0078, CAT_LIMB),
    bloodAnc(B_SHIN_R, -0.038, -0.197, 0.071, 0.0453, CAT_LIMB),
    bloodAnc(B_SHIN_R, -0.032, -0.294, 0.069, 0.0445, CAT_LIMB),
    bloodAnc(B_SHIN_R, -0.076, -0.297, 0.003, 0.0319, CAT_LIMB),
    bloodAnc(B_SHIN_R, 0.037, -0.039, 0.067, 0.0304, CAT_LIMB),
    bloodAnc(B_PELVIS, -0.084, 0.018, -0.203, 0.0107, 0),
    bloodAnc(B_PELVIS, -0.095, -0.048, 0.016, 0.0036, 0),
  ],
  // T0 R2 (Red Scout)
  [
    bloodAnc(B_CHEST, 0.051, 0.333, -0.141, 0.0201, CAT_COLLAR),
    bloodAnc(B_CHEST, 0.125, 0.268, -0.031, 0.0074, CAT_COLLAR),
    bloodAnc(B_CHEST, 0.013, 0.338, 0.153, 0.0369, CAT_COLLAR),
    bloodAnc(B_CHEST, 0.072, 0.279, 0.155, 0.0154, CAT_COLLAR),
    bloodAnc(B_CHEST, -0.077, 0.347, -0.113, 0.0288, CAT_COLLAR),
    bloodAnc(B_CHEST, -0.112, 0.330, -0.039, 0.0256, CAT_COLLAR),
    bloodAnc(B_CHEST, -0.028, 0.344, 0.133, 0.0363, CAT_COLLAR),
    bloodAnc(B_CHEST, -0.091, 0.338, 0.106, 0.0312, CAT_COLLAR),
    bloodAnc(B_UARM_L, 0.044, 0.031, 0.007, 0.0619, CAT_LIMB | CAT_COLLAR),
    bloodAnc(B_UARM_L, 0.067, -0.022, 0.007, 0.0619, CAT_LIMB | CAT_COLLAR),
    bloodAnc(B_UARM_L, -0.014, -0.022, -0.064, 0.0092, CAT_LIMB),
    bloodAnc(B_UARM_L, -0.048, 0.031, 0.005, 0.0153, CAT_LIMB),
    bloodAnc(B_UARM_L, 0.058, -0.223, 0.012, 0.0310, CAT_LIMB),
    bloodAnc(B_UARM_L, 0.014, -0.269, -0.054, 0.0125, CAT_LIMB),
    bloodAnc(B_UARM_L, -0.023, -0.223, -0.051, 0.0064, CAT_LIMB),
    bloodAnc(B_UARM_R, 0.015, 0.031, 0.031, 0.0864, CAT_LIMB | CAT_COLLAR),
    bloodAnc(B_UARM_R, 0.034, -0.022, 0.056, 0.0821, CAT_LIMB | CAT_COLLAR),
    bloodAnc(B_UARM_R, -0.038, 0.031, 0.018, 0.0344, CAT_LIMB),
    bloodAnc(B_UARM_R, 0.050, -0.215, 0.028, 0.0310, CAT_LIMB),
    bloodAnc(B_UARM_R, -0.020, -0.257, 0.053, 0.0368, CAT_LIMB),
    bloodAnc(B_FARM_L, -0.055, -0.021, 0.012, 0.0232, CAT_LIMB),
    bloodAnc(B_FARM_L, -0.053, -0.114, 0.006, 0.0171, CAT_LIMB),
    bloodAnc(B_FARM_R, 0.060, -0.037, -0.003, 0.0091, CAT_LIMB),
    bloodAnc(B_FARM_R, 0.054, -0.093, -0.003, 0.0091, CAT_LIMB),
    bloodAnc(B_THIGH_L, 0.092, -0.296, -0.007, 0.0384, CAT_LIMB),
    bloodAnc(B_THIGH_L, 0.079, -0.161, -0.082, 0.0288, CAT_LIMB),
    bloodAnc(B_THIGH_L, 0.044, -0.287, -0.092, 0.0358, CAT_LIMB),
    bloodAnc(B_THIGH_L, 0.000, -0.224, -0.107, 0.0245, CAT_LIMB),
    bloodAnc(B_THIGH_L, -0.028, -0.281, -0.098, 0.0137, CAT_LIMB),
    bloodAnc(B_THIGH_L, -0.088, -0.287, 0.007, 0.0055, CAT_LIMB),
    bloodAnc(B_THIGH_R, 0.078, -0.225, 0.079, 0.0717, CAT_LIMB),
    bloodAnc(B_THIGH_R, 0.104, -0.146, 0.012, 0.0410, CAT_LIMB),
    bloodAnc(B_THIGH_R, 0.025, -0.289, 0.100, 0.0410, CAT_LIMB),
    bloodAnc(B_THIGH_R, -0.070, -0.225, 0.086, 0.0256, CAT_LIMB),
    bloodAnc(B_SHIN_L, 0.013, -0.112, -0.076, 0.0125, CAT_LIMB),
    bloodAnc(B_SHIN_L, -0.034, -0.197, -0.069, 0.0114, CAT_LIMB),
    bloodAnc(B_SHIN_L, -0.077, -0.267, -0.003, 0.0085, CAT_LIMB),
    bloodAnc(B_SHIN_L, 0.027, -0.030, -0.077, 0.0104, CAT_LIMB),
    bloodAnc(B_SHIN_R, -0.043, -0.258, 0.066, 0.0258, CAT_LIMB),
    bloodAnc(B_SHIN_R, 0.032, -0.279, 0.069, 0.0136, CAT_LIMB),
    bloodAnc(B_SHIN_R, -0.078, -0.279, 0.003, 0.0213, CAT_LIMB),
    bloodAnc(B_PELVIS, -0.075, 0.018, -0.204, 0.0148, 0),
    bloodAnc(B_PELVIS, -0.077, 0.016, 0.098, 0.0053, 0),
  ],
  // T1 R0 (Blue Breacher)
  [
    bloodAnc(B_CHEST, 0.099, 0.205, -0.147, 0.0036, CAT_COLLAR),
    bloodAnc(B_CHEST, -0.075, 0.229, -0.178, 0.0048, CAT_COLLAR),
    bloodAnc(B_CHEST, -0.080, 0.229, 0.173, 0.0048, CAT_COLLAR),
    bloodAnc(B_UARM_L, 0.060, -0.070, -0.025, 0.0330, CAT_LIMB),
    bloodAnc(B_UARM_L, -0.063, -0.062, -0.023, 0.0015, CAT_LIMB),
    bloodAnc(B_UARM_L, 0.024, -0.198, -0.059, 0.0308, CAT_LIMB),
    bloodAnc(B_UARM_L, -0.048, -0.215, -0.038, 0.0075, CAT_LIMB),
    bloodAnc(B_UARM_R, 0.065, -0.070, -0.006, 0.0089, CAT_LIMB),
    bloodAnc(B_UARM_R, -0.061, -0.070, 0.025, 0.0125, CAT_LIMB),
    bloodAnc(B_UARM_R, 0.025, -0.232, 0.054, 0.0235, CAT_LIMB),
    bloodAnc(B_UARM_R, 0.007, -0.189, 0.063, 0.0235, CAT_LIMB),
    bloodAnc(B_UARM_R, -0.060, -0.198, 0.026, 0.0300, CAT_LIMB),
    bloodAnc(B_FARM_L, 0.057, -0.042, -0.006, 0.0037, CAT_LIMB),
    bloodAnc(B_FARM_L, -0.055, -0.021, 0.012, 0.0028, CAT_LIMB),
    bloodAnc(B_FARM_R, 0.054, -0.093, -0.003, 0.0065, CAT_LIMB),
    bloodAnc(B_FARM_R, 0.060, -0.037, -0.003, 0.0042, CAT_LIMB),
    bloodAnc(B_THIGH_L, 0.092, -0.296, -0.007, 0.0319, CAT_LIMB),
    bloodAnc(B_THIGH_L, 0.079, -0.161, -0.082, 0.0309, CAT_LIMB),
    bloodAnc(B_THIGH_L, 0.044, -0.287, -0.092, 0.0353, CAT_LIMB),
    bloodAnc(B_THIGH_L, 0.000, -0.224, -0.107, 0.0319, CAT_LIMB),
    bloodAnc(B_THIGH_L, -0.028, -0.281, -0.098, 0.0199, CAT_LIMB),
    bloodAnc(B_THIGH_L, -0.088, -0.287, 0.007, 0.0032, CAT_LIMB),
    bloodAnc(B_THIGH_R, 0.092, -0.331, -0.007, 0.0248, CAT_LIMB),
    bloodAnc(B_THIGH_R, 0.078, -0.225, 0.079, 0.0195, CAT_LIMB),
    bloodAnc(B_THIGH_R, 0.041, -0.304, 0.092, 0.0212, CAT_LIMB),
    bloodAnc(B_THIGH_R, -0.044, -0.309, 0.089, 0.0108, CAT_LIMB),
    bloodAnc(B_THIGH_R, -0.070, -0.225, 0.086, 0.0088, CAT_LIMB),
    bloodAnc(B_SHIN_L, -0.037, -0.267, -0.070, 0.0209, CAT_LIMB),
    bloodAnc(B_SHIN_L, -0.034, -0.197, -0.069, 0.0184, CAT_LIMB),
    bloodAnc(B_SHIN_L, 0.027, -0.279, -0.073, 0.0154, CAT_LIMB),
    bloodAnc(B_SHIN_R, -0.038, -0.197, 0.071, 0.0177, CAT_LIMB),
    bloodAnc(B_SHIN_R, -0.032, -0.294, 0.069, 0.0166, CAT_LIMB),
    bloodAnc(B_SHIN_R, -0.076, -0.297, 0.003, 0.0271, CAT_LIMB),
    bloodAnc(B_SHIN_R, 0.032, -0.279, 0.069, 0.0108, CAT_LIMB),
  ],
  // T1 R1 (Blue Smoker)
  [
    bloodAnc(B_CHEST, 0.062, 0.283, 0.145, 0.0034, CAT_COLLAR),
    bloodAnc(B_CHEST, 0.075, 0.229, 0.164, 0.0016, CAT_COLLAR),
    bloodAnc(B_CHEST, -0.041, 0.326, -0.098, 0.0241, CAT_COLLAR),
    bloodAnc(B_CHEST, -0.064, 0.283, -0.152, 0.0183, CAT_COLLAR),
    bloodAnc(B_CHEST, -0.059, 0.365, 0.012, 0.0288, CAT_COLLAR),
    bloodAnc(B_CHEST, -0.072, 0.229, 0.166, 0.0171, CAT_COLLAR),
    bloodAnc(B_UARM_L, 0.065, -0.062, -0.027, 0.0482, CAT_LIMB | CAT_COLLAR),
    bloodAnc(B_UARM_L, 0.036, 0.031, -0.020, 0.0431, CAT_LIMB | CAT_COLLAR),
    bloodAnc(B_UARM_L, -0.015, -0.022, -0.068, 0.0149, CAT_LIMB),
    bloodAnc(B_UARM_L, 0.055, -0.215, -0.024, 0.0216, CAT_LIMB),
    bloodAnc(B_UARM_L, 0.022, -0.198, -0.055, 0.0106, CAT_LIMB),
    bloodAnc(B_UARM_L, -0.046, -0.215, -0.036, 0.0093, CAT_LIMB),
    bloodAnc(B_UARM_R, 0.036, -0.022, 0.059, 0.0827, CAT_LIMB | CAT_COLLAR),
    bloodAnc(B_UARM_R, 0.016, 0.031, 0.034, 0.0687, CAT_LIMB | CAT_COLLAR),
    bloodAnc(B_UARM_R, -0.065, -0.070, 0.027, 0.0277, CAT_LIMB),
    bloodAnc(B_UARM_R, 0.007, -0.189, 0.059, 0.0286, CAT_LIMB),
    bloodAnc(B_UARM_R, -0.056, -0.198, 0.024, 0.0199, CAT_LIMB),
    bloodAnc(B_FARM_L, -0.055, -0.021, 0.012, 0.0260, CAT_LIMB),
    bloodAnc(B_FARM_R, 0.060, -0.037, -0.003, 0.0076, CAT_LIMB),
    bloodAnc(B_FARM_R, 0.054, -0.093, -0.003, 0.0076, CAT_LIMB),
    bloodAnc(B_THIGH_L, 0.079, -0.161, -0.082, 0.0461, CAT_LIMB),
    bloodAnc(B_THIGH_L, 0.092, -0.296, -0.007, 0.0361, CAT_LIMB),
    bloodAnc(B_THIGH_L, 0.044, -0.287, -0.092, 0.0539, CAT_LIMB),
    bloodAnc(B_THIGH_L, 0.031, -0.116, -0.083, 0.0399, CAT_LIMB),
    bloodAnc(B_THIGH_L, -0.028, -0.281, -0.098, 0.0234, CAT_LIMB),
    bloodAnc(B_THIGH_L, -0.105, -0.116, -0.026, 0.0034, CAT_LIMB),
    bloodAnc(B_THIGH_R, 0.078, -0.225, 0.079, 0.0298, CAT_LIMB),
    bloodAnc(B_THIGH_R, 0.094, -0.278, -0.007, 0.0265, CAT_LIMB),
    bloodAnc(B_THIGH_R, 0.041, -0.304, 0.092, 0.0324, CAT_LIMB),
    bloodAnc(B_THIGH_R, -0.044, -0.309, 0.089, 0.0187, CAT_LIMB),
    bloodAnc(B_THIGH_R, -0.070, -0.225, 0.086, 0.0151, CAT_LIMB),
    bloodAnc(B_SHIN_L, -0.024, -0.197, -0.074, 0.0238, CAT_LIMB),
    bloodAnc(B_SHIN_L, -0.037, -0.267, -0.070, 0.0238, CAT_LIMB),
    bloodAnc(B_SHIN_L, 0.023, -0.285, -0.073, 0.0238, CAT_LIMB),
    bloodAnc(B_SHIN_R, -0.043, -0.258, 0.066, 0.0280, CAT_LIMB),
    bloodAnc(B_SHIN_R, -0.029, -0.115, 0.072, 0.0238, CAT_LIMB),
    bloodAnc(B_SHIN_R, -0.078, -0.279, 0.003, 0.0305, CAT_LIMB),
    bloodAnc(B_SHIN_R, 0.035, -0.285, 0.067, 0.0147, CAT_LIMB),
    bloodAnc(B_PELVIS, -0.074, -0.070, -0.016, 0.0029, 0),
  ],
  // T1 R2 (Blue Scout)
  [
    bloodAnc(B_CHEST, 0.020, 0.346, -0.139, 0.0324, CAT_COLLAR),
    bloodAnc(B_CHEST, 0.069, 0.278, -0.163, 0.0010, CAT_COLLAR),
    bloodAnc(B_CHEST, 0.013, 0.338, 0.153, 0.0310, CAT_COLLAR),
    bloodAnc(B_CHEST, 0.104, 0.351, 0.038, 0.0073, CAT_COLLAR),
    bloodAnc(B_CHEST, -0.072, 0.338, -0.126, 0.0337, CAT_COLLAR),
    bloodAnc(B_CHEST, -0.076, 0.275, -0.167, 0.0324, CAT_COLLAR),
    bloodAnc(B_CHEST, -0.094, 0.276, 0.148, 0.0232, CAT_COLLAR),
    bloodAnc(B_UARM_L, 0.058, -0.022, -0.032, 0.0583, CAT_LIMB | CAT_COLLAR),
    bloodAnc(B_UARM_L, 0.034, 0.031, -0.018, 0.0553, CAT_LIMB | CAT_COLLAR),
    bloodAnc(B_UARM_L, -0.014, -0.022, -0.064, 0.0188, CAT_LIMB),
    bloodAnc(B_UARM_L, 0.054, -0.215, -0.023, 0.0292, CAT_LIMB),
    bloodAnc(B_UARM_L, 0.021, -0.198, -0.052, 0.0205, CAT_LIMB),
    bloodAnc(B_UARM_L, -0.023, -0.215, -0.051, 0.0167, CAT_LIMB),
    bloodAnc(B_UARM_R, 0.034, -0.022, 0.056, 0.0465, CAT_LIMB | CAT_COLLAR),
    bloodAnc(B_UARM_R, 0.015, 0.031, 0.031, 0.0438, CAT_LIMB | CAT_COLLAR),
    bloodAnc(B_UARM_R, -0.062, -0.019, 0.026, 0.0259, CAT_LIMB),
    bloodAnc(B_UARM_R, -0.020, -0.215, 0.052, 0.0192, CAT_LIMB),
    bloodAnc(B_FARM_L, -0.055, -0.021, 0.012, 0.0288, CAT_LIMB),
    bloodAnc(B_FARM_R, 0.060, -0.037, -0.003, 0.0069, CAT_LIMB),
    bloodAnc(B_FARM_R, 0.054, -0.093, -0.003, 0.0069, CAT_LIMB),
    bloodAnc(B_THIGH_L, 0.079, -0.161, -0.082, 0.0620, CAT_LIMB),
    bloodAnc(B_THIGH_L, 0.092, -0.296, -0.007, 0.0348, CAT_LIMB),
    bloodAnc(B_THIGH_L, 0.054, -0.205, -0.092, 0.0676, CAT_LIMB),
    bloodAnc(B_THIGH_L, 0.000, -0.224, -0.107, 0.0620, CAT_LIMB),
    bloodAnc(B_THIGH_L, -0.028, -0.281, -0.098, 0.0292, CAT_LIMB),
    bloodAnc(B_THIGH_L, -0.096, -0.233, 0.008, 0.0086, CAT_LIMB),
    bloodAnc(B_THIGH_R, 0.092, -0.331, -0.007, 0.0564, CAT_LIMB),
    bloodAnc(B_THIGH_R, 0.078, -0.225, 0.079, 0.0511, CAT_LIMB),
    bloodAnc(B_THIGH_R, 0.025, -0.289, 0.100, 0.0415, CAT_LIMB),
    bloodAnc(B_THIGH_R, -0.044, -0.309, 0.089, 0.0192, CAT_LIMB),
    bloodAnc(B_THIGH_R, -0.070, -0.225, 0.086, 0.0062, CAT_LIMB),
    bloodAnc(B_SHIN_L, 0.013, -0.112, -0.076, 0.0284, CAT_LIMB),
    bloodAnc(B_SHIN_L, -0.024, -0.197, -0.074, 0.0284, CAT_LIMB),
    bloodAnc(B_SHIN_L, -0.056, -0.294, -0.047, 0.0270, CAT_LIMB),
    bloodAnc(B_SHIN_L, 0.027, -0.279, -0.073, 0.0284, CAT_LIMB),
    bloodAnc(B_SHIN_R, -0.025, -0.248, 0.076, 0.0314, CAT_LIMB),
    bloodAnc(B_SHIN_R, 0.018, -0.039, 0.075, 0.0243, CAT_LIMB),
    bloodAnc(B_SHIN_R, -0.076, -0.297, 0.003, 0.0299, CAT_LIMB),
    bloodAnc(B_SHIN_R, 0.030, -0.197, 0.068, 0.0218, CAT_LIMB),
    bloodAnc(B_PELVIS, -0.074, -0.070, -0.016, 0.0035, 0),
    bloodAnc(B_PELVIS, -0.077, 0.016, 0.098, 0.0086, 0),
  ],
];
const BLOOD_COLLAR_TABLES = BLOOD_TABLES.map((t) => t.filter((a) => (a.cat & CAT_COLLAR) !== 0));
const BLOOD_LIMB_TABLES = BLOOD_TABLES.map((t) => t.filter((a) => (a.cat & CAT_LIMB) !== 0));
const BLOOD_LARGE_TABLES = BLOOD_TABLES.map((t) => t.filter((a) => (
  a.bone === B_THIGH_L || a.bone === B_THIGH_R || a.bone === B_PELVIS
  || (a.bone === B_CHEST && (Math.abs(a.nz) >= 0.45 || a.nx <= -0.5))
)));

function limitBloodRadius(bone, r0) {
  const r = Math.max(0, r0);
  let lim = 0;
  if (bone === B_UARM_L || bone === B_UARM_R) lim = UARM_LIMIT_BU;
  else if (bone === B_FARM_L || bone === B_FARM_R) lim = FARM_LIMIT_BU;
  else if (bone === B_SHIN_L || bone === B_SHIN_R) lim = SHIN_LIMIT_BU;
  return lim > 0 ? lim * (1 - Math.exp(-r / lim)) : r;
}

function kitIdx(team, role) {
  const t = team === 1 ? 1 : 0;
  const r = role === 0 || role === 1 || role === 2 ? role : 1;
  return t * 3 + r;
}

function hash01(id, tick, idx, salt) {
  return idHash((Math.imul(id | 0, 37) + Math.imul(idx | 0, 131) + Math.imul(salt | 0, 997)) | 0, tick | 0);
}

function isArmBone(bone) {
  return bone === B_UARM_L || bone === B_FARM_L || bone === B_UARM_R || bone === B_FARM_R;
}

function isLimbBone(bone) {
  return (
    bone === B_THIGH_L || bone === B_SHIN_L ||
    bone === B_THIGH_R || bone === B_SHIN_R ||
    bone === B_UARM_L || bone === B_FARM_L ||
    bone === B_UARM_R || bone === B_FARM_R
  );
}

function legSide(bone) {
  if (bone === B_THIGH_L || bone === B_SHIN_L) return -1;
  if (bone === B_THIGH_R || bone === B_SHIN_R) return 1;
  return 0;
}

function soak01(age) {
  if (age <= 0) return 0;
  return 0.6 * (1 - Math.exp(-age / 0.6)) + 0.4 * (1 - Math.exp(-age / 9.0));
}

function run01(age) {
  if (age <= 0) return 0;
  return 1 - Math.exp(-age / 2.8);
}

function dry01(age) {
  return clamp((age - DRY_START_S) / DRY_SPAN_S, 0, 1);
}

function fin(v, fallback = 0) {
  return Number.isFinite(v) ? v : fallback;
}

const keyDiff = (a, b) => Number.isFinite(a) && Number.isFinite(b) && a !== b;

let canBlockBuf = new Uint8Array(MAX_LIVE_SLOTS);

function recordRoundKeys(store, frame) {
  const sb = frame && frame.scoreboard;
  const rn = sb && sb.round_num;
  const ms = frame && frame.map_seed;
  const mi = frame && frame.map_id;
  if (Number.isFinite(rn)) store.roundNum = rn;
  if (Number.isFinite(ms)) store.mapSeed = ms;
  if (Number.isFinite(mi)) store.mapId = mi;
}

function roundKeysDiffer(store, frame) {
  const sb = frame && frame.scoreboard;
  return keyDiff(store.roundNum, sb && sb.round_num)
    || keyDiff(store.mapSeed, frame && frame.map_seed)
    || keyDiff(store.mapId, frame && frame.map_id);
}

export function makeWoundMarks() {
  return {
    nBlood: 0,
    nHole: 0,
    limpSide: 0,
    blood: new Float32Array(BLOOD_SLOTS * 4),
    bloodB: new Float32Array(BLOOD_SLOTS * 4),
    hole: new Float32Array(HOLE_SLOTS * 4),
    holeB: new Float32Array(HOLE_SLOTS * 4),
    wrap: new Float32Array([-1, 0, 0, 0]),
    wrapB: new Float32Array(4),
  };
}

function resetMarks(out) {
  out.nBlood = 0;
  out.nHole = 0;
  out.limpSide = 0;
  out.blood.fill(0);
  out.bloodB.fill(0);
  out.hole.fill(0);
  out.holeB.fill(0);
  out.wrap[0] = -1;
  out.wrap[1] = 0;
  out.wrap[2] = 0;
  out.wrap[3] = 0;
  out.wrapB.fill(0);
}

function pickWeighted(anchors, fx, fz, id, tick, idx, salt, excludeFn, allowBack = true) {
  let sum = 0;
  let count = 0;
  let bestAlt = null;
  let bestAltDot = -2;
  for (let i = 0; i < anchors.length; i++) {
    const a = anchors[i];
    if (excludeFn && excludeFn(a)) continue;
    const dot = -(a.nx * fx + a.nz * fz);
    if (dot > bestAltDot) {
      bestAltDot = dot;
      bestAlt = a;
    }
    if (dot > -0.2) {
      sum += a.w * (0.25 + (dot > 0 ? dot : 0));
      count++;
    }
  }
  if (count === 0) return allowBack ? bestAlt : null;
  const pick = hash01(id, tick, idx, salt) * sum;
  let acc = 0;
  let last = null;
  for (let i = 0; i < anchors.length; i++) {
    const a = anchors[i];
    if (excludeFn && excludeFn(a)) continue;
    const dot = -(a.nx * fx + a.nz * fz);
    if (dot <= -0.2) continue;
    acc += a.w * (0.25 + (dot > 0 ? dot : 0));
    last = a;
    if (pick <= acc) return a;
  }
  return last || bestAlt;
}

function jitterOnSurface(a, id, tick, idx, salt, amp) {
  const u = (hash01(id, tick, idx, salt) - 0.5) * 2 * amp;
  const v = (hash01(id, tick, idx, salt + 1) - 0.5) * 2 * amp;
  return [a.x - a.nz * u, a.y + v, a.z + a.nx * u];
}

function pushEvent(map, id, ev) {
  let list = map.get(id);
  if (!list) {
    list = [];
    map.set(id, list);
  }
  list.push(ev);
}

function cloneBaseline(ag, hp, maxHp) {
  return {
    x: fin(ag.x),
    y: fin(ag.y),
    aim: fin(ag.aim),
    hp,
    max_hp: maxHp,
    armor: fin(ag.armor),
    team: ag.team === 1 ? 1 : 0,
    role: ag.role === 0 || ag.role === 1 || ag.role === 2 ? ag.role : 1,
    alive: Boolean(ag.alive) && !ag.downed,
  };
}

// Attribute a bullet to the nearest blocker (alive now or last tick) other than tr.owner, regardless of team (covers friendly fire).
function matchBullets(ag, myId, agents, nAgents, canBlock, tracers, maxD2) {
  const ax = fin(ag.x);
  const ay = fin(ag.y);
  const out = [];
  for (let i = 0; i < tracers.length; i++) {
    const tr = tracers[i];
    if (!tr || !Number.isFinite(tr.x1) || !Number.isFinite(tr.y1)) continue;
    const hk = tr.hit_kind | 0;
    if (hk !== 3 && hk !== 4 && hk !== 6 && hk !== 7 && hk !== 9 && hk !== 10) continue;
    const owner = tr.owner;
    const hasOwner = Number.isFinite(owner) && owner >= 0;
    if (hasOwner && owner === myId) continue;
    const d2 = (tr.x1 - ax) * (tr.x1 - ax) + (tr.y1 - ay) * (tr.y1 - ay);
    if (d2 > maxD2) continue;
    let blocked = false;
    for (let j = 0; j < nAgents; j++) {
      const o = agents[j];
      if (!o || o === ag || !canBlock[j]) continue;
      if (hasOwner && (o.id ?? j) === owner) continue;
      const od2 = (tr.x1 - fin(o.x)) * (tr.x1 - fin(o.x)) + (tr.y1 - fin(o.y)) * (tr.y1 - fin(o.y));
      if (od2 < d2) {
        blocked = true;
        break;
      }
    }
    if (!blocked) out.push({ tr, d2 });
  }
  return out;
}

function bulletFlight(tr, aim) {
  const dx = fin(tr.x1) - fin(tr.x0);
  const dy = fin(tr.y1) - fin(tr.y0);
  if (dx * dx + dy * dy < 1e-8) return [-1, 0];
  const rel = wrapPi(Math.atan2(dy, dx) - aim);
  return [Math.cos(rel), Math.sin(rel)];
}

function limbArea(bone) {
  if (bone === B_UARM_L || bone === B_FARM_L) return 0;
  if (bone === B_UARM_R || bone === B_FARM_R) return 1;
  if (bone === B_THIGH_L || bone === B_SHIN_L) return 2;
  if (bone === B_THIGH_R || bone === B_SHIN_R) return 3;
  if (bone === B_CHEST) return 4;
  if (bone === B_PELVIS) return 5;
  return 6;
}

function sideLR(a) {
  if (a.bone === B_UARM_L || a.bone === B_FARM_L || a.bone === B_THIGH_L || a.bone === B_SHIN_L) return -1;
  if (a.bone === B_UARM_R || a.bone === B_FARM_R || a.bone === B_THIGH_R || a.bone === B_SHIN_R) return 1;
  return a.z < -0.02 ? -1 : (a.z > 0.02 ? 1 : 0);
}

function sideFB(a) {
  return a.nx >= 0.2 ? 1 : (a.nx <= -0.2 ? -1 : 0);
}

function pickSpreadBlood(pool, slots, fx, fz, id, tick, idx) {
  const areaCnt = [0, 0, 0, 0, 0, 0, 0];
  const lrCnt = [0, 0, 0];
  const fbCnt = [0, 0, 0];
  for (let i = 0; i < slots.length; i++) {
    const a = slots[i].anc;
    areaCnt[limbArea(a.bone)]++;
    lrCnt[sideLR(a) + 1]++;
    fbCnt[sideFB(a) + 1]++;
  }
  const isUsed = (a) => {
    for (let i = 0; i < slots.length; i++) if (slots[i].anc === a) return true;
    return false;
  };
  let bestA = 2, bestLR = 99, bestFB = 99;
  for (let i = 0; i < pool.length; i++) {
    const a = pool[i];
    if (isUsed(a)) continue;
    if (-(a.nx * fx + a.nz * fz) <= -0.2) continue;
    const ap = areaCnt[limbArea(a.bone)] > 0 ? 1 : 0;
    const lr = sideLR(a);
    const lp = lr === 0 ? lrCnt[0] + lrCnt[2] : lrCnt[lr + 1];
    const fp = fbCnt[sideFB(a) + 1];
    if (
      ap < bestA ||
      (ap === bestA && lp < bestLR) ||
      (ap === bestA && lp === bestLR && fp < bestFB)
    ) {
      bestA = ap;
      bestLR = lp;
      bestFB = fp;
    }
  }
  if (bestA > 1) return null;
  const exclude = (a) => {
    if (isUsed(a)) return true;
    const ap = areaCnt[limbArea(a.bone)] > 0 ? 1 : 0;
    const lr = sideLR(a);
    const lp = lr === 0 ? lrCnt[0] + lrCnt[2] : lrCnt[lr + 1];
    const fp = fbCnt[sideFB(a) + 1];
    return ap !== bestA || lp !== bestLR || fp !== bestFB;
  };
  return pickWeighted(pool, fx, fz, id, tick, idx, 3, exclude, false);
}

function cutsNeedOtherSide(slots) {
  let cuts = 0;
  for (let i = 0; i < slots.length; i++) {
    if (!slots[i].cut) continue;
    cuts++;
    for (let j = i + 1; j < slots.length; j++) {
      if (!slots[j].cut) continue;
      if (slots[i].anc.nx * slots[j].anc.nx + slots[i].anc.nz * slots[j].anc.nz < 0) return false;
    }
  }
  return cuts > 0;
}

function cutTurnWeight(a, slots) {
  if (slots.length === 0) return a.w;
  let bestCos = -1;
  for (let i = 0; i < slots.length; i++) {
    const c = a.nx * slots[i].anc.nx + a.nz * slots[i].anc.nz;
    if (c > bestCos) bestCos = c;
  }
  const away = (1 - bestCos) * 0.5;
  return a.w * (0.08 + away * away);
}

// The cut at 75 % picks where the soldier is still clean across the whole body, not just the shot side.
function pickCutBlood(pool, slots, id, tick, idx, requireOtherSide) {
  const isUsed = (a) => {
    for (let i = 0; i < slots.length; i++) if (slots[i].anc === a) return true;
    return false;
  };
  const isOtherSide = (a) => {
    for (let i = 0; i < slots.length; i++) {
      if (slots[i].cut && a.nx * slots[i].anc.nx + a.nz * slots[i].anc.nz < 0) return true;
    }
    return false;
  };
  const pickFrom = (enforceSide) => {
    let sum = 0;
    for (let i = 0; i < pool.length; i++) {
      const a = pool[i];
      if (isUsed(a)) continue;
      if (enforceSide && !isOtherSide(a)) continue;
      sum += cutTurnWeight(a, slots);
    }
    if (sum <= 0) return null;
    const pick = hash01(id, tick, idx, 3) * sum;
    let acc = 0;
    let last = null;
    for (let i = 0; i < pool.length; i++) {
      const a = pool[i];
      if (isUsed(a)) continue;
      if (enforceSide && !isOtherSide(a)) continue;
      acc += cutTurnWeight(a, slots);
      last = a;
      if (pick <= acc) return a;
    }
    return last;
  };
  if (requireOtherSide) {
    const a = pickFrom(true);
    if (a) return a;
  }
  return pickFrom(false);
}

function bloodRadiusForDmg(hpDrop) {
  return clamp(0.080 + 0.0016 * hpDrop, 0.090, 0.140) / BODY_SCALE;
}

function nearestHeBlast(evs, ax, ay) {
  if (!Array.isArray(evs)) return null;
  let best = null;
  let bestD2 = HE_RANGE_M2;
  for (let i = 0; i < evs.length; i++) {
    const e = evs[i];
    if (!e || e.kind !== 'he_detonate') continue;
    const ex = Number(e.x);
    const ey = Number(e.y);
    if (!Number.isFinite(ex) || !Number.isFinite(ey)) continue;
    const d2 = (ax - ex) * (ax - ex) + (ay - ey) * (ay - ey);
    if (d2 <= bestD2) {
      bestD2 = d2;
      best = { x: ex, y: ey };
    }
  }
  return best;
}

function addCutDamage(eventsMap, meta, id, tick, ki, dmg, maxHp, fx, fz) {
  meta.cutDmg += dmg;
  const full = maxHp > 0 ? maxHp : 100;
  if (meta.cutStage < 1 && meta.cutDmg >= 0.35 * full) {
    meta.cutStage = 1;
    pushEvent(eventsMap, id, {
      kind: EV_BLOOD, tick, ki, fx, fz,
      r: BLOOD_CUT1_R_BU, cat: CAT_LIMB, idx: 10,
    });
  }
  if (meta.cutStage < 2 && meta.cutDmg >= 0.55 * full) {
    meta.cutStage = 2;
    pushEvent(eventsMap, id, {
      kind: EV_BLOOD, tick, ki, fx, fz,
      r: BLOOD_CUT2_R_BU, cat: CAT_LIMB, idx: 11,
    });
  }
  if (meta.cutStage < 3 && meta.cutDmg >= 0.75 * full) {
    meta.cutStage = 3;
    pushEvent(eventsMap, id, {
      kind: EV_BLOOD, tick, ki, fx, fz,
      r: BLOOD_CUT3_R_BU, cat: CAT_LIMB, idx: 12,
    });
  }
}

function stepTick(prevMap, metaMap, eventsMap, frame, extraEvents, agents, nAgents, tick) {
  const tracers = Array.isArray(frame && frame.tracers) ? frame.tracers : EMPTY_EVENTS;
  const evs = Array.isArray(frame && frame.events)
    ? frame.events
    : (Array.isArray(extraEvents) ? extraEvents : EMPTY_EVENTS);

  // Living same-team medic targets for this tick (one increment per patient per tick).
  const healedNow = new Set();
  for (let i = 0; i < nAgents; i++) {
    const h = agents[i];
    if (!h || !h.alive || h.downed) continue;
    const hid = h.id ?? i;
    const tid = h.healing_target ?? -1;
    if (tid >= 0 && tid !== hid) {
      const hTeam = h.team === 1 ? 1 : 0;
      for (let j = 0; j < nAgents; j++) {
        const tgt = agents[j];
        if (!tgt || !tgt.alive || tgt.downed) continue;
        if ((tgt.id ?? j) === tid && (tgt.team === 1 ? 1 : 0) === hTeam) {
          healedNow.add(tid);
          break;
        }
      }
    }
  }

  // Snapshot blockers before the loop overwrites prevMap so a soldier killed this tick still blocks his fatal bullet.
  if (canBlockBuf.length < nAgents) canBlockBuf = new Uint8Array(nAgents);
  for (let i = 0; i < nAgents; i++) {
    const o = agents[i];
    if (!o) {
      canBlockBuf[i] = 0;
      continue;
    }
    const prev = prevMap.get(o.id ?? i);
    canBlockBuf[i] = (Boolean(o.alive) && !o.downed) || Boolean(prev && prev.alive) ? 1 : 0;
  }

  for (let i = 0; i < nAgents; i++) {
    const ag = agents[i];
    if (!ag) continue;
    const id = ag.id ?? i;
    const prev = prevMap.get(id);
    const aliveNow = Boolean(ag.alive) && !ag.downed;
    const curMaxHp = fin(ag.max_hp, prev ? prev.max_hp : 100);
    const curHp = fin(ag.hp, prev ? prev.hp : curMaxHp);
    const team = ag.team === 1 ? 1 : 0;
    const role = ag.role === 0 || ag.role === 1 || ag.role === 2 ? ag.role : 1;
    const ki = kitIdx(team, role);
    const aim = fin(ag.aim, prev ? prev.aim : 0);

    let meta = metaMap.get(id);
    if (!meta) {
      meta = { cutDmg: 0, cutStage: 0, healTicks: 0, wrapped: false };
      metaMap.set(id, meta);
    }

    if (!prev || (!prev.alive && aliveNow)) {
      // First sighting: missing health counts as cuts from the front, with no vest holes.
      if (!prev && aliveNow && curMaxHp > 0 && curMaxHp - curHp > 0) {
        addCutDamage(eventsMap, meta, id, tick, ki, curMaxHp - curHp, curMaxHp, -1, 0);
      }
      prevMap.set(id, cloneBaseline({ ...ag, id }, curHp, curMaxHp));
      continue;
    }

    if (prev.alive && !aliveNow) {
      pushEvent(eventsMap, id, { kind: EV_DEATH, tick });
    }

    const hpDrop = prev.hp - curHp;
    const diedNow = prev.alive && !aliveNow;
    let tickBlood = 0;
    let cutFx = -1;
    let cutFz = 0;

    if (prev.alive && hpDrop > HP_DROP_EPS) {
      let hits = matchBullets(ag, id, agents, nAgents, canBlockBuf, tracers, NEAR_HIT_M2);
      if (hits.length === 0) hits = matchBullets(ag, id, agents, nAgents, canBlockBuf, tracers, FAR_HIT_M2);

      if (hits.length > 0) {
        hits.sort((a, b) => (
          a.d2 - b.d2 ||
          fin(a.tr.x1) - fin(b.tr.x1) ||
          fin(a.tr.y1) - fin(b.tr.y1)
        ));
        const classified = [];
        for (let h = 0; h < hits.length; h++) {
          const { tr, d2 } = hits[h];
          const hk = tr.hit_kind | 0;
          let prio = 9;
          let cls = '';
          if (hk === 9 || hk === 10) {
            cls = 'knife';
            prio = 0;
          } else {
            const c = classifyBallisticHit(hk, ag, prev.armor);
            if (c === 'flank_flesh' || c === 'flesh') {
              cls = c;
              prio = 0;
            } else if (c === 'armor_break') {
              cls = c;
              prio = 1;
            } else if (c === 'armor') {
              cls = c;
              prio = 2;
            } else {
              continue;
            }
          }
          classified.push({ tr, d2, prio, cls });
        }
        classified.sort((a, b) => (
          a.prio - b.prio ||
          a.d2 - b.d2 ||
          fin(a.tr.x1) - fin(b.tr.x1) ||
          fin(a.tr.y1) - fin(b.tr.y1)
        ));

        const fl0 = bulletFlight(hits[0].tr, aim);
        cutFx = fl0[0];
        cutFz = fl0[1];

        let tickHoles = 0;
        let idx = 0;
        for (let c = 0; c < classified.length; c++) {
          const it = classified[c];
          const [fx, fz] = bulletFlight(it.tr, aim);
          if (it.cls === 'armor' && tickHoles < 2) {
            pushEvent(eventsMap, id, {
              kind: EV_HOLE, tick, ki, fx, fz, size: 1.0, idx: idx++,
            });
            tickHoles++;
          } else if (it.cls === 'armor_break') {
            if (tickHoles < 2) {
              pushEvent(eventsMap, id, {
                kind: EV_HOLE, tick, ki, fx, fz, size: 1.7, idx: idx++,
              });
              tickHoles++;
            }
            if (!diedNow && tickBlood < 2) {
              pushEvent(eventsMap, id, {
                kind: EV_BLOOD, tick, ki, fx, fz,
                r: BLOOD_BREAK_R_BU, cat: CAT_COLLAR, idx: idx++,
              });
              tickBlood++;
            }
          } else if ((it.cls === 'flank_flesh' || it.cls === 'flesh' || it.cls === 'knife') && !diedNow && tickBlood < 2) {
            pushEvent(eventsMap, id, {
              kind: EV_BLOOD, tick, ki, fx, fz,
              r: bloodRadiusForDmg(hpDrop), cat: 0, idx: idx++,
            });
            tickBlood++;
          }
          if (tickHoles >= 2 && (diedNow || tickBlood >= 2)) break;
        }
      } else if (!diedNow) {
        const he = nearestHeBlast(evs, fin(ag.x), fin(ag.y));
        if (he) {
          const dx = fin(ag.x) - he.x;
          const dy = fin(ag.y) - he.y;
          let fx = -1;
          let fz = 0;
          if (dx * dx + dy * dy > 1e-8) {
            const rel = wrapPi(Math.atan2(dy, dx) - aim);
            fx = Math.cos(rel);
            fz = Math.sin(rel);
          }
          for (let k = 0; k < 2; k++) {
            pushEvent(eventsMap, id, {
              kind: EV_BLOOD, tick, ki, fx, fz,
              r: BLOOD_HE_R_BU, cat: 0, idx: k,
            });
            tickBlood++;
          }
        }
      }

      if (!diedNow && tickBlood === 0) {
        addCutDamage(eventsMap, meta, id, tick, ki, hpDrop, curMaxHp, cutFx, cutFz);
      }
    }

    if (aliveNow && healedNow.has(id) && !meta.wrapped) {
      meta.healTicks++;
      if (meta.healTicks >= HEAL_TICKS_NEEDED) {
        meta.wrapped = true;
        pushEvent(eventsMap, id, { kind: EV_WRAP, tick });
      }
    }

    prevMap.set(id, cloneBaseline({ ...ag, id }, curHp, curMaxHp));
  }
}

function evalBloodSlot(slot, tick, deathTick) {
  const age = Math.max(0, (tick - slot.lastTick) * TICK_S);
  const r = clamp(slot.baseR + (slot.targetR - slot.baseR) * soak01(age), 0, BLOOD_MAX_R_BU);
  const runStopTick = deathTick >= 0 && deathTick < tick ? deathTick : tick;
  const runAge = Math.max(0, (runStopTick - slot.bornTick) * TICK_S);
  const run = slot.runMax * run01(runAge);
  let dry;
  if (slot.rewet) {
    dry = age < REWET_S ? slot.dryBase * (1 - age / REWET_S) : dry01(age - REWET_S);
  } else {
    dry = dry01(age);
  }
  return { r, run, dry: clamp(dry, 0, 1) };
}

function bloodAreaUsed(slots, skip = -1) {
  let used = 0;
  for (let i = 0; i < slots.length; i++) {
    if (i !== skip) used += Math.PI * slots[i].targetR * slots[i].targetR;
  }
  return used;
}

function placeBloodSlot(slots, ev, id, deathTick) {
  const ki = ev.ki >= 0 && ev.ki < BLOOD_TABLES.length ? ev.ki : 1;
  const table = BLOOD_TABLES[ki];
  const cutStage = ev.cat === CAT_LIMB ? (ev.idx === 10 ? 1 : (ev.idx === 11 ? 2 : (ev.idx === 12 ? 3 : 0))) : 0;
  const filtered = cutStage === 3
    ? BLOOD_LARGE_TABLES[ki]
    : (ev.cat === CAT_COLLAR ? BLOOD_COLLAR_TABLES[ki] : (ev.cat === CAT_LIMB ? BLOOD_LIMB_TABLES[ki] : table));
  const pool = filtered.length > 0 ? filtered : table;
  const isUsed = (a) => {
    for (let i = 0; i < slots.length; i++) {
      if (slots[i].anc === a) return true;
    }
    return false;
  };
  let anc = null;
  let merge = slots.length >= BLOOD_SLOTS;
  if (!merge) {
    if (cutStage === 3) {
      anc = pickCutBlood(pool, slots, id, ev.tick, ev.idx, cutsNeedOtherSide(slots));
    } else {
      anc = pickSpreadBlood(pool, slots, ev.fx, ev.fz, id, ev.tick, ev.idx);
    }
    if (!anc) {
      anc = pickWeighted(pool, ev.fx, ev.fz, id, ev.tick, ev.idx, 3, null);
      merge = isUsed(anc);
    }
  } else {
    anc = pickWeighted(pool, ev.fx, ev.fz, id, ev.tick, ev.idx, 3, null);
  }
  const [lx, ly, lz] = jitterOnSurface(anc, id, ev.tick, ev.idx, 7, 0.0025);
  const br = BONE_REST[anc.bone];
  const rx = lx + br[0];
  const ry = ly + br[1];
  const rz = lz + br[2];

  if (!merge) {
    // Reserve the minimum footprint for unfilled slots so four heavy wounds stay inside budget.
    const used = bloodAreaUsed(slots);
    const reserve = Math.max(0, BLOOD_SLOTS - slots.length - 1) * BLOOD_MIN_NEW_AREA_BU2;
    const budgetR = Math.sqrt(Math.max(0, BLOOD_BUDGET_AREA_BU2 - used - reserve) / Math.PI);
    const rawR = clamp(ev.r, 0, BLOOD_MAX_R_BU);
    const minR = limitBloodRadius(anc.bone, BLOOD_MIN_NEW_R_BU);
    const targetR = Math.min(limitBloodRadius(anc.bone, rawR), Math.max(minR, budgetR));
    const arm = isArmBone(anc.bone);
    const runFrac = cutStage === 3
      ? 0.7 + 0.3 * hash01(id, ev.tick, ev.idx, 13)
      : hash01(id, ev.tick, ev.idx, 13);
    const runMax = arm ? 0 : (RUN_MIN_BU + runFrac * RUN_SPAN_BU);
    slots.push({
      anc,
      cut: cutStage > 0,
      rx, ry, rz,
      lx, ly, lz,
      bone: anc.bone,
      bornTick: ev.tick,
      lastTick: ev.tick,
      rawR,
      baseR: targetR * 0.5,
      targetR,
      runMax,
      dryBase: 0,
      rewet: false,
      seed: hash01(id, ev.tick, ev.idx, 19),
    });
    return;
  }

  // Slots full or no free allowed anchor: grow the mark there continuously without vanishing.
  let best = 0;
  let bestD2 = Infinity;
  for (let i = 0; i < slots.length; i++) {
    const s = slots[i];
    if (s.anc === anc) {
      best = i;
      break;
    }
    const d2 = (s.rx - rx) * (s.rx - rx) + (s.ry - ry) * (s.ry - ry) + (s.rz - rz) * (s.rz - rz);
    if (d2 < bestD2) {
      bestD2 = d2;
      best = i;
    }
  }
  const s = slots[best];
  const cur = evalBloodSlot(s, ev.tick, deathTick);
  const used = bloodAreaUsed(slots, best);
  const reserve = Math.max(0, BLOOD_SLOTS - slots.length) * BLOOD_MIN_NEW_AREA_BU2;
  const budgetR = Math.sqrt(Math.max(0, BLOOD_BUDGET_AREA_BU2 - used - reserve) / Math.PI);
  s.rawR = Math.min(BLOOD_MAX_R_BU, s.rawR + BLOOD_STACK_ADD_BU);
  s.baseR = cur.r;
  s.targetR = Math.max(s.targetR, Math.min(limitBloodRadius(s.bone, s.rawR), budgetR));
  s.dryBase = cur.dry;
  s.rewet = true;
  s.lastTick = ev.tick;
}

function placeHoleSlot(holes, ev, id) {
  const table = HOLE_TABLES[ev.ki] || HOLE_TABLES[1];
  const tooClose = (a) => {
    const br = BONE_REST[B_CHEST];
    const rx = a.x + br[0];
    const ry = a.y + br[1];
    const rz = a.z + br[2];
    for (let i = 0; i < holes.length; i++) {
      const h = holes[i];
      const d2 = (h.rx - rx) * (h.rx - rx) + (h.ry - ry) * (h.ry - ry) + (h.rz - rz) * (h.rz - rz);
      if (d2 < HOLE_MIN_SEP_BU2) return true;
    }
    return false;
  };
  const anc = holes.length < HOLE_SLOTS ? pickWeighted(table, ev.fx, ev.fz, id, ev.tick, ev.idx, 23, tooClose, false) : null;
  if (anc) {
    const [lx, ly, lz] = jitterOnSurface(anc, id, ev.tick, ev.idx, 29, 0.002);
    const br = BONE_REST[B_CHEST];
    const rx = lx + br[0];
    const ry = ly + br[1];
    const rz = lz + br[2];
    // Re-check separation after jitter so two holes never sit closer than 3.5 cm.
    let clear = true;
    for (let i = 0; i < holes.length; i++) {
      const h = holes[i];
      const d2 = (h.rx - rx) * (h.rx - rx) + (h.ry - ry) * (h.ry - ry) + (h.rz - rz) * (h.rz - rz);
      if (d2 < HOLE_MIN_SEP_BU2) {
        clear = false;
        break;
      }
    }
    const px = clear ? rx : anc.x + br[0];
    const py = clear ? ry : anc.y + br[1];
    const pz = clear ? rz : anc.z + br[2];
    const fl = Math.hypot(ev.fx, ev.fz) || 1;
    holes.push({
      rx: px, ry: py, rz: pz,
      size: ev.size,
      maxSize: ev.size + HOLE_CAP_ADD,
      fx: ev.fx / fl, fz: ev.fz / fl,
      seed: hash01(id, ev.tick, ev.idx, 31),
    });
    return;
  }
  if (holes.length === 0) return;
  const target = pickWeighted(table, ev.fx, ev.fz, id, ev.tick, ev.idx, 23, null);
  const br = BONE_REST[B_CHEST];
  const tx = target.x + br[0];
  const ty = target.y + br[1];
  const tz = target.z + br[2];
  let best = 0;
  let bestD2 = Infinity;
  for (let i = 0; i < holes.length; i++) {
    const h = holes[i];
    const d2 = (h.rx - tx) * (h.rx - tx) + (h.ry - ty) * (h.ry - ty) + (h.rz - tz) * (h.rz - tz);
    if (d2 < bestD2) {
      bestD2 = d2;
      best = i;
    }
  }
  const h = holes[best];
  if (ev.size > h.size) {
    h.maxSize = Math.max(h.maxSize, ev.size + HOLE_CAP_ADD);
    h.size = Math.min(h.maxSize, ev.size);
  } else {
    h.size = Math.min(h.maxSize, h.size + HOLE_STACK_ADD);
  }
}

export function createWoundLog() {
  const live = {
    lastTick: -1,
    lastFrame: null,
    buf: null,
    bufIdx: -1,
    bufLastEntry: null,
    roundNum: NaN,
    mapSeed: NaN,
    mapId: NaN,
    prev: new Map(),
    meta: new Map(),
    events: new Map(),
    cache: new Map(),
  };
  const rec = {
    active: false,
    lastTick: -1,
    lastFrame: null,
    roundNum: NaN,
    mapSeed: NaN,
    mapId: NaN,
    len: 0,
    first: null,
    mid: null,
    last: null,
    prev: new Map(),
    meta: new Map(),
    events: new Map(),
    cache: new Map(),
  };

  function clearLive() {
    live.lastTick = -1;
    live.lastFrame = null;
    live.buf = null;
    live.bufIdx = -1;
    live.bufLastEntry = null;
    live.roundNum = NaN;
    live.mapSeed = NaN;
    live.mapId = NaN;
    live.prev.clear();
    live.meta.clear();
    live.events.clear();
    live.cache.clear();
  }

  function clearRec() {
    rec.active = false;
    rec.lastTick = -1;
    rec.lastFrame = null;
    rec.roundNum = NaN;
    rec.mapSeed = NaN;
    rec.mapId = NaN;
    rec.len = 0;
    rec.first = null;
    rec.mid = null;
    rec.last = null;
    rec.prev.clear();
    rec.meta.clear();
    rec.events.clear();
    rec.cache.clear();
  }

  function isNewRound(frame, list, count, tick) {
    if (live.lastTick < 0) return false;
    if (roundKeysDiffer(live, frame)) return true;
    if (tick < live.lastTick) return true;
    const dTicks = tick - live.lastTick;
    let counted = false;
    let pS0 = 0;
    let pS1 = 0;
    let cS0 = 0;
    let cS1 = 0;
    for (let i = 0; i < count; i++) {
      const ag = list[i];
      if (!ag) continue;
      const prev = live.prev.get(ag.id ?? i);
      if (!prev) continue;
      const aliveNow = Boolean(ag.alive) && !ag.downed;
      if (!prev.alive && aliveNow) return true;
      if (!prev.alive || !aliveNow) continue;
      const gain = fin(ag.hp, prev.hp) - prev.hp;
      if (gain <= NEW_ROUND_HP_MARGIN) continue;
      if (!counted) {
        counted = true;
        live.prev.forEach((p) => {
          if (p.alive && p.role === 1) {
            if (p.team === 1) pS1++;
            else pS0++;
          }
        });
        for (let j = 0; j < count; j++) {
          const o = list[j];
          if (!o || !o.alive || o.downed) continue;
          const r = o.role === 0 || o.role === 1 || o.role === 2 ? o.role : 1;
          if (r === 1) {
            if (o.team === 1) cS1++;
            else cS0++;
          }
        }
      }
      const team = ag.team === 1 ? 1 : 0;
      const role = ag.role === 0 || ag.role === 1 || ag.role === 2 ? ag.role : 1;
      const otherSmokers = Math.max(
        0,
        (team === 1 ? pS1 : pS0) - (prev.role === 1 && prev.team === team ? 1 : 0),
        (team === 1 ? cS1 : cS0) - (role === 1 ? 1 : 0),
      );
      if (gain > otherSmokers * HEAL_RATE * dTicks + NEW_ROUND_HP_MARGIN) return true;
    }
    return false;
  }

  // Consume every unseen raw tick from the live buffer in order (O(1) steady state,
  // handles shift() at MAX_REPLAY_FRAMES, array replacement on round reset, and ticks
  // missed while a replay was open, in 2D view, or in a hidden tab).
  function syncLiveBuf(liveBuf) {
    const len = liveBuf.length;
    if (len === 0) return false;

    let startIdx = 0;
    let found = -1;
    let changed = false;

    if (live.buf === liveBuf && live.bufLastEntry !== null) {
      if (live.bufIdx >= 0 && live.bufIdx < len && liveBuf[live.bufIdx] === live.bufLastEntry) {
        found = live.bufIdx;
      } else {
        for (let i = Math.min(live.bufIdx, len - 1); i >= 0; i--) {
          if (liveBuf[i] === live.bufLastEntry) {
            found = i;
            break;
          }
        }
      }
      if (found >= 0) {
        startIdx = found + 1;
        live.bufIdx = found;
      }
    } else if (live.lastFrame !== null) {
      for (let i = len - 1; i >= 0; i--) {
        const e = liveBuf[i];
        if (e && (e.frame || e) === live.lastFrame) {
          found = i;
          break;
        }
      }
      if (found >= 0) {
        startIdx = found + 1;
        live.buf = liveBuf;
        live.bufIdx = found;
        live.bufLastEntry = liveBuf[found];
      }
    }

    if (found < 0 && live.lastTick >= 0) {
      const e0 = liveBuf[0];
      const f0 = e0 && (e0.frame || e0);
      if (f0 && Number.isFinite(f0.tick) && f0.tick <= live.lastTick) {
        clearLive();
        changed = true;
      }
    }

    for (let i = startIdx; i < len; i++) {
      const e = liveBuf[i];
      if (!e) continue;
      const ef = e.frame || e;
      const et = ef.tick;
      if (!Number.isFinite(et)) continue;
      const ea = Array.isArray(ef.agents) ? ef.agents : EMPTY_EVENTS;
      const en = Number.isFinite(ef.n_agents) ? Math.min(ef.n_agents, ea.length) : ea.length;
      if (isNewRound(ef, ea, en, et)) {
        clearLive();
        changed = true;
      } else if (et === live.lastTick) {
        live.buf = liveBuf;
        live.bufIdx = i;
        live.bufLastEntry = e;
        continue;
      }
      stepTick(live.prev, live.meta, live.events, ef, e.events, ea, en, et);
      live.lastTick = et;
      live.lastFrame = ef;
      live.buf = liveBuf;
      live.bufIdx = i;
      live.bufLastEntry = e;
      recordRoundKeys(live, ef);
      changed = true;
    }

    return changed;
  }

  function load(source) {
    const next = Array.isArray(source) && source.length > 0 ? source : null;
    if (!next) {
      // With no live history yet (e.g. 2D view never stepped the log), adopt the recording; the first live tick of another round clears it.
      const sameRound = live.lastTick < 0 || (
        rec.lastTick >= live.lastTick
        && !keyDiff(rec.roundNum, live.roundNum)
        && !keyDiff(rec.mapSeed, live.mapSeed)
        && !keyDiff(rec.mapId, live.mapId)
      );
      if (rec.active && rec.lastTick >= 0 && sameRound) {
        const oldPrev = live.prev;
        const oldMeta = live.meta;
        const oldEvents = live.events;
        const oldCache = live.cache;
        live.lastTick = rec.lastTick;
        live.lastFrame = rec.lastFrame;
        live.buf = null;
        live.bufIdx = -1;
        live.bufLastEntry = null;
        live.roundNum = rec.roundNum;
        live.mapSeed = rec.mapSeed;
        live.mapId = rec.mapId;
        live.prev = rec.prev;
        live.meta = rec.meta;
        live.events = rec.events;
        live.cache = rec.cache;
        rec.prev = oldPrev;
        rec.meta = oldMeta;
        rec.events = oldEvents;
        rec.cache = oldCache;
      }
      clearRec();
      return;
    }
    const len = next.length;
    const first = next[0];
    const mid = next[len >> 1];
    const last = next[len - 1];
    if (rec.active && rec.len === len && rec.first === first && rec.mid === mid && rec.last === last) {
      return;
    }
    clearRec();
    rec.active = true;
    rec.len = len;
    rec.first = first;
    rec.mid = mid;
    rec.last = last;

    let lastTick = -1;
    let lastFrame = null;
    for (let i = 0; i < len; i++) {
      const entry = next[i];
      if (!entry) continue;
      const frame = entry.frame || entry;
      const tick = frame.tick;
      if (!Number.isFinite(tick) || tick <= lastTick) continue;
      const agents = Array.isArray(frame.agents) ? frame.agents : EMPTY_EVENTS;
      const nAgents = Number.isFinite(frame.n_agents) ? Math.min(frame.n_agents, agents.length) : agents.length;
      stepTick(rec.prev, rec.meta, rec.events, frame, entry.events, agents, nAgents, tick);
      lastTick = tick;
      lastFrame = frame;
      recordRoundKeys(rec, frame);
    }
    rec.lastTick = lastTick;
    rec.lastFrame = lastFrame;
  }

  function step(frame, agents, nAgents, tick, liveBuf) {
    if (rec.active || !frame || !Number.isFinite(tick)) return false;
    const rawFrame = (frame.raw && typeof frame.raw === 'object') ? frame.raw : frame;
    const rawTick = Number.isFinite(rawFrame.tick) ? rawFrame.tick : tick;

    let changed = false;
    if (Array.isArray(liveBuf) && liveBuf.length > 0) {
      if (syncLiveBuf(liveBuf)) changed = true;
      if (live.lastTick >= 0 && rawTick <= live.lastTick && !roundKeysDiffer(live, rawFrame)) {
        return changed;
      }
    }

    const hasRawAgents = Boolean(frame.raw && Array.isArray(frame.raw.agents));
    const list = hasRawAgents ? frame.raw.agents : (Array.isArray(agents) ? agents : EMPTY_EVENTS);
    const count = hasRawAgents
      ? (Number.isFinite(frame.raw.n_agents) ? Math.min(frame.raw.n_agents, list.length) : list.length)
      : (Number.isFinite(nAgents) ? Math.min(nAgents, list.length) : list.length);

    if (isNewRound(rawFrame, list, count, rawTick)) {
      clearLive();
      changed = true;
    } else if (rawTick === live.lastTick) {
      return changed;
    }
    stepTick(live.prev, live.meta, live.events, rawFrame, null, list, count, rawTick);
    live.lastTick = rawTick;
    live.lastFrame = rawFrame;
    recordRoundKeys(live, rawFrame);
    return true;
  }

  function select(id, tick, out) {
    const dst = out || makeWoundMarks();
    resetMarks(dst);
    const store = rec.active ? rec : live;
    const list = store.events.get(id) || EMPTY_EVENTS;
    if (!list.length || !Number.isFinite(tick)) return dst;

    let c = store.cache.get(id);
    if (!c || c.list !== list || c.len > list.length || (c.nextIdx > 0 && list[c.nextIdx - 1].tick > tick)) {
      c = { list, len: list.length, nextIdx: 0, blood: [], holes: [], deathTick: -1, wrap: null };
      store.cache.set(id, c);
    } else {
      c.len = list.length;
    }

    const blood = c.blood;
    const holes = c.holes;
    while (c.nextIdx < list.length) {
      const ev = list[c.nextIdx];
      if (ev.tick > tick) break;
      c.nextIdx++;
      if (ev.kind === EV_DEATH) {
        if (c.deathTick < 0) c.deathTick = ev.tick;
      } else if (ev.kind === EV_HOLE) {
        placeHoleSlot(holes, ev, id);
      } else if (ev.kind === EV_BLOOD) {
        placeBloodSlot(blood, ev, id, c.deathTick);
      } else if (ev.kind === EV_WRAP && !c.wrap) {
        let best = null;
        let bestR = -1;
        for (let b = 0; b < blood.length; b++) {
          const s = blood[b];
          if (!isLimbBone(s.bone)) continue;
          const r = evalBloodSlot(s, ev.tick, c.deathTick).r;
          if (r > bestR) {
            bestR = r;
            best = s;
          }
        }
        if (best) {
          let yLocal = best.ly;
          if (best.bone === B_UARM_L || best.bone === B_UARM_R) {
            if (yLocal > ARMBAND_LO - WRAP_HALF_W_BU && yLocal < ARMBAND_HI + WRAP_HALF_W_BU) {
              yLocal = yLocal >= -0.125 ? ARMBAND_HI + WRAP_HALF_W_BU + 0.002 : ARMBAND_LO - WRAP_HALF_W_BU - 0.002;
            }
          } else if (best.bone === B_THIGH_R && yLocal + WRAP_HALF_W_BU > HOLSTER_LO) {
            yLocal = WRAP_RIGHT_THIGH_Y;
          }
          c.wrap = {
            bone: best.bone,
            yRest: yLocal + BONE_REST[best.bone][1],
            ang: Math.atan2(best.lz, best.lx),
            tick: ev.tick,
            hasWound: true,
            seed: hash01(id, ev.tick, 0, 41),
          };
        } else {
          c.wrap = {
            bone: B_THIGH_L,
            yRest: WRAP_LEFT_THIGH_Y + BONE_REST[B_THIGH_L][1],
            ang: 0,
            tick: ev.tick,
            hasWound: false,
            seed: hash01(id, ev.tick, 0, 41),
          };
        }
      }
    }
    const deathTick = c.deathTick;
    const wrap = c.wrap;

    let limpSide = 0;
    let limpBestR = -1;
    dst.nBlood = blood.length;
    for (let i = 0; i < blood.length; i++) {
      const s = blood[i];
      const { r, run, dry } = evalBloodSlot(s, tick, deathTick);
      const o = i * 4;
      dst.blood[o] = fin(s.rx);
      dst.blood[o + 1] = fin(s.ry);
      dst.blood[o + 2] = fin(s.rz);
      dst.blood[o + 3] = s.bone;
      dst.bloodB[o] = fin(r);
      dst.bloodB[o + 1] = fin(run);
      dst.bloodB[o + 2] = fin(dry);
      dst.bloodB[o + 3] = fin(s.seed);
      const ls = legSide(s.bone);
      if (ls !== 0 && r > limpBestR) {
        limpBestR = r;
        limpSide = ls;
      }
    }
    dst.limpSide = limpSide;

    dst.nHole = holes.length;
    for (let i = 0; i < holes.length; i++) {
      const h = holes[i];
      const o = i * 4;
      dst.hole[o] = fin(h.rx);
      dst.hole[o + 1] = fin(h.ry);
      dst.hole[o + 2] = fin(h.rz);
      dst.hole[o + 3] = fin(h.size);
      dst.holeB[o] = fin(h.fx);
      dst.holeB[o + 2] = fin(h.fz);
      dst.holeB[o + 3] = fin(h.seed);
    }

    if (wrap) {
      const age = Math.max(0, (tick - wrap.tick) * TICK_S);
      dst.wrap[0] = wrap.bone;
      dst.wrap[1] = fin(wrap.yRest);
      dst.wrap[2] = WRAP_HALF_W_BU;
      dst.wrap[3] = clamp(age / WRAP_DUR_S, 0, 1);
      dst.wrapB[0] = fin(wrap.ang);
      dst.wrapB[1] = wrap.hasWound ? WRAP_SEEP_MAX * (1 - Math.exp(-Math.max(0, age - 0.4) / 3.5)) : 0;
      dst.wrapB[2] = wrap.hasWound ? dry01(age) : 0;
      dst.wrapB[3] = fin(wrap.seed);
    }

    return dst;
  }

  return { load, step, select };
}
