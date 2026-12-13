/**
 * TactiSwarm 2.5D Tactical Diorama Renderer (Three.js r170 ESM)
 *
 * Self-contained, 100% pooled WebGL diorama view matching the exact 1:1 North-Up
 * coordinate system, snapshot schema, and visual language of the 2D arena.
 *
 * Coordinate convention:
 *   Sim (x, y) in [0, 64] x [0, 64]  <->  Three.js (x, height, y)
 *   +X = East, +Z = South, -Z = North, +Y = Up.
 *   Operator weapon meshes point along +X, so rotation.y = -aim maps +X to
 *   (cos(aim), 0, sin(aim)) matching sim aim=0 (+X) and aim=+pi/2 (+Y / +Z).
 */
import * as THREE from './vendor/three.module.min.js';
import { OVERLAY_LAYER, WORLD_LAYER, pickQuality } from './diorama/common.js?v=9';
import { createPost, createStudioEnvironment, maxPixelRatio, probeRendererString } from './diorama/post.js?v=9';
import { createVfx } from './diorama/vfx.js?v=9';
import { createEnvironment } from './diorama/environment.js?v=9';
import { createOperators } from './diorama/operators.js?v=9';

// ================= TILE & RULE CONSTANTS =================
const MAP_DEFAULT_W = 64;
const MAP_DEFAULT_H = 64;
const POLICY_HZ = 20;

const TILE_EMPTY = 0;
const TILE_WALL = 1;
const TILE_THIN_COVER = 2;
const TILE_SITE_A = 3;
const TILE_SITE_B = 4;
const TILE_SPAWN_BLUE = 5;
const TILE_SPAWN_RED = 6;
const TILE_LOW_COVER = 7;
const TILE_DOOR = 8;

const RULE_PAPER_WALLS = 1 << 0;
const LEGACY_FUSE_TICKS = 240;

const WEAPON_SHORT = ['SG', 'AR', 'DMR'];
const TIGHT_SPREAD_RAD = (3.0 * Math.PI) / 180.0;

// Camera geometry: North-Up 2.5D orthographic @ 48 deg pitch, 0 deg yaw
const PITCH_RAD = (48 * Math.PI) / 180;
const SIN_PITCH = Math.sin(PITCH_RAD);
const COS_PITCH = Math.cos(PITCH_RAD);
const CAM_DIST = 68;
const BASE_HALF_EXTENT = 30.2;

// Pool sizes (strictly pre-allocated, zero per-frame allocations)
const MAX_OPERATORS = 16;
const MAX_DOWNED = 16;
const MAX_TRACERS = 48;
const MAX_MUZZLE_LIGHTS = 4;
const MAX_SMOKES = 12;
const MAX_FLASH_CANISTERS = 8;
const MAX_FLASH_DOMES = 4;
const MAX_HEAL_TETHERS = 6;
const MAX_DROPS = 24;
const MAX_VISION_CONES = 16;
const MAX_VISION_RAYS = 48;
const MAX_GHOSTS = 16;
const MAX_SPLINTERS = 64;
const MAX_SPARKS = 48;
const MAX_PULSE_RINGS = 12;
const MAX_FRAME_RINGS = 20;
const MAX_SOUND_RINGS = 6;
const MAX_RADIO_BUBBLES = 6;

const RADIO_CAT_COLOR = {
  combat: '#fb7185',
  utility: '#f59e0b',
  medical: '#34d399',
  move: '#38bdf8',
  emergent: '#a78bfa',
};

function traceRoundedRect(g, x, y, w, h, r) {
  const rad = Math.min(r, w * 0.5, h * 0.5);
  g.beginPath();
  g.moveTo(x + rad, y);
  g.arcTo(x + w, y, x + w, y + h, rad);
  g.arcTo(x + w, y + h, x, y + h, rad);
  g.arcTo(x, y + h, x, y, rad);
  g.arcTo(x, y, x + w, y, rad);
  g.closePath();
}

// ================= MODULE-SCOPE SCRATCH OBJECTS =================
// Never allocate THREE.* objects inside render() or onEvent().
const _v0 = new THREE.Vector3();
const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _xAxis = new THREE.Vector3(1, 0, 0);
const _yAxis = new THREE.Vector3(0, 1, 0);
const _q0 = new THREE.Quaternion();
const _m0 = new THREE.Matrix4();
const _dummy = new THREE.Object3D();
const _c0 = new THREE.Color();
const _raycaster = new THREE.Raycaster();
const _ndc = new THREE.Vector2();
const _aimPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -0.85);
const _hitPt = new THREE.Vector3();
// Arena clipping planes keep sound/pulse rings strictly inside [0, curMapW] x [0, curMapH]
const arenaClipPlanes = [
  new THREE.Plane(new THREE.Vector3(1, 0, 0), 0),
  new THREE.Plane(new THREE.Vector3(-1, 0, 0), MAP_DEFAULT_W),
  new THREE.Plane(new THREE.Vector3(0, 0, 1), 0),
  new THREE.Plane(new THREE.Vector3(0, 0, -1), MAP_DEFAULT_H),
];

// ================= MATH HELPERS =================
function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function wrapPi(a) {
  let r = ((a + Math.PI) % (Math.PI * 2)) - Math.PI;
  if (r < -Math.PI) r += Math.PI * 2;
  return r;
}

function isPointVisibleToSquad(px, py, observers, obsCount, baseFovDeg, visRange) {
  for (let i = 0; i < obsCount; i++) {
    const ag = observers[i];
    if (!ag || !ag.alive) continue;
    const dx = px - ag.x;
    const dy = py - ag.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 0.85) return true;
    if (dist > visRange + 0.6) continue;
    const fov = baseFovDeg + (ag.role === 2 ? 20 : 0);
    const half = (fov * Math.PI) / 360;
    const rel = wrapPi(Math.atan2(dy, dx) - ag.aim);
    if (Math.abs(rel) > half + 0.05) continue;
    const rays = ag.rays;
    if (!rays || rays.length === 0) return true;
    const frac = ((rel + half) / Math.max(1e-5, 2 * half)) * (rays.length - 1);
    const i0 = clamp(Math.floor(frac), 0, rays.length - 1);
    const i1 = clamp(i0 + 1, 0, rays.length - 1);
    const al = clamp(frac - i0, 0, 1);
    const d0 = Math.hypot(rays[i0][0] - ag.x, rays[i0][1] - ag.y);
    const d1 = Math.hypot(rays[i1][0] - ag.x, rays[i1][1] - ag.y);
    const rDist = d0 * (1 - al) + d1 * al;
    if (dist <= rDist + 0.95) return true;
  }
  return false;
}

function soundVisualRadius(rawR) {
  const r = Math.max(0, Number(rawR) || 0);
  return clamp(1.6 + Math.log2(1 + r) * 1.15, 1.6, 5.6);
}

function createUnitCircleLineGeometry(segments = 48) {
  const positions = new Float32Array(segments * 3);
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    positions[i * 3] = Math.cos(a);
    positions[i * 3 + 1] = 0;
    positions[i * 3 + 2] = Math.sin(a);
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  return geom;
}

function createCornerBracketGeometry(halfSize = 0.62, arm = 0.24) {
  const r = halfSize;
  const positions = new Float32Array([
    // Top-left (-r, -r)
    -r, 0, -r + arm,  -r, 0, -r,
    -r, 0, -r,        -r + arm, 0, -r,
    // Top-right (+r, -r)
    r - arm, 0, -r,    r, 0, -r,
    r, 0, -r,          r, 0, -r + arm,
    // Bottom-left (-r, +r)
    -r, 0, r - arm,   -r, 0, r,
    -r, 0, r,         -r + arm, 0, r,
    // Bottom-right (+r, +r)
    r - arm, 0, r,     r, 0, r,
    r, 0, r,           r, 0, r - arm,
  ]);
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  return geom;
}

// ================= PROCEDURAL TEXTURE GENERATORS =================
function createWeaponTagTexture(label) {
  const c = document.createElement('canvas');
  c.width = 96;
  c.height = 40;
  const g = c.getContext('2d');
  g.clearRect(0, 0, 96, 40);
  g.fillStyle = 'rgba(8, 14, 24, 0.88)';
  g.fillRect(10, 6, 76, 28);
  g.strokeStyle = 'rgba(251, 191, 36, 0.85)';
  g.lineWidth = 2;
  g.strokeRect(11, 7, 74, 26);
  g.fillStyle = '#fde68a';
  g.font = '900 18px ui-monospace, Menlo, monospace';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(label, 48, 21);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createArcBufferGeometry(segments, innerR, outerR) {
  // Pre-allocated dynamic radial progress ring lying in XZ plane at y = 0.
  // Sweeps clockwise from North (-Z) as drawRange increases.
  const vertCount = segments * 6;
  const positions = new Float32Array(vertCount * 3);
  const step = (Math.PI * 2) / segments;
  let ptr = 0;
  for (let i = 0; i < segments; i++) {
    const a0 = -Math.PI * 0.5 + i * step;
    const a1 = a0 + step;
    const c0 = Math.cos(a0), s0 = Math.sin(a0);
    const c1 = Math.cos(a1), s1 = Math.sin(a1);
    const ix0 = c0 * innerR, iz0 = s0 * innerR;
    const ox0 = c0 * outerR, oz0 = s0 * outerR;
    const ix1 = c1 * innerR, iz1 = s1 * innerR;
    const ox1 = c1 * outerR, oz1 = s1 * outerR;
    // Tri 1
    positions[ptr++] = ix0; positions[ptr++] = 0; positions[ptr++] = iz0;
    positions[ptr++] = ox0; positions[ptr++] = 0; positions[ptr++] = oz0;
    positions[ptr++] = ox1; positions[ptr++] = 0; positions[ptr++] = oz1;
    // Tri 2
    positions[ptr++] = ix0; positions[ptr++] = 0; positions[ptr++] = iz0;
    positions[ptr++] = ox1; positions[ptr++] = 0; positions[ptr++] = oz1;
    positions[ptr++] = ix1; positions[ptr++] = 0; positions[ptr++] = iz1;
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setDrawRange(0, 0);
  return geom;
}

// ================= MAIN FACTORY =================
export function createDiorama3D(canvas, opts = {}) {
  const testMode = Boolean(opts && opts.testMode);
  let qualityRequest = opts && opts.quality;
  if (!qualityRequest) {
    try { qualityRequest = new URLSearchParams(window.location.search).get('quality'); } catch (_) {}
  }

  // 1. WebGLRenderer & SwiftShader detection. A throwaway context tells us the tier
  // first: with post-processing on, MSAA lives in the HDR world target, so the
  // canvas itself needs no antialiasing (saves a 4x backbuffer at DPR 2).
  let rendererStr = probeRendererString();
  const probedQuality = pickQuality(qualityRequest, /swiftshader|llvmpipe|software/i.test(rendererStr));
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: probedQuality === 'low',
    alpha: false,
    powerPreference: 'high-performance',
    preserveDrawingBuffer: testMode,
  });

  const gl = renderer.getContext();
  if (!rendererStr) {
    try {
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      if (dbg) rendererStr = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '');
    } catch (_) {}
  }
  if (!rendererStr) {
    try { rendererStr = String(gl.getParameter(gl.RENDERER) || ''); } catch (_) {}
  }
  const isSwiftShader = /swiftshader|llvmpipe|software/i.test(rendererStr);
  // 'low' | 'medium' | 'high' (?quality= overrides; SwiftShader is always 'low').
  const quality = pickQuality(qualityRequest, isSwiftShader);

  // HDR post (viewer/diorama/post.js) on 'medium'/'high'. It tone-maps and sRGB-encodes
  // in its own composite, so the renderer's own tone mapping is off there: it would
  // only touch the overlay pass (HUD, tags), which must stay untouched. 'low' keeps
  // the renderer's ACES straight to the canvas.
  const post = createPost(renderer, {
    quality,
    testMode,
    tonemap: (() => { try { return new URLSearchParams(window.location.search).get('tonemap'); } catch (_) { return null; } })(),
  });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = post.enabled ? THREE.NoToneMapping : THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = post.enabled ? 1.0 : 1.12;
  if (!post.enabled) post.info.exposure = renderer.toneMappingExposure;
  renderer.localClippingEnabled = true;
  renderer.setClearColor(0x060a10, 1);
  // getStats() reports the whole frame (world + post + overlay), not the last pass.
  renderer.info.autoReset = false;

  if (!isSwiftShader) {
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
  } else {
    renderer.shadowMap.enabled = false;
  }

  // 2. Scene & North-Up 2.5D Orthographic Camera
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x060a10);

  let viewWidth = Math.max(1, canvas.clientWidth || canvas.width || 640);
  let viewHeight = Math.max(1, canvas.clientHeight || canvas.height || 640);

  const camera = new THREE.OrthographicCamera(-34.5, 34.5, 34.5, -34.5, 1, 220);
  let camTargetX = 32;
  let camTargetZ = 32;
  let goalTargetX = 32;
  let goalTargetZ = 32;
  let camZoom = 1.0;
  let goalZoom = 1.0;
  let followAgentId = null;
  // Critically damped spring state (no overshoot, no idle drift: once the goal is
  // reached the camera is exactly still, which also keeps test captures stable).
  let camVelX = 0;
  let camVelZ = 0;
  let camVelZoom = 0;
  const CAM_SMOOTH_FREE = 0.085; // seconds: pan / zoom
  const CAM_SMOOTH_FOLLOW = 0.24; // seconds: following an operator
  // Last pointer position over the canvas (NDC), for zoom-to-cursor.
  let pointerNdcX = 0;
  let pointerNdcY = 0;
  let pointerInside = false;
  function onCamPointerMove(e) {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    pointerNdcX = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    pointerNdcY = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    pointerInside = true;
  }
  function onCamPointerLeave() {
    pointerInside = false;
  }
  canvas.addEventListener('pointermove', onCamPointerMove, { passive: true });
  canvas.addEventListener('pointerleave', onCamPointerLeave, { passive: true });

  // One step of a critically damped spring toward `goal` (Game Programming Gems 4, 1.10).
  let _springV = 0;
  function springToward(cur, goal, vel, smoothTime, dt) {
    const omega = 2 / smoothTime;
    const x = omega * dt;
    const decay = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
    const change = cur - goal;
    const temp = (vel + omega * change) * dt;
    _springV = (vel - omega * temp) * decay;
    return goal + (change + temp) * decay;
  }
  function stepCamera(dt) {
    const following = followAgentId !== null;
    const smooth = following ? CAM_SMOOTH_FOLLOW : CAM_SMOOTH_FREE;
    camTargetX = springToward(camTargetX, goalTargetX, camVelX, smooth, dt);
    camVelX = _springV;
    camTargetZ = springToward(camTargetZ, goalTargetZ, camVelZ, smooth, dt);
    camVelZ = _springV;
    camZoom = springToward(camZoom, goalZoom, camVelZoom, CAM_SMOOTH_FREE, dt); // same time constant as the pan, so the cursor point stays roughly put
    camVelZoom = _springV;
    // Snap when settled so sub-pixel creep never re-renders a "moving" camera.
    if (Math.abs(camTargetX - goalTargetX) < 1e-4 && Math.abs(camVelX) < 1e-3) { camTargetX = goalTargetX; camVelX = 0; }
    if (Math.abs(camTargetZ - goalTargetZ) < 1e-4 && Math.abs(camVelZ) < 1e-3) { camTargetZ = goalTargetZ; camVelZ = 0; }
    if (Math.abs(camZoom - goalZoom) < 1e-5 && Math.abs(camVelZoom) < 1e-4) { camZoom = goalZoom; camVelZoom = 0; }
  }

  function updateCameraTransform(shakeX, shakeY) {
    const aspect = viewWidth / Math.max(1, viewHeight);
    let halfW, halfH;
    if (aspect >= 1) {
      halfH = BASE_HALF_EXTENT / camZoom;
      halfW = halfH * aspect;
    } else {
      halfW = BASE_HALF_EXTENT / camZoom;
      halfH = halfW / aspect;
    }
    camera.left = -halfW;
    camera.right = halfW;
    camera.top = halfH;
    camera.bottom = -halfH;
    camera.updateProjectionMatrix();

    const tx = camTargetX + (shakeX || 0);
    const tz = camTargetZ + (shakeY || 0);
    camera.position.set(tx, CAM_DIST * SIN_PITCH, tz + CAM_DIST * COS_PITCH);
    camera.up.set(0, 1, 0);
    camera.lookAt(tx, 0, tz);
    camera.updateMatrixWorld();
  }

  // 3. Lighting rig, static map, bomb sites and atmosphere live in diorama/environment.js.
  //    mapGroup is created here so the environment can fill it.
  const mapGroup = new THREE.Group();
  scene.add(mapGroup);
  const env = createEnvironment({
    scene,
    mapGroup,
    renderer,
    quality,
    testMode,
    createArcGeometry: createArcBufferGeometry,
  });
  const { hemiLight, keyLight, rimLight } = env;
  const warmFillLight = env.fillLight;

  // Track disposable shared resources for clean dispose()
  const disposableGeoms = [];
  const disposableMats = [];
  const disposableTexs = [];
  function trackGeom(g) { disposableGeoms.push(g); return g; }
  function trackMat(m) { disposableMats.push(m); return m; }
  function trackTex(t) { disposableTexs.push(t); return t; }

  // 4. Shared Architectural Textures, Geometries & Materials
  const dropTagTex = [
    trackTex(createWeaponTagTexture('SG')),
    trackTex(createWeaponTagTexture('AR')),
    trackTex(createWeaponTagTexture('DMR')),
  ];

  // Thin-cover material handle: render() drives its emissive for the paper-walls rule.
  const thinCoverMat = env.thinCoverMat;

  let curMapW = MAP_DEFAULT_W;
  let curMapH = MAP_DEFAULT_H;
  let prevTiles = null;

  // 5. Bomb sites: see environment.js (updateSite).

  // 6. Operators slice (viewer/diorama/operators.js): rigs, corpses (downed pool), ground
  // decals, see-through silhouettes, constant-pixel HUD bars and team vision cones.
  const ops = createOperators({
    scene,
    renderer,
    camera,
    trackGeom,
    trackMat,
    maxOperators: MAX_OPERATORS,
    maxDowned: MAX_DOWNED,
    maxCones: MAX_VISION_CONES,
    maxRays: MAX_VISION_RAYS,
  });
  function clearDownedPool() {
    ops.clearDowned();
  }
  function recordDowned(agentId, x, y, aim, team) {
    ops.recordDowned(agentId, x, y, aim, team);
  }
  // Shared meshes still used by the heal-tether and floor weapon-pickup pools.
  const sgBodyGeom = trackGeom(new THREE.BoxGeometry(0.62, 0.13, 0.13));
  const arBodyGeom = trackGeom(new THREE.BoxGeometry(0.84, 0.11, 0.10));
  const dmrBodyGeom = trackGeom(new THREE.BoxGeometry(1.12, 0.09, 0.08));
  const matGunLight = trackMat(new THREE.MeshStandardMaterial({ color: 0xcbd5e1, roughness: 0.35, metalness: 0.65 }));
  const matPumpAmber = trackMat(new THREE.MeshStandardMaterial({ color: 0xb45309, roughness: 0.6, metalness: 0.15 }));
  const matScopeCyan = trackMat(new THREE.MeshStandardMaterial({
    color: 0x38bdf8,
    emissive: new THREE.Color(0x38bdf8),
    emissiveIntensity: 0.55,
    roughness: 0.2,
    metalness: 0.8,
  }));
  const floorRingGeom = trackGeom(new THREE.RingGeometry(0.58, 0.72, 24));
  const floorOuterRingGeom = trackGeom(new THREE.RingGeometry(0.76, 0.90, 24));

  // 7-11, 13, 15. Tracers, muzzle flashes, smoke, flashbangs, heal tethers, drops, belief
  // ghosts, radio bubbles, particles and rings are created by createVfx() (diorama/vfx.js).

  // 12. Vision cones: owned by the operators slice (ops, section 6).

  // 14. Human Aim Laser + Ground Dispersion Wedge + Target Reticle
  const humanGroup = new THREE.Group();
  humanGroup.visible = false;

  const laserGeom = trackGeom(new THREE.BoxGeometry(1, 0.045, 0.045));
  const laserMat = trackMat(new THREE.MeshBasicMaterial({
    color: 0x38bdf8,
    transparent: true,
    opacity: 0.55,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  }));
  const humanLaser = new THREE.Mesh(laserGeom, laserMat);
  humanLaser.renderOrder = 16;
  humanGroup.add(humanLaser);

  const humanWedgePos = new Float32Array(9);
  const humanWedgeGeom = trackGeom(new THREE.BufferGeometry());
  humanWedgeGeom.setAttribute('position', new THREE.BufferAttribute(humanWedgePos, 3));
  const humanWedgeMat = trackMat(new THREE.MeshBasicMaterial({
    color: 0x34d399,
    transparent: true,
    opacity: 0.22,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  }));
  const humanWedge = new THREE.Mesh(humanWedgeGeom, humanWedgeMat);
  humanWedge.frustumCulled = false;
  humanWedge.renderOrder = 16;
  humanGroup.add(humanWedge);

  const reticleGroup = new THREE.Group();
  const retRingMat = trackMat(new THREE.MeshBasicMaterial({
    color: 0x38bdf8,
    transparent: true,
    opacity: 0.92,
    depthTest: false,
    depthWrite: false,
    side: THREE.DoubleSide,
  }));
  const retRing = new THREE.Mesh(trackGeom(new THREE.RingGeometry(0.45, 0.56, 24)), retRingMat);
  retRing.rotation.x = -Math.PI / 2;
  retRing.renderOrder = 22;
  reticleGroup.add(retRing);

  const retTickGeom = trackGeom(new THREE.BoxGeometry(0.32, 0.02, 0.07));
  const tickOffsets = [
    [0.72, 0, 0],
    [-0.72, 0, 0],
    [0, 0.72, Math.PI / 2],
    [0, -0.72, Math.PI / 2],
  ];
  for (let i = 0; i < 4; i++) {
    const tk = new THREE.Mesh(retTickGeom, retRingMat);
    tk.position.set(tickOffsets[i][0], 0, tickOffsets[i][1]);
    tk.rotation.y = tickOffsets[i][2];
    tk.renderOrder = 22;
    reticleGroup.add(tk);
  }
  const retDotMat = trackMat(new THREE.MeshBasicMaterial({
    color: 0xfde047,
    depthTest: false,
    depthWrite: false,
  }));
  const retDot = new THREE.Mesh(trackGeom(new THREE.CircleGeometry(0.11, 12)), retDotMat);
  retDot.rotation.x = -Math.PI / 2;
  retDot.renderOrder = 23;
  reticleGroup.add(retDot);
  reticleGroup.position.y = 0.09;
  humanGroup.add(reticleGroup);
  scene.add(humanGroup);

  // Reused scratch buffers for per-frame visibility & lookups (ZERO allocations)
  const agentByIdSlot = new Array(32);
  const rigByIdSlot = new Array(32);
  const _muzzlePos = new Float32Array(3);
  const honestObsBuf = new Array(16);
  let curHonestTeam = -1;
  let curObsCount = 0;
  let curFovDeg = 100;
  let curVisRange = 26;
  function isVisibleInView(x, y, team) {
    if (curHonestTeam < 0) return true;
    if (team === curHonestTeam) return true;
    return isPointVisibleToSquad(x, y, honestObsBuf, curObsCount, curFovDeg, curVisRange);
  }
  let lastClockSec = performance.now() * 0.001;
  let lastProcessedTick = -1;
  let wasReplay = false;
  let disposed = false;

  // All transient / atmospheric VFX live in diorama/vfx.js (particles, tracers, smoke,
  // decals, flashbangs, bomb drama, drops, ghosts, radio bubbles, rings).
  const vfxMapSize = [MAP_DEFAULT_W, MAP_DEFAULT_H];
  const vfx = createVfx({
    scene,
    camera,
    quality,
    isVisibleInView,
    clipPlanes: arenaClipPlanes,
    getViewHeight: () => viewHeight,
    getMapSize: () => {
      vfxMapSize[0] = curMapW;
      vfxMapSize[1] = curMapH;
      return vfxMapSize;
    },
    getBubbleBaseY: (agentId) => {
      const rig = rigByIdSlot[agentId];
      return (rig && rig.hudSprite) ? rig.hudSprite.position.y : 1.75;
    },
    // World muzzle of the displayed operator standing at a tracer origin (same team, within
    // about a tile), so flashes and tracers leave the barrel whatever the shooter's posture.
    muzzleNear: (x, y, team, out) => {
      const list = vfxCtx.agents;
      if (!list) return false;
      let best = 1.25 * 1.25;
      let bestId = -1;
      for (let i = 0; i < vfxCtx.nAgents; i++) {
        const ag = list[i];
        if (!ag.alive || ag.downed || (ag.team || 0) !== (team || 0)) continue;
        const dx = ag.x - x;
        const dy = ag.y - y;
        const d2 = dx * dx + dy * dy;
        if (d2 < best) {
          best = d2;
          bestId = ag.id ?? i;
        }
      }
      return bestId >= 0 && ops.muzzleOf(bestId, out);
    },
  });
  const vfxCtx = {
    tick: 0, newTick: false, nowSec: 0, dt: 0, viewMode: 'xray', isReplay: false, humanActive: false,
    showGhosts: true, showRadio: true, showSoundRings: true, agents: null, nAgents: 0, agentById: agentByIdSlot,
  };

  function clearTransientVfx() {
    // The module decides what a wipe means: it ignores the per-tick requests of normal
    // replay playback so effects live as long as they do in live play.
    vfx.requestClear();
  }

  function clearStaticMapMeshes() {
    env.clear();
  }

  // ================= PUBLIC API =================
  function resize(width, height) {
    if (disposed) return;
    const w = Math.max(1, Math.floor(width || 1));
    const h = Math.max(1, Math.floor(height || 1));
    viewWidth = w;
    viewHeight = h;
    const dpr = Math.min(window.devicePixelRatio || 1, maxPixelRatio(quality, isSwiftShader));
    renderer.setPixelRatio(dpr);
    renderer.setSize(w, h, false);
    if (post.enabled) {
      renderer.getDrawingBufferSize(_postSize);
      post.setSize(_postSize.x, _postSize.y);
    }
    updateCameraTransform(0, 0);
  }

  function setMap(mapPayload) {
    if (disposed || !mapPayload || !mapPayload.tiles) return;
    const mapW = mapPayload.w || MAP_DEFAULT_W;
    const mapH = mapPayload.h || MAP_DEFAULT_H;
    const tiles = mapPayload.tiles;

    // Fast incremental door_breach path: NEVER rebuild static walls or floor texture!
    // Only the door leaf goes; jambs and lintel are part of the wall mesh and stay.
    if (
      mapPayload.reason === 'door_breach' &&
      env.hasMap() &&
      mapW === curMapW &&
      mapH === curMapH
    ) {
      // Breach debris comes from frame events in vfx.update (fog-gated, scrub-safe).
      env.syncDoors(tiles, null);
      if (prevTiles && prevTiles.length === tiles.length) {
        for (let i = 0; i < tiles.length; i++) prevTiles[i] = tiles[i];
      }
      return;
    }

    // Full static map rebuild
    clearStaticMapMeshes();
    clearDownedPool();
    clearTransientVfx();
    lastProcessedTick = -1;

    curMapW = mapW;
    curMapH = mapH;
    arenaClipPlanes[1].constant = curMapW;
    arenaClipPlanes[3].constant = curMapH;
    if (followAgentId === null) {
      goalTargetX = curMapW * 0.5;
      goalTargetZ = curMapH * 0.5;
    }
    prevTiles = new Uint8Array(tiles.length);
    for (let i = 0; i < tiles.length; i++) prevTiles[i] = tiles[i];

    // Floor bake, merged walls, props, frame/plinth/table, light fit.
    env.build(mapPayload);
  }

  function syncDoorTiles(tiles) {
    if (disposed || !tiles) return;
    env.syncDoors(tiles, null);
    if (prevTiles && prevTiles.length === tiles.length) {
      for (let i = 0; i < tiles.length; i++) prevTiles[i] = tiles[i];
    }
  }

  function onEvent(ev) {
    if (disposed || !ev) return;
    const type = ev.type || ev.kind;
    if (!type) return;
    // Shots, tracers, flash pops, kill rings and bomb beats are driven from frame data
    // inside vfx.update() (scrub replay never delivers events); only what the frame
    // cannot tell is taken from events here.
    if (type === 'kill') {
      if (ev.id !== undefined) {
        recordDowned(ev.id, Number(ev.x) || 0, Number(ev.y) || 0, ev.aim || 0, ev.team || 0);
      }
    } else {
      vfx.onEvent(type, ev);
    }
  }

  function render(frame, state) {
    if (disposed) return;
    const st = state || {};
    const nowMs = typeof st.now === 'number' ? st.now : performance.now();
    const nowSec = nowMs * 0.001;
    const dt = clamp(typeof st.dt === 'number' ? st.dt : Math.max(0.001, nowSec - lastClockSec), 0.001, 0.1);
    lastClockSec = nowSec;

    // Optional declarative camera follow override from state
    if (st.followAgentId !== undefined) {
      const rawId = st.followAgentId === null ? null : Number(st.followAgentId);
      const nextFollow = (rawId === null || Number.isNaN(rawId)) ? null : rawId;
      if (nextFollow !== null && nextFollow !== followAgentId && goalZoom < 1.25) {
        goalZoom = 1.45;
      }
      followAgentId = nextFollow;
    }

    if (!frame) {
      stepCamera(dt);
      updateCameraTransform(st.shakeX || 0, st.shakeY || 0);
      renderFrame();
      window.__dioramaFrames = (window.__dioramaFrames || 0) + 1;
      return;
    }

    const viewMode = st.viewMode || 'xray';
    const showGhosts = st.showGhosts !== false;
    const showRadio = st.showRadio !== false;
    const humanActive = Boolean(st.humanActive);
    const isReplay = Boolean(st.isReplay);
    const ruleFlags = st.ruleFlags ?? frame.rule_flags ?? 0;
    const fovDeg = frame.fov_deg || 100;
    const visRange = frame.vision_range || 26;

    // Reset round-persistent downed markers on fresh round start & reconcile on replay/rewind
    const tick = frame.tick ?? 0;
    const tickRewound = tick < lastProcessedTick;
    if (tick <= 2 && lastProcessedTick > 2) {
      clearDownedPool();
      clearTransientVfx();
    } else if (tickRewound || (isReplay && (!wasReplay || tick !== lastProcessedTick))) {
      clearTransientVfx();
    }

    // 2. Index agents & build honest-view observer list without allocating arrays
    const agents = frame.agents || [];
    const nAgents = Math.min(agents.length, MAX_OPERATORS);
    for (let i = 0; i < 32; i++) {
      agentByIdSlot[i] = null;
      rigByIdSlot[i] = null;
    }
    curObsCount = 0;
    curHonestTeam = viewMode === 'blue' ? 1 : viewMode === 'red' ? 0 : -1;
    curFovDeg = fovDeg;
    curVisRange = visRange;

    for (let i = 0; i < nAgents; i++) {
      const ag = agents[i];
      const aid = ag.id ?? i;
      if (aid >= 0 && aid < 32) agentByIdSlot[aid] = ag;
      if (curHonestTeam >= 0 && ag.team === curHonestTeam) {
        honestObsBuf[curObsCount++] = ag;
      }
    }

    // Corpses (round-persistent, reconciled on replay/rewind), shot/hit detection per tick
    ops.beginFrame(frame, agents, nAgents, tick, agentByIdSlot, isReplay || tickRewound, nowSec);
    wasReplay = isReplay;

    // Camera follow steering & smooth pan/zoom interpolation (strictly respects honest-view FoW)
    if (followAgentId !== null && followAgentId >= 0 && followAgentId < 32) {
      const followed = agentByIdSlot[followAgentId];
      if (followed && followed.alive && !followed.downed && isVisibleInView(followed.x, followed.y, followed.team)) {
        const aim = followed.aim || 0;
        const desiredX = clamp(followed.x + Math.cos(aim) * 1.4, 6, curMapW - 6);
        const desiredZ = clamp(followed.y + Math.sin(aim) * 1.4, 6, curMapH - 6);
        // The spring does the smoothing (one filter, not two chained ones).
        goalTargetX = desiredX;
        goalTargetZ = desiredZ;
      }
    }
    stepCamera(dt);
    updateCameraTransform(st.shakeX || 0, st.shakeY || 0);

    // Paper walls emissive pulse
    if (ruleFlags & RULE_PAPER_WALLS) {
      thinCoverMat.emissiveIntensity = 0.25 + 0.25 * Math.sin(nowMs * 0.008);
    } else {
      thinCoverMat.emissiveIntensity = 0.04;
    }

    // 1. Sites A & B
    const siteAArmed = Boolean(frame.site_a_armed) || frame.armed_site === 1;
    const siteBArmed = Boolean(frame.site_b_armed) || frame.armed_site === 2;
    // Absent plant_fuse_ticks indicates a pre-#115 recording (legacy 240t fuse).
    const fuseTotal = (Number.isFinite(frame.plant_fuse_ticks) && frame.plant_fuse_ticks > 0)
      ? frame.plant_fuse_ticks
      : LEGACY_FUSE_TICKS;
    env.updateSite(0, frame.site_a, frame.site_a_prog || 0, siteAArmed, frame.defuse_prog || 0, frame.fuse_remaining || 0, nowMs, fuseTotal);
    env.updateSite(1, frame.site_b, frame.site_b_prog || 0, siteBArmed, frame.defuse_prog || 0, frame.fuse_remaining || 0, nowMs, fuseTotal);
    env.update(nowSec, camZoom);

    // Determine human-controlled operator
    const humanIdx = typeof st.humanAgentIdx === 'number' ? st.humanAgentIdx : (frame.human_seat ?? -1);
    let humanAgent = null;

    // 3. Alive Operators & Vision Cones (operators slice)
    humanAgent = ops.update(frame, {
      agents,
      nAgents,
      dt,
      nowSec,
      viewMode,
      fovDeg,
      visRange,
      humanActive,
      humanIdx,
      followAgentId,
      isVisibleInView,
      rigByIdSlot,
    });

    // 4-9b, 11-14. All transient / atmospheric effects (diorama/vfx.js): tracers (once
    // per sim tick, fog-filtered), muzzle flashes, impacts, decals, smoke, flashbangs,
    // bomb drama, heal tethers, drops, belief ghosts, radio bubbles, sound/ping rings.
    vfxCtx.newTick = tick !== lastProcessedTick;
    lastProcessedTick = tick;
    vfxCtx.tick = tick;
    vfxCtx.nowSec = nowSec;
    vfxCtx.dt = dt;
    vfxCtx.viewMode = viewMode;
    vfxCtx.isReplay = isReplay;
    vfxCtx.humanActive = humanActive;
    vfxCtx.showGhosts = showGhosts;
    vfxCtx.showRadio = showRadio;
    vfxCtx.showSoundRings = st.showSoundRings !== false;
    vfxCtx.agents = agents;
    vfxCtx.nAgents = nAgents;
    vfx.update(frame, vfxCtx);

    // 10. Human Aim Laser + Ground Dispersion Wedge + Reticle
    if (humanActive && typeof st.mouseWorldX === 'number' && typeof st.mouseWorldY === 'number') {
      humanGroup.visible = true;
      const mx = clamp(st.mouseWorldX, 0, curMapW);
      const mz = clamp(st.mouseWorldY, 0, curMapH);
      reticleGroup.position.set(mx, 0.09, mz);
      reticleGroup.rotation.y = nowSec * 0.9;

      if (humanAgent && humanAgent.alive) {
        const dx = mx - humanAgent.x;
        const dz = mz - humanAgent.y;
        const dist = Math.hypot(dx, dz);
        if (dist > 0.2) {
          humanLaser.visible = true;
          // the laser leaves at barrel height (lower when kneeling or prone)
          const laserY = ops.muzzleOf(humanAgent.id ?? humanIdx, _muzzlePos) ? _muzzlePos[1] : 0.85;
          humanLaser.position.set((humanAgent.x + mx) * 0.5, laserY, (humanAgent.y + mz) * 0.5);
          _v0.set(dx / dist, 0, dz / dist);
          _q0.setFromUnitVectors(_xAxis, _v0);
          humanLaser.quaternion.copy(_q0);
          humanLaser.scale.set(dist, 1, 1);

          const sp = clamp(humanAgent.spread_rad ?? 0.045, 0.008, 0.45);
          const aimAng = Math.atan2(dz, dx);
          const wLen = Math.min(dist, 8.0);
          humanWedgePos[0] = humanAgent.x; humanWedgePos[1] = 0.06; humanWedgePos[2] = humanAgent.y;
          humanWedgePos[3] = humanAgent.x + Math.cos(aimAng - sp) * wLen;
          humanWedgePos[4] = 0.06;
          humanWedgePos[5] = humanAgent.y + Math.sin(aimAng - sp) * wLen;
          humanWedgePos[6] = humanAgent.x + Math.cos(aimAng + sp) * wLen;
          humanWedgePos[7] = 0.06;
          humanWedgePos[8] = humanAgent.y + Math.sin(aimAng + sp) * wLen;
          humanWedgeGeom.attributes.position.needsUpdate = true;
          humanWedgeMat.color.setHex(sp < TIGHT_SPREAD_RAD ? 0x34d399 : sp < 0.09 ? 0x38bdf8 : 0xf59e0b);
          humanWedge.visible = true;
        } else {
          humanLaser.visible = false;
          humanWedge.visible = false;
        }
      } else {
        humanLaser.visible = false;
        humanWedge.visible = false;
      }
    } else {
      humanGroup.visible = false;
    }

    // Final WebGL render passes + telemetry counter
    renderFrame();
    window.__dioramaFrames = (window.__dioramaFrames || 0) + 1;
  }

  // Procedural studio IBL (PMREM light-box) so metals, helmets and weapons reflect a
  // warm softbox and cool sky. Skipped on 'low' (SwiftShader). Render-target
  // contents die with the GL context, so it is rebuilt on restore.
  const studioEnv = createStudioEnvironment(renderer);
  if (quality !== 'low') {
    scene.environment = studioEnv.build();
    scene.environmentIntensity = studioEnv.intensity;
  }
  const _postSize = new THREE.Vector2();
  let contextLost = false;
  function onContextLost() { contextLost = true; }
  function onContextRestored() {
    contextLost = false;
    if (disposed) return;
    if (quality !== 'low') scene.environment = studioEnv.build();
  }
  canvas.addEventListener('webglcontextlost', onContextLost);
  canvas.addEventListener('webglcontextrestored', onContextRestored);

  // World pass (layer 0) through HDR post (or straight to the canvas on 'low'), then
  // crisp overlay pass (OVERLAY_LAYER: HP bars, tags, labels) on top without
  // clearing colour, at native DPR, no bloom / tone mapping.
  function renderWorld() {
    camera.layers.set(WORLD_LAYER);
    if (post.enabled) post.render(scene, camera, camZoom);
    else renderer.render(scene, camera);
  }
  function renderFrame() {
    if (contextLost) return;
    renderer.info.reset();
    renderWorld();
    const prevAutoClear = renderer.autoClear;
    const prevBackground = scene.background;
    renderer.autoClear = false;
    scene.background = null; // a Color background forces a clear even with autoClear off
    renderer.clearDepth();
    camera.layers.set(OVERLAY_LAYER);
    renderer.render(scene, camera);
    scene.background = prevBackground;
    renderer.autoClear = prevAutoClear;
    camera.layers.set(WORLD_LAYER);
  }

  function screenToWorld(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return { x: curMapW * 0.5, y: curMapH * 0.5 };
    }
    _ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    _ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    _raycaster.setFromCamera(_ndc, camera);
    const hit = _raycaster.ray.intersectPlane(_aimPlane, _hitPt);
    if (!hit) {
      return { x: clamp(camTargetX, 0, curMapW), y: clamp(camTargetZ, 0, curMapH) };
    }
    return {
      x: clamp(_hitPt.x, 0, curMapW),
      y: clamp(_hitPt.z, 0, curMapH),
    };
  }

  function handleWheel(deltaY) {
    const clamped = clamp(Number(deltaY) || 0, -240, 240);
    const factor = Math.exp(-clamped * 0.0014);
    const prevZoom = goalZoom;
    goalZoom = clamp(goalZoom * factor, 0.85, 2.5);
    if (followAgentId !== null || goalZoom === prevZoom) return;
    // Zoom to cursor: keep the ground point under the pointer fixed on screen.
    // A point at NDC (nx, ny) sits at target + (nx * halfW, -ny * halfH / sin(pitch)) / zoom.
    const aspect = viewWidth / Math.max(1, viewHeight);
    const halfH0 = aspect >= 1 ? BASE_HALF_EXTENT : BASE_HALF_EXTENT / aspect;
    const halfW0 = halfH0 * aspect;
    if (pointerInside) {
      const k = 1 / prevZoom - 1 / goalZoom;
      goalTargetX += pointerNdcX * halfW0 * k;
      goalTargetZ -= pointerNdcY * (halfH0 / SIN_PITCH) * k;
    }
    // Zooming back out re-centres: at zoom <= 1 the whole table is framed again.
    const range = clamp((goalZoom - 1.0) / 0.35, 0, 1);
    const maxOffX = goalZoom < prevZoom ? range * (curMapW * 0.5 - 10) : curMapW * 0.5 - 10;
    const maxOffZ = goalZoom < prevZoom ? range * (curMapH * 0.5 - 10) : curMapH * 0.5 - 10;
    goalTargetX = clamp(goalTargetX, curMapW * 0.5 - maxOffX, curMapW * 0.5 + maxOffX);
    goalTargetZ = clamp(goalTargetZ, curMapH * 0.5 - maxOffZ, curMapH * 0.5 + maxOffZ);
  }

  function panByScreenDelta(dx, dy) {
    followAgentId = null;
    const worldW = camera.right - camera.left;
    const worldH = camera.top - camera.bottom;
    const worldPerPxX = worldW / Math.max(1, viewWidth);
    const worldPerPxZ = (worldH / Math.max(1, viewHeight)) / SIN_PITCH;
    goalTargetX = clamp(goalTargetX - (Number(dx) || 0) * worldPerPxX, 10, curMapW - 10);
    goalTargetZ = clamp(goalTargetZ - (Number(dy) || 0) * worldPerPxZ, 10, curMapH - 10);
  }

  function resetCamera() {
    followAgentId = null;
    goalZoom = 1.0;
    goalTargetX = curMapW * 0.5;
    goalTargetZ = curMapH * 0.5;
  }

  function setFollowAgent(agentId, zoomOpt) {
    if (agentId === null || agentId === undefined) {
      followAgentId = null;
      return;
    }
    const numId = Number(agentId);
    if (Number.isNaN(numId)) {
      followAgentId = null;
      return;
    }
    followAgentId = numId;
    if (goalZoom < 1.25) {
      goalZoom = clamp(Number(zoomOpt) || 1.45, 1.0, 2.5);
    }
  }

  function getCameraState() {
    return {
      targetX: camTargetX,
      targetZ: camTargetZ,
      zoom: camZoom,
      goalZoom,
      followAgentId,
    };
  }

  function getCameraBounds() {
    const halfW = (camera.right - camera.left) * 0.5;
    const halfH = (camera.top - camera.bottom) * 0.5;
    const halfZ = halfH / SIN_PITCH;
    return {
      minX: clamp(camTargetX - halfW, 0, curMapW),
      maxX: clamp(camTargetX + halfW, 0, curMapW),
      minZ: clamp(camTargetZ - halfZ, 0, curMapH),
      maxZ: clamp(camTargetZ + halfZ, 0, curMapH),
      zoom: camZoom,
      followAgentId,
    };
  }

  function getStats() {
    return {
      isSwiftShader,
      quality,
      drawCalls: renderer.info.render.calls,
      triangles: renderer.info.render.triangles,
      programs: renderer.info.programs ? renderer.info.programs.length : 0,
      geometries: renderer.info.memory.geometries,
      textures: renderer.info.memory.textures,
      pixelRatio: renderer.getPixelRatio(),
      post: { ...post.info, environment: Boolean(scene.environment) },
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    canvas.removeEventListener('pointermove', onCamPointerMove);
    canvas.removeEventListener('pointerleave', onCamPointerLeave);
    env.dispose();
    vfx.dispose();
    ops.dispose();
    for (let i = 0; i < disposableGeoms.length; i++) {
      try { disposableGeoms[i].dispose(); } catch (_) {}
    }
    for (let i = 0; i < disposableMats.length; i++) {
      try { disposableMats[i].dispose(); } catch (_) {}
    }
    for (let i = 0; i < disposableTexs.length; i++) {
      try { disposableTexs[i].dispose(); } catch (_) {}
    }
    canvas.removeEventListener('webglcontextlost', onContextLost);
    canvas.removeEventListener('webglcontextrestored', onContextRestored);
    if (scene.environment === studioEnv.texture) scene.environment = null;
    studioEnv.dispose();
    post.dispose();
    renderer.dispose();
  }

  // Initialize viewport size & camera matrix cleanly
  resize(viewWidth, viewHeight);

  return {
    resize,
    setMap,
    onEvent,
    render,
    screenToWorld,
    handleWheel,
    panByScreenDelta,
    resetCamera,
    setFollowAgent,
    getCameraState,
    getCameraBounds,
    syncDoorTiles,
    getStats,
    dispose,
  };
}
