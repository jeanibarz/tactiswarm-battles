/**
 * Volumetric smoke cloud GLSL shaders and frame-driven smoke billboard system.
 */
import * as THREE from '../vendor/three.module.min.js';
import { SUN_DIR } from './common.js?v=25';
import {
  GLSL_NOISE, MAX_SMOKES, SMOKE_TTL_TICKS, TICKS_PER_SEC, clamp, hash01,
} from './vfx_ballistics.js?v=3';

export const SMOKE_VERT = /* glsl */ `
attribute vec4 sP; // xyz centre, w radius
attribute vec4 sQ; // seed, opacity, erosion, shade
attribute vec4 sR; // mode (0 billboard puff, 1 ground haze, 2 ground shadow, 3 ground tactical ring), rotation,
// then puff: its offset from the cloud centre, in cloud radii (x, z); ring: ttlFrac, worldRadius
varying vec2 vUv;
varying vec4 vQ;
varying vec4 vMode;
varying vec3 vW;
varying vec3 vDome;
void main() {
  vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  vec3 camF = vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
  vec2 q = position.xy;
  float cs = cos(sR.y);
  float sn = sin(sR.y);
  vec2 r = vec2(q.x * cs - q.y * sn, q.x * sn + q.y * cs);
  vec3 wp;
  float flatDepth = 0.0;
  vDome = vec3(0.0, 1.0, 0.0);
  if (sR.x < 0.5) {
    vec3 across = camR * r.x + camU * r.y;
    wp = sP.xyz + across * sP.w * 2.0;
    // Outward direction of the whole cloud at this point: where the puff sits in the dome,
    // plus where this corner sits on the puff. Lighting it makes one mass out of the puffs.
    vDome = vec3(sR.z * 1.6, 0.25 + sP.y / 2.6, sR.w * 1.6) + across * 0.9;
    flatDepth = 1.0;
  } else {
    wp = sP.xyz + vec3(r.x, 0.0, r.y) * sP.w * 2.0;
  }
  vUv = q;
  vQ = sQ;
  vMode = sR;
  vW = wp;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  if (flatDepth > 0.5) {
    // Capped flatDepth push prevents 4 m billboard puffs from slicing harshly through walls/cover.
    vec3 depthAt = sP.xyz + camF * min(sP.w * 0.28, 0.35);
    vec4 dp = projectionMatrix * viewMatrix * vec4(depthAt, 1.0);
    gl_Position.z = (dp.z / max(dp.w, 1e-4)) * gl_Position.w;
  }
}
`;

export const SMOKE_FRAG = /* glsl */ `
uniform float uTime;
uniform float uDensity;
uniform float uPx;
uniform vec2 uArena;
uniform vec3 uSun;
uniform vec3 uKeyCol;
uniform vec3 uSkyCol;
uniform vec3 uAlbedo;
varying vec2 vUv;
varying vec4 vQ;
varying vec4 vMode;
varying vec3 vW;
varying vec3 vDome;
${GLSL_NOISE}
void main() {
  vec2 uv = vUv;
  float r = length(uv) * 2.0;
  if (r > 1.0) discard;
  float seed = vQ.x;
  float erosion = vQ.z;
  vec2 sv = vec2(seed * 13.7, seed * 7.3);
  float tt = uTime * 0.07;
  float a;
  vec3 col;
  if (vMode.x > 0.5 && (vW.x < 0.0 || vW.z < 0.0 || vW.x > uArena.x || vW.z > uArena.y)) discard;
  if (vMode.x > 2.5) {
    // Ground-level tactical LOS occlusion perimeter ring: 24 crisp dashes + 4 cardinal micro-ticks.
    float worldR = max(vMode.w, 0.5);
    float px = clamp(uPx, 0.02, 0.22);
    float aa = clamp(px * 1.15, 0.03, 0.14) / worldR;
    float band = clamp(px * 2.5, 0.10, 0.24) / worldR;
    float haloPad = clamp(px * 1.5, 0.06, 0.15) / worldR;
    float rOuter = 1.0 - haloPad;
    float rInner = rOuter - band;
    float tickLen = clamp(0.42 / worldR, 0.07, 0.14);
    float tickHalf = band * 0.52;

    float ang = r > 1e-4 ? atan(uv.y, uv.x) : 0.0;
    float seg = fract((ang / 6.2831853 + 1.0) * 24.0);
    float segAa = clamp((px / worldR) * 3.82, 0.02, 0.10);
    float dash = smoothstep(0.18 - segAa, 0.18 + segAa, seg) * (1.0 - smoothstep(0.82 - segAa, 0.82 + segAa, seg));
    float ringBand = smoothstep(rInner - aa, rInner + aa * 0.5, r) * (1.0 - smoothstep(rOuter - aa * 0.5, rOuter + aa, r));

    vec2 p2 = uv * 2.0;
    float cardDist = min(abs(p2.x), abs(p2.y));
    float tickW = 1.0 - smoothstep(max(0.0, tickHalf - aa * 0.5), tickHalf + aa, cardDist);
    float tickR = smoothstep(rInner - tickLen - aa, rInner - tickLen + aa * 0.5, r) * (1.0 - smoothstep(rOuter - aa * 0.5, rOuter + aa, r));
    float ticks = tickW * tickR;

    float haloOuter = 1.0 - smoothstep(rOuter + haloPad * 0.1, 1.0, r);
    float haloRing = smoothstep(rInner - haloPad - aa, rInner - haloPad * 0.2, r) * haloOuter;
    float haloTick = (1.0 - smoothstep(tickHalf + haloPad * 0.2, tickHalf + haloPad + aa, cardDist))
      * smoothstep(rInner - tickLen - haloPad - aa, rInner - tickLen - haloPad * 0.2, r)
      * haloOuter;
    float halo = max(haloRing, haloTick);
    float fg = clamp(max(ringBand * dash, ticks), 0.0, 1.0);

    float ttlFrac = vMode.z;
    float lowPulse = ttlFrac < 0.22 ? (0.62 + 0.38 * sin(uTime * 11.0)) : 1.0;
    float ttlFade = mix(0.42, 1.0, clamp(ttlFrac / 0.22, 0.0, 1.0));
    float vis = vQ.y * ttlFade * lowPulse;
    float aBg = halo * 0.56 * vis;
    float aFg = fg * 0.90 * vis;
    a = aFg + aBg * (1.0 - aFg);
    vec3 bgCol = vec3(0.02, 0.03, 0.05);
    vec3 fgCol = vec3(0.58, 0.72, 0.88);
    col = a > 1e-4 ? (fgCol * aFg + bgCol * aBg * (1.0 - aFg)) / a : fgCol;
  } else if (vMode.x > 1.5) {
    // Contact shadow the cloud casts on the floor.
    float n = fbm(uv * 2.6 + sv + vec2(tt, 0.0));
    a = smoothstep(0.0, 0.7, (1.0 - r) + (n - 0.5) * 0.5 - erosion * 0.6) * smoothstep(1.0, 0.8, r) * vQ.y;
    col = vec3(0.0);
  } else {
    float n1 = fbm(uv * 2.3 + sv + vec2(tt, -tt * 1.6));
    float n2 = fbm(uv * 4.6 - sv * 1.3 + vec2(-tt * 1.3, -tt * 2.3) + n1 * 0.9);
    float n = mix(n1, n2, 0.55);
    float dens = (1.0 - r * r * 0.92) + (n - 0.5) * 0.95 - erosion;
    // Softer outer feather + dome-dominant lighting merges overlapping puffs into one mass.
    float edgeFade = smoothstep(-0.6, 0.0, vW.x) * smoothstep(uArena.x + 0.6, uArena.x, vW.x)
      * smoothstep(-0.6, 0.0, vW.z) * smoothstep(uArena.y + 0.6, uArena.y, vW.z);
    a = smoothstep(0.02, 0.58, dens) * smoothstep(1.0, 0.56, r) * (vMode.x > 0.5 ? 1.0 : edgeFade);
    vec3 nw;
    float lit = 1.0;
    if (vMode.x < 0.5) {
      vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
      vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
      vec3 camF = vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
      vec2 bump = (vec2(n1, n2) - 0.5) * 0.55;
      vec3 nv = normalize(vec3(uv * 1.4 + bump, 0.75 + sqrt(max(0.0, 1.0 - r * r))));
      float domeLen = length(vDome);
      vec3 dome = domeLen > 1e-4 ? vDome / domeLen : vec3(0.0, 1.0, 0.0);
      vec3 nwRaw = (camR * nv.x + camU * nv.y + camF * nv.z) * 0.22 + dome * 1.1;
      float nwLen = length(nwRaw);
      nw = nwLen > 1e-4 ? nwRaw / nwLen : vec3(0.0, 1.0, 0.0);
      // the side of the cloud turned away from the sun sits in the cloud's own shade
      lit = mix(0.74, 1.0, smoothstep(-0.45, 0.45, dot(dome, uSun)));
      a *= smoothstep(0.0, 0.5, vW.y); // soft contact where the billboard meets the floor
    } else {
      nw = normalize(vec3((n1 - 0.5) * 0.5, 1.0, (n2 - 0.5) * 0.5));
      a *= 0.8;
    }
    float ndl = clamp(dot(nw, uSun) * 0.42 + 0.58, 0.0, 1.0);
    float cavity = 0.80 + 0.26 * n2;
    col = uAlbedo * (uKeyCol * ndl * 0.92 * lit + uSkyCol * (0.22 + 0.10 * nw.y)) * cavity * vQ.w;
    a *= vQ.y * uDensity;
  }
  if (a < 0.004) discard;
  gl_FragColor = vec4(col, min(a, 1.0));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.rgb *= gl_FragColor.a;
}
`;


export function createSmokeSystem(ctx) {
  const {
    scene, camera, low, tg, tm, quadIndex, quadPos,
    uTime, uPx, uArena, uSun, uKeyCol, uSkyCol, getFrameNo,
    getRecentHeBlast = null, onSmokeDisperse = null,
  } = ctx;

  const PUFFS = low ? 7 : 14;
  const SMOKE_INST = MAX_SMOKES * (PUFFS + 3);
  const smokeP = new Float32Array(SMOKE_INST * 4);
  const smokeQ = new Float32Array(SMOKE_INST * 4);
  const smokeR = new Float32Array(SMOKE_INST * 4);
  const smokeGeom = tg(new THREE.InstancedBufferGeometry());
  smokeGeom.setIndex(quadIndex);
  smokeGeom.setAttribute('position', quadPos);
  const smokeAttrP = new THREE.InstancedBufferAttribute(smokeP, 4).setUsage(THREE.DynamicDrawUsage);
  const smokeAttrQ = new THREE.InstancedBufferAttribute(smokeQ, 4).setUsage(THREE.DynamicDrawUsage);
  const smokeAttrR = new THREE.InstancedBufferAttribute(smokeR, 4).setUsage(THREE.DynamicDrawUsage);
  smokeGeom.setAttribute('sP', smokeAttrP);
  smokeGeom.setAttribute('sQ', smokeAttrQ);
  smokeGeom.setAttribute('sR', smokeAttrR);
  smokeGeom.instanceCount = 0;
  const uDensity = { value: 0.7 };
  const smokeMat = tm(new THREE.ShaderMaterial({
    uniforms: { uTime, uDensity, uPx, uArena, uSun, uKeyCol, uSkyCol, uAlbedo: { value: new THREE.Color(0x8e9bb0) } },
    defines: { OCTAVES: low ? 2 : 4 },
    vertexShader: SMOKE_VERT,
    fragmentShader: SMOKE_FRAG,
    transparent: true,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    toneMapped: true,
    side: THREE.DoubleSide,
  }));
  const smokeMesh = new THREE.Mesh(smokeGeom, smokeMat);
  smokeMesh.frustumCulled = false;
  smokeMesh.visible = false;
  smokeMesh.renderOrder = 18;
  scene.add(smokeMesh);
  // Per-cloud smoothed state, keyed by position (frame smoke ids are list indices and get reused).
  const smokeSlots = [];
  for (let i = 0; i < MAX_SMOKES; i++) {
    smokeSlots.push({
      x: -999, y: -999, grow: 0, seen: -1,
      prevTtl: -1, dispAge: -1, dispStr: 0, dispDx: 1, dispDz: 0, dispStartTtl: 0,
    });
  }
  const _blastDir = { x: 1, z: 0, found: false };
  let smokeTime = 0;
  const puffKey = new Float32Array(SMOKE_INST);
  const puffOrder = new Uint16Array(SMOKE_INST);
  const puffTmp = new Float32Array(MAX_SMOKES * 12); // per cloud: g, erosion, fadeIn, seed, R, ttlFrac, ringEnd, dispPush, dispErode, dispDx, dispDz, dispGlow
  const puffScratch = new Float32Array(SMOKE_INST * 10); // per puff: x y z radius seed opacity erosion shade domeX domeZ
  const _camF = new THREE.Vector3();

  function smokeSlotFor(x, y, ttl, frameNo) {
    let free = 0;
    let oldest = Infinity;
    for (let i = 0; i < MAX_SMOKES; i++) {
      const s = smokeSlots[i];
      if (Math.abs(s.x - x) < 0.01 && Math.abs(s.y - y) < 0.01 && s.seen >= frameNo - 2) return s;
      if (s.seen < oldest) { oldest = s.seen; free = i; }
    }
    const s = smokeSlots[free];
    s.x = x;
    s.y = y;
    // A cloud first seen with most of its life left is being thrown now: let it billow out.
    // Otherwise (scrubbed into the middle of its life) it starts at its current size.
    s.grow = ttl > SMOKE_TTL_TICKS - 6 ? 0 : clamp((SMOKE_TTL_TICKS - ttl) / TICKS_PER_SEC / 1.5, 0, 1);
    s.prevTtl = ttl;
    s.dispAge = -1;
    s.dispStr = 0;
    s.dispDx = 1;
    s.dispDz = 0;
    s.dispStartTtl = 0;
    return s;
  }

  function updateSmoke(frame, dt, honest, paused = false, allowDisperse = true) {
    const smokes = frame.smokes || [];
    const nSm = Math.min(smokes.length, MAX_SMOKES);
    smokeMesh.visible = nSm > 0;
    if (nSm === 0) {
      smokeGeom.instanceCount = 0;
      return;
    }
    const stepDt = paused ? 0 : Math.max(0, dt);
    smokeTime += stepDt;
    uDensity.value = honest ? 0.97 : 0.74;
    camera.getWorldDirection(_camF).negate(); // toward the viewer
    let count = 0;
    let flat = 0;
    // Pass 1: ground shadows and ground haze (drawn first, they lie on the floor).
    for (let i = 0; i < nSm; i++) {
      const sm = smokes[i];
      const R = Math.max(1.2, sm.r || 3.4);
      const ttl = sm.ttl ?? 80;
      const slot = smokeSlotFor(sm.x, sm.y, ttl, getFrameNo());
      const seed = hash01(sm.x * 3.1 + sm.y * 7.7);
      // Detect sharp HE-blast TTL truncation (#525 detonate_he Pass C) on the same live cloud.
      if (!allowDisperse && slot.prevTtl > 0 && Math.abs(slot.prevTtl - ttl) >= 10) {
        slot.dispAge = -1;
        slot.dispStr = 0;
        slot.prevTtl = ttl;
      } else if (allowDisperse && slot.seen >= getFrameNo() - 2 && slot.prevTtl - ttl >= 10 && slot.dispAge < 0) {
        const cutFrac = clamp((slot.prevTtl - ttl) / 90, 0.45, 1.0);
        slot.dispAge = 0;
        slot.dispStr = cutFrac;
        slot.dispStartTtl = ttl;
        if (typeof getRecentHeBlast === 'function' && getRecentHeBlast(sm.x, sm.y, _blastDir)) {
          slot.dispDx = _blastDir.x;
          slot.dispDz = _blastDir.z;
        } else {
          const fallbackAng = seed * 6.2832;
          slot.dispDx = Math.cos(fallbackAng);
          slot.dispDz = Math.sin(fallbackAng);
        }
        if (typeof onSmokeDisperse === 'function') {
          onSmokeDisperse(sm.x, sm.y, slot.dispDx, slot.dispDz, R, cutFrac);
        }
      }
      slot.prevTtl = ttl;
      slot.seen = getFrameNo();
      let dispPush = 0;
      let dispErode = 0;
      let dispGlow = 0;
      if (slot.dispAge >= 0) {
        slot.dispAge += stepDt;
        const dispU = clamp(slot.dispAge / 0.85, 0, 1);
        const inv = 1 - dispU;
        dispPush = (1 - inv * inv * Math.sqrt(inv)) * slot.dispStr;
        dispErode = dispU * 0.65 * slot.dispStr;
        dispGlow = (1 - dispU) * (1 - dispU) * slot.dispStr;
        if (dispU >= 1) slot.dispAge = -1;
      }
      const ageSec = (SMOKE_TTL_TICKS - ttl) / TICKS_PER_SEC;
      const targetGrow = slot.dispAge >= 0 ? 1.0 : clamp(ageSec / 1.5, 0, 1);
      slot.grow += (targetGrow - slot.grow) * (1 - Math.exp(-9 * stepDt));
      const g = 1 - (1 - slot.grow) * (1 - slot.grow);
      // Keep the retreating shocked rim briefly visible during blast-parting instead of vanishing at ttl=10.
      const baseEndT = clamp(ttl / 26, 0, 1);
      const shockHold = slot.dispAge >= 0 ? clamp(1 - slot.dispAge / 0.72, 0, 1) * 0.72 : 0;
      const endT = Math.max(baseEndT, shockHold * clamp(ttl / 4, 0, 1));
      const erosion = (1 - endT) * 1.15 + dispErode;
      const fadeIn = clamp(ageSec / 0.25, 0, 1);
      const base = i * 12;
      puffTmp[base] = g; puffTmp[base + 1] = erosion; puffTmp[base + 2] = fadeIn; puffTmp[base + 3] = seed; puffTmp[base + 4] = R;
      puffTmp[base + 5] = clamp(ttl / SMOKE_TTL_TICKS, 0, 1); puffTmp[base + 6] = clamp(ttl / 10, 0, 1);
      puffTmp[base + 7] = dispPush; puffTmp[base + 8] = dispErode;
      puffTmp[base + 9] = slot.dispDx; puffTmp[base + 10] = slot.dispDz; puffTmp[base + 11] = dispGlow;

      // shadow, pushed away from the sun
      let o = (flat++) * 4;
      smokeP[o] = sm.x - SUN_DIR.x * 1.5 * g; smokeP[o + 1] = 0.05; smokeP[o + 2] = sm.y - SUN_DIR.z * 1.5 * g; smokeP[o + 3] = R * (0.3 + 0.82 * g + 0.25 * dispPush);
      smokeQ[o] = seed; smokeQ[o + 1] = 0.5 * fadeIn * endT; smokeQ[o + 2] = erosion; smokeQ[o + 3] = 1;
      smokeR[o] = 2; smokeR[o + 1] = seed * 6.28; smokeR[o + 2] = 0; smokeR[o + 3] = 0;
      // haze
      o = (flat++) * 4;
      smokeP[o] = sm.x + slot.dispDx * dispPush * 0.45 * R; smokeP[o + 1] = 0.09; smokeP[o + 2] = sm.y + slot.dispDz * dispPush * 0.45 * R; smokeP[o + 3] = R * (0.25 + 0.8 * g + 0.35 * dispPush);
      smokeQ[o] = seed + 0.37; smokeQ[o + 1] = 0.9 * fadeIn * clamp(1 - dispErode * 0.65, 0.25, 1); smokeQ[o + 2] = erosion; smokeQ[o + 3] = 0.6 + 0.22 * dispGlow;
      smokeR[o] = 1; smokeR[o + 1] = smokeTime * 0.03 + seed * 6.28; smokeR[o + 2] = 0; smokeR[o + 3] = 0;
    }
    count = flat;
    // Pass 2: billboard puffs, gathered then depth-sorted far to near.
    let np = 0;
    for (let i = 0; i < nSm; i++) {
      const sm = smokes[i];
      const base = i * 12;
      const g = puffTmp[base];
      const erosion = puffTmp[base + 1];
      const fadeIn = puffTmp[base + 2];
      const seed = puffTmp[base + 3];
      const R = puffTmp[base + 4];
      const dispPush = puffTmp[base + 7];
      const dispDx = puffTmp[base + 9];
      const dispDz = puffTmp[base + 10];
      const dispGlow = puffTmp[base + 11];
      const perpX = -dispDz;
      const perpZ = dispDx;
      for (let k = 0; k < PUFFS; k++) {
        const h1 = hash01(seed * 91.7 + k * 13.13);
        const h2 = hash01(seed * 47.3 + k * 29.7);
        const h3 = hash01(seed * 17.9 + k * 71.1);
        let ringR; let height; let size; let ang;
        const drift = smokeTime * (0.05 + 0.05 * h3) * (k % 2 === 0 ? 1 : -1);
        if (k === 0) {
          ringR = 0.04; height = 1.25; size = 0.6; ang = 0;
        } else if (low ? k < 5 : k < 7) {
          const cnt = low ? 4 : 6;
          ang = ((k - 1) / cnt) * 6.2832 + seed * 6.28 + drift;
          ringR = 0.5 + 0.1 * h1; height = 0.75 + 0.6 * h2; size = 0.4 + 0.1 * h3;
        } else if (low ? true : k < 10) {
          const cnt = low ? 2 : 3;
          ang = ((k - 7) / cnt) * 6.2832 + seed * 3.1 - drift * 1.4;
          ringR = 0.22 + 0.1 * h1; height = 1.9 + 0.55 * h2; size = 0.36 + 0.08 * h3;
        } else {
          ang = ((k - 10) / 4) * 6.2832 + seed * 1.7 + drift * 0.6 + 0.6;
          ringR = 0.76 + 0.08 * h1; height = 0.55 + 0.3 * h2; size = 0.26 + 0.06 * h3;
        }
        const breathe = 1 + 0.045 * Math.sin(smokeTime * (0.5 + h1) + h2 * 6.28);
        let domeX = Math.cos(ang) * ringR * g;
        let domeZ = Math.sin(ang) * ringR * g;
        let puffErosion = erosion + (1 - g) * 0.25;
        let puffScale = size * R * (0.22 + 0.78 * g) * breathe;
        let py = height * (0.35 + 0.65 * g) + 0.06 * Math.sin(smokeTime * 0.6 + h3 * 6.28);
        if (dispPush > 0.001) {
          // Blast-parting shockwave: blow puffs outward & slightly curled away from HE, hollowing core.
          const isCore = k === 0 || ringR < 0.35;
          const radialKick = dispPush * (isCore ? 0.85 : 0.48 + 0.42 * h1);
          const curl = dispPush * (h2 - 0.5) * 0.72;
          const outLen = Math.hypot(domeX, domeZ);
          const outX = outLen > 1e-3 ? domeX / outLen : dispDx;
          const outZ = outLen > 1e-3 ? domeZ / outLen : dispDz;
          domeX += outX * radialKick * 0.45 + dispDx * radialKick * 0.55 + perpX * curl;
          domeZ += outZ * radialKick * 0.45 + dispDz * radialKick * 0.55 + perpZ * curl;
          py = clamp(py + dispPush * (isCore ? 0.45 : 0.18 + 0.22 * h3), 0.2, 2.55);
          puffScale *= 1 + dispPush * 0.28;
          if (isCore) puffErosion += dispPush * 0.58;
        }
        const px = sm.x + domeX * R;
        const pz = sm.y + domeZ * R;
        const o = np * 10;
        puffKey[np] = px * _camF.x + py * _camF.y + pz * _camF.z;
        puffOrder[np] = np;
        puffScratch[o] = px; puffScratch[o + 1] = py; puffScratch[o + 2] = pz; puffScratch[o + 3] = puffScale;
        puffScratch[o + 4] = seed + k * 0.173; puffScratch[o + 5] = fadeIn * (0.82 + 0.18 * h2);
        puffScratch[o + 6] = puffErosion; puffScratch[o + 7] = (0.66 + 0.4 * clamp(py / 2.4, 0, 1)) * (1 + 0.24 * dispGlow);
        puffScratch[o + 8] = domeX; puffScratch[o + 9] = domeZ;
        np++;
      }
    }
    // insertion sort (nearly sorted frame to frame)
    for (let i = 1; i < np; i++) {
      const idx = puffOrder[i];
      const key = puffKey[idx];
      let j = i - 1;
      while (j >= 0 && puffKey[puffOrder[j]] > key) {
        puffOrder[j + 1] = puffOrder[j];
        j--;
      }
      puffOrder[j + 1] = idx;
    }
    for (let i = 0; i < np; i++) {
      const s = puffOrder[i] * 10;
      const o = (count++) * 4;
      smokeP[o] = puffScratch[s]; smokeP[o + 1] = puffScratch[s + 1]; smokeP[o + 2] = puffScratch[s + 2]; smokeP[o + 3] = puffScratch[s + 3];
      smokeQ[o] = puffScratch[s + 4]; smokeQ[o + 1] = puffScratch[s + 5]; smokeQ[o + 2] = puffScratch[s + 6]; smokeQ[o + 3] = puffScratch[s + 7];
      smokeR[o] = 0; smokeR[o + 1] = puffScratch[s + 4] * 6.28; smokeR[o + 2] = puffScratch[s + 8]; smokeR[o + 3] = puffScratch[s + 9];
    }
    // Pass 3: ground-level tactical LOS occlusion perimeter rings (mode 3, drawn after puffs so
    // clouds do not obscure the crisp perimeter while depthTest: true lets walls occlude it).
    for (let i = 0; i < nSm; i++) {
      const sm = smokes[i];
      const base = i * 12;
      const g = puffTmp[base];
      const fadeIn = puffTmp[base + 2];
      const seed = puffTmp[base + 3];
      const R = puffTmp[base + 4];
      const ttlFrac = puffTmp[base + 5];
      const ringEnd = puffTmp[base + 6];
      const ringR = R * (0.25 + 0.75 * g);
      const o = (count++) * 4;
      smokeP[o] = sm.x; smokeP[o + 1] = 0.10; smokeP[o + 2] = sm.y; smokeP[o + 3] = ringR;
      smokeQ[o] = seed; smokeQ[o + 1] = fadeIn * ringEnd; smokeQ[o + 2] = 0; smokeQ[o + 3] = 1;
      smokeR[o] = 3; smokeR[o + 1] = 0; smokeR[o + 2] = ttlFrac; smokeR[o + 3] = ringR;
    }
    smokeGeom.instanceCount = count;
    smokeAttrP.needsUpdate = true;
    smokeAttrQ.needsUpdate = true;
    smokeAttrR.needsUpdate = true;
  }

  return { smokeMesh, updateSmoke };
}
