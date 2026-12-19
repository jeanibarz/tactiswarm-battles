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
import { OVERLAY_LAYER, WORLD_LAYER, pickQuality, setOverlay } from './diorama/common.js?v=25';
import { createPost, createStudioEnvironment, maxPixelRatio, probeRendererString } from './diorama/post.js?v=25';
import { createVfx } from './diorama/vfx.js?v=27';
import { createEnvironment } from './diorama/environment.js?v=27';
import { createOperators } from './diorama/operators.js?v=25';
import { agentBoreZ, isPointVisibleToSquad, lowCoverOccludesZ, SIGHT_Z_STAND } from './diorama/vlos.js?v=27';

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
const BASE_HALF_EXTENT = 26.8;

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
const _projPt = new THREE.Vector3();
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

function createReticleGeometry() {
  // Merged non-indexed XZ geometry: cyan ring + 4 ticks + central gold dot (1 draw call)
  const ringSegs = 24;
  const dotSegs = 12;
  const totalVerts = ringSegs * 6 + 4 * 6 + dotSegs * 3;
  const positions = new Float32Array(totalVerts * 3);
  const colors = new Float32Array(totalVerts * 3);
  let ptr = 0;

  function pushVert(x, y, z, r, g, b) {
    positions[ptr] = x;
    positions[ptr + 1] = y;
    positions[ptr + 2] = z;
    colors[ptr] = r;
    colors[ptr + 1] = g;
    colors[ptr + 2] = b;
    ptr += 3;
  }

  function pushQuadXZ(x0, z0, x1, z1, y, r, g, b) {
    pushVert(x0, y, z0, r, g, b);
    pushVert(x1, y, z0, r, g, b);
    pushVert(x1, y, z1, r, g, b);
    pushVert(x0, y, z0, r, g, b);
    pushVert(x1, y, z1, r, g, b);
    pushVert(x0, y, z1, r, g, b);
  }

  _c0.setHex(0x38bdf8);
  const cr = _c0.r, cg = _c0.g, cb = _c0.b;
  const ringStep = (Math.PI * 2) / ringSegs;
  for (let i = 0; i < ringSegs; i++) {
    const a0 = i * ringStep;
    const a1 = (i + 1) * ringStep;
    const c0 = Math.cos(a0), s0 = Math.sin(a0);
    const c1 = Math.cos(a1), s1 = Math.sin(a1);
    pushVert(c0 * 0.45, 0, s0 * 0.45, cr, cg, cb);
    pushVert(c0 * 0.56, 0, s0 * 0.56, cr, cg, cb);
    pushVert(c1 * 0.56, 0, s1 * 0.56, cr, cg, cb);
    pushVert(c0 * 0.45, 0, s0 * 0.45, cr, cg, cb);
    pushVert(c1 * 0.56, 0, s1 * 0.56, cr, cg, cb);
    pushVert(c1 * 0.45, 0, s1 * 0.45, cr, cg, cb);
  }

  // 4 tick quads (0.32 x 0.07 at +/-0.72 on X/Z)
  pushQuadXZ(0.72 - 0.16, -0.035, 0.72 + 0.16, 0.035, 0, cr, cg, cb);
  pushQuadXZ(-0.72 - 0.16, -0.035, -0.72 + 0.16, 0.035, 0, cr, cg, cb);
  pushQuadXZ(-0.035, 0.72 - 0.16, 0.035, 0.72 + 0.16, 0, cr, cg, cb);
  pushQuadXZ(-0.035, -0.72 - 0.16, 0.035, -0.72 + 0.16, 0, cr, cg, cb);

  // Central gold dot (r = 0.11, 12 segs)
  _c0.setHex(0xfde047);
  const gr = _c0.r, gg = _c0.g, gb = _c0.b;
  const dotStep = (Math.PI * 2) / dotSegs;
  for (let i = 0; i < dotSegs; i++) {
    const a0 = i * dotStep;
    const a1 = (i + 1) * dotStep;
    pushVert(0, 0, 0, gr, gg, gb);
    pushVert(Math.cos(a0) * 0.11, 0, Math.sin(a0) * 0.11, gr, gg, gb);
    pushVert(Math.cos(a1) * 0.11, 0, Math.sin(a1) * 0.11, gr, gg, gb);
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return geom;
}

function createHumanRingGeometry() {
  // Merged non-indexed XZ geometry for the Drop-In player ground ring beacon
  const segs = 36;
  const totalVerts = segs * 6 + 3 + segs * 6 + 4 * 6 + 3;
  const positions = new Float32Array(totalVerts * 3);
  const colors = new Float32Array(totalVerts * 3);
  let ptr = 0;

  function pushVert(x, y, z, r, g, b) {
    positions[ptr] = x;
    positions[ptr + 1] = y;
    positions[ptr + 2] = z;
    colors[ptr] = r;
    colors[ptr + 1] = g;
    colors[ptr + 2] = b;
    ptr += 3;
  }

  function pushRingXZ(innerR, outerR, y, hex) {
    _c0.setHex(hex);
    const r = _c0.r, g = _c0.g, b = _c0.b;
    const step = (Math.PI * 2) / segs;
    for (let i = 0; i < segs; i++) {
      const a0 = i * step;
      const a1 = (i + 1) * step;
      const c0 = Math.cos(a0), s0 = Math.sin(a0);
      const c1 = Math.cos(a1), s1 = Math.sin(a1);
      pushVert(c0 * innerR, y, s0 * innerR, r, g, b);
      pushVert(c0 * outerR, y, s0 * outerR, r, g, b);
      pushVert(c1 * outerR, y, s1 * outerR, r, g, b);
      pushVert(c0 * innerR, y, s0 * innerR, r, g, b);
      pushVert(c1 * outerR, y, s1 * outerR, r, g, b);
      pushVert(c1 * innerR, y, s1 * innerR, r, g, b);
    }
  }

  function pushQuadXZ(x0, z0, x1, z1, y, r, g, b) {
    pushVert(x0, y, z0, r, g, b);
    pushVert(x1, y, z0, r, g, b);
    pushVert(x1, y, z1, r, g, b);
    pushVert(x0, y, z0, r, g, b);
    pushVert(x1, y, z1, r, g, b);
    pushVert(x0, y, z1, r, g, b);
  }

  // Dark navy contrast backing ring (r = 0.77..0.96, y = -0.002)
  pushRingXZ(0.77, 0.96, -0.002, 0x090d16);

  // Dark navy contrast backing triangle for forward aim chevron (+X, y = -0.002)
  _c0.setHex(0x090d16);
  pushVert(1.33, -0.002, 0, _c0.r, _c0.g, _c0.b);
  pushVert(0.91, -0.002, -0.21, _c0.r, _c0.g, _c0.b);
  pushVert(0.91, -0.002, 0.21, _c0.r, _c0.g, _c0.b);

  // Tactical gold ring (r = 0.81..0.91, y = 0)
  pushRingXZ(0.81, 0.91, 0, 0xfde047);

  // 4 outer compass ticks at 0/90/180/270 deg (r = 0.93..1.10, half-width 0.045)
  _c0.setHex(0xfef08a);
  const tr = _c0.r, tg = _c0.g, tb = _c0.b;
  pushQuadXZ(0.93, -0.045, 1.10, 0.045, 0, tr, tg, tb);
  pushQuadXZ(-1.10, -0.045, -0.93, 0.045, 0, tr, tg, tb);
  pushQuadXZ(-0.045, 0.93, 0.045, 1.10, 0, tr, tg, tb);
  pushQuadXZ(-0.045, -1.10, 0.045, -0.93, 0, tr, tg, tb);

  // Bold forward aim chevron triangle at +X
  _c0.setHex(0xfde047);
  pushVert(1.26, 0, 0, _c0.r, _c0.g, _c0.b);
  pushVert(0.94, 0, -0.17, _c0.r, _c0.g, _c0.b);
  pushVert(0.94, 0, 0.17, _c0.r, _c0.g, _c0.b);

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return geom;
}

function createHumanChevronTexture() {
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const g = c.getContext('2d');
  g.clearRect(0, 0, 64, 64);

  const fillGrad = g.createLinearGradient(0, 7, 0, 56);
  fillGrad.addColorStop(0, '#fef9c3');
  fillGrad.addColorStop(1, '#facc15');

  g.lineJoin = 'round';
  g.lineCap = 'round';
  g.strokeStyle = '#090d16';
  g.lineWidth = 5;
  g.fillStyle = fillGrad;

  // Small top diamond accent
  g.beginPath();
  g.moveTo(32, 7);
  g.lineTo(38, 13);
  g.lineTo(32, 19);
  g.lineTo(26, 13);
  g.closePath();
  g.stroke();
  g.fill();

  // Crisp downward tactical chevron pointing at the operator's HP bar
  g.beginPath();
  g.moveTo(12, 24);
  g.lineTo(32, 30);
  g.lineTo(52, 24);
  g.lineTo(32, 56);
  g.closePath();
  g.stroke();
  g.fill();

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  return tex;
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
  const CAM_SMOOTH_AUTOCAM = 0.52; // seconds: cinematic broadcast auto-camera pan
  const CAM_SMOOTH_AUTOCAM_ZOOM = 0.68; // seconds: cinematic broadcast auto-camera zoom
  let autoCamActive = false;
  const autoCamHotUntil = new Float64Array(32);
  const autoCamPrevHp = new Float32Array(32).fill(-1);
  let autoCamFocusX = 32;
  let autoCamFocusZ = 32;
  let autoCamFocusPriority = 0; // 0=overview, 1=approach, 2=firefight, 3=site
  let autoCamLastSwitchSec = -10;
  function resetAutoCamState() {
    autoCamHotUntil.fill(0);
    autoCamPrevHp.fill(-1);
    autoCamFocusX = curMapW * 0.5;
    autoCamFocusZ = curMapH * 0.5;
    autoCamFocusPriority = 0;
    autoCamLastSwitchSec = -10;
  }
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
    const smoothPos = following
      ? CAM_SMOOTH_FOLLOW
      : (autoCamActive ? CAM_SMOOTH_AUTOCAM : CAM_SMOOTH_FREE);
    const smoothZoom = (!following && autoCamActive) ? CAM_SMOOTH_AUTOCAM_ZOOM : CAM_SMOOTH_FREE;
    camTargetX = springToward(camTargetX, goalTargetX, camVelX, smoothPos, dt);
    camVelX = _springV;
    camTargetZ = springToward(camTargetZ, goalTargetZ, camVelZ, smoothPos, dt);
    camVelZ = _springV;
    camZoom = springToward(camZoom, goalZoom, camVelZoom, smoothZoom, dt);
    camVelZoom = _springV;
    // Snap when settled so sub-pixel creep never re-renders a "moving" camera.
    if (Math.abs(camTargetX - goalTargetX) < 1e-4 && Math.abs(camVelX) < 1e-3) { camTargetX = goalTargetX; camVelX = 0; }
    if (Math.abs(camTargetZ - goalTargetZ) < 1e-4 && Math.abs(camVelZ) < 1e-3) { camTargetZ = goalTargetZ; camVelZ = 0; }
    if (Math.abs(camZoom - goalZoom) < 1e-5 && Math.abs(camVelZoom) < 1e-4) { camZoom = goalZoom; camVelZoom = 0; }
  }

  let curMapW = MAP_DEFAULT_W;
  let curMapH = MAP_DEFAULT_H;
  let prevTiles = null;
  let wasHumanActive = false;

  const _baseExtents = { halfW: BASE_HALF_EXTENT, halfH: BASE_HALF_EXTENT };
  function computeBaseHalfExtents(aspect) {
    if (aspect >= 1) {
      _baseExtents.halfH = BASE_HALF_EXTENT;
      _baseExtents.halfW = BASE_HALF_EXTENT * aspect;
    } else {
      _baseExtents.halfW = Math.max(BASE_HALF_EXTENT, curMapW * 0.5 + 2.4);
      _baseExtents.halfH = _baseExtents.halfW / Math.max(0.2, aspect);
    }
    return _baseExtents;
  }

  function updateCameraTransform(shakeX, shakeY) {
    const aspect = viewWidth / Math.max(1, viewHeight);
    const base = computeBaseHalfExtents(aspect);
    const halfW = base.halfW / camZoom;
    const halfH = base.halfH / camZoom;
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

  // 4. Shared Architectural Material Handles
  // Thin-cover material handle: render() drives its emissive for the paper-walls rule.
  const thinCoverMat = env.thinCoverMat;

  // 5. Bomb sites: see environment.js (updateSite).

  // Zero-alloc tile solidity query for corpse blast-launch clamping and dismembered body-part wall bounces.
  function isSolidTile(wx, wz) {
    if (wx < 0.35 || wz < 0.35 || wx > curMapW - 0.35 || wz > curMapH - 0.35) return true;
    if (!prevTiles) return false;
    const tx = Math.floor(wx);
    const ty = Math.floor(wz);
    if (tx < 0 || ty < 0 || tx >= curMapW || ty >= curMapH) return true;
    const t = prevTiles[ty * curMapW + tx];
    return t === TILE_WALL || t === TILE_THIN_COVER || t === TILE_DOOR;
  }
  // Tile id at integer tile coordinates, -1 off the map or before the first map arrives.
  function tileAt(tx, ty) {
    if (!prevTiles || tx < 0 || ty < 0 || tx >= curMapW || ty >= curMapH) return -1;
    return prevTiles[ty * curMapW + tx];
  }

  // 6. Operators slice (viewer/diorama/operators.js): rigs, corpses (downed pool), ground
  // decals, see-through silhouettes, constant-pixel HUD bars and team vision cones.
  const ops = createOperators({
    scene,
    renderer,
    camera,
    trackGeom,
    trackMat,
    isSolidTile,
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
  reticleGroup.visible = false;
  const reticleMat = trackMat(new THREE.MeshBasicMaterial({
    vertexColors: true,
    transparent: true,
    opacity: 0.94,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    side: THREE.DoubleSide,
  }));
  const reticleMesh = new THREE.Mesh(trackGeom(createReticleGeometry()), reticleMat);
  reticleMesh.renderOrder = 22;
  setOverlay(reticleMesh);
  reticleGroup.add(reticleMesh);
  reticleGroup.position.y = 0.09;
  setOverlay(reticleGroup);
  scene.add(reticleGroup);
  scene.add(humanGroup);

  // 14b. Human Drop-In 2.5D Player Beacon (OVERLAY_LAYER, visible immediately on Drop-In)
  const humanBeaconGroup = new THREE.Group();
  humanBeaconGroup.visible = false;
  const humanRingMat = trackMat(new THREE.MeshBasicMaterial({
    vertexColors: true,
    transparent: true,
    opacity: 0.92,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    side: THREE.DoubleSide,
  }));
  const humanGroundRing = new THREE.Mesh(trackGeom(createHumanRingGeometry()), humanRingMat);
  humanGroundRing.renderOrder = 20;
  setOverlay(humanGroundRing);
  humanBeaconGroup.add(humanGroundRing);

  const humanChevronTex = trackTex(createHumanChevronTexture());
  const humanChevronMat = trackMat(new THREE.SpriteMaterial({
    map: humanChevronTex,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  }));
  const humanChevron = new THREE.Sprite(humanChevronMat);
  humanChevron.renderOrder = 32;
  setOverlay(humanChevron);
  humanBeaconGroup.add(humanChevron);

  setOverlay(humanBeaconGroup);
  scene.add(humanBeaconGroup);

  // Reused scratch buffers for per-frame visibility & lookups (ZERO allocations)
  const agentByIdSlot = new Array(32);
  const rigByIdSlot = new Array(32);
  const _muzzlePos = new Float32Array(3);
  const honestObsBuf = new Array(16);
  let curHonestTeam = -1;
  let curObsCount = 0;
  let curFovDeg = 100;
  let curVisRange = 26;
  function isVisibleInView(x, y, team, targetOrZ = null) {
    if (curHonestTeam < 0) return true;
    if (team === curHonestTeam) return true;
    return isPointVisibleToSquad(
      x, y, honestObsBuf, curObsCount, curFovDeg, curVisRange, prevTiles, curMapW, curMapH, targetOrZ,
    );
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
    isSolidTile,
    tileAt,
    getMapTiles: () => prevTiles,
    getCorpseInfo: ops.getCorpseInfo,
    clipPlanes: arenaClipPlanes,
    dropWeaponGeoms: ops.dropWeaponGeoms,
    dropWeaponMat: ops.dropWeaponMat,
    getViewHeight: () => viewHeight,
    getMapSize: () => {
      vfxMapSize[0] = curMapW;
      vfxMapSize[1] = curMapH;
      return vfxMapSize;
    },
    getBubbleBaseY: (agentId) => {
      const rig = rigByIdSlot[agentId];
      return (rig && rig.hud) ? rig.hud.position.y : 1.88;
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
    tick: 0, newTick: false, nowSec: 0, dt: 0, camZoom: 1, viewMode: 'xray', isReplay: false, humanActive: false, humanIdx: -1,
    humanSeat: -1, humanAgentId: -1,
    showNameplates: true, showGhosts: true, showRadio: true, showSoundRings: true,
    callsignRegistry: null, killEntries: null, pulsedAgents: null, deadMarkers: null,
    camTargetX: MAP_DEFAULT_W * 0.5, camTargetZ: MAP_DEFAULT_H * 0.5, camHalfW: BASE_HALF_EXTENT, camHalfH: BASE_HALF_EXTENT,
    agents: null, nAgents: 0, agentById: agentByIdSlot,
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
      env.syncDoors(tiles, null, !wasReplay);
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
    resetAutoCamState();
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
    env.syncDoors(tiles, null, false);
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

    // Auto-recenter on entering Drop-In so the full tactical arena is framed with no stale follow/zoom.
    const nextHumanActive = Boolean(st.humanActive);
    if (!wasHumanActive && nextHumanActive) {
      resetCamera(testMode);
    }
    wasHumanActive = nextHumanActive;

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
      resetAutoCamState();
    } else if (tickRewound || (isReplay && (!wasReplay || tick !== lastProcessedTick))) {
      clearTransientVfx();
      if (tickRewound) resetAutoCamState();
    }

    // 2. Index agents & build honest-view observer list without allocating arrays
    const agents = frame.agents || [];
    const nAgents = Math.min(agents.length, MAX_OPERATORS);
    for (let i = 0; i < 32; i++) {
      agentByIdSlot[i] = null;
      rigByIdSlot[i] = null;
    }
    curObsCount = 0;
    const nextHonestTeam = viewMode === 'blue' ? 1 : viewMode === 'red' ? 0 : -1;
    if (nextHonestTeam !== curHonestTeam) {
      curHonestTeam = nextHonestTeam;
      resetAutoCamState();
    }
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
    const wantAutoCam = Boolean(st.autoCam) && followAgentId === null && !humanActive;
    if (!wantAutoCam && autoCamActive) {
      autoCamActive = false;
    } else if (wantAutoCam) {
      autoCamActive = true;
    }

    if (followAgentId !== null && followAgentId >= 0 && followAgentId < 32) {
      const followed = agentByIdSlot[followAgentId];
      if (followed && followed.alive && !followed.downed && isVisibleInView(followed.x, followed.y, followed.team, followed)) {
        const aim = followed.aim || 0;
        const desiredX = clamp(followed.x + Math.cos(aim) * 1.4, 6, curMapW - 6);
        const desiredZ = clamp(followed.y + Math.sin(aim) * 1.4, 6, curMapH - 6);
        // The spring does the smoothing (one filter, not two chained ones).
        goalTargetX = desiredX;
        goalTargetZ = desiredZ;
      }
    } else if (autoCamActive) {
      // Broadcast Auto-Camera Director: smoothly frames active firefights, bomb
      // plants/defuses, or imminent duels while strictly respecting honest-view FoW.
      const tracers = frame.tracers || [];
      for (let i = 0; i < tracers.length; i++) {
        const tr = tracers[i];
        const owner = tr && typeof tr.owner === 'number' ? tr.owner : 255;
        if (owner >= 0 && owner < 32) {
          const ag = agentByIdSlot[owner];
          if (ag && ag.alive && isVisibleInView(ag.x, ag.y, ag.team, ag)) {
            autoCamHotUntil[owner] = nowSec + 2.0;
          }
        }
      }
      for (let i = 0; i < nAgents; i++) {
        const ag = agents[i];
        const aid = ag.id ?? i;
        if (aid < 0 || aid >= 32) continue;
        const hp = Number(ag.hp) || 0;
        const prevHp = autoCamPrevHp[aid];
        if (prevHp >= 0 && hp < prevHp - 1 && isVisibleInView(ag.x, ag.y, ag.team, ag)) {
          autoCamHotUntil[aid] = nowSec + 2.2;
        }
        autoCamPrevHp[aid] = ag.alive ? hp : 0;
      }

      const mapMidX = curMapW * 0.5;
      const mapMidZ = curMapH * 0.5;
      let targetX = mapMidX;
      let targetZ = mapMidZ;
      let desiredZoom = 1.0;

      if (!frame.done && tick >= 20) {
        const sa = frame.site_a;
        const sb = frame.site_b;
        const siteAArmed = Boolean(frame.site_a_armed) || frame.armed_site === 1;
        const siteBArmed = Boolean(frame.site_b_armed) || frame.armed_site === 2;
        const siteAVis = curHonestTeam < 0 || Boolean(sa && sa.length >= 2 && isVisibleInView(sa[0], sa[1], -1));
        const siteBVis = curHonestTeam < 0 || Boolean(sb && sb.length >= 2 && isVisibleInView(sb[0], sb[1], -1));
        const siteAProg = (curHonestTeam === 1 && !siteAVis) ? 0 : (frame.site_a_prog || 0);
        const siteBProg = (curHonestTeam === 1 && !siteBVis) ? 0 : (frame.site_b_prog || 0);
        const rawDefuse = frame.defuse_prog || 0;
        const defuseActive = (siteAArmed && (curHonestTeam !== 0 || siteAVis) && rawDefuse > 0.04)
          || (siteBArmed && (curHonestTeam !== 0 || siteBVis) && rawDefuse > 0.04);
        const lateFuse = (siteAArmed || siteBArmed) && (frame.fuse_remaining || 0) > 0 && (frame.fuse_remaining || 0) <= 140;

        let priority = 0;
        let anchorX = mapMidX;
        let anchorZ = mapMidZ;
        let clusterRadius = 15;

        // 1. Active plant, defuse, or late-fuse clutch on a bomb site
        if ((siteAProg > 0.04 && sa && sa.length >= 2) || (siteAArmed && (defuseActive || lateFuse) && sa && sa.length >= 2)) {
          priority = 3;
          anchorX = sa[0];
          anchorZ = sa[1];
          clusterRadius = 16;
        } else if ((siteBProg > 0.04 && sb && sb.length >= 2) || (siteBArmed && (defuseActive || lateFuse) && sb && sb.length >= 2)) {
          priority = 3;
          anchorX = sb[0];
          anchorZ = sb[1];
          clusterRadius = 16;
        }

        // 2. Active firefight cluster (operators firing / taking hits recently)
        if (priority === 0) {
          let hotSumX = 0;
          let hotSumZ = 0;
          let hotCount = 0;
          for (let i = 0; i < nAgents; i++) {
            const ag = agents[i];
            const aid = ag.id ?? i;
            if (!ag.alive || ag.downed || aid < 0 || aid >= 32) continue;
            if (autoCamHotUntil[aid] >= nowSec && isVisibleInView(ag.x, ag.y, ag.team, ag)) {
              hotSumX += ag.x;
              hotSumZ += ag.y;
              hotCount++;
            }
          }
          if (hotCount > 0) {
            priority = 2;
            anchorX = hotSumX / hotCount;
            anchorZ = hotSumZ / hotCount;
            clusterRadius = 15;
          }
        }

        // 3. Closest visible opposing engagement pair (imminent duel / skirmish)
        if (priority === 0) {
          let bestDistSq = Infinity;
          let bestX = mapMidX;
          let bestZ = mapMidZ;
          for (let i = 0; i < nAgents; i++) {
            const a = agents[i];
            if (!a.alive || a.downed || a.team !== 1 || !isVisibleInView(a.x, a.y, a.team, a)) continue;
            for (let j = 0; j < nAgents; j++) {
              const b = agents[j];
              if (!b.alive || b.downed || b.team !== 0 || !isVisibleInView(b.x, b.y, b.team, b)) continue;
              const dx = a.x - b.x;
              const dz = a.y - b.y;
              const d2 = dx * dx + dz * dz;
              if (d2 < bestDistSq) {
                bestDistSq = d2;
                bestX = (a.x + b.x) * 0.5;
                bestZ = (a.y + b.y) * 0.5;
              }
            }
          }
          if (bestDistSq <= 24 * 24) {
            priority = 1;
            anchorX = bestX;
            anchorZ = bestZ;
            clusterRadius = 14;
          }
        }

        if (priority > 0) {
          // Dwell guard: hold current focus cluster briefly unless priority increases
          // or the new focal point is nearby, preventing camera ping-ponging.
          const jumpDist = Math.hypot(anchorX - autoCamFocusX, anchorZ - autoCamFocusZ);
          const canSwitch = priority > autoCamFocusPriority
            || autoCamFocusPriority === 0
            || jumpDist < 10
            || (nowSec - autoCamLastSwitchSec) >= 1.2;
          if (canSwitch) {
            if (jumpDist >= 10) autoCamLastSwitchSec = nowSec;
            autoCamFocusX = anchorX;
            autoCamFocusZ = anchorZ;
            autoCamFocusPriority = priority;
          } else {
            anchorX = autoCamFocusX;
            anchorZ = autoCamFocusZ;
          }

          // Compute bounding box around anchor including all nearby visible alive agents
          let minX = anchorX;
          let maxX = anchorX;
          let minZ = anchorZ;
          let maxZ = anchorZ;
          const r2 = clusterRadius * clusterRadius;
          for (let i = 0; i < nAgents; i++) {
            const ag = agents[i];
            if (!ag.alive || ag.downed || !isVisibleInView(ag.x, ag.y, ag.team, ag)) continue;
            const dx = ag.x - anchorX;
            const dz = ag.y - anchorZ;
            if (dx * dx + dz * dz <= r2) {
              if (ag.x < minX) minX = ag.x;
              if (ag.x > maxX) maxX = ag.x;
              if (ag.y < minZ) minZ = ag.y;
              if (ag.y > maxZ) maxZ = ag.y;
            }
          }
          const aspect = viewWidth / Math.max(1, viewHeight);
          const base = computeBaseHalfExtents(aspect);
          const padWorld = 9.5;
          const reqHalfW = Math.max(11.5, (maxX - minX) * 0.5 + padWorld);
          const reqHalfZ = Math.max(11.5, (maxZ - minZ) * 0.5 + padWorld);
          const fitZoom = Math.min(base.halfW / reqHalfW, (base.halfH / SIN_PITCH) / reqHalfZ);
          desiredZoom = clamp(fitZoom, 1.0, 1.75);
          targetX = (minX + maxX) * 0.5;
          targetZ = (minZ + maxZ) * 0.5;
        } else {
          autoCamFocusPriority = 0;
        }
      } else {
        autoCamFocusPriority = 0;
      }

      const range = clamp((desiredZoom - 1.0) / 0.35, 0, 1);
      const maxOffX = range * (curMapW * 0.5 - 10);
      const maxOffZ = range * (curMapH * 0.5 - 10);
      goalTargetX = clamp(targetX, mapMidX - maxOffX, mapMidX + maxOffX);
      goalTargetZ = clamp(targetZ, mapMidZ - maxOffZ, mapMidZ + maxOffZ);
      goalZoom = desiredZoom;
    }
    stepCamera(dt);
    updateCameraTransform(st.shakeX || 0, st.shakeY || 0);

    // Paper walls emissive pulse
    if (ruleFlags & RULE_PAPER_WALLS) {
      thinCoverMat.emissiveIntensity = 0.25 + 0.25 * Math.sin(nowMs * 0.008);
    } else {
      thinCoverMat.emissiveIntensity = 0.04;
    }

    // 1. Sites A & B (armed state & fuse are global; plant/defuse progress respect honest-view FOW)
    const sa = frame.site_a;
    const sb = frame.site_b;
    const siteAArmed = Boolean(frame.site_a_armed) || frame.armed_site === 1;
    const siteBArmed = Boolean(frame.site_b_armed) || frame.armed_site === 2;
    const siteAVis = curHonestTeam < 0 || Boolean(sa && sa.length >= 2 && isVisibleInView(sa[0], sa[1], -1));
    const siteBVis = curHonestTeam < 0 || Boolean(sb && sb.length >= 2 && isVisibleInView(sb[0], sb[1], -1));
    const rawDefuse = frame.defuse_prog || 0;
    const siteAProg = (curHonestTeam === 1 && !siteAVis) ? 0 : (frame.site_a_prog || 0);
    const siteBProg = (curHonestTeam === 1 && !siteBVis) ? 0 : (frame.site_b_prog || 0);
    const siteADefuse = (curHonestTeam === 0 && !siteAVis) ? 0 : rawDefuse;
    const siteBDefuse = (curHonestTeam === 0 && !siteBVis) ? 0 : rawDefuse;
    // Absent plant_fuse_ticks indicates a pre-#115 recording (legacy 240t fuse).
    const fuseTotal = (Number.isFinite(frame.plant_fuse_ticks) && frame.plant_fuse_ticks > 0)
      ? frame.plant_fuse_ticks
      : LEGACY_FUSE_TICKS;
    env.updateSite(0, sa, siteAProg, siteAArmed, siteADefuse, frame.fuse_remaining || 0, nowMs, fuseTotal);
    env.updateSite(1, sb, siteBProg, siteBArmed, siteBDefuse, frame.fuse_remaining || 0, nowMs, fuseTotal);
    const worldPerPx = (camera.top - camera.bottom) / Math.max(1, viewHeight);
    env.update(nowSec, camZoom, worldPerPx);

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
    vfxCtx.camZoom = camZoom;
    vfxCtx.viewMode = viewMode;
    vfxCtx.isReplay = isReplay;
    vfxCtx.humanActive = humanActive;
    vfxCtx.humanIdx = humanAgent ? (humanAgent.id ?? humanIdx) : humanIdx;
    vfxCtx.humanSeat = typeof st.humanSeat === 'number' ? st.humanSeat : (frame.human_seat ?? -1);
    vfxCtx.humanAgentId = typeof st.humanAgentId === 'number' ? st.humanAgentId : -1;
    vfxCtx.showNameplates = st.showNameplates !== false;
    vfxCtx.compactNameplates = Boolean(st.compactNameplates);
    vfxCtx.showDeathMarkers = st.showDeathMarkers !== false;
    vfxCtx.showGhosts = showGhosts;
    vfxCtx.showRadio = showRadio;
    vfxCtx.showSoundRings = st.showSoundRings !== false;
    vfxCtx.callsignRegistry = st.callsignRegistry || null;
    vfxCtx.killEntries = st.killEntries || null;
    vfxCtx.pulsedAgents = st.pulsedAgents || null;
    vfxCtx.deadMarkers = st.deadMarkers || null;
    vfxCtx.camTargetX = camTargetX;
    vfxCtx.camTargetZ = camTargetZ;
    vfxCtx.camHalfW = (camera.right - camera.left) * 0.5;
    vfxCtx.camHalfH = (camera.top - camera.bottom) * 0.5;
    vfxCtx.agents = agents;
    vfxCtx.nAgents = nAgents;
    vfx.update(frame, vfxCtx);

    // 10a. Human Drop-In 2.5D Player Beacon (renders immediately on Drop-In even before mouse move)
    if (humanActive && humanAgent && humanAgent.alive && !humanAgent.downed) {
      humanBeaconGroup.visible = true;
      humanGroundRing.position.set(humanAgent.x, 0.08, humanAgent.y);
      humanGroundRing.rotation.y = -(humanAgent.aim || 0);
      const s = testMode ? 1.0 : (1.0 + 0.035 * Math.sin(nowSec * 4.2));
      humanGroundRing.scale.set(s, 1, s);

      const hRig = rigByIdSlot[humanAgent.id ?? humanIdx];
      const pxPerUnit = viewHeight / Math.max(1e-3, camera.top - camera.bottom);
      const pxPerUnitY = pxPerUnit * COS_PITCH;
      const hudScale = clamp(viewWidth / 900, 0.62, 1.0);
      const hpAnchorY = (hRig && hRig.hud) ? hRig.hud.position.y : 1.88;
      const hpTopY = hpAnchorY + (15.5 * hudScale) / Math.max(1e-3, pxPerUnitY);
      const bob = testMode ? 0 : 0.05 * Math.sin(nowSec * 5.0);
      const chevY = hpTopY + (11.0 * hudScale) / Math.max(1e-3, pxPerUnitY) + bob;
      const chevWorld = (18.0 * hudScale) / Math.max(1e-3, pxPerUnit);
      humanChevron.position.set(humanAgent.x, chevY, humanAgent.y);
      humanChevron.scale.set(chevWorld, chevWorld, 1);
    } else {
      humanBeaconGroup.visible = false;
    }

    // 10b. Human Aim Laser + Ground Dispersion Wedge + Reticle
    if (humanActive && typeof st.mouseWorldX === 'number' && typeof st.mouseWorldY === 'number') {
      humanGroup.visible = true;
      reticleGroup.visible = true;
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
          // the laser leaves at barrel height (lower when kneeling or prone); tint amber if
          // LOW_COVER blocks the weapon bore along the aim line ("head up to shoot", #269 Item 12)
          const boreBlocked = Boolean(
            prevTiles &&
            lowCoverOccludesZ(
              prevTiles, curMapW, curMapH,
              humanAgent.x, humanAgent.y, agentBoreZ(humanAgent),
              mx, mz, SIGHT_Z_STAND,
            )
          );
          laserMat.color.setHex(boreBlocked ? 0xf97316 : 0x38bdf8);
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
      reticleGroup.visible = false;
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

  // Client (CSS px) position of a ground point (world x, y at height h metres), the inverse of
  // screenToWorld. The page draws 2D-and-2.5D Drop-In cues (aim lag, damage arcs) in DOM with it.
  // Client-pixel position of a world point. Callers projecting many points pass rect = screenRect(),
  // read once, so a frame of overlay drawing costs one layout read.
  function screenRect() {
    return canvas.getBoundingClientRect();
  }

  function worldToScreen(x, y, h = 0, rect = null) {
    if (!rect) rect = canvas.getBoundingClientRect();
    _projPt.set(x, h, y).project(camera);
    return {
      x: rect.left + (_projPt.x + 1) * 0.5 * rect.width,
      y: rect.top + (1 - _projPt.y) * 0.5 * rect.height,
    };
  }

  function handleWheel(deltaY) {
    const clamped = clamp(Number(deltaY) || 0, -240, 240);
    const factor = Math.exp(-clamped * 0.0014);
    const prevZoom = goalZoom;
    goalZoom = clamp(goalZoom * factor, 0.85, 3.5);
    if (followAgentId !== null || goalZoom === prevZoom) return;
    // Zoom to cursor: keep the ground point under the pointer fixed on screen.
    // A point at NDC (nx, ny) sits at target + (nx * halfW, -ny * halfH / sin(pitch)) / zoom.
    const aspect = viewWidth / Math.max(1, viewHeight);
    const base = computeBaseHalfExtents(aspect);
    const halfW0 = base.halfW;
    const halfH0 = base.halfH;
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
    goalTargetX = clamp(goalTargetX - (Number(dx) || 0) * worldPerPxX, 4, curMapW - 4);
    goalTargetZ = clamp(goalTargetZ - (Number(dy) || 0) * worldPerPxZ, 4, curMapH - 4);
  }

  function resetCamera(instant = testMode) {
    followAgentId = null;
    goalZoom = 1.0;
    goalTargetX = curMapW * 0.5;
    goalTargetZ = curMapH * 0.5;
    if (instant) {
      camZoom = goalZoom;
      camTargetX = goalTargetX;
      camTargetZ = goalTargetZ;
      camVelX = 0;
      camVelZ = 0;
      camVelZoom = 0;
      updateCameraTransform(0, 0);
    }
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
      goalZoom = clamp(Number(zoomOpt) || 1.45, 1.0, 3.5);
    }
  }

  function getCameraState() {
    return {
      targetX: camTargetX,
      targetZ: camTargetZ,
      zoom: camZoom,
      goalZoom,
      followAgentId,
      autoCamActive,
    };
  }

  const camBoundsOut = { minX: 0, maxX: 0, minZ: 0, maxZ: 0, zoom: 1, followAgentId: null };
  function getCameraBounds() {
    const halfW = (camera.right - camera.left) * 0.5;
    const halfH = (camera.top - camera.bottom) * 0.5;
    const halfZ = halfH / SIN_PITCH;
    camBoundsOut.minX = clamp(camTargetX - halfW, 0, curMapW);
    camBoundsOut.maxX = clamp(camTargetX + halfW, 0, curMapW);
    camBoundsOut.minZ = clamp(camTargetZ - halfZ, 0, curMapH);
    camBoundsOut.maxZ = clamp(camTargetZ + halfZ, 0, curMapH);
    camBoundsOut.zoom = camZoom;
    camBoundsOut.followAgentId = followAgentId;
    return camBoundsOut;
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
      nameplateCount: typeof vfx.getNameplateCount === 'function' ? vfx.getNameplateCount() : 0,
      labelTier: typeof vfx.getLabelTier === 'function' ? vfx.getLabelTier() : '',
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
    worldToScreen,
    screenRect,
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
