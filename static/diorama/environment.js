/**
 * Environment of the 2.5D diorama: everything that does not move.
 *
 *   - the lighting rig (ONE warm key light along SUN_DIR, cool sky / warm ground
 *     hemisphere, neutral fills) and the operator-only real-time shadow map;
 *   - the static map: baked floor, merged wall mesh, door leaves, cover props;
 *   - the object on the table: engraved frame, bevelled plinth, table surface;
 *   - the two bomb sites (beacon, progress arcs, countdown label);
 *   - dust motes (one draw call, medium/high tiers only).
 *
 * Walls and cover never cast real-time shadows: their shadows and ambient
 * occlusion are baked into the floor texture and vertex colours from the same
 * SUN_DIR, which is also why the 'low' tier (no shadow map, no post) keeps the look.
 *
 * diorama3d.js owns the frame loop; it calls build() from setMap(), clear() from
 * clearStaticMapMeshes(), syncDoors() on breaches and update() / updateSite() per frame.
 */
import * as THREE from '../vendor/three.module.min.js';
import { PALETTE, SUN_DIR, HDR, setOverlay, makeRng } from './common.js?v=25';
import {
  TILE_DOOR, THIN_H, LOW_H, WALL_H,
  buildTileField, makeSunSampler, bakeFloor, createFloorDetailMaps,
  valueNoiseCanvas, cssHex, parseHexInt,
} from './env_bake.js?v=29';
import {
  GeoBuilder, buildWallGeometry, buildThinCoverGeometry, buildLowCoverGeometry, doorIsHorizontal,
  findDoorPairs, PAIRED_DOOR_LEAF_SX, PAIRED_DOOR_LEAF_SHIFT,
  createBoardConcreteTexture, createPlainConcreteTexture, createPlywoodTexture, createDoorLeafTexture,
  createDoorLeafGeometry, createStyleTextures,
} from './env_walls.js?v=33';
import { createFacade } from './env_facade.js?v=2';
import { bakeRoofCanvas, createRoofs, roofFamily } from './env_roofs.js?v=4';
import { createYardGrain, GROUNDS, paintYard } from './env_floor.js?v=4';

const POLICY_HZ = 20;
const FRAME_W = 1.6; // flat engraved rim around the map
const FRAME_BEVEL = 0.32;
const PLINTH_H = 1.5;
const ARC_SEGMENTS = 48;

export const DOOR_BREACH_DURATION_S = 0.78;
const DOOR_FALLEN_Y = 0.085;
const _evalDoorDummy = new THREE.Object3D();

/**
 * Pure stateless pose evaluator for a door leaf along its 3-beat breach trajectory.
 * Writes position, rotation (temporarily YXZ, restored to XYZ), and scale into outDummy,
 * updates its local matrix, and returns outDummy.
 */
export function evalDoorPose(rec, t, outDummy = _evalDoorDummy) {
  const hh = (WALL_H - 0.24) * 0.5;
  const sx = rec.sx ?? 1;
  const clampedT = t <= 0 ? 0 : t >= DOOR_BREACH_DURATION_S ? DOOR_BREACH_DURATION_S : t;
  let fwd = 0;
  let lat = 0;
  let y = hh;
  let pitch = 0;
  let yaw = rec.baseYaw;
  let roll = 0;

  if (clampedT > 0) {
    if (clampedT <= 0.10) {
      // Beat 1: Latch Snap & Hinge-Shear Whip
      const s = clampedT / 0.10;
      const s2 = s * s;
      fwd = rec.breachFwd * 0.10 * s2;
      lat = rec.breachLat * 0.08 * s2;
      y = hh;
      pitch = rec.pitchSign * (Math.PI * 0.5) * 0.14 * s2;
      yaw = rec.baseYaw + rec.breachYawDelta * 0.28 * s2;
      roll = 0.08 * rec.tauY * rec.pitchSign * s;
    } else if (clampedT <= 0.48) {
      // Beat 2: Ballistic Kick & Pitch-Over
      const u = (clampedT - 0.10) / 0.38;
      fwd = rec.breachFwd * (0.10 + 0.78 * (1 - Math.pow(1 - u, 1.85)));
      lat = rec.breachLat * (0.08 + 0.80 * (1 - Math.pow(1 - u, 1.6)));
      y = hh * (1 - u) + DOOR_FALLEN_Y * u + 0.34 * u * (1 - u);
      pitch = rec.pitchSign * (Math.PI * 0.5) * (0.14 + 0.86 * (1 - Math.pow(1 - u, 2.1)));
      yaw = rec.baseYaw + rec.breachYawDelta * (0.28 + 0.57 * (1 - Math.pow(1 - u, 1.7)));
      roll = 0.08 * rec.tauY * rec.pitchSign * (1 - u);
    } else {
      // Beat 3: Slab Slap-Bounce & Skid Settle
      const v = clampedT >= DOOR_BREACH_DURATION_S ? 1 : (clampedT - 0.48) / 0.30;
      const settle = 1 - (1 - v) * (1 - v);
      fwd = rec.breachFwd * (0.88 + 0.12 * settle);
      lat = rec.breachLat * (0.88 + 0.12 * settle);
      yaw = rec.baseYaw + rec.breachYawDelta * (0.85 + 0.15 * settle);
      roll = 0;
      if (v >= 1) {
        y = DOOR_FALLEN_Y;
        pitch = rec.pitchSign * (Math.PI * 0.5);
      } else if (v < 0.58) {
        const b1 = v / 0.58;
        const sb1 = Math.sin(Math.PI * b1);
        y = DOOR_FALLEN_Y + 0.068 * sb1;
        pitch = rec.pitchSign * (Math.PI * 0.5 - 0.09 * sb1);
      } else {
        const b2 = (v - 0.58) / 0.42;
        const sb2 = Math.sin(Math.PI * b2);
        y = DOOR_FALLEN_Y + 0.016 * sb2;
        pitch = rec.pitchSign * (Math.PI * 0.5 - 0.022 * sb2);
      }
    }
  }

  outDummy.position.set(
    rec.baseX + rec.nx * fwd + rec.hx * lat,
    y,
    rec.baseZ + rec.nz * fwd + rec.hz * lat,
  );
  outDummy.rotation.order = 'YXZ';
  outDummy.rotation.set(pitch, yaw, roll);
  outDummy.scale.set(sx, 1, 1);
  outDummy.updateMatrix();
  outDummy.rotation.order = 'XYZ';
  return outDummy;
}

const _tmpM4 = new THREE.Matrix4();
const _tmpQ = new THREE.Quaternion();
const _tmpE = new THREE.Euler();
const _tmpP = new THREE.Vector3();
const _tmpS = new THREE.Vector3();
const _tmpCol = new THREE.Color();
const _upAxis = new THREE.Vector3(0, 1, 0);

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Merge primitive parts into one indexed BufferGeometry with position, normal, color and glow. */
function bakeSiteProp(parts) {
  let n = 0;
  let ni = 0;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    _tmpE.set(p.rx || 0, p.ry || 0, p.rz || 0);
    _tmpQ.setFromEuler(_tmpE);
    _tmpP.set(p.px || 0, p.py || 0, p.pz || 0);
    _tmpS.set(p.sx ?? 1, p.sy ?? 1, p.sz ?? 1);
    _tmpM4.compose(_tmpP, _tmpQ, _tmpS);
    p.g.applyMatrix4(_tmpM4);
    const pa = p.g.attributes.position;
    const ia = p.g.index;
    n += pa.count;
    ni += ia ? ia.count : pa.count;
  }
  const index = n > 65535 ? new Uint32Array(ni) : new Uint16Array(ni);
  const pos = new Float32Array(n * 3);
  const nor = new Float32Array(n * 3);
  const col = new Float32Array(n * 3);
  const glow = new Float32Array(n);
  let o = 0;
  let io = 0;
  for (let i = 0; i < parts.length; i++) {
    const { g, hex, glow: gl = 0 } = parts[i];
    const pa = g.attributes.position;
    const na = g.attributes.normal;
    _tmpCol.setHex(hex);
    for (let v = 0; v < pa.count; v++) {
      const vo = (o + v) * 3;
      pos[vo] = pa.getX(v);
      pos[vo + 1] = pa.getY(v);
      pos[vo + 2] = pa.getZ(v);
      nor[vo] = na.getX(v);
      nor[vo + 1] = na.getY(v);
      nor[vo + 2] = na.getZ(v);
      col[vo] = _tmpCol.r;
      col[vo + 1] = _tmpCol.g;
      col[vo + 2] = _tmpCol.b;
      glow[o + v] = gl;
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
  out.computeBoundingSphere();
  return out;
}

function pushPropTube(parts, ax, ay, az, bx, by, bz, rTop, rBot, hex, radialSegs = 5, openEnded = false) {
  _tmpP.set(bx - ax, by - ay, bz - az);
  const len = _tmpP.length();
  _tmpP.divideScalar(len || 1);
  _tmpQ.setFromUnitVectors(_upAxis, _tmpP);
  _tmpE.setFromQuaternion(_tmpQ);
  parts.push({
    g: new THREE.CylinderGeometry(rTop, rBot, len, radialSegs, 1, openEnded),
    hex,
    glow: 0,
    px: (ax + bx) * 0.5,
    py: (ay + by) * 0.5,
    pz: (az + bz) * 0.5,
    rx: _tmpE.x,
    ry: _tmpE.y,
    rz: _tmpE.z,
  });
}

function envChamferBox(w, h, d, bevel = 0.008, bevelSegs = 1) {
  const b = Math.min(bevel, w * 0.35, h * 0.35, d * 0.35);
  const iw = Math.max(0.001, w - b * 2);
  const ih = Math.max(0.001, h - b * 2);
  const id = Math.max(0.001, d - b * 2);
  const hw = iw * 0.5;
  const hh = ih * 0.5;
  const sh = new THREE.Shape();
  sh.moveTo(-hw, -hh); sh.lineTo(hw, -hh); sh.lineTo(hw, hh); sh.lineTo(-hw, hh); sh.closePath();
  const g = new THREE.ExtrudeGeometry(sh, { depth: id, bevelEnabled: true, bevelThickness: b, bevelSize: b, bevelSegments: bevelSegs, curveSegments: 1 });
  g.translate(0, 0, -id * 0.5);
  return g;
}
function envTubeArc(pts, r, tubSegs = 12, radSegs = 8) {
  return new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts.map((p) => new THREE.Vector3(p[0], p[1], p[2]))), tubSegs, r, radSegs, false);
}

export function buildC4PropGeometry() {
  const parts = [
    // Matte charcoal ballistic satchel tray, side reinforcement rails & folded steel carry bail
    { g: envChamferBox(0.56, 0.052, 0.40, 0.009, 1), hex: 0x1e2228, py: 0.025 },
    { g: envChamferBox(0.036, 0.050, 0.40, 0.006), hex: 0x16191e, px: -0.266, py: 0.056 },
    { g: envChamferBox(0.036, 0.050, 0.40, 0.006), hex: 0x16191e, px: 0.266, py: 0.056 },
    { g: envTubeArc([[-0.112, 0.036, 0.195], [-0.112, 0.036, 0.228], [0.112, 0.036, 0.228], [0.112, 0.036, 0.195]], 0.009, 12, 7), hex: 0x4b5461 },
    // Two waxed olive-drab M112 C4 explosive bricks wrapped with silver-grey woven duct tape!
    { g: envChamferBox(0.22, 0.112, 0.32, 0.014, 1), hex: 0x565c42, px: -0.125, py: 0.105 },
    { g: envChamferBox(0.22, 0.112, 0.32, 0.014, 1), hex: 0x565c42, px: 0.125, py: 0.105 },
    { g: envChamferBox(0.506, 0.132, 0.048, 0.005), hex: 0x626973, py: 0.106, pz: 0.095 },
    { g: envChamferBox(0.506, 0.132, 0.048, 0.005), hex: 0x626973, py: 0.106, pz: -0.095 },
    { g: envChamferBox(0.040, 0.128, 0.340, 0.005), hex: 0x1a1e23, py: 0.105 },
    // Angled matte gunmetal keypad housing, recessed dark backlit LCD bezel, subtle green timer glow & tactile keys
    { g: envChamferBox(0.26, 0.062, 0.20, 0.009, 1), hex: 0x2c323a, px: -0.02, py: 0.186, pz: 0.015, rx: 0.24 },
    { g: envChamferBox(0.194, 0.018, 0.080, 0.003), hex: 0x111518, px: -0.02, py: 0.222, pz: -0.026, rx: 0.24 },
    { g: envChamferBox(0.162, 0.012, 0.042, 0.002), hex: 0x86efac, glow: 0.45, px: -0.02, py: 0.228, pz: -0.024, rx: 0.24 },
    { g: envChamferBox(0.184, 0.014, 0.058, 0.003), hex: 0x1e2228, px: -0.02, py: 0.206, pz: 0.048, rx: 0.24 },
    ...[0, 1, 2, 3].map((k) => ({
      g: envChamferBox(0.028, 0.010, 0.018, 0.002), hex: 0x5c6672, px: -0.078 + k * 0.040, py: 0.214, pz: 0.056, rx: 0.24,
    })),
    // Side Li-ion battery pack w/ retaining straps
    { g: envChamferBox(0.094, 0.046, 0.128, 0.008), hex: 0x252a31, px: 0.185, py: 0.175, pz: 0.065 },
    { g: envChamferBox(0.102, 0.050, 0.016, 0.003), hex: 0x6f7987, px: 0.185, py: 0.176, pz: 0.032 },
    { g: envChamferBox(0.102, 0.050, 0.016, 0.003), hex: 0x6f7987, px: 0.185, py: 0.176, pz: 0.098 },
    // Brass blasting-cap crimp collars seated into brick tops
    { g: new THREE.CylinderGeometry(0.018, 0.022, 0.028, 10, 1, true), hex: 0xb89038, px: -0.125, py: 0.171, pz: -0.105 },
    { g: new THREE.CylinderGeometry(0.018, 0.022, 0.028, 10, 1, true), hex: 0xb89038, px: 0.125, py: 0.171, pz: -0.105 },
    { g: envChamferBox(0.052, 0.038, 0.052, 0.007), hex: 0x1c2026, px: -0.20, py: 0.175, pz: -0.12 },
    // Low-profile armored status LED dome (white vertex color tinted dynamically by uGlowCol)
    { g: new THREE.CylinderGeometry(0.044, 0.052, 0.032, 14, 1, true), hex: 0x1a1e24, px: 0.155, py: 0.176, pz: -0.085 },
    { g: new THREE.SphereGeometry(0.044, 14, 8, 0, Math.PI * 2, 0, Math.PI * 0.5), hex: 0xffffff, glow: 0.85, px: 0.155, py: 0.192, pz: -0.085 },
    // Red & yellow blasting-cap wire leads + flexible whip antenna
    { g: envTubeArc([[-0.125, 0.174, -0.105], [-0.104, 0.218, -0.112], [-0.095, 0.250, -0.096], [-0.082, 0.204, -0.072]], 0.0085, 12, 7), hex: 0x99242d },
    { g: envTubeArc([[0.125, 0.174, -0.105], [0.104, 0.218, -0.112], [0.082, 0.248, -0.096], [0.056, 0.204, -0.072]], 0.0085, 12, 7), hex: 0xb8962e },
    { g: envTubeArc([[-0.20, 0.19, -0.12], [-0.215, 0.34, -0.125], [-0.275, 0.44, -0.145]], 0.0075, 10, 7), hex: 0x3b424c },
  ];
  return bakeSiteProp(parts);
}

export function buildDefusePropGeometry() {
  const parts = [
    // Rugged matte charcoal-graphite Pelican 1170 EOD relay case with reinforced corner ribs, latches & handle (NO Fisher-Price cyan box!)
    { g: envChamferBox(0.36, 0.122, 0.26, 0.014, 1), hex: 0x20262e, py: 0.06 },
    { g: envChamferBox(0.33, 0.032, 0.23, 0.008), hex: 0x171c22, py: 0.135, pz: -0.005 },
    { g: envChamferBox(0.028, 0.134, 0.270, 0.007), hex: 0x303945, px: -0.184, py: 0.066 },
    { g: envChamferBox(0.028, 0.134, 0.270, 0.007), hex: 0x303945, px: 0.184, py: 0.066 },
    // Subtle anodized CT azure accent latches & front ID badge
    { g: envChamferBox(0.044, 0.060, 0.022, 0.004), hex: 0x2278b0, px: -0.115, py: 0.095, pz: 0.132 },
    { g: envChamferBox(0.044, 0.060, 0.022, 0.004), hex: 0x2278b0, px: 0.115, py: 0.095, pz: 0.132 },
    { g: envTubeArc([[-0.078, 0.055, 0.128], [-0.078, 0.055, 0.158], [0.078, 0.055, 0.158], [0.078, 0.055, 0.128]], 0.010, 12, 7), hex: 0x181c22 },
    // Angled ruggedized EOD diagnostic screen housing & dim-glowing cyan telemetry screen
    { g: envChamferBox(0.242, 0.030, 0.148, 0.006), hex: 0x13181e, px: -0.025, py: 0.166, pz: -0.005, rx: 0.30 },
    { g: envChamferBox(0.20, 0.012, 0.105, 0.002), hex: 0x38bdf8, glow: 0.55, px: -0.025, py: 0.181, pz: -0.003, rx: 0.30 },
    // Blinking sync LED + machined steel bezel
    { g: new THREE.CylinderGeometry(0.030, 0.038, 0.022, 12, 1, true), hex: 0x161b22, px: 0.125, py: 0.16, pz: -0.06 },
    { g: new THREE.SphereGeometry(0.030, 12, 8, 0, Math.PI * 2, 0, Math.PI * 0.5), hex: 0xffffff, glow: 0.85, px: 0.125, py: 0.17, pz: -0.06 },
    { g: envChamferBox(0.058, 0.018, 0.070, 0.004), hex: 0x4b5563, px: 0.12, py: 0.156, pz: 0.045 },
    { g: new THREE.CylinderGeometry(0.006, 0.006, 0.028, 8), hex: 0x9aa4b2, px: 0.12, py: 0.172, pz: 0.030, rx: -0.25 },
    { g: new THREE.CylinderGeometry(0.006, 0.006, 0.028, 8), hex: 0x9aa4b2, px: 0.12, py: 0.172, pz: 0.060, rx: 0.22 },
    { g: new THREE.CylinderGeometry(0.014, 0.018, 0.022, 10, 1, true), hex: 0x2c3440, px: -0.145, py: 0.160, pz: -0.10 },
    { g: new THREE.CylinderGeometry(0.007, 0.011, 0.115, 10, 1, false), hex: 0x5c6672, px: -0.145, py: 0.224, pz: -0.10 },
    { g: new THREE.CylinderGeometry(0.022, 0.028, 0.036, 10, 1, true), hex: 0x2c3440, px: 0.185, py: 0.098, pz: 0.032, rz: -Math.PI * 0.5 },
    // Sculpted diagnostic alligator pincer clamp
    { g: envChamferBox(0.056, 0.042, 0.056, 0.007), hex: 0x3a424d, px: 0.585, py: 0.10, pz: 0.105 },
    { g: envChamferBox(0.058, 0.014, 0.036, 0.003), hex: 0x8c96a4, px: 0.624, py: 0.114, pz: 0.105, rz: -0.26 },
    { g: envChamferBox(0.058, 0.014, 0.036, 0.003), hex: 0x8c96a4, px: 0.624, py: 0.086, pz: 0.105, rz: 0.26 },
    { g: envChamferBox(0.022, 0.012, 0.022, 0.002), hex: 0x7dd3fc, glow: 0.65, px: 0.585, py: 0.125, pz: 0.105 },
    { g: envTubeArc([[0.18, 0.095, 0.03], [0.38, 0.220, 0.07], [0.58, 0.105, 0.105]], 0.016, 14, 8), hex: 0x181c22 },
    { g: envTubeArc([[0.185, 0.082, 0.042], [0.38, 0.168, 0.082], [0.562, 0.094, 0.105]], 0.009, 12, 7), hex: 0x2278b0 },
  ];
  return bakeSiteProp(parts);
}

/** Armored bomb-site relay pedestal built from y=0 with smooth roll-cage arches and glowing LED fins. */
export function buildBeaconBaseGeometry() {
  const parts = [];
  const octYaw = Math.PI / 16;

  // 1. Smooth chamfered 16-seg dark gunmetal bolted plinth (r=0.44->0.39, h=0.10).
  parts.push({
    g: new THREE.CylinderGeometry(0.39, 0.44, 0.10, 16, 1, true),
    hex: 0x2b313a, py: 0.05, ry: octYaw,
  });
  const plinthCap = new THREE.CircleGeometry(0.39, 16);
  plinthCap.rotateX(-Math.PI / 2);
  parts.push({ g: plinthCap, hex: 0x353d48, py: 0.10, ry: octYaw });

  // 8 outer perimeter beveled forged steel anchor lugs seated flush around the plinth.
  for (let k = 0; k < 8; k++) {
    const ang = (k * Math.PI) / 4;
    const lug = envChamferBox(0.088, 0.066, 0.084, 0.009);
    lug.rotateY(ang);
    parts.push({
      g: lug, hex: 0x464e5b,
      px: Math.sin(ang) * 0.41, py: 0.033, pz: Math.cos(ang) * 0.41,
    });
  }

  // 2. Stepped armored emitter collar (16-seg) + sloped inner lens socket bevel ring.
  parts.push({
    g: new THREE.CylinderGeometry(0.27, 0.31, 0.075, 16, 1, true),
    hex: 0x222830, py: 0.1375, ry: octYaw,
  });
  parts.push({
    g: new THREE.CylinderGeometry(0.212, 0.27, 0.018, 16, 1, true),
    hex: 0x171b22, py: 0.184, ry: octYaw,
  });

  // 3. Four smooth curved steel protective roll-cage arches meeting a smooth top tie-ring.
  const rBase = 0.305, yBase = 0.145;
  const rMid = 0.262, yMid = 0.295;
  const rTop = 0.140, yTop = 0.368;
  for (let k = 0; k < 4; k++) {
    const ang = Math.PI / 4 + (k * Math.PI) / 2;
    const sx = Math.sin(ang), cz = Math.cos(ang);
    parts.push({
      g: envTubeArc([[sx * rBase, yBase, cz * rBase], [sx * rMid, yMid, cz * rMid], [sx * rTop, yTop, cz * rTop]], 0.016, 12, 8),
      hex: 0x4e5764,
    });
  }
  const tieRing = new THREE.TorusGeometry(rTop, 0.016, 7, 20);
  tieRing.rotateX(Math.PI / 2);
  parts.push({ g: tieRing, hex: 0x4e5764, py: yTop });

  // 4. Four angled beveled side status indicator fin brackets with glowing LED chips.
  const finTilt = 0.42;
  const finR = 0.325;
  const finY = 0.125;
  for (let k = 0; k < 4; k++) {
    const ang = (k * Math.PI) / 2;
    const px = Math.sin(ang) * finR;
    const pz = Math.cos(ang) * finR;
    const fin = envChamferBox(0.095, 0.034, 0.068, 0.006);
    fin.rotateX(finTilt);
    fin.rotateY(ang);
    parts.push({ g: fin, hex: 0x454d5a, px, py: finY, pz });

    const led = new THREE.PlaneGeometry(0.066, 0.028);
    led.rotateX(-Math.PI / 2);
    led.translate(0, 0.019, 0);
    led.rotateX(finTilt);
    led.rotateY(ang);
    parts.push({ g: led, hex: 0xffffff, glow: 0.9, px, py: finY, pz });
  }

  // 5. Two smooth curved armored power-conduit elbows with hex floor flanges at WNW/ENE.
  for (let side = -1; side <= 1; side += 2) {
    const ang = side * 0.62 * Math.PI;
    const sx = Math.sin(ang);
    const cz = Math.cos(ang);
    parts.push({
      g: envTubeArc([[sx * 0.39, 0.074, cz * 0.39], [sx * 0.505, 0.088, cz * 0.505], [sx * 0.54, 0.016, cz * 0.54]], 0.025, 12, 8),
      hex: 0x454e5a,
    });
    parts.push({
      g: new THREE.CylinderGeometry(0.044, 0.052, 0.022, 12),
      hex: 0x343a44, px: sx * 0.54, py: 0.011, pz: cz * 0.54, ry: ang,
    });
    parts.push({
      g: new THREE.CylinderGeometry(0.030, 0.034, 0.016, 12, 1, true),
      hex: 0x6c7686, px: sx * 0.54, py: 0.028, pz: cz * 0.54, ry: ang,
    });
  }

  // 6. Twin asymmetric steel transponder antennas at NW/NE collar lugs.
  for (let side = -1; side <= 1; side += 2) {
    const ang = side * 0.78 * Math.PI;
    const sx = Math.sin(ang);
    const cz = Math.cos(ang);
    const tipY = side < 0 ? 0.54 : 0.44;
    const ax = sx * 0.31;
    const az = cz * 0.31;
    parts.push({
      g: envChamferBox(0.046, 0.054, 0.046, 0.007),
      hex: 0x303640, px: ax, py: 0.126, pz: az, ry: ang,
    });
    pushPropTube(parts, ax, 0.15, az, ax, tipY, az, 0.0055, 0.011, 0x7e8896, 10, true);
    if (side < 0) {
      parts.push({
        g: new THREE.SphereGeometry(0.018, 10, 6),
        hex: 0xffffff, glow: 0.65, px: ax, py: tipY, pz: az,
      });
    }
  }

  return bakeSiteProp(parts);
}

/**
 * Tiles to build a map from when it is shown part-way through a round (#373).
 *
 * Door leaves get an instance and a record only for tiles that are TILE_DOOR at build
 * time, and so do the jambs, lintel and floor bake. A viewer that starts after a breach
 * therefore has to build from the round's first map and then breach the doors, or it can
 * never put them back when the replay is scrubbed to before the breach.
 * Returns initTiles when they differ from tiles only where initTiles holds a door,
 * and null otherwise (no usable round start, or nothing breached yet).
 */
export function doorBaseTiles(initTiles, tiles) {
  if (!initTiles || !tiles || initTiles === tiles || initTiles.length !== tiles.length) return null;
  let breached = false;
  for (let i = 0; i < tiles.length; i++) {
    const a = initTiles[i] || 0;
    if (a === (tiles[i] || 0)) continue;
    if (a !== TILE_DOOR) return null;
    breached = true;
  }
  return breached ? initTiles : null;
}

export function createEnvironment(opts) {
  const { scene, mapGroup, renderer, quality, testMode, createArcGeometry } = opts;
  const lowTier = quality === 'low';
  const highTier = quality === 'high';
  const maxAniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  const texRng = makeRng(0x7ac71c5);
  const _dummy = new THREE.Object3D();
  const _v = new THREE.Vector3();
  const _m = new THREE.Matrix4();

  // ================= LIGHTS =================
  // One sun. Everything baked uses the same SUN_DIR, so there is a single shadow
  // direction on screen. Fills are neutral: team hues never light architecture.
  const hemiLight = new THREE.HemisphereLight(PALETTE.skyFill, PALETTE.groundBounce, 1.0);
  scene.add(hemiLight);

  const keyLight = new THREE.DirectionalLight(PALETTE.keyLight, 3.3);
  scene.add(keyLight);
  scene.add(keyLight.target);
  keyLight.castShadow = !lowTier;
  if (!lowTier) {
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    const sm = highTier ? 4096 : 2048;
    keyLight.shadow.mapSize.set(sm, sm);
    keyLight.shadow.bias = -0.0006;
    keyLight.shadow.normalBias = 0.02;
    keyLight.shadow.radius = 2.2;
  }

  // Camera-side fill (from the south, neutral cool white): gives the wall faces
  // the camera actually sees some form without competing with the key.
  const rimLight = new THREE.DirectionalLight(0xdcdfe6, 2.0);
  scene.add(rimLight);
  scene.add(rimLight.target);

  // Low bounce from the east so east faces of operators are not black.
  const fillLight = new THREE.DirectionalLight(0xe9e2d6, 0.28);
  scene.add(fillLight);
  scene.add(fillLight.target);

  function placeLights(mapW, mapH) {
    const cx = mapW * 0.5;
    const cz = mapH * 0.5;
    const d = Math.max(mapW, mapH) * 1.6;
    keyLight.position.set(cx + SUN_DIR.x * d, SUN_DIR.y * d, cz + SUN_DIR.z * d);
    keyLight.target.position.set(cx, 0, cz);
    rimLight.position.set(cx + 0.28 * d, 0.5 * d, cz + 0.82 * d);
    rimLight.target.position.set(cx, 0, cz);
    fillLight.position.set(cx + 0.9 * d, 0.3 * d, cz - 0.2 * d);
    fillLight.target.position.set(cx, 0, cz);
    keyLight.target.updateMatrixWorld();
    rimLight.target.updateMatrixWorld();
    fillLight.target.updateMatrixWorld();

    if (!keyLight.castShadow) return;
    // Fit the shadow frustum to the map slab (ground .. 2.4 m) in light space.
    // Static per map: only operators cast, so the map can use every texel.
    _m.lookAt(keyLight.position, keyLight.target.position, _v.set(0, 1, 0));
    _m.setPosition(keyLight.position);
    _m.invert();
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let k = 0; k < 8; k++) {
      _v.set(k & 1 ? mapW : 0, k & 2 ? 2.4 : 0, k & 4 ? mapH : 0).applyMatrix4(_m);
      minX = Math.min(minX, _v.x); maxX = Math.max(maxX, _v.x);
      minY = Math.min(minY, _v.y); maxY = Math.max(maxY, _v.y);
      minZ = Math.min(minZ, _v.z); maxZ = Math.max(maxZ, _v.z);
    }
    const cam = keyLight.shadow.camera;
    cam.left = minX - 0.5;
    cam.right = maxX + 0.5;
    cam.bottom = minY - 0.5;
    cam.top = maxY + 0.5;
    cam.near = Math.max(0.5, -maxZ - 2);
    cam.far = -minZ + 2;
    cam.updateProjectionMatrix();
    keyLight.shadow.needsUpdate = true;
  }
  placeLights(64, 64);

  // ================= SHARED TEXTURES / MATERIALS / PROP GEOMETRY =================
  const persistent = []; // disposed in dispose()
  const keep = (x) => { persistent.push(x); return x; };

  const boardTex = keep(createBoardConcreteTexture(renderer, texRng));
  const plainTex = keep(createPlainConcreteTexture(renderer, texRng));
  const plyTex = keep(createPlywoodTexture(renderer, texRng));
  const doorTex = keep(createDoorLeafTexture(renderer));
  const styleTexCache = new Map();

  function getStyleTexBundle(style) {
    if (!style || style === 'asphalt' || style === 'steel') return null;
    if (styleTexCache.has(style)) return styleTexCache.get(style);
    const bundle = createStyleTextures(renderer, style, makeRng(0x5711e ^ style.length));
    styleTexCache.set(style, bundle);
    return bundle;
  }

  const wallSideMat = keep(new THREE.MeshStandardMaterial({
    color: 0xffffff, map: boardTex, vertexColors: true, roughness: 0.93, metalness: 0.0,
  }));
  const wallTopMat = keep(new THREE.MeshStandardMaterial({
    color: 0xffffff, map: plainTex, vertexColors: true, roughness: 0.86, metalness: 0.0,
  }));
  const roofs = keep(createRoofs(wallTopMat, { photos: highTier, anisotropy: maxAniso }));
  // Handle kept by diorama3d.js: render() drives its emissive for the paper-walls rule.
  const thinCoverMat = keep(new THREE.MeshStandardMaterial({
    color: 0xffffff, map: plyTex, vertexColors: true, roughness: 0.8, metalness: 0.0,
    emissive: new THREE.Color(PALETTE.objective), emissiveIntensity: 0.04,
  }));
  const lowCoverMat = keep(new THREE.MeshStandardMaterial({
    color: 0xffffff, map: plainTex, vertexColors: true, roughness: 0.9, metalness: 0.0,
  }));
  const doorMat = keep(new THREE.MeshStandardMaterial({
    color: 0xffffff, map: doorTex, vertexColors: true, roughness: 0.58, metalness: 0.28,
  }));
  const rimMat = keep(new THREE.MeshStandardMaterial({
    color: 0xffffff, vertexColors: true, roughness: 0.5, metalness: 0.35,
  }));
  const tableMat = keep(new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, depthWrite: false }));

  const doorLeafGeom = keep(createDoorLeafGeometry(WALL_H - 0.24));

  const yardGrains = {}; // photographed ground by map style, each fetched by the first map that needs it
  let yardGrain = null; // the current map's
  let floorDetail = null;
  if (highTier) {
    floorDetail = createFloorDetailMaps(texRng);
    floorDetail.normalMap.anisotropy = maxAniso;
    keep(floorDetail.normalMap);
    keep(floorDetail.roughnessMap);
  }
  const facade = highTier ? keep(createFacade(wallSideMat, wallTopMat, maxAniso)) : null; // photographed walls

  // ================= STATIC MAP =================
  // Small LRU caches keep recently baked canvases/textures warm across map switches
  // (e.g. Agency A -> Agency B -> Agency A, or Prev/Next) while bounding VRAM.
  const floorCache = new Map(); // key -> { canvas, tex }
  const roofCache = new Map(); // key -> { canvas, tex }
  const wallGeoCache = new Map(); // staticKey -> wallGeo ({ sides, tops, roofs, tiles, roofPlan, roofCasters })
  const cachedGeoms = new Set(); // geometries owned by wallGeoCache (never disposed in clear())
  const rimCache = new Map(); // key -> { tex, span, M }
  const tableCache = new Map(); // key -> tex
  const floorMats = new Map(); // 'clean' | 'rough' | yardStyle -> persistent MeshStandardMaterial
  let rimNoiseCanvas = null;
  let tableNoiseCanvas = null;
  let floorTex = null;
  let roofTex = null;
  let floorMat = null;
  let floorMesh = null;
  let rimTex = null;
  let tableTex = null;
  let builtStaticKey = '';
  let perMap = []; // meshes/geometries of the current map (cached textures survive clear())
  let doorInst = null;
  let doorRecords = [];
  let lastEnvNowSec = -1;
  let curW = 64;
  let curH = 64;
  let lastBakeMs = 0;

  function lruGet(cache, key) {
    if (!cache.has(key)) return null;
    const val = cache.get(key);
    cache.delete(key);
    cache.set(key, val);
    return val;
  }

  function lruEvictForCanvas(cache, limit) {
    let reuseCanvas = null;
    while (cache.size >= limit) {
      const oldestKey = cache.keys().next().value;
      const oldest = cache.get(oldestKey);
      cache.delete(oldestKey);
      if (oldest) {
        if (oldest.tex) oldest.tex.dispose();
        if (!reuseCanvas && oldest.canvas) reuseCanvas = oldest.canvas;
      }
    }
    return reuseCanvas || document.createElement('canvas');
  }

  function hashTiles(tiles) {
    let hsh = 2166136261;
    for (let i = 0; i < tiles.length; i++) hsh = Math.imul(hsh ^ tiles[i], 16777619);
    return (hsh >>> 0).toString(16);
  }

  function bakeKeyFor(mapPayload, tiles) {
    const mapW = mapPayload.w || 64;
    const mapH = mapPayload.h || 64;
    const mapTheme = mapPayload.theme || {};
    const style = typeof mapTheme.style === 'string' ? mapTheme.style : 'asphalt';
    return `${quality}|m${mapPayload.map_id ?? 0}|${mapW}x${mapH}|${style}|${mapTheme.floor || ''}|${mapTheme.floorIndoor || ''}|${mapTheme.accent || ''}|${Array.isArray(mapTheme.shadowTint) ? mapTheme.shadowTint.join(',') : ''}|${(mapPayload.site_a || []).join(',')}|${(mapPayload.site_b || []).join(',')}|${hashTiles(tiles)}`;
  }

  function staticKeyFor(mapPayload, tiles) {
    const th = mapPayload.theme || {};
    const calloutsKey = Array.isArray(mapPayload.callouts)
      ? mapPayload.callouts.map((c) => `${c.label}:${c.x},${c.y}`).join(';')
      : '';
    return `${bakeKeyFor(mapPayload, tiles)}|${mapPayload.map_name || ''}|${th.wallSide || ''}|${th.wallTop || ''}|${th.coverWood || ''}|${th.coverStone || ''}|${th.door || ''}|${th.tableTop || ''}|${th.keyLight || ''}|${th.skyFill || ''}|${th.groundBounce || ''}|${calloutsKey}`;
  }

  function matchesMap(mapPayload) {
    if (!floorMesh || !builtStaticKey || !mapPayload || !mapPayload.tiles) return false;
    const baseTiles = doorBaseTiles(mapPayload.init_tiles, mapPayload.tiles);
    const tiles = baseTiles || mapPayload.tiles;
    return staticKeyFor(mapPayload, tiles) === builtStaticKey;
  }

  function addStatic(mesh, { receive = true } = {}) {
    mesh.castShadow = false;
    mesh.receiveShadow = receive && !lowTier;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    mapGroup.add(mesh);
    perMap.push(mesh);
    return mesh;
  }

  function clear() {
    for (let i = 0; i < perMap.length; i++) {
      const o = perMap[i];
      mapGroup.remove(o);
      if (o.isInstancedMesh) o.dispose();
      else if (o.geometry && persistent.indexOf(o.geometry) < 0 && !cachedGeoms.has(o.geometry)) o.geometry.dispose();
    }
    perMap = [];
    // floorMat, floorTex, roofTex, rimTex, and tableTex are cached persistently
    // (disposed only in dispose() / LRU eviction) so shaders stay compiled across switches.
    floorMat = null;
    floorMesh = null;
    builtStaticKey = '';
    doorInst = null;
    doorRecords = [];
    lastEnvNowSec = -1;
  }

  function buildRimTexture(mapW, mapH, mapName = '') {
    const cacheKey = `${mapW}x${mapH}|${mapName}|${lowTier ? 1 : 0}`;
    const hit = lruGet(rimCache, cacheKey);
    if (hit) return hit;
    const M = FRAME_W + FRAME_BEVEL;
    const span = Math.max(mapW, mapH) + 2 * M;
    const size = lowTier ? 1024 : 2048;
    const ppm = size / span;
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const g = c.getContext('2d');
    if (!rimNoiseCanvas) rimNoiseCanvas = valueNoiseCanvas(256, 32, makeRng(0x51ab), 3, 60, 196);
    g.fillStyle = '#23262b';
    g.fillRect(0, 0, size, size);
    g.save();
    g.globalCompositeOperation = 'overlay';
    g.globalAlpha = 0.35;
    g.drawImage(rimNoiseCanvas, 0, 0, size, size);
    g.restore();
    const X = (x) => (x + M) * ppm;
    const ink = 'rgba(196,204,214,0.86)';
    const inkDim = 'rgba(196,204,214,0.5)';
    // Engraved inner border, hugging the arena.
    g.strokeStyle = ink;
    g.lineWidth = Math.max(1.5, 0.07 * ppm);
    g.strokeRect(X(-0.16), X(-0.16), (mapW + 0.32) * ppm, (mapH + 0.32) * ppm);
    // Ruler ticks every metre; longer every 4 m and 8 m.
    const tick = (x, z, dx, dz, len, wd, style) => {
      g.strokeStyle = style;
      g.lineWidth = wd;
      g.beginPath();
      g.moveTo(X(x), X(z));
      g.lineTo(X(x + dx * len), X(z + dz * len));
      g.stroke();
    };
    const lw = Math.max(1, 0.045 * ppm);
    for (let i = 0; i <= mapW; i++) {
      const len = i % 8 === 0 ? 0.62 : i % 4 === 0 ? 0.4 : 0.2;
      const style = i % 4 === 0 ? ink : inkDim;
      tick(i, -0.16, 0, -1, len, i % 8 === 0 ? lw * 1.6 : lw, style);
      tick(i, mapH + 0.16, 0, 1, len, i % 8 === 0 ? lw * 1.6 : lw, style);
    }
    for (let i = 0; i <= mapH; i++) {
      const len = i % 8 === 0 ? 0.62 : i % 4 === 0 ? 0.4 : 0.2;
      const style = i % 4 === 0 ? ink : inkDim;
      tick(-0.16, i, -1, 0, len, i % 8 === 0 ? lw * 1.6 : lw, style);
      tick(mapW + 0.16, i, 1, 0, len, i % 8 === 0 ? lw * 1.6 : lw, style);
    }
    // Sector coordinates: letters along x, numbers along y (8 m sectors).
    g.font = `800 ${Math.round(0.78 * ppm)}px ui-monospace, "JetBrains Mono", Menlo, monospace`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    const engrave = (text, x, z) => {
      g.fillStyle = 'rgba(0,0,0,0.6)';
      g.fillText(text, X(x) + 1.2, X(z) + 1.2);
      g.fillStyle = ink;
      g.fillText(text, X(x), X(z));
    };
    for (let s = 0; s * 8 < mapW; s++) {
      const x = Math.min(mapW, s * 8 + 4);
      engrave(String.fromCharCode(65 + (s % 26)), x, -1.02);
      engrave(String.fromCharCode(65 + (s % 26)), x, mapH + 1.02);
    }
    for (let s = 0; s * 8 < mapH; s++) {
      const z = Math.min(mapH, s * 8 + 4);
      engrave(String(s + 1), -1.02, z);
      engrave(String(s + 1), mapW + 1.02, z);
    }
    // Scale bar, north mark, and engraved map nameplate on the south rim.
    g.font = `700 ${Math.round(0.42 * ppm)}px ui-monospace, "JetBrains Mono", Menlo, monospace`;
    g.textAlign = 'left';
    g.fillStyle = inkDim;
    const tag = mapName ? `8 M / SECTOR   N ▲   ·   ${String(mapName).toUpperCase()}` : '8 M / SECTOR   N ▲';
    g.fillText(tag, X(0.6), X(mapH + 1.22));
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = maxAniso;
    tex.flipY = false; // uv (0,0) = north-west corner of the canvas, matching world x/z
    const entry = { tex, span, M };
    while (rimCache.size >= 2) {
      const oldestKey = rimCache.keys().next().value;
      rimCache.get(oldestKey)?.tex?.dispose();
      rimCache.delete(oldestKey);
    }
    rimCache.set(cacheKey, entry);
    return entry;
  }

  function buildFrame(mapW, mapH, mapName = '') {
    const { tex, span, M } = buildRimTexture(mapW, mapH, mapName);
    rimTex = tex;
    const hadRimMap = Boolean(rimMat.map);
    rimMat.map = rimTex;
    if (!hadRimMap) rimMat.needsUpdate = true;
    // Built in coordinates shifted by +M so that uv = position / span.
    const b = new GeoBuilder(1 / span, 1 / (span * 400));
    const white = new THREE.Color(1, 1, 1);
    const bevel = new THREE.Color(1.9, 1.9, 1.9); // catches the key light: a bright edge
    const side = new THREE.Color(0.62, 0.62, 0.62);
    const sideLo = new THREE.Color(0.2, 0.2, 0.2);
    const F = FRAME_W, B = FRAME_BEVEL, P = PLINTH_H;
    const s = (x) => x + M;
    const up = [0, 1, 0];
    const top = (x0, z0, x1, z1) => b.quad(
      [s(x0), 0, s(z0)], [s(x1), 0, s(z0)], [s(x1), 0, s(z1)], [s(x0), 0, s(z1)], white, white, white, white, up);
    top(-F, -F, mapW + F, 0);
    top(-F, mapH, mapW + F, mapH + F);
    top(-F, 0, 0, mapH);
    top(mapW, 0, mapW + F, mapH);
    // Bevel + plinth sides, one edge per direction (outward nx, nz).
    const x0 = -F, x1 = mapW + F, z0 = -F, z1 = mapH + F;
    const edges = [
      [x0, z1, x1, z1, 0, 1], [x1, z1, x1, z0, 1, 0], [x1, z0, x0, z0, 0, -1], [x0, z0, x0, z1, -1, 0],
    ];
    for (const [ax, az, bx, bz, nx, nz] of edges) {
      // Corner offsets: each end is pushed out along both axes so the bevels mitre.
      const oax = ax + (ax === x0 ? -B : B), oaz = az + (az === z0 ? -B : B);
      const obx = bx + (bx === x0 ? -B : B), obz = bz + (bz === z0 ? -B : B);
      b.quad([s(ax), 0, s(az)], [s(bx), 0, s(bz)], [s(obx), -B, s(obz)], [s(oax), -B, s(oaz)],
        bevel, bevel, bevel, bevel, [nx, 1, nz]);
      b.quad([s(oax), -B, s(oaz)], [s(obx), -B, s(obz)], [s(obx), -P, s(obz)], [s(oax), -P, s(oaz)],
        side, side, sideLo, sideLo, [nx, 0, nz]);
    }
    const mesh = new THREE.Mesh(b.build(), rimMat);
    mesh.position.set(-M, 0, -M);
    addStatic(mesh, { receive: false });
  }

  function buildTable(mapW, mapH, tableTopHex = null) {
    // The table is unlit and fades to transparent, so whatever the background is
    // (clear colour today, a graded backdrop after post) it has no visible edge.
    const tableCol = tableTopHex ? parseHexInt(tableTopHex, PALETTE.tableTop) : PALETTE.tableTop;
    const span = Math.max(mapW, mapH) * 3.4;
    const cacheKey = `${mapW}x${mapH}|${tableCol}`;
    tableTex = lruGet(tableCache, cacheKey);
    if (!tableTex) {
      const size = 1024;
      const ppm = size / span;
      const off = (span - Math.max(mapW, mapH)) * 0.5; // world -> canvas offset
      const c = document.createElement('canvas');
      c.width = size;
      c.height = size;
      const g = c.getContext('2d');
      const cx = (mapW * 0.5 + off) * ppm;
      const cy = (mapH * 0.5 + off) * ppm;
      // Pool of studio light on the tactical war table, falling off smoothly into dark slate.
      const grad = g.createRadialGradient(cx, cy, mapW * 0.28 * ppm, cx, cy, size * 0.5);
      grad.addColorStop(0, 'rgba(72,78,90,1)');
      grad.addColorStop(0.32, 'rgba(28,33,44,1)');
      grad.addColorStop(0.62, cssHex(tableCol, 0.62));
      grad.addColorStop(1, cssHex(tableCol, 0));
      g.fillStyle = grad;
      g.fillRect(0, 0, size, size);
      if (!tableNoiseCanvas) tableNoiseCanvas = valueNoiseCanvas(256, 48, makeRng(0x7ab1e), 3, 0, 70);
      g.save();
      g.globalCompositeOperation = 'source-atop';
      g.globalAlpha = 0.3;
      g.drawImage(tableNoiseCanvas, 0, 0, size, size);
      g.restore();
      // Soft shadows are small canvases scaled up with smoothing (no ctx.filter).
      const M = FRAME_W + FRAME_BEVEL;
      const soft = (res, grow, dx, dz, alpha) => {
        const sc = document.createElement('canvas');
        sc.width = res;
        sc.height = res;
        const sg = sc.getContext('2d');
        const k = res / span;
        sg.fillStyle = `rgba(0,0,0,${alpha})`;
        sg.fillRect((off - M - grow + dx) * k, (off - M - grow + dz) * k, (mapW + 2 * (M + grow)) * k, (mapH + 2 * (M + grow)) * k);
        g.save();
        g.globalCompositeOperation = 'source-atop';
        g.imageSmoothingEnabled = true;
        g.imageSmoothingQuality = 'high';
        g.drawImage(sc, 0, 0, size, size);
        g.restore();
      };
      // Sun shadow of the plinth (same direction as every other shadow), then contact AO.
      const sx = (-SUN_DIR.x / SUN_DIR.y) * PLINTH_H;
      const sz = (-SUN_DIR.z / SUN_DIR.y) * PLINTH_H;
      soft(160, 0.2, sx, sz, 0.8);
      soft(72, 1.2, sx * 0.4, sz * 0.4, 0.55);
      soft(28, 3.0, 0, 0, 0.4);
      tableTex = new THREE.CanvasTexture(c);
      tableTex.colorSpace = THREE.SRGBColorSpace;
      while (tableCache.size >= 2) {
        const oldestKey = tableCache.keys().next().value;
        tableCache.get(oldestKey)?.dispose();
        tableCache.delete(oldestKey);
      }
      tableCache.set(cacheKey, tableTex);
    }
    const hadTableMap = Boolean(tableMat.map);
    tableMat.map = tableTex;
    if (!hadTableMap) tableMat.needsUpdate = true;
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(span, span), tableMat);
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.set(mapW * 0.5, -PLINTH_H, mapH * 0.5);
    mesh.renderOrder = -10;
    addStatic(mesh, { receive: false });
  }

  function buildProps(field, sunVis, theme = null) {
    const { w, h, tiles } = field;
    let nDoor = 0;
    for (let ty = 0; ty < h; ty++) {
      for (let tx = 0; tx < w; tx++) {
        if (tiles[ty * w + tx] === TILE_DOOR) nDoor++;
      }
    }
    // Penetrable thin cover: one cluster-merged static mesh reusing thinCoverMat (+0 DC, fewer tris).
    const thinBuilt = buildThinCoverGeometry(field, sunVis, THIN_H, theme);
    if (thinBuilt.geometry) {
      addStatic(new THREE.Mesh(thinBuilt.geometry, thinCoverMat));
    }
    // Waist-high low cover: one run/cluster-merged static mesh reusing lowCoverMat (-1 DC on maps with lone crates, +0 elsewhere, fewer tris).
    const lowBuilt = buildLowCoverGeometry(field, sunVis, LOW_H, theme);
    if (lowBuilt.geometry) {
      addStatic(new THREE.Mesh(lowBuilt.geometry, lowCoverMat));
    }
    const mk = (geom, mat, n) => {
      if (n <= 0) return null;
      const inst = new THREE.InstancedMesh(geom, mat, n);
      inst.castShadow = false;
      inst.receiveShadow = !lowTier;
      mapGroup.add(inst);
      perMap.push(inst);
      return inst;
    };
    doorInst = mk(doorLeafGeom, doorMat, nDoor);

    const { byTile } = findDoorPairs(tiles, w, h);
    const isOpen = (x, y) => x >= 0 && y >= 0 && x < w && y < h && tiles[y * w + x] === 0;
    const bayDir = (bay) => {
      const { paired, horiz, ax, ay, bx, by } = bay;
      let posCount = 0;
      let negCount = 0;
      if (horiz) {
        if (isOpen(ax, ay + 1)) posCount++;
        if (isOpen(ax, ay - 1)) negCount++;
        if (paired) {
          if (isOpen(bx, by + 1)) posCount++;
          if (isOpen(bx, by - 1)) negCount++;
        }
      } else {
        if (isOpen(ax + 1, ay)) posCount++;
        if (isOpen(ax - 1, ay)) negCount++;
        if (paired) {
          if (isOpen(bx + 1, by)) posCount++;
          if (isOpen(bx - 1, by)) negCount++;
        }
      }
      if (posCount > negCount) return 1;
      if (negCount > posCount) return -1;
      // On horizontal doorways with both sides equally open, blow south (+1) into the
      // south-facing 2.5D camera foreground rather than hiding fallen leaves behind the wall.
      if (horiz) return 1;
      return ((ax + ay) & 1) ? 1 : -1;
    };

    let iDoor = 0;
    for (let ty = 0; ty < h; ty++) {
      for (let tx = 0; tx < w; tx++) {
        const tileIdx = ty * w + tx;
        if (tiles[tileIdx] !== TILE_DOOR) continue;
        const info = byTile.get(tileIdx);
        const bay = info ? info.bay : {
          paired: false,
          horiz: doorIsHorizontal(tiles, w, h, tx, ty),
          ax: tx, ay: ty, bx: tx, by: ty,
        };
        const slot = info ? info.slot : 0;
        const { paired, horiz } = bay;
        const dir = bayDir(bay);

        let hx, hz, baseYaw;
        if (horiz) {
          if (paired && slot === 1) {
            hx = -1; hz = 0; baseYaw = Math.PI;
          } else {
            hx = 1; hz = 0; baseYaw = 0;
          }
        } else {
          if (paired && slot === 0) {
            hx = 0; hz = 1; baseYaw = -Math.PI / 2;
          } else {
            hx = 0; hz = -1; baseYaw = Math.PI / 2;
          }
        }

        const sx = paired ? PAIRED_DOOR_LEAF_SX : 1.0;
        const shift = paired ? PAIRED_DOOR_LEAF_SHIFT : 0;
        const baseX = tx + 0.5 + hx * shift;
        const baseZ = ty + 0.5 + hz * shift;
        const nx = horiz ? 0 : dir;
        const nz = horiz ? dir : 0;
        const pitchSign = (Math.sin(baseYaw) * nx + Math.cos(baseYaw) * nz) >= 0 ? 1 : -1;
        const tauY = hz * nx - hx * nz;
        const hash = ((((tx * 73856093) ^ (ty * 19349663)) >>> 0) % 100) / 100;
        const breachFwd = 1.46 + 0.14 * hash;
        const breachLat = paired ? -(0.16 + 0.08 * hash) : 0.14 * (hash - 0.5);
        const breachYawDelta = tauY * (0.24 + 0.14 * hash);

        const rec = {
          tileIdx, tx, ty, instIdx: iDoor, intact: true,
          paired, slot, horiz, dir,
          baseX, baseZ, baseYaw, sx,
          hx, hz, nx, nz, pitchSign, tauY,
          breachFwd, breachLat, breachYawDelta,
          animating: false, animT: 0,
          mat4: null, breachMat4: null,
        };
        evalDoorPose(rec, 0, _dummy);
        rec.mat4 = new THREE.Matrix4().copy(_dummy.matrix);
        evalDoorPose(rec, DOOR_BREACH_DURATION_S, _dummy);
        rec.breachMat4 = new THREE.Matrix4().copy(_dummy.matrix);
        doorInst.setMatrixAt(iDoor, rec.mat4);

        doorRecords.push(rec);
        iDoor++;
      }
    }
    if (doorInst) {
      doorInst.instanceMatrix.needsUpdate = true;
      if (doorInst.instanceColor) doorInst.instanceColor.needsUpdate = true;
    }
  }

  /**
   * Full static rebuild. Caller has already called clear().
   * mapPayload.init_tiles (optional) are the round's first tiles: when the current tiles
   * only add breaches to them, the scene is built from them and the doors are then set to
   * the current tiles, so a later restore (replay scrub) has a door to put back.
   */
  function build(mapPayload) {
    const t0 = performance.now();
    const mapW = mapPayload.w || 64;
    const mapH = mapPayload.h || 64;
    const baseTiles = doorBaseTiles(mapPayload.init_tiles, mapPayload.tiles);
    const tiles = baseTiles || mapPayload.tiles;
    curW = mapW;
    curH = mapH;
    const field = buildTileField(tiles, mapW, mapH);
    const sunVis = makeSunSampler(field);

    const mapTheme = mapPayload.theme || {};
    const style = typeof mapTheme.style === 'string' ? mapTheme.style : 'asphalt';
    const maxDim = Math.max(mapW, mapH);
    const isYard = Object.hasOwn(GROUNDS, style);

    // ---- Floor (LRU-cached; re-baked only on cache miss).
    const key = bakeKeyFor(mapPayload, tiles);
    const floorSize = lowTier ? 1024 : (highTier && (isYard || maxDim >= 96) ? 3072 : 2048);
    const floorLimit = floorSize >= 3072 ? 2 : 3;
    let floorEntry = lruGet(floorCache, key);
    if (!floorEntry) {
      const canvas = lruEvictForCanvas(floorCache, floorLimit);
      const lightRes = lowTier ? 512 : 1024;
      bakeFloor(canvas, mapPayload, field, sunVis, {
        size: floorSize,
        lightRes,
        paintYard: isYard ? (g, o) => paintYard(g, { ...o, style, speckle: !highTier }) : null,
      });
      const tex = new THREE.CanvasTexture(canvas);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = maxAniso;
      tex.generateMipmaps = true;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      floorEntry = { canvas, tex };
      floorCache.set(key, floorEntry);
    }
    floorTex = floorEntry.tex;
    const floorRough = style === 'marble' ? 0.56 : style === 'office' ? 0.72 : 0.92;
    const useRoughMap = Boolean(floorDetail && (isYard || style === 'moss'));
    const matKey = floorDetail ? (isYard ? style : (useRoughMap ? 'rough' : 'clean')) : 'base';
    floorMat = floorMats.get(matKey);
    if (!floorMat) {
      floorMat = new THREE.MeshStandardMaterial({ map: floorTex, roughness: floorRough, metalness: 0 });
      if (floorDetail) {
        floorMat.normalMap = floorDetail.normalMap;
        floorMat.normalScale = new THREE.Vector2(0.35, 0.35);
        if (useRoughMap) {
          floorMat.roughnessMap = floorDetail.roughnessMap;
          floorMat.roughness = 1.0;
        }
      }
      floorMats.set(matKey, floorMat);
    } else {
      floorMat.map = floorTex;
      floorMat.roughness = useRoughMap ? 1.0 : floorRough;
    }
    if (floorDetail) {
      const rep = maxDim / 4;
      floorDetail.normalMap.repeat.set(rep, rep);
      floorDetail.roughnessMap.repeat.set(rep, rep);
      const nScale = style === 'marble' || style === 'office' ? 0.16 : 0.35;
      floorMat.normalScale.set(nScale, nScale);
      yardGrain = isYard ? (yardGrains[style] ??= createYardGrain(style, maxAniso)) : null;
      if (yardGrain) {
        if (floorMat.userData.yardDressed) {
          yardGrain.updateMask(field);
        } else {
          yardGrain.dress(floorMat, field);
          floorMat.userData.yardDressed = true;
        }
      }
    }
    floorMesh = new THREE.Mesh(new THREE.PlaneGeometry(mapW, mapH), floorMat);
    floorMesh.rotation.x = -Math.PI / 2;
    floorMesh.position.set(mapW * 0.5, 0, mapH * 0.5);
    addStatic(floorMesh);

    // ---- Style-cached wall & cover textures (default concrete/plywood for asphalt/steel)
    // All materials already hold non-null maps, so swapping .map needs no shader recompile.
    const bundle = getStyleTexBundle(style);
    const nextSideMap = bundle ? bundle.side : boardTex;
    const town = roofFamily(style) === 'town'; // there bundle.top is a picture of clay tiles, for pitched roofs only
    const nextTopMap = bundle && !town ? bundle.top : plainTex;
    const nextWoodMap = bundle ? bundle.wood : plyTex;
    if (wallSideMat.map !== nextSideMap) wallSideMat.map = nextSideMap;
    if (wallTopMat.map !== nextTopMap) wallTopMat.map = nextTopMap;
    if (lowCoverMat.map !== nextTopMap) lowCoverMat.map = nextTopMap;
    if (thinCoverMat.map !== nextWoodMap) thinCoverMat.map = nextWoodMap;
    wallSideMat.roughness = style === 'marble' ? 0.7 : style === 'steel' ? 0.68 : 0.93;
    wallSideMat.metalness = 0; // painted sheet and stone: as metal they mirror the blue of the sky
    facade?.use(style);
    wallTopMat.roughness = style === 'marble' ? 0.5 : style === 'office' ? 0.78 : 0.86;
    wallTopMat.metalness = style === 'steel' ? 0.25 : 0.0;
    roofs.use(style, nextTopMap, bundle?.top ?? plainTex);

    // ---- Walls: two merged meshes (sides, tops).
    // Vertex colors carry theme.wallSide / theme.wallTop; keep material color white
    // (only apply gentle accent tint if explicit wallSide/wallTop aren't provided).
    wallTopMat.color.setHex(0xffffff);
    wallSideMat.color.setHex(0xffffff);
    if (!mapTheme.wallTop && mapTheme.accent) {
      wallTopMat.color.lerp(new THREE.Color(mapTheme.accent), 0.14);
    }
    if (!mapTheme.wallSide && mapTheme.accent) {
      wallSideMat.color.lerp(new THREE.Color(mapTheme.accent), 0.08);
    }
    // Gentle door leaf tint from theme.door (white when absent keeps exact default)
    if (mapTheme.door) {
      doorMat.color.setHex(0xffffff).lerp(new THREE.Color(mapTheme.door), 0.55);
    } else {
      doorMat.color.setHex(0xffffff);
    }

    roofs.deck.color.copy(wallTopMat.color);
    roofs.tiles.color.copy(wallTopMat.color);

    const wallKey = staticKeyFor(mapPayload, tiles);
    let wallGeo = lruGet(wallGeoCache, wallKey);
    if (!wallGeo) {
      wallGeo = buildWallGeometry(field, mapTheme);
      while (wallGeoCache.size >= 2) {
        const oldestKey = wallGeoCache.keys().next().value;
        const oldest = wallGeoCache.get(oldestKey);
        wallGeoCache.delete(oldestKey);
        if (oldest) {
          for (const g of [oldest.sides, oldest.tops, oldest.roofs, oldest.tiles]) {
            if (!g) continue;
            cachedGeoms.delete(g);
            try { g.dispose(); } catch (_) {}
          }
        }
      }
      for (const g of [wallGeo.sides, wallGeo.tops, wallGeo.roofs, wallGeo.tiles]) {
        if (g) cachedGeoms.add(g);
      }
      wallGeoCache.set(wallKey, wallGeo);
    }
    addStatic(new THREE.Mesh(wallGeo.sides, wallSideMat));
    addStatic(new THREE.Mesh(wallGeo.tops, wallTopMat));
    const roofed = wallGeo.roofPlan.roofs.length > 0;
    if (roofed) {
      let roofEntry = lruGet(roofCache, key);
      if (!roofEntry) {
        const canvas = lruEvictForCanvas(roofCache, 2);
        bakeRoofCanvas(canvas, field, wallGeo.roofPlan, wallGeo.roofCasters, {
          size: lowTier ? 1024 : !highTier ? 2048 : maxDim >= 96 ? 4096 : 3072,
          style,
          shadowTint: mapTheme.shadowTint,
        });
        const tex = new THREE.CanvasTexture(canvas);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.anisotropy = maxAniso;
        roofEntry = { canvas, tex };
        roofCache.set(key, roofEntry);
      }
      roofTex = roofEntry.tex;
    }
    roofs.setPicture(roofTex, mapW, mapH);
    for (const [geo, mat] of [[wallGeo.roofs, roofs.deck], [wallGeo.tiles, roofs.tiles]]) {
      if (geo?.attributes.position.count) addStatic(new THREE.Mesh(geo, mat)); // wallGeoCache frees both
    }

    // ---- Per-map lighting rig (warm/cool sun, sky fill, ground bounce)
    keyLight.color.setHex(parseHexInt(mapTheme.keyLight, PALETTE.keyLight));
    hemiLight.color.setHex(parseHexInt(mapTheme.skyFill, PALETTE.skyFill));
    hemiLight.groundColor.setHex(parseHexInt(mapTheme.groundBounce, PALETTE.groundBounce));

    buildProps(field, sunVis, mapTheme);
    buildFrame(mapW, mapH, mapPayload.map_name || '');
    buildTable(mapW, mapH, mapTheme.tableTop || null);
    placeLights(mapW, mapH);
    if (motes) {
      motes.material.uniforms.uBounds.value.set(mapW, 3.4, mapH);
      motes.material.uniforms.uColor.value.copy(keyLight.color);
      const areaScale = clamp((mapW * mapH) / (64 * 64), 1, 2);
      const targetMotes = Math.min(moteMaxCount, Math.round(moteBaseCount * areaScale));
      motes.geometry.setDrawRange(0, targetMotes);
    }
    // Doors already breached at this moment lie fallen, with no animation or breach callback.
    if (baseTiles) syncDoors(mapPayload.tiles, null, false);
    builtStaticKey = wallKey;
    lastBakeMs = performance.now() - t0;
  }

  /**
   * Incremental door update (breach / restore): only door-leaf instance matrices
   * change. Never re-meshes walls or re-bakes the floor; jambs and lintels stay.
   * onBreach(tx, ty) is called for each door that just opened.
   */
  function syncDoors(tiles, onBreach, animate = false) {
    if (!doorInst || !doorRecords.length) return;
    let changed = false;
    for (let i = 0; i < doorRecords.length; i++) {
      const rec = doorRecords[i];
      const shouldBeIntact = (tiles[rec.tileIdx] || 0) === TILE_DOOR;
      if (shouldBeIntact === rec.intact) {
        if (!shouldBeIntact && !animate && rec.animating) {
          rec.animating = false;
          rec.animT = 0;
          doorInst.setMatrixAt(rec.instIdx, rec.breachMat4);
          changed = true;
        }
        continue;
      }
      rec.intact = shouldBeIntact;
      if (shouldBeIntact) {
        rec.animating = false;
        rec.animT = 0;
        doorInst.setMatrixAt(rec.instIdx, rec.mat4);
        changed = true;
      } else {
        if (animate && !testMode) {
          rec.animating = true;
          rec.animT = 0;
        } else {
          rec.animating = false;
          rec.animT = 0;
          doorInst.setMatrixAt(rec.instIdx, rec.breachMat4);
          changed = true;
        }
        if (onBreach) onBreach(rec.tx, rec.ty);
      }
    }
    if (changed) doorInst.instanceMatrix.needsUpdate = true;
  }

  // ================= BOMB SITES =================
  const glowCanvas = document.createElement('canvas');
  glowCanvas.width = 128;
  glowCanvas.height = 128;
  {
    const g = glowCanvas.getContext('2d');
    const grad = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    grad.addColorStop(0, 'rgba(255,255,255,0.08)');
    grad.addColorStop(0.14, 'rgba(255,255,255,0.08)');
    grad.addColorStop(0.28, 'rgba(255,255,255,0.44)');
    grad.addColorStop(0.54, 'rgba(255,255,255,0.24)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, 128, 128);
  }
  const glowTex = keep(new THREE.CanvasTexture(glowCanvas));
  const sitePlaneGeom = keep(new THREE.PlaneGeometry(2, 2));
  const siteRingGeom = keep(new THREE.RingGeometry(0.82, 1.0, 64));
  const beaconBaseGeom = keep(buildBeaconBaseGeometry());
  const beaconLensGeom = keep(new THREE.SphereGeometry(0.20, 14, 7, 0, Math.PI * 2, 0, Math.PI * 0.5));
  const beaconBeamGeom = keep(new THREE.CylinderGeometry(0.04, 0.17, 1, 16, 1, true));
  const c4PropGeom = keep(buildC4PropGeometry());
  const defusePropGeom = keep(buildDefusePropGeometry());
  function makeSitePropMaterial() {
    const uGlowCol = { value: new THREE.Color(0x000000) };
    const mat = keep(new THREE.MeshStandardMaterial({
      vertexColors: true, roughness: 0.48, metalness: 0.25,
    }));
    mat.onBeforeCompile = (sh) => {
      sh.uniforms.uGlowCol = uGlowCol;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float glow;\nvarying float vGlow;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGlow = glow;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform vec3 uGlowCol;\nvarying float vGlow;')
        .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += uGlowCol * vGlow;')
        .replace(
          '#include <lights_fragment_maps>',
          [
            '#include <lights_fragment_maps>',
            '#ifndef USE_ENVMAP',
            '  vec3 propRefl = reflect(-geometryViewDir, geometryNormal);',
            '  vec3 propSky = mix(vec3(0.08, 0.08, 0.10), vec3(0.38, 0.48, 0.64), smoothstep(-0.35, 0.85, propRefl.y));',
            '  propSky += vec3(0.72, 0.62, 0.48) * pow(saturate(dot(propRefl, normalize(vec3(-0.55, 0.72, 0.42)))), 10.0);',
            '  radiance += propSky * (1.0 - 0.55 * roughnessFactor);',
            '#endif',
          ].join('\n')
        );
    };
    mat.customProgramCacheKey = () => 'sitePropV1';
    return { mat, uGlowCol };
  }
  const cAmber = new THREE.Color(PALETTE.objective);
  const cHot = new THREE.Color(PALETTE.objectiveHot);
  const cCrit = new THREE.Color(0xf43f5e);
  const cDefuse = new THREE.Color(PALETTE.teamBlue);

  function createSite(label) {
    const group = new THREE.Group();
    const flat = (geom, mat, y) => {
      const m = new THREE.Mesh(geom, mat);
      m.rotation.x = -Math.PI / 2;
      m.position.y = y;
      group.add(m);
      return m;
    };
    const additive = (extra) => keep(new THREE.MeshBasicMaterial({
      color: PALETTE.objective, transparent: true, opacity: 0, depthWrite: false,
      blending: THREE.AdditiveBlending, side: THREE.DoubleSide, ...extra,
    }));
    const glowMat = additive({ map: glowTex });
    const glowDisc = flat(sitePlaneGeom, glowMat, 0.03);
    const waveMat = additive({});
    const waveRing = flat(siteRingGeom, waveMat, 0.05);
    waveRing.visible = false;

    const armGeom = keep(createArcGeometry(ARC_SEGMENTS, 0.8, 0.9));
    const armMat = keep(new THREE.MeshBasicMaterial({
      color: cHot.clone().multiplyScalar(lowTier ? 1.0 : 1.3), transparent: true, opacity: 0.95, depthWrite: false, side: THREE.DoubleSide,
    }));
    const armArc = new THREE.Mesh(armGeom, armMat);
    armArc.position.y = 0.06;
    armArc.visible = false;
    group.add(armArc);
    const defuseGeom = keep(createArcGeometry(ARC_SEGMENTS, 0.68, 0.78));
    const defuseMat = keep(new THREE.MeshBasicMaterial({
      color: cDefuse.clone().multiplyScalar(lowTier ? 1.0 : 1.25), transparent: true, opacity: 0.95, depthWrite: false, side: THREE.DoubleSide,
    }));
    const defuseArc = new THREE.Mesh(defuseGeom, defuseMat);
    defuseArc.position.y = 0.065;
    defuseArc.visible = false;
    group.add(defuseArc);

    // The beacon: an armored relay pedestal with glowing dome lens in the middle of the pad.
    const { mat: beaconBaseMat, uGlowCol: beaconGlowU } = makeSitePropMaterial();
    const base = new THREE.Mesh(beaconBaseGeom, beaconBaseMat);
    base.position.y = 0;
    base.receiveShadow = !lowTier;
    group.add(base);
    const lensMat = keep(new THREE.MeshBasicMaterial({ color: PALETTE.objective }));
    const lens = new THREE.Mesh(beaconLensGeom, lensMat);
    lens.position.y = 0.155;
    group.add(lens);
    const beamMat = additive({});
    const beam = new THREE.Mesh(beaconBeamGeom, beamMat);
    beam.scale.set(1, 2.9, 1);
    beam.position.y = 0.37 + 1.45;
    beam.renderOrder = 12;
    beam.visible = false;
    group.add(beam);

    // 3D C4 satchel & Defuse Kit props (1 draw call each only while visible).
    const { mat: c4PropMat, uGlowCol: c4GlowU } = makeSitePropMaterial();
    const c4Mesh = new THREE.Mesh(c4PropGeom, c4PropMat);
    c4Mesh.position.set(0.56, 0, 0.34);
    c4Mesh.rotation.y = -0.45;
    c4Mesh.visible = false;
    c4Mesh.renderOrder = 3;
    c4Mesh.castShadow = false;
    c4Mesh.receiveShadow = !lowTier;
    group.add(c4Mesh);

    const { mat: defusePropMat, uGlowCol: defuseGlowU } = makeSitePropMaterial();
    const defuseMesh = new THREE.Mesh(defusePropGeom, defusePropMat);
    defuseMesh.position.set(-0.22, 0, 0.42);
    defuseMesh.rotation.y = 0.28;
    defuseMesh.visible = false;
    defuseMesh.renderOrder = 3;
    defuseMesh.castShadow = false;
    defuseMesh.receiveShadow = !lowTier;
    group.add(defuseMesh);

    // Label: crisp UI-in-world, drawn after post on the overlay layer (POT 256x128 with mipmaps).
    const labelCanvas = document.createElement('canvas');
    labelCanvas.width = 256;
    labelCanvas.height = 128;
    const labelTex = keep(new THREE.CanvasTexture(labelCanvas));
    labelTex.colorSpace = THREE.SRGBColorSpace;
    labelTex.generateMipmaps = true;
    labelTex.minFilter = THREE.LinearMipmapLinearFilter;
    labelTex.magFilter = THREE.LinearFilter;
    const sprite = new THREE.Sprite(keep(new THREE.SpriteMaterial({
      map: labelTex, transparent: true, depthTest: false, depthWrite: false, toneMapped: false,
    })));
    sprite.position.set(0, 2.95, 0);
    sprite.scale.set(4.0, 2.0, 1);
    sprite.renderOrder = 40;
    setOverlay(sprite);
    group.add(sprite);

    group.visible = false;
    scene.add(group);
    return {
      label, group, glowMat, glowDisc, waveMat, waveRing, armGeom, armMat, armArc, defuseGeom, defuseMat, defuseArc,
      lensMat, beamMat, beam, beaconGlowU, c4Mesh, c4GlowU, defuseMesh, defuseGlowU,
      labelCanvas, labelCtx: labelCanvas.getContext('2d'), labelTex, sprite, lastKey: '', isUrgent: false,
    };
  }

  const sites = [createSite('A'), createSite('B')];

  function drawSiteLabel(sv, isArmed, fuseTenths, prog, defuseProg, urgencyBand, fuseFrac = 1) {
    const g = sv.labelCtx;
    g.clearRect(0, 0, 256, 128);
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    const roundRect = (x, y, w, h, rr) => {
      g.beginPath();
      g.moveTo(x + rr, y);
      g.arcTo(x + w, y, x + w, y + h, rr);
      g.arcTo(x + w, y + h, x, y + h, rr);
      g.arcTo(x, y + h, x, y, rr);
      g.arcTo(x, y, x + w, y, rr);
      g.closePath();
    };
    const roundRectWithCaret = (x, y, w, h, rr, caretHalf, caretH) => {
      const cx = x + w * 0.5;
      g.beginPath();
      g.moveTo(x + rr, y);
      g.arcTo(x + w, y, x + w, y + h, rr);
      g.arcTo(x + w, y + h, cx + caretHalf, y + h, rr);
      g.lineTo(cx + caretHalf, y + h);
      g.lineTo(cx, y + h + caretH);
      g.lineTo(cx - caretHalf, y + h);
      g.arcTo(x, y + h, x, y, rr);
      g.arcTo(x, y, x + w, y, rr);
      g.closePath();
    };
    const chip = (x, w, stroke, y = 10, h = 90, withCaret = false, fill = 'rgba(11,13,18,0.93)') => {
      g.lineJoin = 'round';
      if (withCaret) {
        roundRectWithCaret(x, y, w, h, 14, 10, 15);
      } else {
        roundRect(x, y, w, h, 14);
      }
      // Thick dark contrast halo behind chip border so labels stay crisp over bright concrete.
      g.strokeStyle = 'rgba(4,6,11,0.95)';
      g.lineWidth = 9;
      g.stroke();
      g.fillStyle = fill;
      g.fill();
      g.strokeStyle = stroke;
      g.lineWidth = 4;
      g.stroke();
    };
    const strokeFillText = (text, x, y, fill) => {
      g.lineJoin = 'round';
      g.strokeStyle = '#04060b';
      g.lineWidth = 5;
      g.strokeText(text, x, y);
      g.fillStyle = fill;
      g.fillText(text, x, y);
    };
    const progressBar = (x, y, w, h, frac, col, track) => {
      g.fillStyle = track;
      roundRect(x, y, w, h, 4);
      g.fill();
      const fw = w * clamp(frac, 0, 1);
      if (fw > 1) {
        g.fillStyle = col;
        roundRect(x, y, fw, h, 4);
        g.fill();
      }
    };
    if (isArmed && defuseProg > 0.01) {
      chip(6, 244, '#38bdf8', 10, 90, true, 'rgba(7,16,28,0.95)');
      g.font = '900 38px ui-monospace, "JetBrains Mono", Menlo, monospace';
      strokeFillText(`${sv.label} ${(fuseTenths / 10).toFixed(1)}s`, 92, 42, '#e0f2fe');
      g.fillStyle = 'rgba(56,189,248,0.22)';
      g.strokeStyle = '#38bdf8';
      g.lineWidth = 2.5;
      roundRect(176, 22, 66, 38, 8);
      g.fill();
      g.stroke();
      g.font = '900 24px ui-monospace, "JetBrains Mono", Menlo, monospace';
      strokeFillText('DEF', 209, 42, '#38bdf8');
      progressBar(20, 76, 216, 12, defuseProg, '#38bdf8', 'rgba(56,189,248,0.24)');
    } else if (isArmed) {
      const col = urgencyBand === 2 ? '#fb7185' : cssHex(PALETTE.objectiveHot, 1);
      const fill = urgencyBand === 2 ? 'rgba(34,7,14,0.96)' : 'rgba(18,12,6,0.95)';
      chip(8, 240, col, 10, 90, true, fill);
      g.font = '900 46px ui-monospace, "JetBrains Mono", Menlo, monospace';
      strokeFillText(`${sv.label} ${(fuseTenths / 10).toFixed(1)}s`, 128, 44, '#fff7ed');
      progressBar(24, 76, 208, 12, fuseFrac, col, 'rgba(255,255,255,0.16)');
    } else if (prog > 0.01) {
      const col = cssHex(PALETTE.objective, 1);
      chip(48, 160, col, 10, 90, true);
      g.font = '900 46px ui-monospace, "JetBrains Mono", Menlo, monospace';
      strokeFillText(sv.label, 128, 44, col);
      progressBar(66, 76, 124, 12, prog, col, 'rgba(255,255,255,0.16)');
    } else {
      chip(84, 88, cssHex(PALETTE.objective, 0.92), 20, 88, false);
      g.font = '900 54px ui-monospace, "JetBrains Mono", Menlo, monospace';
      strokeFillText(sv.label, 128, 65, cssHex(PALETTE.objective, 1));
    }
    sv.labelTex.needsUpdate = true;
  }

  /**
   * which: 0 = A, 1 = B. Colour and intensity only: nothing here toggles lights or
   * material flags, so arming a bomb never recompiles a shader.
   */
  function updateSite(which, siteArr, prog, isArmed, defuseProg, fuseRem, nowMs, fuseTotal = 240) {
    const sv = sites[which];
    if (!siteArr || siteArr.length < 3) {
      sv.group.visible = false;
      return;
    }
    sv.group.visible = true;
    const r = Math.max(2.5, siteArr[2]);
    sv.group.position.set(siteArr[0], 0, siteArr[1]);
    sv.armArc.scale.set(r, 1, r);
    sv.defuseArc.scale.set(r, 1, r);
    // Offset site chip toward the north rim so operators fighting on-site do not collide with it.
    sv.isUrgent = isArmed || (prog > 0.01);
    if (sv.isUrgent) {
      sv.sprite.position.set(0, 2.85, -r * 0.68);
    } else {
      sv.sprite.position.set(0, 2.2, -r * 0.42);
    }

    let urgencyBand = 0;
    let fuseFrac = 0;

    // Strictly FOW-honest: driven only by already FOW-masked isArmed / prog / defuseProg.
    sv.c4Mesh.visible = Boolean(isArmed || prog > 0.01);

    if (isArmed) {
      // Beep faster as the fuse runs down (scaled by actual per-episode fuse length).
      const total = fuseTotal > 0 ? fuseTotal : 240;
      fuseFrac = clamp((fuseRem || 0) / total, 0, 1);
      const isDefusing = defuseProg > 0.01;
      urgencyBand = fuseFrac <= 0.25 ? 2 : (fuseFrac <= 0.5 ? 1 : 0);
      const rate = fuseFrac <= 0.25 ? 0.02 : fuseFrac <= 0.5 ? 0.012 : 0.007;
      const pulse = 0.5 + 0.5 * Math.sin(nowMs * rate);
      const sharp = pulse * pulse;
      sv.c4Mesh.scale.setScalar(1.0);
      sv.c4GlowU.value.copy(urgencyBand === 2 ? cCrit : cHot);
      if (isDefusing) sv.c4GlowU.value.lerp(cDefuse, 0.72);
      sv.c4GlowU.value.multiplyScalar(HDR.objective * (0.55 + 1.45 * sharp));
      sv.beaconGlowU.value.copy(urgencyBand === 2 ? cCrit : cHot);
      if (isDefusing) sv.beaconGlowU.value.lerp(cDefuse, 0.72);
      sv.beaconGlowU.value.multiplyScalar(HDR.objective * (0.45 + 1.15 * sharp));
      sv.defuseMesh.visible = isDefusing;
      if (isDefusing) {
        sv.defuseMesh.scale.setScalar(0.7 + 0.3 * clamp(defuseProg * 2.5, 0, 1));
        sv.defuseGlowU.value.copy(cDefuse).multiplyScalar(HDR.teamGlow * (0.7 + 0.55 * (0.5 + 0.5 * Math.sin(nowMs * 0.018))));
      }
      sv.glowDisc.renderOrder = 1;
      sv.glowDisc.position.y = 0.035;
      sv.beam.visible = true;
      sv.waveRing.visible = true;
      sv.waveRing.renderOrder = 12;
      sv.waveRing.position.y = 0.11;
      sv.lensMat.color.copy(cHot);
      if (isDefusing) sv.lensMat.color.lerp(cDefuse, 0.72);
      sv.lensMat.color.multiplyScalar(HDR.objective * (0.72 + 0.68 * sharp));
      sv.beamMat.color.copy(cHot);
      if (isDefusing) sv.beamMat.color.lerp(cDefuse, 0.85);
      sv.beamMat.color.multiplyScalar(HDR.objective * 0.35);
      sv.beamMat.opacity = lowTier ? (0.16 + 0.14 * sharp) : (0.12 + 0.14 * sharp);
      sv.glowMat.color.copy(cAmber).lerp(cHot, sharp);
      if (isDefusing) sv.glowMat.color.lerp(cDefuse, 0.65);
      sv.glowMat.color.multiplyScalar(0.85);
      sv.glowMat.opacity = lowTier ? (0.28 + 0.18 * sharp) : (0.22 + 0.18 * sharp);
      sv.glowDisc.scale.set(r * 1.25, r * 1.25, 1);
      const wave = (nowMs * 0.0011) % 1;
      const wr = isDefusing ? r * (1.15 - wave * 0.95) : r * (0.16 + wave * 1.15);
      sv.waveRing.scale.set(wr, wr, 1);
      sv.waveMat.color.copy(cHot);
      if (isDefusing) sv.waveMat.color.lerp(cDefuse, 0.88);
      sv.waveMat.color.multiplyScalar(1.65);
      sv.waveMat.opacity = (1 - wave) * (lowTier ? 0.92 : 0.85);

      // Repurpose armArc as live draining outer perimeter fuse ring while armed.
      if (fuseFrac < 0.35) {
        const critT = clamp((0.35 - fuseFrac) / 0.35, 0, 1);
        sv.armMat.color.copy(cHot).lerp(cCrit, critT).multiplyScalar(lowTier ? 1.0 : 1.2);
      } else {
        const warmT = clamp((1.0 - fuseFrac) / 0.65, 0, 1);
        sv.armMat.color.copy(cAmber).lerp(cHot, warmT).multiplyScalar(lowTier ? 1.0 : 1.2);
      }
      const fuseSegs = Math.round(fuseFrac * ARC_SEGMENTS);
      sv.armGeom.setDrawRange(0, fuseSegs * 6);
      sv.armArc.visible = fuseSegs > 0;
      sv.defuseMat.color.copy(cDefuse).multiplyScalar(lowTier ? 1.0 : 1.25);
      const defSegs = isDefusing ? Math.round(clamp(defuseProg, 0, 1) * ARC_SEGMENTS) : 0;
      sv.defuseGeom.setDrawRange(0, defSegs * 6);
      sv.defuseArc.visible = defSegs > 0;
    } else {
      const planting = prog > 0.01;
      const blink = planting ? 0.5 + 0.5 * Math.sin(nowMs * 0.012) : 0;
      if (planting) {
        const ps = 0.55 + 0.45 * clamp(prog, 0, 1);
        sv.c4Mesh.scale.setScalar(ps);
        sv.c4GlowU.value.copy(cAmber).multiplyScalar(0.9 + 1.1 * blink);
        sv.beaconGlowU.value.copy(cAmber).multiplyScalar(HDR.objective * (0.45 + 0.55 * blink));
      } else {
        sv.beaconGlowU.value.copy(cAmber).multiplyScalar(0.45);
      }
      sv.defuseMesh.visible = false;
      sv.glowDisc.renderOrder = 0;
      sv.glowDisc.position.y = 0.03;
      sv.beam.visible = false;
      sv.waveRing.visible = false;
      sv.waveRing.renderOrder = 0;
      sv.waveRing.position.y = 0.05;
      sv.lensMat.color.copy(cAmber).multiplyScalar(planting ? 1.0 + 0.8 * blink : 0.85);
      sv.beamMat.opacity = 0;
      sv.glowMat.color.copy(cAmber);
      sv.glowMat.opacity = planting ? 0.14 + 0.1 * blink : 0.07;
      sv.glowDisc.scale.set(r * 0.5, r * 0.5, 1);
      sv.waveMat.opacity = 0;

      sv.armMat.color.copy(cHot).multiplyScalar(lowTier ? 1.0 : 1.3);
      const armSegs = planting ? Math.round(clamp(prog, 0, 1) * ARC_SEGMENTS) : 0;
      sv.armGeom.setDrawRange(0, armSegs * 6);
      sv.armArc.visible = armSegs > 0;
      sv.defuseGeom.setDrawRange(0, 0);
      sv.defuseArc.visible = false;
    }

    const fuseTenths = isArmed ? Math.max(0, Math.round((fuseRem || 0) * 10 / POLICY_HZ)) : -1;
    const key = `${isArmed ? 1 : 0}_${fuseTenths}_${Math.round(clamp(prog || 0, 0, 1) * 20)}_${Math.round(clamp(defuseProg || 0, 0, 1) * 20)}_${urgencyBand}`;
    if (key !== sv.lastKey) {
      sv.lastKey = key;
      drawSiteLabel(sv, isArmed, fuseTenths, prog || 0, defuseProg || 0, urgencyBand, fuseFrac);
    }
  }

  // ================= ATMOSPHERE: dust motes in the key light (one draw call) =====
  let motes = null;
  const moteBaseCount = highTier ? 260 : 130;
  const moteMaxCount = moteBaseCount * 2;
  if (!lowTier) {
    const count = moteMaxCount;
    const pos = new Float32Array(count * 3);
    const seed = new Float32Array(count * 3);
    const rng = makeRng(0xd057);
    for (let i = 0; i < count; i++) {
      pos[i * 3] = rng();
      pos[i * 3 + 1] = rng();
      pos[i * 3 + 2] = rng();
      seed[i * 3] = rng();
      seed[i * 3 + 1] = rng();
      seed[i * 3 + 2] = rng();
    }
    const geom = keep(new THREE.BufferGeometry());
    geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geom.setAttribute('aSeed', new THREE.BufferAttribute(seed, 3));
    geom.setDrawRange(0, moteBaseCount);
    const mat = keep(new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uSize: { value: 3 },
        uBounds: { value: new THREE.Vector3(64, 3.4, 64) },
        uColor: { value: new THREE.Color(PALETTE.keyLight) },
      },
      vertexShader: /* glsl */ `
        uniform float uTime;
        uniform float uSize;
        uniform vec3 uBounds;
        attribute vec3 aSeed;
        varying float vAlpha;
        void main() {
          // Slow drift down-sun with a lazy wobble; positions wrap inside the arena box.
          vec3 p = position;
          p.x = fract(p.x + uTime * 0.0016 * (0.4 + aSeed.x) + 0.012 * sin(uTime * 0.21 * (0.5 + aSeed.y) + aSeed.z * 6.283));
          p.z = fract(p.z + uTime * 0.0011 * (0.4 + aSeed.z) + 0.012 * cos(uTime * 0.17 * (0.5 + aSeed.x) + aSeed.y * 6.283));
          p.y = 0.12 + 0.88 * (0.5 + 0.5 * sin(aSeed.y * 6.283 + uTime * 0.09 * (0.3 + aSeed.x)));
          p *= uBounds;
          vAlpha = 0.25 + 0.75 * (0.5 + 0.5 * sin(uTime * 0.7 * (0.3 + aSeed.x) + aSeed.z * 40.0));
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
          gl_PointSize = uSize * (0.55 + aSeed.y);
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        varying float vAlpha;
        void main() {
          float d = length(gl_PointCoord - 0.5);
          float a = smoothstep(0.5, 0.08, d) * vAlpha * 0.26;
          gl_FragColor = vec4(uColor * a, a);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    }));
    motes = new THREE.Points(geom, mat);
    motes.frustumCulled = false;
    motes.renderOrder = 4;
    scene.add(motes);
  }

  /** Per frame: only uniforms, breached-door tumble and sprite scale change. Time is frozen in test mode for stable captures. */
  function update(nowSec, camZoom, worldPerPx) {
    const zBoost = Math.pow(clamp(camZoom || 1, 0.85, 4.0), 0.16);
    const wpp = worldPerPx > 0 ? worldPerPx : 0.07;
    for (let i = 0; i < sites.length; i++) {
      const sv = sites[i];
      if (!sv.group.visible) continue;
      const sh = sv.isUrgent
        ? clamp(30 * zBoost * wpp, 0.72, 3.10)
        : clamp(22 * zBoost * wpp, 0.55, 2.30);
      sv.sprite.scale.set(sh * 2.0, sh, 1);
    }
    const dt = lastEnvNowSec >= 0 ? clamp(nowSec - lastEnvNowSec, 0, 0.1) : 0;
    lastEnvNowSec = nowSec;
    if (doorInst && doorRecords.length && dt > 0) {
      let dirty = false;
      for (let i = 0; i < doorRecords.length; i++) {
        const rec = doorRecords[i];
        if (!rec.animating) continue;
        rec.animT += dt;
        if (rec.animT >= DOOR_BREACH_DURATION_S) {
          doorInst.setMatrixAt(rec.instIdx, rec.breachMat4);
          rec.animating = false;
        } else {
          evalDoorPose(rec, rec.animT, _dummy);
          doorInst.setMatrixAt(rec.instIdx, _dummy.matrix);
        }
        dirty = true;
      }
      if (dirty) doorInst.instanceMatrix.needsUpdate = true;
    }
    if (!motes) return;
    motes.material.uniforms.uTime.value = testMode ? 0 : nowSec;
    motes.material.uniforms.uSize.value = renderer.getPixelRatio() * 2.6 * Math.sqrt(Math.max(0.5, camZoom));
  }

  function dispose() {
    clear();
    for (const entry of floorCache.values()) {
      try { entry.tex?.dispose(); } catch (_) {}
    }
    floorCache.clear();
    floorTex = null;
    for (const entry of roofCache.values()) {
      try { entry.tex?.dispose(); } catch (_) {}
    }
    roofCache.clear();
    roofTex = null;
    for (const geo of cachedGeoms) {
      try { geo.dispose(); } catch (_) {}
    }
    cachedGeoms.clear();
    wallGeoCache.clear();
    for (const entry of rimCache.values()) {
      try { entry.tex?.dispose(); } catch (_) {}
    }
    rimCache.clear();
    rimTex = null;
    for (const tex of tableCache.values()) {
      try { tex?.dispose(); } catch (_) {}
    }
    tableCache.clear();
    tableTex = null;
    for (const mat of floorMats.values()) {
      try { mat?.dispose(); } catch (_) {}
    }
    floorMats.clear();
    rimNoiseCanvas = null;
    tableNoiseCanvas = null;
    for (const grain of Object.values(yardGrains)) grain.dispose();
    yardGrain = null;
    for (const bundle of styleTexCache.values()) {
      if (!bundle) continue;
      try { if (bundle.side) bundle.side.dispose(); } catch (_) {}
      try { if (bundle.top) bundle.top.dispose(); } catch (_) {}
      try { if (bundle.wood) bundle.wood.dispose(); } catch (_) {}
    }
    styleTexCache.clear();
    for (let i = 0; i < sites.length; i++) scene.remove(sites[i].group);
    if (motes) scene.remove(motes);
    for (let i = 0; i < persistent.length; i++) {
      try { persistent[i].dispose(); } catch (_) {}
    }
  }

  return {
    hemiLight, keyLight, rimLight, fillLight,
    thinCoverMat, lowCoverMat,
    build, clear, syncDoors, updateSite, update, dispose,
    hasMap: () => floorMesh !== null,
    matchesMap,
    /** Resolves when every picture the current map needs has arrived. */
    whenReady: () => Promise.all([yardGrain?.ready, facade?.ready, roofs.ready]),
    getStats: () => ({ lastBakeMs, mapW: curW, mapH: curH }),
  };
}
