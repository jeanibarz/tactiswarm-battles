/**
 * Round-persistent corpse/downed pool, kill/HE hint buffering, death-class
 * choreography, wall-clearance fall direction solver and floor-contact clamping
 * (DOM-free, instantiated by createOperators).
 */
import * as THREE from '../vendor/three.module.min.js';
import {
  BODY_SCALE, TAU, THIGH, SHIN, ANKLE_H, HIP_W, SPINE, SHOULDER_Y, SHOULDER_W, NECK_Y, HEAD_C, UARM, FARM, H_STAND, H_KNEEL, H_PRONE, B_PELVIS, B_CHEST, B_HEAD, B_THIGH_L, B_SHIN_L, B_FOOT_L, B_THIGH_R, B_SHIN_R, B_FOOT_R, B_UARM_L, B_FARM_L, B_UARM_R, B_FARM_R, FALL_WALL_OFFSETS, DC_STD, DC_SG, DC_DMR, DC_MELEE, DC_HEADSHOT, DC_HE, DC_PRONE, DC_FLANK, DC_NAMES, EV_PRONE_ROLL, EV_SLIDE, EV_DIVE, corpseSeed, clamp, lerp, smooth01, wrapPi, HEAD_TOP, N_BONES, PRONE_X,
} from './ops_constants.js?v=4';
import { _yAxis } from './ops_gear.js?v=8';
import { DECAL_VS, STAIN_FS } from './ops_materials.js?v=5';
import {
  _vx, _vy, _vz, _hit, _killEv, _corpsePalms, _corpseToes,
  _cLowX, _cLowG, _cUpX, _cUpG, pushContactPoint,
  frame, ik2, makePose, solveTorso, applyPose, _frPelvis, _frChest, _frHead,
} from './ops_pose_ik.js?v=7';

export function createCorpseSystem(ctx) {
  const {
    scene, trackGeom, trackMat, MAX_DOWNED, ORDER_BODY, castShadows, isSolidTile,
    teamCol, bodyGeom, visorGeom, matDead, matVisor, stainGeom,
    makeSkeleton, makeSkinned, motion, resetAllMotion, clock, pose,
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
    const yawGroup = new THREE.Group();
    group.add(yawGroup);
    const pivot = new THREE.Group();
    yawGroup.add(pivot);
    const body = new THREE.Group();
    body.rotation.order = 'ZYX';
    body.scale.setScalar(BODY_SCALE);
    pivot.add(body);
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
      active: false, agentId: -1, group, yawGroup, pivot, body, bones, skin, skinGlass, stumpCaps,
      stain, stainU, born: 0, simAge: 0, animate: false, laidDown: false, startCrouch: 0, pendingDir: false,
      fallAng: 0, startFallAng: 0, aim: 0, done: false, variant: 0, dc: DC_STD, seed: 0, spinSign: 1, startTh: 0,
      startLiftY: 0, startPivRx: 0, startTiltOff: 0,
      dismemberMask: 0, launchDist: 0.12, launchH: 0, backOff: 0,
      blastX: 0, blastZ: 0, blastDist: 99, isBomb: false,
      killWeapon: -1, victimWeapon: 1, hitDist: 6.0, isBackstab: false, isHeadshot: false,
      helmetPop: false,
      handX: 0, handY: 1.05, handZ: 0,
      headX: 0, headY: 1.56, headZ: 0,
      velX: 0, velY: 0.85, velZ: 0,
      info: {
        active: false, agentId: -1, x: 0, y: 0, aim: 0, fallAng: 0,
        team: 0, role: 1, helmet: false, variant: 0, dismemberMask: 0,
        blastX: 0, blastZ: 0, blastDist: 99, isBomb: false, seed: 0, launchDist: 0.12,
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

  function safeSlideDist(ox, oz, ang, targetDist, reach = 0.45) {
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    const step = 0.22;
    let safe = 0;
    for (let d = step; d <= targetDist + 1e-4; d += step) {
      const dd = Math.min(d, targetDist);
      // Probe past the feet (and along the full fallen torso/head reach for non-HE corpses)
      if (isSolidTile(ox + ca * (dd + 0.45), oz + sa * (dd + 0.45))) break;
      if (reach > 0.45) {
        if (isSolidTile(ox + ca * (dd + 1.15), oz + sa * (dd + 1.15))) break;
        if (isSolidTile(ox + ca * (dd + reach), oz + sa * (dd + reach))) break;
      }
      safe = dd;
    }
    return safe;
  }

  function bodyFallClearance(ox, oz, ang) {
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    if (isSolidTile(ox + ca * 0.45, oz + sa * 0.45)) return 0.45;
    if (isSolidTile(ox + ca * 0.90, oz + sa * 0.90)) return 0.90;
    if (isSolidTile(ox + ca * 1.35, oz + sa * 1.35)) return 1.35;
    if (isSolidTile(ox + ca * 1.70, oz + sa * 1.70)) return 1.70;
    return 1.80;
  }

  function findClearFallAng(ox, oz, baseAng, spinSign) {
    let bestClear = bodyFallClearance(ox, oz, baseAng);
    if (bestClear >= 1.75) return baseAng;
    let bestAng = baseAng;
    const sgn = spinSign >= 0 ? 1 : -1;
    for (let i = 0; i < FALL_WALL_OFFSETS.length; i++) {
      const cand = baseAng + FALL_WALL_OFFSETS[i] * sgn;
      const cl = bodyFallClearance(ox, oz, cand);
      if (cl >= 1.75) return cand;
      if (cl > bestClear) {
        bestClear = cl;
        bestAng = cand;
      }
    }
    return bestAng;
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
    inf.launchDist = slot.launchDist;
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
    slot.launchDist = 0.18;
    slot.launchH = 0;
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
    slot.pendingDir = false;
    slot.skin.visible = true;
    // Killed while lying prone (and on screen): no fall. The body stays where it lay, face
    // down along its aim, and slumps smoothly. The corpse pivots at its feet, so those go to
    // where the prone body's feet were.
    slot.laidDown = Boolean(animate && m.init && m.proneK > 0.88);
    // Mid-dive / mid-pushup death continuity: continuous piecewise tilt and backOff ramp across proneK in (0.15, 0.88]
    const proneRamp = (!slot.laidDown && animate && m.init && m.proneK > 0.15)
      ? clamp((m.proneK - 0.15) / 0.73, 0, 1)
      : 0;
    slot.startTh = proneRamp > 0
      ? (m.proneK <= 0.5
        ? lerp(0.18, Math.PI * 0.40, (m.proneK - 0.15) / 0.35)
        : lerp(Math.PI * 0.40, Math.PI / 2, (m.proneK - 0.5) / 0.38))
      : 0;
    // Capture mid-vault / mid-dive height, slide backward lean, and prone-roll twist for frame-0 continuity
    const vaultLift = (animate && m.init) ? Math.sin(clamp(m.vaultP, 0, 1) * Math.PI) * 1.0 : 0;
    const evBell = (animate && m.init && m.evKind > 0) ? Math.sin(Math.PI * clamp(m.evU, 0, 1)) : 0;
    const evBell2 = evBell * evBell;
    const diveLift = (m.evKind === EV_DIVE) ? 0.3 * evBell2 : 0;
    slot.startLiftY = vaultLift + diveLift;
    slot.startPivRx = 0;
    slot.startTiltOff = 0;
    if (animate && m.init && m.evKind === EV_DIVE && !slot.laidDown) {
      slot.startTh = Math.max(slot.startTh, 0.35 * evBell2);
    } else if (animate && m.init && m.evKind === EV_SLIDE && !slot.laidDown) {
      slot.startTiltOff = -0.38 * evBell2;
    } else if (animate && m.init && m.evKind === EV_PRONE_ROLL) {
      const side = Math.sin(wrapPi(m.evDir - m.torsoYaw)) >= 0 ? 1 : -1;
      slot.startPivRx = wrapPi(side * TAU * smooth01(m.evU));
    }
    slot.startFallAng = slot.aim;
    if (slot.startTh > 0) slot.fallAng = slot.aim;
    slot.startCrouch = (animate && m.init && !slot.laidDown && slot.startTh <= 0) ? clamp(m.crouchK, 0, 1) : 0;
    const fullBack = (0.8 - PRONE_X) * BODY_SCALE;
    let back = 0;
    if (slot.laidDown) {
      back = fullBack;
      slot.fallAng = slot.aim;
      slot.dc = DC_PRONE;
      slot.launchDist = 0;
    } else if (proneRamp > 0) {
      back = fullBack * proneRamp;
    }
    if (back > 0) {
      slot.group.position.set(x - Math.cos(slot.aim) * back, 0, y - Math.sin(slot.aim) * back);
    }
    slot.backOff = back;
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
    slot.skin.geometry = bodyGeom(t, role, m.helmet, Boolean(m.backShield));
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
    poseCorpse(slot);
  }

  // Zero-alloc helper for C-infinity floor clearance deficit evaluation
  function floorDeficit(curMax, minY, basePivY, uBx, uBy, uBz, bx, by, bz) {
    const d = minY - (basePivY + uBx * bx + uBy * by + uBz * bz);
    return d > curMax ? d : curMax;
  }

  // Expressive death choreography bone solver in body local space (zero allocations).
  // `k` is primary fall progress 0..1; `settleK` is post-impact secondary settle 0..1;
  // `faceUp` tells whether the body settles supine (+X up) or prone (-X up).
  function poseCorpseBones(slot, k, buckle = 0, whip = 0, flail = 0, clutch = 0, faceUp = true, settleK = 1) {
    const P = pose;
    const dc = slot.dc;
    const seed = slot.seed >>> 0;
    const s0 = ((seed & 0xff) / 127.5) - 1;
    const s1 = (((seed >>> 8) & 0xff) / 127.5) - 1;
    const s2 = (((seed >>> 16) & 0xff) / 127.5) - 1;
    const flip = (seed & 0x1000000) ? -1 : 1;
    const upX = faceUp ? 1 : -1;
    const sk = settleK;
    // Smooth continuity from crouched/kneeling posture (no vertical pop to H_STAND on death frame)
    const crouchW = (dc === DC_PRONE || dc === DC_HE) ? 0 : slot.startCrouch * (1 - smooth01(k * 1.45));
    const startH = lerp(H_STAND, H_KNEEL + 0.08, crouchW);
    const crouchPitch = 0.24 * crouchW;

    if (dc === DC_PRONE) {
      // Smooth cheek-flat slump from prone firing pose (k = 0 propped, sk = 1 slack)
      P.px = 0;
      P.py = lerp(H_STAND, 0.80, k);
      P.pz = 0;
      P.pYaw = (0.06 * flip + 0.03 * s0) * sk;
      P.pPitch = lerp(-0.04, -0.02, k);
      P.pRoll = (0.04 * flip) * sk;
      P.cYaw = (-0.10 * flip + 0.04 * s1) * sk;
      P.cPitch = lerp(-0.22, -0.03, k);
      P.cRoll = (0.08 * flip + 0.03 * s2) * sk;
      P.hYaw = (0.62 * flip + 0.12 * s2) * sk;
      P.hPitch = lerp(-0.34, 0.04, sk);
      P.hRoll = (0.28 * flip + 0.06 * s0) * sk;
    } else if (dc === DC_MELEE) {
      // Close-quarters fetal crumple: persistent C-spine curl with stronger side roll
      const c = Math.max(k, clutch);
      const cs = Math.max(sk, clutch);
      P.px = 0;
      P.py = lerp(startH, 0.72, c) - 0.19 * buckle;
      P.pz = 0;
      P.pYaw = (0.20 * flip + 0.04 * s0) * c;
      P.pPitch = 0.24 * c + 0.18 * buckle + crouchPitch * 0.5;
      P.pRoll = (0.22 * flip) * c;
      P.cYaw = (0.34 * flip + 0.05 * s1) * c;
      P.cPitch = 0.42 * c + 0.24 * buckle + crouchPitch;
      P.cRoll = (0.30 * flip + 0.04 * s2) * c;
      P.hYaw = (0.40 * flip + 0.12 * s2) * cs;
      P.hPitch = 0.36 * cs + 0.16 * buckle;
      P.hRoll = (0.24 * flip + 0.08 * s0) * cs;
    } else if (dc === DC_DMR) {
      // High-velocity snap-fold: crisp early head/chest whip back, deep knee-fold into flat torso
      P.px = 0;
      P.py = lerp(startH, 0.76, k) - 0.27 * buckle;
      P.pz = 0;
      P.pYaw = (0.10 * flip + 0.03 * s0) * k;
      P.pPitch = -0.04 * k + 0.22 * buckle + crouchPitch * 0.5;
      P.pRoll = (0.04 * flip) * k;
      P.cYaw = (-0.16 * flip + 0.05 * s1) * k;
      P.cPitch = -0.06 * k + 0.28 * buckle - 0.28 * whip + crouchPitch;
      P.cRoll = (0.09 * flip + 0.04 * s2) * k;
      P.hYaw = (0.52 * flip + 0.14 * s2) * sk + 0.24 * flip * whip;
      P.hPitch = (-0.08 + 0.05 * s1) * sk + 0.16 * buckle - 0.64 * whip;
      P.hRoll = (0.28 * flip + 0.10 * s0) * sk + 0.16 * flip * whip;
    } else if (dc === DC_SG) {
      // Heavy shotgun punch-back: violent chest snap, arched ribs, knee-buckled blowback & wide sprawl
      P.px = 0;
      P.py = lerp(startH, 0.82, k) - 0.17 * buckle;
      P.pz = 0;
      P.pYaw = (0.16 * flip + 0.05 * s0) * k;
      P.pPitch = -0.10 * k + 0.10 * buckle - 0.14 * whip + crouchPitch * 0.4;
      P.pRoll = (0.05 * s1) * k;
      P.cYaw = (-0.26 * flip + 0.07 * s1) * k;
      P.cPitch = -0.18 * k - 0.34 * whip + crouchPitch * 0.5;
      P.cRoll = (0.12 * flip + 0.05 * s2) * k;
      P.hYaw = (0.48 * flip + 0.18 * s2) * sk;
      P.hPitch = (-0.22 + 0.06 * s1) * sk - 0.50 * whip;
      P.hRoll = (0.26 * flip + 0.12 * s0) * sk;
    } else if (dc === DC_HE) {
      // Explosive blast: airborne flail arch settling into strongly counter-twisted wreck
      P.px = 0;
      P.py = lerp(H_STAND, 0.79, k) - 0.08 * flail;
      P.pz = 0;
      P.pYaw = (0.34 * flip + 0.08 * s0) * k + 0.20 * slot.spinSign * flail;
      P.pPitch = -0.08 * k - 0.18 * flail;
      P.pRoll = (0.10 * s1) * k + 0.14 * slot.spinSign * flail;
      P.cYaw = (-0.46 * flip + 0.10 * s1) * k - 0.25 * slot.spinSign * flail;
      P.cPitch = -0.14 * k - 0.32 * flail;
      P.cRoll = (0.16 * flip + 0.08 * s2) * k;
      P.hYaw = (0.60 * flip + 0.20 * s2) * sk;
      P.hPitch = (-0.18 + 0.08 * s1) * sk - 0.38 * flail;
      P.hRoll = (0.36 * flip + 0.12 * s0) * sk;
    } else if (dc === DC_HEADSHOT) {
      // Lights-out marionette drop: instant knee buckle, chin snapped sideways, slack flat torso
      P.px = 0;
      P.py = lerp(startH, 0.80, k) - 0.26 * buckle;
      P.pz = 0;
      P.pYaw = (0.04 * flip + 0.02 * s0) * k;
      P.pPitch = -0.02 * k + 0.16 * buckle + crouchPitch * 0.5;
      P.pRoll = (0.02 * flip) * k;
      P.cYaw = (-0.06 * flip + 0.03 * s1) * k;
      P.cPitch = -0.04 * k + 0.18 * buckle - 0.18 * whip + crouchPitch;
      P.cRoll = (0.05 * flip + 0.02 * s2) * k;
      P.hYaw = (0.84 * flip + 0.10 * s2) * sk + 0.32 * flip * whip;
      P.hPitch = (-0.12 + 0.04 * s1) * sk + 0.14 * buckle - 0.58 * whip;
      P.hRoll = (0.40 * flip + 0.08 * s0) * sk;
    } else if (dc === DC_FLANK) {
      // Figure-4 mid-stride twist: strong dynamic counter-yaw across hips & shoulders
      const spinLead = 0.38 * slot.spinSign * Math.sin(Math.PI * k);
      P.px = 0;
      P.py = lerp(startH, 0.78, k) - 0.22 * buckle;
      P.pz = 0;
      P.pYaw = (0.28 * flip + 0.04 * s0) * k;
      P.pPitch = -0.04 * k + 0.18 * buckle + crouchPitch * 0.5;
      P.pRoll = (0.14 * flip) * k;
      P.cYaw = (-0.32 * flip + 0.06 * s1) * k + spinLead;
      P.cPitch = -0.08 * k + 0.22 * buckle - 0.18 * whip + crouchPitch;
      P.cRoll = (-0.10 * flip + 0.04 * s2) * k;
      P.hYaw = (0.60 * flip + 0.16 * s2) * sk + 0.28 * flip * whip;
      P.hPitch = (-0.14 + 0.06 * s1) * sk + 0.18 * buckle - 0.50 * whip;
      P.hRoll = (0.32 * flip + 0.10 * s0) * sk;
    } else {
      // DC_STD: weighted asymmetric tactical collapse with clear knee buckle & hit-whip
      P.px = 0;
      P.py = lerp(startH, 0.79, k) - 0.24 * buckle;
      P.pz = 0;
      P.pYaw = (0.14 * flip + 0.04 * s0) * k;
      P.pPitch = -0.04 * k + 0.18 * buckle + crouchPitch * 0.5;
      P.pRoll = (0.04 * flip) * k;
      P.cYaw = (-0.20 * flip + 0.06 * s1) * k;
      P.cPitch = -0.09 * k + 0.24 * buckle - 0.20 * whip + crouchPitch;
      P.cRoll = (0.11 * flip + 0.04 * s2) * k;
      P.hYaw = (0.58 * flip + 0.16 * s2) * sk + 0.30 * flip * whip;
      P.hPitch = (-0.14 + 0.06 * s1) * sk + 0.18 * buckle - 0.52 * whip;
      P.hRoll = (0.32 * flip + 0.10 * s0) * sk;
    }
    solveTorso(P);

    const F = P.foot;
    const S = P.shoulder;
    const C = P.chest;
    const H = P.hand;
    const bendR = flip > 0;
    // Natural limp ankle plantarflexion (toes droop along -Y & flop outward instead of sticking 90 deg up)
    const toeUpX = faceUp ? 0.12 : -0.18;
    const toeDropY = faceUp ? -0.62 : -0.56;
    // Dynamic mid-fall knee fold so legs bend naturally under dropping hips instead of rigid stilts
    const midKneeLift = (dc === DC_PRONE) ? 0 : (0.14 * buckle + 0.10 * crouchW);

    // ---- legs
    if (dc === DC_PRONE) {
      for (let s = 0; s < 2; s++) {
        const o = s * 9;
        const sgn = s ? 1 : -1;
        const bent = s ? bendR : !bendR;
        F[o] = 0;
        F[o + 1] = ANKLE_H + (bent ? 0.14 * sk : 0.02 * sk);
        F[o + 2] = sgn * (0.15 + (bent ? 0.11 : 0.05) * sk);
        F[o + 3] = lerp(1, -0.18, sk); F[o + 4] = -0.56 * sk; F[o + 5] = sgn * (0.78 + 0.08 * s0) * sk;
        F[o + 6] = -0.25; F[o + 7] = 0.1; F[o + 8] = sgn * (0.9 + 0.3 * sk);
      }
    } else if (dc === DC_SG) {
      // Blowback staggered kick -> wide splayed & naturally relaxed boots
      for (let s = 0; s < 2; s++) {
        const o = s * 9;
        const sgn = s ? 1 : -1;
        const bent = s ? bendR : !bendR;
        F[o] = 0.02 * upX * k + (bent ? 0.08 : -0.04) * buckle;
        F[o + 1] = ANKLE_H + (bent ? (0.18 + 0.04 * s0) * sk : 0.02 * sk) + midKneeLift * (bent ? 1.15 : 0.65);
        F[o + 2] = sgn * (0.14 + (bent ? 0.26 + 0.05 * s1 : 0.22 + 0.05 * s0) * sk);
        F[o + 3] = lerp(1, toeUpX, sk); F[o + 4] = toeDropY * sk; F[o + 5] = sgn * (0.86 + 0.10 * s0) * sk;
        F[o + 6] = faceUp ? (bent ? 0.55 : 0.42) : -0.15;
        F[o + 7] = 0.1;
        F[o + 8] = sgn * (1.1 + 0.25 * sk);
      }
    } else if (dc === DC_DMR) {
      // One leg flat straight, opposite leg sharply folded across
      for (let s = 0; s < 2; s++) {
        const o = s * 9;
        const sgn = s ? 1 : -1;
        const lead = s ? bendR : !bendR;
        const foldZ = flip * (lead ? 0.26 : 0.02) * sk;
        F[o] = (faceUp ? (lead ? 0.06 : 0.01) : -0.02) * k;
        F[o + 1] = ANKLE_H + (lead ? (0.40 + 0.04 * s0) * sk : 0.02 * sk) + midKneeLift * (lead ? 0.7 : 0.45);
        F[o + 2] = sgn * (lead ? 0.11 : 0.14) + foldZ;
        F[o + 3] = lerp(1, toeUpX, sk); F[o + 4] = toeDropY * sk;
        F[o + 5] = (lead ? flip * 0.85 : sgn * 0.62) * sk;
        F[o + 6] = faceUp ? 0.48 : -0.18;
        F[o + 7] = 0.15;
        F[o + 8] = flip * ((lead ? 1.15 : 0.42) * sk) + sgn * 0.25 * (1 - sk);
      }
    } else if (dc === DC_MELEE) {
      // Drawn-up fetal knees curled laterally toward flip side (avoids vertical tent-knees)
      const c = Math.max(k, clutch);
      const cs = Math.max(sk, clutch);
      for (let s = 0; s < 2; s++) {
        const o = s * 9;
        const sgn = s ? 1 : -1;
        const lead = s ? bendR : !bendR;
        F[o] = (faceUp ? -0.03 : 0.02) * c;
        F[o + 1] = ANKLE_H + (lead ? (0.26 + 0.04 * s0) : (0.14 + 0.03 * s1)) * cs + 0.06 * crouchW;
        F[o + 2] = sgn * 0.09 * (1 - 0.4 * c) + flip * (lead ? 0.34 : 0.18) * cs;
        F[o + 3] = lerp(1, toeUpX, cs); F[o + 4] = toeDropY * cs; F[o + 5] = flip * 0.80 * cs;
        F[o + 6] = lerp(faceUp ? 0.35 : -0.10, 0.04 * upX, cs);
        F[o + 7] = 0.12;
        F[o + 8] = flip * (1.35 * cs) + sgn * 0.25 * (1 - cs);
      }
    } else if (dc === DC_HE) {
      // Airborne flail settling into wide scissor-splayed legs
      for (let s = 0; s < 2; s++) {
        const o = s * 9;
        const sgn = s ? 1 : -1;
        const bent = s ? bendR : !bendR;
        F[o] = (0.04 * upX) * k + (s ? 0.14 : -0.10) * flail;
        F[o + 1] = ANKLE_H + (bent ? (0.28 + 0.06 * s0) : (0.08 + 0.04 * s1)) * sk + 0.16 * flail;
        F[o + 2] = sgn * (0.13 + (0.36 + 0.04 * (s ? s1 : s0)) * sk + 0.18 * flail);
        F[o + 3] = lerp(1, toeUpX, sk); F[o + 4] = toeDropY * sk; F[o + 5] = sgn * 0.88 * sk;
        F[o + 6] = faceUp ? 0.5 : -0.2;
        F[o + 7] = 0.12;
        F[o + 8] = sgn * (1.15 * sk + 0.4 * flail);
      }
    } else if (dc === DC_HEADSHOT) {
      // Lights-out marionette drop: knees fold briefly on collapse, then relax flat with drooping boots
      for (let s = 0; s < 2; s++) {
        const o = s * 9;
        const sgn = s ? 1 : -1;
        F[o] = (faceUp ? 0.01 : -0.01) * k + (s ? 0.03 : -0.02) * buckle;
        F[o + 1] = ANKLE_H + 0.02 * sk + midKneeLift * (s ? 0.9 : 0.65);
        F[o + 2] = sgn * (0.12 + 0.05 * sk);
        F[o + 3] = lerp(1, toeUpX, sk); F[o + 4] = toeDropY * sk; F[o + 5] = sgn * (0.76 + 0.08 * s0) * sk;
        F[o + 6] = faceUp ? 0.42 : -0.15;
        F[o + 7] = 0.1;
        F[o + 8] = sgn * (0.78 * sk + 0.18 * buckle);
      }
    } else if (dc === DC_FLANK) {
      // Figure-4 mid-stride twist: one leg long behind, opposite knee hiked far out laterally
      for (let s = 0; s < 2; s++) {
        const o = s * 9;
        const sgn = s ? 1 : -1;
        const hiked = s ? bendR : !bendR;
        F[o] = (faceUp ? (hiked ? 0.05 : -0.02) : -0.02) * k;
        F[o + 1] = ANKLE_H + (hiked ? (0.36 + 0.04 * s0) * sk : 0.02 * sk) + midKneeLift * (hiked ? 0.6 : 0.5);
        F[o + 2] = sgn * (0.12 + (hiked ? 0.34 : 0.10) * sk);
        F[o + 3] = lerp(1, toeUpX, sk); F[o + 4] = toeDropY * sk; F[o + 5] = sgn * (hiked ? 0.92 : 0.66) * sk;
        F[o + 6] = faceUp ? (hiked ? 0.55 : 0.38) : -0.15;
        F[o + 7] = 0.12;
        F[o + 8] = sgn * (hiked ? 1.25 : 0.72) * sk;
      }
    } else {
      // DC_STD: knees buckle underneath on hit, settling into natural asymmetric tuck & limp boots
      for (let s = 0; s < 2; s++) {
        const o = s * 9;
        const sgn = s ? 1 : -1;
        const bent = s ? bendR : !bendR;
        F[o] = (faceUp ? 0.03 : -0.02) * k + (bent ? 0.04 : -0.02) * buckle;
        F[o + 1] = ANKLE_H + (bent ? (0.28 + 0.05 * s0) * sk : 0.02 * sk) + midKneeLift * (bent ? 0.85 : 0.55);
        F[o + 2] = sgn * (0.12 + (bent ? 0.13 + 0.04 * s1 : 0.16 + 0.04 * s0) * sk);
        F[o + 3] = lerp(1, toeUpX, sk); F[o + 4] = toeDropY * sk; F[o + 5] = sgn * (0.84 + 0.10 * s0) * sk;
        F[o + 6] = faceUp ? (bent ? 0.6 : 0.45) : -0.15;
        F[o + 7] = 0.1;
        F[o + 8] = sgn * (bent ? 1.15 : 0.85) * sk;
      }
    }

    // ---- arms (differentiated silhouettes per death class, landing-side aware, secondary post-impact settle)
    const tuckL = flip > 0;
    if (dc === DC_PRONE) {
      // Prone slump: hands relax from forward rifle hold to slack beside shoulders
      const lEndY = S[1] + (tuckL ? 0.06 : -0.20) + 0.05 * s1;
      const rEndY = S[4] + (tuckL ? -0.20 : 0.06) - 0.05 * s2;
      H[0] = lerp(S[0] + 0.05, S[0] - 0.02, sk);
      H[1] = lerp(S[1] + 0.24, lEndY, sk);
      H[2] = lerp(S[2] - 0.06, S[2] - (tuckL ? 0.26 : 0.34), sk);
      H[3] = -0.35; H[4] = -0.15; H[5] = -1;
      H[6] = lerp(S[3] + 0.05, S[3] - 0.02, sk);
      H[7] = lerp(S[4] + 0.24, rEndY, sk);
      H[8] = lerp(S[5] + 0.06, S[5] + (tuckL ? 0.34 : 0.26), sk);
      H[9] = -0.35; H[10] = -0.15; H[11] = 1;
    } else if (dc === DC_SG) {
      // Asymmetric shotgun blowback sprawl with mid-air balance-loss fling & naturally bent elbows
      const lHi = tuckL ? 0.26 : -0.24;
      const rHi = tuckL ? -0.22 : 0.24;
      const armX = faceUp ? 0.04 : -0.03;
      H[0] = S[0] + armX + 0.12 * upX * flail;
      H[1] = S[1] + lerp(-0.46, lHi + 0.07 * s1, sk) + 0.18 * whip + 0.14 * flail;
      H[2] = S[2] - 0.08 - (0.30 + 0.07 * Math.abs(s2)) * sk - 0.12 * whip - 0.10 * flail;
      H[3] = -0.35 * upX; H[4] = -0.45 * (1 - sk) - 0.28; H[5] = -1;
      H[6] = S[3] + armX + 0.10 * upX * flail;
      H[7] = S[4] + lerp(-0.46, rHi - 0.07 * s2, sk) + 0.18 * whip + 0.12 * flail;
      H[8] = S[5] + 0.08 + (0.35 + 0.06 * Math.abs(s1)) * sk + 0.12 * whip + 0.10 * flail;
      H[9] = -0.35 * upX; H[10] = -0.45 * (1 - sk) - 0.28; H[11] = 1;
    } else if (dc === DC_DMR) {
      // One arm flung overhead (arced smoothly outboard to prevent IK pop), opposite arm slack beside thigh
      const armX = faceUp ? 0.03 : -0.02;
      const armArc = 0.34 * Math.sin(Math.PI * sk);
      const fwdArc = 0.14 * upX * Math.sin(Math.PI * sk) + 0.08 * upX * flail;
      if (tuckL) {
        H[0] = lerp(S[0] + 0.04, S[0] + armX, sk) + fwdArc;
        H[1] = lerp(S[1] - 0.46, S[1] + 0.38 + 0.02 * s1, sk);
        H[2] = lerp(S[2] - 0.06, S[2] - 0.08 - 0.03 * Math.abs(s2), sk) - armArc;
        H[6] = lerp(S[3] + 0.04, P.px + armX, sk) + 0.06 * upX * flail;
        H[7] = lerp(S[4] - 0.46, P.py - 0.04 + 0.03 * s2, sk);
        H[8] = lerp(S[5] + 0.06, P.pz + 0.19 + 0.03 * Math.abs(s1), sk) + 0.08 * flail;
      } else {
        H[0] = lerp(S[0] + 0.04, P.px + armX, sk) + 0.06 * upX * flail;
        H[1] = lerp(S[1] - 0.46, P.py - 0.04 + 0.03 * s1, sk);
        H[2] = lerp(S[2] - 0.06, P.pz - 0.19 - 0.03 * Math.abs(s2), sk) - 0.08 * flail;
        H[6] = lerp(S[3] + 0.04, S[3] + armX, sk) + fwdArc;
        H[7] = lerp(S[4] - 0.46, S[4] + 0.38 + 0.02 * s2, sk);
        H[8] = lerp(S[5] + 0.06, S[5] + 0.08 + 0.03 * Math.abs(s1), sk) + armArc;
      }
      H[3] = 0.18 * upX; H[4] = -0.35; H[5] = -1;
      H[9] = 0.18 * upX; H[10] = -0.35; H[11] = 1;
    } else if (dc === DC_MELEE) {
      // Clutching hand drawn tight across chest/abdomen midline; other arm collapsed loosely near hip
      const c = Math.max(k, clutch);
      const cs = Math.max(sk, clutch);
      const clX = faceUp ? 0.22 : 0.14;
      const looseX = faceUp ? 0.05 : -0.04;
      if (tuckL) {
        H[0] = lerp(S[0] + 0.05, C[0] + clX, c);
        H[1] = lerp(S[1] - 0.42, C[1] + 0.12, c);
        H[2] = lerp(S[2] - 0.06, C[2] + 0.03, c);
        H[6] = lerp(S[3] + 0.04, P.px + looseX, cs);
        H[7] = lerp(S[4] - 0.44, P.py + 0.04 + 0.04 * s2, cs);
        H[8] = lerp(S[5] + 0.06, P.pz + 0.27 + 0.05 * Math.abs(s1), cs);
      } else {
        H[0] = lerp(S[0] + 0.04, P.px + looseX, cs);
        H[1] = lerp(S[1] - 0.44, P.py + 0.04 + 0.04 * s1, cs);
        H[2] = lerp(S[2] - 0.06, P.pz - 0.27 - 0.05 * Math.abs(s2), cs);
        H[6] = lerp(S[3] + 0.05, C[0] + clX, c);
        H[7] = lerp(S[4] - 0.42, C[1] + 0.12, c);
        H[8] = lerp(S[5] + 0.06, C[2] - 0.03, c);
      }
      H[3] = 0.32 * upX; H[4] = -0.30; H[5] = -1.15;
      H[9] = 0.32 * upX; H[10] = -0.30; H[11] = 1.15;
    } else if (dc === DC_HE) {
      // Airborne flail -> strongly asymmetric flung arms settling heavily after second bounce
      const armX = faceUp ? 0.03 : -0.03;
      const lHi = tuckL ? 0.34 : -0.26;
      const rHi = tuckL ? -0.24 : 0.34;
      H[0] = S[0] + armX + 0.14 * flail;
      H[1] = S[1] + lerp(-0.46, lHi + 0.10 * s1, sk) + 0.28 * flail;
      H[2] = S[2] - 0.08 - (0.42 + 0.10 * s2) * sk - 0.16 * flail;
      H[3] = -0.25 * upX; H[4] = -0.35; H[5] = -1;
      H[6] = S[3] + armX - 0.10 * flail;
      H[7] = S[4] + lerp(-0.46, rHi - 0.10 * s2, sk) + 0.24 * flail;
      H[8] = S[5] + 0.08 + (0.36 + 0.10 * s1) * sk + 0.16 * flail;
      H[9] = -0.25 * upX; H[10] = -0.35; H[11] = 1;
    } else if (dc === DC_HEADSHOT) {
      // Lights-out drop: hands lose weapon grip with brief outward slip, then fall slack beside hips
      const armX = faceUp ? 0.02 : -0.02;
      H[0] = S[0] + armX + 0.08 * upX * flail;
      H[1] = lerp(S[1] - 0.48, P.py - 0.02 + 0.03 * s1, sk) + 0.06 * flail;
      H[2] = lerp(S[2] - 0.06, P.pz - 0.21 - 0.03 * Math.abs(s2), sk) - 0.08 * flail;
      H[6] = S[3] + armX + 0.08 * upX * flail;
      H[7] = lerp(S[4] - 0.48, P.py - 0.02 + 0.03 * s2, sk) + 0.06 * flail;
      H[8] = lerp(S[5] + 0.06, P.pz + 0.21 + 0.03 * Math.abs(s1), sk) + 0.08 * flail;
      H[3] = 0.15 * upX; H[4] = -0.35; H[5] = -1;
      H[9] = 0.15 * upX; H[10] = -0.35; H[11] = 1;
    } else if (dc === DC_FLANK) {
      // Figure-4 mid-stride twist: leading arm overhead (arced outboard), trailing arm naturally bent beside waist
      const armX = faceUp ? 0.03 : -0.03;
      const armArc = 0.28 * Math.sin(Math.PI * sk);
      const fwdArc = 0.14 * upX * Math.sin(Math.PI * sk) + 0.08 * upX * flail;
      if (tuckL) {
        H[0] = lerp(S[0] + 0.04, S[0] + armX, sk) + fwdArc;
        H[1] = lerp(S[1] - 0.48, S[1] + 0.30 + 0.03 * s1, sk);
        H[2] = lerp(S[2] - 0.06, S[2] - 0.22 - 0.04 * Math.abs(s2), sk) - armArc;
        H[6] = lerp(S[3] + 0.04, P.px + armX, sk);
        H[7] = lerp(S[4] - 0.48, P.py - 0.02 + 0.04 * s2, sk);
        H[8] = lerp(S[5] + 0.06, P.pz + 0.24 + 0.04 * Math.abs(s1), sk) + 0.08 * flail;
      } else {
        H[0] = lerp(S[0] + 0.04, P.px + armX, sk);
        H[1] = lerp(S[1] - 0.48, P.py - 0.02 + 0.04 * s1, sk);
        H[2] = lerp(S[2] - 0.06, P.pz - 0.24 - 0.04 * Math.abs(s2), sk) - 0.08 * flail;
        H[6] = lerp(S[3] + 0.04, S[3] + armX, sk) + fwdArc;
        H[7] = lerp(S[4] - 0.48, S[4] + 0.30 + 0.03 * s2, sk);
        H[8] = lerp(S[5] + 0.06, S[5] + 0.22 + 0.04 * Math.abs(s1), sk) + armArc;
      }
      H[3] = 0.16 * upX; H[4] = -0.35; H[5] = -1;
      H[9] = 0.16 * upX; H[10] = -0.35; H[11] = 1;
    } else {
      // DC_STD: weighted asymmetric collapse with mid-fall balance-loss flail before settling slack
      const bentX = faceUp ? 0.19 : 0.02;
      const trailX = faceUp ? 0.02 : -0.03;
      if (tuckL) {
        H[0] = lerp(S[0] + 0.04, C[0] + bentX, sk) + 0.10 * upX * flail;
        H[1] = lerp(S[1] - 0.48, P.py + 0.14 + 0.04 * s1, sk) + 0.12 * flail;
        H[2] = lerp(S[2] - 0.06, P.pz - 0.16 + 0.04 * s2, sk) - 0.14 * flail;
        H[6] = S[3] + trailX + 0.10 * upX * flail;
        H[7] = S[4] + lerp(-0.48, -0.22 + 0.14 * s2, sk) + 0.16 * flail;
        H[8] = S[5] + 0.08 + (0.34 + 0.08 * s1) * sk + 0.14 * flail;
      } else {
        H[0] = S[0] + trailX + 0.10 * upX * flail;
        H[1] = S[1] + lerp(-0.48, -0.22 + 0.14 * s1, sk) + 0.16 * flail;
        H[2] = S[2] - 0.08 - (0.34 + 0.08 * s2) * sk - 0.14 * flail;
        H[6] = lerp(S[3] + 0.04, C[0] + bentX, sk) + 0.10 * upX * flail;
        H[7] = lerp(S[4] - 0.48, P.py + 0.14 + 0.04 * s2, sk) + 0.12 * flail;
        H[8] = lerp(S[5] + 0.06, P.pz + 0.16 + 0.04 * s1, sk) + 0.14 * flail;
      }
      H[3] = 0.2 * upX; H[4] = -0.45 * (1 - sk) - 0.15; H[5] = -1;
      H[9] = 0.2 * upX; H[10] = -0.45 * (1 - sk) - 0.15; H[11] = 1;
    }

    applyPose(slot.bones, P);
    // Record IK-reached palms and toe tips in body space for exact floor-clearance lift (zero alloc)
    for (let s = 0; s < 2; s++) {
      const fb = slot.bones[s ? B_FARM_R : B_FARM_L];
      _vx.set(0, -FARM, 0).applyQuaternion(fb.quaternion).add(fb.position);
      _corpsePalms[s * 3] = _vx.x;
      _corpsePalms[s * 3 + 1] = _vx.y;
      _corpsePalms[s * 3 + 2] = _vx.z;
      const ft = slot.bones[s ? B_FOOT_R : B_FOOT_L];
      _vx.set(0.18, -ANKLE_H, 0).applyQuaternion(ft.quaternion).add(ft.position);
      _corpseToes[s * 3] = _vx.x;
      _corpseToes[s * 3 + 1] = _vx.y;
      _corpseToes[s * 3 + 2] = _vx.z;
    }

    for (let b = 0; b < N_BONES; b++) slot.bones[b].scale.setScalar(1);
    const dm = slot.dismemberMask;
    const caps = slot.stumpCaps;
    if (caps) {
      for (let ci = 0; ci < 5; ci++) caps[ci].visible = false;
    }
    if (dm > 0) {
      const showCaps = Boolean(caps) && (dm & 32) === 0;
      if (dm & 1) {
        slot.bones[B_HEAD].position.set(P.neck[0], P.neck[1], P.neck[2]);
        slot.bones[B_HEAD].scale.setScalar(0);
        if (showCaps) { caps[0].position.set(0.006, NECK_Y + 0.025, 0); caps[0].visible = true; }
      }
      if (dm & 2) {
        const role = slot.info ? (slot.info.role | 0) : 1;
        const bulk = role === 0 ? 1.09 : role === 2 ? 0.94 : 1.0;
        const stumpZ = 0.205 * bulk;
        slot.bones[B_UARM_L].position.set(S[0], S[1], S[2]);
        slot.bones[B_FARM_L].position.set(S[0], S[1], S[2]);
        slot.bones[B_UARM_L].scale.setScalar(0);
        slot.bones[B_FARM_L].scale.setScalar(0);
        if (showCaps) { caps[1].position.set(0, SHOULDER_Y - 0.015, -stumpZ); caps[1].visible = true; }
      }
      if (dm & 4) {
        const role = slot.info ? (slot.info.role | 0) : 1;
        const bulk = role === 0 ? 1.09 : role === 2 ? 0.94 : 1.0;
        const stumpZ = 0.205 * bulk;
        slot.bones[B_UARM_R].position.set(S[3], S[4], S[5]);
        slot.bones[B_FARM_R].position.set(S[3], S[4], S[5]);
        slot.bones[B_UARM_R].scale.setScalar(0);
        slot.bones[B_FARM_R].scale.setScalar(0);
        if (showCaps) { caps[2].position.set(0, SHOULDER_Y - 0.015, stumpZ); caps[2].visible = true; }
      }
      if (dm & 8) {
        slot.bones[B_THIGH_L].position.set(P.hip[0], P.hip[1], P.hip[2]);
        slot.bones[B_SHIN_L].position.set(P.hip[0], P.hip[1], P.hip[2]);
        slot.bones[B_FOOT_L].position.set(P.hip[0], P.hip[1], P.hip[2]);
        slot.bones[B_THIGH_L].scale.setScalar(0);
        slot.bones[B_SHIN_L].scale.setScalar(0);
        slot.bones[B_FOOT_L].scale.setScalar(0);
        if (showCaps) { caps[3].position.set(0, -0.070, -HIP_W); caps[3].visible = true; }
      }
      if (dm & 16) {
        slot.bones[B_THIGH_R].position.set(P.hip[3], P.hip[4], P.hip[5]);
        slot.bones[B_SHIN_R].position.set(P.hip[3], P.hip[4], P.hip[5]);
        slot.bones[B_FOOT_R].position.set(P.hip[3], P.hip[4], P.hip[5]);
        slot.bones[B_THIGH_R].scale.setScalar(0);
        slot.bones[B_SHIN_R].scale.setScalar(0);
        slot.bones[B_FOOT_R].scale.setScalar(0);
        if (showCaps) { caps[4].position.set(0, -0.070, HIP_W); caps[4].visible = true; }
      }
    }
  }

  function poseCorpse(slot) {
    const dc = slot.dc;
    const seed = slot.seed >>> 0;
    const s1 = (((seed >>> 8) & 0xff) / 127.5) - 1;
    const flip = (seed & 0x1000000) ? -1 : 1;
    const elapsed = slot.animate ? Math.max(0, slot.simAge) : 4.0;
    const cScale = (dc === DC_HE || dc === DC_PRONE) ? 1.0 : (1.0 - 0.16 * slot.startCrouch);
    let th = Math.PI / 2;
    let pivRx = 0;
    let buckle = 0;
    let whip = 0;
    let flail = 0;
    let clutch = 0;
    let dip = 0;
    let slide = 0;
    let launchY = 0;
    let boneK = 1;
    let settleK = 1;

    if (!slot.animate) {
      th = Math.PI / 2;
      slide = slot.laidDown ? 0 : slot.launchDist;
      clutch = dc === DC_MELEE ? 1 : 0;
      boneK = 1;
      settleK = 1;
    } else if (dc === DC_PRONE || slot.laidDown) {
      // Smooth 0.42 s cheek-flat slump from prone firing posture with delayed head/limb relaxation
      th = Math.PI / 2;
      slide = 0;
      boneK = smooth01(elapsed / 0.42);
      settleK = smooth01(elapsed / 0.54);
    } else if (dc === DC_HE) {
      // HE blast (0.74 s): parabolic arc + real mid-air 3D barrel-roll + limb flail settling to pivRx = 0
      const T = clamp(elapsed / 0.74, 0, 1.4);
      if (T < 0.62) {
        const u = T / 0.62;
        th = (Math.PI / 2) * smooth01(u * 1.18);
        launchY = slot.launchH * Math.sin(Math.PI * u);
        slide = slot.launchDist * (0.76 * u);
        pivRx = slot.spinSign * (1.15 + 0.45 * Math.abs(s1)) * Math.sin(Math.PI * u);
        flail = Math.sin(Math.PI * u);
      } else if (T < 0.86) {
        const u = (T - 0.62) / 0.24;
        th = Math.PI / 2 - 0.14 * Math.sin(Math.PI * u);
        launchY = slot.launchH * 0.20 * Math.sin(Math.PI * u);
        slide = slot.launchDist * (0.76 + 0.17 * u);
        pivRx = -slot.spinSign * 0.16 * Math.sin(Math.PI * u);
        flail = 0.25 * Math.sin(Math.PI * u);
      } else if (T < 1.0) {
        const u = (T - 0.86) / 0.14;
        th = Math.PI / 2;
        slide = slot.launchDist * (0.93 + 0.07 * smooth01(u));
      } else {
        th = Math.PI / 2;
        slide = slot.launchDist;
      }
      boneK = smooth01(clamp(th / (Math.PI / 2), 0, 1));
      settleK = smooth01(elapsed / 0.90);
    } else if (dc === DC_SG) {
      // Close shotgun blowback (0.72 s): heavy punch-back stagger, knee-buckle hop & wall-clamped skid
      const dur = 0.72 * cScale;
      const T = clamp(elapsed / dur, 0, 1.4);
      if (T < 0.42) whip = Math.sin(Math.PI * smooth01(T / 0.42));
      if (T < 0.22) {
        const u = T / 0.22;
        th = 0.36 * smooth01(u);
        launchY = slot.launchH * Math.sin(Math.PI * u * 0.5);
        slide = slot.launchDist * (0.28 * smooth01(u));
        buckle = 0.46 * Math.sin(Math.PI * u * 0.65);
        flail = 0.42 * smooth01(u);
      } else if (T < 0.72) {
        const u = (T - 0.22) / 0.50;
        th = lerp(0.36, Math.PI / 2, u * u);
        launchY = slot.launchH * Math.cos(Math.PI * u * 0.5);
        slide = slot.launchDist * (0.28 + 0.58 * smooth01(u));
        buckle = 0.46 * Math.cos(Math.PI * u * 0.5);
        flail = 0.42 * Math.sin(Math.PI * (0.5 + 0.5 * u));
      } else if (T < 1.0) {
        const u = (T - 0.72) / 0.28;
        th = Math.PI / 2 - 0.13 * Math.sin(Math.PI * u);
        slide = slot.launchDist * (0.86 + 0.14 * smooth01(u));
      } else {
        th = Math.PI / 2;
        slide = slot.launchDist;
      }
      boneK = smooth01(clamp(th / (Math.PI / 2), 0, 1));
      settleK = smooth01(elapsed / (dur + 0.18));
    } else if (dc === DC_DMR) {
      // DMR snap-fold (0.48 s): crisp head/chest whip-back, immediate knee-fold collapse (zero upright freeze)
      const dur = 0.48 * cScale;
      const T = clamp(elapsed / dur, 0, 1.4);
      if (elapsed < 0.13) whip = Math.sin(Math.PI * clamp(elapsed / 0.13, 0, 1));
      if (T < 0.76) {
        const u = T / 0.76;
        th = (Math.PI / 2) * (0.14 * smooth01(u * 2.4) + 0.86 * u * u);
        buckle = Math.sin(Math.PI * Math.pow(u, 0.72)) * 0.96;
        flail = 0.32 * Math.sin(Math.PI * u);
      } else if (T < 1.0) {
        const u = (T - 0.76) / 0.24;
        th = Math.PI / 2 - 0.06 * Math.sin(Math.PI * u);
      } else {
        th = Math.PI / 2;
      }
      dip = 0.18 * buckle;
      const k0 = clamp(th / (Math.PI / 2), 0, 1);
      slide = slot.launchDist * smooth01(k0);
      boneK = smooth01(k0);
      settleK = smooth01(elapsed / (dur + 0.18));
    } else if (dc === DC_MELEE) {
      // Close-quarters melee fetal crumple (0.48 s)
      const dur = 0.48 * cScale;
      const T = clamp(elapsed / dur, 0, 1.4);
      if (T < 0.74) {
        const u = T / 0.74;
        th = (Math.PI / 2) * (0.20 * smooth01(u * 2.2) + 0.80 * u * u);
        buckle = Math.sin(Math.PI * Math.pow(u, 0.78)) * 0.88;
      } else if (T < 1.0) {
        const u = (T - 0.74) / 0.26;
        th = Math.PI / 2 - 0.05 * Math.sin(Math.PI * u);
      } else {
        th = Math.PI / 2;
      }
      dip = 0.15 * buckle;
      clutch = smooth01(clamp(T / 0.58, 0, 1));
      slide = slot.launchDist * smooth01(clamp(T / 0.80, 0, 1));
      boneK = smooth01(clamp(th / (Math.PI / 2), 0, 1));
      settleK = smooth01(elapsed / (dur + 0.18));
    } else if (dc === DC_HEADSHOT) {
      // Headshot instant marionette collapse (0.44 s): immediate knee-give & whip, no upright dead-zone
      const dur = 0.44 * cScale;
      const T = clamp(elapsed / dur, 0, 1.4);
      if (elapsed < 0.12) whip = Math.sin(Math.PI * clamp(elapsed / 0.12, 0, 1));
      if (T < 0.74) {
        const u = T / 0.74;
        th = (Math.PI / 2) * (0.18 * smooth01(u * 2.6) + 0.82 * u * u);
        buckle = Math.sin(Math.PI * Math.pow(u, 0.65)) * 0.94;
        flail = 0.22 * Math.sin(Math.PI * u);
      } else if (T < 1.0) {
        const u = (T - 0.74) / 0.26;
        th = Math.PI / 2 - 0.065 * Math.sin(Math.PI * u);
      } else {
        th = Math.PI / 2;
      }
      dip = 0.17 * buckle;
      const k0 = clamp(th / (Math.PI / 2), 0, 1);
      slide = slot.launchDist * smooth01(k0);
      boneK = smooth01(k0);
      settleK = smooth01(elapsed / (dur + 0.18));
    } else if (dc === DC_FLANK) {
      // Flank spin-fall (0.56 s): immediate twisted knee-buckle & torso spin into figure-4 settle
      const dur = 0.56 * cScale;
      const T = clamp(elapsed / dur, 0, 1.4);
      if (elapsed < 0.14) whip = 0.7 * Math.sin(Math.PI * clamp(elapsed / 0.14, 0, 1));
      if (T < 0.72) {
        const u = T / 0.72;
        th = (Math.PI / 2) * (0.15 * smooth01(u * 2.4) + 0.85 * u * u);
        buckle = 0.52 * Math.sin(Math.PI * Math.pow(u, 0.78));
        flail = 0.36 * Math.sin(Math.PI * u);
      } else if (T < 1.0) {
        const u = (T - 0.72) / 0.28;
        th = Math.PI / 2 - 0.09 * Math.sin(Math.PI * u);
      } else {
        th = Math.PI / 2;
      }
      const k0 = clamp(th / (Math.PI / 2), 0, 1);
      dip = 0.10 * buckle + 0.04 * Math.sin(Math.PI * k0);
      slide = slot.launchDist * smooth01(k0);
      boneK = smooth01(k0);
      settleK = smooth01(elapsed / (dur + 0.18));
    } else {
      // DC_STD (0.58 s): weighted asymmetric 2-beat tactical collapse with kinetic knee-buckle & arm flail
      const dur = 0.58 * cScale;
      const T = clamp(elapsed / dur, 0, 1.4);
      if (elapsed < 0.14) whip = 0.65 * Math.sin(Math.PI * clamp(elapsed / 0.14, 0, 1));
      if (T < 0.24) {
        const u = T / 0.24;
        th = 0.28 * smooth01(u);
        buckle = 0.62 * Math.sin(Math.PI * u * 0.65);
        flail = 0.38 * smooth01(u);
      } else if (T < 0.74) {
        const u = (T - 0.24) / 0.50;
        th = lerp(0.28, Math.PI / 2, u * u);
        buckle = 0.62 * Math.cos(Math.PI * u * 0.5);
        flail = 0.38 * Math.sin(Math.PI * (0.5 + 0.5 * u));
      } else if (T < 1.0) {
        const u = (T - 0.74) / 0.26;
        th = Math.PI / 2 - 0.095 * Math.sin(Math.PI * u);
      } else {
        th = Math.PI / 2;
      }
      const k0 = clamp(th / (Math.PI / 2), 0, 1);
      dip = 0.11 * buckle + 0.04 * Math.sin(Math.PI * k0);
      slide = slot.launchDist * smooth01(k0);
      boneK = smooth01(k0);
      settleK = smooth01(elapsed / (dur + 0.18));
    }

    if (slot.startTh > 0 && !slot.laidDown && dc !== DC_HE) {
      const midK = clamp(th / (Math.PI / 2), 0, 1);
      th = lerp(slot.startTh, Math.PI / 2, midK);
      // Smoothly ramp knees in so pelvis descends from mid-dive height with zero frame-0 pop
      const midBuckle = 0.78 * smooth01(elapsed / 0.025) * (1 - smooth01(elapsed / 0.34));
      if (midBuckle > buckle) buckle = midBuckle;
      dip = Math.max(dip, 0.24 * buckle);
    }
    if (elapsed > 3.8 || !slot.animate) slot.done = true;
    const k = clamp(th / (Math.PI / 2), 0, 1);
    const evPivRx = slot.startPivRx ? slot.startPivRx * (1 - smooth01(elapsed / 0.30)) : 0;
    const evTiltOff = slot.startTiltOff ? slot.startTiltOff * (1 - smooth01(elapsed / 0.22)) : 0;
    const thVisual = th + evTiltOff;
    const curFallAng = (slot.startTh > 0 && !slot.laidDown && dc !== DC_HE)
      ? slot.startFallAng + wrapPi(slot.fallAng - slot.startFallAng) * smooth01(elapsed / 0.28)
      : slot.fallAng;
    slot.yawGroup.rotation.y = -curFallAng;
    // Body twists as it falls toward a natural settled side (supine, prone, or 3/4 prone for backstab)
    const rel = wrapPi(slot.aim - curFallAng);
    const flat = (dc === DC_MELEE && slot.isBackstab)
      ? 0
      : (Math.abs(rel) > Math.PI / 2 ? Math.PI * Math.sign(rel || 1) : 0);
    const restCant = dc === DC_MELEE ? (slot.isBackstab ? 0.34 * flip : 0.22 * flip) : 0;
    const twistDelta = (dc === DC_FLANK || dc === DC_HE)
      ? wrapPi(flat - rel) + slot.spinSign * Math.PI
      : wrapPi(flat + restCant - rel);
    const bodyYawRest = -(rel + twistDelta);
    const fallProg = (slot.startTh > 0 && !slot.laidDown && dc !== DC_HE) ? smooth01(elapsed / 0.34) : k;
    const bodyYaw = (dc === DC_PRONE || slot.laidDown)
      ? 0
      : -(rel + twistDelta * smooth01(fallProg * 1.25));
    const faceUp = Math.cos(bodyYawRest) < 0 && dc !== DC_PRONE && !slot.laidDown;

    const effPivRx = pivRx + evPivRx;
    slot.body.rotation.set(0, bodyYaw, 0);
    slot.pivot.rotation.set(effPivRx, 0, -thVisual);
    slot.pivot.position.x = slide;
    const airDrop = slot.startLiftY > 0.001
      ? slot.startLiftY * Math.max(0, 1 - (elapsed / Math.sqrt(Math.max(0.05, 2 * slot.startLiftY / 9.81))) ** 2)
      : 0;
    const restDecay = 1 - smooth01((k - 0.60) / 0.40);
    const basePivY = ((slot.startTh > 0 && !slot.laidDown && dc !== DC_HE)
      ? 0.21 * smooth01(elapsed / 0.42) * restDecay - dip
      : 0.21 * k * restDecay - dip + launchY) + airDrop;
    slot.skin.visible = (slot.dismemberMask & 32) === 0;
    poseCorpseBones(slot, boneK, buckle, whip, flail, clutch, faceUp, settleK);

    // Two-point contact-plane settle pitch (applied on body.rotation.z with 'ZYX' so pivot.rotation.z stays -th!)
    const dm = slot.dismemberMask;
    if ((dm & 32) === 0) {
      const cY = Math.cos(bodyYaw);
      const sY = Math.sin(bodyYaw);
      const cX = Math.cos(effPivRx);
      const sX = Math.sin(effPivRx);
      const P = pose;
      const b = slot.bones;
      let dTh = 0;
      const tiltW = smooth01((k - 0.82) / 0.18) * settleK * (dc === DC_HE ? smooth01((elapsed - 0.74) / 0.16) : 1);
      if (tiltW > 0.001 && Math.abs(effPivRx) < 1e-4 && Math.abs(evTiltOff) < 1e-4) {
        const cT0 = Math.cos(th);
        const sT0 = Math.sin(th);
        // Zero-alloc lower/upper body contact hulls (max 9 lower, 10 upper points)
        const lx = _cLowX, lg = _cLowG, ux = _cUpX, ug = _cUpG;
        let nl = 0, nu = 0;
        let tp = b[B_PELVIS].position;
        nl = pushContactPoint(lx, lg, nl, cY, sY, cT0, sT0, 0.145, tp.x, tp.y, tp.z);
        if ((dm & 8) === 0) {
          tp = b[B_THIGH_L].position; nl = pushContactPoint(lx, lg, nl, cY, sY, cT0, sT0, 0.105, tp.x, tp.y, tp.z);
          tp = b[B_SHIN_L].position; nl = pushContactPoint(lx, lg, nl, cY, sY, cT0, sT0, 0.085, tp.x, tp.y, tp.z);
          tp = b[B_FOOT_L].position; nl = pushContactPoint(lx, lg, nl, cY, sY, cT0, sT0, 0.075, tp.x, tp.y, tp.z);
          nl = pushContactPoint(lx, lg, nl, cY, sY, cT0, sT0, 0.045, _corpseToes[0], _corpseToes[1], _corpseToes[2]);
        }
        if ((dm & 16) === 0) {
          tp = b[B_THIGH_R].position; nl = pushContactPoint(lx, lg, nl, cY, sY, cT0, sT0, 0.105, tp.x, tp.y, tp.z);
          tp = b[B_SHIN_R].position; nl = pushContactPoint(lx, lg, nl, cY, sY, cT0, sT0, 0.085, tp.x, tp.y, tp.z);
          tp = b[B_FOOT_R].position; nl = pushContactPoint(lx, lg, nl, cY, sY, cT0, sT0, 0.075, tp.x, tp.y, tp.z);
          nl = pushContactPoint(lx, lg, nl, cY, sY, cT0, sT0, 0.045, _corpseToes[3], _corpseToes[4], _corpseToes[5]);
        }
        tp = b[B_CHEST].position; nu = pushContactPoint(ux, ug, nu, cY, sY, cT0, sT0, 0.155, tp.x, tp.y, tp.z);
        if ((dm & 1) === 0) {
          tp = b[B_HEAD].position; nu = pushContactPoint(ux, ug, nu, cY, sY, cT0, sT0, 0.079, tp.x, tp.y, tp.z);
          nu = pushContactPoint(ux, ug, nu, cY, sY, cT0, sT0, 0.119, P.neck[0] + _frHead[3] * HEAD_C, P.neck[1] + _frHead[4] * HEAD_C, P.neck[2] + _frHead[5] * HEAD_C);
          nu = pushContactPoint(ux, ug, nu, cY, sY, cT0, sT0, 0.068, P.neck[0] + _frHead[3] * HEAD_TOP, P.neck[1] + _frHead[4] * HEAD_TOP, P.neck[2] + _frHead[5] * HEAD_TOP);
        }
        if ((dm & 2) === 0) {
          tp = b[B_UARM_L].position; nu = pushContactPoint(ux, ug, nu, cY, sY, cT0, sT0, 0.100, tp.x, tp.y, tp.z);
          tp = b[B_FARM_L].position; nu = pushContactPoint(ux, ug, nu, cY, sY, cT0, sT0, 0.075, tp.x, tp.y, tp.z);
          nu = pushContactPoint(ux, ug, nu, cY, sY, cT0, sT0, 0.065, _corpsePalms[0], _corpsePalms[1], _corpsePalms[2]);
        }
        if ((dm & 4) === 0) {
          tp = b[B_UARM_R].position; nu = pushContactPoint(ux, ug, nu, cY, sY, cT0, sT0, 0.100, tp.x, tp.y, tp.z);
          tp = b[B_FARM_R].position; nu = pushContactPoint(ux, ug, nu, cY, sY, cT0, sT0, 0.075, tp.x, tp.y, tp.z);
          nu = pushContactPoint(ux, ug, nu, cY, sY, cT0, sT0, 0.065, _corpsePalms[3], _corpsePalms[4], _corpsePalms[5]);
        }
        if (nl > 0 && nu > 0) {
          let iL = 0;
          for (let i = 1; i < nl; i++) if (lg[i] < lg[iL]) iL = i;
          let slope = 0;
          let bestS = 1e9;
          for (let j = 0; j < nu; j++) {
            const dx = ux[j] - lx[iL];
            if (dx > 0.12) {
              const s = (ug[j] - lg[iL]) / dx;
              if (s < bestS) bestS = s;
            }
          }
          if (bestS < 1e8) {
            slope = bestS;
            let iL2 = 0;
            let bestG = lg[0] - slope * lx[0];
            for (let i = 1; i < nl; i++) {
              const gv = lg[i] - slope * lx[i];
              if (gv < bestG) { bestG = gv; iL2 = i; }
            }
            if (iL2 !== iL) {
              bestS = 1e9;
              for (let j = 0; j < nu; j++) {
                const dx = ux[j] - lx[iL2];
                if (dx > 0.12) {
                  const s = (ug[j] - lg[iL2]) / dx;
                  if (s < bestS) bestS = s;
                }
              }
              if (bestS < 1e8) slope = bestS;
            }
          }
          dTh = clamp(slope, -0.26, 0.26) * tiltW;
          slot.body.rotation.set(0, bodyYaw, -dTh);
        }
      }
      const cT = Math.cos(thVisual + dTh);
      const sT = Math.sin(thVisual + dTh);
      const uBx = BODY_SCALE * (-cY * sT * cX + sY * sX);
      const uBy = BODY_SCALE * (cT * cX);
      const uBz = BODY_SCALE * (-sY * sT * cX - cY * sX);
      let maxDef = -1e9;
      let bp = b[B_PELVIS].position;
      maxDef = floorDeficit(maxDef, 0.145, basePivY, uBx, uBy, uBz, bp.x, bp.y, bp.z);
      bp = b[B_CHEST].position;
      maxDef = floorDeficit(maxDef, 0.155, basePivY, uBx, uBy, uBz, bp.x, bp.y, bp.z);
      if ((dm & 1) === 0) {
        bp = b[B_HEAD].position;
        maxDef = floorDeficit(maxDef, 0.079, basePivY, uBx, uBy, uBz, bp.x, bp.y, bp.z);
        maxDef = floorDeficit(
          maxDef, 0.119, basePivY, uBx, uBy, uBz,
          P.neck[0] + _frHead[3] * HEAD_C, P.neck[1] + _frHead[4] * HEAD_C, P.neck[2] + _frHead[5] * HEAD_C,
        );
        maxDef = floorDeficit(
          maxDef, 0.068, basePivY, uBx, uBy, uBz,
          P.neck[0] + _frHead[3] * HEAD_TOP, P.neck[1] + _frHead[4] * HEAD_TOP, P.neck[2] + _frHead[5] * HEAD_TOP,
        );
      }
      if ((dm & 2) === 0) {
        bp = b[B_UARM_L].position;
        maxDef = floorDeficit(maxDef, 0.100, basePivY, uBx, uBy, uBz, bp.x, bp.y, bp.z);
        bp = b[B_FARM_L].position;
        maxDef = floorDeficit(maxDef, 0.075, basePivY, uBx, uBy, uBz, bp.x, bp.y, bp.z);
        maxDef = floorDeficit(maxDef, 0.065, basePivY, uBx, uBy, uBz, _corpsePalms[0], _corpsePalms[1], _corpsePalms[2]);
      }
      if ((dm & 4) === 0) {
        bp = b[B_UARM_R].position;
        maxDef = floorDeficit(maxDef, 0.100, basePivY, uBx, uBy, uBz, bp.x, bp.y, bp.z);
        bp = b[B_FARM_R].position;
        maxDef = floorDeficit(maxDef, 0.075, basePivY, uBx, uBy, uBz, bp.x, bp.y, bp.z);
        maxDef = floorDeficit(maxDef, 0.065, basePivY, uBx, uBy, uBz, _corpsePalms[3], _corpsePalms[4], _corpsePalms[5]);
      }
      if ((dm & 8) === 0) {
        bp = b[B_THIGH_L].position;
        maxDef = floorDeficit(maxDef, 0.105, basePivY, uBx, uBy, uBz, bp.x, bp.y, bp.z);
        bp = b[B_SHIN_L].position;
        maxDef = floorDeficit(maxDef, 0.085, basePivY, uBx, uBy, uBz, bp.x, bp.y, bp.z);
        bp = b[B_FOOT_L].position;
        maxDef = floorDeficit(maxDef, 0.075, basePivY, uBx, uBy, uBz, bp.x, bp.y, bp.z);
        maxDef = floorDeficit(maxDef, 0.045, basePivY, uBx, uBy, uBz, _corpseToes[0], _corpseToes[1], _corpseToes[2]);
      }
      if ((dm & 16) === 0) {
        bp = b[B_THIGH_R].position;
        maxDef = floorDeficit(maxDef, 0.105, basePivY, uBx, uBy, uBz, bp.x, bp.y, bp.z);
        bp = b[B_SHIN_R].position;
        maxDef = floorDeficit(maxDef, 0.085, basePivY, uBx, uBy, uBz, bp.x, bp.y, bp.z);
        bp = b[B_FOOT_R].position;
        maxDef = floorDeficit(maxDef, 0.075, basePivY, uBx, uBy, uBz, bp.x, bp.y, bp.z);
        maxDef = floorDeficit(maxDef, 0.045, basePivY, uBx, uBy, uBz, _corpseToes[3], _corpseToes[4], _corpseToes[5]);
      }
      const floorLift = 0.5 * (maxDef + Math.sqrt(maxDef * maxDef + 0.000064));
      slot.pivot.position.y = basePivY + floorLift;
    } else {
      slot.pivot.position.y = basePivY;
    }

    // Position the organic blood pool under the resting torso with its trail extending back behind the corpse
    const ca = Math.cos(slot.fallAng);
    const sa = Math.sin(slot.fallAng);
    const torsoOff = slot.laidDown ? slot.backOff : ((dm & 32) ? 0.18 : (slide + 0.78));
    slot.stain.position.set(ca * torsoOff, 0.048, sa * torsoOff);
    slot.stainU.uDir.value.set(ca, sa);
    slot.stainU.uStyle.value = slot.variant;
    slot.stainU.uTrail.value = slot.variant === 3
      ? clamp(0.85 + slide * 0.75, 0.85, 1.95)
      : (dc === DC_SG
        ? clamp(1.05 + slide * 0.95, 1.05, 2.0)
        : (slot.laidDown ? 0.55 : clamp(0.82 + slide * 0.9, 0.82, 1.35)));
    const seepStart = slot.variant === 3 ? 0.12 : 0.22;
    const seepSpan = slot.variant === 3 ? 2.4 : 3.2;
    slot.stainU.uA.value = slot.animate ? clamp((elapsed - seepStart) / seepSpan, 0, 1) : 1;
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
      slot.startTh = 0;
      slot.startLiftY = 0;
      slot.startPivRx = 0;
      slot.startTiltOff = 0;
      slot.startCrouch = 0;
      slot.backOff = 0;
      slot.group.position.set(x, 0, y);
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
      slot.launchDist = (slot.dismemberMask & 32)
        ? 0
        : safeSlideDist(x, y, blastAng, 0.85 + power * 1.35);
      slot.launchH = (slot.dismemberMask & 32) ? 0 : (0.55 + power * 0.85);
      slot.helmetPop = Boolean(slot.animate && m.helmet && (slot.dismemberMask & 1) === 0);
      if (slot.helmetPop) {
        slot.skin.geometry = bodyGeom(t, role, false, Boolean(m.backShield));
        if (slot.skinGlass) {
          const vg = visorGeom(t, role, false);
          if (vg) { slot.skinGlass.geometry = vg; slot.skinGlass.visible = true; } else { slot.skinGlass.visible = false; }
        }
      }
      computeCorpseVel(slot, m);
      syncCorpseInfo(slot, t, role, slot.helmetPop ? false : slot.info.helmet);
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
    if (!Number.isNaN(a) && !slot.laidDown && slot.startTh <= 0) slot.fallAng = a;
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
    // If dying with a solid wall directly behind the fall line, deflect along the clearest corridor
    // so the fallen upper body and head do not clip into concrete (including mid-dive deaths).
    if (!slot.laidDown) {
      slot.fallAng = findClearFallAng(x, y, slot.fallAng, slot.spinSign);
    }

    slot.isHeadshot = isHeadshot;
    slot.isBackstab = isBackstab;
    slot.killWeapon = _killEv.isHe
      ? 5
      : (resolvedWeapon >= 0 ? resolvedWeapon : (isMelee ? 4 : -1));
    slot.launchH = 0;

    // Full fallen body reach (~1.90 m from feet pivot to top of helmet + wall margin) for non-HE slides
    const BODY_WALL_REACH = 1.90;
    if (slot.laidDown) {
      slot.dc = DC_PRONE;
      slot.variant = isHeadshot ? 1 : 0;
      slot.launchDist = 0;
    } else if (isMelee) {
      slot.dc = DC_MELEE;
      slot.variant = 2;
      slot.launchDist = safeSlideDist(x, y, slot.fallAng, isBackstab ? 0.22 : 0.14, BODY_WALL_REACH);
    } else if (resolvedWeapon === 0) {
      slot.dc = DC_SG;
      slot.variant = 0;
      const sgPower = clamp(1.35 - slot.hitDist / 10, 0.48, 1.25);
      slot.launchDist = safeSlideDist(x, y, slot.fallAng, 0.42 + 0.58 * sgPower, BODY_WALL_REACH);
      slot.launchH = 0.08 + 0.10 * sgPower;
    } else if (resolvedWeapon === 2) {
      slot.dc = DC_DMR;
      slot.variant = 1;
      slot.launchDist = safeSlideDist(x, y, slot.fallAng, 0.09 + 0.03 * ((slot.seed & 15) / 15), BODY_WALL_REACH);
    } else if (isHeadshot) {
      slot.dc = DC_HEADSHOT;
      slot.variant = 1;
      slot.launchDist = safeSlideDist(x, y, slot.fallAng, 0.10, BODY_WALL_REACH);
    } else if (_hit.kind === 4 || _killEv.isFlank || (absRel > 0.85 && absRel < 2.3)) {
      slot.dc = DC_FLANK;
      slot.variant = 2;
      slot.launchDist = safeSlideDist(x, y, slot.fallAng, 0.24, BODY_WALL_REACH);
    } else {
      slot.dc = DC_STD;
      slot.variant = 0;
      slot.launchDist = safeSlideDist(x, y, slot.fallAng, 0.18, BODY_WALL_REACH);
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
      slot.skin.geometry = bodyGeom(t, role, false, Boolean(m.backShield));
      if (slot.skinGlass) {
        const vg = visorGeom(t, role, false);
        if (vg) { slot.skinGlass.geometry = vg; slot.skinGlass.visible = true; } else { slot.skinGlass.visible = false; }
      }
    }
    computeCorpseVel(slot, m);
    syncCorpseInfo(slot, t, role, slot.helmetPop ? false : slot.info.helmet);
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
      slot.laidDown = false;
      slot.startTh = 0;
      slot.startLiftY = 0;
      slot.startPivRx = 0;
      slot.startTiltOff = 0;
      slot.startFallAng = 0;
      slot.startCrouch = 0;
      slot.pendingDir = false;
      slot.isBackstab = false;
      slot.isHeadshot = false;
      slot.killWeapon = -1;
      slot.pivot.rotation.set(0, 0, 0);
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
        slot.startTh = 0;
        slot.startLiftY = 0;
        slot.startPivRx = 0;
        slot.startTiltOff = 0;
        slot.startFallAng = 0;
        slot.startCrouch = 0;
        slot.pendingDir = false;
        slot.isBackstab = false;
        slot.isHeadshot = false;
        slot.killWeapon = -1;
        slot.pivot.rotation.set(0, 0, 0);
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
