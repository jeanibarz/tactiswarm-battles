/**
 * Round-persistent pool of killed soldiers: who died how (kill and grenade hints), the push the hit gives, the blood
 * under the body and torn-off limbs. The fall itself is physics: see ops_ragdoll.js. DOM-free, used by createOperators.
 */
import * as THREE from '../vendor/three.module.min.js';
import {
  BODY_SCALE, SPINE, SHOULDER_Y, NECK_Y, ANKLE_H, HIP_W, H_STAND, H_KNEEL, B_PELVIS, B_CHEST, B_HEAD, B_THIGH_L, B_SHIN_L, B_FOOT_L, B_THIGH_R, B_SHIN_R, B_FOOT_R, B_UARM_L, B_FARM_L, B_UARM_R, B_FARM_R, DC_STD, DC_SG, DC_DMR, DC_MELEE, DC_HEADSHOT, DC_HE, DC_PRONE, DC_FLANK, DC_NAMES, corpseSeed, clamp, lerp, wrapPi, N_BONES,
} from './ops_constants.js?v=6';
import { DECAL_VS, STAIN_FS, STAIN_MUL_FS, applyWoundMarks, clearWoundMarks } from './ops_materials.js?v=11';
import { _hit, _killEv, solveTorso, applyPose } from './ops_pose_ik.js?v=10';
import { makeRagdoll, startFrom, keepRoll, push, advance, poseBones, PT, STEP } from './ops_ragdoll.js?v=4';

export function createCorpseSystem(ctx) {
  const {
    scene, trackGeom, trackMat, MAX_DOWNED, ORDER_BODY, castShadows, isSolidTile, getMapSize,
    teamCol, bodyGeom, visorGeom, matDead, makeDeadMat, matVisor, stainGeom,
    makeSkeleton, makeSkinned, motion, resetAllMotion, clock, pose, liveBones, woundLog, woundMarks,
  } = ctx;
  const makeCorpseMat = typeof makeDeadMat === 'function' ? makeDeadMat : (t) => matDead[t];

  const STAIN_MAX_D = 2.2;
  const DEFAULT_ARENA = 1e5;
  function readArena(out) {
    if (typeof getMapSize === 'function') {
      const sz = getMapSize();
      if (sz && Number.isFinite(sz[0]) && Number.isFinite(sz[1])) {
        out.set(sz[0], sz[1]);
        return;
      }
    }
    out.set(DEFAULT_ARENA, DEFAULT_ARENA);
  }
  function wallDist(wx, wz, dx, dz, maxD) {
    if (isSolidTile(wx, wz)) return 0;
    let lo = 0;
    const step = 0.08;
    for (let d = step; d <= maxD + 1e-4; d += step) {
      const dd = d < maxD ? d : maxD;
      if (isSolidTile(wx + dx * dd, wz + dz * dd)) {
        let hi = dd;
        for (let k = 0; k < 4; k++) {
          const mid = 0.5 * (lo + hi);
          if (isSolidTile(wx + dx * mid, wz + dz * mid)) hi = mid;
          else lo = mid;
        }
        return lo;
      }
      lo = dd;
    }
    return maxD;
  }
  function isFullSolidTile(tx, tz) {
    return (
      isSolidTile(tx + 0.5, tz + 0.5)
      && isSolidTile(tx + 0.05, tz + 0.05)
      && isSolidTile(tx + 0.95, tz + 0.05)
      && isSolidTile(tx + 0.05, tz + 0.95)
      && isSolidTile(tx + 0.95, tz + 0.95)
    ) ? 1.0 : 0.0;
  }
  function updateWallClip(slot, wx, wz, atRest, locked) {
    readArena(slot.stainU.uArena.value);
    const tx0 = Math.round(wx) - 2;
    const tz0 = Math.round(wz) - 2;
    slot.stainU.uTileBase.value.set(tx0, tz0);
    const s = [
      [isFullSolidTile(tx0, tz0), isFullSolidTile(tx0 + 1, tz0), isFullSolidTile(tx0 + 2, tz0), isFullSolidTile(tx0 + 3, tz0)],
      [isFullSolidTile(tx0, tz0 + 1), isFullSolidTile(tx0 + 1, tz0 + 1), isFullSolidTile(tx0 + 2, tz0 + 1), isFullSolidTile(tx0 + 3, tz0 + 1)],
      [isFullSolidTile(tx0, tz0 + 2), isFullSolidTile(tx0 + 1, tz0 + 2), isFullSolidTile(tx0 + 2, tz0 + 2), isFullSolidTile(tx0 + 3, tz0 + 2)],
      [isFullSolidTile(tx0, tz0 + 3), isFullSolidTile(tx0 + 1, tz0 + 3), isFullSolidTile(tx0 + 2, tz0 + 3), isFullSolidTile(tx0 + 3, tz0 + 3)],
    ];
    slot.stainU.uSolidR0.value.set(s[0][0], s[0][1], s[0][2], s[0][3]);
    slot.stainU.uSolidR1.value.set(s[1][0], s[1][1], s[1][2], s[1][3]);
    slot.stainU.uSolidR2.value.set(s[2][0], s[2][1], s[2][2], s[2][3]);
    slot.stainU.uSolidR3.value.set(s[3][0], s[3][1], s[3][2], s[3][3]);
    const dPx = wallDist(wx, wz, 1, 0, STAIN_MAX_D);
    const dNx = wallDist(wx, wz, -1, 0, STAIN_MAX_D);
    const dPz = wallDist(wx, wz, 0, 1, STAIN_MAX_D);
    const dNz = wallDist(wx, wz, 0, -1, STAIN_MAX_D);
    slot.stainU.uWall.value.set(dPx, dNx, dPz, dNz);
    const clipRay = (d, dx, dz) => {
      if (d >= STAIN_MAX_D) return STAIN_MAX_D;
      const gx = Math.floor(wx + dx * (d + 0.01)) - tx0;
      const gz = Math.floor(wz + dz * (d + 0.01)) - tz0;
      if (gx >= 0 && gx < 4 && gz >= 0 && gz < 4 && s[gz][gx] > 0.5) return STAIN_MAX_D;
      return d;
    };
    slot.stainU.uWallClip.value.set(
      clipRay(dPx, 1, 0),
      clipRay(dNx, -1, 0),
      clipRay(dPz, 0, 1),
      clipRay(dNz, 0, -1),
    );
    slot.wallSet = true;
    slot.wallAtRest = Boolean(atRest);
    slot.wallLocked = Boolean(locked);
    slot.wallX = wx;
    slot.wallZ = wz;
  }
  const BODY_PTS = [
    [PT.HD, 0.16], [PT.SL, 0.17], [PT.SR, 0.17], [PT.WA, 0.19], [PT.HL, 0.16], [PT.HR, 0.16],
    [PT.EL, 0.09], [PT.ER, 0.09], [PT.PL, 0.08], [PT.PR, 0.08],
    [PT.KL, 0.10], [PT.KR, 0.10], [PT.AL, 0.08], [PT.AR, 0.08],
  ];
  // Normalized NW ground direction toward SUN_DIR (-0.6, 0.6, -0.45).
  const SUN_NX = -0.8;
  const SUN_NZ = -0.6;
  const TORSO_ANGLES = [Math.PI * 0.5, -Math.PI * 0.5, 1.13, -1.13, 2.01, -2.01, 2.44, -2.44];
  const HEAD_ANGLES = [0, 0.61, -0.61, 1.13, -1.13, Math.PI * 0.5, -Math.PI * 0.5, 2.01, -2.01];
  function computeSunGrid(wx, wz, outGrid) {
    // 4x4 visibility grid over [wx-0.6, wx+0.6] x [wz-0.6, wz+0.6] (0.40 m spacing) packed as 4-bit rows.
    let sum = 0;
    const rows = [0, 0, 0, 0];
    for (let iz = 0; iz < 4; iz++) {
      const sz = wz - 0.6 + iz * 0.4;
      let row = 0;
      for (let ix = 0; ix < 4; ix++) {
        const sx = wx - 0.6 + ix * 0.4;
        let lit = 1;
        for (let d = 0.35; d <= 5.6 + 1e-4; d += 0.35) {
          if (isSolidTile(sx + SUN_NX * d, sz + SUN_NZ * d)) { lit = 0; break; }
        }
        if (lit) {
          row |= (1 << ix);
          sum++;
        }
      }
      rows[iz] = row;
    }
    outGrid.set(rows[0], rows[1], rows[2], rows[3]);
    return sum / 16;
  }
  const _restRag = makeRagdoll();
  function copyRagdoll(src, dst) {
    dst.x.set(src.x); dst.p.set(src.p); dst.v.set(src.v); dst.rest.set(src.rest); dst.low.set(src.low);
    dst.t = src.t; dst.still = src.still; dst.atRest = src.atRest;
    dst.landed = src.landed; dst.down = src.down;
    dst.toneLeg = src.toneLeg; dst.toneTrunk = src.toneTrunk;
    dst.kneeL = src.kneeL; dst.kneeR = src.kneeR;
    dst.headYaw = src.headYaw; dst.headSide = src.headSide;
    dst.splay = src.splay; dst.feet = src.feet; dst.gone = src.gone;
    dst.pushX = src.pushX; dst.pushZ = src.pushZ;
    dst.back = src.back; dst.waist = src.waist; dst.seat = src.seat; dst.front = src.front;
    dst.ox = src.ox; dst.oz = src.oz;
  }
  // Choose pool world position, runoff direction, and sun/shade once from the fixed-step
  // atRest pose so blood stays pinned to the floor and matches across frame rates and scrubs.
  function lockPoolPlacement(slot, r) {
    let src = r;
    if (!r.atRest) {
      copyRagdoll(r, _restRag);
      advance(_restRag, Infinity, isSolidTile);
      src = _restRag;
    }
    const x = src.x;
    const cx = (x[PT.WA * 3] * 2 + x[PT.SL * 3] + x[PT.SR * 3]) / 4;
    const cz = (x[PT.WA * 3 + 2] * 2 + x[PT.SL * 3 + 2] + x[PT.SR * 3 + 2]) / 4;
    const dx = cx - (x[PT.HL * 3] + x[PT.HR * 3]) / 2;
    const dz = cz - (x[PT.HL * 3 + 2] + x[PT.HR * 3 + 2]) / 2;
    const dl = Math.hypot(dx, dz);
    const dirX = dl > 0.05 ? dx / dl : 1;
    const dirZ = dl > 0.05 ? dz / dl : 0;
    const style = slot.variant;
    const isHead = style === 1;
    const ax = isHead ? x[PT.HD * 3] : (x[PT.WA * 3] * 1.4 + x[PT.SL * 3] + x[PT.SR * 3]) / 3.4;
    const az = isHead ? x[PT.HD * 3 + 2] : (x[PT.WA * 3 + 2] * 1.4 + x[PT.SL * 3 + 2] + x[PT.SR * 3 + 2]) / 3.4;
    const gx = slot.group.position.x;
    const gz = slot.group.position.z;
    const wxA = gx + ax;
    const wzA = gz + az;
    const angles = isHead ? HEAD_ANGLES : TORSO_ANGLES;
    const tieSeed = ((slot.seed & 0xffff) / 65536) - 0.5;
    let bestScore = -1e9;
    let bestX = -dirZ;
    let bestZ = dirX;
    let bestWd = STAIN_MAX_D;
    for (let i = 0; i < angles.length; i++) {
      const a = angles[i];
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const ux = dirX * ca - dirZ * sa;
      const uz = dirX * sa + dirZ * ca;
      const wd = wallDist(wxA, wzA, ux, uz, 1.0);
      let score = wd < 0.65 ? -3.0 * (0.65 - wd) : 0.25 * Math.min(wd, 1.0);
      // Penalize overlap with actual resting body particles at two probe rings beside the wound.
      const p1x = ax + ux * 0.28;
      const p1z = az + uz * 0.28;
      const p2x = ax + ux * 0.44;
      const p2z = az + uz * 0.44;
      for (let j = 0; j < BODY_PTS.length; j++) {
        const [pt, rad] = BODY_PTS[j];
        const bx = x[pt * 3];
        const bz = x[pt * 3 + 2];
        const d1 = Math.hypot(p1x - bx, p1z - bz);
        if (d1 < rad + 0.16) score -= (rad + 0.16 - d1) * 4.5;
        const d2 = Math.hypot(p2x - bx, p2z - bz);
        if (d2 < rad + 0.16) score -= (rad + 0.16 - d2) * 2.5;
      }
      // Slight bias toward camera-facing (+Z) and expected runoff orientation (lateral for torso, crown for head).
      score += 0.08 * uz;
      score += isHead ? 0.18 * Math.max(0, ca) : 0.18 * Math.abs(sa);
      score += tieSeed * 0.06 * (i & 1 ? -1 : 1);
      if (score > bestScore) {
        bestScore = score;
        bestX = ux;
        bestZ = uz;
        bestWd = wd;
      }
    }
    // Keep tiny/dry pools tucked close to the wound using final pool radius (no growth-time slide).
    const uSeed = slot.stainU.uSeed.value;
    const hVar = (uSeed * 13.37) % 1.0;
    const dryThresh = style === 4 ? 0.28 : 0.20;
    const tLow = clamp((hVar - (dryThresh - 0.04)) / 0.09, 0.0, 1.0);
    const isLow = 1.0 - tLow * tLow * (3.0 - 2.0 * tLow);
    const bleederR = lerp(0.76, 1.04, clamp((hVar - dryThresh) / Math.max(1.0 - dryThresh, 0.1), 0.0, 1.0));
    let rVar = lerp(bleederR, lerp(0.28, 0.42, clamp(hVar / Math.max(dryThresh, 0.05), 0.0, 1.0)), isLow);
    if (style === 3) rVar = lerp(0.72, 1.04, hVar);
    const baseR = 0.350
      + (style === 1 ? 0.028 : 0)
      + (style === 2 ? 0.015 : 0)
      + (style === 5 ? 0.042 : 0)
      - (style === 4 ? 0.085 : 0)
      + (style === 3 ? 0.175 : 0);
    const shiftScale = clamp((baseR * rVar) / 0.15, 0.28, 1.0);
    const wantShift = isHead ? 0.22 : 0.28;
    const shift = Math.min(wantShift, Math.max(0.0, bestWd - 0.14)) * shiftScale;
    slot.poolWX = wxA + bestX * shift;
    slot.poolWZ = wzA + bestZ * shift;
    // Keep the locked pool centre on open floor if the resting head/wound clipped into a wall tile.
    if (isSolidTile(slot.poolWX, slot.poolWZ)) {
      const bx = gx + cx;
      const bz = gz + cz;
      if (!isSolidTile(bx, bz)) {
        slot.poolWX = bx;
        slot.poolWZ = bz;
      } else {
        let found = false;
        for (let rad = 0.08; rad <= 0.64 && !found; rad += 0.08) {
          for (let k = 0; k < 16; k++) {
            const a = (k / 16) * Math.PI * 2;
            const tx = bx + Math.cos(a) * rad;
            const tz = bz + Math.sin(a) * rad;
            if (!isSolidTile(tx, tz)) {
              slot.poolWX = tx;
              slot.poolWZ = tz;
              found = true;
              break;
            }
          }
        }
      }
    }
    slot.poolLocked = true;
    slot.stainU.uFlowDir.value.set(bestX, bestZ);
    slot.stainU.uSunLit.value = computeSunGrid(slot.poolWX, slot.poolWZ, slot.stainU.uSunGrid.value);
  }
  function resetWoundUniforms(slot) {
    for (let t = 0; t < 2; t++) {
      const u = slot.deadMats && slot.deadMats[t] && slot.deadMats[t].userData && slot.deadMats[t].userData.u;
      if (!u || !u.uWoundPos) continue;
      u.uWoundPos.value.set(0, 0.2, 0, -1);
      u.uWoundPos2.value.set(0, 0.2, 0, -1);
      u.uWoundAge.value.set(0, 0);
      u.uWoundMeta.value.set(1, 0, 0, 0);
      clearWoundMarks(u);
    }
    slot.woundAid = -1;
    slot.woundTick = -1;
    slot.woundRev = -1;
  }
  function applyCorpseWounds(slot, tickOpt) {
    if (!woundLog || !woundMarks || !slot.active || slot.agentId < 0) return;
    const u = slot.skin.material && slot.skin.material.userData && slot.skin.material.userData.u;
    if (!u || !u.uMarkN) return;
    const curTick = Number.isFinite(tickOpt)
      ? tickOpt
      : (clock.woundTick >= 0 ? clock.woundTick : (clock.lastTick >= 0 ? clock.lastTick : 0));
    woundLog.select(slot.agentId, curTick, woundMarks);
    applyWoundMarks(u, woundMarks);
    slot.woundAid = slot.agentId;
    slot.woundTick = curTick;
    slot.woundRev = clock.woundRev;
  }
  function configureCorpseWound(slot) {
    const inAng = wrapPi(slot.fallAng - slot.aim) + Math.PI;
    const dirX = Math.cos(inAng);
    const dirZ = Math.sin(inAng);
    const seed = slot.seed >>> 0;
    const seed01 = (seed & 0xffff) / 65536;
    const s2 = (((seed >>> 16) & 0xff) / 255) - 0.5;
    const s3 = (((seed >>> 24) & 0xff) / 255) - 0.5;
    const hJit = s2 * 0.04;
    const zJit = s3 * 0.06;
    let p1x = 0.128 * dirX, p1y = 0.195 + s2 * 0.11, p1z = 0.175 * dirZ, p1b = B_CHEST;
    let p2x = 0, p2y = 0.2, p2z = 0, p2b = -1;
    let rScale = slot.variant === 4 ? 0.85 : 1.0;
    let mode = 0;
    if (slot.isHeadshot || slot.dc === DC_HEADSHOT) {
      p1x = 0.095 * dirX; p1y = 0.108 + hJit; p1z = 0.080 * dirZ; p1b = B_HEAD;
      p2x = 0.06 * dirX; p2y = 0.31; p2z = 0.06 * dirZ; p2b = B_CHEST;
      rScale = 0.95; mode = 0;
    } else if (slot.dc === DC_HE) {
      p1x = 0.115 * dirX; p1y = 0.18 + hJit; p1z = 0.12 * dirZ + zJit; p1b = B_CHEST;
      p2x = 0.10 * dirX; p2y = 0.06; p2z = 0.08 * dirZ; p2b = B_PELVIS;
      rScale = 1.65; mode = 4;
    } else if (slot.dc === DC_DMR) {
      const y = 0.20 + hJit;
      p1x = 0.128 * dirX; p1y = y; p1z = 0.16 * dirZ + zJit * 0.5; p1b = B_CHEST;
      p2x = -0.128 * dirX; p2y = y - 0.02; p2z = -0.16 * dirZ; p2b = B_CHEST;
      rScale = 1.15; mode = 1;
    } else if (slot.dc === DC_SG) {
      p1x = 0.128 * dirX; p1y = 0.19 + hJit; p1z = 0.165 * dirZ + zJit * 0.5; p1b = B_CHEST;
      p2x = 0.115 * dirX; p2y = 0.06; p2z = 0.09 * dirZ; p2b = B_PELVIS;
      rScale = 1.25; mode = 2;
    } else if (slot.dc === DC_MELEE || slot.isBackstab) {
      if (slot.isBackstab) {
        p1x = -0.125; p1y = 0.18 + hJit * 0.5; p1z = zJit * 1.4; p1b = B_CHEST;
      } else {
        p1x = 0.125 * dirX; p1y = 0.18 + hJit; p1z = 0.16 * dirZ; p1b = B_CHEST;
      }
      p2b = -1; rScale = 1.05; mode = 3;
    }
    for (let t = 0; t < 2; t++) {
      const u = slot.deadMats && slot.deadMats[t] && slot.deadMats[t].userData && slot.deadMats[t].userData.u;
      if (!u || !u.uWoundPos) continue;
      u.uWoundPos.value.set(p1x, p1y, p1z, p1b);
      u.uWoundPos2.value.set(p2x, p2y, p2z, p2b);
      u.uWoundMeta.value.set(rScale, 1.0, mode, seed01);
    }
  }
  function syncWoundAge(slot, uDry) {
    const soakAge = Math.max(0, slot.bloodAge);
    const soakProg = clamp(0.22 * (1 - Math.exp(-soakAge / 0.45)) + 0.78 * (1 - Math.exp(-soakAge / 7.5)), 0, 1);
    const mat = slot.skin.material;
    const wa = mat && mat.userData && mat.userData.u && mat.userData.u.uWoundAge;
    if (wa) wa.value.set(soakProg, uDry);
  }
  const LOOK_STEPS = 32; // fixed solver steps per drawn frame for look-ahead rest pose (no blood-frame hitch)
  function resetLookAhead(slot) {
    slot.poolLocked = false;
    slot.lookInit = false;
    slot.lookReady = false;
    slot.poolWX = 0;
    slot.poolWZ = 0;
    slot.poseSettled = false;
  }
  function resetStainUniforms(slot) {
    const u = slot.stainU;
    u.uA.value = 0;
    u.uDry.value = 0;
    u.uDashed.value = 0;
    u.uDir.value.set(1, 0);
    u.uPoolOff.value.set(0, 0);
    u.uFlowDir.value.set(1, 0);
    u.uSunLit.value = 1.0;
    u.uSunGrid.value.set(15, 15, 15, 15);
    u.uSeed.value = 0;
    u.uStyle.value = 0;
    u.uTrail.value = 0.35;
    readArena(u.uArena.value);
    u.uWall.value.set(STAIN_MAX_D, STAIN_MAX_D, STAIN_MAX_D, STAIN_MAX_D);
    u.uWallClip.value.set(STAIN_MAX_D, STAIN_MAX_D, STAIN_MAX_D, STAIN_MAX_D);
    u.uTileBase.value.set(0, 0);
    u.uSolidR0.value.set(0, 0, 0, 0);
    u.uSolidR1.value.set(0, 0, 0, 0);
    u.uSolidR2.value.set(0, 0, 0, 0);
    u.uSolidR3.value.set(0, 0, 0, 0);
    resetWoundUniforms(slot);
    slot.wallSet = false;
    slot.wallAtRest = false;
    slot.wallLocked = false;
    slot.wallX = 0;
    slot.wallZ = 0;
    slot.bloodKnown = false;
    slot.deathTick = 0;
    slot.bloodTick = 0;
    slot.bloodSub = 0;
    slot.bloodBase = 0;
    slot.bloodAge = 0;
    slot.bloodSynced = false;
    slot.bloodDirty = false;
    resetLookAhead(slot);
    slot.stain.visible = false;
    slot.stainMul.visible = false;
  }

  // ---- corpses (round-persistent downed pool)
  const corpses = [];
  // Shared glossy wet-crimson stump cap geometry/material for blast-dismembered joints (zero body tri-budget impact)
  const stumpCapGeom = trackGeom(new THREE.SphereGeometry(0.068, 8, 6));
  const stumpCapMat = trackMat(new THREE.MeshStandardMaterial({ color: 0x3b0506, roughness: 0.24, metalness: 0.0 }));
  for (let i = 0; i < MAX_DOWNED; i++) {
    const group = new THREE.Group();
    group.visible = false;
    const stainU = {
      uA: { value: 0 },
      uDry: { value: 0 },
      uTeam: { value: new THREE.Color() },
      uDashed: { value: 0 },
      uDir: { value: new THREE.Vector2(1, 0) },
      uPoolOff: { value: new THREE.Vector2(0, 0) },
      uFlowDir: { value: new THREE.Vector2(1, 0) },
      uSunLit: { value: 1.0 },
      uSunGrid: { value: new THREE.Vector4(15, 15, 15, 15) },
      uSeed: { value: 0 },
      uStyle: { value: 0 },
      uTrail: { value: 0.35 },
      uArena: { value: new THREE.Vector2(DEFAULT_ARENA, DEFAULT_ARENA) },
      uWall: { value: new THREE.Vector4(STAIN_MAX_D, STAIN_MAX_D, STAIN_MAX_D, STAIN_MAX_D) },
      uWallClip: { value: new THREE.Vector4(STAIN_MAX_D, STAIN_MAX_D, STAIN_MAX_D, STAIN_MAX_D) },
      uTileBase: { value: new THREE.Vector2(0, 0) },
      uSolidR0: { value: new THREE.Vector4(0, 0, 0, 0) },
      uSolidR1: { value: new THREE.Vector4(0, 0, 0, 0) },
      uSolidR2: { value: new THREE.Vector4(0, 0, 0, 0) },
      uSolidR3: { value: new THREE.Vector4(0, 0, 0, 0) },
    };
    const stainMat = trackMat(new THREE.ShaderMaterial({
      uniforms: stainU,
      vertexShader: DECAL_VS,
      fragmentShader: STAIN_FS,
      transparent: true,
      depthWrite: false,
      premultipliedAlpha: true,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    }));
    const stain = new THREE.Mesh(stainGeom, stainMat);
    stain.rotation.x = -Math.PI / 2;
    stain.position.y = 0.048;
    stain.renderOrder = 2.5;
    group.add(stain);
    const body = new THREE.Group();
    body.scale.setScalar(BODY_SCALE);
    group.add(body);
    const { bones, skeleton } = makeSkeleton(body);
    const stumpCaps = [0, 1, 2, 3, 4].map((ci) => {
      const cap = new THREE.Mesh(stumpCapGeom, stumpCapMat);
      cap.renderOrder = ORDER_BODY;
      cap.visible = false;
      if (ci === 0) cap.scale.set(0.80, 0.68, 0.80); // flush with the slim neck gaiter
      else if (ci < 3) cap.scale.set(1.0, 0.90, 1.0);
      else cap.scale.set(1.08, 0.85, 1.08);
      bones[ci < 3 ? B_CHEST : B_PELVIS].add(cap);
      return cap;
    });
    const deadMats = [0, 1].map((t) => makeCorpseMat(t));
    const skin = makeSkinned(bodyGeom(0, 1, true, false), deadMats[0], skeleton);
    skin.renderOrder = ORDER_BODY;
    group.add(skin);
    const skinGlass = makeSkinned(visorGeom(1, 0, true), matVisor, skeleton);
    skinGlass.renderOrder = ORDER_BODY + 2;
    skinGlass.visible = false;
    skin.add(skinGlass);
    if (castShadows) skin.castShadow = true;
    // Append Pass 1 multiply mesh last so children[0] (stain), [1] (body), [2] (skin) stay stable.
    const stainMulMat = trackMat(new THREE.ShaderMaterial({
      uniforms: stainU,
      vertexShader: DECAL_VS,
      fragmentShader: STAIN_MUL_FS,
      transparent: true,
      depthWrite: false,
      toneMapped: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.DstColorFactor,
      blendDst: THREE.ZeroFactor,
      blendEquationAlpha: THREE.AddEquation,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneFactor,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    }));
    const stainMul = new THREE.Mesh(stainGeom, stainMulMat);
    stainMul.rotation.x = -Math.PI / 2;
    stainMul.position.y = 0.048;
    stainMul.renderOrder = 2;
    group.add(stainMul);
    scene.add(group);
    corpses.push({
      active: false, agentId: -1, group, body, bones, skin, skinGlass, stumpCaps, deadMats,
      woundAid: -1, woundTick: -1, woundRev: -1,
      stain, stainMul, stainU, rag: makeRagdoll(), lookRag: makeRagdoll(), born: 0, simAge: 0, animate: false, laidDown: false, pendingDir: false,
      bloodKnown: false, deathTick: 0, bloodTick: 0, bloodSub: 0, bloodBase: 0, bloodAge: 0, bloodSynced: false, bloodDirty: false,
      wallSet: false, wallAtRest: false, wallLocked: false, wallX: 0, wallZ: 0, poolLocked: false, lookInit: false, lookReady: false, poolWX: 0, poolWZ: 0,
      poseSettled: false, settledGX: 0, settledGZ: 0, drawnVariant: -1, drawnDismember: -1, drawnLaidDown: false, drawnRole: -1,
      fallAng: 0, aim: 0, done: false, variant: 0, dc: DC_STD, seed: 0, spinSign: 1, dismemberMask: 0,
      blastX: 0, blastZ: 0, blastDist: 99, isBomb: false,
      killWeapon: -1, victimWeapon: 1, hitDist: 6.0, isBackstab: false, isHeadshot: false,
      helmetPop: false, backShield: false,
      handX: 0, handY: 1.05, handZ: 0,
      headX: 0, headY: 1.56, headZ: 0,
      velX: 0, velY: 0.85, velZ: 0,
      info: {
        active: false, agentId: -1, x: 0, y: 0, aim: 0, fallAng: 0,
        team: 0, role: 1, helmet: false, variant: 0, dismemberMask: 0,
        blastX: 0, blastZ: 0, blastDist: 99, isBomb: false, seed: 0,
        deathClass: 'std', killWeapon: -1, victimWeapon: 1, hitDist: 6.0,
        isBackstab: false, isHeadshot: false, laidDown: false, helmetPop: false,
        handX: 0, handY: 1.05, handZ: 0, headX: 0, headY: 1.56, headZ: 0,
        velX: 0, velY: 0.85, velZ: 0, spinSign: 1,
      },
    });
  }

  // Deterministic explosion dismemberment bitmask:
  // bit 0 = head, 1 = L arm, 2 = R arm, 3 = L leg, 4 = R leg, 5 = torso obliterated (ground zero)
  function computeDismemberMask(seed, dist, isBomb) {
    const s = seed >>> 0;
    if ((isBomb && dist < 4.5) || dist < 1.35) return 0x3f;
    if ((isBomb && dist < 9.5) || dist < 2.8) {
      let mask = 0;
      if ((s & 3) !== 0) mask |= 1; // head blown off 75% at close blast
      mask |= (s & 4) ? 2 : 4; // at least one arm
      if (s & 8) mask |= 6; // often both arms
      mask |= (s & 16) ? 8 : 16; // at least one leg
      if (s & 32) mask |= 24; // often both legs
      return mask;
    }
    // Mid-range blast (2.8..6.8m): 2-3 severed limbs + possible decapitation
    let mask = 0;
    const armBit = (s & 1) ? 2 : 4;
    const legBit = (s & 2) ? 8 : 16;
    mask |= armBit | legBit;
    if ((s & 12) === 0) mask |= 1; // 25% head/helmet blown off
    else if (s & 4) mask |= (armBit ^ 6); // or second arm
    else if (s & 8) mask |= (legBit ^ 24); // or second leg
    return mask;
  }

  // Zero-alloc recent event hint buffers populated by bufferKillEvent() so skipped ticks
  // between animation frames never drop weapon class / HE detonation / helmet break metadata.
  const MAX_KILL_HINTS = 16;
  const MAX_HE_HINTS = 8;
  const killHints = [];
  for (let i = 0; i < MAX_KILL_HINTS; i++) {
    killHints.push({
      used: false, hasKill: false, time: -999, victim: -1, weapon: -1, isHe: false,
      isHeadshot: false, isFlank: false, isMelee: false, isBackstab: false,
      helmetBreak: false, killerId: -1,
    });
  }
  let killHintCursor = 0;
  const heHints = [];
  for (let i = 0; i < MAX_HE_HINTS; i++) {
    heHints.push({ used: false, time: -999, x: 0, z: 0 });
  }
  let heHintCursor = 0;

  function clearEventHints() {
    for (let i = 0; i < MAX_KILL_HINTS; i++) killHints[i].used = false;
    for (let i = 0; i < MAX_HE_HINTS; i++) heHints[i].used = false;
  }

  function applyKillEventFields(out, e) {
    if (Number.isInteger(e.killer) && e.killer >= 0) out.killerId = e.killer;
    const w = e.weapon;
    if (w === 0 || w === 'SG') out.weapon = 0;
    else if (w === 1 || w === 'AR') out.weapon = 1;
    else if (w === 2 || w === 'DMR') out.weapon = 2;
    else if (w === 3 || w === 'PIS' || w === 'PISTOL') out.weapon = 3;
    else if (w === 4 || w === 'KNIFE' || w === 'MELEE') {
      out.weapon = 4;
      out.isMelee = true;
    } else if (w === 'BACKSTAB') {
      out.weapon = 4;
      out.isMelee = true;
      out.isBackstab = true;
    } else if (w === 'HE') {
      out.isHe = true;
    }
    const flags = e.flags;
    if (Array.isArray(flags)) {
      for (let k = 0; k < flags.length; k++) {
        const fl = flags[k];
        if (fl === 'he') out.isHe = true;
        else if (fl === 'headshot') out.isHeadshot = true;
        else if (fl === 'flank') out.isFlank = true;
        else if (fl === 'melee') out.isMelee = true;
        else if (fl === 'backstab') {
          out.isMelee = true;
          out.isBackstab = true;
        } else if (fl === 'pistol' && out.weapon < 0) {
          out.weapon = 3;
        }
      }
    }
  }

  function bufferKillEvent(ev) {
    if (!ev) return;
    const kind = ev.kind || ev.type;
    if (kind === 'he_detonate') {
      const ex = Number(ev.x);
      const ez = Number(ev.y);
      if (!Number.isFinite(ex) || !Number.isFinite(ez)) return;
      const slot = heHints[heHintCursor];
      heHintCursor = (heHintCursor + 1) % MAX_HE_HINTS;
      slot.used = true;
      slot.time = clock.sec;
      slot.x = ex;
      slot.z = ez;
      return;
    }
    if (kind === 'helmet_break' || kind === 'kill' || kind === 'team_kill') {
      const vid = Number.isInteger(ev.victim) ? ev.victim : (Number.isInteger(ev.id) ? ev.id : -1);
      if (vid < 0) return;
      let slot = null;
      for (let i = 0; i < MAX_KILL_HINTS; i++) {
        const dtHint = clock.sec - killHints[i].time;
        if (killHints[i].used && killHints[i].victim === vid && dtHint >= 0 && dtHint < 0.25) {
          slot = killHints[i];
          break;
        }
      }
      if (!slot) {
        slot = killHints[killHintCursor];
        killHintCursor = (killHintCursor + 1) % MAX_KILL_HINTS;
        slot.used = true;
        slot.hasKill = false;
        slot.victim = vid;
        slot.weapon = -1;
        slot.isHe = false;
        slot.isHeadshot = false;
        slot.isFlank = false;
        slot.isMelee = false;
        slot.isBackstab = false;
        slot.helmetBreak = false;
        slot.killerId = -1;
      }
      slot.time = clock.sec;
      if (kind === 'helmet_break') {
        slot.helmetBreak = true;
      } else {
        slot.hasKill = true;
        applyKillEventFields(slot, ev);
      }
    }
  }

  const _blast = { found: false, bx: 0, bz: 0, dist: 99, isBomb: false };
  function detectExplosionKill(frame, agentId, x, y) {
    _blast.found = false;
    _blast.bx = x;
    _blast.bz = y;
    _blast.dist = 99;
    _blast.isBomb = false;
    if (!frame) return _blast;
    const evs = frame.events;
    let hasHeKillEvent = false;
    let hasOtherKillEvent = false;
    let bestD2 = 6.8 * 6.8;
    if (Array.isArray(evs)) {
      for (let i = 0; i < evs.length; i++) {
        const e = evs[i];
        if (!e) continue;
        if ((e.kind === 'kill' || e.kind === 'team_kill') && (e.victim === agentId || e.id === agentId)) {
          if (e.weapon === 'HE' || (Array.isArray(e.flags) && e.flags.includes('he'))) {
            hasHeKillEvent = true;
          } else if (e.weapon) {
            hasOtherKillEvent = true; // killed by a gun or knife on the tick a grenade went off nearby
          }
        }
        if (e.kind === 'he_detonate') {
          const ex = Number(e.x);
          const ez = Number(e.y);
          if (!Number.isFinite(ex) || !Number.isFinite(ez)) continue;
          const dx = x - ex;
          const dz = y - ez;
          const d2 = dx * dx + dz * dz;
          if (d2 < bestD2) {
            bestD2 = d2;
            _blast.found = true;
            _blast.bx = ex;
            _blast.bz = ez;
            _blast.dist = Math.sqrt(d2);
            _blast.isBomb = false;
          }
        }
      }
    }
    // Check recent buffered kill/HE hints if frame.events lacked them (skipped tick between renders)
    if (!hasHeKillEvent && !hasOtherKillEvent) {
      for (let i = 0; i < MAX_KILL_HINTS; i++) {
        const h = killHints[i];
        if (!h.used || h.victim !== agentId) continue;
        const dtHint = clock.sec - h.time;
        if (dtHint < 0 || dtHint > 0.25) { h.used = false; continue; }
        if (!h.hasKill) continue;
        if (h.isHe) hasHeKillEvent = true;
        else if (h.weapon >= 0 || h.isMelee) hasOtherKillEvent = true;
      }
    }
    if (!_blast.found && !hasOtherKillEvent) {
      for (let i = 0; i < MAX_HE_HINTS; i++) {
        const h = heHints[i];
        if (!h.used) continue;
        const dtHint = clock.sec - h.time;
        if (dtHint < 0 || dtHint > 0.18) { h.used = false; continue; }
        const dx = x - h.x;
        const dz = y - h.z;
        const d2 = dx * dx + dz * dz;
        if (d2 < bestD2) {
          bestD2 = d2;
          _blast.found = true;
          _blast.bx = h.x;
          _blast.bz = h.z;
          _blast.dist = Math.sqrt(d2);
          _blast.isBomb = false;
        }
      }
    }
    if (hasOtherKillEvent && !hasHeKillEvent) _blast.found = false;
    if (hasHeKillEvent && !_blast.found) {
      _blast.found = true;
      _blast.bx = x - Math.cos(0.7) * 1.4;
      _blast.bz = y - Math.sin(0.7) * 1.4;
      _blast.dist = 1.4;
      _blast.isBomb = false;
    }
    // The site bomb never kills anyone in the simulator (win_reason 3 is also set when both teams
    // are wiped out with the bomb armed), so only HE grenades dismember.
    return _blast;
  }

  function syncCorpseInfo(slot, team, role, helmet) {
    const inf = slot.info;
    inf.active = slot.active;
    inf.agentId = slot.agentId;
    inf.x = slot.group.position.x;
    inf.y = slot.group.position.z;
    inf.aim = slot.aim;
    inf.fallAng = slot.fallAng;
    inf.team = team;
    inf.role = role;
    inf.helmet = helmet;
    inf.variant = slot.variant;
    inf.dismemberMask = slot.dismemberMask;
    inf.blastX = slot.blastX;
    inf.blastZ = slot.blastZ;
    inf.blastDist = slot.blastDist;
    inf.isBomb = slot.isBomb;
    inf.seed = slot.seed;
    inf.deathClass = DC_NAMES[slot.dc] || 'std';
    inf.killWeapon = slot.killWeapon;
    inf.victimWeapon = slot.victimWeapon;
    inf.hitDist = slot.hitDist;
    inf.isBackstab = slot.isBackstab;
    inf.isHeadshot = slot.isHeadshot;
    inf.laidDown = slot.laidDown;
    inf.helmetPop = slot.helmetPop;
    inf.handX = slot.handX;
    inf.handY = slot.handY;
    inf.handZ = slot.handZ;
    inf.headX = slot.headX;
    inf.headY = slot.headY;
    inf.headZ = slot.headZ;
    inf.velX = slot.velX;
    inf.velY = slot.velY;
    inf.velZ = slot.velZ;
    inf.spinSign = slot.spinSign;
  }

  function computeCorpseVel(slot, m) {
    let pvx = m.init ? m.vx : 0;
    let pvz = m.init ? m.vz : 0;
    const psp = Math.hypot(pvx, pvz);
    if (psp > 7.5) {
      const sc = 7.5 / psp;
      pvx *= sc;
      pvz *= sc;
    }
    const ca = Math.cos(slot.fallAng);
    const sa = Math.sin(slot.fallAng);
    let kickH = 1.05;
    let kickY = 0.52;
    if (slot.dc === DC_HE) {
      const pwr = clamp(1.3 - slot.blastDist / 6.5, 0.4, 1.25);
      kickH = 3.4 + 2.8 * pwr;
      kickY = 2.4 + 1.5 * pwr;
    } else if (slot.dc === DC_SG) {
      const sgP = clamp(1.35 - slot.hitDist / 10, 0.48, 1.25);
      kickH = 1.8 + 1.4 * sgP;
      kickY = 0.92 + 0.40 * sgP;
    } else if (slot.dc === DC_DMR) {
      kickH = 0.88;
      kickY = 0.62;
    } else if (slot.dc === DC_HEADSHOT) {
      kickH = 0.90;
      kickY = 0.58;
    } else if (slot.dc === DC_MELEE) {
      kickH = slot.isBackstab ? 1.15 : 0.75;
      kickY = 0.48;
    } else if (slot.dc === DC_FLANK) {
      kickH = 1.25;
      kickY = 0.60;
    } else if (slot.dc === DC_PRONE) {
      kickH = 0.38;
      kickY = 0.24;
    }
    slot.velX = 0.45 * pvx + ca * kickH;
    slot.velY = kickY;
    slot.velZ = 0.45 * pvz + sa * kickH;
  }

  function setupCorpse(slot, agentId, x, y, aim, team, animate, deathTickKnownOpt, curTickOpt) {
    const m = motion[agentId & 31];
    const t = team === 1 ? 1 : 0;
    const role = clamp(m.role | 0, 0, 2);
    const vw = (m.weapon === 0 || m.weapon === 1 || m.weapon === 2 || m.weapon === 3 || m.weapon === 4) ? m.weapon : -1;
    slot.active = true;
    slot.agentId = agentId;
    slot.group.visible = true;
    slot.group.position.set(x, 0, y);
    slot.aim = aim || 0;
    slot.fallAng = slot.aim + Math.PI; // default: fall backwards
    slot.animate = animate;
    slot.born = clock.sec;
    slot.simAge = animate ? 0 : 4.0;
    slot.done = false;
    slot.seed = corpseSeed(agentId, x, y);
    slot.variant = 0;
    slot.dc = DC_STD;
    slot.spinSign = (slot.seed & 1) ? 1 : -1;
    slot.dismemberMask = 0;
    slot.blastX = x;
    slot.blastZ = y;
    slot.blastDist = 99;
    slot.isBomb = false;
    slot.killWeapon = -1;
    slot.victimWeapon = vw;
    slot.hitDist = 6.0;
    slot.isBackstab = false;
    slot.isHeadshot = false;
    slot.helmetPop = false;
    slot.backShield = Boolean(m.backShield);
    slot.pendingDir = false;
    slot.skin.visible = true;
    // Killed while lying prone (and on screen): nothing to fall from, the body goes slack where it lies.
    slot.laidDown = Boolean(animate && m.init && m.proneK > 0.88);
    if (slot.laidDown) slot.dc = DC_PRONE;
    const ca = Math.cos(slot.aim);
    const sa = Math.sin(slot.aim);
    if (m.init && m.gripOk) {
      slot.handX = m.gripX;
      slot.handY = m.gripY;
      slot.handZ = m.gripZ;
    } else {
      slot.handX = x + ca * 0.25;
      slot.handY = slot.laidDown ? 0.24 : 1.05;
      slot.handZ = y + sa * 0.25;
    }
    if (m.init && m.headOk) {
      slot.headX = m.headX;
      slot.headY = m.headY;
      slot.headZ = m.headZ;
    } else {
      slot.headX = x;
      slot.headY = slot.laidDown ? 0.28 : 1.56;
      slot.headZ = y;
    }
    computeCorpseVel(slot, m);
    slot.skin.geometry = bodyGeom(t, role, m.helmet, slot.backShield);
    if (slot.skinGlass) {
      const vg = visorGeom(t, role, m.helmet);
      if (vg) { slot.skinGlass.geometry = vg; slot.skinGlass.visible = true; } else { slot.skinGlass.visible = false; }
    }
    slot.skin.material = slot.deadMats[t];
    resetStainUniforms(slot);
    configureCorpseWound(slot);
    slot.stainU.uTeam.value.copy(teamCol[t]);
    slot.stainU.uDashed.value = 1 - t;
    slot.stainU.uSeed.value = (slot.seed & 0xffff) / 65536;
    slot.stainU.uTrail.value = slot.laidDown ? 0.0 : 0.35;
    const curTick = Number.isFinite(curTickOpt) ? curTickOpt : (clock.lastTick >= 0 ? clock.lastTick : 0);
    const known = deathTickKnownOpt !== undefined ? Boolean(deathTickKnownOpt) : Boolean(animate);
    slot.bloodKnown = known;
    slot.deathTick = known ? curTick : (curTick - UNSEEN_BLOOD_AGE * 20);
    slot.bloodTick = curTick;
    slot.bloodSub = 0;
    slot.bloodBase = Math.max(known ? 0 : UNSEEN_BLOOD_AGE, (curTick - slot.deathTick) / 20);
    slot.bloodAge = slot.bloodBase;
    slot.bloodSynced = true;
    slot.bloodDirty = false;
    updateWallClip(slot, x, y, false, false);
    syncCorpseInfo(slot, t, role, m.helmet);
    startFall(slot, m);
  }

  // How far the kit on the chest reaches behind and in front of the spine: a body rests on its pack, its shield or its
  // armour. A pack gives way under the weight; a shield is a hard board that reaches below the waist.
  const depths = new WeakMap();
  function restOnKit(r, geometry, shield) {
    let d = depths.get(geometry);
    if (!d) {
      const pos = geometry.attributes.position;
      const bone = geometry.attributes.skinIndex;
      let back = 0;
      let front = 0;
      for (let i = 0; i < pos.count; i++) {
        const y = pos.getY(i);
        if (bone.getX(i) !== B_CHEST || y < 0 || y > 0.42 || Math.abs(pos.getZ(i)) > 0.2) continue;
        back = Math.max(back, -pos.getX(i));
        front = Math.max(front, pos.getX(i));
      }
      d = [clamp(back * BODY_SCALE, 0.13, 0.38), clamp(front * BODY_SCALE, 0.13, 0.30)];
      depths.set(geometry, d);
    }
    r.back = d[0] * (shield ? 1 : 0.8);
    r.waist = d[0] * (shield ? 1 : 0.62);
    r.seat = shield ? d[0] * 0.92 : 0.145;
    r.front = d[1];
  }

  // Stands (or crouches) the skeleton of a corpse nobody saw alive, as the start of its fall.
  function defaultPose(slot, crouch) {
    const P = pose;
    P.px = P.pz = P.pYaw = P.pPitch = P.pRoll = P.cYaw = P.cRoll = P.hYaw = P.hPitch = P.hRoll = 0;
    P.py = lerp(H_STAND, H_KNEEL + 0.08, crouch);
    P.cPitch = 0.12 + 0.2 * crouch;
    solveTorso(P);
    for (let s = 0; s < 2; s++) {
      const z = s ? 1 : -1;
      P.foot.set([s ? -0.1 : 0.12, ANKLE_H, z * 0.13, 1, 0, z * 0.2, 1, 0.1, z * 0.2], s * 9);
      P.hand.set([P.shoulder[s * 3] + 0.26, P.shoulder[s * 3 + 1] - 0.22, z * 0.1, -0.3, -1, z * 0.6], s * 6);
    }
    applyPose(slot.bones, P);
    slot.body.rotation.y = -slot.aim;
    slot.group.updateMatrixWorld(true);
    return slot.bones;
  }

  // From the last picture of the living soldier: every joint where it was, moving as fast as the soldier moved.
  function startFall(slot, m) {
    slot.poseSettled = false;
    const r = slot.rag;
    const ox = slot.group.position.x;
    const oz = slot.group.position.z;
    const seen = slot.animate && m.init ? liveBones(slot.agentId) : null;
    for (const b of slot.bones) b.scale.setScalar(1); // the last body here may have lost limbs
    for (const c of slot.stumpCaps) c.visible = false;
    const from = seen || defaultPose(slot, slot.animate && m.init ? clamp(m.crouchK, 0, 1) : 0);
    startFrom(r, from, ox, oz);
    slot.body.rotation.y = 0;
    if (seen) {
      keepRoll(r, slot.bones, seen);
    } else {
      for (const q of r.roll) q.identity();
    }
    restOnKit(r, slot.skin.geometry, slot.backShield);
    r.headSide = (slot.seed & 0x1000000) ? -1 : 1;
    r.splay = 0.55 + ((slot.seed >>> 25) & 0x7f) / 127;
    if (slot.animate && m.init && !slot.laidDown) {
      const sp = Math.hypot(m.vx, m.vz) || 1;
      const k = Math.min(sp / Math.max(clock.corpseRate, 0.15), 7.5) / sp; // metres per second of match time
      for (let a = 0; a < PT.KL; a++) push(r, a, m.vx * k, 0, m.vz * k);
      // A swinging leg swings on, the foot on the ground stays behind.
      const rate = 1 / Math.max(clock.corpseRate, 0.15);
      for (let s = 0; s < 2; s++) {
        const fx = m.fvx[s] * rate;
        const fz = m.fvz[s] * rate;
        const fy = m.fvy[s] * rate;
        const c = Math.min(1, 12 / (Math.hypot(fx, fy, fz) || 1));
        const knee = s ? PT.KR : PT.KL;
        const kx = m.kneeV[s * 3] * rate, ky = m.kneeV[s * 3 + 1] * rate, kz = m.kneeV[s * 3 + 2] * rate;
        const ck = Math.min(1, 12 / (Math.hypot(kx, ky, kz) || 1));
        push(r, knee, kx * ck, ky * ck, kz * ck);
        push(r, knee + 1, fx * c, fy * c, fz * c);
        push(r, knee + 2, fx * c, fy * c, fz * c);
      }
    }
    poseBones(r, slot.bones);
    slot.stain.visible = false;
    slot.stainMul.visible = false;
  }

  // What the hit does: how hard and where it pushes, and how fast the legs give way.
  function hitBody(slot, power = 1) {
    slot.poseSettled = false;
    const r = slot.rag;
    const dc = slot.dc;
    const ca = Math.cos(slot.fallAng);
    const sa = Math.sin(slot.fallAng);
    const seed = slot.seed >>> 0;
    const s0 = ((seed & 0xff) / 127.5) - 1;
    const s1 = (((seed >>> 8) & 0xff) / 127.5) - 1;
    const s2 = (((seed >>> 16) & 0xff) / 127.5) - 1;
    const kick = (a, h, up = 0, side = 0) => push(r, a, ca * h - sa * side, up, sa * h + ca * side);
    let chest = 1.0;
    let head = 0.8;
    let hips = 0.35;
    let up = 0;
    let twist = 0.5 * s0;
    if (dc === DC_SG) {
      chest = 1.5 + 1.3 * power; head = 0.9; hips = 0.9 + 0.7 * power; up = 0.35 * power; r.toneLeg = 0.10;
    } else if (dc === DC_DMR) {
      chest = 1.5; head = slot.isHeadshot ? 3.0 : 0.9; r.toneLeg = 0.08; r.toneTrunk = 0.14;
    } else if (dc === DC_HEADSHOT) { // the lights go out: everything lets go at once
      chest = 0.45; head = 2.6; hips = 0; r.toneLeg = 0.045; r.toneTrunk = 0.09;
    } else if (dc === DC_MELEE) {
      chest = slot.isBackstab ? 1.1 : 0.6; head = 0.3; r.toneLeg = 0.18; r.toneTrunk = 0.35;
    } else if (dc === DC_FLANK) {
      chest = 1.2; twist = 1.5 * slot.spinSign;
    } else if (dc === DC_PRONE) {
      chest = 0.15; head = 0.4; hips = 0; twist = 0; r.toneTrunk = 0.12;
    } else if (dc === DC_HE) {
      chest = 2.8 + 2.0 * power; head = chest * 1.1; hips = 1.6 + 1.2 * power; up = 1.3 + 1.2 * power;
      twist = 2.4 * slot.spinSign; r.toneLeg = 0.05; r.toneTrunk = 0.12;
    }
    kick(PT.WA, (chest + hips) / 2, up, 0);
    kick(PT.SL, chest, up, 0);
    kick(PT.SR, chest, up, 0);
    kick(PT.HD, head, up, 0.4 * s1);
    kick(PT.HL, hips, up);
    kick(PT.HR, hips, up);
    // turns the shoulders: one goes with the shot, the other against it
    const rx = r.x[PT.SR * 3] - r.x[PT.SL * 3];
    const rz = r.x[PT.SR * 3 + 2] - r.x[PT.SL * 3 + 2];
    const rl = Math.hypot(rx, rz) || 1;
    push(r, PT.SR, (-rz / rl) * twist, 0, (rx / rl) * twist);
    push(r, PT.SL, (rz / rl) * twist, 0, (-rx / rl) * twist);
    if (dc === DC_HE) {
      for (const [a, s] of [[PT.PL, s0], [PT.PR, s1], [PT.AL, s2], [PT.AR, -s0], [PT.KL, s1], [PT.KR, -s2]]) {
        kick(a, 2.2 * power + 2.4 * s, up * (1 + 0.6 * s), 2.6 * s);
      }
    } else if (!slot.laidDown) {
      r.kneeL = s2 > 0 ? 16 : 9; // one knee gives way before the other
      r.kneeR = s2 > 0 ? 9 : 16;
      push(r, PT.PL, 0.6 * s1, 0.4, 0.6 * s0);
      push(r, PT.PR, 0.6 * s2, 0.4, 0.6 * s1);
    }
    // the way a body that is about to balance on its feet keeps tipping
    const vx = r.v[PT.WA * 3];
    const vz = r.v[PT.WA * 3 + 2];
    const vl = Math.hypot(vx, vz);
    if (vl > 0.2 && !slot.laidDown) { r.pushX = vx / vl; r.pushZ = vz / vl; }
    const dm = slot.dismemberMask;
    r.gone = ((dm & 1) ? 1 << PT.HD : 0)
      | ((dm & 2) ? (1 << PT.EL) | (1 << PT.PL) : 0) | ((dm & 4) ? (1 << PT.ER) | (1 << PT.PR) : 0)
      | ((dm & 8) ? (1 << PT.KL) | (1 << PT.AL) | (1 << PT.TL) : 0) | ((dm & 16) ? (1 << PT.KR) | (1 << PT.AR) | (1 << PT.TR) : 0);
  }

  // Bones `first` to `last` of one limb, drawn at zero size where the limb began.
  function lose(bones, first, last) {
    for (let b = first; b <= last; b++) {
      bones[b].position.copy(bones[first].position);
      bones[b].scale.setScalar(0);
    }
  }
  // Limbs a grenade tore off are drawn at zero size, with a wet cap on the stump.
  function showStumps(slot) {
    const bones = slot.bones;
    const caps = slot.stumpCaps;
    const dm = slot.dismemberMask;
    for (let b = 0; b < N_BONES; b++) bones[b].scale.setScalar(1);
    for (let ci = 0; ci < 5; ci++) caps[ci].visible = false;
    if (!dm) return;
    const showCaps = (dm & 32) === 0;
    if (dm & 1) {
      lose(bones, B_HEAD, B_HEAD);
      if (showCaps) { caps[0].position.set(0.006, NECK_Y + 0.025, 0); caps[0].visible = true; }
    }
    const role = slot.info.role | 0;
    const stumpZ = 0.205 * (role === 0 ? 1.09 : role === 2 ? 0.94 : 1.0);
    if (dm & 2) {
      lose(bones, B_UARM_L, B_FARM_L);
      if (showCaps) { caps[1].position.set(0, SHOULDER_Y - 0.015, -stumpZ); caps[1].visible = true; }
    }
    if (dm & 4) {
      lose(bones, B_UARM_R, B_FARM_R);
      if (showCaps) { caps[2].position.set(0, SHOULDER_Y - 0.015, stumpZ); caps[2].visible = true; }
    }
    if (dm & 8) {
      lose(bones, B_THIGH_L, B_FOOT_L);
      if (showCaps) { caps[3].position.set(0, -0.070, -HIP_W); caps[3].visible = true; }
    }
    if (dm & 16) {
      lose(bones, B_THIGH_R, B_FOOT_R);
      if (showCaps) { caps[4].position.set(0, -0.070, HIP_W); caps[4].visible = true; }
    }
  }

  const SEEP_WAIT = 0.12; // seconds between the body landing and blood showing beside it
  const SEEP_TIME = 60.0;
  const DRY_TIME = 18.0; // seconds after SEEP_TIME for edges to oxidize/dry
  const UNSEEN_BLOOD_AGE = 15.0; // assumed age (s) when a corpse is first seen already dead
  function syncBloodAge(slot, tick) {
    slot.bloodTick = tick;
    slot.bloodSub = 0;
    slot.bloodBase = Math.max(slot.bloodKnown ? 0 : UNSEEN_BLOOD_AGE, (tick - slot.deathTick) / 20);
    slot.bloodAge = slot.bloodBase;
    slot.bloodSynced = true;
    slot.bloodDirty = true;
  }
  function evalBloodCurve(since) {
    if (since <= 0) return 0;
    return clamp(0.25 * (1 - Math.exp(-since / 0.8)) + 0.75 * (1 - Math.exp(-since / 18.0)), 0, 1);
  }
  // Moves the fall on to the age of the corpse and draws it. Blood age is decoupled from the fall so rewinds keep exact uA/uDry.
  function poseCorpse(slot, tickOpt) {
    applyCorpseWounds(slot, tickOpt);
    slot.bloodDirty = false;
    const r = slot.rag;
    // Once posed at rest with locked pool and resting wall clip, only uA/uDry still change for 78 s.
    if (
      slot.poseSettled && r.atRest && !slot.pendingDir && slot.lookReady
      && slot.wallSet && slot.wallAtRest && slot.wallLocked && slot.poolLocked
      && (!slot.animate || slot.simAge >= r.t)
      && slot.group.position.x === slot.settledGX && slot.group.position.z === slot.settledGZ
      && slot.drawnVariant === slot.variant && slot.drawnDismember === slot.dismemberMask
      && slot.drawnLaidDown === slot.laidDown && slot.drawnRole === (slot.info.role | 0)
    ) {
      const since = r.landed < 0 ? 0 : slot.bloodAge - r.landed - SEEP_WAIT;
      const uA = evalBloodCurve(since);
      const uDry = since <= SEEP_TIME ? 0 : clamp((since - SEEP_TIME) / DRY_TIME, 0, 1);
      slot.stainU.uA.value = uA;
      slot.stainU.uDry.value = uDry;
      syncWoundAge(slot, uDry);
      const showStain = uA > 0;
      if (slot.stain.visible !== showStain) slot.stain.visible = showStain;
      if (slot.stainMul.visible !== showStain) slot.stainMul.visible = showStain;
      slot.done = since > SEEP_TIME + DRY_TIME;
      return;
    }
    slot.poseSettled = false;
    advance(r, slot.animate ? slot.simAge : Infinity, isSolidTile);
    poseBones(r, slot.bones);
    showStumps(slot);
    slot.skin.visible = (slot.dismemberMask & 32) === 0;
    // the pool grows from under the wound once the body lies there
    const x = r.x;
    const cx = (x[PT.WA * 3] * 2 + x[PT.SL * 3] + x[PT.SR * 3]) / 4;
    const cz = (x[PT.WA * 3 + 2] * 2 + x[PT.SL * 3 + 2] + x[PT.SR * 3 + 2]) / 4;
    slot.stain.position.set(cx, 0.048, cz);
    slot.stainMul.position.set(cx, 0.048, cz);
    const wx = slot.group.position.x + cx;
    const wz = slot.group.position.z + cz;
    const dx = cx - (x[PT.HL * 3] + x[PT.HR * 3]) / 2;
    const dz = cz - (x[PT.HL * 3 + 2] + x[PT.HR * 3 + 2]) / 2;
    const dl = Math.hypot(dx, dz);
    const dirX = dl > 0.05 ? dx / dl : 1;
    const dirZ = dl > 0.05 ? dz / dl : 0;
    slot.stainU.uDir.value.set(dirX, dirZ);
    slot.stainU.uStyle.value = slot.variant;
    slot.stainU.uTrail.value = slot.laidDown ? 0.0 : 0.35;
    const since = r.landed < 0 ? 0 : slot.bloodAge - r.landed - SEEP_WAIT;
    // Two-phase arterial collapse (0.8 s) + passive venous drain (18 s), purely from corpse bloodAge.
    const uA = evalBloodCurve(since);
    const uDry = since <= SEEP_TIME ? 0 : clamp((since - SEEP_TIME) / DRY_TIME, 0, 1);
    slot.stainU.uA.value = uA;
    slot.stainU.uDry.value = uDry;
    syncWoundAge(slot, uDry);
    const showStain = uA > 0;
    if (!slot.poolLocked && !slot.pendingDir) {
      if (slot.animate) {
        if (!slot.lookInit) {
          copyRagdoll(r, slot.lookRag);
          slot.lookInit = true;
          slot.lookReady = slot.lookRag.atRest;
        }
        if (!slot.lookReady) {
          if (r.atRest) {
            copyRagdoll(r, slot.lookRag);
            slot.lookReady = true;
          } else if (showStain) {
            // Forward jump, scrub, or very short prone fall before blood: finish synchronously.
            if (r.t > slot.lookRag.t) copyRagdoll(r, slot.lookRag);
            advance(slot.lookRag, Infinity, isSolidTile);
            slot.lookReady = true;
          } else if (slot.simAge > 0) {
            advance(slot.lookRag, slot.lookRag.t + (LOOK_STEPS - 0.5) * STEP, isSolidTile);
            if (slot.lookRag.atRest) slot.lookReady = true;
          }
        }
        if (showStain) lockPoolPlacement(slot, slot.lookRag);
      } else {
        slot.lookReady = true;
        lockPoolPlacement(slot, r);
      }
    }
    const clipX = slot.poolLocked ? slot.poolWX : wx;
    const clipZ = slot.poolLocked ? slot.poolWZ : wz;
    if (
      !slot.wallSet
      || (r.atRest && !slot.wallAtRest)
      || (slot.poolLocked && !slot.wallLocked)
      || Math.hypot(clipX - slot.wallX, clipZ - slot.wallZ) > 0.05
    ) {
      updateWallClip(slot, clipX, clipZ, r.atRest, slot.poolLocked);
    }
    if (slot.poolLocked) {
      slot.stainU.uPoolOff.value.set(slot.poolWX - wx, slot.poolWZ - wz);
    } else {
      slot.stainU.uPoolOff.value.set(0, 0);
    }
    slot.stain.visible = showStain;
    slot.stainMul.visible = showStain;
    if (r.atRest && since > SEEP_TIME + DRY_TIME) {
      slot.done = true;
    } else {
      slot.done = false;
      if (
        r.atRest && !slot.pendingDir && slot.lookReady
        && slot.wallSet && slot.wallAtRest && slot.wallLocked && slot.poolLocked
        && (!slot.animate || slot.simAge >= r.t)
      ) {
        slot.poseSettled = true;
        slot.settledGX = slot.group.position.x;
        slot.settledGZ = slot.group.position.z;
        slot.drawnVariant = slot.variant;
        slot.drawnDismember = slot.dismemberMask;
        slot.drawnLaidDown = slot.laidDown;
        slot.drawnRole = slot.info.role | 0;
      }
    }
  }

  function findCorpse(agentId) {
    for (let i = 0; i < MAX_DOWNED; i++) {
      if (corpses[i].active && corpses[i].agentId === agentId) return corpses[i];
    }
    return null;
  }

  function getCorpseInfo(agentId) {
    const slot = findCorpse(agentId);
    return slot ? slot.info : null;
  }

  function recordDowned(agentId, x, y, aim, team, animateOpt, frame, deathTickKnownOpt, curTickOpt) {
    if (agentId === undefined || agentId === null) return;
    if (findCorpse(agentId)) return;
    let slot = null;
    for (let i = 0; i < MAX_DOWNED; i++) {
      if (!corpses[i].active) { slot = corpses[i]; break; }
    }
    if (!slot) slot = corpses[0];
    const m = motion[agentId & 31];
    const animate = animateOpt !== undefined ? animateOpt : (clock.lastCont && m.alivePrev);
    const curTick = Number.isFinite(curTickOpt) ? curTickOpt : (frame && Number.isFinite(frame.tick) ? frame.tick : (clock.lastTick >= 0 ? clock.lastTick : 0));
    setupCorpse(slot, agentId, x, y, aim, team, animate, deathTickKnownOpt, curTick);
    if (frame) {
      resolveFallDir(slot, frame, x, y, curTick);
    } else {
      slot.pendingDir = true;
    }
  }

  // Hit direction: prefer lethal flesh/head/melee tracers closest to (x, y). Populates `_hit` and returns angle or NaN.
  function hitDirAt(frame, x, y) {
    _hit.ang = NaN;
    _hit.kind = 0;
    _hit.weapon = -1;
    _hit.dist = 6.0;
    const trs = frame && frame.tracers;
    if (!trs || !trs.length) return NaN;
    const maxD2 = 1.6 * 1.6;
    let bestScore = maxD2;
    for (let i = 0; i < trs.length; i++) {
      const tr = trs[i];
      if (!tr) continue;
      const dx = tr.x1 - x;
      const dy = tr.y1 - y;
      const d2 = dx * dx + dy * dy;
      if (d2 >= maxD2) continue;
      const hk = tr.hit_kind | 0;
      const isLethal = hk === 3 || hk === 4 || hk === 6 || hk === 9 || hk === 10;
      const score = d2 * (isLethal ? 0.25 : 1.0);
      if (score < bestScore) {
        bestScore = score;
        _hit.ang = Math.atan2(tr.y1 - tr.y0, tr.x1 - tr.x0);
        _hit.kind = hk;
        const tw = tr.weapon;
        _hit.weapon = (tw === 0 || tw === 1 || tw === 2 || tw === 3 || tw === 4) ? tw : -1;
        const d = Math.hypot(tr.x1 - tr.x0, tr.y1 - tr.y0);
        _hit.dist = Number.isFinite(d) && d > 1e-3 ? d : 6.0;
      }
    }
    return _hit.ang;
  }

  function findKillEvent(frame, agentId) {
    _killEv.found = false;
    _killEv.weapon = -1;
    _killEv.isHe = false;
    _killEv.isHeadshot = false;
    _killEv.isFlank = false;
    _killEv.isMelee = false;
    _killEv.isBackstab = false;
    _killEv.helmetBreak = false;
    _killEv.killerId = -1;
    const evs = frame && frame.events;
    if (Array.isArray(evs)) {
      for (let i = 0; i < evs.length; i++) {
        const e = evs[i];
        if (!e) continue;
        if (e.kind === 'helmet_break' && (e.victim === agentId || e.id === agentId)) {
          _killEv.helmetBreak = true;
          continue;
        }
        if ((e.kind === 'kill' || e.kind === 'team_kill') && (e.victim === agentId || e.id === agentId)) {
          _killEv.found = true;
          applyKillEventFields(_killEv, e);
        }
      }
    }
    if (!_killEv.found) {
      for (let i = 0; i < MAX_KILL_HINTS; i++) {
        const h = killHints[i];
        if (!h.used || h.victim !== agentId) continue;
        h.used = false;
        const dtHint = clock.sec - h.time;
        if (dtHint < 0 || dtHint > 0.25) continue;
        if (h.hasKill) {
          _killEv.found = true;
          _killEv.weapon = h.weapon;
          _killEv.isHe = h.isHe;
          _killEv.isHeadshot = h.isHeadshot;
          _killEv.isFlank = h.isFlank;
          _killEv.isMelee = h.isMelee;
          _killEv.isBackstab = h.isBackstab;
          if (h.helmetBreak) _killEv.helmetBreak = true;
          _killEv.killerId = h.killerId;
          break;
        } else if (h.helmetBreak && dtHint <= 0.12) {
          _killEv.helmetBreak = true;
        }
      }
    } else {
      for (let i = 0; i < MAX_KILL_HINTS; i++) {
        if (killHints[i].used && killHints[i].victim === agentId) killHints[i].used = false;
      }
    }
    return _killEv;
  }

  function resolveFallDir(slot, frame, x, y, tickOpt) {
    slot.pendingDir = false;
    const m = motion[slot.agentId & 31];
    const t = slot.info.team === 1 ? 1 : 0;
    const role = clamp(slot.info.role | 0, 0, 2);
    // Only a death seen live (alive on the previous tick) can be a blast kill: a corpse re-recorded
    // after a replay scrub or rewind must not be torn apart by a grenade in the frame it lands on.
    const blast = slot.animate ? detectExplosionKill(frame, slot.agentId, x, y) : null;
    if (blast && blast.found) {
      for (let i = 0; i < MAX_KILL_HINTS; i++) {
        if (killHints[i].used && killHints[i].victim === slot.agentId) killHints[i].used = false;
      }
      const dx = x - blast.bx;
      const dz = y - blast.bz;
      const blastAng = Math.hypot(dx, dz) > 0.08
        ? Math.atan2(dz, dx)
        : (slot.aim + Math.PI + (((slot.seed & 0xff) / 255) - 0.5) * 0.9);
      slot.laidDown = false;
      slot.fallAng = blastAng;
      slot.dc = DC_HE;
      slot.variant = 3;
      slot.killWeapon = 5;
      slot.hitDist = blast.dist;
      slot.isHeadshot = false;
      slot.isBackstab = false;
      slot.blastX = blast.bx;
      slot.blastZ = blast.bz;
      slot.blastDist = blast.dist;
      slot.isBomb = blast.isBomb;
      slot.dismemberMask = computeDismemberMask(slot.seed, blast.dist, blast.isBomb);
      const power = blast.isBomb
        ? clamp(1.35 - blast.dist / 16.0, 0.5, 1.35)
        : clamp(1.3 - blast.dist / 6.5, 0.4, 1.25);
      slot.helmetPop = Boolean(slot.animate && m.helmet && (slot.dismemberMask & 1) === 0);
      if (slot.helmetPop) {
        slot.skin.geometry = bodyGeom(t, role, false, slot.backShield);
        if (slot.skinGlass) {
          const vg = visorGeom(t, role, false);
          if (vg) { slot.skinGlass.geometry = vg; slot.skinGlass.visible = true; } else { slot.skinGlass.visible = false; }
        }
      }
      computeCorpseVel(slot, m);
      syncCorpseInfo(slot, t, role, slot.helmetPop ? false : slot.info.helmet);
      configureCorpseWound(slot);
      hitBody(slot, power);
      resetLookAhead(slot);
      poseCorpse(slot, tickOpt);
      return;
    }

    findKillEvent(frame, slot.agentId);
    let a = hitDirAt(frame, x, y);
    let hitDist = _hit.dist;
    let agVictim = null;
    if (frame && Array.isArray(frame.agents)) {
      const ags = frame.agents;
      for (let i = 0; i < ags.length; i++) {
        const ag = ags[i];
        if (!ag) continue;
        const id = ag.id ?? i;
        if (id === slot.agentId) agVictim = ag;
        if (Number.isNaN(a) && _killEv.killerId >= 0 && id === _killEv.killerId) {
          const kdx = x - ag.x;
          const kdz = y - ag.y;
          const kd = Math.hypot(kdx, kdz);
          if (kd > 1e-3) {
            a = Math.atan2(kdz, kdx);
            hitDist = kd;
          }
        }
      }
    }
    if (!Number.isNaN(a) && !slot.laidDown) slot.fallAng = a;
    slot.hitDist = Number.isFinite(hitDist) ? hitDist : 6.0;

    const lostHelmetOnKill = Boolean(
      slot.animate && m.helmet && ((agVictim && !agVictim.has_helmet) || _killEv.helmetBreak),
    );
    const resolvedWeapon = _killEv.weapon >= 0 ? _killEv.weapon : _hit.weapon;
    const isHeadshot = Boolean(_hit.kind === 6 || _killEv.isHeadshot || lostHelmetOnKill);
    const isMelee = Boolean(
      _killEv.isMelee || resolvedWeapon === 4 || (!_killEv.found && (_hit.kind === 9 || _hit.kind === 10)),
    );
    const isBackstab = Boolean(_killEv.isBackstab || (!_killEv.found && _hit.kind === 10) || (isMelee && _hit.kind === 10));
    const rel = wrapPi(slot.fallAng - slot.aim);
    const absRel = Math.abs(rel);
    if (absRel > 0.1) slot.spinSign = rel >= 0 ? 1 : -1;
    slot.isHeadshot = isHeadshot;
    slot.isBackstab = isBackstab;
    slot.killWeapon = _killEv.isHe
      ? 5
      : (resolvedWeapon >= 0 ? resolvedWeapon : (isMelee ? 4 : -1));
    if (slot.laidDown) {
      slot.dc = DC_PRONE;
      slot.variant = isHeadshot ? 1 : (resolvedWeapon === 0 ? 5 : (resolvedWeapon === 3 ? 4 : 0));
    } else if (isMelee) {
      slot.dc = DC_MELEE;
      slot.variant = 2;
    } else if (resolvedWeapon === 0) {
      slot.dc = DC_SG;
      slot.variant = 5;
    } else if (resolvedWeapon === 2) {
      slot.dc = DC_DMR;
      slot.variant = 1;
    } else if (isHeadshot) {
      slot.dc = DC_HEADSHOT;
      slot.variant = 1;
    } else if (resolvedWeapon === 3) {
      slot.dc = DC_STD;
      slot.variant = 4;
    } else if (_hit.kind === 4 || _killEv.isFlank || (absRel > 0.85 && absRel < 2.3)) {
      slot.dc = DC_FLANK;
      slot.variant = 2;
    } else {
      slot.dc = DC_STD;
      slot.variant = 0;
    }

    slot.helmetPop = Boolean(
      slot.animate && m.helmet && (slot.dismemberMask & 1) === 0 && (
        slot.dc === DC_HEADSHOT || isHeadshot
        || (slot.dc === DC_DMR && (isHeadshot || (slot.seed & 1) === 0))
        || (slot.dc === DC_SG && slot.hitDist < 4.5 && (slot.seed & 3) !== 0)
        || slot.dc === DC_HE
      ),
    );
    if (slot.helmetPop) {
      slot.skin.geometry = bodyGeom(t, role, false, slot.backShield);
      if (slot.skinGlass) {
        const vg = visorGeom(t, role, false);
        if (vg) { slot.skinGlass.geometry = vg; slot.skinGlass.visible = true; } else { slot.skinGlass.visible = false; }
      }
    }
    computeCorpseVel(slot, m);
    syncCorpseInfo(slot, t, role, slot.helmetPop ? false : slot.info.helmet);
    configureCorpseWound(slot);
    hitBody(slot, clamp(1.35 - slot.hitDist / 10, 0.48, 1.25));
    slot.wallSet = false;
    resetLookAhead(slot);
    poseCorpse(slot, tickOpt);
  }

  function clearDowned() {
    for (let i = 0; i < MAX_DOWNED; i++) {
      const slot = corpses[i];
      slot.active = false;
      slot.agentId = -1;
      slot.group.visible = false;
      slot.dismemberMask = 0;
      slot.dc = DC_STD;
      slot.variant = 0;
      slot.simAge = 0;
      slot.helmetPop = false;
      slot.backShield = false;
      slot.laidDown = false;
      slot.pendingDir = false;
      slot.isBackstab = false;
      slot.isHeadshot = false;
      slot.killWeapon = -1;
      slot.skin.visible = true;
      slot.info.active = false;
      slot.info.helmetPop = false;
      slot.info.dismemberMask = 0;
      slot.info.deathClass = 'std';
      resetStainUniforms(slot);
    }
    clearEventHints();
    clock.corpseBudget = 0;
    clock.corpseRate = 1;
    clock.corpseTickWall = -1;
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
        slot.dismemberMask = 0;
        slot.dc = DC_STD;
        slot.variant = 0;
        slot.simAge = 0;
        slot.helmetPop = false;
        slot.laidDown = false;
        slot.pendingDir = false;
        slot.isBackstab = false;
        slot.isHeadshot = false;
        slot.killWeapon = -1;
        slot.skin.visible = true;
        slot.info.active = false;
        slot.info.helmetPop = false;
        slot.info.dismemberMask = 0;
        slot.info.deathClass = 'std';
        resetStainUniforms(slot);
      }
    }
  }

  return {
    corpses, clearEventHints, bufferKillEvent, findCorpse, getCorpseInfo, syncBloodAge, applyCorpseWounds,
    recordDowned, hitDirAt, resolveFallDir, poseCorpse, clearDowned, reconcileDowned,
  };
}
