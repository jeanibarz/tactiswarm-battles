/**
 * Operators slice of the 2.5D diorama: operator miniatures, procedural animation,
 * corpses (downed pool), ground decals, see-through silhouettes, constant-pixel HUD
 * bars (OVERLAY_LAYER) and team vision cones.
 *
 * Design notes
 * - Each miniature is ONE skinned mesh (pelvis, chest, head, two-segment arms and legs,
 *   feet; 13 rigid bones) plus a weapon mesh, sharing one per-rig MeshStandardMaterial
 *   patched with a team fresnel rim, per-vertex PBR (`pbr` = glow, roughness, metalness)
 *   and a white hit flash. Uniform objects are created up front so updates never recompile.
 * - Bones are not a hierarchy. Every frame the pose is solved in the body frame (below) and
 *   each bone is placed directly: the torso from a few angles, the limbs by two-bone IK
 *   toward foot and hand targets. Feet are planted in world space and only move during a
 *   swing, so they never slide; both hands follow the weapon.
 * - Postures (stand, kneel, crouch-walk, prone, crawl, dive and get-up) are target sets
 *   blended by smoothed weights, so every transition is continuous.
 * - Team read: CT navy-charcoal/azure vs T khaki-olive/crimson uniforms, helmet bands,
 *   and exact PALETTE shoulder IFF flashes; CT round dome vs T crest (grayscale cue),
 *   solid vs dashed ground ring, subtle team rim light.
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
import {
  PALETTE, HDR, setOverlay,
  TAU, HUD_TOP_PX, BODY_SCALE, WEAPON_MUZZLE, weaponMuzzle, WEAPON_BORE_Y, WEAPON_SUPPORT, WEAPON_SUPPORT_Y, WEAPON_SCALE, WEAPON_MAG_GRIP, WEAPON_MAG_BOTTOM, WEAPON_CHARGE, SIDEARM_SCALE_BY_TEAM, SIDEARM_SCALE_YZ_BY_TEAM,
  RECOIL_AMP, RECOIL_DECAY, RECOIL_PITCH, RECOIL_KICK, BURST_AMP, BURST_CLIMB, BURST_DECAY, BURST_SPAN,
  ARM_IK_MAX, DRAW_TICKS, MELEE_TICKS, RIM_GAIN, CONE_Y, CONE_STRENGTH, CONE_STRENGTH_XRAY,
  B_PELVIS, B_CHEST, B_HEAD, B_THIGH_L, B_SHIN_L, B_FOOT_L,
  B_THIGH_R, B_SHIN_R, B_FOOT_R, B_UARM_L, B_FARM_L, B_UARM_R, B_FARM_R, N_BONES,
  THIGH, SHIN, ANKLE_H, HIP_W, SPINE, SHOULDER_Y, SHOULDER_W, NECK_Y, HEAD_SCALE, HEAD_C, HEAD_TOP, UARM, FARM,
  H_STAND, H_DUCK, H_KNEEL, H_PRONE, PRONE_X, PRONE_DOWN_S, PRONE_UP_S,
  STANCE_REACH, TOE_PIVOT, LEG_REACH, ROLL_START, ROLL_SPAN, ROLL_MAX, PELVIS_DROP_MAX,
  IDLE_IN_TAU, IDLE_OUT_TAU, ROLE_FOOT_HALF_W, ROLE_FOOT_STAGGER, ROLE_BLADE_DELTA,
  ROLE_HIP_SHIFT, ROLE_WEAP_X, ROLE_WEAP_Y, ROLE_WEAP_PITCH, ROLE_WEAP_ROLL,
  IDLE_SWAY_Z, IDLE_HEAD_YAW, IDLE_WEAP_PITCH_BASE, IDLE_HEAD_YAW_CAP, IDLE_WEAP_YAW_CAP,
  IDLE_WEAP_PITCH_MIN, IDLE_WEAP_PITCH_MAX,
  BLIND_PH_WRAP, _healerByPatient, _thPhase, _blReact, _workPose, _medicPose, _idle,
  FLINCH_NONE, FLINCH_ARMOR_GRAZE, FLINCH_ARMOR_BREAK, FLINCH_FLESH_HEAVY, FLINCH_SHIELD_SHATTER,
  classifyRigImpact, THROW_SMOKE, THROW_FLASH, THROW_HE, THROW_DUR, classifyThrowKind,
  evalThrowPhase, evalBlindReaction, WORK_NONE, WORK_PLANT, WORK_DEFUSE,
  evalObjectiveWorkPose, evalMedicTriagePose,
  clamp, lerp, smooth01, wrapPi, approachAngle, flEnv, idHash, evalCalmIdle,
  EV_RUSH, EV_VAULT, EV_PRONE_ROLL, EV_SLIDE, EV_CROUCH_ROLL, EV_DIVE, EV_DUR,
  SH_SCALE, SH_HX, SH_HY, SH_HZ, _shEul, _shOff, _vMag, _qMagInv,
} from './ops_constants.js?v=6';
import { _yAxis } from './ops_gear.js?v=11';
import { fillShape, isModelled, modelInWorkers } from './ops_shapes.js?v=3';
import { releaseHeadgear } from './ops_headgear.js?v=4';
import { beltSide } from './ops_limbs.js?v=6';
import {
  releaseGuns, buildHolsteredPistolGeometry, buildSheathedKnifeGeometry, buildThrowCanisterGeometry,
} from './ops_weapons.js?v=11';
import { SLUNG_LENGTH, buildShieldPane } from './ops_shield.js?v=4';
import {
  OPS_ENV_FALLBACK_GLSL, disposeFallbackDataTex, makeOpsDepthMaterial, makeRigMaterial, makeVisorMaterial, makePropMaterial, applyWoundMarks, SIL_VS, SIL_FS, HUD_VS, HUD_FS, CONE_VS, CONE_FS, DECAL_VS, DECAL_FS,
} from './ops_materials.js?v=11';
import {
  _qEv, _qYaw, _evAxis, _evAnchor, bodyToWorld, _vx, _vy, _vz, _agById, _frPelvis, _frChest, _frHead, _farmHint, makePose, solveTorso, applyPose, plantFeet, stepGait, _evPiv, _hit, setBoneXY,
  PTT_DUR, PTT_COOLDOWN, PTT_LOCAL_X, PTT_LOCAL_Y, PTT_LOCAL_Z, _pttEntry, _pttSeen, evalPttEnvelope, collectPttCallouts, stepPttState,
} from './ops_pose_ik.js?v=10';
import { runSway, runWeight } from './motion_run.js?v=1';
import { createCorpseSystem } from './ops_death.js?v=15';
import { createWoundLog, makeWoundMarks } from './ops_wounds.js?v=2';

export {
  FLINCH_NONE, FLINCH_ARMOR_GRAZE, FLINCH_ARMOR_BREAK, FLINCH_FLESH_HEAVY, FLINCH_SHIELD_SHATTER,
  classifyRigImpact, THROW_SMOKE, THROW_FLASH, THROW_HE, THROW_DUR, classifyThrowKind,
  evalThrowPhase, evalBlindReaction, WORK_NONE, WORK_PLANT, WORK_DEFUSE,
  evalObjectiveWorkPose, evalMedicTriagePose,
};

// While createOperators({ lazyShapes: true }) runs, shapes are handed out empty and listed here, so the caller can start
// compiling shaders while workers model them. An empty shape carries `userData.unfilled` until stepShapes() fills it.
let emptyShapes = null;
function modelled(key) {
  const g = new THREE.BufferGeometry();
  if (!emptyShapes || isModelled(key)) return fillShape(g, key);
  g.userData.unfilled = true;
  emptyShapes.push([key, g]);
  return g;
}

// The sway in motion_run.js was delayed by 0.05 of a cycle, for feet that stayed down longer than they do now: SWAY_LEAD
// takes that back. Its rise and fall is trimmed: with the lift of the legs, the hips rise and fall by 7.7 cm in a 4.5 m/s run, as the
// bodies of 860 runners did on average at their own pace (Malisoux and others 2023, doi 10.1177/23259671231204629).
const SWAY_LEAD = 0.05;
const SWAY_RISE = 0.5;
const _sway = new Float64Array(9); // this frame's run sway, see motion_run.js
// When a running soldier keeps the gun up: an enemy within this distance (m) and angle (rad) of the aim, and for so many
// simulation steps after seeing one or after firing.
const ALERT_RANGE = 34;
const ALERT_ANGLE = 1.2;
const ALERT_TICKS = 16;
const ALERT_AFTER_SHOT = 30;

export function createOperators(o) {
  emptyShapes = o.lazyShapes ? [] : null;
  try {
    return buildOperators(o);
  } finally {
    emptyShapes = null;
  }
}

function buildOperators(o) {
  const { scene, renderer, camera, trackGeom, trackMat, pbrTextures = null } = o;
  const sharedDetail = { value: 1.0 };
  const isSolidTile = typeof o.isSolidTile === 'function' ? o.isSolidTile : () => false;
  const getMapSize = typeof o.getMapSize === 'function' ? o.getMapSize : null;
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
  // `left`, `right`: how each hand of a breacher holds, as behind the raised 'shield' or as for an aimed 'gun'
  const bodyKey = (team, role, helmet, backShield, left, right) => (
    `body|${team}|${role}|${helmet ? 1 : 0}|${backShield ? 1 : 0}|${role === 0 && !backShield ? `${left} ${right}` : ''}|${castShadows}`
  );
  function bodyGeom(team, role, helmet, backShield, left = 'gun', right = 'gun') {
    const key = bodyKey(team, role, helmet, backShield, left, right);
    let g = bodyCache.get(key);
    if (!g) {
      g = trackGeom(modelled(key));
      bodyCache.set(key, g);
    }
    return g;
  }
  const visorCache = new Map();
  function visorGeom(team, role, helmet) {
    const key = `${team}|${role}|${helmet ? 1 : 0}`;
    if (visorCache.has(key)) return visorCache.get(key);
    const g = fillShape(new THREE.BufferGeometry(), `visor|${key}`); // null: this face shows no glass
    if (g) trackGeom(g);
    visorCache.set(key, g);
    return g;
  }
  const matVisor = trackMat(makeVisorMaterial());
  const liteGuns = !castShadows || !!o.low;
  const heldGun = (team, w, lite) => trackGeom(modelled(`held|${team}|${w}|${lite}`));
  const weaponGeoms = [0, 1].map((team) => [0, 1, 2, 3, 4].map((w) => heldGun(team, w, liteGuns)));
  const farWeaponGeoms = !liteGuns ? [0, 1].map((team) => [0, 1, 2, 3, 4].map((w) => heldGun(team, w, true))) : weaponGeoms; // overview zoom
  const magGeoms = [0, 1].map((team) => [trackGeom(modelled(`pump|${team}|${liteGuns}`)), ...[1, 2, 3].map((w) => trackGeom(modelled(`mag|${team}|${w}|${liteGuns}`))), null]);
  const farMagGeoms = !liteGuns ? [0, 1].map((team) => [trackGeom(modelled(`pump|${team}|true`)), ...[1, 2, 3].map((w) => trackGeom(modelled(`mag|${team}|${w}|true`))), null]) : magGeoms;
  const akBoltGeom = trackGeom(modelled(`bolt|${liteGuns}`));
  const farAkBoltGeom = !liteGuns ? trackGeom(modelled('bolt|true')) : akBoltGeom;
  const pistolSlideGeoms = [0, 1].map((t) => trackGeom(modelled(`slide|${t}|${liteGuns}`)));
  const farPistolSlideGeoms = !liteGuns ? [0, 1].map((t) => trackGeom(modelled(`slide|${t}|true`))) : pistolSlideGeoms;
  const holsteredPistolGeoms = [0, 1].map((t) => trackGeom(buildHolsteredPistolGeometry(t)));
  const sheathedKnifeGeoms = [0, 1].map((t) => trackGeom(buildSheathedKnifeGeometry(t)));
  const throwCanisterGeoms = [0, 1, 2].map((k) => trackGeom(buildThrowCanisterGeometry(k)));
  const dropWeaponGeomsByTeam = [0, 1].map((t) => [0, 1, 2].map((w) => trackGeom(modelled(`dropped|${t}|${w}|${liteGuns}`))));
  const farDropWeaponGeomsByTeam = !liteGuns ? [0, 1].map((t) => [0, 1, 2].map((w) => trackGeom(modelled(`dropped|${t}|${w}|true`)))) : dropWeaponGeomsByTeam;
  const clatterWeaponGeomsByTeam = [0, 1].map((t) => [
    dropWeaponGeomsByTeam[t][0],
    dropWeaponGeomsByTeam[t][1],
    dropWeaponGeomsByTeam[t][2],
    trackGeom(modelled(`dropped|${t}|3|${liteGuns}`)),
    trackGeom(modelled(`dropped|${t}|4`)),
  ]);
  const farClatterWeaponGeomsByTeam = !liteGuns ? [0, 1].map((t) => [
    farDropWeaponGeomsByTeam[t][0],
    farDropWeaponGeomsByTeam[t][1],
    farDropWeaponGeomsByTeam[t][2],
    trackGeom(modelled(`dropped|${t}|3|true`)),
    clatterWeaponGeomsByTeam[t][4],
  ]) : clatterWeaponGeomsByTeam;
  if (!emptyShapes) releaseGuns();
  const dropWeaponGeoms = dropWeaponGeomsByTeam[1];
  const clatterWeaponGeoms = clatterWeaponGeomsByTeam[1];
  // One per team, as other modules expect, plus every role's own helmet in `byRole`
  const helmetsByRole = [0, 1].map((t) => [0, 1, 2].map((r) => trackGeom(modelled(`helmet|${t}|${r}|${castShadows}`))));
  const helmetPropGeoms = Object.assign(helmetsByRole.map((g) => g[1]), { byRole: helmetsByRole });
  const dropWeaponMat = trackMat(makePropMaterial(false, pbrTextures, sharedDetail));
  const decalGeom = trackGeom(new THREE.PlaneGeometry(2.8, 2.8));
  const hudGeom = trackGeom(new THREE.PlaneGeometry(1, 1));
  const stainGeom = trackGeom(new THREE.PlaneGeometry(4.4, 4.4));

  // Raised ballistic shield: one mesh for the board and its fittings, one for the transparent pane
  const shieldChassisGeoms = [0, 1].map((t) => trackGeom(modelled(`shield|${t}|${castShadows}`)));
  const shieldGlassGeoms = [0, 1].map((t) => trackGeom(buildShieldPane(t)));
  const matShieldChassis = trackMat(makePropMaterial(false, pbrTextures, sharedDetail));
  const matShieldGlass = trackMat(new THREE.MeshStandardMaterial({
    color: 0x263847,
    roughness: 0.06,
    metalness: 0.22,
    transparent: true,
    opacity: 0.99,
    side: THREE.DoubleSide,
    depthWrite: false,
  }));
  matShieldGlass.onBeforeCompile = (sh) => {
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <lights_fragment_maps>', OPS_ENV_FALLBACK_GLSL)
      .replace('#include <opaque_fragment>', [
        'vec3 vDir = geometryViewDir;',
        'float vNdv = clamp(abs(dot(normal, vDir)), 0.0, 1.0);',
        'float schlick = 0.08 + 0.92 * pow(max(1.0 - vNdv, 1e-4), 2.8);',
        'vec3 vRefl = reflect(-vDir, normal);',
        'float keyLobe = pow(clamp(dot(vRefl, normalize(vec3(-0.42, 0.72, 0.55))), 1e-4, 1.0), 28.0) * 0.85;',
        'float skyBand = pow(clamp(1.0 - abs(vRefl.y - 0.56 - vRefl.x * 0.22), 1e-4, 1.0), 10.0) * 0.34;',
        'float fillLobe = pow(clamp(dot(vRefl, normalize(vec3(0.55, 0.38, 0.74))), 1e-4, 1.0), 18.0) * 0.30;',
        'float softbox = clamp(keyLobe + skyBand + fillLobe, 0.0, 1.0);',
        'vec3 edgeTint = vec3(0.62, 0.80, 0.96);',
        'float glareAmt = clamp(schlick * 0.62 + softbox * 0.68, 0.0, 0.88);',
        'outgoingLight = mix(outgoingLight * 0.72, edgeTint, glareAmt);',
        'float outAlpha = clamp(0.26 + schlick * 0.50 + softbox * 0.36, 0.24, 0.86);',
        'gl_FragColor = vec4(outgoingLight, outAlpha);',
      ].join('\n'));
  };
  matShieldGlass.customProgramCacheKey = () => 'opsShieldGlassV1';

  // Corpse materials (desaturated, no rim) shared per team
  const rigMats = [];
  const rigMat = (m) => { if (o.plainRigs) m.defines.OPS_PLAIN = ''; rigMats.push(m); return trackMat(m); };
  const matDead = [0, 1].map((t) => rigMat(makeRigMaterial(t === 1 ? PALETTE.teamBlue : PALETTE.teamRed, 0, true, pbrTextures, sharedDetail, t, liteGuns)));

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
  const uHudScale = { value: 1.0 };
  const _vp = new THREE.Vector2();

  // ---- per-agent-id motion state
  const motion = [];
  for (let i = 0; i < 32; i++) {
    motion.push({
      init: false, x: 0, y: 0, vx: 0, vz: 0, vxS: 0, vzS: 0, vxL: 0, vzL: 0, speed: 0,
      torsoYaw: 0, legYaw: 0, turnRate: 0, strideSign: 1, backW: 0,
      crouchK: 0, proneK: 0, proneDir: 0, moveK: 0, runK: 0, runLean: 0, sprintK: 0, carryK: 0, readyK: 0, alertUntil: 0, lookedAt: -1, leanK: 0,
      brakeK: 0, brakeFwd: 1, brakeLat: 0, aFwdS: 0, aLatS: 0,
      tickX: 0, tickY: 0, tickLast: -1, tickAge: 0, tvx: 0, tvz: 0, tvxL: 0, tvzL: 0,
      vaultP: 0, reloadK: 0, shieldK: 0, blindK: 0,
      // gait: cycle phase, duty factor, crawl phase and the two feet (0 = left, 1 = right)
      gph: 0, gduty: 0.6, crawlPh: 0,
      ftx: new Float64Array(2), ftz: new Float64Array(2), fty: new Float64Array(2), // ankle ground point (world) + lift
      fvx: new Float64Array(2), fvy: new Float64Array(2), fvz: new Float64Array(2), // and its speed, m/s
      kneeAt: new Float64Array(6), kneeV: new Float64Array(6), // both knees in the world, and their speed: a fall starts with it
      fsx: new Float64Array(2), fsz: new Float64Array(2), fs0: new Float64Array(2), // swing start
      fmode: new Uint8Array(2), // 0 planted, 1 gait swing, 2 settling step
      froll: new Float64Array(2), fsw: new Float64Array(2), fswW: new Float64Array(2), pelDrop: 0,
      recoilT: 9, recoilAmp: 0, recoilW: 1, burstN: 0, burstK: 0, flinchT: 9, fdx: 0, fdz: 0,
      flKind: 0, flSev: 0, flSpin: 1, blastT: 9, blastDx: 0, blastDz: 0, blastSev: 0,
      dinkT: 9, dinkDir: 1, helmetPrev: false,
      workK: 0, workKind: WORK_NONE, workProg: 0, workPh: 0,
      throwT: 9, throwKind: THROW_SMOKE, smokesPrev: -1, lastActPrev: 0,
      blindPrev: false, blindOnsetT: 9, blindRecT: 9, blindPeak: 0, blindFx: -1, blindFz: 0, blindSpin: 1, blindPh: 0,
      shieldHpPrev: -1, shieldHitT: 9, shDx: 1, shDz: 0,
      vaultPrev: 0, landT: 9,
      // context evade: kind, phase 0..1, duration (ticks), last evade_ticks seen, travel direction (world yaw)
      evKind: 0, evU: 0, evDur: 7, evPrevT: 0, evDir: 0,
      hurtK: 0, limpSide: 0, healK: 0, healPh: 0, healedK: 0, healDx: 1, healDy: -0.35, healDz: 0, suppK: 0, covK: 0, exhK: 0, idleK: 0, breathPh: 0,
      pistolK: 0, knifeK: 0, drawK: 0, slashK: 0, slashU: 0, slashTargetPrev: -1,
      pttT: 9, pttCd: 0, pttHas: false, pttCode: -1, pttLabel: '', pttTtl: 0,
      prevDispW: -1, prevWIdx: -1, magOut: false, backShield: false,
      hpLag: 1, armorLag: 1, lagHold: 0, hpPrev: -1, armorPrev: -1, alivePrev: false,
      team: 0, role: 1, weapon: 1, helmet: false, aim: 0,
      // world muzzle, weapon grip and head centre of the last displayed pose
      mzx: 0, mzy: 1, mzz: 0, mzOk: false,
      gripX: 0, gripY: 1.05, gripZ: 0, gripOk: false,
      headX: 0, headY: 1.56, headZ: 0, headOk: false,
    });
  }
  let prevFlashMask = 0;
  let prevPoppedFlashMask = 0;
  const _flImpact = { kind: 0, severity: 0 };
  function resetMotion(m) {
    m.init = false;
    m.alivePrev = false; // or a body found after a jump would wear the kit of whoever stood there before
    m.vxS = 0;
    m.vzS = 0;
    m.vxL = 0;
    m.vzL = 0;
    m.recoilT = 9;
    m.recoilW = 1;
    m.burstN = 0;
    m.burstK = 0;
    m.backW = 0;
    m.strideSign = 1;
    m.flinchT = 9;
    m.flKind = 0;
    m.flSev = 0;
    m.flSpin = 1;
    m.blastT = 9;
    m.blastDx = 0;
    m.blastDz = 0;
    m.blastSev = 0;
    m.dinkT = 9;
    m.dinkDir = 1;
    m.helmetPrev = false;
    m.workK = 0;
    m.workKind = WORK_NONE;
    m.workProg = 0;
    m.workPh = 0;
    m.throwT = 9;
    m.throwKind = THROW_SMOKE;
    m.smokesPrev = -1;
    m.lastActPrev = 0;
    m.blindPrev = false;
    m.blindOnsetT = 9;
    m.blindRecT = 9;
    m.blindPeak = 0;
    m.blindFx = -1;
    m.blindFz = 0;
    m.blindSpin = 1;
    m.blindPh = 0;
    m.shieldHpPrev = -1;
    m.shieldHitT = 9;
    m.shDx = 1;
    m.shDz = 0;
    m.vaultPrev = 0;
    m.landT = 9;
    m.evKind = 0;
    m.evU = 0;
    m.evPrevT = 0;
    m.hurtK = 0;
    m.limpSide = 0;
    m.healK = 0;
    m.healPh = 0;
    m.healedK = 0;
    m.healDx = 1;
    m.healDy = -0.35;
    m.healDz = 0;
    m.healKneelK = 0;
    m.healReach = 0.36;
    m.suppK = 0;
    m.covK = 0;
    m.exhK = 0;
    m.idleK = 0;
    m.breathPh = 0;
    m.pistolK = 0;
    m.knifeK = 0;
    m.drawK = 0;
    m.slashK = 0;
    m.slashU = 0;
    m.slashTargetPrev = -1;
    m.pttT = 9;
    m.pttCd = 0;
    m.pttHas = false;
    m.pttCode = -1;
    m.pttLabel = '';
    m.pttTtl = 0;
    m.prevDispW = -1;
    m.prevWIdx = -1;
    m.magOut = false;
    m.backShield = false;
    m.hpPrev = -1;
    m.armorPrev = -1;
    m.mzOk = false;
    m.gripOk = false;
    m.headOk = false;
    m.froll[0] = 0;
    m.froll[1] = 0;
    m.fsw[0] = 0;
    m.fsw[1] = 0;
    m.fswW[0] = 0;
    m.fswW[1] = 0;
    m.pelDrop = 0;
    m.proneDir = 0;
    m.brakeK = 0;
    m.brakeFwd = 1;
    m.brakeLat = 0;
    m.aFwdS = 0;
    m.aLatS = 0;
    m.tickX = 0;
    m.tickY = 0;
    m.tickLast = -1;
    m.tickAge = 0;
    m.tvx = 0;
    m.tvz = 0;
    m.tvxL = 0;
    m.tvzL = 0;
  }
  function resetAllMotion() {
    prevFlashMask = 0;
    prevPoppedFlashMask = 0;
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
  const matOpsDepth = castShadows ? trackMat(makeOpsDepthMaterial()) : null;
  function makeSkinned(geometry, material, skeleton) {
    const mesh = new THREE.SkinnedMesh(geometry, material);
    if (matOpsDepth && (geometry.attributes.aJoint || geometry.userData.unfilled)) mesh.customDepthMaterial = matOpsDepth;
    mesh.bind(skeleton, identity);
    mesh.frustumCulled = false; // the bind-pose bounds say nothing about the posed body
    mesh.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0.95, 0), 1.3); // for sorting only; three would pose every vertex to find it
    return mesh;
  }
  const pose = makePose();

  // ---- operator rigs
  const pool = [];
  for (let i = 0; i < MAX_OPS; i++) {
    const root = new THREE.Group();
    root.visible = false;

    const mat = rigMat(makeRigMaterial(PALETTE.teamBlue, 0.55, false, pbrTextures, sharedDetail, 1, liteGuns));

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
      uDropShadow: { value: castShadows ? 0.0 : 1.0 },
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
    const initVisor = visorGeom(0, 1, true);
    const skinGlass = makeSkinned(initVisor || visorGeom(1, 0, true), matVisor, skeleton);
    skinGlass.renderOrder = ORDER_BODY + 2;
    skinGlass.visible = Boolean(initVisor);
    skin.add(skinGlass);
    const sil = makeSkinned(skin.geometry, matSil[0], skeleton);
    sil.renderOrder = ORDER_SIL;
    root.add(sil);

    const weapon = new THREE.Mesh(weaponGeoms[0][1], dropWeaponMat);
    weapon.renderOrder = ORDER_BODY;
    weapon.scale.setScalar(WEAPON_SCALE);
    const magMesh = new THREE.Mesh(magGeoms[0][1], dropWeaponMat);
    magMesh.renderOrder = ORDER_BODY;
    magMesh.castShadow = false;
    weapon.add(magMesh);
    body.add(weapon);

    // Pre-allocated animated AK charging handle (attached ONLY when rigged T AK is equipped -> preserves ct_ar childCount === 1)
    const boltMesh = new THREE.Mesh(akBoltGeom, dropWeaponMat);
    boltMesh.renderOrder = ORDER_BODY;
    boltMesh.castShadow = false;
    boltMesh.visible = false;

    // Pooled gear children (zero recompiles, zero double-pistol/knife ghost, hidden on active draw)
    const holsterPistol = new THREE.Mesh(holsteredPistolGeoms[0], dropWeaponMat);
    holsterPistol.position.set(0.022, -0.142, 0.110);
    holsterPistol.renderOrder = ORDER_BODY;
    holsterPistol.castShadow = false;
    bones[B_THIGH_R].add(holsterPistol);

    const sheathKnife = new THREE.Mesh(sheathedKnifeGeoms[0], dropWeaponMat);
    sheathKnife.position.set(0.052, 0.052, -0.196);
    sheathKnife.rotation.set(0, 0, -0.22);
    sheathKnife.renderOrder = ORDER_BODY;
    sheathKnife.castShadow = false;
    bones[B_PELVIS].add(sheathKnife);

    const throwCanister = new THREE.Mesh(throwCanisterGeoms[0], dropWeaponMat);
    throwCanister.position.set(0.028, -FARM - 0.012, 0.006);
    throwCanister.rotation.set(0.15, 0, Math.PI / 2);
    throwCanister.renderOrder = ORDER_BODY;
    throwCanister.castShadow = false;
    throwCanister.visible = false;
    bones[B_FARM_R].add(throwCanister);

    const shieldGroup = new THREE.Group();
    shieldGroup.scale.setScalar(0.9);
    shieldGroup.visible = false;
    const shieldChassis = new THREE.Mesh(shieldChassisGeoms[0], matShieldChassis);
    shieldChassis.renderOrder = ORDER_BODY;
    const shieldPlate = new THREE.Mesh(shieldGlassGeoms[0], matShieldGlass);
    shieldPlate.renderOrder = 10;
    shieldGroup.add(shieldChassis, shieldPlate);
    body.add(shieldGroup);

    if (castShadows) {
      skin.castShadow = true;
      weapon.castShadow = true;
      shieldChassis.castShadow = true;
    }

    // Constant-pixel HUD bars (overlay layer, never post-processed)
    const hudU = {
      uViewport: hudViewport,
      uDpr: hudDpr,
      uHudScale: uHudScale,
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
      root, mat, decal, decalU, body, bones, skin, skinGlass, sil,
      weapon, magMesh, boltMesh, holsterPistol, sheathKnife, throwCanister,
      shieldGroup, shieldChassis, shieldPlate,
      hud, hudU,
      // radio bubbles (diorama3d.js) read rig.hudSprite.position.y as a world height
      hudSprite: hudTop,
      aid: -1, geomKey: -1, team: -1, dispW: -1, throwKindShown: 0,
      woundAid: -1, woundTick: -1, woundRev: -1,
    });
  }

  // ---- batched barrel spread wedges (1 shared dynamic draw call for all operators)
  const wedgeBatchPos = new Float32Array(MAX_OPS * 9);
  const wedgeBatchCol = new Float32Array(MAX_OPS * 9);
  const wedgeBatchGeom = trackGeom(new THREE.BufferGeometry());
  const wedgePosAttr = new THREE.BufferAttribute(wedgeBatchPos, 3);
  wedgePosAttr.setUsage(THREE.DynamicDrawUsage);
  const wedgeColAttr = new THREE.BufferAttribute(wedgeBatchCol, 3);
  wedgeColAttr.setUsage(THREE.DynamicDrawUsage);
  wedgeBatchGeom.setAttribute('position', wedgePosAttr);
  wedgeBatchGeom.setAttribute('color', wedgeColAttr);
  wedgeBatchGeom.setDrawRange(0, 0);
  const wedgeBatchMat = trackMat(new THREE.MeshBasicMaterial({
    color: 0xfff3d6,
    vertexColors: true,
    transparent: true,
    opacity: 0.12,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  }));
  const wedgeBatchMesh = new THREE.Mesh(wedgeBatchGeom, wedgeBatchMat);
  wedgeBatchMesh.frustumCulled = false;
  wedgeBatchMesh.visible = false;
  scene.add(wedgeBatchMesh);


  const woundLog = createWoundLog();
  const _woundMarks = makeWoundMarks();
  const clock = {
    sec: 0,
    lastTick: -1,
    lastCont: false,
    corpseBudget: 0,
    corpseRate: 1,
    corpseTickWall: -1,
    woundTick: -1,
    woundRev: 0,
  };
  function setWoundSource(src) {
    woundLog.load(src);
    clock.woundRev++;
  }
  // The skeleton of a soldier as last drawn, or null when they were not on screen: a fall starts from it.
  function liveBones(agentId) {
    for (const rig of pool) {
      if (rig.aid !== agentId || !rig.root.visible) continue;
      rig.root.updateMatrixWorld(true);
      return rig.bones;
    }
    return null;
  }
  const {
    corpses, clearEventHints, bufferKillEvent, findCorpse, getCorpseInfo, syncBloodAge, applyCorpseWounds,
    recordDowned, hitDirAt, resolveFallDir, poseCorpse, clearDowned, reconcileDowned,
  } = createCorpseSystem({
    scene, trackGeom, trackMat, MAX_DOWNED, ORDER_BODY, castShadows, isSolidTile, getMapSize,
    teamCol, bodyGeom, visorGeom, matDead,
    makeDeadMat: (t) => rigMat(makeRigMaterial(t === 1 ? PALETTE.teamBlue : PALETTE.teamRed, 0, true, pbrTextures, sharedDetail, t, liteGuns)),
    matVisor, stainGeom,
    makeSkeleton, makeSkinned, motion, resetAllMotion, clock, pose, liveBones, woundLog, woundMarks: _woundMarks,
  });


  // Shots: prefer frame.events 'shot' (carry the shooter id), else match tracers to the nearest
  // same-team operator within ~1 tile of the tracer origin.
  const shotThisTick = new Uint8Array(32);
  const blindFlashThisTick = new Uint8Array(32);
  const blindFlashBestD2 = new Float64Array(32);
  const rawById = new Array(32).fill(null);
  function indexRawAgents(frame) {
    rawById.fill(null);
    const rawAgents = (frame && frame.raw && Array.isArray(frame.raw.agents)) ? frame.raw.agents : null;
    if (!rawAgents) return;
    const nRawAgents = Number.isFinite(frame.raw.n_agents) ? Math.min(frame.raw.n_agents, rawAgents.length) : rawAgents.length;
    for (let i = 0; i < nRawAgents; i++) {
      const ra = rawAgents[i];
      if (!ra) continue;
      const rid = ra.id ?? i;
      if (rid >= 0 && rid < 32) rawById[rid] = ra;
    }
  }
  function triggerRecoil(m, weapon) {
    const w = clamp(weapon | 0, 0, 4);
    if (w === 4) return;
    if (m.recoilW === w && m.recoilT < (BURST_SPAN[w] ?? 0.19)) m.burstN = Math.min(6, m.burstN + 1);
    else m.burstN = 0;
    m.burstK = clamp(m.burstN / 5, 0, 1);
    m.recoilT = 0;
    m.recoilW = w;
    m.recoilAmp = RECOIL_AMP[w] * (1 + BURST_AMP[w] * m.burstK);
  }
  function processTick(frame, agents, nAgents, tickSpan = 0) {
    shotThisTick.fill(0);
    let usedEvents = false;
    const evs = frame.events;
    if (Array.isArray(evs)) {
      for (let i = 0; i < evs.length; i++) {
        const e = evs[i];
        if (!e || e.kind !== 'shot') continue;
        usedEvents = true;
        if ((e.weapon | 0) === 4) continue;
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
        if (!tr || tr.weapon === 4 || tr.hit_kind === 9 || tr.hit_kind === 10) continue;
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
    // Hits: HP/armor drops, shield HP drops, and utility throws since the previous tick
    for (let i = 0; i < nAgents; i++) {
      const ag = agents[i];
      const aid = ag.id ?? i;
      if (aid < 0 || aid >= 32) continue;
      const rawAg = rawById[aid] || ag;
      const m = motion[aid];
      const aliveNow = Boolean(ag.alive) && !ag.downed;
      let hitAng = NaN;
      let tookDmg = false;
      const curHp = rawAg.hp || 0;
      const curAr = rawAg.armor || 0;
      const hpDrop = m.hpPrev >= 0 ? Math.max(0, m.hpPrev - curHp) : 0;
      const arDrop = m.armorPrev >= 0 ? Math.max(0, m.armorPrev - curAr) : 0;
      const curShHp = rawAg.shield_hp ?? 0;
      const shieldShatter = m.shieldHpPrev > 0.5 && curShHp <= 0.5;
      if ((m.hpPrev >= 0 && (hpDrop > 0.5 || arDrop > 0.5)) || shieldShatter) {
        tookDmg = hpDrop > 0.5 || arDrop > 0.5;
        hitAng = hitDirAt(frame, ag.x, ag.y);
        const hitKind = Number.isNaN(hitAng) ? 0 : _hit.kind;
        classifyRigImpact(
          hpDrop,
          arDrop,
          curAr,
          Math.max(0, m.armorPrev),
          m.shieldHpPrev,
          curShHp,
          hitKind,
          _flImpact,
        );
        if (_flImpact.kind !== FLINCH_NONE) {
          const ang = Number.isNaN(hitAng) ? (ag.aim || 0) + Math.PI : hitAng;
          m.flinchT = 0;
          m.flKind = _flImpact.kind;
          m.flSev = _flImpact.severity;
          m.fdx = Math.cos(ang);
          m.fdz = Math.sin(ang);
          m.flSpin = wrapPi(ang - (ag.aim || 0)) >= 0 ? 1 : -1;
        }
      }
      // Helmet-dink ballistic head-whip: surviving target takes headshot (_hit.kind === 6) or loses helmet
      const lostHelmet = m.helmetPrev && !Boolean(ag.has_helmet);
      if (aliveNow && (lostHelmet || (tookDmg && _hit.kind === 6))) {
        m.dinkT = 0;
        const da = Number.isNaN(hitAng) ? hitDirAt(frame, ag.x, ag.y) : hitAng;
        if (!Number.isNaN(da)) {
          const rel = wrapPi(da - (ag.aim || 0));
          m.dinkDir = rel >= 0 ? 1 : -1;
        } else {
          m.dinkDir = (aid & 1) ? 1 : -1;
        }
      }
      // Utility throw: smoke count drop or action fallback
      const curSm = ag.smoke_ammo ?? ag.smokes ?? -1;
      if (m.smokesPrev >= 0 && curSm >= 0 && curSm < m.smokesPrev) {
        m.throwT = 0;
        m.throwKind = THROW_SMOKE;
      }
      if (ag.last_act === 3 && m.lastActPrev !== 3 && m.throwT > 0.35) {
        m.throwT = 0;
        m.throwKind = THROW_SMOKE;
      }
      // Shield impact flinch: shield_hp drop
      if (m.shieldHpPrev > 0 && (m.shieldHpPrev - curShHp) > 0.5) {
        m.shieldHitT = 0;
        const a = Number.isNaN(hitAng) ? hitDirAt(frame, ag.x, ag.y) : hitAng;
        const ang = Number.isNaN(a) ? (ag.aim || 0) + Math.PI : a;
        m.shDx = Math.cos(ang);
        m.shDz = Math.sin(ang);
      }
    }
    // Blast shockwave brace: nearby HE detonations (<= 7.0 m)
    if (Array.isArray(evs)) {
      for (let eIdx = 0; eIdx < evs.length; eIdx++) {
        const e = evs[eIdx];
        if (!e || e.kind !== 'he_detonate') continue;
        const ex = Number(e.x);
        const ez = Number(e.y);
        if (!Number.isFinite(ex) || !Number.isFinite(ez)) continue;
        for (let i = 0; i < nAgents; i++) {
          const ag = agents[i];
          if (!ag || !ag.alive || ag.downed) continue;
          const aid = ag.id ?? i;
          if (aid < 0 || aid >= 32) continue;
          const dx = ag.x - ex;
          const dz = ag.y - ez;
          const d = Math.hypot(dx, dz);
          if (d <= 7.0) {
            const m = motion[aid];
            const sev = clamp(1 - d / 7.0, 0.3, 1.0);
            if (m.blastT > 0.05 || sev > m.blastSev) {
              m.blastT = 0;
              m.blastSev = sev;
              if (d > 1e-4) {
                m.blastDx = dx / d;
                m.blastDz = dz / d;
              } else {
                m.blastDx = -Math.cos(ag.aim || 0);
                m.blastDz = -Math.sin(ag.aim || 0);
              }
            }
          }
        }
      }
    }
    // Utility throw: newly spawned unpopped flash / smoke canisters, plus blast brace & flash away-vector on newly popped flashes
    const flashes = frame.flashes || [];
    let curMask = 0;
    let curPoppedMask = 0;
    blindFlashThisTick.fill(0);
    blindFlashBestD2.fill(196.0);
    for (let idx = 0; idx < flashes.length; idx++) {
      const fl = flashes[idx];
      if (!fl) continue;
      const bit = 1 << ((fl.id ?? idx) & 31);
      if (fl.popped) {
        curPoppedMask |= bit;
        if ((prevPoppedFlashMask & bit) === 0) {
          const fx = Number(fl.x);
          const fz = Number(fl.y);
          const isFlashBang = fl.kind !== 'smoke' && fl.kind !== 'he';
          if (Number.isFinite(fx) && Number.isFinite(fz)) {
            for (let i = 0; i < nAgents; i++) {
              const ag = agents[i];
              if (!ag || !ag.alive || ag.downed) continue;
              const aid = ag.id ?? i;
              if (aid < 0 || aid >= 32) continue;
              const dx = ag.x - fx;
              const dz = ag.y - fz;
              const d = Math.hypot(dx, dz);
              const m = motion[aid];
              if (d <= 5.5) {
                const sev = clamp(1 - d / 5.5, 0.3, 1.0);
                if (m.blastT > 0.05 || sev > m.blastSev) {
                  m.blastT = 0;
                  m.blastSev = sev;
                  if (d > 1e-4) {
                    m.blastDx = dx / d;
                    m.blastDz = dz / d;
                  } else {
                    m.blastDx = -Math.cos(ag.aim || 0);
                    m.blastDz = -Math.sin(ag.aim || 0);
                  }
                }
              }
              if (isFlashBang && d <= 14.0) {
                const d2 = d * d;
                if (!blindFlashThisTick[aid] || d2 < blindFlashBestD2[aid]) {
                  blindFlashThisTick[aid] = 1;
                  blindFlashBestD2[aid] = d2;
                  if (d > 1e-4) {
                    m.blindFx = dx / d;
                    m.blindFz = dz / d;
                  } else {
                    m.blindFx = -Math.cos(ag.aim || 0);
                    m.blindFz = -Math.sin(ag.aim || 0);
                  }
                  m.blindSpin = wrapPi(Math.atan2(fz - ag.y, fx - ag.x) - (ag.aim || 0)) >= 0 ? 1 : -1;
                }
              }
            }
          }
        }
        continue;
      }
      curMask |= bit;
      if ((prevFlashMask & bit) === 0) {
        let bestScore = 1.96;
        let bestId = -1;
        for (let i = 0; i < nAgents; i++) {
          const ag = agents[i];
          if (!ag.alive || ag.downed) continue;
          if (fl.team !== undefined && (ag.team || 0) !== (fl.team || 0)) continue;
          const dx = ag.x - fl.x;
          const dy = ag.y - fl.y;
          const d2 = dx * dx + dy * dy;
          if (d2 >= 1.96) continue;
          const score = d2 * (ag.last_act === 3 ? 0.35 : 1.0);
          if (score < bestScore) {
            bestScore = score;
            bestId = ag.id ?? i;
          }
        }
        if (bestId >= 0 && bestId < 32) {
          motion[bestId].throwT = 0;
          motion[bestId].throwKind = classifyThrowKind(fl.kind);
        }
      }
    }
    prevFlashMask = curMask;
    prevPoppedFlashMask = curPoppedMask;
    // Detect flash-blind onset & recovery transitions on alive operators
    for (let i = 0; i < nAgents; i++) {
      const ag = agents[i];
      if (!ag || !ag.alive || ag.downed) continue;
      const aid = ag.id ?? i;
      if (aid < 0 || aid >= 32) continue;
      const m = motion[aid];
      const blindNow = (ag.blind_ticks || 0) > 0;
      const blindPeakNow = clamp((ag.blind_ticks || 0) / 40, 0, 1);
      if (!m.blindPrev && blindNow) {
        m.blindOnsetT = 0;
        m.blindPeak = blindPeakNow;
        if (!blindFlashThisTick[aid]) {
          const aim = ag.aim || 0;
          m.blindFx = -Math.cos(aim);
          m.blindFz = -Math.sin(aim);
          m.blindSpin = (aid & 1) ? 1 : -1;
        }
      } else if (blindNow) {
        if (blindPeakNow > m.blindPeak) m.blindPeak = blindPeakNow;
      } else if (m.blindPrev && !blindNow) {
        if (m.blindPeak >= 0.40) {
          m.blindRecT = 0;
        } else {
          m.blindRecT = 9;
          m.blindPeak = 0;
        }
      }
    }
    // Shield impact flinch (hit_kind === 7) and helmet-dink headshot tracer (hit_kind === 6)
    const trsAll = frame.tracers || [];
    for (let t = 0; t < trsAll.length; t++) {
      const tr = trsAll[t];
      if (!tr || (tr.hit_kind !== 7 && tr.hit_kind !== 6)) continue;
      const isShieldHit = tr.hit_kind === 7;
      let best = isShieldHit ? 1.96 : 2.56;
      let bestId = -1;
      for (let i = 0; i < nAgents; i++) {
        const ag = agents[i];
        if (!ag.alive || ag.downed) continue;
        if (isShieldHit && !ag.shield_up) continue;
        const dx = ag.x - tr.x1;
        const dy = ag.y - tr.y1;
        const d2 = dx * dx + dy * dy;
        if (d2 < best) { best = d2; bestId = ag.id ?? i; }
      }
      if (bestId >= 0 && bestId < 32) {
        const m = motion[bestId];
        const ang = Math.atan2(tr.y1 - tr.y0, tr.x1 - tr.x0);
        if (isShieldHit) {
          m.shieldHitT = 0;
          m.shDx = Math.cos(ang);
          m.shDz = Math.sin(ang);
        } else {
          m.dinkT = 0;
          const rel = wrapPi(ang - (m.torsoYaw || 0));
          m.dinkDir = rel >= 0 ? 1 : -1;
        }
      }
    }
    // Edge-triggered shoulder-PTT radio-key onset on active radio_callouts (never held across ttl decay).
    // Decay cooldown on sim ticks for all slots so fog-hidden operators do not stall cooldown recovery.
    if (tickSpan > 0) {
      for (let aid = 0; aid < 32; aid++) {
        const m = motion[aid];
        if (m.pttCd > 0) {
          const nextCd = m.pttCd - tickSpan;
          m.pttCd = nextCd > 1e-6 ? nextCd : 0;
        }
      }
    }
    collectPttCallouts(frame, _pttEntry);
    _pttSeen.fill(0);
    for (let i = 0; i < nAgents; i++) {
      const ag = agents[i];
      if (!ag || !ag.alive || ag.downed) continue;
      const aid = ag.id ?? i;
      if (aid < 0 || aid >= 32) continue;
      _pttSeen[aid] = 1;
      const m = motion[aid];
      // Clear stale unshown pttT left by fog-hidden/dead slots so post-cooldown onset is not blocked.
      if (!m.init && m.pttCd <= 0 && m.pttT < PTT_DUR) m.pttT = 9;
      stepPttState(m, _pttEntry[aid], true);
    }
    for (let aid = 0; aid < 32; aid++) {
      if (!_pttSeen[aid] && motion[aid].pttHas) stepPttState(motion[aid], null, false);
    }
  }

  /**
   * Per-frame bookkeeping that must run before anything reads corpses: tick continuity,
   * shot/hit detection, corpse creation (falls animate only on a live alive->dead step).
   */
  function beginFrame(frame, agents, nAgents, tick, agentByIdSlot, doReconcile, nowSec, isReplay = false, isPaused = false, liveBuf = null) {
    clock.sec = nowSec;
    clock.woundTick = tick;
    const newTick = tick !== clock.lastTick;
    const cont = clock.lastTick >= 0 && tick >= clock.lastTick && tick - clock.lastTick <= 4;
    if (doReconcile) reconcileDowned(agentByIdSlot);
    if (woundLog.step(frame, agents, nAgents, tick, liveBuf)) {
      clock.woundRev++;
    }
    indexRawAgents(frame);
    if (newTick) {
      if (!cont) {
        const isForwardJump = clock.lastTick >= 0 && tick > clock.lastTick;
        const skipSec = isForwardJump ? (tick - clock.lastTick) / 20 : 0;
        // Never orphan active in-flight corpses upright across tick jumps, high-speed skips, or rewinds:
        // advance by skipped sim time on forward jumps, or snap settled on rewind/seek.
        // Blood age stays bound to deathTick across both forward skips and rewinds (including already-done corpses).
        for (let i = 0; i < MAX_DOWNED; i++) {
          const s = corpses[i];
          if (!s.active) continue;
          if (isForwardJump) {
            if (s.done) {
              applyCorpseWounds(s, tick);
              continue;
            }
            s.simAge += skipSec;
          } else {
            s.animate = false;
            s.simAge = 4.0;
            s.done = false;
          }
          syncBloodAge(s, tick);
          poseCorpse(s);
        }
        prevFlashMask = 0;
        clock.corpseBudget = 0;
        clock.corpseRate = 1;
        clock.corpseTickWall = nowSec;
        clearEventHints();
        resetAllMotion();
        collectPttCallouts(frame, _pttEntry);
        for (let i = 0; i < nAgents; i++) {
          const ag = agents[i];
          if (!ag || !ag.alive || ag.downed) continue;
          const aid = ag.id ?? i;
          if (aid < 0 || aid >= 32) continue;
          stepPttState(motion[aid], _pttEntry[aid], false);
        }
        const flsInit = frame && frame.flashes;
        if (Array.isArray(flsInit)) {
          let initPop = 0;
          for (let i = 0; i < flsInit.length; i++) {
            if (flsInit[i] && flsInit[i].popped) initPop |= 1 << ((flsInit[i].id ?? i) & 31);
          }
          prevPoppedFlashMask = initPop;
        }
      } else {
        const step = tick - clock.lastTick;
        const tickSpan = step > 0 ? step / 20 : 0;
        if (step > 0) {
          if (clock.corpseTickWall >= 0) {
            const wallGap = nowSec - clock.corpseTickWall;
            clock.corpseRate = (wallGap > 1e-3 && wallGap < 0.65)
              ? clamp(tickSpan / wallGap, 0.15, 4)
              : 1;
          } else {
            clock.corpseRate = 1;
          }
          clock.corpseTickWall = nowSec;
          clock.corpseBudget = Math.min(0.25, clock.corpseBudget + tickSpan);
        }
        processTick(frame, agents, nAgents, tickSpan);
        for (let i = 0; i < MAX_DOWNED; i++) {
          const s = corpses[i];
          if (s.active && !s.done) syncBloodAge(s, tick);
        }
      }
    }
    for (let i = 0; i < MAX_DOWNED; i++) {
      if (corpses[i].active && corpses[i].pendingDir) {
        resolveFallDir(corpses[i], frame, corpses[i].group.position.x, corpses[i].group.position.z);
      }
    }
    const pausedScrub = Boolean(isReplay && isPaused);
    for (let i = 0; i < nAgents; i++) {
      const ag = agents[i];
      const aid = ag.id ?? i;
      if (aid < 0 || aid >= 32) continue;
      const rawAg = rawById[aid] || ag;
      const m = motion[aid];
      const alive = Boolean(ag.alive) && !ag.downed;
      const agW = (ag.weapon === 0 || ag.weapon === 1 || ag.weapon === 2 || ag.weapon === 3 || ag.weapon === 4) ? ag.weapon : -1;
      if (alive) {
        m.team = ag.team || 0;
        m.role = ag.role ?? 1;
        m.weapon = agW >= 0 ? agW : (ag.role ?? 1);
        m.helmet = Boolean(ag.has_helmet);
        const shDrawn = (m.init && m.shieldK > 0.05) || Boolean(ag.shield_up);
        m.backShield = Boolean(m.role === 0 && !shDrawn && (rawAg.shield_hp ?? 1) > 0);
      } else if (!findCorpse(aid)) {
        if (!m.alivePrev && m.hpPrev < 0) {
          m.team = ag.team || 0;
          m.role = ag.role ?? m.role;
          if (agW >= 0) m.weapon = agW;
          m.helmet = Boolean(ag.has_helmet);
          m.backShield = Boolean(m.role === 0 && !Boolean(ag.shield_up) && (rawAg.shield_hp ?? 1) > 0);
        }
        const knownDeath = Boolean(newTick && cont && m.alivePrev);
        recordDowned(aid, ag.x, ag.y, ag.aim || 0, ag.team || 0, knownDeath && !pausedScrub, frame, knownDeath, tick);
      }
    }
    if (newTick) {
      for (let i = 0; i < nAgents; i++) {
        const ag = agents[i];
        const aid = ag.id ?? i;
        if (aid < 0 || aid >= 32) continue;
        const rawAg = rawById[aid] || ag;
        const m = motion[aid];
        const aliveNow = Boolean(ag.alive) && !ag.downed;
        m.alivePrev = aliveNow;
        m.blindPrev = aliveNow && (ag.blind_ticks || 0) > 0;
        m.hpPrev = rawAg.hp || 0;
        m.armorPrev = rawAg.armor || 0;
        m.smokesPrev = ag.smoke_ammo ?? ag.smokes ?? -1;
        m.lastActPrev = ag.last_act || 0;
        m.shieldHpPrev = rawAg.shield_hp ?? -1;
        m.helmetPrev = Boolean(ag.has_helmet);
      }
      clock.lastTick = tick;
      clock.lastCont = cont;
    }
    rawById.fill(null);
  }

  // ---- vision cones
  const conePool = [];
  for (let i = 0; i < MAX_CONES; i++) {
    const positions = new Float32Array(MAX_RAYS * 9);
    const ts = new Float32Array(MAX_RAYS * 6);
    for (let r = 0; r < MAX_RAYS; r++) {
      ts[r * 6] = 0; ts[r * 6 + 1] = 0;
      ts[r * 6 + 2] = 1; ts[r * 6 + 3] = 0;
      ts[r * 6 + 4] = 1; ts[r * 6 + 5] = 0;
    }
    const geom = trackGeom(new THREE.BufferGeometry());
    const posAttr = new THREE.BufferAttribute(positions, 3);
    posAttr.setUsage(THREE.DynamicDrawUsage);
    const tAttr = new THREE.BufferAttribute(ts, 2);
    tAttr.setUsage(THREE.DynamicDrawUsage);
    geom.setAttribute('position', posAttr);
    geom.setAttribute('aT', tAttr);
    geom.setDrawRange(0, 0);
    const u = {
      uColor: { value: new THREE.Color() },
      uOrigin: { value: new THREE.Vector2() },
      uRange: { value: 200 },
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
    conePool.push({ mesh, geom, posAttr, positions, tAttr, ts, u });
  }

  function updateCone(slot, ag, fovDeg, visRange, isXray) {
    const rays = ag.rays;
    const ox = ag.x;
    const oz = ag.y;
    const pos = slot.positions;
    const ts = slot.ts;
    let tri = 0;
    let ptr = 0;
    let tptr = 0;
    if (rays && rays.length >= 2) {
      const count = Math.min(rays.length - 1, MAX_RAYS);
      const invCount = count > 0 ? 2 / count : 0;
      for (let r = 0; r < count; r++) {
        const r0 = rays[r];
        const r1 = rays[r + 1];
        pos[ptr++] = ox; pos[ptr++] = 0; pos[ptr++] = oz;
        pos[ptr++] = r0[0]; pos[ptr++] = 0; pos[ptr++] = r0[1];
        pos[ptr++] = r1[0]; pos[ptr++] = 0; pos[ptr++] = r1[1];
        ts[tptr++] = 0; ts[tptr++] = 0;
        ts[tptr++] = 1; ts[tptr++] = r * invCount - 1;
        ts[tptr++] = 1; ts[tptr++] = (r + 1) * invCount - 1;
      }
      tri = count;
    } else {
      const segs = 16;
      const invSegs = 2 / segs;
      const fov = (fovDeg || 100) + (ag.role === 2 ? 20 : 0);
      const half = (fov * Math.PI) / 360;
      const range = visRange || 200;
      for (let s = 0; s < segs; s++) {
        const a0 = ag.aim - half + (2 * half * s) / segs;
        const a1 = ag.aim - half + (2 * half * (s + 1)) / segs;
        pos[ptr++] = ox; pos[ptr++] = 0; pos[ptr++] = oz;
        pos[ptr++] = ox + Math.cos(a0) * range; pos[ptr++] = 0; pos[ptr++] = oz + Math.sin(a0) * range;
        pos[ptr++] = ox + Math.cos(a1) * range; pos[ptr++] = 0; pos[ptr++] = oz + Math.sin(a1) * range;
        ts[tptr++] = 0; ts[tptr++] = 0;
        ts[tptr++] = 1; ts[tptr++] = s * invSegs - 1;
        ts[tptr++] = 1; ts[tptr++] = (s + 1) * invSegs - 1;
      }
      tri = segs;
    }
    slot.posAttr.needsUpdate = true;
    slot.tAttr.needsUpdate = true;
    slot.geom.setDrawRange(0, tri * 3);
    const t = ag.team === 1 ? 1 : 0;
    slot.u.uColor.value.copy(teamCol[t]);
    slot.u.uOrigin.value.set(ox, oz);
    slot.u.uRange.value = visRange || 200;
    slot.u.uStrength.value = isXray ? CONE_STRENGTH_XRAY : CONE_STRENGTH;
    slot.mesh.visible = tri > 0;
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
    clock.sec = nowSec;
    renderer.getDrawingBufferSize(_vp);
    hudViewport.value.copy(_vp);
    hudDpr.value = renderer.getPixelRatio();
    uHudScale.value = clamp((_vp.x / Math.max(1, hudDpr.value)) / 900, 0.62, 1.0);
    // css px per world unit of HEIGHT (ortho, camera pitched 48 deg: vertical shrinks by cos)
    const cssH = _vp.y / Math.max(1e-3, hudDpr.value);
    const pxPerUnit = cssH * camera.zoom / Math.max(1e-3, camera.top - camera.bottom);
    const pxPerUnitY = pxPerUnit * Math.cos(48 * Math.PI / 180);
    // Fade micro-normal amplitude smoothly with pixels-per-meter to prevent 2.5D ortho shimmer
    sharedDetail.value = camera.isOrthographicCamera ? clamp((pxPerUnit - 14) / 22, 0, 1) : 1.0;
    const useFar = Boolean(camera.isOrthographicCamera && pxPerUnit < 32); // a gun is under 35 px long
    const heldGeoms = useFar ? farWeaponGeoms : weaponGeoms;
    const activeMagGeoms = useFar ? farMagGeoms : magGeoms;
    const activeAkBoltGeom = useFar ? farAkBoltGeom : akBoltGeom;
    const activePistolSlideGeoms = useFar ? farPistolSlideGeoms : pistolSlideGeoms;
    // radio bubble: centre at +1.25 world, 1.35 world units tall (screen-facing sprite)
    const hudLiftWorld = Math.max(0, (HUD_TOP_PX * uHudScale.value + 2 + 0.6 * pxPerUnit) / Math.max(1e-3, pxPerUnitY) - 1.25);

    // Is there an enemy this soldier could shoot soon: near, roughly ahead, no wall between, and shown in this view?
    const facesEnemy = (ag, aim) => {
      for (let j = 0; j < nAgents; j++) {
        const e = agents[j];
        if (!e || !e.alive || e.downed || e.team === ag.team) continue;
        const dx = e.x - ag.x;
        const dz = e.y - ag.y;
        const d = Math.hypot(dx, dz);
        if (d > ALERT_RANGE || (d > 2 && Math.abs(wrapPi(Math.atan2(dz, dx) - aim)) > ALERT_ANGLE)) continue;
        if (!isVisibleInView(e.x, e.y, e.team, e)) continue;
        let clear = true;
        for (let s = 0.4; s < d && clear; s += 0.4) clear = !isSolidTile(ag.x + (dx * s) / d, ag.y + (dz * s) / d);
        if (clear) return true;
      }
      return false;
    };

    let humanAgent = null;
    let coneUsed = 0;
    let wedgeCount = 0;
    const P = pose;
    // Sim-time step shared by flinch/blast choreography and corpses (freezes cleanly on pause, scales in slow-mo).
    // During an unpaused round-end hold (frame.done && !paused), sim ticks stop arriving for 1.6-2.2 s:
    // keep stepping in-flight falls and blood seep at the playback rate so winning-kill corpses never freeze upright.
    const dtClamped = clamp(dt || 0, 0, 0.1);
    const isPaused = c.paused === true || Boolean(frame && frame.paused);
    const roundDoneHold = Boolean(frame && frame.done) && !isPaused;
    let simStep = clock.corpseBudget > 0 ? Math.min(clock.corpseBudget, dtClamped * clock.corpseRate) : 0;
    clock.corpseBudget = Math.max(0, clock.corpseBudget - simStep);
    if (roundDoneHold) {
      const settleStep = dtClamped * clamp(clock.corpseRate, 0.35, 2.0);
      if (simStep < settleStep) simStep = settleStep;
    }
    // Freeze completely while paused on the same tick (simStep===0), while allowing paused Step-Fwd
    // replay ticks (which refill corpseBudget by step/20) to advance rig smoothers accurately.
    const rigDt = isPaused ? simStep : dt;
    const fxStep = isPaused ? simStep : ((clock.corpseTickWall < 0 || clock.lastTick < 0) ? dt : simStep);
    const kFast = 1 - Math.exp(-18 * rigDt);
    const kMed = 1 - Math.exp(-10 * rigDt);
    const kSlow = 1 - Math.exp(-7 * rigDt);
    const kRollUp = 1 - Math.exp(-50 * rigDt);
    const kDropDn = 1 - Math.exp(-42 * rigDt);
    const kGunUp = 1 - Math.exp(-14 * rigDt);
    const kGunDown = 1 - Math.exp(-5 * rigDt);
    const kSwingIn = 1 - Math.exp(-90 * rigDt);
    const kDraw = 1 - Math.exp(-24 * rigDt);
    const kSlash = 1 - Math.exp(-26 * rigDt);
    const kSlashU = 1 - Math.exp(-32 * rigDt);
    const kIdleIn = 1 - Math.exp(-rigDt / IDLE_IN_TAU);
    const kIdleOut = 1 - Math.exp(-rigDt / IDLE_OUT_TAU);
    // Gait/crawl keep wall-time speed parity across slow-mo/fast-forward (m.vx/vz are per wall sec) while freezing on pause
    const gaitDt = isPaused ? simStep : dt;
    const kGaitFast = 1 - Math.exp(-18 * gaitDt);
    _agById.fill(null);
    _healerByPatient.fill(-1);
    for (let i = 0; i < nAgents; i++) {
      const a = agents[i];
      const id = a && (a.id ?? i);
      if (id >= 0 && id < 32) _agById[id] = a;
    }
    for (let i = 0; i < nAgents; i++) {
      const a = agents[i];
      if (!a || !a.alive || a.downed) continue;
      const id = a.id ?? i;
      if (id < 0 || id >= 32) continue;
      const tId = a.healing_target ?? -1;
      if (tId >= 0 && tId < 32 && tId !== id && isVisibleInView(a.x, a.y, a.team, a)) {
        const tgt = _agById[tId];
        if (tgt && tgt.alive && !tgt.downed && (tgt.team === 1 ? 1 : 0) === (a.team === 1 ? 1 : 0)) {
          _healerByPatient[tId] = id;
        }
      }
    }

    indexRawAgents(frame);
    for (let i = 0; i < MAX_OPS; i++) {
      const rig = pool[i];
      if (i >= nAgents) {
        rig.root.visible = false;
        continue;
      }
      const ag = agents[i];
      const alive = Boolean(ag.alive) && !ag.downed;
      if (!alive || !isVisibleInView(ag.x, ag.y, ag.team, ag)) {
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
      const role = clamp((ag.role ?? 1) | 0, 0, 2);
      const wIdx = (ag.weapon === 0 || ag.weapon === 1 || ag.weapon === 2 || ag.weapon === 3 || ag.weapon === 4) ? ag.weapon : role;
      const meleeAnim = (ag.melee_anim || 0) > 0 ? ag.melee_anim : 0;
      const drawCd = (ag.draw_cd || 0) > 0 ? ag.draw_cd : 0;
      const dispW = (meleeAnim > 0 || (m.init && Math.hypot(ag.x - m.x, ag.y - m.y) <= 2.5 && m.slashK > 0.25 && wIdx !== 4)) ? 4 : wIdx;
      const helmet = Boolean(ag.has_helmet);
      const shieldUp = Boolean(ag.shield_up);
      const aim = ag.aim || 0;
      // `prone` is the sim's effective state; during a posture shift the body is on its way to the other one
      const wantProne = Boolean(ag.prone) !== Boolean(ag.posture_shift);

      rig.weapon.geometry = heldGeoms[team][dispW];
      if (rig.team !== team || rig.dispW !== dispW || rig.useFar !== useFar) {
        const mg = activeMagGeoms[team][dispW];
        if (mg) {
          rig.magMesh.geometry = mg;
          rig.magMesh.visible = true;
        } else {
          rig.magMesh.visible = false;
        }
        if (team === 0 && dispW === 1) {
          rig.boltMesh.geometry = activeAkBoltGeom;
          rig.weapon.add(rig.boltMesh);
          rig.boltMesh.visible = true;
        } else if (dispW === 3) {
          rig.boltMesh.geometry = activePistolSlideGeoms[team];
          rig.weapon.add(rig.boltMesh);
          rig.boltMesh.visible = true;
        } else {
          rig.weapon.remove(rig.boltMesh);
          rig.boltMesh.visible = false;
        }
        rig.boltMesh.position.set(0, 0, 0);
        rig.dispW = dispW;
        rig.useFar = useFar;
      }
      if (rig.team !== team) {
        rig.team = team;
        rig.holsterPistol.geometry = holsteredPistolGeoms[team];
        rig.sheathKnife.geometry = sheathedKnifeGeoms[team];
        rig.mat.userData.u.uRim.value.copy(teamCol[team]).multiplyScalar(RIM_GAIN);
        rig.mat.userData.u.uTeamId.value = team;
        rig.sil.material = matSil[team];
        rig.shieldChassis.geometry = shieldChassisGeoms[team];
        rig.shieldPlate.geometry = shieldGlassGeoms[team];
        rig.decalU.uTeam.value.copy(teamCol[team]).multiplyScalar(1.1);
        rig.decalU.uDashed.value = 1 - team;
        rig.hudU.uTeam.value.copy(teamCol[team]);
      }
      rig.holsterPistol.visible = dispW !== 3;
      rig.sheathKnife.visible = dispW !== 4;

      // ---- motion state (renderer-side, from displayed positions)
      if (rig.aid !== aid) {
        rig.aid = aid;
        m.init = false;
      }
      const drawRem = drawCd > 0 ? clamp(drawCd / DRAW_TICKS[wIdx], 0, 1) : 0;
      const slashTargetK = meleeAnim > 0 ? 1 : 0;
      const slashTargetU = meleeAnim > 0 ? clamp(1 - meleeAnim / MELEE_TICKS, 0, 1) : 1;
      const jump = m.init ? Math.hypot(ag.x - m.x, ag.y - m.y) : 0;
      const fresh = !m.init || jump > 2.5;
      if (fresh) {
        m.init = true;
        m.x = ag.x; m.y = ag.y; m.vx = 0; m.vz = 0; m.vxS = 0; m.vzS = 0; m.vxL = 0; m.vzL = 0; m.speed = 0;
        m.fvx.fill(0); m.fvy.fill(0); m.fvz.fill(0);
        m.torsoYaw = aim; m.legYaw = aim; m.turnRate = 0;
        m.crouchK = ag.crouched ? 1 : 0;
        // Start from the posture the operator is in, not the one it is shifting to, so one first
        // seen mid-dive or mid-get-up (fog reveal, replay seek) still plays the rest of the move.
        m.proneK = ag.prone ? 1 : 0;
        m.proneDir = (wantProne && !ag.vaulting) ? 1 : (ag.prone ? -1 : 0);
        m.moveK = 0; m.sprintK = 0; m.runK = 0; m.runLean = 0; m.carryK = 0; m.readyK = 0; m.lookedAt = -1;
        m.leanK = clamp(ag.lean || 0, -1, 1);
        m.brakeK = 0; m.brakeFwd = 1; m.brakeLat = 0; m.aFwdS = 0; m.aLatS = 0;
        m.tickX = ag.x; m.tickY = ag.y; m.tickLast = (frame.tick | 0); m.tickAge = 0;
        m.tvx = 0; m.tvz = 0; m.tvxL = 0; m.tvzL = 0;
        m.vaultP = 0; m.reloadK = 0; m.shieldK = shieldUp ? 1 : 0; m.blindK = 0;
        m.workK = 0; m.workKind = WORK_NONE; m.workProg = 0; m.workPh = 0;
        m.throwT = 9; m.throwKind = THROW_SMOKE; m.shieldHitT = 9; m.shDx = 1; m.shDz = 0;
        m.blindPrev = (ag.blind_ticks || 0) > 0; m.blindOnsetT = 9; m.blindRecT = 9;
        m.blindPeak = clamp((ag.blind_ticks || 0) / 40, 0, 1);
        m.blindFx = -Math.cos(aim); m.blindFz = -Math.sin(aim); m.blindSpin = (aid & 1) ? 1 : -1;
        m.blindPh = (aid * 1.3) % TAU;
        m.flinchT = 9; m.flKind = 0; m.flSev = 0; m.flSpin = 1;
        m.blastT = 9; m.blastDx = 0; m.blastDz = 0; m.blastSev = 0;
        m.dinkT = 9; m.dinkDir = 1; m.helmetPrev = helmet;
        m.vaultPrev = 0; m.landT = 9;
        m.evKind = 0; m.evU = 0; m.evPrevT = 0;
        m.recoilW = wIdx; m.burstN = 0; m.burstK = 0; m.backW = 0; m.strideSign = 1; m.hurtK = 0; m.healK = 0; m.healPh = 0; m.healedK = 0; m.healDx = 1; m.healDy = -0.35; m.healDz = 0; m.suppK = 0; m.covK = 0; m.exhK = 0; m.idleK = 0;
        m.pistolK = wIdx === 3 ? 1 : 0;
        m.knifeK = wIdx === 4 ? 1 : 0;
        m.drawK = drawRem;
        m.prevDispW = dispW;
        m.prevWIdx = wIdx;
        const frProg = clamp(ag.reload_frac ?? ag.reload_prog ?? 0, 0, 1);
        m.magOut = (dispW === 1 || dispW === 2 || dispW === 3)
          && Boolean(ag.reloading || frProg > 0.005)
          && frProg >= 0.28 && frProg < 0.64;
        m.slashK = slashTargetK;
        m.slashU = meleeAnim > 0 ? slashTargetU : 0;
        m.slashTargetPrev = meleeAnim > 0 ? slashTargetU : -1;
        // Preserve a gesture just triggered on this tick (e.g., fog reveal on the exact onset tick).
        if (!(m.pttT === 0 && m.pttCd >= PTT_COOLDOWN)) m.pttT = 9;
        m.breathPh = (nowSec * 1.9 + aid * 1.7) % TAU;
        m.gph = (aid * 0.37) % 1; m.crawlPh = 0;
        m.froll[0] = 0; m.froll[1] = 0; m.fsw[0] = 0; m.fsw[1] = 0; m.fswW[0] = 0; m.fswW[1] = 0; m.pelDrop = 0;
        m.hpLag = clamp((ag.hp || 0) / Math.max(1, ag.max_hp || 100), 0, 1);
        m.armorLag = (ag.max_armor || 0) > 0 ? clamp((ag.armor || 0) / ag.max_armor, 0, 1) : 0;
        m.lagHold = 0;
      }
      const curWoundTick = clock.woundTick >= 0 ? clock.woundTick : (frame.tick | 0);
      if (fresh || rig.woundAid !== aid || rig.woundTick !== curWoundTick || rig.woundRev !== clock.woundRev) {
        woundLog.select(aid, curWoundTick, _woundMarks);
        applyWoundMarks(rig.mat.userData.u, _woundMarks);
        m.limpSide = _woundMarks.limpSide;
        rig.woundAid = aid;
        rig.woundTick = curWoundTick;
        rig.woundRev = clock.woundRev;
      }
      const dxp = ag.x - m.x;
      const dzp = ag.y - m.y;
      m.x = ag.x;
      m.y = ag.y;
      if (!isPaused) {
        const kS = 1 - Math.exp(-dt / 0.13);
        const kL = 1 - Math.exp(-dt / 0.22);
        const invDt = dt > 1e-5 ? 1 / dt : 0;
        m.vxS += (dxp * invDt - m.vxS) * kS;
        m.vzS += (dzp * invDt - m.vzS) * kS;
        m.vxL += (m.vxS - m.vxL) * kL;
        m.vzL += (m.vzS - m.vzL) * kL;
        m.vx = m.vxS;
        m.vz = m.vzS;
        m.speed = Math.hypot(m.vx, m.vz);
      }
      const sp = m.speed;
      // Tick-boundary velocity estimator for braking: immune to 20 Hz stepped-replay sawtooth ripples
      const curTick = frame.tick | 0;
      if (curTick > m.tickLast) {
        const dTicks = curTick - m.tickLast;
        if (dTicks <= 4) {
          const dtT = dTicks * 0.05;
          const ivx = (ag.x - m.tickX) / dtT;
          const ivz = (ag.y - m.tickY) / dtT;
          const kTS = 1 - Math.exp(-dtT / 0.06);
          const kTL = 1 - Math.exp(-dtT / 0.24);
          m.tvx += (ivx - m.tvx) * kTS;
          m.tvz += (ivz - m.tvz) * kTS;
          m.tvxL += (m.tvx - m.tvxL) * kTL;
          m.tvzL += (m.tvz - m.tvzL) * kTL;
        } else {
          m.tvx = 0; m.tvz = 0; m.tvxL = 0; m.tvzL = 0;
        }
        m.tickX = ag.x;
        m.tickY = ag.y;
        m.tickLast = curTick;
        m.tickAge = 0;
      } else if (curTick < m.tickLast) {
        m.tickX = ag.x; m.tickY = ag.y; m.tickLast = curTick; m.tickAge = 0;
        m.tvx = 0; m.tvz = 0; m.tvxL = 0; m.tvzL = 0; m.brakeK = 0; m.aFwdS = 0; m.aLatS = 0;
      } else {
        m.tickAge += rigDt;
      }

      // Torso follows aim; legs follow movement (clamped relative to torso, backpedal aware)
      const prevTorso = m.torsoYaw;
      m.torsoYaw = approachAngle(m.torsoYaw, aim, kFast);
      const tr = rigDt > 1e-5 ? wrapPi(m.torsoYaw - prevTorso) / rigDt : 0;
      m.turnRate += (tr - m.turnRate) * kMed;
      let legTarget = m.torsoYaw;
      if (sp > 0.35) {
        const moveAng = Math.atan2(m.vz, m.vx);
        let rel = wrapPi(moveAng - m.torsoYaw);
        const absRel = Math.abs(rel);
        // Hysteresis prevents abrupt flip/pop when strafing near 112 deg
        if (m.strideSign >= 0 && absRel > 2.08) m.strideSign = -1;
        else if (m.strideSign < 0 && absRel < 1.82) m.strideSign = 1;
        if (m.strideSign < 0) rel = wrapPi(rel + Math.PI);
        legTarget = m.torsoYaw + clamp(rel, -1.15, 1.15);
      } else {
        m.strideSign = 1;
      }
      m.backW += ((m.strideSign < 0 ? 1 : 0) - m.backW) * kMed;
      if (m.backW < 1e-4 && m.strideSign >= 0) m.backW = 0;
      m.legYaw = approachAngle(m.legYaw, legTarget, kMed);

      // Pose blends (including B10 channeling kneel when calm & shield-down inside an active site;
      // #269: prone, posture-shifting, and diving operators never channel)
      let inSiteChan = false;
      let curWorkKind = WORK_NONE;
      let curWorkProg = 0;
      const armedSite = frame.armed_site === 1 ? 1 : frame.armed_site === 2 ? 2 : frame.site_a_armed ? 1 : frame.site_b_armed ? 2 : 0;
      const fuseTotal = (Number.isFinite(frame.plant_fuse_ticks) && frame.plant_fuse_ticks > 0) ? frame.plant_fuse_ticks : 240;
      const fuseUrg = armedSite > 0 ? clamp(1 - (frame.fuse_remaining || 0) / fuseTotal, 0, 1) : 0;
      const isDiving = (ag.evade_ticks | 0) > 0 && (ag.evade_kind | 0) === EV_DIVE;
      if (!ag.vaulting && !ag.prone && !ag.posture_shift && !isDiving && !shieldUp && ag.last_act !== 1 && ag.last_act !== 2 && sp <= 2.05) {
        const sa = frame.site_a;
        const sb = frame.site_b;
        const inA = sa && Math.hypot(ag.x - sa[0], ag.y - sa[1]) <= (sa[2] || 3.5);
        const inB = sb && Math.hypot(ag.x - sb[0], ag.y - sb[1]) <= (sb[2] || 3.5);
        if (armedSite === 0 && team === 0) {
          if (inA && (frame.site_a_prog || 0) > 0) {
            inSiteChan = true;
            curWorkKind = WORK_PLANT;
            curWorkProg = clamp(frame.site_a_prog || 0, 0, 1);
          } else if (inB && (frame.site_b_prog || 0) > 0) {
            inSiteChan = true;
            curWorkKind = WORK_PLANT;
            curWorkProg = clamp(frame.site_b_prog || 0, 0, 1);
          }
        } else if (armedSite === 1 && team === 1 && inA && (frame.defuse_prog || 0) > 0) {
          inSiteChan = true;
          curWorkKind = WORK_DEFUSE;
          curWorkProg = clamp(frame.defuse_prog || 0, 0, 1);
        } else if (armedSite === 2 && team === 1 && inB && (frame.defuse_prog || 0) > 0) {
          inSiteChan = true;
          curWorkKind = WORK_DEFUSE;
          curWorkProg = clamp(frame.defuse_prog || 0, 0, 1);
        }
      }
      const crouch = (Boolean(ag.crouched) || inSiteChan) && !ag.vaulting;
      m.crouchK += ((crouch ? 1 : 0) - m.crouchK) * kMed;
      if (fresh) {
        m.workK = inSiteChan ? 1 : 0;
        m.workKind = curWorkKind;
        m.workProg = curWorkProg;
      } else {
        const wStep = Math.min(rigDt, 0.05) / 0.48;
        if (inSiteChan) m.workK = Math.min(1, m.workK + wStep);
        else m.workK = Math.max(0, m.workK - wStep);
        if (curWorkKind !== WORK_NONE) {
          m.workKind = curWorkKind;
          m.workProg += (curWorkProg - m.workProg) * kMed;
        } else if (m.workK < 0.001) {
          m.workKind = WORK_NONE;
          m.workProg = 0;
        }
      }
      // the dive and the get-up last exactly as long as the sim's posture shift
      const prevProneK = m.proneK;
      if (wantProne && !ag.vaulting) m.proneK = Math.min(1, m.proneK + rigDt / PRONE_DOWN_S);
      else m.proneK = Math.max(0, m.proneK - rigDt / PRONE_UP_S);
      m.moveK += (clamp((sp - 0.25) / 0.8, 0, 1) - m.moveK) * kMed;
      m.sprintK += (((ag.last_act === 1 && sp > 3.2) ? 1 : 0) - m.sprintK) * kMed;
      // With no enemy about, a running soldier carries the gun low across the body, and brings it up when one shows.
      const nowTick = frame.tick | 0;
      if (m.lookedAt !== nowTick) {
        if (m.lookedAt < 0 || m.alertUntil > nowTick + ALERT_AFTER_SHOT) m.alertUntil = nowTick; // first seen, or the replay went back
        m.lookedAt = nowTick;
        if (sp > 1.5 && (ag.suppression || 0) > 0.15) m.alertUntil = Math.max(m.alertUntil, nowTick + ALERT_TICKS);
        else if (sp > 1.5 && facesEnemy(ag, aim)) m.alertUntil = Math.max(m.alertUntil, nowTick + ALERT_TICKS);
      }
      if (m.recoilT < 0.05) m.alertUntil = Math.max(m.alertUntil, nowTick + ALERT_AFTER_SHOT);
      const carryTgt = isHuman || sp < 1.5 ? 0
        : smooth01((sp - 2.2) / 0.9) * smooth01(((m.vx * Math.cos(aim) + m.vz * Math.sin(aim)) / sp - 0.1) / 0.5);
      m.carryK += (carryTgt - m.carryK) * (carryTgt < m.carryK ? kGunUp : kGunDown);
      if (m.recoilT === 0) m.carryK = 0; // the shot leaves a gun that is up
      m.readyK += m.alertUntil > nowTick ? (1 - m.readyK) * kGunUp : -m.readyK * kGunDown;
      const gunDown = 1 - smooth01(m.readyK);
      const leanTarget = (!ag.vaulting && !ag.prone && !ag.posture_shift && !shieldUp) ? clamp(ag.lean || 0, -1, 1) : 0;
      m.leanK += (leanTarget - m.leanK) * kFast;
      if (ag.vaulting) m.vaultP = Math.min(1, m.vaultP + rigDt * 3.2);
      else m.vaultP = Math.max(0, m.vaultP - rigDt * 4.5);
      // RFC #188 context evade: the phase follows the sim's evade_ticks, so replays and scrubbing stay in step
      const evT = ag.evade_ticks | 0;
      const evK = ag.evade_kind | 0;
      if (evT > 0 && evK > 0 && evK < EV_DUR.length && (evK !== m.evKind || evT > m.evPrevT)) {
        m.evKind = evK;
        m.evDur = Math.max(EV_DUR[evK], evT);
        m.evU = clamp(1 - evT / m.evDur, 0, 1);
        m.evDir = sp > 0.5 ? Math.atan2(m.vz, m.vx) : aim;
      }
      // a move started from a standstill only gets its velocity a tick later: follow the actual travel line
      if (m.evKind > 0 && evT > 0 && sp > 0.8) m.evDir = Math.atan2(m.vz, m.vx);
      if (m.evKind > 0) {
        const evTarget = evT > 0 ? clamp(1 - (evT - 1) / m.evDur, 0, 1) : 1;
        m.evU += (Math.max(m.evU, evTarget) - m.evU) * Math.min(1, rigDt * 14);
        if (evT === 0 && m.evU > 0.97) { m.evKind = 0; m.evU = 0; }
        else if (m.evKind === EV_DIVE) m.proneK = Math.max(m.proneK, smooth01(m.evU)); // the dive is the drop to prone
        else if (m.evKind === EV_SLIDE || m.evKind === EV_CROUCH_ROLL) m.crouchK = Math.max(m.crouchK, smooth01(m.evU * 3));
      }
      // Track drop (+1) vs push-up (-1) direction smoothly after EV_DIVE clamp for C1 mid-shift reversals
      const dpk = m.proneK - prevProneK;
      const kProneDir = 1 - Math.exp(-rigDt / 0.11);
      if (dpk > 1e-6) {
        m.proneDir = prevProneK <= 1e-4 ? 1 : m.proneDir + (1 - m.proneDir) * kProneDir;
      } else if (dpk < -1e-6) {
        m.proneDir = prevProneK >= 1 - 1e-4 ? -1 : m.proneDir + (-1 - m.proneDir) * kProneDir;
      }
      if (m.proneK <= 0 || m.proneK >= 1) m.proneDir = 0;
      m.evPrevT = evT;
      if (m.vaultP > m.vaultPrev) m.vaultPrev = m.vaultP;
      else if (m.vaultP <= 0.05) {
        if (m.vaultPrev > 0.25) m.landT = 0;
        m.vaultPrev = 0;
      }
      const reloadProg = clamp(ag.reload_frac ?? ag.reload_prog ?? 0, 0, 1);
      const reloading = Boolean(ag.reloading) || reloadProg > 0.005;
      // Weapon-swap continuity: track prevWIdx / prevDispW separately from beginFrame's m.weapon
      if (!fresh) {
        if (m.prevWIdx !== wIdx) {
          m.recoilT = 9;
          m.recoilAmp = 0;
          m.burstN = 0;
          m.burstK = 0;
          m.magOut = false;
          m.prevWIdx = wIdx;
        }
        if (m.prevDispW !== dispW) {
          // Do not cut off a live gunshot kick when quick-melee recovery flips dispW 4 -> wIdx
          if (!(m.prevDispW === 4 && dispW === wIdx && m.recoilW === wIdx)) {
            m.recoilT = 9;
            m.recoilAmp = 0;
            m.burstN = 0;
            m.burstK = 0;
          }
          if (drawCd > 0 && dispW === wIdx) m.drawK = drawRem;
          m.prevDispW = dispW;
        }
      }
      if (reloading) {
        m.burstN = 0;
      }
      // Latch magOut so reload interrupts never teleport a dropped mag back into the magwell
      if (!reloading || reloadProg < 0.12 || reloadProg >= 0.64) {
        m.magOut = false;
      } else if ((dispW === 1 || dispW === 2 || dispW === 3) && reloadProg >= 0.28) {
        m.magOut = true;
      }
      m.reloadK += ((reloading ? 1 : 0) - m.reloadK) * kMed;
      m.shieldK += ((shieldUp ? 1 : 0) - m.shieldK) * kMed;
      // Resolved after rig handoff, jump reset and shieldK decay so shieldGroup.visible, backShield and hand holds agree on every frame.
      const shieldDrawn = m.shieldK > 0.05 || shieldUp;
      // Switch between gun and shield hand holds at the post-decay midpoint so raising and lowering stay aligned with the arm.
      const hipHold = shieldDrawn && m.shieldK > 0.5;
      const rightHold = hipHold ? (wIdx === 3 ? 'pistol' : 'shield') : 'gun';
      const rawAg = (aid >= 0 && aid < 32 && rawById[aid]) || ag;
      const backShield = role === 0 && !shieldDrawn && (rawAg.shield_hp ?? 1) > 0;
      // Keep motion state matched to the displayed rig so a corpse spawned next frame never lags across the 0.05 cutoff.
      m.backShield = backShield;
      const gk = (team * 3 + role) * 32 + (helmet ? 16 : 0) + (backShield ? 8 : 0) + (shieldDrawn ? 4 : 0) + (rightHold === 'pistol' ? 2 : rightHold === 'shield' ? 1 : 0);
      if (gk !== rig.geomKey) {
        rig.geomKey = gk;
        rig.skin.geometry = bodyGeom(team, role, helmet, backShield, shieldDrawn ? 'shield' : 'gun', rightHold);
        rig.sil.geometry = rig.skin.geometry;
        rig.sheathKnife.position.z = -beltSide(role === 0 ? 1.09 : role === 2 ? 0.94 : 1.0);
        if (rig.skinGlass) {
          const vg = visorGeom(team, role, helmet);
          if (vg) { rig.skinGlass.geometry = vg; rig.skinGlass.visible = true; } else { rig.skinGlass.visible = false; }
        }
      }
      const blindTicks = ag.blind_ticks || 0;
      const blind = blindTicks > 0;
      const blindSev = clamp(blindTicks / 12, 0, 1);
      const blindPeakSev = clamp(blindTicks / 40, 0, 1);
      if (blind) {
        if (blindPeakSev > m.blindPeak) m.blindPeak = blindPeakSev;
      } else if (m.blindRecT >= 0.60) {
        m.blindPeak = 0;
      }
      m.blindK += (blindSev - m.blindK) * kSlow;
      const maxHp = Math.max(1, ag.max_hp || 100);
      const hpF = clamp((ag.hp || 0) / maxHp, 0, 1);
      m.hurtK += (clamp((0.35 - hpF) / 0.35, 0, 1) - m.hurtK) * kSlow;
      const tId = ag.healing_target ?? -1;
      const isHealing = tId >= 0 && tId < 32 && tId !== aid && !ag.vaulting && !shieldUp && !inSiteChan;
      const hStep = Math.min(rigDt, 0.05) / 0.28;
      if (isHealing) m.healK = Math.min(1, m.healK + hStep);
      else m.healK = Math.max(0, m.healK - hStep);
      let kneelTgt = 0;
      if (isHealing) {
        kneelTgt = 0.35; // FOW-honest default (crouched-height fallback)
        const tgt = _agById[tId];
        if (tgt && tgt.alive && !tgt.downed && isVisibleInView(tgt.x, tgt.y, tgt.team, tgt)) {
          kneelTgt = tgt.prone ? 1.0 : (tgt.crouched ? 0.65 : 0.18);
        }
      }
      const hkStep = Math.min(rigDt, 0.05) / 0.48;
      if (isHealing && m.moveK < 0.5) m.healKneelK += clamp(kneelTgt - m.healKneelK, -hkStep, hkStep);
      else m.healKneelK = Math.max(0, m.healKneelK - hkStep);
      if (m.healK < 0.001 && !isHealing) {
        m.healDx = 1; m.healDy = -0.35; m.healDz = 0; m.healReach = 0.36;
      }
      const healerId = _healerByPatient[aid & 31];
      const isHealed = healerId >= 0 && !ag.vaulting && !shieldUp && !inSiteChan && !isHealing;
      m.healedK += ((isHealed ? 1 : 0) - m.healedK) * kMed;
      m.suppK += (clamp(((ag.suppression || 0) - 0.15) / 0.85, 0, 1) - m.suppK) * kMed;
      m.covK += (((ag.in_cover && sp < 1.2 && !ag.vaulting) ? 1 : 0) - m.covK) * kMed;
      m.exhK += (clamp((0.35 - (ag.stamina ?? 1)) / 0.35, 0, 1) - m.exhK) * kSlow;
      m.pistolK += ((wIdx === 3 ? 1 : 0) - m.pistolK) * kFast;
      m.knifeK += ((wIdx === 4 ? 1 : 0) - m.knifeK) * kFast;
      m.drawK += (drawRem - m.drawK) * kDraw;
      m.slashK += (slashTargetK - m.slashK) * kSlash;
      if (meleeAnim > 0) {
        if (m.slashTargetPrev < 0 || slashTargetU < m.slashTargetPrev - 1e-4) {
          m.slashU = slashTargetU;
        } else {
          m.slashU += (slashTargetU - m.slashU) * kSlashU;
        }
        m.slashTargetPrev = slashTargetU;
      } else {
        if (m.slashK > 1e-4) {
          m.slashU += (1 - m.slashU) * kSlashU;
        } else {
          m.slashK = 0;
          m.slashU = 0;
        }
        m.slashTargetPrev = -1;
      }
      m.recoilT += fxStep;
      if (m.burstK > 0) {
        m.burstK *= Math.exp(-fxStep * (BURST_DECAY[m.recoilW] ?? 4.5));
        if (m.burstK < 1e-4) { m.burstK = 0; m.burstN = 0; }
      }
      m.flinchT += fxStep;
      m.blastT += fxStep;
      m.throwT += fxStep;
      m.blindOnsetT += fxStep;
      m.blindRecT += fxStep;
      m.blindPh = (m.blindPh + fxStep * 3.1) % BLIND_PH_WRAP;
      if (m.workK > 0.001) {
        const workRate = m.workKind === WORK_DEFUSE
          ? (6.8 + 3.4 * m.workProg + 2.8 * fuseUrg)
          : (5.4 + 1.6 * m.workProg);
        m.workPh = (m.workPh + fxStep * workRate) % (100 * TAU);
      }
      if (m.healK > 0.001 || m.healedK > 0.001) {
        m.healPh = (m.healPh + fxStep * 5.2) % (100 * TAU);
      }
      m.shieldHitT += fxStep;
      m.landT += fxStep;
      m.dinkT += fxStep;
      if (m.pttT < 9) m.pttT += fxStep;
      const idleTarget = (
        !crouch && !wantProne && !ag.prone && !ag.vaulting
        && m.crouchK < 0.05 && m.proneK < 0.05 && m.vaultP < 0.05 && m.landT > 0.3
        && sp < 0.25 && Math.abs(m.turnRate) < 0.6 && m.recoilT > 1.0
        && !reloading && m.reloadK < 0.05
        && !blind && m.blindK < 0.05
        && !isHealing && m.healK < 0.05
        && !isHealed && m.healedK < 0.05
        && !inSiteChan && m.workK < 0.05
        && meleeAnim === 0 && drawCd === 0 && m.slashK < 0.05 && m.drawK < 0.05
        && m.throwT > 0.65 && m.blindRecT > 0.60 && m.flinchT > 0.7 && m.blastT > 0.6 && m.dinkT > 0.85 && m.shieldHitT > 0.5
        && (ag.suppression || 0) <= 0.15 && m.suppK < 0.05
        && !ag.in_cover && m.covK < 0.05
        && Math.abs(leanTarget) < 0.05 && Math.abs(m.leanK) < 0.05
      ) ? 1 : 0;
      m.idleK += (idleTarget - m.idleK) * (idleTarget > m.idleK ? kIdleIn : kIdleOut);

      const tNow = nowSec;
      const cK = m.crouchK;
      const pk = m.proneK;
      const pe = smooth01(pk); // prone weight
      const om = 1 - pk;
      const proneDownW = smooth01(0.5 * (m.proneDir + 1)); // +1 drop -> 1, -1 push-up -> 0
      const proneUpW = 1 - proneDownW;
      // Directional prone curves (C1 at pk=0 and pk=1): drop drops hips first & stays upright; push-up presses chest up first while hips trail
      const peHDown = smooth01(pk / 0.68);
      const peHUp = 1 - smooth01((0.78 - pk) / 0.78);
      const peH = peHUp * proneUpW + peHDown * proneDownW;
      const pePDown = smooth01((pk - 0.18) / 0.72);
      const pePUp = 1 - smooth01((0.86 - pk) / 0.64);
      const peP = pePUp * proneUpW + pePDown * proneDownW;
      const peCDown = smooth01((pk - 0.24) / 0.72);
      const peCUp = 1 - smooth01((0.95 - pk) / 0.48);
      const peC = peCUp * proneUpW + peCDown * proneDownW;
      const peXDown = smooth01((pk - 0.28) / 0.66);
      const peXUp = smooth01((pk - 0.12) / 0.68);
      const peX = peXUp * proneUpW + peXDown * proneDownW;
      const downBraceEnv = smooth01((pk - 0.14) / 0.28) * (1 - smooth01((pk - 0.62) / 0.32));
      const upBraceEnv = smooth01((0.99 - pk) / 0.26) * (1 - smooth01((0.46 - pk) / 0.30));
      const upPoleEnv = smooth01((0.99 - pk) / 0.24) * (1 - smooth01((0.44 - pk) / 0.30));
      const downDip = smooth01((pk - 0.06) / 0.18) * (1 - smooth01((pk - 0.30) / 0.26)) * proneDownW;
      const upDrive = smooth01((0.68 - pk) / 0.22) * (1 - smooth01((0.26 - pk) / 0.22)) * proneUpW;
      const upSettle = smooth01((0.26 - pk) / 0.14) * (1 - smooth01((0.08 - pk) / 0.08)) * proneUpW;
      const mvK = m.moveK;
      const run = clamp(sp / 4.5, 0, 1);
      const kneel = cK * (1 - mvK) * (1 - pe);
      const up = 1 - pe; // weight of everything that only makes sense on the feet
      const vs = Math.sin(m.vaultP * Math.PI);
      const lift = vs * 1.0;
      const vGate = 1 - clamp(m.vaultP * 2, 0, 1);
      const wSh = m.shieldK * up;
      const wk = smooth01(m.workK) * up * (1 - m.shieldK) * vGate;
      const slashW = m.slashK * vGate * (1 - wk);
      let tk = 0;
      let thGate = 0;
      if (m.throwT < THROW_DUR) {
        evalThrowPhase(m.throwT, m.throwKind, cK > 0.5, _thPhase);
        thGate = up * (1 - m.shieldK) * (1 - wk) * vGate;
        if (slashW > 0) thGate *= (1 - slashW);
        tk = _thPhase.env * thGate;
      }
      const hk = smooth01(m.healK) * up * (1 - m.shieldK) * (1 - wk) * (1 - tk) * vGate;
      const spW = m.suppK * up * (1 - wSh) * (1 - wk) * (1 - tk);
      const covW = m.covK * up * (1 - wSh) * (1 - wk) * (1 - tk) * (1 - m.blindK);
      evalBlindReaction(m.blindOnsetT, m.blindRecT, m.blindK, m.blindPh, _blReact);
      const blindGate = up * (1 - wSh) * (1 - wk) * (1 - tk) * (1 - slashW) * vGate;
      const bk = m.blindK * blindGate;
      const bSnap = _blReact.onset * blindGate;
      const bRecGate = (1 - 0.65 * pe) * (1 - wSh) * (1 - wk) * (1 - tk) * (1 - slashW) * vGate;
      const bRec = _blReact.rec * bRecGate;
      const bShake = _blReact.shake * bRecGate;
      const bWipe = _blReact.browWipe * blindGate;
      const shieldEyeW = clamp(bk + bSnap * 0.95 + bWipe * 0.55, 0, 1);
      let lk = 0;
      if (m.landT < 0.28) {
        const lu = m.landT / 0.28;
        lk = Math.sin(lu * Math.PI) * Math.exp(-m.landT * 5) * up;
      }

      const cy = Math.cos(m.torsoYaw);
      const sy = Math.sin(m.torsoYaw);
      // Zero-ripple tick-boundary sprint-to-stop braking detector (smooth attack/release; stays active through 0.25x slow-mo)
      const spTL = Math.hypot(m.tvxL, m.tvzL);
      const tickFresh = 1 - smooth01((m.tickAge - 0.25) / 0.15);
      let brakeTgt = 0;
      if (spTL > 1.4 && tickFresh > 0.001) {
        const spT = Math.hypot(m.tvx, m.tvz);
        const decel = -((m.tvx - m.tvxL) * m.tvxL + (m.tvz - m.tvzL) * m.tvzL) / (0.18 * spTL);
        const relDrop = (spTL - spT) / spTL;
        brakeTgt = clamp((decel - 2.0) / 8.0, 0, 1) * smooth01((relDrop - 0.15) / 0.22) * tickFresh * up * (1 - wk);
        if (brakeTgt > 0.05) {
          m.brakeFwd = (m.tvxL * cy + m.tvzL * sy) / spTL;
          m.brakeLat = (-m.tvxL * sy + m.tvzL * cy) / spTL;
        }
      }
      const kBrakeIn = 1 - Math.exp(-26 * rigDt);
      const kBrakeOut = 1 - Math.exp(-7.5 * rigDt);
      m.brakeK += (brakeTgt - m.brakeK) * (brakeTgt > m.brakeK ? kBrakeIn : kBrakeOut);
      if (m.brakeK < 1e-5 && brakeTgt === 0) m.brakeK = 0;
      const brake = m.brakeK * up * (1 - wk);
      const bFwd = m.brakeFwd;
      const bLat = m.brakeLat;
      const spr = m.sprintK * (1 - pe) * (1 - 0.85 * brake);

      const fwd = sp > 0.01 ? (m.vx * cy + m.vz * sy) / Math.max(sp, 1e-3) : 0;
      const lat = sp > 0.01 ? (-m.vx * sy + m.vz * cy) / Math.max(sp, 1e-3) : 0;
      const absLat = Math.abs(lat) * mvK;
      const strafe = lat * mvK * up * (1 - spr);
      const absStrafe = Math.abs(strafe);
      // Inertial acceleration lean & cut-turn banking (tick-boundary velocity smoothed over render time: pop-free at 1x, 0.25x slow-mo & pause)
      const tax = (m.tvx - m.tvxL) * 4.55 * tickFresh;
      const taz = (m.tvz - m.tvzL) * 4.55 * tickFresh;
      const aFwdTgt = clamp((tax * cy + taz * sy) / 8.5, -1, 1) * up;
      const aLatTgt = clamp((-tax * sy + taz * cy) / 8.5, -1, 1) * up;
      m.aFwdS += (aFwdTgt - m.aFwdS) * kFast;
      m.aLatS += (aLatTgt - m.aLatS) * kFast;
      if (Math.abs(m.aFwdS) < 1e-6 && aFwdTgt === 0) m.aFwdS = 0;
      if (Math.abs(m.aLatS) < 1e-6 && aLatTgt === 0) m.aLatS = 0;
      const aFwd = m.aFwdS;
      const aLat = m.aLatS;
      // Unified corner-peek gate (standing & crouched, cleanly off during shield/reload/work/throw/slash/sprint/prone)
      const leanGate = up * (1 - m.shieldK) * (1 - m.reloadK) * (1 - wk) * (1 - tk) * (1 - slashW) * (1 - spr);
      const le = m.leanK * leanGate;
      const absLe = Math.abs(le);
      const leSq = le * le;
      const lePos = Math.max(0, le);
      const leNeg = Math.max(0, -le);
      const crouchW = cK * up;
      const crouchSp = clamp((sp - 0.35) / 2.65, 0, 1);
      const sneak = cK * mvK * up * (1 - vs);

      if (fresh) plantFeet(m, kneel, ag.x, ag.y, absLat, role, aid, le, crouchW, brake);
      const fx0 = m.ftx[0], fx1 = m.ftx[1], fy0 = m.fty[0], fy1 = m.fty[1], fz0 = m.ftz[0], fz1 = m.ftz[1];
      stepGait(m, kneel, ag.x, ag.y, gaitDt, kGaitFast, absLat, role, aid, le, crouchW, brake);
      if (gaitDt > 1e-4) {
        m.fvx[0] = (m.ftx[0] - fx0) / gaitDt; m.fvx[1] = (m.ftx[1] - fx1) / gaitDt;
        m.fvy[0] = (BODY_SCALE * (m.fty[0] - fy0)) / gaitDt; m.fvy[1] = (BODY_SCALE * (m.fty[1] - fy1)) / gaitDt; // fty is in body units
        m.fvz[0] = (m.ftz[0] - fz0) / gaitDt; m.fvz[1] = (m.ftz[1] - fz1) / gaitDt;
      }
      if (pk > 0.5) m.crawlPh = (m.crawlPh + (sp * gaitDt) / 0.95) % 1;
      const gp = m.gph * TAU;
      const sg = Math.sin(gp);
      const crawl = clamp(sp / 0.5, 0, 1) * pe;
      const cph = m.crawlPh * TAU;
      const scr = Math.sin(cph) * crawl;
      const ccr = Math.cos(cph) * crawl;

      const relLeg = clamp(wrapPi(m.legYaw - m.torsoYaw), -1.2, 1.2);
      const blindWob = _blReact.sway * 0.38 + _blReact.tremor * 0.10;
      const blindLx = bSnap > 0 ? (m.blindFx * cy + m.blindFz * sy) : 0;
      const blindLz = bSnap > 0 ? (-m.blindFx * sy + m.blindFz * cy) : 0;
      m.breathPh = (m.breathPh + rigDt * (1.9 + 1.6 * m.hurtK + 1.8 * m.exhK)) % TAU;
      const breath = slashW > 0 ? Math.sin(m.breathPh) * (1 - slashW) : Math.sin(m.breathPh);
      const kick = m.recoilT < 0.6 ? m.recoilAmp * Math.exp(-m.recoilT * (RECOIL_DECAY[m.recoilW] ?? 16)) : 0;
      const burstClimb = m.burstK > 0 ? m.burstK * (BURST_CLIMB[m.recoilW] ?? 0.04) * (1 - m.reloadK) : 0;
      const prKick = kick * pe;
      const prIdle = pe * (1 - crawl);
      let pump = 0;
      if (wIdx === 0 && m.recoilW === 0 && m.recoilT >= 0.08 && m.recoilT <= 0.34) {
        pump = Math.sin(Math.PI * smooth01((m.recoilT - 0.08) / 0.26))
          * up * (1 - m.reloadK) * (1 - m.shieldK) * (1 - m.blindK) * (1 - wk) * (1 - tk);
      }
      let ds = 0;
      let prDs = 0;
      if (wIdx === 2 && m.recoilW === 2 && m.recoilT < 0.55) {
        const dsEnv = Math.exp(-5.2 * m.recoilT) * Math.sin(11.5 * m.recoilT)
          * (1 - smooth01((m.recoilT - 0.42) / 0.13)) * (1 - m.reloadK);
        ds = dsEnv * up;
        prDs = dsEnv * pe;
      }
      // Ballistic shield advancing cadence & shield-break peek-fire punch
      const shAdv = wSh * mvK;
      const shBobY = -0.028 * shAdv * Math.cos(2 * gp - m.gduty * Math.PI);
      const shSwayZ = 0.032 * shAdv * sg;
      const shPeek = (m.recoilT < 0.38 && m.shieldK > 0.05)
        ? smooth01(1 - m.recoilT / 0.38) * Math.min(1, m.shieldK * 1.6) * up : 0;
      // Helmet-dink ballistic head-whip & reflex temple-check
      let dWhip = 0;
      let dShake = 0;
      let dCheck = 0;
      if (m.dinkT < 0.85) {
        dWhip = Math.exp(-m.dinkT * 9.5) * (1 - smooth01((m.dinkT - 0.24) / 0.12));
        dShake = smooth01((m.dinkT - 0.12) / 0.08) * (1 - smooth01((m.dinkT - 0.52) / 0.18))
          * Math.sin((m.dinkT - 0.12) * 26.0);
        dCheck = smooth01((m.dinkT - 0.16) / 0.11) * (1 - smooth01((m.dinkT - 0.54) / 0.26))
          * up * (1 - wSh) * (1 - wk) * (1 - tk) * (1 - hk) * (1 - bk);
      }
      const dd = m.dinkDir;
      const limp = m.hurtK * mvK * up * (1 - spr);
      // stepGait: when sg > 0 (gph in 0..0.5), s=0 (left, -Z) is in stance (q < duty) and s=1 (right, +Z) swings.
      // Negative pRoll leans left (-Z); limpSide is -1 left, +1 right, 0 keeps the existing left side.
      const limpDir = m.limpSide > 0 ? 1 : -1;
      const fav = Math.max(0, -limpDir * sg);
      let flP = 0; // differentiated flinch: chest pitch/roll/yaw, pelvis offset, head, weapon & support hand
      let flR = 0;
      let flCY = 0;
      let flX = 0;
      let flY = 0;
      let flZ = 0;
      let flHY = 0;
      let flHP = 0;
      let flHR = 0;
      let flWP = 0;
      let flWR = 0;
      let flWX = 0;
      let flWY = 0;
      let flRibW = 0;
      let flFlingW = 0;
      if (m.flinchT < 0.7 && m.flKind !== FLINCH_NONE) {
        const ft = m.flinchT;
        const sev = clamp(m.flSev || 0.7, 0.35, 1.0);
        const fSpin = m.flSpin || 1;
        const lx = m.fdx * cy + m.fdz * sy;
        const lz = -m.fdx * sy + m.fdz * cy;
        if (m.flKind === FLINCH_ARMOR_GRAZE) {
          if (ft < 0.36) {
            const f = flEnv(ft, 12.0, 0.24) * sev;
            flP = lx * 0.19 * f;
            flR = lz * 0.22 * f;
            flX = lx * 0.04 * f;
            flZ = lz * 0.045 * f;
            flHY = clamp(lz, -1, 1) * 0.26 * f;
            flHP = lx * 0.16 * f;
            flHR = flR * 0.75;
            flWP = 0.07 * f;
            flWR = fSpin * 0.10 * f;
          }
        } else if (m.flKind === FLINCH_ARMOR_BREAK) {
          if (ft < 0.58) {
            const f = flEnv(ft, 6.5, 0.44, 0.080) * sev;
            const sway = 0.38 * Math.sin(11.0 * ft) * f;
            const beat = f + sway;
            flP = lx * 0.26 * beat;
            flR = (lz * 0.20 + fSpin * 0.22) * f + fSpin * 0.12 * sway;
            flCY = fSpin * 0.30 * f + fSpin * 0.14 * sway;
            flX = lx * 0.065 * f;
            flZ = lz * 0.065 * f + fSpin * 0.025 * sway;
            flY = 0.095 * f;
            flHY = clamp(lz, -1, 1) * 0.38 * f + fSpin * 0.16 * sway;
            flHP = lx * 0.22 * f;
            flHR = flR * 0.80;
            flWP = 0.20 * f;
            flWR = fSpin * 0.28 * f;
            flWX = -0.04 * f;
          }
        } else if (m.flKind === FLINCH_FLESH_HEAVY) {
          if (ft < 0.50) {
            const f = flEnv(ft, 7.5, 0.36, 0.055) * sev;
            flP = 0.24 * f + lx * 0.12 * f;
            flR = lz * 0.26 * f;
            flCY = -fSpin * 0.14 * f;
            flX = lx * 0.055 * f;
            flZ = lz * 0.055 * f;
            flY = 0.08 * f;
            flHY = clamp(lz, -1, 1) * 0.32 * f;
            flHP = 0.18 * f + lx * 0.10 * f;
            flHR = flR * 0.75;
            flWP = -0.14 * f;
            flWR = -fSpin * 0.12 * f;
            flWY = -0.045 * f;
            flRibW = f * up;
          }
        } else if (m.flKind === FLINCH_SHIELD_SHATTER) {
          if (ft < 0.66) {
            const f = flEnv(ft, 5.5, 0.52, 0.070) * sev;
            flP = -0.16 * f;
            flR = 0.18 * f;
            flCY = -0.34 * f;
            flX = -0.075 * f;
            flZ = lz * 0.05 * f;
            flY = 0.115 * f;
            flHY = -0.28 * f;
            flHP = -0.14 * f;
            flHR = 0.16 * f;
            flWP = 0.24 * f;
            flWR = 0.32 * f;
            flWX = -0.045 * f;
            flFlingW = f * up;
          }
        }
      }
      // Blast shockwave brace (nearby HE detonate or newly popped flash)
      let bf = 0;
      let bfArm = 0;
      let blastX = 0;
      let blastZ = 0;
      let blastY = 0;
      if (m.blastT < 0.56) {
        bfArm = flEnv(m.blastT, 6.5, 0.42, 0.060) * up;
        bf = bfArm * clamp(m.blastSev || 0.7, 0.3, 1.0);
        const blx = m.blastDx * cy + m.blastDz * sy;
        const blz = -m.blastDx * sy + m.blastDz * cy;
        blastX = blx * 0.045 * bf;
        blastZ = blz * 0.045 * bf;
        blastY = 0.11 * bf;
      }
      const blindDrop = 0.07 * bk + 0.085 * bSnap;
      const throwDrop = tk > 0.001 ? Math.max(0, -_thPhase.py) * thGate : 0;
      const reactiveDrop = Math.min(0.13, flY + blastY + blindDrop + throwDrop) * up * (1 - 0.55 * cK - 0.18 * kneel);
      // Shield impact flinch impulse
      let sf = 0;
      let slz = 0;
      if (m.shieldHitT < 0.35 && m.shieldK > 0.05) {
        const fade = 1 - smooth01((m.shieldHitT - 0.25) / 0.1);
        sf = Math.exp(-m.shieldHitT * 8.5) * Math.cos(m.shieldHitT * 11.0) * fade * smooth01(m.shieldK);
        slz = -m.shDx * sy + m.shDz * cy;
      }
      // Reload beat envelopes (computed before solveTorso so seat-tap and DMR bolt-rack couple into chest motion)
      let rk = m.reloadK * (1 - m.shieldK) * (1 - m.blindK) * (1 - wk) * (1 - tk) * (1 - hk);
      // C1 evade bell^2 (sin^2(pi*u)) for zero-slope entry/exit tuck and lift poses
      const evBell = m.evKind > 0 ? Math.sin(Math.PI * clamp(m.evU, 0, 1)) : 0;
      const evBell2 = evBell * evBell;
      const evCrollW = m.evKind === EV_CROUCH_ROLL ? evBell2 : 0;
      const evProllW = m.evKind === EV_PRONE_ROLL ? evBell2 : 0;
      const evSlideW = m.evKind === EV_SLIDE ? evBell2 : 0;
      if (wIdx === 4) rk = 0;
      else if (slashW > 0) rk *= (1 - slashW);
      dCheck *= (1 - rk);
      let rStrip = 0;
      let rTap = 0;
      let rRack = 0;
      if (rk > 0.001 && wIdx !== 0) {
        if (reloadProg >= 0.14 && reloadProg <= 0.24) {
          rStrip = Math.sin(((reloadProg - 0.14) / 0.10) * Math.PI);
        } else if (reloadProg >= 0.64 && reloadProg <= 0.72) {
          rTap = Math.sin(((reloadProg - 0.64) / 0.08) * Math.PI);
        } else if (reloadProg >= 0.72 && reloadProg <= 0.94) {
          rRack = Math.sin(((reloadProg - 0.72) / 0.22) * Math.PI);
        }
      }

      // Directional prone ground-hand brace weights (gated off during shield/reload/slash/throw/work/heal/blind/dink & mid-air dive)
      const diveAir = m.evKind === EV_DIVE ? Math.sin(Math.PI * clamp(m.evU, 0, 1)) : 0;
      const braceGate = (1 - m.shieldK) * (1 - rk) * (1 - slashW) * (1 - tk) * (1 - wk) * (1 - hk) * (1 - bk) * (1 - dCheck);
      const downBraceW = downBraceEnv * proneDownW * braceGate * (1 - diveAir);
      const upBraceW = upBraceEnv * proneUpW * braceGate;
      const braceW = downBraceW + upBraceW;
      const bracePoleW = clamp(downBraceW + upPoleEnv * proneUpW * braceGate, 0, 1);

      // ---- torso
      // Upright runs sway as motion_run.js says; walks, sprints, crouches and shields keep the plain sine terms (sgW, bob).
      // Eased, because positions that arrive 20 times a second make the measured speed jump.
      m.runK += (runWeight(sp, fwd, lat) - m.runK) * kMed;
      const runW = (m.runK > 1e-3 ? m.runK : 0) * mvK * up * (1 - cK) * (1 - m.shieldK) * (1 - vs);
      const sgW = sg * (1 - runW);
      // People lean into a run from the hips: a runner who stays upright looks as if pulled along on a string.
      m.runLean += (smooth01((sp - 1.8) / 2.7) * Math.max(0, fwd) - m.runLean) * kMed; // eased for the same reason as runK
      const runLean = m.runLean * mvK * up * (1 - cK) * (1 - m.shieldK) * (1 - spr) * (1 - vs);
      // Vertical bob: walks crest near mid-stance (inverted pendulum), runs dip near mid-stance (spring-mass)
      const bobSign = clamp((m.gduty - 0.42) / 0.12, -1, 1);
      const bob = (1 - runW) * bobSign * (0.012 + 0.008 * Math.min(sp, 2.4)) * (1 - 0.5 * m.shieldK) * mvK * up * (1 - vs) * (1 - 0.55 * sneak) * Math.cos(2 * gp - m.gduty * Math.PI);
      const hUp = H_STAND - 0.035 * run - 0.055 * spr + 0.004 * breath * (1 - mvK);
      const hLow = lerp(H_KNEEL, lerp(0.525, 0.565, crouchSp), mvK);
      const piv = (m.fmode[0] === 2 ? Math.sin(Math.PI * m.fs0[0]) : 0) - (m.fmode[1] === 2 ? Math.sin(Math.PI * m.fs0[1]) : 0);
      const aimErr = clamp(wrapPi(aim - m.torsoYaw), -0.8, 0.8);
      const scanW = covW * (1 - mvK) * (1 - Math.abs(m.leanK)) * (1 - m.suppK) * (1 - m.reloadK);
      const scS = Math.sin(tNow * 1.15 + aid * 2.3);
      const still = 1 - clamp(sp / 0.6, 0, 1);
      // a shot zeroes the role stance and the body/weapon idle on that very frame, so the muzzle is exactly where it was
      const fireGate = smooth01((m.recoilT - 0.3) / 0.6);
      const roleW = fireGate * still * up * (1 - cK) * (1 - m.shieldK) * (1 - spr) * (1 - wk) * (1 - tk) * (1 - hk) * (1 - m.blindK) * (1 - clamp(m.vaultP * 2, 0, 1));
      const idHipBias = roleW > 0 ? (idHash(aid, 4) - 0.5) * 2 : 0;
      const ik = m.idleK;
      // behind a raised shield only the head keeps checking: body sway and weapon drift would swing the shield
      const ikB = slashW > 0 ? ik * (1 - m.shieldK) * fireGate * (1 - slashW) : ik * (1 - m.shieldK) * fireGate;
      if (ik > 0) evalCalmIdle(tNow, aid, role, _idle);
      P.px = lerp(-0.03 * kneel + flX + blastX, PRONE_X, peX) + blindLx * 0.055 * bSnap - 0.03 * sf * up - 0.038 * prKick;
      P.py = lerp(lerp(hUp, hLow, cK) + bob, H_PRONE, peH) - 0.065 * wSh * (1 - cK) - 0.11 * lk - 0.045 * fav * limp
        - 0.055 * spW * (1 - 0.6 * cK) - 0.04 * covW * (1 - cK) - reactiveDrop - 0.060 * rk * up * (1 - cK)
        - 0.125 * brake * (1 - 0.55 * cK) - 0.048 * leSq * (1 - 0.45 * cK) - 0.028 * absStrafe * (1 - 0.5 * cK)
        + 0.008 * breath * prIdle + 0.012 * upSettle
        + (ikB > 0 ? _idle[1] * ikB : 0);
      P.pz = (lerp(0.19, 0.15, cK) * le - 0.022 * sgW * mvK + flZ + blastZ + 0.035 * piv) * up - 0.016 * sg * sneak
        + _blReact.sway * 0.065 * blindGate + blindLz * 0.055 * bSnap + 0.045 * strafe
        + (roleW > 0 ? idHipBias * ROLE_HIP_SHIFT[role] * roleW : 0) + (ikB > 0 ? _idle[0] * ikB : 0);
      P.pYaw = (relLeg * 0.55 - 0.13 * sgW * mvK) * up - 0.09 * sg * sneak - 0.1 * scr + 0.16 * strafe + (ikB > 0 ? _idle[2] * ikB : 0);
      P.pPitch = lerp(lerp(0.03 + 0.05 * run * fwd + 0.08 * runLean + 0.14 * spr, lerp(0.05, lerp(0.32, 0.38, crouchSp), mvK), cK) + 0.3 * vs, 1.47, peP)
        + 0.14 * lk + 0.11 * aFwd - 0.22 * bFwd * brake + 0.05 * m.backW * mvK * up * (1 - cK) + 0.08 * rk * up * (1 - cK);
      P.pRoll = (0.04 * sgW * mvK + 0.055 * piv) * up + 0.035 * sg * sneak + 0.13 * le + 0.11 * limpDir * fav * limp + 0.08 * aLat + 0.065 * strafe
        - 0.10 * bLat * brake - 0.06 * downBraceW - 0.08 * upBraceW
        + (roleW > 0 ? idHipBias * (role === 1 ? 0.045 : 0.025) * roleW : 0) + (ikB > 0 ? _idle[3] * ikB : 0);
      if (evCrollW > 0.001) P.py -= 0.08 * evCrollW;
      if (evSlideW > 0.001) P.py = lerp(P.py, 0.44, evSlideW);
      const medicDropW = m.healKneelK * hk * (1 - mvK) * up * (1 - cK);
      const effKneel = clamp(kneel + medicDropW, 0, 1);
      if (medicDropW > 0.001) P.py = lerp(P.py, H_KNEEL, medicDropW);
      const rollBase = clamp(m.turnRate * 0.045, -0.16, 0.16) + _blReact.tremor * 0.15 + 0.13 * aLat;
      const roll = rollBase + flR;
      const wSpr = slashW > 0 ? spr * gunDown * (1 - m.shieldK) * (1 - slashW) : spr * gunDown * (1 - m.shieldK);
      const carryW = smooth01(m.carryK) * gunDown * up * (1 - cK) * (1 - m.shieldK) * (1 - rk) * (1 - tk) * (1 - wk) * (1 - hk) * (1 - slashW)
        * (1 - m.pistolK) * (1 - m.knifeK) * (1 - m.blindK) * (1 - m.drawK) * (1 - vs) * (1 - wSpr) * (1 - brake);
      // bladed firing stance: support shoulder forward (squared more when crouching for SCBA/kit clearance & during shield-break stumble; keep DMR crouched blade forward enough for natural forend reach except during throws; more bladed when prone for shoulder weld & DMR reach)
      const cBlade = dispW === 2 ? lerp(0.68, 0.42, tk) : 0.42;
      let blade = (lerp(lerp(0.56, cBlade, cK), 0.65, pe) + (roleW > 0 ? (ROLE_BLADE_DELTA[role] + (idHash(aid, 3) - 0.5) * 0.06) * roleW : 0))
        * (1 - m.sprintK * (1 - 0.85 * brake)) * (1 - m.shieldK) * (1 - 0.65 * flFlingW) * (1 - 0.6 * carryW);
      if (m.pistolK > 0.001) blade *= (1 - 0.55 * m.pistolK);
      if (m.knifeK > 0.001) blade += 0.16 * m.knifeK * (1 - m.sprintK * (1 - 0.85 * brake)) * (1 - m.shieldK) * (1 - 0.4 * pe);
      P.cYaw = blade + (0.11 + 0.14 * spr) * sgW * mvK * up - 0.06 * sg * sneak + 0.07 * sneak * (1 - m.shieldK) + 0.09 * rk * up * (1 - m.shieldK)
        - 0.06 * lePos + 0.14 * leNeg + 0.16 * bFwd * brake * (1 - wSh) - 0.14 * downBraceW - 0.18 * upBraceW
        + 0.12 * scr + blindWob * 0.4 - 0.32 * m.blindSpin * bSnap - 0.06 * pump + flCY * (1 - 0.65 * pe)
        + 0.12 * covW + 0.14 * aimErr * up - 0.12 * strafe - 0.16 * shPeek + (ikB > 0 ? _idle[4] * ikB : 0);
      if (kick > 0) P.cYaw += 0.05 * kick * up;
      if (rRack > 0 && wIdx === 2) P.cYaw -= 0.06 * rRack * rk;
      P.cPitch = lerp(lerp(0.05 + 0.09 * run * fwd + (0.12 + 0.05 * carryW) * runLean + 0.27 * spr + 0.012 * (1 + 1.8 * m.hurtK + 1.6 * m.exhK) * breath, lerp(0.2, 0.50, mvK), cK) + 0.3 * vs, 1.2, peC)
        + flP * (1 - 0.55 * pe) + 0.26 * bf - kick * 0.05 - burstClimb * 0.45 + 0.14 * wSh - 0.12 * sf + 0.16 * lk + (0.09 * m.hurtK + 0.10 * m.exhK) * up - 0.075 * ds
        + 0.22 * spW + 0.12 * covW + 0.24 * bk + 0.26 * bSnap + 0.14 * aFwd - 0.24 * bFwd * brake + 0.05 * absLe * (1 - 0.6 * cK) + 0.08 * rk * up * (1 - cK)
        - 0.04 * m.backW * mvK * up * (1 - cK)
        + 0.18 * upDrive - 0.05 * upSettle
        - 0.09 * prKick - 0.055 * prDs + 0.018 * breath * prIdle - 0.14 * dWhip;
      P.cRoll = roll * (1 - 0.7 * pe) + 0.34 * le - 0.045 * sg * sneak - 0.14 * bLat * brake - 0.16 * downBraceW - 0.14 * upBraceW
        - 0.075 * strafe + 0.045 * shAdv * sg + 0.08 * shPeek
        + 0.08 * prKick - 0.06 * ccr + 0.16 * dd * dWhip
        - (roleW > 0 ? idHipBias * (role === 1 ? 0.032 : 0.018) * roleW : 0) + (ikB > 0 ? _idle[5] * ikB : 0);
      if (runW > 0) {
        runSway((m.gph + SWAY_LEAD) % 1, fwd, lat, _sway);
        _sway[1] *= SWAY_RISE;
        P.px += (_sway[0] * runW) / BODY_SCALE;
        P.py += (_sway[1] * runW) / BODY_SCALE;
        P.pz += (_sway[2] * runW) / BODY_SCALE;
        P.pYaw += _sway[3] * runW;
        P.pPitch += _sway[4] * runW;
        P.pRoll += _sway[5] * runW;
        P.cYaw += _sway[6] * runW;
        P.cPitch += _sway[7] * runW;
        P.cRoll += _sway[8] * runW;
      }
      if (rTap > 0) {
        P.cPitch -= 0.04 * rTap * rk;
        P.cRoll += 0.035 * rTap * rk;
      }
      if (evCrollW > 0.001) P.cPitch += 0.55 * evCrollW;
      if (evSlideW > 0.001) P.cPitch += 0.14 * evSlideW;
      P.hYaw = blindWob * 0.8 - 0.42 * m.blindSpin * bSnap + 0.34 * bShake + flHY + 0.28 * scS * Math.abs(scS) * scanW + 0.32 * aimErr * up * (1 - m.blindK)
        + 0.42 * dd * dWhip + 0.26 * dShake + (ik > 0 ? _idle[6] * ik : 0);
      const hPitchBase = lerp(0.07 + 0.08 * spr + 0.1 * cK, 0.14, pe) + 0.05 * sneak + 0.04 * absLe * (1 - 0.6 * cK) + 0.12 * bFwd * brake
        + 0.35 * m.blindK + 0.32 * bSnap + 0.10 * bRec + 0.055 * ds + 0.14 * spW
        - 0.045 * kick * up * (1 - m.shieldK) - 0.035 * burstClimb * up
        - 0.08 * prKick + 0.045 * prDs - 0.46 * dWhip + 0.12 * Math.abs(dShake) + (ik > 0 ? _idle[7] * ik : 0);
      P.hPitch = hPitchBase + Math.max(flHP, Math.min(0, -0.22 - hPitchBase)) + 0.22 * bf + 0.45 * evCrollW;
      P.hRoll = rollBase * 0.45 * up + 0.10 * le - 0.02 * sg * sneak + flHR + 0.15 * bShake + 0.035 * Math.sin(tNow * 24 + aid * 3.1) * spW
        - 0.07 * aLat * up + 0.38 * dd * dWhip + 0.14 * dShake + (ik > 0 ? _idle[8] * ik : 0);
      // Plant / defuse differentiated kneeling work torso & head choreography
      if (wk > 0.001) {
        evalObjectiveWorkPose(m.workKind, m.workPh, m.workProg, fuseUrg, aid, _workPose);
        P.cPitch += _workPose.cPitch * wk;
        P.cYaw = P.cYaw * (1 - 0.85 * wk) + _workPose.cYaw * wk;
        P.cRoll += _workPose.cRoll * wk;
        P.hPitch = Math.min(0.92, P.hPitch + _workPose.hPitch * wk);
        P.hYaw += _workPose.hYaw * wk;
        P.hRoll += _workPose.hRoll * wk;
      }
      // Field-medic triage (medic lean + focus vs wounded patient subtle relief & medic glance)
      let medicBraceY = 0;
      let medicDressX = 0;
      let medicDressY = 0;
      let medicDressZ = 0;
      if (hk > 0.001) {
        evalMedicTriagePose(m.healPh, false, aid, _medicPose);
        P.cPitch += _medicPose.cPitch * hk;
        P.cRoll += _medicPose.cRoll * hk;
        P.hPitch = Math.min(0.92, P.hPitch + _medicPose.hPitch * hk);
        P.hYaw += _medicPose.hYaw * hk;
        P.hRoll += _medicPose.hRoll * hk;
        medicBraceY = _medicPose.braceY;
        medicDressX = _medicPose.dressX;
        medicDressY = _medicPose.dressY;
        medicDressZ = _medicPose.dressZ;
      }
      const patientW = m.healedK * up * (1 - wSh) * (1 - wk) * (1 - hk) * (1 - tk) * (1 - slashW) * (1 - bk) * vGate;
      if (patientW > 0.001) {
        evalMedicTriagePose(m.healPh, true, aid, _medicPose);
        const pw = patientW * fireGate;
        P.cPitch += _medicPose.cPitch * pw;
        P.cRoll += _medicPose.cRoll * pw;
        P.hPitch = Math.min(0.92, P.hPitch + _medicPose.hPitch * pw);
        P.hRoll += _medicPose.hRoll * pw;
        if (fireGate > 0.5 && healerId >= 0) {
          const healer = _agById[healerId];
          if (healer && healer.alive && !healer.downed) {
            const hdx = healer.x - ag.x;
            const hdz = healer.y - ag.y;
            if (hdx * hdx + hdz * hdz > 1e-6) {
              const relAng = wrapPi(Math.atan2(hdz, hdx) - m.torsoYaw);
              const yawGate = smooth01((fireGate - 0.5) / 0.5);
              P.hYaw += clamp(relAng * 0.35, -0.26, 0.26) * patientW * yawGate;
            }
          }
        }
      }
      // 4-beat biomechanical grenade / flash / smoke throw pelvis & chest coil / whip / follow-through
      if (tk > 0.001) {
        P.px += _thPhase.px * thGate;
        P.pYaw += _thPhase.pYaw * thGate;
        P.pRoll += _thPhase.pRoll * thGate;
        P.cYaw += _thPhase.cYaw * thGate;
        P.cPitch += _thPhase.cPitch * thGate;
        P.cRoll += _thPhase.cRoll * thGate;
        P.hPitch += Math.max(0, _thPhase.cPitch) * 0.95 * thGate;
        P.hRoll += _thPhase.cRoll * 0.35 * thGate;
      }
      // Melee slash torso counter-twist & shoulder lift/drop (high-right chamber -> diagonal cleave -> recovery)
      if (slashW > 0.001) {
        const su = m.slashU;
        let sTwist;
        let sPitch;
        let sRoll;
        if (su < 0.16) {
          const u = smooth01(su / 0.16);
          sTwist = 0.42 * u;
          sPitch = -0.09 * u;
          sRoll = -0.10 * u;
        } else if (su < 0.66) {
          const u = smooth01((su - 0.16) / 0.50);
          sTwist = lerp(0.42, -0.58, u);
          sPitch = lerp(-0.09, 0.18, u);
          sRoll = lerp(-0.10, 0.14, u);
        } else {
          const u = smooth01((su - 0.66) / 0.34);
          sTwist = lerp(-0.58, 0, u);
          sPitch = lerp(0.18, 0, u);
          sRoll = lerp(0.14, 0, u);
        }
        P.cYaw += sTwist * slashW * (1 - 0.55 * pe);
        P.cPitch += sPitch * slashW * (1 - 0.65 * pe);
        P.cRoll += sRoll * slashW * (1 - 0.70 * pe);
      }
      // Edge-triggered shoulder-PTT radio-key gesture: only calm/moving upright states, immediate yield otherwise
      const pttBusy = (
        m.recoilT <= 0.3
        || reloading || m.reloadK > 0.05
        || shieldUp || m.shieldK > 0.05
        || m.throwT < THROW_DUR
        || isHealing || m.healK > 0.05 || isHealed
        || inSiteChan || m.workK > 0.05
        || evT > 0 || m.evKind > 0
        || ag.prone || wantProne || pk > 0.05
        || ag.vaulting || m.vaultP > 0.05
        || meleeAnim > 0 || m.slashK > 0.05
        || drawCd > 0 || m.drawK > 0.05
        || blind || m.blindK > 0.05 || bSnap > 0.05
        || dCheck > 0.05 || flRibW > 0.05 || flFlingW > 0.05 || bf > 0.05
      );
      if (pttBusy && m.pttT < PTT_DUR) m.pttT = 9;
      const pttW = (!pttBusy && m.pttT < PTT_DUR)
        ? evalPttEnvelope(m.pttT) * fireGate * (1 - m.reloadK) * (1 - m.shieldK)
          * (1 - wk) * (1 - tk) * (1 - hk) * (1 - patientW) * (1 - slashW) * (1 - m.drawK)
          * (1 - shieldEyeW) * (1 - dCheck) * (1 - braceW) * (1 - flRibW) * (1 - flFlingW)
          * (1 - bf) * (1 - spr) * up * vGate
        : 0;
      if (pttW > 0.001) {
        P.hPitch += 0.05 * pttW;
        P.hRoll -= 0.07 * pttW;
      }
      solveTorso(P);

      // ---- feet
      const F = P.foot;
      // Only engage downward right-knee kneel pole once pelvis is near kneeling height (eliminates floor clip & 2-frame snap)
      const kneelLeg = effKneel * (1 - smooth01(pk / 0.28)) * smooth01((P.py - 0.36) / 0.085);
      const dropKneeW = smooth01((pk - 0.06) / 0.22) * (1 - smooth01((pk - 0.58) / 0.30)) * proneDownW;
      const driveL = smooth01((0.84 - pk) / 0.24) * (1 - smooth01((0.30 - pk) / 0.28)) * proneUpW;
      const driveR = smooth01((0.78 - pk) / 0.24) * (1 - smooth01((0.22 - pk) / 0.22)) * proneUpW;
      const transBell = smooth01(pk / 0.14) * (1 - smooth01((pk - 0.84) / 0.16));
      const cr = Math.cos(relLeg);
      const sr = Math.sin(relLeg);
      const gaitW = mvK * up * (1 - vs);
      // Trailing-foot heel rise and reach-driven pelvis drop so grounded feet stay planted without locking the knee
      let reqDrop = 0;
      if (gaitW > 1e-5) {
        const reachSq = LEG_REACH * LEG_REACH;
        for (let s = 0; s < 2; s++) {
          const dxw = (m.ftx[s] - ag.x) / BODY_SCALE;
          const dzw = (m.ftz[s] - ag.y) / BODY_SCALE;
          const ax0 = dxw * cy + dzw * sy;
          const az0 = -dxw * sy + dzw * cy;
          const hx = P.hip[s * 3];
          const hy = P.hip[s * 3 + 1];
          const hz = P.hip[s * 3 + 2];
          const mvDirX = sp > 0.01 ? (m.vx * cy + m.vz * sy) / sp : cr;
          const mvDirZ = sp > 0.01 ? (-m.vx * sy + m.vz * cy) / sp : sr;
          const stAlign = absLat * (1 - m.backW) * clamp(fwd + 0.5, 0, 1);
          let trX = lerp(cr, mvDirX, stAlign);
          let trZ = lerp(sr, mvDirZ, stAlign);
          const trInv = 1 / (Math.hypot(trX, trZ) || 1);
          trX *= trInv;
          trZ *= trInv;
          const trail = -((ax0 - hx) * trX + (az0 - hz) * trZ);
          // late swing counts too, so a foot that lands behind the hip (back-pedalling) arrives on its toe
          const lateStart = lerp(0.72, 0.62, m.backW);
          const late = m.fmode[s] === 1 ? smooth01((m.fsw[s] - lateStart) / (1 - lateStart)) : 0;
          const fwdRollGate = lerp(1, 0.35, smooth01((absLat - 0.55) / 0.40));
          const rollTgt = (m.fmode[s] === 0 ? 1 : late) * smooth01((trail - ROLL_START) / ROLL_SPAN) * ROLL_MAX * gaitW * (1 - effKneel) * lerp(1, 0.80, m.backW) * fwdRollGate;
          m.froll[s] += (rollTgt - m.froll[s]) * (rollTgt > m.froll[s] ? kRollUp : kFast);
          const aRoll = m.froll[s] * up * (1 - vs);
          let ax = ax0;
          let ay = ANKLE_H + m.fty[s];
          let az = az0;
          if (aRoll > 1e-5) {
            const cA = Math.cos(aRoll);
            const sA = Math.sin(aRoll);
            const du = TOE_PIVOT * (1 - cA) + ANKLE_H * sA;
            ax += cr * du;
            az += sr * du;
            ay += TOE_PIVOT * sA - ANKLE_H * (1 - cA);
          }
          // Full weight in stance; pre-ramp in late swing so touchdown does not pop the pelvis
          const gW = gaitW * (m.fmode[s] === 0 ? 1 : late);
          if (gW > 1e-5) {
            const rhSq = (ax - hx) * (ax - hx) + (az - hz) * (az - hz);
            const maxDy = Math.sqrt(Math.max(0.04, reachSq - Math.min(rhSq, reachSq - 0.04)));
            const need = (hy - ay) - maxDy;
            if (need > 0) {
              const d = need * gW;
              if (d > reqDrop) reqDrop = d;
            }
          }
        }
        if (reqDrop > PELVIS_DROP_MAX) reqDrop = PELVIS_DROP_MAX;
      } else {
        m.froll[0] *= (1 - kFast);
        m.froll[1] *= (1 - kFast);
        if (m.froll[0] < 1e-7) m.froll[0] = 0;
        if (m.froll[1] < 1e-7) m.froll[1] = 0;
      }
      m.pelDrop += (reqDrop - m.pelDrop) * (reqDrop > m.pelDrop ? kDropDn : kMed);
      if (reqDrop === 0 && m.pelDrop < 1e-7) m.pelDrop = 0;
      if (gaitW > 0.5) {
        const hardReachSq = 0.786 * 0.786;
        let hardDrop = 0;
        for (let s = 0; s < 2; s++) {
          if (m.fmode[s] !== 0) continue;
          const dxw = (m.ftx[s] - ag.x) / BODY_SCALE;
          const dzw = (m.ftz[s] - ag.y) / BODY_SCALE;
          let ax = dxw * cy + dzw * sy;
          let ay = ANKLE_H + m.fty[s];
          let az = -dxw * sy + dzw * cy;
          const aRoll = m.froll[s] * up * (1 - vs);
          if (aRoll > 1e-5) {
            const cA = Math.cos(aRoll), sA = Math.sin(aRoll);
            const du = TOE_PIVOT * (1 - cA) + ANKLE_H * sA;
            ax += cr * du; az += sr * du;
            ay += TOE_PIVOT * sA - ANKLE_H * (1 - cA);
          }
          const hx = P.hip[s * 3], hy = P.hip[s * 3 + 1], hz = P.hip[s * 3 + 2];
          const rhSq = (ax - hx) * (ax - hx) + (az - hz) * (az - hz);
          if (rhSq < hardReachSq) {
            const need = (hy - ay) - Math.sqrt(hardReachSq - rhSq);
            if (need > hardDrop) hardDrop = need;
          }
        }
        if (hardDrop > m.pelDrop) m.pelDrop = Math.min(hardDrop, PELVIS_DROP_MAX);
      }
      const pelDrop = m.pelDrop * up * (1 - vs);
      if (pelDrop > 0) {
        // solveTorso is linear in P.py with unit Y slope, so shifting the solved joints avoids re-solving frames
        P.py -= pelDrop;
        P.hip[1] -= pelDrop; P.hip[4] -= pelDrop;
        P.chest[1] -= pelDrop;
        P.shoulder[1] -= pelDrop; P.shoulder[4] -= pelDrop;
        P.neck[1] -= pelDrop;
        P.headTop -= pelDrop;
      }
      for (let s = 0; s < 2; s++) {
        const o = s * 9;
        const dxw = (m.ftx[s] - ag.x) / BODY_SCALE;
        const dzw = (m.ftz[s] - ag.y) / BODY_SCALE;
        let ax = dxw * cy + dzw * sy;
        let ay = ANKLE_H + m.fty[s];
        let az = -dxw * sy + dzw * cy;
        const aRoll = m.froll[s] * up * (1 - vs);
        if (aRoll > 1e-5) {
          const cA = Math.cos(aRoll);
          const sA = Math.sin(aRoll);
          const du = TOE_PIVOT * (1 - cA) + ANKLE_H * sA;
          ax += cr * du;
          az += sr * du;
          ay += TOE_PIVOT * sA - ANKLE_H * (1 - cA);
        }
        // Pull long swing targets radially toward the hip so the knee visibly folds in mid-swing
        m.fswW[s] += ((m.fmode[s] === 1 ? 1 : 0) - m.fswW[s]) * (m.fmode[s] === 1 ? kSwingIn : kFast); // eased both ways: no step at toe-off
        if (m.fswW[s] < 1e-7) m.fswW[s] = 0;
        const swW = m.fswW[s] * gaitW;
        if (swW > 1e-4) {
          const hx = P.hip[s * 3];
          const hy = P.hip[s * 3 + 1];
          const hz = P.hip[s * 3 + 2];
          const rx = ax - hx;
          const ry = ay - hy;
          const rz = az - hz;
          const d = Math.hypot(rx, ry, rz);
          const rSw = LEG_REACH - (0.07 + 0.05 * run) * Math.sin(Math.PI * m.fsw[s]);
          if (d > rSw && d > 1e-5) {
            const sc = lerp(1, rSw / d, swW);
            ax = hx + rx * sc;
            ay = hy + ry * sc;
            az = hz + rz * sc;
          }
        }
        // toes drop while the foot is in the air (heel kick); trailing stance rolls over the toe; pivot step rolls toe; kneeling foot rests on its toes
        let tp = Math.max(clamp(m.fty[s] * 3.2, 0, 1.0), aRoll) + 0.14 * m.backW * clamp(m.fty[s] * 4, 0, 1);
        if (m.fmode[s] === 2) tp = Math.max(tp, 0.35 * Math.sin(Math.PI * m.fs0[s]));
        if (s === 0 && brake > 0.15 && m.fmode[0] === 0 && kneel < 0.5) {
          const brDig = smooth01((brake - 0.15) / 0.45) * (1 - kneel) * Math.max(0, bFwd);
          tp = lerp(tp, -0.22, brDig);
        }
        let kx = cr;
        let ky = 0.3;
        let kz = sr;
        if (s === 1 && kneelLeg > 0.001) {
          const kn = kneelLeg * (m.fmode[1] === 0 ? 1 : 0.5);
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
        const legWDown = s ? smooth01((pk - 0.16) / 0.68) : smooth01((pk - 0.24) / 0.68);
        const legWUp = s ? smooth01((pk - 0.10) / 0.62) : smooth01((pk - 0.24) / 0.60);
        const legW = legWUp * proneUpW + legWDown * proneDownW;
        const sgn = s ? 1 : -1;
        if (legW > 0) {
          // prone: legs trail flat behind, toes out; crawl adds asymmetric heel-kick & toe-dig
          const pull = Math.max(0, s ? -scr : scr);
          const push = Math.max(0, s ? scr : -scr);
          const liftCrawl = Math.max(0, s ? -ccr : ccr);
          ax = lerp(ax, P.px - 0.75 + 0.27 * pull, legW);
          ay = lerp(ay, 0.05 + 0.065 * liftCrawl + 0.025 * pull, legW);
          az = lerp(az, sgn * (0.17 + 0.17 * pull), legW);
          tx = lerp(tx, -0.8 + 0.18 * push, legW);
          ty = lerp(ty, -0.12 - 0.42 * push + 0.22 * liftCrawl, legW);
          tz = lerp(tz, sgn * (0.58 - 0.16 * push), legW);
          kx = lerp(kx, 0.3, legW);
          ky = lerp(ky, 0.08 + 0.06 * pull, legW);
          kz = lerp(kz, sgn, legW);
        }
        // Directional athletic knee/foot clearance during prone drop & push-up (strictly 0 at pk=0 and pk=1)
        // Slight outward ankle sweep keeps foot-to-hip non-collinear with knee pole (zero 180-deg IK flip)
        const legSweep = legW * (1 - legW) * 4;
        if (legSweep > 0.001) {
          az += sgn * 0.14 * legSweep;
          kx = lerp(kx, 0.55, 0.5 * legSweep);
          ky = Math.max(ky, 0.28 * legSweep);
          kz += sgn * 0.95 * legSweep;
        }
        if (dropKneeW > 0.001) {
          kx += 0.35 * dropKneeW;
          ky += 0.25 * dropKneeW;
          kz += sgn * 0.85 * dropKneeW;
          if (s === 1) ay += 0.03 * dropKneeW;
        }
        if (!s && driveL > 0.001) {
          ax += 0.14 * driveL;
          az -= 0.08 * driveL;
          ay += 0.035 * Math.sin(Math.PI * smooth01((0.80 - pk) / 0.42)) * driveL;
          kx += 0.45 * driveL;
          ky += 0.30 * driveL;
          kz -= 0.75 * driveL;
        }
        if (s && driveR > 0.001) {
          az += 0.08 * driveR;
          ay += 0.04 * driveR;
          kx += 0.35 * driveR;
          ky += 0.35 * driveR;
          kz += 0.95 * driveR;
        }
        if (transBell > 0.001 && cK > 0.001) {
          ky += 0.20 * transBell * cK;
          kz += sgn * 0.55 * transBell * cK;
        }
        if (evSlideW > 0.001) {
          if (s === 0) {
            // Athletic knee-slide: lead leg extended low forward
            ax = lerp(ax, 0.52, evSlideW);
            ay = lerp(ay, ANKLE_H, evSlideW);
            az = lerp(az, -0.10, evSlideW);
            tp = lerp(tp, -0.16, evSlideW);
          } else {
            // Trailing knee tucked tight beneath pelvis
            ax = lerp(ax, -0.18, evSlideW);
            ay = lerp(ay, 0.075, evSlideW);
            az = lerp(az, 0.17, evSlideW);
            tp = lerp(tp, 1.05, evSlideW);
            kx = lerp(kx, 0.20, evSlideW);
            ky = lerp(ky, -0.82, evSlideW);
            kz = lerp(kz, 0.25, evSlideW);
          }
        }
        if (evCrollW > 0.001) {
          // Tuck knees tight toward chest during forward combat roll
          ax = lerp(ax, s ? -0.06 : 0.06, evCrollW);
          ay = lerp(ay, 0.14, evCrollW);
          az = lerp(az, sgn * 0.14, evCrollW);
          tp = lerp(tp, 0.65, evCrollW);
        }
        F[o] = ax; F[o + 1] = ay; F[o + 2] = az;
        F[o + 3] = tx; F[o + 4] = ty; F[o + 5] = tz;
        F[o + 6] = kx; F[o + 7] = ky; F[o + 8] = kz;
      }

      // ---- pivot-about-handle shield transform (computed BEFORE weapon & hand IK so left hand locks at 0 m!)
      const sk = smooth01(m.shieldK);
      rig.shieldGroup.visible = m.shieldK > 0.05 || shieldUp;
      let shHx = 0;
      let shHy = 0;
      let shHz = 0;
      if (rig.shieldGroup.visible) {
        // Crouched, the board clears the forward knee; on the move it sinks with the lean, so the eyes stay at the viewport
        shHx = lerp(P.px + 0.22, P.px + 0.43 + 0.045 * cK, sk) - 0.05 * sf - 0.09 * shPeek;
        shHy = lerp(P.py + 0.18, P.py + 0.28, sk) + shBobY - 0.075 * cK * shAdv;
        shHz = lerp(P.pz - 0.34, P.pz - 0.063, sk) + shSwayZ - 0.14 * shPeek;
        _shEul.set(
          0.05 * shAdv * sg,
          Math.min(1.15, lerp(0.95, 0, sk) + 0.72 * shPeek) + clamp(slz, -1, 1) * 0.16 * sf,
          lerp(-0.18, 0, sk) + 0.10 * sf - 0.10 * shPeek + 0.03 * shAdv * Math.cos(2 * gp),
        );
        rig.shieldGroup.scale.setScalar(SH_SCALE);
        rig.shieldGroup.quaternion.setFromEuler(_shEul);
        _shOff.set(SH_HX, SH_HY, SH_HZ).multiplyScalar(SH_SCALE).applyQuaternion(rig.shieldGroup.quaternion);
        rig.shieldGroup.position.set(shHx - _shOff.x, shHy - _shOff.y, shHz - _shOff.z);
      }

      // ---- weapon: blend of the aimed, sprint (high port), shield (outboard-right), prone, sling, throw, draw & slash holds
      const S = P.shoulder;
      const C = P.chest;
      const aimBob = 0.012 * (1 - 0.65 * cK) * mvK * Math.sin(2 * gp + 0.6) + 0.005 * breath;
      let gx = S[3] + 0.285;
      let gy = S[4] - 0.052 + aimBob - 0.045 * lk;
      let gz = S[5] - 0.050;
      let wYaw = 0.012 * Math.sin(tNow * 1.3 + aid * 2.1) * (1 - mvK);
      let wPitch = 0.01 * breath;
      let wRoll = 0;
      const roleWeapW = (m.pistolK > 0 || m.knifeK > 0 || slashW > 0)
        ? roleW * (1 - m.reloadK) * (1 - m.pistolK) * (1 - m.knifeK) * (1 - slashW)
        : roleW * (1 - m.reloadK);
      if (roleWeapW > 0.001) {
        gx += ROLE_WEAP_X[role] * roleWeapW;
        gy += (ROLE_WEAP_Y[role] + (idHash(aid, 5) - 0.5) * 0.012) * roleWeapW;
        wPitch += ROLE_WEAP_PITCH[role] * roleWeapW;
        wRoll += ROLE_WEAP_ROLL[role] * roleWeapW;
      }
      if (ikB > 0) {
        gy += _idle[12] * ikB;
        gz += _idle[13] * ikB;
        wYaw += _idle[9] * ikB;
        wPitch += _idle[10] * ikB;
        wRoll += _idle[11] * ikB;
      }
      const pistolW = m.pistolK * up * (1 - wSpr) * (1 - wSh);
      if (pistolW > 0.001) {
        gx += 0.095 * pistolW;
        gy += 0.022 * pistolW;
        gz = lerp(gz, C[2] + 0.030, pistolW);
      }
      if (wSpr > 0.001) {
        // across the chest, muzzle low on the left, clear of the knees; it swings with the shoulders
        gx = lerp(gx, C[0] + 0.17 + 0.03 * sg, wSpr);
        gy = lerp(gy, C[1] + 0.07 + 0.02 * Math.sin(2 * gp), wSpr);
        gz = lerp(gz, C[2] + 0.17, wSpr);
        wYaw = lerp(wYaw, -0.95 + 0.12 * sg, wSpr);
        wPitch = lerp(wPitch, -0.24, wSpr);
        wRoll = lerp(wRoll, -0.25, wSpr);
      }
      if (carryW > 0.001) {
        // high enough to stay clear of the legs, and near enough to the facing to show it from above
        gx = lerp(gx, C[0] + 0.23 + 0.02 * sg, carryW);
        gy = lerp(gy, C[1] + 0.09, carryW);
        gz = lerp(gz, C[2] + 0.12, carryW);
        wYaw = lerp(wYaw, -0.26 + 0.06 * sg, carryW);
        wPitch = lerp(wPitch, -0.30, carryW);
        wRoll = lerp(wRoll, -0.12, carryW);
      }
      const wShGun = wSh * (1 - 0.88 * shPeek);
      if (wShGun > 0.001) {
        const zSwayPad = Math.max(0, shSwayZ);
        if (wIdx === 3) {
          gx = lerp(gx, C[0] + 0.22, wShGun);
          gy = lerp(gy, C[1] + 0.14, wShGun);
          gz = lerp(gz, C[2] + 0.375 + zSwayPad, wShGun);
          wYaw = lerp(wYaw, 0.02, wShGun);
          wPitch = lerp(wPitch, -0.08, wShGun);
        } else {
          // Exact gy & wPitch preserve speed-0 _MAIN_STANDING_GAIT.shield muz_y while clearing CT/T shield wings outboard
          gx = lerp(gx, C[0] + 0.15, wShGun);
          gy = lerp(gy, C[1] + 0.03, wShGun);
          gz = lerp(gz, C[2] + 0.375 + zSwayPad, wShGun);
          wYaw = lerp(wYaw, 0.03, wShGun);
          wPitch = lerp(wPitch, -0.35, wShGun);
        }
      }
      if (shPeek > 0.001) {
        gx += 0.14 * shPeek;
        gy += 0.05 * shPeek;
        gz += 0.24 * shPeek;
        wYaw -= 0.05 * shPeek;
        wRoll -= 0.14 * shPeek;
      }
      const peWDown = smooth01((pk - 0.10) / 0.84);
      const peWUp = 1 - smooth01((0.92 - pk) / 0.72);
      const peW = peWUp * proneUpW + peWDown * proneDownW;
      if (peW > 0.001) {
        gx = lerp(gx, S[3] + 0.285 + 0.03 * scr - 0.035 * prKick, peW);
        gy = lerp(gy, S[4] - 0.052 + 0.003 * breath * prIdle + 0.014 * Math.abs(ccr) + 0.024 * prKick, peW);
        gz = lerp(gz, S[5] - 0.050 + 0.025 * ccr, peW);
        wYaw = lerp(wYaw, 0.06 * scr, peW);
        wPitch = lerp(wPitch, 0.055 * prKick + 0.07 * prDs + 0.03 * ccr, peW);
        wRoll = lerp(wRoll, -0.08 * ccr + 0.06 * prKick, peW);
      }
      if (downDip > 0.001) {
        gy -= 0.045 * downDip;
        wPitch -= 0.06 * downDip;
      }
      if (downBraceW > 0.001) {
        gy += 0.045 * downBraceW;
        gz += 0.055 * downBraceW;
        wPitch += 0.18 * downBraceW;
        wRoll += 0.28 * downBraceW;
      }
      if (upBraceW > 0.001) {
        gx -= 0.06 * upBraceW;
        gy += 0.055 * upBraceW;
        gz += 0.065 * upBraceW;
        wPitch += 0.22 * upBraceW;
        wRoll += 0.34 * upBraceW;
      }
      // Knife ready stance (low-forward right hand, blade flat facing up toward overhead camera)
      const knifeW = m.knifeK * (1 - wSh) * (1 - wk) * (1 - tk);
      if (knifeW > 0.001) {
        const kUp = knifeW * up;
        if (kUp > 0.001) {
          gx = lerp(gx, C[0] + lerp(0.24, 0.18 + 0.06 * sg, wSpr), kUp);
          gy = lerp(gy, C[1] + lerp(0.04, 0.02, wSpr), kUp);
          gz = lerp(gz, C[2] + lerp(0.21, 0.24, wSpr), kUp);
        }
        wYaw = lerp(wYaw, lerp(-0.22, -0.15, wSpr), knifeW);
        wPitch = lerp(wPitch, lerp(0.12, -0.10, wSpr), knifeW);
        wRoll = lerp(wRoll, 1.35, knifeW);
      }
      // Aim-sweep, acceleration/braking & lateral cut-turn weapon inertia
      const inertK = up * (1 - m.reloadK) * (1 - wk) * (1 - tk);
      if (inertK > 0.001) {
        const brInert = brake * inertK * (1 - wSh);
        wYaw -= clamp(m.turnRate * 0.028, -0.18, 0.18) * inertK + 0.06 * bFwd * brInert;
        wPitch -= 0.11 * bFwd * brInert;
        wRoll += (clamp(m.turnRate * 0.032, -0.2, 0.2) + 0.14 * aLat) * inertK + (0.09 * bFwd - 0.14 * bLat) * brInert;
        gx += -0.032 * aFwd * inertK + 0.058 * bFwd * brInert;
        gy -= 0.048 * brInert;
        gz -= (clamp(m.turnRate * 0.008, -0.04, 0.04) + 0.028 * aLat) * inertK;
      }
      // Multi-phase tactical reload weapon tilt (synced to spent-mag release, seat-tap & bolt/slide rack)
      if (rk > 0.001) {
        if (wIdx === 0) {
          const portK = rk * (1 - smooth01((reloadProg - 0.78) / 0.12));
          wRoll += 0.72 * portK + 0.22 * (rk - portK);
          wPitch += 0.52 * portK + 0.28 * (rk - portK);
          wYaw += 0.16 * rk;
          gx -= 0.05 * rk;
          gy -= 0.03 * rk;
        } else {
          const endFade = reloading ? (1 - smooth01((reloadProg - 0.92) / 0.08)) : 0;
          const baseRoll = wIdx === 3 ? 0.62 : 0.48;
          const rackRoll = wIdx === 2 ? 0.30 : (wIdx === 1 ? 0.24 : 0.18);
          const rackBack = wIdx === 2 ? 0.038 : 0.025;
          wPitch += (0.34 * endFade + 0.11 * rTap - 0.08 * rRack) * rk;
          wYaw += 0.22 * endFade * rk;
          wRoll += (baseRoll * endFade + 0.09 * rStrip - rackRoll * rRack) * rk;
          gx -= (0.06 * endFade + rackBack * rRack) * rk;
          gy += (-0.015 * endFade - 0.018 * rStrip + 0.042 * rTap) * rk;
        }
      }
      // blind: slack one-handed low-right rifle hang; recoil: kick back and up + burst climb + DMR cheek re-weld + SG pump cant; strafe counter-roll; helmet-dink jolt; suppression & cover rifle tuck
      wPitch += -0.62 * m.blindK - 0.20 * bSnap + 0.10 * _blReact.tremor * blindGate + kick * (RECOIL_PITCH[m.recoilW] ?? 0.11) + burstClimb + 0.085 * ds + 0.14 * dWhip;
      wYaw += 0.11 * dd * dWhip + 0.14 * _blReact.sway * blindGate;
      wRoll += -0.14 * pump - 0.11 * strafe * (1 - rk) * (1 - wk) * (1 - tk) + 0.22 * dd * dWhip;
      if (kick > 0) wRoll += (m.recoilW === 3 ? 0.09 : 0.05) * kick * (1 - pe);
      if (burstClimb > 0) wRoll += ((m.burstN & 1) ? 1 : -1) * 0.025 * m.burstK;
      if (dWhip > 0.001) {
        gx -= 0.03 * dWhip;
        gy += 0.025 * dWhip;
      }
      if (spW > 0.001) {
        gx -= 0.035 * spW;
        gy -= 0.02 * spW;
      }
      if (covW > 0.001) {
        gx -= 0.03 * covW;
        wRoll += 0.08 * covW;
      }
      if (bk > 0.001 || bSnap > 0.001) {
        wRoll += 0.34 * bk + 0.14 * bSnap + 0.08 * _blReact.tremor * blindGate;
        gz += 0.11 * bk + 0.05 * bSnap;
        gy -= 0.04 * bk + 0.03 * bSnap;
      }
      // Low-profile crouch-sneak CQB weapon tuck & counter-roll stabilization
      const sneakW = sneak * (1 - wSh) * (1 - wSpr) * (1 - rk) * (1 - wk) * (1 - tk);
      if (sneakW > 0.001) {
        gx -= 0.022 * sneakW;
        gy += 0.018 * sneakW;
        wPitch += 0.035 * sneakW;
        wRoll -= 0.055 * sneakW * sg;
      }
      // Expressive CQB corner-lean cant & cheek-weld shift (compensates S[4] height roll on left vs right)
      if (absLe > 0.001) {
        wRoll += 0.50 * lePos - 0.58 * leNeg;
        gz += 0.032 * lePos - 0.075 * leNeg;
        gx += 0.015 * lePos + 0.018 * leNeg;
        gy += 0.018 * lePos - 0.045 * leNeg;
        wYaw += 0.025 * le;
      }
      // Field-medic buddy-heal low-right rifle sling
      if (hk > 0.001) {
        gy += medicBraceY * hk;
        gz += 0.14 * hk;
        wPitch -= 0.40 * hk;
        wYaw += 0.25 * hk;
      }
      // Plant / defuse floor-safe weapon sling tucked snug against right flank/thigh (clears knee & floor)
      if (wk > 0.001) {
        const slingY = Math.max(0.28, P.py + 0.16);
        const maxDownPitch = -Math.asin(clamp((slingY - 0.09) / Math.max(0.25, weaponMuzzle(dispW, team) * WEAPON_SCALE), 0.18, 0.85));
        gx = lerp(gx, P.px + 0.04, wk);
        gy = lerp(gy, slingY, wk);
        gz = lerp(gz, P.pz + 0.16, wk);
        wYaw = lerp(wYaw, 0.32, wk);
        wPitch = lerp(wPitch, Math.max(-0.68, maxDownPitch * 0.88), wk);
        wRoll = lerp(wRoll, 0.18, wk);
      }
      if (evSlideW > 0.001) {
        const relSlide = wrapPi(m.evDir - m.torsoYaw);
        wPitch -= 0.38 * evSlideW * Math.cos(relSlide);
        wRoll += 0.38 * evSlideW * Math.sin(relSlide);
        gy -= 0.05 * evSlideW;
      }
      // Throw low-ready weapon hold cradled tightly across left chest (reachable by support arm for DMR too)
      if (tk > 0.001) {
        gx = lerp(gx, C[0] + 0.12, tk);
        gy = lerp(gy, C[1] + 0.01, tk);
        gz = lerp(gz, C[2] - 0.10, tk);
        wPitch = lerp(wPitch, -0.42, tk);
        wYaw = lerp(wYaw, -0.34, tk);
        wRoll = lerp(wRoll, -0.26, tk);
      }
      if (evProllW > 0.001 || evCrollW > 0.001) {
        const tuckW = Math.max(evProllW, evCrollW);
        gx = lerp(gx, C[0] + 0.14, tuckW * 0.65);
        gy = lerp(gy, C[1] + 0.02, tuckW * 0.65);
        gz = lerp(gz, C[2] + 0.02, tuckW * 0.80);
        // Tuck long barrel snugly parallel to the actual body-local roll axis so lateral rolls never rocket the body upward
        if (evCrollW > 0.001 && dispW < 3) {
          const relEv = wrapPi(m.evDir - m.torsoYaw);
          let axX = Math.sin(relEv);
          let axZ = -Math.cos(relEv);
          if (axX * 0.5 + axZ * 0.866 < 0) { axX = -axX; axZ = -axZ; }
          const tuckYaw = Math.atan2(axZ, axX);
          wYaw = lerp(wYaw, tuckYaw, evCrollW * 0.92);
          wPitch = lerp(wPitch, 0.0, evCrollW * 0.85);
        }
      }
      // Per-weapon draw arcs: pistol right-hip holster pull, knife cross-chest sheath, rifle low-ready bring-up
      const drawW = m.drawK * (1 - wk) * (1 - tk) * (1 - slashW) * (1 - wSh);
      if (drawW > 0.001) {
        if (wIdx === 3) {
          gx -= 0.06 * drawW;
          gy -= lerp(0.24, 0.06, pe) * drawW;
          gz += 0.14 * drawW;
          wPitch -= 0.85 * drawW;
          wYaw += 0.30 * drawW;
        } else if (wIdx === 4) {
          gx -= 0.08 * drawW;
          gy -= lerp(0.14, 0.05, pe) * drawW;
          gz -= 0.10 * drawW;
          wPitch -= 0.55 * drawW;
          wYaw -= 0.65 * drawW;
          wRoll += 0.45 * drawW;
        } else {
          gy -= lerp(0.14, 0.06, pe) * drawW;
          wPitch -= 0.75 * drawW;
        }
      }
      // Differentiated combat flinch weapon disruption (knock off-axis on armor break / shield shatter, dip on heavy flesh)
      const wFlGate = (1 - wk) * (1 - tk) * (1 - slashW) * (1 - 0.65 * pe);
      if (wFlGate > 0.001 && (flWP !== 0 || flWR !== 0 || flWX !== 0 || flWY !== 0)) {
        wPitch += flWP * wFlGate;
        wRoll += flWR * wFlGate;
        gx += flWX * wFlGate;
        gy += flWY * wFlGate;
      }
      // Melee slash arc: 3/4 canted high-right chamber -> diagonal cleave to low-left -> recovery
      if (slashW > 0.001) {
        const su = m.slashU;
        let sfx;
        let sfy;
        let sfz;
        let sYaw;
        let sPitch;
        let sRoll;
        if (su < 0.16) {
          const u = smooth01(su / 0.16);
          sfx = lerp(0.18, 0.06, u);
          sfy = lerp(0.12, 0.34, u);
          sfz = lerp(0.22, 0.38, u);
          sYaw = lerp(0.24, 0.82, u);
          sPitch = lerp(0.10, 0.44, u);
          sRoll = lerp(0.76, 0.72, u);
        } else if (su < 0.66) {
          const u = smooth01((su - 0.16) / 0.50);
          const arc = Math.sin(u * Math.PI);
          sfx = lerp(0.06, 0.24, u) + 0.20 * arc;
          sfy = lerp(0.34, 0.04, u) + 0.03 * arc;
          sfz = lerp(0.38, -0.18, u);
          sYaw = lerp(0.82, -1.48, u);
          sPitch = lerp(0.44, -0.44, u);
          sRoll = lerp(0.72, 0.82, u) + 0.05 * arc;
        } else {
          const u = smooth01((su - 0.66) / 0.34);
          sfx = lerp(0.24, 0.22, u);
          sfy = lerp(0.04, 0.10, u);
          sfz = lerp(-0.18, 0.12, u);
          sYaw = lerp(-1.48, -0.22, u);
          sPitch = lerp(-0.44, 0.08, u);
          sRoll = lerp(0.82, 0.76, u);
        }
        const stx = pe > 0.001 ? lerp(C[0] + sfx, PRONE_X + 0.58 + sfx * 0.55, pe) : C[0] + sfx;
        const sty = pe > 0.001 ? lerp(C[1] + sfy, 0.22 + sfy * 0.28, pe) : C[1] + sfy;
        let stz = pe > 0.001 ? lerp(C[2] + sfz, sfz * 0.72, pe) : C[2] + sfz;
        const sPitchEff = pe > 0.001 ? sPitch * lerp(1, 0.45, pe) : sPitch;
        if (wSh > 0.001) {
          stz = lerp(stz, Math.max(stz, C[2] + 0.52), wSh);
          sYaw = lerp(sYaw, Math.max(sYaw, -0.25), wSh);
        }
        gx = lerp(gx, stx, slashW);
        gy = lerp(gy, sty, slashW);
        gz = lerp(gz, stz, slashW);
        wYaw = lerp(wYaw, sYaw, slashW);
        wPitch = lerp(wPitch, sPitchEff, slashW);
        wRoll = lerp(wRoll, sRoll, slashW);
      }
      wPitch = clamp(wPitch, -1.35, 1.35);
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
      const kickBack = kick * (RECOIL_KICK[m.recoilW] ?? 0.07);
      gx -= fx * kickBack;
      gy -= fy * kickBack;
      gz -= fz * kickBack;
      setBoneXY(rig.weapon, gx, gy, gz, fx, fy, fz, ux, uy, uz);

      // ---- hands follow the weapon / reload / shield / blind / throw / plant-defuse work
      const H = P.hand;
      const ws = WEAPON_SCALE;
      // trigger hand on the grip (or centered on handle for knife / slash)
      let rx = gx - ux * 0.05 * ws;
      let ry = gy - uy * 0.05 * ws;
      let rz = gz - uz * 0.05 * ws;
      if (m.knifeK > 0.001 || slashW > 0.001) {
        const nk = clamp(m.knifeK + slashW, 0, 1);
        rx = lerp(rx, gx, nk);
        ry = lerp(ry, gy, nk);
        rz = lerp(rz, gz, nk);
      }
      if (m.pistolK > 0.001) {
        // Scale pistol trigger-hand offset with each sidearm's real length/height so palms stay seated.
        const upG = 0.018 * (SIDEARM_SCALE_YZ_BY_TEAM[team] / 0.76) * ws * m.pistolK * (1 - slashW);
        const backG = (team === 0 ? 0.0072 : 0.0115) * ws * m.pistolK * (1 - slashW);
        rx += ux * upG - fx * backG;
        ry += uy * upG - fy * backG;
        rz += uz * upG - fz * backG;
      }
      // support hand under the barrel (+ SG post-shot pump-action forend rack, or two-hand pistol wrap)
      const sup = WEAPON_SUPPORT[wIdx] * ws;
      const supY = WEAPON_SUPPORT_Y[wIdx] * ws;
      let lx = gx + fx * sup + ux * supY;
      let ly = gy + fy * sup + uy * supY;
      let lz = gz + fz * sup + uz * supY;
      const rwx = fy * uz - fz * uy;
      const rwy = fz * ux - fx * uz;
      const rwz = fx * uy - fy * ux;
      if (m.pistolK > 0.001) {
        // The left palm cups the base of the grip, its fingers over the right hand's.
        const plx = rx + (fx * 0.008 - ux * 0.040 - rwx * 0.010) * ws;
        const ply = ry + (fy * 0.008 - uy * 0.040 - rwy * 0.010) * ws;
        const plz = rz + (fz * 0.008 - uz * 0.040 - rwz * 0.010) * ws;
        lx = lerp(lx, plx, m.pistolK);
        ly = lerp(ly, ply, m.pistolK);
        lz = lerp(lz, plz, m.pistolK);
      }
      // Sliding-along-barrel + soft-sphere left-hand IK reach clamp (applied BEFORE reload so exit/cancel is pop-free)
      if (wIdx < 4) {
        const wdx = lx - S[0];
        const wdy = ly - S[1];
        const wdz = lz - S[2];
        const d2 = wdx * wdx + wdy * wdy + wdz * wdz;
        if (d2 > ARM_IK_MAX * ARM_IK_MAX) {
          const b = wdx * fx + wdy * fy + wdz * fz;
          const disc = b * b - (d2 - ARM_IK_MAX * ARM_IK_MAX);
          const tHit = disc >= 0 ? b - Math.sqrt(disc) : b;
          const minSup = (wIdx === 3 ? -0.02 : wIdx === 0 ? 0.21 : 0.14) * ws;
          const curSup = (lx - gx) * fx + (ly - gy) * fy + (lz - gz) * fz;
          const tBack = Math.min(Math.max(tHit, 0), Math.max(0, curSup - minSup));
          lx -= fx * tBack;
          ly -= fy * tBack;
          lz -= fz * tBack;
          const rx2 = lx - S[0];
          const ry2 = ly - S[1];
          const rz2 = lz - S[2];
          const rd = Math.hypot(rx2, ry2, rz2);
          if (rd > ARM_IK_MAX) {
            const sc = ARM_IK_MAX / rd;
            lx = S[0] + rx2 * sc;
            ly = S[1] + ry2 * sc;
            lz = S[2] + rz2 * sc;
          }
        }
      }
      let sgRack = (wIdx === 0 && pump > 0.001) ? 0.027 * pump : 0;
      let magTx = 0;
      let magTy = 0;
      let magTz = 0;
      let magHasHand = false;
      if (rk > 0.001) {
        if (wIdx === 0) {
          // SG: 4 shell-loading shuttles (0..0.80) into underside gate, smooth blend to forend (0.80..0.86), then pump rack (0.86..0.97)
          if (reloadProg < 0.8) {
            const shU = (reloadProg / 0.8) * 4;
            const ph = shU - Math.floor(shU);
            const shK = smooth01(ph < 0.45 ? ph / 0.45 : 1 - (ph - 0.45) / 0.55);
            const gateX = gx + fx * 0.1 * ws - ux * 0.07 * ws;
            const gateY = gy + fy * 0.1 * ws - uy * 0.07 * ws;
            const gateZ = gz + fz * 0.1 * ws - uz * 0.07 * ws;
            const tx = lerp(gateX, C[0] + 0.2, shK);
            const ty = lerp(gateY, C[1] + 0.19, shK);
            const tz = lerp(gateZ, C[2], shK);
            const blend = rk * smooth01(reloadProg / 0.06);
            lx = lerp(lx, tx, blend);
            ly = lerp(ly, ty, blend);
            lz = lerp(lz, tz, blend);
          } else if (reloadProg < 0.86) {
            const gateX = gx + fx * 0.1 * ws - ux * 0.07 * ws;
            const gateY = gy + fy * 0.1 * ws - uy * 0.07 * ws;
            const gateZ = gz + fz * 0.1 * ws - uz * 0.07 * ws;
            const bOut = smooth01((reloadProg - 0.80) / 0.06);
            const blend = rk * (1 - bOut);
            lx = lerp(lx, gateX, blend);
            ly = lerp(ly, gateY, blend);
            lz = lerp(lz, gateZ, blend);
          } else if (reloadProg < 0.97) {
            const rlPump = Math.sin(((reloadProg - 0.86) / 0.11) * Math.PI);
            sgRack = Math.max(sgRack, 0.027 * rlPump * rk);
          }
        } else {
          // AR/DMR/Pistol: P1 strip mag (0..0.28), P2 hip pouch -> magwell + seat-tap (0.28..0.72), P3 rack handle/slide (0.72..0.94), return (0.94..1.0)
          const [magFwd, magY] = WEAPON_MAG_GRIP[team][wIdx];
          const [chFwd, chUp, chZ, chStroke] = WEAPON_CHARGE[team][wIdx];
          const mx = gx + fx * magFwd * ws + ux * magY * ws;
          const my = gy + fy * magFwd * ws + uy * magY * ws;
          const mz = gz + fz * magFwd * ws + uz * magY * ws;
          const stripBack = wIdx === 3 ? 0.028 : 0;
          const stripX = mx - fx * stripBack * ws - ux * 0.18 * ws;
          const stripY = my - fy * stripBack * ws - uy * 0.18 * ws;
          const stripZ = mz - fz * stripBack * ws - uz * 0.18 * ws;
          const hpx = P.px - 0.04;
          const hpy = P.py + 0.04;
          const hpz = P.pz - 0.21;
          let tx = lx;
          let ty = ly;
          let tz = lz;
          let blend = rk;
          if (reloadProg < 0.28) {
            const uIn = smooth01(reloadProg / 0.12);
            const uOut = smooth01((reloadProg - 0.12) / 0.16);
            tx = lerp(mx, stripX, uOut);
            ty = lerp(my, stripY, uOut);
            tz = lerp(mz, stripZ, uOut);
            blend = rk * uIn;
          } else if (reloadProg < 0.46) {
            const u = smooth01((reloadProg - 0.28) / 0.18);
            tx = lerp(stripX, hpx, u);
            ty = lerp(stripY, hpy, u);
            tz = lerp(stripZ, hpz, u);
          } else if (reloadProg < 0.64) {
            const u = smooth01((reloadProg - 0.46) / 0.18);
            const seatW = -0.04 * ws;
            tx = lerp(hpx, mx + ux * seatW, u);
            ty = lerp(hpy, my + uy * seatW, u);
            tz = lerp(hpz, mz + uz * seatW, u);
          } else if (reloadProg < 0.72) {
            const uTap = smooth01((reloadProg - 0.64) / 0.04);
            const tapW = -0.04 * (1 - uTap) * ws;
            tx = mx + ux * tapW;
            ty = my + uy * tapW;
            tz = mz + uz * tapW;
          } else if (reloadProg < 0.94) {
            const chX = gx + fx * chFwd * ws + ux * chUp * ws + rwx * chZ * ws;
            const chY = gy + fy * chFwd * ws + uy * chUp * ws + rwy * chZ * ws;
            const chZpos = gz + fz * chFwd * ws + uz * chUp * ws + rwz * chZ * ws;
            if (reloadProg < 0.79) {
              const u = smooth01((reloadProg - 0.72) / 0.07);
              tx = lerp(mx, chX, u);
              ty = lerp(my, chY, u);
              tz = lerp(mz, chZpos, u);
            } else {
              const rawU = (reloadProg - 0.79) / 0.15;
              const pull = wIdx === 3
                ? (rawU < 0.38 ? smooth01(rawU / 0.38) : (rawU < 0.78 ? 1.0 : 1 - smooth01((rawU - 0.78) / 0.22)))
                : Math.sin(rawU * Math.PI);
              tx = chX - fx * chStroke * ws * pull;
              ty = chY - fy * chStroke * ws * pull;
              tz = chZpos - fz * chStroke * ws * pull;
            }
          } else {
            const chX = gx + fx * chFwd * ws + ux * chUp * ws + rwx * chZ * ws;
            const chY = gy + fy * chFwd * ws + uy * chUp * ws + rwy * chZ * ws;
            const chZpos = gz + fz * chFwd * ws + uz * chUp * ws + rwz * chZ * ws;
            const u = smooth01((reloadProg - 0.94) / 0.06);
            tx = lerp(chX, lx, u);
            ty = lerp(chY, ly, u);
            tz = lerp(chZpos, lz, u);
          }
          magTx = tx;
          magTy = ty;
          magTz = tz;
          magHasHand = true;
          lx = lerp(lx, tx, blend);
          ly = lerp(ly, ty, blend);
          lz = lerp(lz, tz, blend);
        }
      }
      if (wIdx === 0 && sgRack > 0.0001) {
        lx -= fx * (sgRack * ws);
        ly -= fy * (sgRack * ws);
        lz -= fz * (sgRack * ws);
        const rdx = lx - S[0];
        const rdy = ly - S[1];
        const rdz = lz - S[2];
        const rd = Math.hypot(rdx, rdy, rdz);
        if (rd > ARM_IK_MAX) {
          const sc = ARM_IK_MAX / rd;
          lx = S[0] + rdx * sc;
          ly = S[1] + rdy * sc;
          lz = S[2] + rdz * sc;
        }
      }
      // Hoist shield-handle lock weight above magReloading so shield-lower disables ghost mag drops
      const wShHand = rig.shieldGroup.visible ? up * (1 - flFlingW) : 0;
      // Detached reload magazine & sliding SG pump forend choreography (zero double-mag, synced to spentMagInst drop)
      {
        const hasMag = dispW === 0 || dispW === 1 || dispW === 2 || dispW === 3;
        const magReloading = (dispW === 1 || dispW === 2 || dispW === 3) && dispW === wIdx && rk > 0.05 && !shieldUp && wShHand < 0.05 && meleeAnim === 0 && !ag.downed;
        if (!magReloading) {
          const magEmpty = m.magOut && (dispW === 1 || dispW === 2 || dispW === 3) && dispW === wIdx && !ag.downed;
          rig.magMesh.visible = hasMag && !magEmpty;
          rig.magMesh.position.set(dispW === 0 ? -sgRack : 0, 0, 0);
          rig.magMesh.quaternion.identity();
          rig.magMesh.rotation.set(0, 0, 0);
        } else if (reloadProg < 0.12) {
          rig.magMesh.visible = true;
          rig.magMesh.position.set(0, 0, 0);
          rig.magMesh.rotation.set(0, 0, 0);
        } else if (reloadProg < 0.28) {
          const uOut = smooth01((reloadProg - 0.12) / 0.16);
          const magRz = dispW === 1 && team === 0 ? 0.22 * uOut : 0;
          let ox = dispW === 3 ? -0.028 * uOut : 0;
          let oy = -0.18 * uOut;
          if (magRz !== 0) {
            const cs = Math.cos(magRz);
            const sn = Math.sin(magRz);
            const [mgx, mgy] = WEAPON_MAG_GRIP[0][1];
            ox += mgx - (mgx * cs - mgy * sn);
            oy += mgy - (mgx * sn + mgy * cs);
          }
          rig.magMesh.visible = true;
          rig.magMesh.position.set(ox, oy, 0);
          rig.magMesh.rotation.set(0, 0, magRz);
        } else if (reloadProg < 0.46) {
          rig.magMesh.visible = false;
          rig.magMesh.position.set(0, 0, 0);
          rig.magMesh.rotation.set(0, 0, 0);
        } else if (reloadProg < 0.64) {
          const u = smooth01((reloadProg - 0.46) / 0.18);
          const [magLocX, magLocY] = WEAPON_MAG_GRIP[team][dispW];
          const magRz = dispW === 1 && team === 0 ? 0.22 * (1 - smooth01((u - 0.35) / 0.65)) : 0;
          let pivDx = 0;
          let pivDy = 0;
          if (magRz !== 0) {
            const cs = Math.cos(magRz);
            const sn = Math.sin(magRz);
            pivDx = magLocX - (magLocX * cs - magLocY * sn);
            pivDy = magLocY - (magLocX * sn + magLocY * cs);
          }
          if (magHasHand) {
            _vMag.set(magTx - gx, magTy - gy, magTz - gz).applyQuaternion(_qMagInv.copy(rig.weapon.quaternion).invert()).multiplyScalar(1 / ws);
            rig.magMesh.position.set(
              (_vMag.x - magLocX) + pivDx,
              (_vMag.y - magLocY) + pivDy,
              _vMag.z,
            );
          } else {
            rig.magMesh.position.set(pivDx, -0.18 * (1 - u) - 0.04 * u + pivDy, 0);
          }
          rig.magMesh.rotation.set(0, 0, magRz);
          rig.magMesh.visible = true;
        } else if (reloadProg < 0.72) {
          const uTap = smooth01((reloadProg - 0.64) / 0.04);
          rig.magMesh.visible = true;
          rig.magMesh.position.set(0, -0.04 * (1 - uTap), 0);
          rig.magMesh.rotation.set(0, 0, 0);
        } else {
          rig.magMesh.visible = true;
          rig.magMesh.position.set(0, 0, 0);
          rig.magMesh.rotation.set(0, 0, 0);
        }
        // Synchronized AK-74M bolt/charging-handle (reload pull [0.79, 0.94) + firing blowback)
        // and Glock 19 / Makarov PM slide (lock-open [0.12, 0.79), slingshot [0.79, 0.94), firing blowback)
        if (rig.boltMesh.visible) {
          if (team === 0 && dispW === 1) {
            const akReload = (dispW === wIdx && rk > 0.05 && !shieldUp && wShHand < 0.05 && meleeAnim === 0 && !ag.downed && reloadProg >= 0.79 && reloadProg < 0.94)
              ? Math.sin(((reloadProg - 0.79) / 0.15) * Math.PI) * rk : 0;
            const akU = clamp(m.recoilT / 0.095, 0, 1);
            const akShot = (m.recoilW === 1 && m.recoilT >= 0 && m.recoilT < 0.095 && !ag.downed)
              ? (akU < 0.25 ? akU / 0.25 : 1 - smooth01((akU - 0.25) / 0.75)) * clamp(m.recoilAmp / 0.42, 0.4, 1.0) : 0;
            rig.boltMesh.position.set(-WEAPON_CHARGE[0][1][3] * Math.max(akReload, akShot), 0, 0);
          } else if (dispW === 3) {
            let slReload = 0;
            if (dispW === wIdx && rk > 0.05 && !shieldUp && wShHand < 0.05 && meleeAnim === 0 && !ag.downed) {
              if (reloadProg >= 0.12 && reloadProg < 0.79) {
                slReload = 0.048 * rk;
              } else if (reloadProg >= 0.79 && reloadProg < 0.94) {
                const rawU = (reloadProg - 0.79) / 0.15;
                const pull = rawU < 0.38 ? smooth01(rawU / 0.38) : (rawU < 0.78 ? 1.0 : 1 - smooth01((rawU - 0.78) / 0.22));
                slReload = (rawU < 0.38 ? lerp(0.048, 0.068, pull) : 0.068 * pull) * rk;
              }
            }
            const slU = clamp(m.recoilT / 0.085, 0, 1);
            const slShot = (m.recoilW === 3 && m.recoilT >= 0 && m.recoilT < 0.085 && !ag.downed)
              ? (slU < 0.24 ? slU / 0.24 : 1 - smooth01((slU - 0.24) / 0.76)) * clamp(m.recoilAmp / 0.34, 0.5, 1.0) * 0.056 : 0;
            rig.boltMesh.position.set(-Math.max(slReload, slShot) * SIDEARM_SCALE_BY_TEAM[team], 0, 0);
          } else {
            rig.boltMesh.position.set(0, 0, 0);
          }
        }
      }
      // Held throw canister in right palm during P1-P3 windup/whip (hidden cleanly at release u=0.56)
      {
        const showCan = tk > 0.05 && _thPhase.u >= 0.06 && _thPhase.u < 0.56 && !ag.downed;
        rig.throwCanister.visible = showCan;
        if (showCan) {
          const tKind = m.throwKind === THROW_FLASH ? THROW_FLASH : (m.throwKind === THROW_HE ? THROW_HE : THROW_SMOKE);
          if (rig.throwKindShown !== tKind) {
            rig.throwCanister.geometry = throwCanisterGeoms[tKind];
            rig.throwKindShown = tKind;
          }
        }
      }
      // Left hand stays locked on the rear handle whenever the shield is visible (except shatter flingW)
      if (wShHand > 0.001) {
        lx = lerp(lx, shHx, wShHand);
        ly = lerp(ly, shHy, wShHand);
        lz = lerp(lz, shHz, wShHand);
      }
      // Pistol holster pull transitions 1H -> 2H as draw completes (never overrides shield-handle lock)
      if (wIdx === 3 && drawW > 0.01) {
        const pDraw1H = smooth01((drawW - 0.15) / 0.55) * (1 - wShHand);
        if (pDraw1H > 0.001) {
          lx = lerp(lx, C[0] + 0.16, pDraw1H);
          ly = lerp(ly, C[1] - 0.12, pDraw1H);
          lz = lerp(lz, C[2] - 0.22, pDraw1H);
        }
      }
      if (shieldEyeW > 0.001) {
        // shielding the eyes: raise support forearm across visor (always x >= neck.x + 0.20 for head clearance)
        lx = lerp(lx, P.neck[0] + 0.21, shieldEyeW);
        ly = lerp(ly, P.neck[1] + 0.19 * HEAD_SCALE + 0.03 * _blReact.tremor, shieldEyeW);
        lz = lerp(lz, P.neck[2] + 0.07 + 0.04 * _blReact.sway, shieldEyeW);
      }
      if (dCheck > 0.001) {
        // helmet-dink reflex temple-check: support hand briefly touches helmet rim
        lx = lerp(lx, P.neck[0] + 0.09, dCheck);
        ly = lerp(ly, P.neck[1] + HEAD_C + 0.04 * HEAD_SCALE, dCheck);
        lz = lerp(lz, P.neck[2] - 0.145, dCheck);
      }
      if (tk > 0.001) {
        // 4-beat utility throw: P1 pin-pull -> P2 wind-up coil -> P3 whip release -> P4 follow-through
        const tu = _thPhase.u;
        const uh = _thPhase.underhand;
        const p1x = C[0] + 0.24;
        const p1y = C[1] + 0.08;
        const p1z = C[2] + 0.08;
        const p2x = lerp(S[3] - 0.20, S[3] - 0.16, uh);
        const p2y = lerp(S[4] + 0.24, S[4] - 0.04, uh);
        const p2z = lerp(S[5] + 0.22, S[5] + 0.24, uh);
        const p3x = S[3] + 0.40;
        const p3y = S[4] + lerp(0.10, -0.04, uh);
        const p3z = S[5] - 0.06;
        const p4x = S[3] + 0.22;
        const p4y = S[4] - 0.22;
        const p4z = S[5] - 0.18;
        let thx;
        let thy;
        let thz;
        if (tu < 0.18) {
          const q = smooth01(tu / 0.18);
          thx = lerp(rx, p1x, q);
          thy = lerp(ry, p1y, q);
          thz = lerp(rz, p1z, q);
        } else if (tu < 0.40) {
          const q = smooth01((tu - 0.18) / 0.22);
          const outArc = Math.sin(q * Math.PI);
          thx = lerp(p1x, p2x, q);
          thy = lerp(p1y, p2y, q);
          thz = lerp(p1z, p2z, q) + outArc * 0.22;
        } else if (tu < 0.64) {
          const q = smooth01((tu - 0.40) / 0.24);
          const arc = Math.sin(q * Math.PI);
          thx = lerp(p2x, p3x, q);
          thy = lerp(p2y, p3y, q) + arc * lerp(0.16, 0.02, uh);
          thz = lerp(p2z, p3z, q) + arc * 0.10 * uh;
        } else {
          const q = smooth01((tu - 0.64) / 0.36);
          thx = lerp(p3x, p4x, q);
          thy = lerp(p3y, p4y, q);
          thz = lerp(p3z, p4z, q);
        }
        rx = lerp(rx, thx, tk);
        ry = lerp(ry, thy, tk);
        rz = lerp(rz, thz, tk);
        // Left hand cradles long-gun forend, pistol grip, or knife handle (reachable, clears muzzle/blade)
        if (wIdx === 3 || wIdx === 4) {
          let tlx = wIdx === 3 ? (gx - ux * 0.05 * ws) : gx;
          let tly = wIdx === 3 ? (gy - uy * 0.05 * ws) : gy;
          let tlz = wIdx === 3 ? (gz - uz * 0.05 * ws) : gz;
          const tdx = tlx - S[0];
          const tdy = tly - S[1];
          const tdz = tlz - S[2];
          const td = Math.hypot(tdx, tdy, tdz);
          if (td > 0.50) {
            const sc = 0.50 / td;
            tlx = S[0] + tdx * sc;
            tly = S[1] + tdy * sc;
            tlz = S[2] + tdz * sc;
          }
          lx = lerp(lx, tlx, tk);
          ly = lerp(ly, tly, tk);
          lz = lerp(lz, tlz, tk);
        } else {
          const supL = WEAPON_SUPPORT[wIdx] * ws;
          let tlx = gx + fx * supL;
          let tly = gy + fy * supL;
          let tlz = gz + fz * supL;
          const tdx = tlx - S[0];
          const tdy = tly - S[1];
          const tdz = tlz - S[2];
          const td = Math.hypot(tdx, tdy, tdz);
          if (td > 0.50) {
            const sc = 0.50 / td;
            tlx = S[0] + tdx * sc;
            tly = S[1] + tdy * sc;
            tlz = S[2] + tdz * sc;
          }
          lx = lerp(lx, tlx, tk);
          ly = lerp(ly, tly, tk);
          lz = lerp(lz, tlz, tk);
        }
      }
      if (wk > 0.001) {
        // Differentiated plant (keypad + arming press) vs defuse (housing brace + probe/tug) hands
        let wlx = C[0] + _workPose.lx;
        let wly = Math.max(0.065, P.py + _workPose.ly);
        let wlz = C[2] + _workPose.lz;
        const ldx = wlx - S[0];
        const ldy = wly - S[1];
        const ldz = wlz - S[2];
        const ld = Math.hypot(ldx, ldy, ldz);
        if (ld > 0.50) {
          const sc = 0.50 / ld;
          wlx = S[0] + ldx * sc;
          wly = Math.max(0.065, S[1] + ldy * sc);
          wlz = S[2] + ldz * sc;
        }
        let wrx = C[0] + _workPose.rx;
        let wry = Math.max(0.065, P.py + _workPose.ry);
        let wrz = C[2] + _workPose.rz;
        const rdx = wrx - S[3];
        const rdy = wry - S[4];
        const rdz = wrz - S[5];
        const rd = Math.hypot(rdx, rdy, rdz);
        if (rd > 0.50) {
          const sc = 0.50 / rd;
          wrx = S[3] + rdx * sc;
          wry = Math.max(0.065, S[4] + rdy * sc);
          wrz = S[5] + rdz * sc;
        }
        lx = lerp(lx, wlx, wk);
        ly = lerp(ly, wly, wk);
        lz = lerp(lz, wlz, wk);
        rx = lerp(rx, wrx, wk);
        ry = lerp(ry, wry, wk);
        rz = lerp(rz, wrz, wk);
      }
      if (hk > 0.001) {
        // FOW-honest field-medic buddy-heal: reach toward target chest ONLY if visible, else crouched-chest forward along ag.aim;
        // retain last reach vector during blend-out when healing_target clears so exit is pop-free
        if (isHealing) {
          let dxb = Math.cos(aim - m.torsoYaw);
          let dzb = Math.sin(aim - m.torsoYaw);
          let tChestY = 0.72;
          let tDist = 0.46;
          if (tId >= 0 && tId < 32 && tId !== aid) {
            const target = _agById[tId];
            if (target && target.alive && !target.downed && isVisibleInView(target.x, target.y, target.team, target)) {
              const wdx = target.x - ag.x;
              const wdz = target.y - ag.y;
              const wlen = Math.hypot(wdx, wdz);
              if (wlen > 1e-4) {
                const inv = 1 / wlen;
                const wx = wdx * inv;
                const wz = wdz * inv;
                dxb = wx * cy + wz * sy;
                dzb = -wx * sy + wz * cy;
              }
              tChestY = target.prone ? 0.19 : (target.crouched ? 0.68 : 1.05);
              tDist = clamp(wlen / BODY_SCALE, 0.24, 0.50);
            }
          }
          const toX = dxb * tDist - S[0];
          const toY = tChestY - S[1];
          const toZ = dzb * tDist - S[2];
          const toLen = Math.hypot(toX, toY, toZ) || 1;
          m.healDx = toX / toLen;
          m.healDy = toY / toLen;
          m.healDz = toZ / toLen;
          m.healReach = Math.min(toLen, 0.50);
        }
        const reach = m.healReach || 0.44;
        let rxOff = m.healDx * reach + medicDressX;
        let ryOff = m.healDy * reach + medicDressY;
        let rzOff = m.healDz * reach + medicDressZ;
        const offLen = Math.hypot(rxOff, ryOff, rzOff);
        if (offLen > 0.50) {
          const sc = 0.50 / offLen;
          rxOff *= sc;
          ryOff *= sc;
          rzOff *= sc;
        }
        lx = lerp(lx, S[0] + rxOff, hk);
        ly = lerp(ly, Math.max(0.065, S[1] + ryOff), hk);
        lz = lerp(lz, S[2] + rzOff, hk);
      }
      const knifeGuardW = knifeW * up * (1 - m.blindK) * (1 - dCheck) * (1 - hk);
      if (knifeGuardW > 0.001) {
        lx = lerp(lx, C[0] + 0.33 - 0.04 * sg * wSpr, knifeGuardW);
        ly = lerp(ly, C[1] + 0.09 - 0.04 * wSpr, knifeGuardW);
        lz = lerp(lz, C[2] - 0.21, knifeGuardW);
      }
      const knifeProneW = knifeW * pe * (1 - m.blindK) * (1 - dCheck) * (1 - hk) * (1 - slashW);
      if (knifeProneW > 0.001) {
        lx = lerp(lx, PRONE_X + 0.56, knifeProneW);
        ly = lerp(ly, 0.08, knifeProneW);
        lz = lerp(lz, -0.26, knifeProneW);
      }
      if (slashW > 0.001) {
        const sgw = slashW * (1 - wShHand);
        if (sgw > 0.001) {
          const glx = pe > 0.001 ? lerp(C[0] + 0.24, PRONE_X + 0.62, pe) : C[0] + 0.24;
          const gly = pe > 0.001 ? lerp(C[1] + 0.22, 0.18, pe) : C[1] + 0.22;
          const glz = pe > 0.001 ? lerp(C[2] - 0.16, -0.22, pe) : C[2] - 0.16;
          lx = lerp(lx, glx, sgw);
          ly = lerp(ly, gly, sgw);
          lz = lerp(lz, glz, sgw);
        }
      }
      if (braceW > 0.001) {
        // Support-hand floor brace ahead-left on drop-to-prone / palm push-off beside shoulder on push-up-to-stand
        let bx = S[0] + lerp(0.24, 0.30, proneDownW);
        let by = lerp(0.060, 0.068, proneDownW);
        let bz = S[2] + lerp(-0.04, -0.05, proneDownW);
        const ddx = bx - S[0];
        const ddy = by - S[1];
        const ddz = bz - S[2];
        const dd = Math.hypot(ddx, ddy, ddz);
        if (dd > 0.53) {
          const sc = 0.53 / dd;
          bx = S[0] + ddx * sc;
          by = Math.max(0.055, S[1] + ddy * sc);
          bz = S[2] + ddz * sc;
        }
        lx = lerp(lx, bx, braceW);
        ly = lerp(ly, by, braceW);
        lz = lerp(lz, bz, braceW);
      }
      // Differentiated combat flinch & blast shockwave support-hand responses
      const ribW = flRibW * (1 - rk) * (1 - wShHand) * (1 - slashW) * (1 - tk) * (1 - wk) * (1 - hk) * (1 - bk) * (1 - dCheck) * (1 - braceW);
      if (ribW > 0.001) {
        lx = lerp(lx, C[0] + 0.21, ribW * 0.85);
        ly = lerp(ly, C[1] + 0.04, ribW * 0.85);
        lz = lerp(lz, C[2] + 0.02, ribW * 0.85);
      }
      const flingW = flFlingW * (1 - rk) * (1 - slashW) * (1 - tk) * (1 - wk) * (1 - hk) * (1 - bk) * (1 - braceW);
      if (flingW > 0.001) {
        lx = lerp(lx, S[0] - 0.12, flingW);
        ly = lerp(ly, S[1] - 0.16, flingW);
        lz = lerp(lz, S[2] - 0.22, flingW);
      }
      // Raise the shielding arm across the eyes even for mid-severity blasts instead of stopping at the chin.
      const blastArmW = bfArm * (0.55 + 0.45 * clamp(m.blastSev || 0.7, 0.3, 1.0)) * (1 - wShHand) * (1 - rk) * (1 - slashW) * (1 - tk) * (1 - wk) * (1 - hk) * (1 - shieldEyeW) * (1 - dCheck) * (1 - braceW);
      if (blastArmW > 0.001) {
        lx = lerp(lx, P.neck[0] + 0.21, blastArmW);
        ly = lerp(ly, P.neck[1] + 0.23 * HEAD_SCALE, blastArmW);
        lz = lerp(lz, P.neck[2] + 0.04, blastArmW);
      }
      if (pttW > 0.001) {
        const pttBulk = role === 0 ? 1.09 : role === 2 ? 0.94 : 1.0;
        const pttZ = PTT_LOCAL_Z * pttBulk;
        const cf = _frChest;
        let ptx = C[0] + cf[0] * PTT_LOCAL_X + cf[3] * PTT_LOCAL_Y + cf[6] * pttZ;
        let pty = C[1] + cf[1] * PTT_LOCAL_X + cf[4] * PTT_LOCAL_Y + cf[7] * pttZ;
        let ptz = C[2] + cf[2] * PTT_LOCAL_X + cf[5] * PTT_LOCAL_Y + cf[8] * pttZ;
        const pdx = ptx - S[0];
        const pdy = pty - S[1];
        const pdz = ptz - S[2];
        const pd = Math.hypot(pdx, pdy, pdz);
        if (pd > ARM_IK_MAX) {
          const sc = ARM_IK_MAX / pd;
          ptx = S[0] + pdx * sc;
          pty = S[1] + pdy * sc;
          ptz = S[2] + pdz * sc;
        }
        lx = lerp(lx, ptx, pttW);
        ly = lerp(ly, pty, pttW);
        lz = lerp(lz, ptz, pttW);
      }
      H[0] = lx; H[1] = ly; H[2] = lz;
      H[3] = lerp(0.05, 0.28 + 0.16 * Math.max(0, ccr), pe);
      H[4] = lerp(lerp(lerp(lerp(-0.9, -0.10, pe), -0.15, shieldEyeW), -0.18, dCheck), -0.22, blastArmW);
      H[5] = lerp(lerp(-0.42, -1.0, pe) + 0.14 * spW - 0.24 * Math.max(0, ccr) * pe, -0.85, shieldEyeW);
      if (pttW > 0.001) {
        H[3] = lerp(H[3], 0.14, pttW);
        H[4] = lerp(H[4], -0.45, pttW);
        H[5] = lerp(H[5], -0.88, pttW);
      }
      H[6] = rx; H[7] = ry; H[8] = rz;
      H[9] = lerp(-0.25, 0.1 + 0.16 * Math.max(0, -ccr), pe);
      H[10] = lerp(-0.75, -0.25, pe);
      H[11] = lerp(0.6, 1.0, pe) - 0.14 * spW + 0.24 * Math.max(0, -ccr) * pe;
      if (wSh > 0.001) { // elbow tucked back beside the ribs, forearm along the gun
        H[9] = lerp(H[9], -1, wSh);
        H[10] = lerp(H[10], -0.35, wSh);
        H[11] = lerp(H[11], 0.20, wSh);
      }
      if (wk > 0.001) {
        H[5] = lerp(H[5], _workPose.lPoleZ, wk);
        H[11] = lerp(H[11], _workPose.rPoleZ, wk);
      }
      if (tk > 0.001) {
        const thPoleW = tk * clamp(_thPhase.p2 + _thPhase.p3, 0, 1);
        if (thPoleW > 0.001) {
          H[9] = lerp(H[9], -0.15, thPoleW);
          H[10] = lerp(H[10], lerp(-0.18, -0.55, _thPhase.underhand), thPoleW);
          H[11] = lerp(H[11], 0.98, thPoleW);
        }
      }
      if (bracePoleW > 0.001) {
        // Keep left elbow pole firmly outward (-Z) so it never crosses collinearity while tilting slightly up
        H[3] = lerp(H[3], lerp(-0.32, -0.24, proneDownW), bracePoleW);
        H[4] = lerp(H[4], lerp(0.18, 0.05, proneDownW), bracePoleW);
        H[5] = lerp(H[5], -1.15, bracePoleW);
        const rLift = upPoleEnv * proneUpW * braceGate;
        if (rLift > 0.001) {
          H[10] += 0.35 * rLift;
          H[11] += 0.45 * rLift;
        }
      }
      if (slashW > 0.001) {
        const su = m.slashU;
        let px;
        let py;
        let pz;
        if (su < 0.16) {
          const u = smooth01(su / 0.16);
          px = lerp(0.10, -0.04, u);
          py = lerp(0.15, 0.38, u);
          pz = 0.92;
        } else if (su < 0.66) {
          const u = smooth01((su - 0.16) / 0.50);
          px = lerp(-0.04, 0.22, u);
          py = lerp(0.38, -0.18, u);
          pz = 0.95;
        } else {
          const u = smooth01((su - 0.66) / 0.34);
          px = lerp(0.22, 0.10, u);
          py = lerp(-0.18, 0.12, u);
          pz = 0.95;
        }
        H[9] = lerp(H[9], px, slashW * up);
        H[10] = lerp(H[10], py, slashW * up);
        H[11] = lerp(H[11], pz, slashW * up);
      }
      const wArmR = (1 - wSpr) * (1 - tk) * (1 - wk) * (1 - slashW) * (1 - m.blindK);
      const wArmL = wArmR * (1 - rk) * (1 - wShHand) * (1 - hk) * (1 - dCheck) * (1 - braceW) * (1 - shieldEyeW) * (1 - m.knifeK) * (1 - pttW);
      _farmHint[4] = fx; _farmHint[5] = fy; _farmHint[6] = fz; _farmHint[7] = 0.70 * wArmR;
      if (wIdx < 3) {
        _farmHint[0] = fx - 0.45 * ux; _farmHint[1] = fy - 0.45 * uy; _farmHint[2] = fz - 0.45 * uz;
      } else {
        _farmHint[0] = fx; _farmHint[1] = fy; _farmHint[2] = fz;
      }
      _farmHint[3] = 0.65 * wArmL;
      // Raised shield: the left fist turns with the upright bar, the right hand with the grip of the gun
      if (wShHand > 0.001) {
        _shOff.set(0, 1, 0).applyQuaternion(rig.shieldGroup.quaternion);
        _farmHint[0] = _shOff.x; _farmHint[1] = _shOff.y; _farmHint[2] = _shOff.z; _farmHint[3] = wShHand;
        _farmHint[4] = lerp(fx, ux, wSh); _farmHint[5] = lerp(fy, uy, wSh); _farmHint[6] = lerp(fz, uz, wSh);
        _farmHint[7] = lerp(_farmHint[7], 1, wSh);
      }
      applyPose(rig.bones, P);
      _farmHint[3] = 0; _farmHint[7] = 0;

      // Hoist muzzle & head-crown body-local anchors so evade clearance & world anchors stay lockstep
      const mzl = weaponMuzzle(dispW, team) * ws;
      const mbx = gx + fx * mzl + ux * WEAPON_BORE_Y * ws;
      const mby = gy + fy * mzl + uy * WEAPON_BORE_Y * ws;
      const mbz = gz + fz * mzl + uz * WEAPON_BORE_Y * ws;
      // Context-evade overlay: the body group tumbles or leans about a pivot; the HUD and ground decals stay level
      let evAng = 0;
      let evPivY = 0;
      let evLift = 0;
      let evFwd = 0;
      let evRollAxis = false;
      if (m.evKind > 0) {
        const u = m.evU;
        if (m.evKind === EV_CROUCH_ROLL) {
          evAng = TAU * smooth01(u); evPivY = 0.42;
        } else if (m.evKind === EV_PRONE_ROLL) {
          const side = Math.sin(wrapPi(m.evDir - m.torsoYaw)) >= 0 ? 1 : -1;
          evAng = side * TAU * smooth01(u); evPivY = 0.14; evRollAxis = true;
        } else if (m.evKind === EV_DIVE) {
          evLift = 0.3 * evBell2; evAng = 0.35 * evBell2; evPivY = 0.5;
        } else if (m.evKind === EV_SLIDE) {
          evAng = -0.38 * evBell2; evPivY = 0.16; evLift = 0;
        } else if (m.evKind === EV_RUSH) {
          evAng = 0.26 * evBell2; evFwd = 0;
        }
      }
      if (evAng !== 0 || evLift !== 0 || evFwd !== 0) {
        const dx = Math.cos(m.evDir);
        const dz = Math.sin(m.evDir);
        // tumble toward the travel direction: axis = up x dir; a prone side roll turns about the body's long axis
        if (evRollAxis) _evAxis.set(Math.cos(m.torsoYaw), 0, Math.sin(m.torsoYaw));
        else _evAxis.set(dz, 0, -dx);
        _qYaw.setFromAxisAngle(_yAxis, -m.torsoYaw);
        _qEv.setFromAxisAngle(_evAxis, evAng);
        rig.body.quaternion.copy(_qEv).multiply(_qYaw);
        _evPiv.set(0, evPivY, 0).applyQuaternion(_qEv);
        let evPosY = lift + evLift + evPivY - _evPiv.y;
        // Exact BODY_SCALE-aware floor-clearance lift relative to unrolled rest shortfall (0 hover & 0 endpoint pop)
        if (m.evKind === EV_CROUCH_ROLL || m.evKind === EV_PRONE_ROLL || m.evKind === EV_SLIDE || m.evKind === EV_DIVE) {
          const qb = rig.body.quaternion;
          const restY = lift + evLift;
          const isRollEv = m.evKind === EV_CROUCH_ROLL || m.evKind === EV_PRONE_ROLL;
          let maxDef = 0;
          let baseDef = 0;
          const bones = rig.bones;
          for (let bi = 0; bi < N_BONES; bi++) {
            const bp = bones[bi].position;
            const pad = bi === B_PELVIS || bi === B_CHEST ? (isRollEv ? 0.11 : 0.08) : (bi === B_HEAD ? (isRollEv ? 0.086 : 0.065) : (isRollEv ? 0.075 : 0.055));
            const sx = bp.x * BODY_SCALE;
            const sy = bp.y * BODY_SCALE;
            const sz = bp.z * BODY_SCALE;
            _evPiv.set(sx, sy, sz).applyQuaternion(qb);
            const d = pad - (evPosY + _evPiv.y);
            if (d > maxDef) maxDef = d;
            if (isRollEv) {
              const db = pad - (restY + sy);
              if (db > baseDef) baseDef = db;
            }
          }
          // Head crown & centre (account for helmet dome radius during rolls so dome never kisses floor)
          const htx = (P.neck[0] + _frHead[3] * HEAD_TOP) * BODY_SCALE;
          const hty = (P.neck[1] + _frHead[4] * HEAD_TOP) * BODY_SCALE;
          const htz = (P.neck[2] + _frHead[5] * HEAD_TOP) * BODY_SCALE;
          const htPad = isRollEv ? 0.076 : 0.036;
          _evPiv.set(htx, hty, htz).applyQuaternion(qb);
          let dExt = htPad - (evPosY + _evPiv.y);
          if (dExt > maxDef) maxDef = dExt;
          if (isRollEv) {
            const db = htPad - (restY + hty);
            if (db > baseDef) baseDef = db;
          }
          const hcx = (P.neck[0] + _frHead[3] * HEAD_C) * BODY_SCALE;
          const hcy = (P.neck[1] + _frHead[4] * HEAD_C) * BODY_SCALE;
          const hcz = (P.neck[2] + _frHead[5] * HEAD_C) * BODY_SCALE;
          const hcPad = isRollEv ? 0.126 : 0.079;
          _evPiv.set(hcx, hcy, hcz).applyQuaternion(qb);
          dExt = hcPad - (evPosY + _evPiv.y);
          if (dExt > maxDef) maxDef = dExt;
          if (isRollEv) {
            const db = hcPad - (restY + hcy);
            if (db > baseDef) baseDef = db;
          }
          // Hands/palms
          for (let s = 0; s < 2; s++) {
            const hx = H[s * 6] * BODY_SCALE;
            const hy = H[s * 6 + 1] * BODY_SCALE;
            const hz = H[s * 6 + 2] * BODY_SCALE;
            _evPiv.set(hx, hy, hz).applyQuaternion(qb);
            dExt = 0.045 - (evPosY + _evPiv.y);
            if (dExt > maxDef) maxDef = dExt;
            if (isRollEv) {
              const db = 0.045 - (restY + hy);
              if (db > baseDef) baseDef = db;
            }
          }
          // Feet/ankles
          for (let s = 0; s < 2; s++) {
            const fo = s * 9;
            const fx0 = P.foot[fo] * BODY_SCALE;
            const fy0 = P.foot[fo + 1] * BODY_SCALE;
            const fz0 = P.foot[fo + 2] * BODY_SCALE;
            _evPiv.set(fx0, fy0, fz0).applyQuaternion(qb);
            dExt = 0.045 - (evPosY + _evPiv.y);
            if (dExt > maxDef) maxDef = dExt;
            if (isRollEv) {
              const db = 0.045 - (restY + fy0);
              if (db > baseDef) baseDef = db;
            }
          }
          // Weapon muzzle tip (prevents long-gun barrels stabbing underground during crouch rolls)
          const mxS = mbx * BODY_SCALE;
          const myS = mby * BODY_SCALE;
          const mzS = mbz * BODY_SCALE;
          _evPiv.set(mxS, myS, mzS).applyQuaternion(qb);
          dExt = 0.045 - (evPosY + _evPiv.y);
          if (dExt > maxDef) maxDef = dExt;
          if (isRollEv) {
            const db = 0.045 - (restY + myS);
            if (db > baseDef) baseDef = db;
          }
          const extraLift = maxDef - (isRollEv ? baseDef : 0);
          if (extraLift > 0) evPosY += extraLift;
          // Seated AR/DMR magazine bottom (independent lift so rest shortfall never pulls body downward)
          let propExtra = 0;
          if (isRollEv && rig.magMesh.visible && !m.magOut && (dispW === 1 || dispW === 2)) {
            const magFwd = WEAPON_MAG_BOTTOM[team][dispW][0] * ws;
            const magDn = WEAPON_MAG_BOTTOM[team][dispW][1] * ws;
            const magX = (gx + fx * magFwd + ux * magDn) * BODY_SCALE;
            const magY = (gy + fy * magFwd + uy * magDn) * BODY_SCALE;
            const magZ = (gz + fz * magFwd + uz * magDn) * BODY_SCALE;
            _evPiv.set(magX, magY, magZ).applyQuaternion(qb);
            const dMag = 0.03 - (evPosY + _evPiv.y);
            const dbMag = Math.max(0, 0.03 - (restY + magY));
            if (dMag - dbMag > propExtra) propExtra = dMag - dbMag;
          }
          // Breacher stowed back-shield outer corners (independent lift so rest shortfall never pulls body downward)
          if (isRollEv && backShield) {
            const cbsX = _frChest[0], cbsY = _frChest[1], cbsZ = _frChest[2];
            const cbuX = _frChest[3], cbuY = _frChest[4], cbuZ = _frChest[5];
            const cbrX = _frChest[6], cbrY = _frChest[7], cbrZ = _frChest[8];
            for (let syi = -1; syi <= 1; syi += 2) {
              const lyS = syi > 0 ? 0.425 : 0.425 - SLUNG_LENGTH;
              for (let szi = -1; szi <= 1; szi += 2) {
                const lzS = szi * 0.22;
                const bsx = (C[0] + cbsX * (-0.26) + cbuX * lyS + cbrX * lzS) * BODY_SCALE;
                const bsy = (C[1] + cbsY * (-0.26) + cbuY * lyS + cbrY * lzS) * BODY_SCALE;
                const bsz = (C[2] + cbsZ * (-0.26) + cbuZ * lyS + cbrZ * lzS) * BODY_SCALE;
                _evPiv.set(bsx, bsy, bsz).applyQuaternion(qb);
                const dBs = 0.025 - (evPosY + _evPiv.y);
                const dbBs = Math.max(0, 0.025 - (restY + bsy));
                if (dBs - dbBs > propExtra) propExtra = dBs - dbBs;
              }
            }
          }
          if (propExtra > 0) evPosY += propExtra;
        }
        _evPiv.set(0, evPivY, 0).applyQuaternion(_qEv);
        rig.body.position.set(dx * evFwd - _evPiv.x, evPosY, dz * evFwd - _evPiv.z);
      } else {
        rig.body.position.set(0, lift, 0);
        rig.body.rotation.set(0, -m.torsoYaw, 0);
      }
      const flFlash = m.flinchT < 0.3 ? 0.85 * Math.exp(-m.flinchT * 20) : 0;
      const shFlash = m.shieldHitT < 0.25 ? 0.78 * Math.exp(-m.shieldHitT * 20) : 0;
      const dkFlash = m.dinkT < 0.28 ? 0.88 * Math.exp(-m.dinkT * 18) : 0;
      const uMat = rig.mat.userData.u;
      uMat.uFlash.value = Math.max(flFlash, shFlash, dkFlash);
      if (m.dinkT < 0.28 && dkFlash >= flFlash * 0.9 && dkFlash >= shFlash) {
        uMat.uFlashCol.value.setRGB(1.0, 0.91, 0.54);
      } else if ((m.flinchT < 0.3 && (m.flKind === FLINCH_ARMOR_GRAZE || m.flKind === FLINCH_ARMOR_BREAK || m.flKind === FLINCH_SHIELD_SHATTER)) || (m.shieldHitT < 0.25 && shFlash >= flFlash)) {
        uMat.uFlashCol.value.setRGB(0.55, 0.89, 1.0);
      } else if (m.flinchT < 0.3 && m.flKind === FLINCH_FLESH_HEAVY) {
        uMat.uFlashCol.value.setRGB(1.0, 0.44, 0.49);
      } else {
        uMat.uFlashCol.value.setRGB(1, 1, 1);
      }
      uMat.uWound.value = hpF < 0.55
        ? clamp(((0.55 - hpF) / 0.55) * 0.55 + clamp((0.30 - hpF) / 0.30, 0, 1) * 0.45, 0, 1)
        : 0;
      uMat.uBlind.value = m.blindK;
      uMat.uTime.value = tNow;

      // muzzle, grip, and head-centre transformed through the full body evade matrix (matches rig.body.quaternion + position)
      bodyToWorld(rig, mbx, mby, mbz, ag.x, ag.y, _evAnchor);
      m.mzx = _evAnchor[0];
      m.mzy = _evAnchor[1];
      m.mzz = _evAnchor[2];
      m.mzOk = true;
      // last-alive world weapon-grip and head-centre anchors for death weapon clatter / helmet pop
      bodyToWorld(rig, gx, gy, gz, ag.x, ag.y, _evAnchor);
      m.gripX = _evAnchor[0];
      m.gripY = _evAnchor[1];
      m.gripZ = _evAnchor[2];
      m.gripOk = true;
      const hbx = P.neck[0] + _frHead[3] * HEAD_C;
      const hby = P.neck[1] + _frHead[4] * HEAD_C;
      const hbz = P.neck[2] + _frHead[5] * HEAD_C;
      bodyToWorld(rig, hbx, hby, hbz, ag.x, ag.y, _evAnchor);
      m.headX = _evAnchor[0];
      m.headY = _evAnchor[1];
      m.headZ = _evAnchor[2];
      m.headOk = true;

      // ---- ground decal
      const du = rig.decalU;
      du.uAim.value = Math.atan2(sy, cy);
      du.uTime.value = tNow;
      // contact shadow: a round blob under the feet, stretched/shifted dynamically for prone & evade maneuvers
      const relLift = Math.max(0, rig.body.position.y - lift);
      let shR = lerp(0.66, 0.54, pe) + lift * 0.25;
      let shA = (castShadows ? 0.56 : 0.72) / (1 + lift * 0.85);
      let shLen = 1 + 0.8 * pe;
      let shOff = 0.36 * pe;
      if (m.evKind === EV_SLIDE) {
        shR += 0.06 * evBell2;
        shLen += 0.55 * evBell2;
        shOff += 0.18 * evBell2;
      } else if (m.evKind === EV_RUSH) {
        shLen += 0.25 * evBell2;
        shOff -= 0.18 * evBell2;
      } else if (m.evKind === EV_CROUCH_ROLL || m.evKind === EV_PRONE_ROLL) {
        shR += 0.10 * evBell2;
        shLen = lerp(shLen, 1.15, evBell2);
        shOff *= (1 - 0.8 * evBell2);
      } else if (m.evKind === EV_DIVE) {
        shR += relLift * 0.30;
        shA /= (1 + relLift * 0.90);
      }
      du.uShadowR.value = shR;
      du.uShadowA.value = shA;
      du.uShadowLen.value = shLen;
      du.uShadowOff.value = shOff;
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

      // ---- barrel spread wedge (batched world space, from the muzzle, along the aim)
      if (dispW !== 4 && meleeAnim === 0 && slashW < 0.05 && drawCd === 0 && !reloading && m.shieldK < 0.5 && m.blindK < 0.5 && wSpr < 0.5 && wk <= 0.35 && tk <= 0.25 && hk <= 0.35) {
        const sprd = clamp(ag.spread_rad ?? 0.045, 0.006, 0.45);
        const wLen = dispW === 3 ? 2.2 : dispW === 2 ? 4.8 : dispW === 0 ? 2.8 : 3.6;
        const a = m.torsoYaw;
        const wx0 = m.mzx;
        const wy0 = m.mzy;
        const wz0 = m.mzz;
        const o9 = wedgeCount * 9;
        wedgeBatchPos[o9] = wx0;
        wedgeBatchPos[o9 + 1] = wy0;
        wedgeBatchPos[o9 + 2] = wz0;
        wedgeBatchPos[o9 + 3] = wx0 + Math.cos(a - sprd) * wLen;
        wedgeBatchPos[o9 + 4] = wy0;
        wedgeBatchPos[o9 + 5] = wz0 + Math.sin(a - sprd) * wLen;
        wedgeBatchPos[o9 + 6] = wx0 + Math.cos(a + sprd) * wLen;
        wedgeBatchPos[o9 + 7] = wy0;
        wedgeBatchPos[o9 + 8] = wz0 + Math.sin(a + sprd) * wLen;
        // Match exact legacy per-mesh opacity (0.12 tight / 0.07 wide) in sRGB additive output.
        let vGain = sprd < 0.0524 ? 1.0 : 0.31;
        // RFC #188 steady aim: the cone brightens as focus builds and fades while the weapon is locked
        // (both fields are 0 without TS_RULE_DYNAMIC_MOVEMENT, so the legacy look is unchanged)
        if ((ag.gun_ready_cd | 0) > 0 || (ag.evade_ticks | 0) > 0) vGain *= 0.3;
        else vGain = Math.min(1, vGain * (1 + 1.2 * clamp(ag.steady_focus || 0, 0, 1)));
        if (m.evKind === EV_CROUCH_ROLL) vGain *= (1 - evBell2);
        vGain *= 1 - 0.5 * carryW;
        wedgeBatchCol[o9] = vGain; wedgeBatchCol[o9 + 1] = vGain; wedgeBatchCol[o9 + 2] = vGain;
        wedgeBatchCol[o9 + 3] = vGain; wedgeBatchCol[o9 + 4] = vGain; wedgeBatchCol[o9 + 5] = vGain;
        wedgeBatchCol[o9 + 6] = vGain; wedgeBatchCol[o9 + 7] = vGain; wedgeBatchCol[o9 + 8] = vGain;
        wedgeCount++;
      }

      // ---- HUD bars with delayed-damage chunk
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
      // the bars ride just above the helmet, whatever the posture or evade lift (never dipping underground mid-roll)
      const htxHud = P.neck[0] + _frHead[3] * HEAD_TOP;
      const htyHud = P.neck[1] + _frHead[4] * HEAD_TOP;
      const htzHud = P.neck[2] + _frHead[5] * HEAD_TOP;
      for (let s = 0; s < 2; s++) {
        const k = rig.bones[s ? B_SHIN_R : B_SHIN_L].position;
        bodyToWorld(rig, k.x, k.y, k.z, ag.x, ag.y, _evAnchor);
        for (let c = 0; c < 3; c++) {
          const n = s * 3 + c;
          if (fresh) m.kneeV[n] = 0;
          else if (gaitDt > 1e-4) m.kneeV[n] = (_evAnchor[c] - m.kneeAt[n]) / gaitDt;
          m.kneeAt[n] = _evAnchor[c];
        }
      }
      bodyToWorld(rig, htxHud, htyHud, htzHud, ag.x, ag.y, _evAnchor);
      // ... but they follow only a part of a run's bounce: they must stay readable
      const hudSway = (runW > 0 ? _sway[1] * runW : 0) + 0.6 * BODY_SCALE * (bob - m.pelDrop);
      rig.hud.position.y = Math.max(P.headTop * BODY_SCALE + lift, _evAnchor[1]) + 0.16 - hudSway;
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
    wedgeBatchGeom.setDrawRange(0, wedgeCount * 3);
    if (wedgeCount > 0) {
      wedgePosAttr.needsUpdate = true;
      wedgeColAttr.needsUpdate = true;
    }
    wedgeBatchMesh.visible = wedgeCount > 0;

    // corpses: advance falls and blood in lockstep with sim-time (freezes on pause, syncs on tick boundaries)
    const curWoundTick = clock.woundTick >= 0 ? clock.woundTick : (frame.tick | 0);
    for (let i = 0; i < MAX_DOWNED; i++) {
      const s = corpses[i];
      if (!s.active) continue;
      if (s.done) {
        if (s.woundAid !== s.agentId || s.woundTick !== curWoundTick || s.woundRev !== clock.woundRev) {
          applyCorpseWounds(s, curWoundTick);
        }
        continue;
      }
      if (simStep > 0) {
        if (s.animate) s.simAge += simStep;
        if (s.bloodSynced) {
          s.bloodSynced = false;
        } else {
          s.bloodSub += simStep;
          s.bloodAge = s.bloodBase + s.bloodSub;
        }
        poseCorpse(s, curWoundTick);
      } else if (s.bloodDirty) {
        s.bloodSynced = false;
        poseCorpse(s, curWoundTick);
      } else {
        s.bloodSynced = false;
        if (s.woundAid !== s.agentId || s.woundTick !== curWoundTick || s.woundRev !== clock.woundRev) {
          applyCorpseWounds(s, curWoundTick);
        }
      }
    }
    rawById.fill(null);
    return humanAgent;
  }

  // Prebuild every soldier body and visor combination in idle slices after load so helmet loss or shield swap never hitches mid-match.
  const prewarmQueue = [];
  for (const helmet of [true, false]) { // helmeted bodies first: a match opens with those
    for (const team of [0, 1]) {
      // Back-shield pairs sit adjacent so the breacher headgear cache is reused and released immediately.
      prewarmQueue.push([team, 0, helmet, false, 'gun', 'gun']);
      prewarmQueue.push([team, 0, helmet, false, 'shield', 'gun']);
      prewarmQueue.push([team, 0, helmet, false, 'shield', 'shield']);
      prewarmQueue.push([team, 0, helmet, false, 'shield', 'pistol']);
      prewarmQueue.push([team, 0, helmet, true, 'gun', 'gun']);
      prewarmQueue.push([team, 1, helmet, false, 'gun', 'gun']);
      prewarmQueue.push([team, 2, helmet, false, 'gun', 'gun']);
    }
  }
  const prewarmKey = (i) => {
    const [team, role, helmet, backShield, left, right] = prewarmQueue[i];
    return bodyKey(team, role, helmet, backShield, left, right);
  };
  let prewarmIdx = 0;
  let prewarmDisposed = false;
  let prewarmHandle = null;
  let prewarmIsIdle = false;
  function cancelPrewarm() {
    if (prewarmHandle === null) return;
    if (prewarmIsIdle && typeof globalThis.cancelIdleCallback === 'function') {
      globalThis.cancelIdleCallback(prewarmHandle);
    } else if (typeof clearTimeout === 'function') {
      clearTimeout(prewarmHandle);
    }
    prewarmHandle = null;
  }
  function schedulePrewarm() {
    if (prewarmDisposed || prewarmIdx >= prewarmQueue.length) return;
    if (typeof globalThis.requestIdleCallback === 'function') {
      prewarmIsIdle = true;
      prewarmHandle = globalThis.requestIdleCallback(stepPrewarm, { timeout: 1000 });
    } else if (typeof setTimeout === 'function') {
      prewarmIsIdle = false;
      prewarmHandle = setTimeout(stepPrewarm, 16);
      if (prewarmHandle && typeof prewarmHandle.unref === 'function') prewarmHandle.unref();
    }
  }
  function stepPrewarm() {
    prewarmHandle = null;
    if (prewarmDisposed) return;
    if (modelling && modelling.pending.size > 0) { schedulePrewarm(); return; } // still coming from the workers
    // Skip entries already built (pool init or on-demand) and model at most one uncached whole body per slice.
    while (prewarmIdx < prewarmQueue.length) {
      const [team, role, helmet, backShield, left, right] = prewarmQueue[prewarmIdx++];
      const whole = `whole|${team}|${role}|${helmet ? 1 : 0}|${backShield ? 1 : 0}|${castShadows}`;
      const needBuild = !isModelled(whole) && !isModelled(prewarmKey(prewarmIdx - 1));
      bodyGeom(team, role, helmet, backShield, left, right);
      visorGeom(team, role, helmet);
      if (needBuild) break;
    }
    schedulePrewarm();
  }
  // The caller can hold this back so it does not compete with loading, then call startPrewarm().
  if (!o.deferPrewarm) schedulePrewarm();

  // With `plainRigs`, soldiers start on the small OPS_PLAIN program, which draws an unmarked soldier exactly like the
  // full one but cannot show wounds. The caller compiles the full program on `sample()` while the match plays, then
  // calls `upgradeNext()` once per frame until it returns false, so no frame waits for a shader.
  const rigVariants = {
    plain: Boolean(o.plainRigs),
    sample() {
      const { skeleton } = pool[0];
      const mesh = makeSkinned(pool[0].skin.geometry, trackMat(makeRigMaterial(PALETTE.teamBlue, 0.55, false, pbrTextures, sharedDetail, 1, liteGuns)), skeleton);
      mesh.castShadow = pool[0].skin.castShadow;
      mesh.receiveShadow = pool[0].skin.receiveShadow;
      return mesh;
    },
    upgradeNext() {
      const m = rigMats.find((x) => 'OPS_PLAIN' in x.defines);
      if (m) {
        delete m.defines.OPS_PLAIN;
        m.needsUpdate = true;
      }
      this.plain = Boolean(m);
      return this.plain;
    },
  };

  // Fill the shapes handed out empty: from the workers when they run, else one per call here. True when none is left and
  // the helmeted bodies are there.
  const toFill = emptyShapes || [];
  const openingBodies = prewarmQueue.map((_, i) => prewarmKey(i)).filter((_, i) => prewarmQueue[i][2]);
  const modelling = emptyShapes
    ? modelInWorkers([
      ...[0, 1].map((team) => prewarmQueue.map((_, i) => prewarmKey(i)).filter((_, i) => prewarmQueue[i][0] === team)),
      ...[0, 1].map((half) => toFill.map(([key]) => key).filter((key) => !key.startsWith('body|')).filter((_, i) => i % 2 === half)),
    ])
    : null;
  function stepShapes() {
    let modelledHere = false;
    for (let i = toFill.length - 1; i >= 0; i--) {
      const [key, g] = toFill[i];
      if (!isModelled(key)) {
        if (modelling.pending.has(key) || modelledHere) continue;
        modelledHere = true;
      }
      fillShape(g, key);
      delete g.userData.unfilled;
      toFill.splice(i, 1);
    }
    if (toFill.length === 0) releaseGuns();
    return toFill.length === 0 && !openingBodies.some((key) => modelling && modelling.pending.has(key));
  }

  // Geometries and materials are tracked by the caller; the bone textures are ours.
  function dispose() {
    prewarmDisposed = true;
    cancelPrewarm();
    if (modelling) modelling.stop();
    for (const t of [0, 1]) {
      for (const h of [false, true]) releaseHeadgear(t, 0, h, !castShadows);
    }
    for (let i = 0; i < skeletons.length; i++) skeletons[i].dispose();
    disposeFallbackDataTex();
  }

  return {
    beginFrame, update, recordDowned, bufferKillEvent, clearDowned, reconcileDowned, setWoundSource, muzzleOf, getCorpseInfo, dispose,
    dropWeaponGeoms, dropWeaponGeomsByTeam, farDropWeaponGeomsByTeam, dropWeaponMat, clatterWeaponGeoms, clatterWeaponGeomsByTeam, farClatterWeaponGeomsByTeam, helmetPropGeoms, rigVariants,
    stepShapes, shapesLeft: () => toFill.length,
    startPrewarm: () => { if (prewarmHandle === null) schedulePrewarm(); },
  };
}
