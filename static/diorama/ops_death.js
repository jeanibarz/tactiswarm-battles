/**
 * Round-persistent pool of killed soldiers: who died how (kill and grenade hints), the push the hit gives, the blood
 * under the body and torn-off limbs. The fall itself is physics: see ops_ragdoll.js. DOM-free, used by createOperators.
 */
import * as THREE from '../vendor/three.module.min.js';
import {
  BODY_SCALE, SPINE, SHOULDER_Y, NECK_Y, ANKLE_H, HIP_W, H_STAND, H_KNEEL, B_PELVIS, B_CHEST, B_HEAD, B_THIGH_L, B_SHIN_L, B_FOOT_L, B_THIGH_R, B_SHIN_R, B_FOOT_R, B_UARM_L, B_FARM_L, B_UARM_R, B_FARM_R, DC_STD, DC_SG, DC_DMR, DC_MELEE, DC_HEADSHOT, DC_HE, DC_PRONE, DC_FLANK, DC_NAMES, corpseSeed, clamp, lerp, wrapPi, N_BONES,
} from './ops_constants.js?v=4';
import { DECAL_VS, STAIN_FS } from './ops_materials.js?v=6';
import { _hit, _killEv, solveTorso, applyPose } from './ops_pose_ik.js?v=8';
import { makeRagdoll, startFrom, keepRoll, push, advance, poseBones, PT } from './ops_ragdoll.js?v=2';

export function createCorpseSystem(ctx) {
  const {
    scene, trackGeom, trackMat, MAX_DOWNED, ORDER_BODY, castShadows, isSolidTile,
    teamCol, bodyGeom, visorGeom, matDead, matVisor, stainGeom,
    makeSkeleton, makeSkinned, motion, resetAllMotion, clock, pose, liveBones,
  } = ctx;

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
      uTeam: { value: new THREE.Color() },
      uDashed: { value: 0 },
      uDir: { value: new THREE.Vector2(1, 0) },
      uSeed: { value: 0 },
      uStyle: { value: 0 },
      uTrail: { value: 0.9 },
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
    stain.position.y = 0.048;
    stain.renderOrder = 2;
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
    const skin = makeSkinned(bodyGeom(0, 1, true, false), matDead[0], skeleton);
    skin.renderOrder = ORDER_BODY;
    group.add(skin);
    const skinGlass = makeSkinned(visorGeom(1, 0, true), matVisor, skeleton);
    skinGlass.renderOrder = ORDER_BODY + 2;
    skinGlass.visible = false;
    skin.add(skinGlass);
    if (castShadows) skin.castShadow = true;
    scene.add(group);
    corpses.push({
      active: false, agentId: -1, group, body, bones, skin, skinGlass, stumpCaps,
      stain, stainU, rag: makeRagdoll(), born: 0, simAge: 0, animate: false, laidDown: false, pendingDir: false,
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

  function setupCorpse(slot, agentId, x, y, aim, team, animate) {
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
    slot.done = !animate;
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
    slot.skin.material = matDead[t];
    slot.stainU.uTeam.value.copy(teamCol[t]);
    slot.stainU.uDashed.value = 1 - t;
    slot.stainU.uSeed.value = (slot.seed & 0xffff) / 65536;
    slot.stainU.uStyle.value = 0;
    slot.stainU.uTrail.value = 0.92;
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
  }

  // What the hit does: how hard and where it pushes, and how fast the legs give way.
  function hitBody(slot, power = 1) {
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
  const SEEP_TIME = 5.0;
  // Moves the fall on to the age of the corpse and draws it. A body nobody saw fall is shown at rest.
  function poseCorpse(slot) {
    const r = slot.rag;
    advance(r, slot.animate ? slot.simAge : Infinity, isSolidTile);
    poseBones(r, slot.bones);
    showStumps(slot);
    slot.skin.visible = (slot.dismemberMask & 32) === 0;
    // the pool grows from under the wound once the body lies there
    const x = r.x;
    const cx = (x[PT.WA * 3] * 2 + x[PT.SL * 3] + x[PT.SR * 3]) / 4;
    const cz = (x[PT.WA * 3 + 2] * 2 + x[PT.SL * 3 + 2] + x[PT.SR * 3 + 2]) / 4;
    slot.stain.position.set(cx, 0.048, cz);
    const dx = cx - (x[PT.HL * 3] + x[PT.HR * 3]) / 2;
    const dz = cz - (x[PT.HL * 3 + 2] + x[PT.HR * 3 + 2]) / 2;
    const dl = Math.hypot(dx, dz);
    slot.stainU.uDir.value.set(dl > 0.05 ? dx / dl : 1, dl > 0.05 ? dz / dl : 0);
    slot.stainU.uStyle.value = slot.variant;
    slot.stainU.uTrail.value = 0.55;
    const since = r.landed < 0 ? 0 : slot.simAge - r.landed - SEEP_WAIT;
    const dry = 1 - clamp(since / SEEP_TIME, 0, 1); // fast at first, then slower and slower
    slot.stainU.uA.value = slot.animate ? 1 - dry * dry : 1;
    slot.stain.visible = slot.stainU.uA.value > 0;
    if (!slot.animate || (r.atRest && since > SEEP_TIME)) slot.done = true;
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

  function recordDowned(agentId, x, y, aim, team, animateOpt, frame) {
    if (agentId === undefined || agentId === null) return;
    if (findCorpse(agentId)) return;
    let slot = null;
    for (let i = 0; i < MAX_DOWNED; i++) {
      if (!corpses[i].active) { slot = corpses[i]; break; }
    }
    if (!slot) slot = corpses[0];
    const m = motion[agentId & 31];
    const animate = animateOpt !== undefined ? animateOpt : (clock.lastCont && m.alivePrev);
    setupCorpse(slot, agentId, x, y, aim, team, animate);
    if (frame) {
      resolveFallDir(slot, frame, x, y);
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

  function resolveFallDir(slot, frame, x, y) {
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
      hitBody(slot, power);
      poseCorpse(slot);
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
      slot.variant = isHeadshot ? 1 : 0;
    } else if (isMelee) {
      slot.dc = DC_MELEE;
      slot.variant = 2;
    } else if (resolvedWeapon === 0) {
      slot.dc = DC_SG;
      slot.variant = 0;
    } else if (resolvedWeapon === 2) {
      slot.dc = DC_DMR;
      slot.variant = 1;
    } else if (isHeadshot) {
      slot.dc = DC_HEADSHOT;
      slot.variant = 1;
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
    hitBody(slot, clamp(1.35 - slot.hitDist / 10, 0.48, 1.25));
    poseCorpse(slot);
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
      }
    }
  }

  return {
    corpses, clearEventHints, bufferKillEvent, findCorpse, getCorpseInfo,
    recordDowned, hitDirAt, resolveFallDir, poseCorpse, clearDowned, reconcileDowned,
  };
}
