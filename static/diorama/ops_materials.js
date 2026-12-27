/**
 * Procedural GLSL shaders, micro-detail PBR material builders and shared fallback
 * texture for operator rigs, visors, dropped props, silhouettes, HUD bars, vision
 * cones and ground blood stains (DOM-free).
 */
import * as THREE from '../vendor/three.module.min.js';
import {
  RIM_GAIN, CONE_Y, HDR,
} from './ops_constants.js?v=4';
import { BLOOD_GLSL } from './blood_optics.js?v=1';

// ---------------- Materials ----------------
export const OPS_ENV_FALLBACK_GLSL = [
  '#include <lights_fragment_maps>',
  '#ifndef USE_ENVMAP',
  '  vec3 opsRefl = reflect(-geometryViewDir, geometryNormal);',
  '  vec3 opsSky = mix(vec3(0.06, 0.065, 0.075), vec3(0.18, 0.20, 0.24), smoothstep(-0.55, 0.04, opsRefl.y));',
  '  opsSky = mix(opsSky, vec3(0.56, 0.62, 0.72), smoothstep(-0.02, 0.82, opsRefl.y));',
  '  opsSky += vec3(0.86, 0.80, 0.72) * pow(max(saturate(dot(opsRefl, normalize(vec3(-0.55, 0.72, 0.42)))), 1e-4), mix(64.0, 5.0, roughnessFactor));',
  '  opsSky += vec3(0.58, 0.68, 0.82) * pow(max(saturate(dot(opsRefl, normalize(vec3(0.55, 0.52, -0.65)))), 1e-4), mix(24.0, 4.0, roughnessFactor));',
  '  radiance += opsSky * mix(0.24, 1.38, metalnessFactor) * (1.0 - roughnessFactor) * (1.0 - 0.48 * roughnessFactor);',
  '#endif',
].join('\n');

// Operator skinning. Most vertices follow one bone (one matrix fetch instead of the stock four). Near a
// joint `aJoint` adds a second bone: xyz is the rest offset into its frame, w its share.
// Along a limb (knee, elbow, ankle: no sideways offset) the vertex turns about the joint by its share of
// the bend angle, so a bent limb keeps its full thickness. Only the bend is shared: a forearm also rolls up
// to 180 degrees to bring the palm to the gun, and blending that roll would wring the elbow shut.
// At the hip the two matrices are blended and the vertex is pushed back to its rest distance from the joint.
// The joint is the origin of whichever of the two bones hangs from the other (the higher index).
export const OPS_SKIN_BASE_GLSL = [
  '#ifdef USE_SKINNING',
  'mat4 opsBone = bindMatrixInverse * getBoneMatrix(skinIndex.x) * bindMatrix;',
  'vec3 opsPivot = skinIndex.x > skinIndex.y ? vec3(0.0) : -aJoint.xyz;',
  'float opsHipScale = -1.0;',
  'if (aJoint.w > 0.0) {',
  '  mat4 opsBone2 = bindMatrixInverse * getBoneMatrix(skinIndex.y) * bindMatrix;',
  '  float opsLen1 = length(opsBone[0].xyz);',
  '  float opsLen2 = length(opsBone2[0].xyz);',
  '  float opsLen = mix(opsLen1, opsLen2, aJoint.w);',
  '  if (abs(aJoint.z) < 1e-4) {',
  '    vec3 opsJointPos = (opsBone * vec4(opsPivot, 1.0)).xyz;',
  '    vec3 opsAx1 = opsBone[1].xyz / max(opsLen1, 1e-4);',
  '    vec3 opsAx2 = opsBone2[1].xyz / max(opsLen2, 1e-4);',
  '    vec3 opsHinge = cross(opsAx1, opsAx2);',
  '    float opsHingeSin = length(opsHinge);',
  '    float opsTurn = opsHingeSin > 1e-4 ? aJoint.w * atan(opsHingeSin, dot(opsAx1, opsAx2)) : 0.0;',
  '    opsHinge /= max(opsHingeSin, 1e-4);',
  '    for (int k = 0; k < 3; k++) {',
  '      vec3 v = opsBone[k].xyz / max(opsLen1, 1e-4);',
  '      opsBone[k].xyz = opsLen * (v * cos(opsTurn) + cross(opsHinge, v) * sin(opsTurn) + opsHinge * dot(opsHinge, v) * (1.0 - cos(opsTurn)));',
  '    }',
  '    opsBone[3].xyz = opsJointPos - mat3(opsBone) * opsPivot;',
  '  } else {',
  '    opsBone2[3] += opsBone2[0] * aJoint.x + opsBone2[1] * aJoint.y + opsBone2[2] * aJoint.z;',
  '    opsBone = opsBone * (1.0 - aJoint.w) + opsBone2 * aJoint.w;',
  '    opsHipScale = opsLen;',
  '  }',
  '}',
  '#endif',
].join('\n');
export const OPS_SKIN_VERTEX_GLSL = [
  '#ifdef USE_SKINNING',
  'transformed = (opsBone * vec4(transformed, 1.0)).xyz;',
  'if (opsHipScale >= 0.0) {',
  '  vec3 opsCentre = (opsBone * vec4(opsPivot, 1.0)).xyz;',
  '  vec3 opsArm = transformed - opsCentre;',
  '  transformed = opsCentre + opsArm * (opsHipScale * distance(position, opsPivot) / max(length(opsArm), 1e-4));',
  '}',
  '#endif',
].join('\n');

// Shadow maps must see the same bent joints as the camera.
export function makeOpsDepthMaterial() {
  const m = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  m.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec4 aJoint;')
      .replace('#include <skinbase_vertex>', OPS_SKIN_BASE_GLSL)
      .replace('#include <skinning_vertex>', OPS_SKIN_VERTEX_GLSL);
  };
  m.customProgramCacheKey = () => 'opsDepthV1';
  return m;
}

// Shared procedural PBR micro-detail GLSL chunk (unconditional sampling prevents branch mip-derivative seams and keeps low-uDetail roughness/albedo continuous!)
export const OPS_DETAIL_DECL_GLSL = [
  'uniform sampler2D tRipstop;',
  'uniform sampler2D tGear;',
  'uniform sampler2D tHard;',
  'uniform sampler2D tCloth;',
  'uniform float uDetail;',
  'varying vec2 vTexUv;',
  'varying vec3 vViewTan;',
  'varying float vMatId;',
].join('\n');

// With MSAA a varying is read at the pixel centre, which can lie outside a tiny triangle: the vertex colour is
// then extrapolated and leaves a black or bright dot. `centroid` reads it inside the triangle.
export const centroidColor = (sh) => {
  for (const [stage, chunk] of [['vertexShader', '#include <color_pars_vertex>'], ['fragmentShader', '#include <color_pars_fragment>']]) {
    sh[stage] = sh[stage].replace(chunk, 'centroid varying vec3 vColor;');
  }
};

export const OPS_DETAIL_SAMPLE_GLSL = [
  'float opsMid = floor(vMatId + 0.5);',
  'float sGearMul = (opsMid > 11.5 && opsMid < 12.5) ? 1.4 : ((opsMid > 1.5 && opsMid < 2.5) ? 1.8 : ((opsMid > 6.5 && opsMid < 8.5) ? 1.35 : 1.0));',
  'float sHardMul = (opsMid > 2.5 && opsMid < 3.5) ? 1.25 : 1.0;',
  'float sClothMul = (opsMid > 3.5 && opsMid < 4.5) ? 1.6 : 1.0;',
  'vec4 sRip = texture2D(tRipstop, vTexUv);',
  'vec4 sGear = texture2D(tGear, vTexUv * sGearMul);',
  'vec4 sHard = texture2D(tHard, vTexUv * sHardMul);',
  'vec4 sCloth = texture2D(tCloth, vTexUv * sClothMul);',
  'vec4 dSmp = vec4(0.5, 0.5, 0.5, 0.5);',
  'float nAmp = 0.0;',
  'float albAmp = 0.0;',
  'float rBias = 0.0;',
  'float opsMod = 1.0;',
  'if (opsMid < 0.5) {',
  '  dSmp = sRip; nAmp = 0.18; albAmp = 0.12; rBias = (dSmp.a - 0.5) * 0.10; opsMod = 1.0 + (dSmp.b - 0.5) * albAmp;',
  '} else if (opsMid < 1.5) {',
  '  dSmp = sGear; nAmp = 0.44; albAmp = 0.30; rBias = (dSmp.a - 0.5) * 0.24; opsMod = 1.0 + (sGear.b - 0.5) * albAmp;',
  '} else if (opsMid < 2.5) {',
  '  dSmp = vec4(sHard.rg, sGear.a, sGear.a); nAmp = 0.14; albAmp = 0.14; rBias = (sGear.a - 0.5) * 0.26; opsMod = 1.0 + (sGear.a - 0.5) * albAmp;',
  '} else if (opsMid < 3.5) {',
  '  dSmp = sHard; nAmp = 0.26; albAmp = 0.16; rBias = (sHard.a - 0.5) * 0.30; opsMod = 1.0 + (sHard.a - 0.5) * albAmp;',
  '} else if (opsMid < 4.5) {',
  '  dSmp = vec4(sRip.rg, sCloth.b, sCloth.a); nAmp = 0.04; albAmp = 0.04; rBias = (sCloth.a - 0.5) * 0.12 - 0.04; opsMod = 1.0 + (sCloth.a - 0.5) * 0.08;',
  '} else if (opsMid < 5.5) {',
  '  dSmp = sCloth; nAmp = 0.34; albAmp = 0.0; rBias = 0.06 + (dSmp.a - 0.5) * 0.12; opsMod = 1.0 + (dSmp.a - 0.5) * 0.28;',
  '} else if (opsMid < 6.5) {',
  '  dSmp = vec4(sRip.rg, sCloth.b, sCloth.a); nAmp = 0.18; albAmp = 0.0; rBias = 0.08; opsMod = mix(0.28, 1.24, sCloth.b);',
  '} else if (opsMid < 7.5) {',
  '  dSmp = vec4(sRip.rg, sCloth.a, sHard.a); nAmp = 0.14; albAmp = 0.18; rBias = (dSmp.a - 0.5) * 0.22; opsMod = 1.0 + (dSmp.b - 0.5) * albAmp;',
  '} else if (opsMid < 8.5) {',
  '  dSmp = vec4(sRip.rg, 0.5, sHard.a); nAmp = 0.12; albAmp = 0.0; rBias = (dSmp.a - 0.5) * 0.18; opsMod = 1.0;',
  '} else if (opsMid < 9.5) {',
  '  dSmp = sHard; nAmp = 0.05; albAmp = 0.12; rBias = (sHard.a - 0.5) * 0.24; opsMod = 1.0 + (sHard.a - 0.5) * albAmp;',
  '} else if (opsMid < 10.5) {',
  '  dSmp = sHard; nAmp = 0.07; albAmp = 0.12; rBias = (sHard.a - 0.5) * 0.24; opsMod = 1.0 + (sHard.a - 0.5) * albAmp;',
  '} else if (opsMid < 11.5) {',
  '  dSmp = vec4(sRip.rg, sHard.b, sHard.a); nAmp = 0.12; albAmp = 0.0; rBias = (sHard.a - 0.5) * 0.22; opsMod = mix(0.56, 1.30, sHard.b);',
  '} else if (opsMid < 12.5) {',
  '  dSmp = vec4(sHard.rg, 0.5, sHard.a); nAmp = 0.10; albAmp = 0.0; rBias = (dSmp.a - 0.5) * 0.22; opsMod = 1.0;',
  '} else if (opsMid > 13.5 && opsMid < 14.5) {',
  '  dSmp = sGear; nAmp = 0.42; albAmp = 0.32; rBias = (dSmp.a - 0.5) * 0.24; opsMod = 1.0 + (dSmp.b - 0.5) * albAmp;',
  '} else if (opsMid > 14.5) {',
  '  dSmp = sGear; nAmp = 0.30; albAmp = 0.22; rBias = (dSmp.a - 0.5) * 0.18; opsMod = 1.0 + (dSmp.b - 0.5) * albAmp;',
  '}',
  'diffuseColor.rgb *= opsMod;',
  'float opsIsSkin = step(3.5, opsMid) * step(opsMid, 4.5);',
  'float opsIsKnit = step(4.5, opsMid) * step(opsMid, 6.5);',
  'float opsIsHelmet = step(1.5, opsMid) * step(opsMid, 3.5);',
  'float opsIsAltyn = step(2.5, opsMid) * step(opsMid, 3.5);',
  'float opsIsGun = step(8.5, opsMid) * step(opsMid, 9.5);',
  'float opsIsSteel = step(9.5, opsMid) * step(opsMid, 10.5);',
  'float opsIsMet = opsIsAltyn + opsIsGun + opsIsSteel;',
  'float metWear = smoothstep(0.68, 0.96, dSmp.a) * opsIsMet;',
  // Grounded oiled-gunmetal micro-sheen: keep black parkerized firearms dark & convey handling wear via roughness polish
  'diffuseColor.rgb *= 1.0 + metWear * (opsIsAltyn * 0.22 + opsIsSteel * 0.14 + opsIsGun * 0.08);',
  'diffuseColor.rgb += vec3(0.018, 0.019, 0.022) * metWear * (opsIsAltyn + opsIsSteel * 0.65);',
  'rBias -= metWear * (opsIsGun * 0.16 + opsIsAltyn * 0.14 + opsIsSteel * 0.12);',
].join('\n');

export const OPS_NORM_PERTURB_GLSL = [
  '#include <normal_fragment_maps>',
  'if (uDetail > 0.01 && nAmp > 0.01) {',
  '  vec2 txy = (dSmp.rg * 2.0 - 1.0) * (nAmp * uDetail);',
  '  vec3 opsRefTan = abs(normal.x) > 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);',
  '  vec3 opsRawTan = vViewTan - normal * dot(vViewTan, normal);',
  '  vec3 vt = normalize(dot(opsRawTan, opsRawTan) > 1e-6 ? opsRawTan : (opsRefTan - normal * dot(opsRefTan, normal)));',
  '  vec3 vb = cross(normal, vt);',
  '  vec3 opsNPert = normal + vt * txy.x + vb * txy.y;',
  '  float opsNLen = length(opsNPert);',
  '  normal = opsNLen > 1e-4 ? opsNPert / opsNLen : normal;',
  '}',
].join('\n');

let _fallbackDataTex = null;
export function getFallbackDataTex() {
  if (!_fallbackDataTex) {
    const d = new Uint8Array([128, 128, 128, 128]);
    _fallbackDataTex = new THREE.DataTexture(d, 1, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
    _fallbackDataTex.colorSpace = THREE.NoColorSpace;
    _fallbackDataTex.needsUpdate = true;
  }
  return _fallbackDataTex;
}

export function resolvePbrTex(pbrTextures) {
  const fb = getFallbackDataTex();
  return {
    tRipstop: (pbrTextures && pbrTextures.tRipstop) || fb,
    tGear: (pbrTextures && pbrTextures.tGear) || fb,
    tHard: (pbrTextures && pbrTextures.tHard) || fb,
    tCloth: (pbrTextures && pbrTextures.tCloth) || fb,
  };
}

export function makeRigMaterial(rimHex, rimGain, dead, pbrTextures, sharedDetail, teamId = 1) {
  const tex = resolvePbrTex(pbrTextures);
  const u = {
    uRim: { value: new THREE.Color(rimHex).multiplyScalar(rimGain) },
    uFlash: { value: 0 },
    uFlashCol: { value: new THREE.Color(1, 1, 1) },
    uWound: { value: 0 },
    uBlind: { value: 0 },
    uTime: { value: 0 },
    uDead: { value: dead ? 1 : 0 },
    uGlow: { value: HDR.teamGlow },
    uTeamId: { value: teamId ? 1 : 0 },
    uWoundPos: { value: new THREE.Vector4(0, 0.2, 0, -1) },
    uWoundPos2: { value: new THREE.Vector4(0, 0.2, 0, -1) },
    uWoundAge: { value: new THREE.Vector2(0, 0) },
    uWoundMeta: { value: new THREE.Vector4(1, 0, 0, 0) },
    uDetail: sharedDetail || { value: 1.0 },
    tRipstop: { value: tex.tRipstop },
    tGear: { value: tex.tGear },
    tHard: { value: tex.tHard },
    tCloth: { value: tex.tCloth },
  };
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1.0, metalness: 1.0 });
  m.userData.u = u;
  m.onBeforeCompile = (sh) => {
    centroidColor(sh);
    sh.uniforms.uRim = u.uRim;
    sh.uniforms.uFlash = u.uFlash;
    sh.uniforms.uFlashCol = u.uFlashCol;
    sh.uniforms.uWound = u.uWound;
    sh.uniforms.uBlind = u.uBlind;
    sh.uniforms.uTime = u.uTime;
    sh.uniforms.uDead = u.uDead;
    sh.uniforms.uGlow = u.uGlow;
    sh.uniforms.uTeamId = u.uTeamId;
    sh.uniforms.uWoundPos = u.uWoundPos;
    sh.uniforms.uWoundPos2 = u.uWoundPos2;
    sh.uniforms.uWoundAge = u.uWoundAge;
    sh.uniforms.uWoundMeta = u.uWoundMeta;
    sh.uniforms.uDetail = u.uDetail;
    sh.uniforms.tRipstop = u.tRipstop;
    sh.uniforms.tGear = u.tGear;
    sh.uniforms.tHard = u.tHard;
    sh.uniforms.tCloth = u.tCloth;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\n#ifdef USE_SKINNING\nattribute vec4 aJoint;\n#endif\nattribute vec3 pbr;\nattribute vec2 aTexUv;\nattribute vec3 aTan;\nattribute float aMatId;\nvarying vec4 vPbrH;\nvarying vec3 vBodyPos;\nvarying vec4 vBoneN;\nvarying vec2 vTexUv;\nvarying vec3 vViewTan;\nvarying float vMatId;')
      .replace('#include <begin_vertex>', [
        '#include <begin_vertex>',
        'vPbrH = vec4(pbr, 0.0);',
        'vBodyPos = position;',
        'vTexUv = aTexUv;',
        'vMatId = aMatId;',
        'vBoneN = vec4(normal, -1.0);',
        '#ifdef USE_SKINNING',
        'vPbrH.w = step(1.5, skinIndex.x) * step(skinIndex.x, 2.5);',
        'vBoneN.w = skinIndex.x;',
        '#endif',
      ].join('\n'))
      // Transform normal AND tangent by opsBone -> normalMatrix!
      .replace('#include <skinbase_vertex>', OPS_SKIN_BASE_GLSL)
      .replace('#include <skinnormal_vertex>', [
        '#ifdef USE_SKINNING',
        'objectNormal = (opsBone * vec4(objectNormal, 0.0)).xyz;',
        'vec3 opsObjTan = (opsBone * vec4(aTan, 0.0)).xyz;',
        '#else',
        'vec3 opsObjTan = aTan;',
        '#endif',
        'vViewTan = normalMatrix * opsObjTan;',
      ].join('\n'))
      .replace('#include <skinning_vertex>', OPS_SKIN_VERTEX_GLSL);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', [
        '#include <common>',
        'uniform vec3 uRim;',
        'uniform float uFlash;',
        'uniform vec3 uFlashCol;',
        'uniform float uWound;',
        'uniform float uBlind;',
        'uniform float uTime;',
        'uniform float uDead;',
        'uniform float uGlow;',
        'uniform float uTeamId;',
        'uniform vec4 uWoundPos;',
        'uniform vec4 uWoundPos2;',
        'uniform vec2 uWoundAge;',
        'uniform vec4 uWoundMeta;',
        'varying vec4 vPbrH;',
        'varying vec3 vBodyPos;',
        'varying vec4 vBoneN;',
        OPS_DETAIL_DECL_GLSL,
        // Smooth noise 0..1 with one blob per unit length: ragged edges and small shapes of the camouflage print.
        'float opsHash(vec3 p) { p = fract(p * vec3(0.1031, 0.1030, 0.0973)); p += dot(p, p.yxz + 33.33); return fract((p.x + p.y) * p.z); }',
        'float opsNoise(vec3 p) {',
        '  vec3 i = floor(p);',
        '  vec3 f = p - i;',
        '  f = f * f * (3.0 - 2.0 * f);',
        '  vec4 a = vec4(opsHash(i), opsHash(i + vec3(1.0, 0.0, 0.0)), opsHash(i + vec3(0.0, 1.0, 0.0)), opsHash(i + vec3(1.0, 1.0, 0.0)));',
        '  vec4 b = vec4(opsHash(i + vec3(0.0, 0.0, 1.0)), opsHash(i + vec3(1.0, 0.0, 1.0)), opsHash(i + vec3(0.0, 1.0, 1.0)), opsHash(i + vec3(1.0)));',
        '  a = mix(a, b, f.z);',
        '  a.xy = mix(a.xy, a.zw, f.y);',
        '  return mix(a.x, a.y, f.x);',
        '}',
      ].join('\n'))
      .replace('#include <color_fragment>', [
        '#include <color_fragment>',
        OPS_DETAIL_SAMPLE_GLSL,
        // Quad-safe screen derivatives outside every non-uniform branch (zero extra varyings).
        'vec3 opsDBdx = dFdx(vBodyPos);',
        'vec3 opsDBdy = dFdy(vBodyPos);',
        'vec3 opsDPdx = dFdx(-vViewPosition);',
        'vec3 opsDPdy = dFdy(-vViewPosition);',
        'float opsFw = max(length(abs(opsDBdx) + abs(opsDBdy)), 1e-6);',
        'float opsBoneId = floor(vBoneN.w + 0.5);',
        'float opsHasBone = step(-0.5, opsBoneId);',
        'float opsIsHeadBone = step(1.5, opsBoneId) * step(opsBoneId, 2.5);',
        'float opsIsFootBone = step(4.5, opsBoneId) * step(opsBoneId, 5.5) + step(7.5, opsBoneId) * step(opsBoneId, 8.5);',
        'float opsIsCloth = step(-0.5, opsMid) * step(opsMid, 0.5) * (1.0 - opsIsHeadBone);',
        'float opsIsGear = (step(0.5, opsMid) * step(opsMid, 1.5) + step(13.5, opsMid) * step(opsMid, 14.5)) * (1.0 - opsIsHeadBone) * (1.0 - opsIsFootBone);',
        'float opsFoldEnv = 0.0;',
        'float opsFoldCav = 0.0;',
        'float opsFoldVis = 0.0;',
        'float opsDust = 0.0;',
        'float opsGearEdge = 0.0;',
        'vec3 opsFoldGrad = vec3(0.0);',
        'if (opsIsCloth > 0.5 || opsIsGear > 0.5) {',
        '  vec3 fp = vBodyPos;',
        '  float n0L = length(vBoneN.xyz);',
        '  vec3 n0 = n0L > 1e-4 ? vBoneN.xyz / n0L : vec3(0.0, 1.0, 0.0);',
        '  float isPelv = step(-0.5, opsBoneId) * step(opsBoneId, 0.5);',
        '  float isChst = step(0.5, opsBoneId) * step(opsBoneId, 1.5);',
        '  float isTh = step(2.5, opsBoneId) * step(opsBoneId, 3.5) + step(5.5, opsBoneId) * step(opsBoneId, 6.5);',
        '  float isSh = step(3.5, opsBoneId) * step(opsBoneId, 4.5) + step(6.5, opsBoneId) * step(opsBoneId, 7.5);',
        '  float isUa = step(8.5, opsBoneId) * step(opsBoneId, 9.5) + step(10.5, opsBoneId) * step(opsBoneId, 11.5);',
        '  float isFa = step(9.5, opsBoneId) * step(opsBoneId, 10.5) + step(11.5, opsBoneId) * step(opsBoneId, 12.5);',
        '  float isLimb = clamp(isTh + isSh + isUa + isFa, 0.0, 1.0);',
        '  float isLeft = step(2.5, opsBoneId) * step(opsBoneId, 4.5) + step(8.5, opsBoneId) * step(opsBoneId, 10.5);',
        '  float sideSgn = mix(1.0, -1.0, isLeft);',
        '  float bonePh = max(opsBoneId, 0.0) * 2.13 + sideSgn * 0.57;',
        '  float fBase = 1.0 - smoothstep(0.85, 2.1, opsFw * 36.0);',
        '  float fFine = 1.0 - smoothstep(0.75, 1.85, opsFw * 56.0);',
        '  float cVis1 = 1.0 - smoothstep(0.85, 2.0, opsFw * 11.0);',
        '  float cVis2 = 1.0 - smoothstep(0.70, 1.65, opsFw * 16.0);',
        '  opsFoldVis = fBase * mix(0.35, 1.0, uDetail);',
        // Bone-local compression/drape envelopes (boot blousing, behind-knee, inner elbow, cuff, waist, groin whiskers)
        '  float dKnee = (fp.y + 0.02) * 11.5;',
        '  float dElb = (fp.y + 0.01) * 13.0;',
        '  float dWaist = (fp.y - 0.03) * 12.0;',
        '  float shBlouse = 1.0 - smoothstep(-0.26, -0.09, fp.y);',
        '  float shPop = smoothstep(-0.10, 0.58, -n0.x) * exp(-dKnee * dKnee) * 1.0;',
        '  float thGroin = smoothstep(-0.22, -0.01, fp.y) * 0.72;',
        '  float thKnee = (1.0 - smoothstep(-0.41, -0.22, fp.y)) * 0.80;',
        '  float faElb = smoothstep(-0.10, 0.58, -n0.x) * exp(-dElb * dElb) * 1.0;',
        '  float faCuff = (1.0 - smoothstep(-0.22, -0.10, fp.y)) * 0.88;',
        '  float uaElb = (1.0 - smoothstep(-0.30, -0.13, fp.y)) * (0.58 + 0.42 * smoothstep(-0.12, 0.58, n0.x));',
        '  float uaPit = smoothstep(-0.14, 0.04, fp.y) * 0.68;',
        '  float chstEnv = 0.52 + 0.48 * exp(-dWaist * dWaist);',
        '  float pelvEnv = 0.44 + 0.46 * (1.0 - smoothstep(-0.08, 0.10, fp.y));',
        '  opsFoldEnv = mix(0.55, clamp(',
        '    isSh * max(max(shBlouse, shPop), 0.48) +',
        '    isTh * max(thGroin + thKnee, 0.45) +',
        '    isFa * max(max(faElb, faCuff), 0.46) +',
        '    isUa * max(max(uaElb, uaPit), 0.45) +',
        '    isChst * chstEnv + isPelv * pelvEnv, 0.0, 1.0), opsHasBone);',
        // Fold patterns differ per bone, so they fade out where a knee or an elbow joins two of them
        '  float yCut = isTh * (fp.y + 0.40) + isSh * fp.y + isUa * (fp.y + 0.28) + isFa * fp.y;',
        '  opsFoldEnv *= 1.0 - isLimb * opsHasBone * exp(-yCut * yCut * 900.0);',
        // Clothes on a skinned body carry simulated folds in their shape (ops_folds.js); only a trace of these waves stays
        '  if (opsIsCloth > 0.5) opsFoldEnv *= mix(0.45, 0.10, uDetail * opsHasBone);',
        // Pinched, irregular, branching directional cloth fold field + exact analytic gradient (no corrugated rings)
        '  float hComb = 0.0;',
        '  if (opsFoldVis > 0.001) {',
        '    float dLat = sqrt(fp.z * fp.z + 0.0025);',
        '    float dLatDz = fp.z / dLat;',
        '    vec3 kwA = vec3(13.5, 11.7, 15.1);',
        '    float aWA = dot(kwA, fp) + bonePh;',
        '    float sWA = sin(aWA);',
        '    float cWA = cos(aWA);',
        '    float warpA = 1.05 * sWA;',
        '    vec3 gWarpA = (1.05 * cWA) * kwA;',
        '    vec3 k1 = vec3(9.0, 16.0, 12.0);',
        '    float kL1 = -14.0;',
        '    if (opsHasBone > 0.5) {',
        '      k1 = isPelv * vec3(10.0, 14.0, 8.0 * sideSgn) + isChst * vec3(8.0, 19.0, 14.0 * sideSgn)',
        '         + isTh * vec3(14.0, 13.0, 18.0 * sideSgn) + isSh * vec3(-16.0, 24.0, 15.0 * sideSgn)',
        '         + isUa * vec3(13.0, 15.0, 17.0 * sideSgn) + isFa * vec3(17.0, 25.0, 15.0 * sideSgn);',
        '      kL1 = isPelv * -24.0 + isChst * 12.0 + isTh * -18.0 + isSh * 22.0 + isUa * -16.0 + isFa * -24.0;',
        '    }',
        '    float u1 = dot(k1, fp) + kL1 * dLat + warpA + bonePh;',
        '    vec3 gu1 = k1 + vec3(0.0, 0.0, kL1 * dLatDz) + gWarpA;',
        '    float s1 = sin(u1);',
        '    float c1 = cos(u1);',
        '    float r1f = sqrt(s1 * s1 + 0.022);',
        '    float f1c = r1f + 0.14 * s1 * c1 - 0.68;',
        '    vec3 gf1 = gu1 * (s1 * c1 / r1f + 0.14 * (c1 * c1 - s1 * s1));',
        '    vec3 km1 = vec3(14.3, 11.7, 17.9 * sideSgn);',
        '    float am1 = dot(km1, fp) + bonePh * 1.13 + 0.5;',
        '    float m1 = 0.625 + 0.375 * sin(am1);',
        '    vec3 gm1 = (0.375 * cos(am1)) * km1;',
        '    float h1 = m1 * f1c;',
        '    vec3 gh1 = f1c * gm1 + m1 * gf1;',
        '    float h2 = 0.0;',
        '    vec3 gh2 = vec3(0.0);',
        '    if (fFine > 0.001) {',
        '      float warpB = 0.85 * cWA;',
        '      vec3 gWarpB = (-0.85 * sWA) * kwA;',
        '      vec3 k2 = vec3(-14.0, 22.0, -16.0);',
        '      float kL2 = 18.0;',
        '      if (opsHasBone > 0.5) {',
        '        k2 = isPelv * vec3(-15.0, 21.0, -13.0 * sideSgn) + isChst * vec3(-14.0, 26.0, -18.0 * sideSgn)',
        '           + isTh * vec3(-18.0, 22.0, -16.0 * sideSgn) + isSh * vec3(19.0, 32.0, -18.0 * sideSgn)',
        '           + isUa * vec3(-16.0, 24.0, -18.0 * sideSgn) + isFa * vec3(-19.0, 34.0, -17.0 * sideSgn);',
        '        kL2 = isPelv * 20.0 + isChst * -18.0 + isTh * 22.0 + isSh * -24.0 + isUa * 20.0 + isFa * 26.0;',
        '      }',
        '      float u2 = dot(k2, fp) + kL2 * dLat + warpB - bonePh * 0.79;',
        '      vec3 gu2 = k2 + vec3(0.0, 0.0, kL2 * dLatDz) + gWarpB;',
        '      float s2 = sin(u2);',
        '      float c2 = cos(u2);',
        '      float r2f = sqrt(s2 * s2 + 0.055);',
        '      float f2c = r2f - 0.11 * s2 * c2 - 0.69;',
        '      vec3 gf2 = gu2 * (s2 * c2 / r2f - 0.11 * (c2 * c2 - s2 * s2));',
        '      vec3 km2 = vec3(-15.7, 13.3, -16.9 * sideSgn);',
        '      float am2 = dot(km2, fp) - bonePh * 0.89 + 1.9;',
        '      float m2 = 0.60 + 0.40 * sin(am2);',
        '      vec3 gm2 = (0.40 * cos(am2)) * km2;',
        '      h2 = m2 * f2c;',
        '      gh2 = f2c * gm2 + m2 * gf2;',
        '    }',
        '    hComb = 0.62 * h1 + 0.38 * fFine * h2;',
        '    opsFoldGrad = (0.62 * gh1 + 0.38 * fFine * gh2) * 0.0220;',
        '    opsFoldCav = 1.0 - smoothstep(-0.26, 0.10, hComb);',
        '  }',
        '  if (opsIsCloth > 0.5) {',
        // Broad, low-contrast derivative-bandlimited camo (swatches >= ~8-28 cm; uTeamId 1=CT, 0=T)
        '    float cA = 0.5;',
        '    if (cVis1 > 0.001) {',
        '      float bOff = max(opsBoneId, 0.0) - isSh - isFa;',
        '      vec3 cfp = fp - vec3(0.0, isSh * 0.40 + isFa * 0.28, 0.0);', // one leg / one sleeve = one continuous print
        '      cfp.xz *= 1.0 - (isUa + isFa) * exp(-yCut * yCut * 700.0);', // the forearm rolls against the upper arm
        '      cfp += uTeamId * vec3(1.7, 0.9, 2.3);', // each team has its own piece of the printed cloth
        '      vec3 cp = cfp * vec3(0.90, 1.25, 0.90) + vec3(bOff * 1.91, bOff * 0.73, bOff * 2.47);',
        '      vec3 wp = cp + 0.048 * sin(cp.yzx * 6.2 + vec3(0.4, 1.8, 2.9));',
        '      vec3 sW = sin(wp * 9.2 + vec3(0.0, 1.7, 3.1));',
        '      vec3 cW = cos(wp.yzx * 7.6 + vec3(2.1, 0.5, 1.2));',
        '      cA = clamp(0.5 + 0.32 * dot(sW, cW), 0.0, 1.0);',
        '      float cB = mix(0.5, clamp(0.5 - 0.32 * dot(sW, cW.zxy), 0.0, 1.0), cVis2);',
        // Printed cloth has hard, ragged outlines: noise moves the edges, then small spots and twigs fill the large shapes
        '      float cRag = cVis2 > 0.001 ? (opsNoise(cp * 24.0) - 0.5) * 0.60 + (opsNoise(cp * 61.0 + 7.0) - 0.5) * 0.34 : 0.0;',
        '      cA = mix(0.5, cA + cRag * 0.24 * cVis2, cVis1);',
        '      cB += cRag * 0.28 * cVis2;',
        '      float cS = cVis2 > 0.001 ? mix(0.5, opsNoise(cp * vec3(15.0, 8.0, 15.0) + 3.7 + cRag) * 0.70 + opsNoise(cp * vec3(34.0, 20.0, 34.0)) * 0.30 + cRag * 0.22, cVis2) : 0.5;',
        '      float eW = clamp(opsFw * 0.55, 0.012, 0.06);',
        '      vec3 ctCamo = mix(vec3(1.00), vec3(1.26, 1.27, 1.27), smoothstep(0.56 - eW, 0.56 + eW, cA));',
        '      ctCamo = mix(ctCamo, vec3(0.60, 0.64, 0.71), 1.0 - smoothstep(0.38 - eW, 0.38 + eW, cA));',
        '      ctCamo = mix(ctCamo, vec3(0.42, 0.46, 0.54), smoothstep(0.62 - eW, 0.62 + eW, cB) * 0.85);',
        '      ctCamo = mix(ctCamo, vec3(0.46, 0.50, 0.58), smoothstep(0.655 - eW, 0.655 + eW, cS) * 0.8);',
        '      vec3 tCamo = mix(vec3(1.00), vec3(1.28, 1.20, 1.04), smoothstep(0.58 - eW, 0.58 + eW, cA));',
        '      tCamo = mix(tCamo, vec3(0.56, 0.68, 0.42), 1.0 - smoothstep(0.38 - eW, 0.38 + eW, cA));',
        '      tCamo = mix(tCamo, vec3(0.42, 0.31, 0.22), smoothstep(0.62 - eW, 0.62 + eW, cB) * 0.88);',
        '      tCamo = mix(tCamo, vec3(0.36, 0.30, 0.20), smoothstep(0.655 - eW, 0.655 + eW, cS) * 0.8);',
        '      diffuseColor.rgb *= mix(tCamo, ctCamo, uTeamId);',
        '    }',
        // Cavity AO, side stitch seams, ridge/knee/elbow fabric wear
        '    diffuseColor.rgb *= mix(1.0, 0.50, opsFoldCav * opsFoldEnv * opsFoldVis);',
        '    float seamBand = (isLimb + isChst * 0.6) * (1.0 - smoothstep(0.020, 0.065, abs(n0.x))) * mix(0.25, 1.0, cVis2) * opsHasBone;',
        '    float edgeWear = smoothstep(0.05, 0.20, hComb) * opsFoldEnv * opsFoldVis * 0.11;',
        '    float jointRub = ((isSh + isTh) * exp(-yCut * yCut * 130.0) * smoothstep(0.05, 0.78, n0.x) + isFa * exp(-dElb * dElb) * smoothstep(0.05, 0.78, n0.x)) * 0.11 * opsHasBone;',
        '    diffuseColor.rgb *= (1.0 - seamBand * 0.26);',
        '    diffuseColor.rgb += mix(vec3(0.050, 0.044, 0.032), vec3(0.032, 0.038, 0.046), uTeamId) * (edgeWear + jointRub);',
        // Dusty lower legs (shins + front knee scuffs + faint thigh hem bleed)
        '    float dustMod = 0.72 + 0.28 * cA;',
        '    opsDust = (isSh * (1.0 - smoothstep(-0.28, 0.04, fp.y))',
        '             + isSh * smoothstep(-0.15, 0.05, fp.y) * (0.30 + 0.24 * smoothstep(-0.05, 0.65, n0.x))',
        '             + isTh * (1.0 - smoothstep(-0.41, -0.22, fp.y)) * (0.30 + 0.24 * smoothstep(-0.05, 0.65, n0.x))) * dustMod * opsHasBone;',
        '    opsDust = clamp(opsDust, 0.0, 1.0) * mix(0.44, 0.42, uTeamId);',
        '    vec3 dustCol = mix(vec3(0.195, 0.172, 0.128), vec3(0.145, 0.140, 0.128), uTeamId);',
        '    diffuseColor.rgb = mix(diffuseColor.rgb, dustCol, opsDust);',
        '  } else {',
        // Subtle Cordura/canvas gear: stiff crease AO + horizontal/sloped bevel fray (avoids vertical stripes on carrier cylinder)
        '    opsFoldEnv *= 0.30;',
        '    vec3 an = abs(n0);',
        '    float horizBev = smoothstep(0.18, 0.36, an.y) * (1.0 - smoothstep(0.78, 0.94, an.y));',
        '    float cornerBev = (1.0 - smoothstep(0.72, 0.94, max(max(an.x, an.y), an.z))) * 0.25;',
        '    float wearMod = 0.55 + 0.45 * sin(dot(fp, vec3(19.0, 23.0, 17.0)) + bonePh);',
        '    opsGearEdge = clamp(horizBev + cornerBev, 0.0, 1.0) * wearMod * opsFoldVis;',
        '    diffuseColor.rgb *= mix(1.0, 0.84, opsFoldCav * opsFoldEnv * opsFoldVis);',
        '    diffuseColor.rgb += mix(vec3(0.052, 0.045, 0.034), vec3(0.036, 0.041, 0.048), uTeamId) * opsGearEdge;',
        '  }',
        '}',
        // Stain only porous fabric/gear/leather/skin (excludes helmets 2/3, rubber 8, metal 9/10, wood 11, polymer 12, optic 13).
        'float opsStainable = clamp(step(opsMid, 1.5) + step(3.5, opsMid) * step(opsMid, 7.5) + step(13.5, opsMid), 0.0, 1.0);',
        'float opsWoundWeight = opsStainable * mix(1.0, 0.35, vPbrH.w * step(3.5, opsMid) * step(opsMid, 4.5));',
        'float opsLum = dot(diffuseColor.rgb, vec3(0.2126, 0.7152, 0.0722));',
        'if (uDead > 0.01) {',
        '  vec3 deadBase = mix(diffuseColor.rgb, vec3(opsLum), 0.58);',
        '  deadBase *= mix(0.56, 0.42, smoothstep(0.06, 0.35, opsLum)) * vec3(1.04, 0.94, 0.86);',
        '  deadBase *= mix(1.0, 0.86, opsFoldCav * 0.50);',
        '  diffuseColor.rgb = mix(diffuseColor.rgb, deadBase, uDead);',
        '}',
        'float soakWetAmt = 0.0;',
        'float soakRimDry = 0.0;',
        'if (uDead > 0.01 && uWoundAge.x > 0.001 && opsWoundWeight > 0.01 && vPbrH.x < 0.5) {',
        '  float wBone1 = floor(uWoundPos.w + 0.5);',
        '  float wBone2 = floor(uWoundPos2.w + 0.5);',
        '  float wMode = floor(uWoundMeta.z + 0.5);',
        '  float wDist = 99.0;',
        '  vec3 wSamplePos = vBodyPos;',
        '  float wMatch1 = 0.0;',
        '  if (abs(opsBoneId - wBone1) < 0.5) {',
        '    wMatch1 = 1.0;',
        '  } else if (abs(wBone1 - 1.0) < 0.5 && opsBoneId < 0.5 && vBodyPos.y > 0.02) {',
        '    wSamplePos = vec3(vBodyPos.x, vBodyPos.y - 0.19, vBodyPos.z);',
        '    wMatch1 = 1.0;',
        '  } else if (abs(wBone1 - 2.0) < 0.5 && abs(opsBoneId - 1.0) < 0.5 && vBodyPos.y > 0.25) {',
        '    wSamplePos = vec3(vBodyPos.x, vBodyPos.y - 0.365, vBodyPos.z);',
        '    wMatch1 = 1.0;',
        '  } else if (abs(wBone1 - 1.0) < 0.5 && abs(opsBoneId - 9.0) < 0.5 && uWoundPos.z < -0.05 && vBodyPos.y > -0.18) {',
        '    wSamplePos = vec3(vBodyPos.x, vBodyPos.y + 0.29, vBodyPos.z - 0.225);',
        '    wMatch1 = 1.0;',
        '  } else if (abs(wBone1 - 1.0) < 0.5 && abs(opsBoneId - 11.0) < 0.5 && uWoundPos.z > 0.05 && vBodyPos.y > -0.18) {',
        '    wSamplePos = vec3(vBodyPos.x, vBodyPos.y + 0.29, vBodyPos.z + 0.225);',
        '    wMatch1 = 1.0;',
        '  }',
        '  if (wMatch1 > 0.5) {',
        '    if (abs(wMode - 2.0) < 0.5) {',
        '      float wS = uWoundMeta.w;',
        '      vec3 o1 = vec3((opsHash(vec3(wS * 11.3, 1.7, 3.1)) - 0.5) * 0.06, (opsHash(vec3(wS * 17.9, 2.3, 5.7)) - 0.5) * 0.08, (opsHash(vec3(wS * 23.1, 4.1, 1.3)) - 0.5) * 0.11);',
        '      vec3 o2 = vec3((opsHash(vec3(wS * 31.7, 7.1, 2.9)) - 0.5) * 0.06, (opsHash(vec3(wS * 37.3, 3.7, 8.3)) - 0.5) * 0.09, (opsHash(vec3(wS * 41.9, 6.1, 4.7)) - 0.5) * 0.12);',
        '      wDist = min(length(wSamplePos - uWoundPos.xyz), min(length(wSamplePos - (uWoundPos.xyz + o1)), length(wSamplePos - (uWoundPos.xyz + o2))));',
        '    } else {',
        '      wDist = length(wSamplePos - uWoundPos.xyz);',
        '    }',
        '  }',
        '  if (wBone2 >= 0.0) {',
        '    vec3 wSamplePos2 = vBodyPos;',
        '    float wMatch2 = 0.0;',
        '    if (abs(opsBoneId - wBone2) < 0.5) {',
        '      wMatch2 = 1.0;',
        '    } else if (abs(wBone2 - 1.0) < 0.5 && opsBoneId < 0.5 && vBodyPos.y > 0.02) {',
        '      wSamplePos2 = vec3(vBodyPos.x, vBodyPos.y - 0.19, vBodyPos.z);',
        '      wMatch2 = 1.0;',
        '    } else if (abs(wBone2 - 2.0) < 0.5 && abs(opsBoneId - 1.0) < 0.5 && vBodyPos.y > 0.25) {',
        '      wSamplePos2 = vec3(vBodyPos.x, vBodyPos.y - 0.365, vBodyPos.z);',
        '      wMatch2 = 1.0;',
        '    } else if (abs(wBone2 - 0.0) < 0.5 && abs(opsBoneId - 1.0) < 0.5 && vBodyPos.y < 0.12) {',
        '      wSamplePos2 = vec3(vBodyPos.x, vBodyPos.y + 0.19, vBodyPos.z);',
        '      wMatch2 = 1.0;',
        '    }',
        '    if (wMatch2 > 0.5) {',
        '      float w2Mul = abs(wMode - 1.0) < 0.5 ? 0.88 : (abs(wMode - 4.0) < 0.5 ? 0.92 : 1.08);',
        '      wDist = min(wDist, length(wSamplePos2 - uWoundPos2.xyz) * w2Mul);',
        '    }',
        '  }',
        '  if (wDist < 0.65) {',
        '    float rCur = mix(0.055, 0.245 * uWoundMeta.x, uWoundAge.x);',
        '    float nLow = opsNoise(vBodyPos * 18.0 + uWoundMeta.w * 7.3);',
        '    float nHi = opsNoise(vBodyPos * 46.0 + nLow * 1.4);',
        '    float opsIsCordura = step(0.5, opsMid) * step(opsMid, 1.5) + step(13.5, opsMid) * step(opsMid, 14.5);',
        '    float opsIsPatch = step(14.5, opsMid);',
        '    float weaveBreak = mix(1.0 - sRip.b, 1.0 - sGear.b, opsIsCordura);',
        '    float foldWick = 1.0 + 0.42 * opsFoldCav + 0.22 * weaveBreak;',
        '    float wEdge = rCur * foldWick * (0.72 + 0.34 * nLow + 0.20 * nHi);',
        '    float soakWeight = opsWoundWeight * uDead * clamp(uWoundMeta.y, 0.0, 1.0) * (1.0 - 0.85 * opsIsPatch);',
        '    float matAbs = mix(mix(0.75, 1.0, opsIsCloth), 0.55, opsIsCordura);',
        '    float soakMask = (1.0 - smoothstep(wEdge * 0.28, wEdge + 0.026, wDist)) * soakWeight;',
        '    float coreMask = (1.0 - smoothstep(wEdge * 0.14, wEdge * 0.62 + 0.012, wDist)) * soakWeight;',
        '    float rimDry = clamp(smoothstep(wEdge * 0.38, wEdge, wDist) * 0.58 + uWoundAge.y, 0.0, 1.0);',
        '    float hSoak = mix(0.18, 0.90, coreMask) * soakMask * matAbs * (0.78 + 0.34 * weaveBreak);',
        '    vec3 sigAbs = mix(vec3(0.72, 4.60, 4.20), vec3(2.10, 6.00, 6.80), rimDry);',
        '    vec3 soakT = exp(-sigAbs * hSoak);',
        '    diffuseColor.rgb *= soakT;',
        '    diffuseColor.rgb += vec3(0.022, 0.003, 0.003) * coreMask * (1.0 - rimDry) * matAbs;',
        '    soakWetAmt = clamp(soakMask * (0.55 + 0.45 * coreMask) * mix(1.0, 0.55, opsIsCordura), 0.0, 1.0);',
        '    soakRimDry = rimDry;',
        '  }',
        '}',
        'float woundMask = 0.0;',
        'if (uWound > 0.001 && uDead < 0.5 && opsWoundWeight > 0.01 && vPbrH.x < 0.5) {',
        '  float wA = 0.5 + 0.5 * sin(vBodyPos.x * 13.5 + vBodyPos.y * 9.0 + 0.7) * cos(vBodyPos.z * 14.0 - vBodyPos.y * 11.5);',
        '  float wB = 0.5 + 0.5 * sin(vBodyPos.x * 27.0 - vBodyPos.z * 21.0) * cos(vBodyPos.y * 23.0 + vBodyPos.x * 16.0);',
        '  float wNoise = wA * 0.65 + wB * 0.35;',
        '  float wThresh = mix(0.76, 0.24, uWound);',
        '  woundMask = smoothstep(wThresh, wThresh + 0.14, wNoise) * uWound * opsWoundWeight;',
        '  vec3 wCol = mix(vec3(0.28, 0.014, 0.016), vec3(0.065, 0.004, 0.005), smoothstep(wThresh + 0.10, wThresh + 0.34, wNoise));',
        '  diffuseColor.rgb = mix(diffuseColor.rgb, wCol, woundMask * 0.90);',
        '}',
        'vec3 opsBase = diffuseColor.rgb;',
        // Branchlessly decode semantic uFlashCol into grounded saturated core tint (0.08..0.20 max, never mannequin whiteout)
        'float flIsDink = step(0.85, uFlashCol.r) * step(0.75, uFlashCol.g) * (1.0 - step(0.72, uFlashCol.b));',
        'float flIsArmor = (1.0 - step(0.75, uFlashCol.r)) * step(0.82, uFlashCol.b);',
        'float flIsFlesh = step(0.85, uFlashCol.r) * (1.0 - step(0.68, uFlashCol.g));',
        'vec3 flCoreTint = mix(vec3(0.82, 0.86, 0.92), vec3(0.46, 0.045, 0.055), flIsFlesh);',
        'flCoreTint = mix(flCoreTint, vec3(0.14, 0.42, 0.68), flIsArmor);',
        'flCoreTint = mix(flCoreTint, vec3(0.78, 0.50, 0.10), flIsDink);',
        'float flCoreAmt = uFlash * mix(0.12, 0.20, clamp(flIsFlesh + flIsDink * 0.5, 0.0, 1.0)) * mix(1.0, 0.40 + 0.60 * vPbrH.w, flIsDink);',
        'diffuseColor.rgb = mix(diffuseColor.rgb, flCoreTint, clamp(flCoreAmt, 0.0, 0.20));',
      ].join('\n'))
      .replace('#include <normal_fragment_maps>', [
        OPS_NORM_PERTURB_GLSL,
        // Mikkelsen surface-gradient fold normal perturbation (zero extra varyings, works skinned or unskinned).
        'float opsFoldStrength = opsFoldEnv * opsFoldVis * mix(0.92, 1.0, opsIsCloth);',
        'if (opsFoldStrength > 0.001) {',
        '  float bDx2 = dot(opsDBdx, opsDBdx);',
        '  float bDy2 = dot(opsDBdy, opsDBdy);',
        '  float pDx2 = dot(opsDPdx, opsDPdx);',
        '  float pDy2 = dot(opsDPdy, opsDPdy);',
        '  if (bDx2 < 4.0 * pDx2 + 1e-6 && bDy2 < 4.0 * pDy2 + 1e-6) {',
        '    vec3 r1 = cross(opsDPdy, normal);',
        '    vec3 r2 = cross(normal, opsDPdx);',
        '    float det = dot(opsDPdx, r1);',
        '    float ad = abs(det);',
        '    if (ad > 1e-10) {',
        '      float dHdx = dot(opsFoldGrad, opsDBdx);',
        '      float dHdy = dot(opsFoldGrad, opsDBdy);',
        '      vec3 sg = (det < 0.0 ? -1.0 : 1.0) * (r1 * dHdx + r2 * dHdy);',
        '      float sgLen = length(sg);',
        '      float maxSg = ad * 1.10;',
        '      if (sgLen > maxSg && sgLen > 1e-10) sg *= maxSg / sgLen;',
        // sg is perpendicular to normal, so length(np) >= 1: no guard needed, and strength does not depend on zoom.
        '      vec3 np = normal - sg * (opsFoldStrength / ad);',
        '      normal = np / length(np);',
        '    }',
        '  }',
        '}',
      ].join('\n'))
      .replace('#include <roughnessmap_fragment>', [
        '#include <roughnessmap_fragment>',
        'float toksvigLift = (1.0 - uDetail) * nAmp * 0.12;',
        'roughnessFactor = clamp(mix(vPbrH.y + rBias + toksvigLift, 0.88, uDead * 0.75), 0.08, 1.0);',
        'if (opsIsCloth > 0.5) {',
        '  float foldRough = (opsFoldCav * opsFoldVis + (1.0 - opsFoldVis) * 0.50) * opsFoldEnv * 0.06;',
        '  roughnessFactor = clamp(roughnessFactor + foldRough, 0.84, 1.0);',
        '  roughnessFactor = mix(roughnessFactor, 0.95, opsDust * 0.85);',
        '} else if (opsIsGear > 0.5) {',
        '  float gearRough = opsFoldCav * opsFoldEnv * opsFoldVis * 0.05;',
        '  roughnessFactor = clamp(roughnessFactor + gearRough - opsGearEdge * 0.03, 0.82, 1.0);',
        '}',
        'roughnessFactor = mix(roughnessFactor, mix(0.56, 0.88, soakRimDry), soakWetAmt);',
        'roughnessFactor = mix(roughnessFactor, 0.26, woundMask * 0.68);',
      ].join('\n'))
      .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nmetalnessFactor = clamp(vPbrH.z, 0.0, 1.0);')
      .replace('#include <emissivemap_fragment>', [
        '#include <emissivemap_fragment>',
        'totalEmissiveRadiance += opsBase * vPbrH.x * uGlow * (1.0 - uDead * 0.9);',
        'float bStrobe = 0.68 + 0.32 * sin(uTime * 14.0);',
        'float bHead = uBlind * (1.0 - uDead) * vPbrH.w;',
        'float bGlow = bHead * bStrobe;',
        'if (bHead > 0.01) {',
        '  float frontGoggles = smoothstep(0.036, 0.115, vBodyPos.x);',
        '  float upperHelmet = smoothstep(0.072, 0.187, vBodyPos.y);',
        '  totalEmissiveRadiance += vec3(2.8, 2.7, 2.4) * (vPbrH.x * 1.9 * bGlow);',
        '  totalEmissiveRadiance += vec3(2.1, 2.05, 1.9) * (frontGoggles * 0.42 + upperHelmet * 0.24) * bGlow;',
        '}',
      ].join('\n'))
      .replace('#include <lights_physical_fragment>', 'diffuseColor.rgb *= mix(0.84, 1.04, smoothstep(-0.7, 0.65, normal.y));\n#include <lights_physical_fragment>')
      .replace('#include <lights_fragment_begin>', [
        '#include <lights_fragment_begin>',
        'float opsNdv = saturate(dot(normal, geometryViewDir));',
        // Subtle grazing team rim masked OFF on skin and firearms/optics (zero neon robot outlines!)
        'float opsRim = smoothstep(0.66, 0.97, 1.0 - opsNdv);',
        'opsRim *= 0.22 + 0.78 * smoothstep(-0.15, 0.75, normal.y);',
        'opsRim *= (1.0 - opsIsSkin) * (1.0 - step(0.50, metalnessFactor));',
        'totalEmissiveRadiance += uRim * opsRim * (1.0 - uDead);',
        // Grazing kinetic shock-rim hit flash (replaces flat pastel washout)
        'if (uFlash > 0.001) {',
        '  float flFres = pow(max(1.0 - opsNdv, 1e-4), 2.8);',
        '  float flFresSharp = pow(max(1.0 - opsNdv, 1e-4), 4.2);',
        '  float flKeyAlign = pow(max(saturate(dot(normal, normalize(vec3(-0.55, 0.72, 0.42)))), 1e-4), 3.0);',
        '  vec3 flRimTint = mix(vec3(0.85, 0.88, 0.92), vec3(0.92, 0.045, 0.055), flIsFlesh);',
        '  flRimTint = mix(flRimTint, vec3(0.30, 0.78, 1.05), flIsArmor);',
        '  flRimTint = mix(flRimTint, vec3(1.20, 0.80, 0.16), flIsDink);',
        '  float flHeadMask = mix(1.0, 0.18 + 0.82 * vPbrH.w, flIsDink);',
        '  totalEmissiveRadiance += flRimTint * (uFlash * flHeadMask * (flFres * 0.58 + flFresSharp * 0.95 + flKeyAlign * 0.24));',
        '}',
        // Warm subtle subsurface wrap on human skin + wool/shemagh grazing fuzz + Kevlar dome rim
        'totalEmissiveRadiance += diffuseColor.rgb * vec3(0.32, 0.085, 0.045) * opsIsSkin * (1.0 - uDead) * (0.28 + 0.42 * smoothstep(-0.2, 0.6, -normal.y));',
        'totalEmissiveRadiance += diffuseColor.rgb * (0.22 * opsIsKnit * (1.0 - uDead) * pow(max(1.0 - opsNdv, 1e-4), 3.0));',
        'totalEmissiveRadiance += vec3(0.05, 0.06, 0.075) * opsIsHelmet * (1.0 - uDead) * pow(max(1.0 - opsNdv, 1e-4), 3.2);',
        'if (bHead > 0.01) {',
        '  float topRim = smoothstep(0.101, 0.202, vBodyPos.y);',
        '  totalEmissiveRadiance += vec3(2.35, 2.30, 2.10) * (opsRim * topRim * 1.35 * bGlow);',
        '}',
      ].join('\n'))
      .replace('#include <lights_fragment_maps>', OPS_ENV_FALLBACK_GLSL);
  };
  m.customProgramCacheKey = () => 'opsRigV3';
  return m;
}

// Single-bone B_HEAD transparent polycarbonate ballistic visor, CBRN lens & eye-pro builder!

export function disposeFallbackDataTex() {
  if (_fallbackDataTex) { _fallbackDataTex.dispose(); _fallbackDataTex = null; }
}

export function makeVisorMaterial() {
  const m = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.05,
    metalness: 0.15,
    transparent: true,
    opacity: 0.99,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  m.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec2 aVisor;\nvarying vec2 vVisor;\nvarying vec3 vLocalV;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvVisor = aVisor;\nvLocalV = position;')
      .replace('#include <skinbase_vertex>', '#ifdef USE_SKINNING\nmat4 opsBone = bindMatrixInverse * getBoneMatrix(skinIndex.x) * bindMatrix;\n#endif')
      .replace('#include <skinnormal_vertex>', '#ifdef USE_SKINNING\nobjectNormal = (opsBone * vec4(objectNormal, 0.0)).xyz;\n#endif')
      .replace('#include <skinning_vertex>', '#ifdef USE_SKINNING\ntransformed = (opsBone * vec4(transformed, 1.0)).xyz;\n#endif');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vVisor;\nvarying vec3 vLocalV;')
      .replace('#include <lights_fragment_maps>', OPS_ENV_FALLBACK_GLSL)
      .replace('#include <opaque_fragment>', [
        'vec3 vDir = geometryViewDir;',
        'float vNdv = abs(dot(normal, vDir));',
        // View-dependent Schlick Fresnel (R0=0.045) + curved softbox key/fill specular lobes (no painted zebra stripes!)
        'float schlick = 0.045 + 0.955 * pow(max(1.0 - vNdv, 1e-4), 3.8);',
        'float isDarkTint = step(0.52, vVisor.y);',
        'vec3 vRefl = reflect(-vDir, normal);',
        'float keyLobe = pow(max(saturate(dot(vRefl, normalize(vec3(-0.55, 0.72, 0.42)))), 1e-4), mix(42.0, 64.0, isDarkTint));',
        'float fillLobe = pow(max(saturate(dot(vRefl, normalize(vec3(0.55, 0.46, -0.68)))), 1e-4), 22.0) * mix(0.45, 0.14, isDarkTint);',
        'float softbox = clamp(keyLobe + fillLobe, 0.0, 1.0);',
        'float rimHi = vVisor.x;',
        'vec3 skyGlint = mix(vec3(0.68, 0.78, 0.90), vec3(0.84, 0.90, 0.96), rimHi);',
        'skyGlint = mix(skyGlint, vec3(0.24, 0.27, 0.30), isDarkTint * 0.72);',
        'float glareAmt = clamp(schlick * mix(0.64, 0.32, isDarkTint) + softbox * mix(0.54, 0.24, isDarkTint) + rimHi * mix(0.16, 0.12, isDarkTint), 0.0, 0.88);',
        'outgoingLight = mix(outgoingLight * mix(1.0, 0.42, isDarkTint), skyGlint, glareAmt);',
        'float outAlpha = clamp(vVisor.y + schlick * mix(0.42, 0.20, isDarkTint) + softbox * mix(0.36, 0.14, isDarkTint) + rimHi * 0.08, 0.08, 0.86);',
        'gl_FragColor = vec4(outgoingLight, outAlpha);',
      ].join('\n'));
  };
  m.customProgramCacheKey = () => 'opsVisorV1';
  return m;
}

export function makePropMaterial(doubleSide = false, pbrTextures = null, sharedDetail = null) {
  const tex = resolvePbrTex(pbrTextures);
  const u = {
    uGlow: { value: HDR.teamGlow },
    uDetail: sharedDetail || { value: 1.0 },
    tRipstop: { value: tex.tRipstop },
    tGear: { value: tex.tGear },
    tHard: { value: tex.tHard },
    tCloth: { value: tex.tCloth },
  };
  const m = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 1.0,
    metalness: 1.0,
    side: doubleSide ? THREE.DoubleSide : THREE.FrontSide,
  });
  m.userData.u = u;
  m.onBeforeCompile = (sh) => {
    centroidColor(sh);
    sh.uniforms.uGlow = u.uGlow;
    sh.uniforms.uDetail = u.uDetail;
    sh.uniforms.tRipstop = u.tRipstop;
    sh.uniforms.tGear = u.tGear;
    sh.uniforms.tHard = u.tHard;
    sh.uniforms.tCloth = u.tCloth;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec3 pbr;\nattribute vec2 aTexUv;\nattribute vec3 aTan;\nattribute float aMatId;\nvarying vec3 vPbr;\nvarying vec2 vTexUv;\nvarying vec3 vViewTan;\nvarying float vMatId;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvPbr = pbr;\nvTexUv = aTexUv;\nvMatId = aMatId;\nvViewTan = normalMatrix * aTan;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uGlow;\nvarying vec3 vPbr;\n' + OPS_DETAIL_DECL_GLSL)
      .replace('#include <color_fragment>', '#include <color_fragment>\n' + OPS_DETAIL_SAMPLE_GLSL)
      .replace('#include <normal_fragment_maps>', OPS_NORM_PERTURB_GLSL)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = clamp(vPbr.y + rBias + (1.0 - uDetail) * nAmp * 0.08, 0.08, 1.0);')
      .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nmetalnessFactor = clamp(vPbr.z, 0.0, 1.0);')
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += diffuseColor.rgb * vPbr.x * uGlow;')
      .replace('#include <lights_physical_fragment>', 'diffuseColor.rgb *= mix(0.84, 1.04, smoothstep(-0.7, 0.65, normal.y));\n#include <lights_physical_fragment>')
      .replace('#include <lights_fragment_maps>', OPS_ENV_FALLBACK_GLSL);
  };
  m.customProgramCacheKey = () => (doubleSide ? 'opsPropDSV3' : 'opsPropV3');
  return m;
}

export const DECAL_VS = `
varying vec2 vQ;
varying vec2 vWorldXZ;
void main() {
  vQ = vec2(position.x, -position.y); // world (dx, dz) offsets
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldXZ = wp.xz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;
export const DECAL_FS = `
uniform vec3 uTeam;
uniform float uDashed;
uniform float uRing;
uniform float uAim;
uniform float uNotch;
uniform vec3 uStatusCol;
uniform float uStatus;
uniform float uReload;
uniform float uSelect;
uniform vec3 uSelectCol;
uniform float uTime;
uniform float uShadowR;
uniform float uShadowA;
uniform float uShadowLen;
uniform float uShadowOff;
uniform float uDropShadow;
varying vec2 vQ;
vec4 over(vec4 acc, vec3 c, float a) {
  return vec4(c * a + acc.rgb * (1.0 - a), a + acc.a * (1.0 - a));
}
float band(float r, float aw, float r0, float r1) {
  return smoothstep(r0 - aw, r0 + aw, r) * (1.0 - smoothstep(r1 - aw, r1 + aw, r));
}
void main() {
  float r = length(vQ);
  float aw = max(fwidth(r), 1e-4) * 0.75;
  float ang = r > 1e-4 ? atan(vQ.y, vQ.x) : 0.0;
  vec4 acc = vec4(0.0);
  // 1. contact shadow blob: round under the feet, stretched back along the body when prone,
  //    plus directional drop shadow along -SUN_DIR on low-tier / SwiftShader (no shadow map)
  vec2 fwd = vec2(cos(uAim), sin(uAim));
  vec2 sq = vec2((dot(vQ, fwd) + uShadowOff) / uShadowLen, dot(vQ, vec2(-fwd.y, fwd.x)));
  float dSh = length(sq);
  float sh = uShadowA * clamp((1.0 - smoothstep(0.05, uShadowR * 0.58, dSh)) * 0.42
                            + (1.0 - smoothstep(0.12, uShadowR * 1.15, dSh)) * 0.58, 0.0, 1.0);
  if (uDropShadow > 0.01) {
    vec2 sDir = vec2(0.8, 0.6);
    float dropLen = mix(0.55, 0.22, clamp((uShadowLen - 1.0) / 0.8, 0.0, 1.0));
    vec2 dp = vec2((dot(vQ, sDir) - dropLen * 0.55) / (dropLen + 0.28), dot(vQ, vec2(-0.6, 0.8)) / 0.42);
    sh = max(sh, (1.0 - smoothstep(0.25, 1.0, length(dp))) * 0.36 * uDropShadow * (uShadowA / 0.72));
  }
  acc = over(acc, vec3(0.0), sh);
  // 2. team ring: solid (Blue) or dashed (Red), facing notch toward aim
  float ring = band(r, aw, 0.56, 0.665);
  float dashF = fract(ang / 6.2831853 * 14.0 + 0.25);
  float dash = smoothstep(0.0, 0.06, dashF) * (1.0 - smoothstep(0.5, 0.56, dashF));
  ring *= mix(1.0, dash, uDashed);
  float da = abs(mod(ang - uAim + 3.14159265, 6.2831853) - 3.14159265);
  float nt = clamp((r - 0.62) / 0.28, 0.0, 1.0);
  float notch = (1.0 - smoothstep(0.30 * (1.0 - nt) - 0.02, 0.30 * (1.0 - nt) + 0.02, da)) * band(r, aw, 0.6, 0.9) * uNotch;
  acc = over(acc, uTeam, clamp(ring * uRing + notch * 0.95, 0.0, 1.0));
  // 3. status ring (blind / suppressed / in cover)
  float st = band(r, aw, 0.95, 1.01) * uStatus;
  acc = over(acc, uStatusCol, st);
  // 4. reload arc: drains clockwise from north
  if (uReload >= 0.0) {
    float t = fract((r > 1e-4 ? atan(vQ.x, -vQ.y) : 0.0) / 6.2831853 + 1.0);
    float rb = band(r, aw, 1.06, 1.13);
    float on = 1.0 - smoothstep(uReload - 0.004, uReload + 0.004, t);
    acc = over(acc, vec3(0.0), rb * 0.55);
    acc = over(acc, vec3(0.92, 0.94, 0.97), rb * on * 0.95);
  }
  // 5. selection / follow reticle: four rotating brackets
  if (uSelect > 0.0) {
    float a2 = ang + uTime * 0.9;
    float seg = abs(fract(a2 / 6.2831853 * 4.0) - 0.5);
    float br = band(r, aw, 1.2, 1.28) * (1.0 - smoothstep(0.17, 0.2, seg));
    acc = over(acc, uSelectCol, br * uSelect);
  }
  gl_FragColor = acc;
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

export const SIL_VS = `
#include <common>
#include <skinning_pars_vertex>
attribute vec4 aJoint;
varying vec3 vN;
void main() {
  vec3 transformed = position;
  ${OPS_SKIN_BASE_GLSL}
  vec3 objectNormal = (opsBone * vec4(normal, 0.0)).xyz;
  ${OPS_SKIN_VERTEX_GLSL}
  vec3 silN = normalMatrix * objectNormal;
  float silLen = length(silN);
  vN = silLen > 1e-4 ? silN / silLen : vec3(0.0, 1.0, 0.0);
  // Silhouettes are drawn before any operator body (see matSil), so only the environment can
  // hide them. The small pull toward the camera keeps a limb that rests on the floor from
  // counting as hidden by it.
  vec4 mv = modelViewMatrix * vec4(transformed, 1.0);
  mv.z += 0.14;
  gl_Position = projectionMatrix * mv;
}`;
export const SIL_FS = `
uniform vec3 uColor;
varying vec3 vN;
void main() {
  float vNLen = length(vN);
  vec3 vNN = vNLen > 1e-4 ? vN / vNLen : vec3(0.0, 0.0, 1.0);
  float rim = 1.0 - abs(vNN.z);
  float a = 0.05 + 0.27 * rim * rim; // limbs overlap and add up
  gl_FragColor = vec4(uColor * a, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

export const HUD_VS = `
uniform vec2 uViewport;
uniform float uDpr;
uniform float uHudScale;
uniform vec2 uSize;
uniform vec2 uOffset;
varying vec2 vPx;
void main() {
  vec4 c = projectionMatrix * modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0);
  vec2 ndc = c.xy / c.w;
  vec2 px = floor((ndc * 0.5 + 0.5) * uViewport + 0.5);
  vec2 local = (position.xy + 0.5) * uSize; // canonical css px, origin bottom-left
  px += (uOffset - uSize * 0.5 + local) * (uDpr * uHudScale);
  vPx = local;
  gl_Position = vec4(px / uViewport * 2.0 - 1.0, 0.0, 1.0);
}`;
export const HUD_FS = `
uniform vec3 uTeam;
uniform float uHp;
uniform float uHpLag;
uniform float uArmor;
uniform float uArmorLag;
uniform float uHasArmor;
uniform float uRole;
uniform float uSmokes;
uniform float uHuman;
uniform float uLow;
varying vec2 vPx;
float box(vec2 p, vec2 a, vec2 b) {
  return step(a.x, p.x) * step(p.x, b.x) * step(a.y, p.y) * step(p.y, b.y);
}
void main() {
  vec2 p = vPx;
  vec4 col = vec4(0.0);
  // backing panel
  float back = box(p, vec2(6.0, 3.0), vec2(31.0, 11.0));
  col = mix(col, vec4(0.006, 0.008, 0.012, 0.86), back);
  // human: gold frame
  float frame = box(p, vec2(5.0, 2.0), vec2(32.0, 12.0)) * (1.0 - back);
  col = mix(col, vec4(0.98, 0.78, 0.05, 1.0), frame * uHuman);
  // HP row (3 px): team fill, white delayed-damage chunk, dark empty
  float bw = 23.0;
  float hpRow = box(p, vec2(7.0, 7.0), vec2(30.0, 10.0));
  float x = (p.x - 7.0) / bw;
  vec3 empty = vec3(0.045, 0.05, 0.06);
  vec3 hpC = x < uHp ? uTeam * (1.0 + 0.6 * uLow) : (x < uHpLag ? vec3(1.0) : empty);
  col = mix(col, vec4(hpC, 1.0), hpRow);
  // Armor row (2 px): steel
  float arRow = box(p, vec2(7.0, 4.0), vec2(30.0, 6.0)) * uHasArmor;
  vec3 arC = x < uArmor ? vec3(0.62, 0.66, 0.72) : (x < uArmorLag ? vec3(1.0) : empty);
  col = mix(col, vec4(arC, 1.0), arRow);
  // role glyph: Breacher square, Smoker circle, Scout diamond
  vec2 q = p - vec2(2.5, 7.0);
  float g;
  if (uRole < 0.5) g = step(max(abs(q.x), abs(q.y)), 2.3);
  else if (uRole < 1.5) g = step(length(q), 2.6);
  else g = step(abs(q.x) + abs(q.y), 3.0);
  float gOut;
  if (uRole < 0.5) gOut = step(max(abs(q.x), abs(q.y)), 3.3);
  else if (uRole < 1.5) gOut = step(length(q), 3.6);
  else gOut = step(abs(q.x) + abs(q.y), 4.2);
  col = mix(col, vec4(0.006, 0.008, 0.012, 0.9), gOut * (1.0 - g) * (1.0 - back));
  col = mix(col, vec4(uTeam, 1.0), g);
  // smoke pips under the bars
  for (int k = 0; k < 3; k++) {
    float on = step(float(k) + 0.5, uSmokes);
    float pip = box(p, vec2(7.0 + float(k) * 4.0, 0.0), vec2(9.0 + float(k) * 4.0, 2.0));
    col = mix(col, vec4(0.8, 0.83, 0.87, 1.0), pip * on);
  }
  if (col.a < 0.01) discard;
  gl_FragColor = vec4(col.rgb * col.a, col.a);
  #include <colorspace_fragment>
}`;

export const CONE_VS = `
attribute vec2 aT;
varying float vT;
varying float vAng;
varying vec2 vXZ;
void main() {
  vT = aT.x;
  vAng = aT.y;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vXZ = wp.xz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;
export const CONE_FS = `
uniform vec3 uColor;
uniform vec2 uOrigin;
uniform float uRange;
uniform float uStrength;
varying float vT;
varying float vAng;
varying vec2 vXZ;
void main() {
  float d = length(vXZ - uOrigin);
  float t = max(vT, 1e-3);
  float edgeDist = d * (1.0 / t - 1.0);
  float nearF = smoothstep(0.5, 2.2, d);
  float farF = 1.0 - smoothstep(uRange * 0.12, uRange * 1.0, d);
  float body = nearF * mix(0.18, 1.0, farF * farF);
  float aw = max(fwidth(edgeDist), 1e-4);
  float lat = abs(vAng / t);
  float sideFeather = 1.0 - smoothstep(0.74, 1.0, lat);
  float sideRim = smoothstep(0.84, 0.93, lat) * (1.0 - smoothstep(0.95, 1.0, lat)) * nearF * mix(0.22, 0.65, farF);
  float arcD = abs(fract(d / 6.0 + 0.5) - 0.5) * 6.0;
  float arc = (1.0 - smoothstep(0.0, 0.09 + max(fwidth(d), 1e-4) * 1.2, arcD)) * nearF * farF * 0.14;
  float scan = 0.94 + 0.06 * sin(d * 5.2);
  float edge = (1.0 - smoothstep(0.0, 0.14 + aw * 1.25, edgeDist)) * nearF * mix(0.38, 1.0, farF);
  float a = uStrength * max(max(body * 0.52 * scan + arc, edge * 0.68) * sideFeather, sideRim * 0.42);
  vec3 col = mix(uColor, vec3(0.88, 0.95, 1.0), edge * 0.28);
  // Max blending (see material): overlapping teammates never add up, the floor shows through
  gl_FragColor = vec4(col * a, 0.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const POOL_SHAPE_GLSL = `
float sHash(vec2 p) {
  p = fract(p * vec2(127.1, 311.7));
  p += dot(p, p + 43.17);
  return fract(p.x * p.y);
}
float sNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(sHash(i), sHash(i + vec2(1.0, 0.0)), u.x),
             mix(sHash(i + vec2(0.0, 1.0)), sHash(i + vec2(1.0, 1.0)), u.x), u.y);
}
float sminPool(float a, float b, float k) {
  float kk = max(k, 1e-4);
  float h = max(kk - abs(a - b), 0.0) / kk;
  return min(a, b) - h * h * kk * 0.25;
}
float sdTaperCap(vec2 p, vec2 a, vec2 b, float ra, float rb) {
  vec2 pa = p - a;
  vec2 ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0);
  return length(pa - ba * h) - mix(ra, rb, h);
}
// Flat lobed liquid spill SDF with 1-2 short smooth-tipped fingers and 5-15 cm contour irregularity.
// Returns vec4(signedDist, poolBaseR, isLow, isDrop) and writes flow direction into nXZ.
vec4 evalBloodPool(vec2 vQ, vec2 uPoolOff, vec2 uFlowDir, float uSeed, float uStyle, float uA, float uTrail, out vec2 nXZ) {
  float fLen = length(uFlowDir);
  vec2 flow = fLen > 1e-4 ? uFlowDir / fLen : vec2(1.0, 0.0);
  vec2 side = vec2(-flow.y, flow.x);
  float styleHead = step(0.5, uStyle) * (1.0 - step(1.5, uStyle));
  float styleFlank = step(1.5, uStyle) * (1.0 - step(2.5, uStyle));
  float styleBlast = step(2.5, uStyle) * (1.0 - step(3.5, uStyle));
  float stylePistol = step(3.5, uStyle) * (1.0 - step(4.5, uStyle));
  float styleSg = step(4.5, uStyle);
  float hVar = fract(uSeed * 13.37);
  // Roughly 1 in 5 corpses bleeds very little (plate/cloth soak); the rest span realistic variation.
  float dryThresh = mix(0.20, 0.28, stylePistol);
  float isLow = 1.0 - smoothstep(dryThresh - 0.04, dryThresh + 0.05, hVar);
  float bleederR = mix(0.76, 1.04, clamp((hVar - dryThresh) / max(1.0 - dryThresh, 0.1), 0.0, 1.0));
  float rVar = mix(bleederR, mix(0.28, 0.42, clamp(hVar / max(dryThresh, 0.05), 0.0, 1.0)), isLow);
  rVar = mix(rVar, mix(0.72, 1.04, hVar), styleBlast);
  float spread = pow(max(clamp(uA, 0.0, 1.0), 1e-4), 0.50);
  float baseR = 0.350 + 0.028 * styleHead + 0.015 * styleFlank + 0.042 * styleSg - 0.085 * stylePistol + 0.175 * styleBlast;
  float poolBaseR = baseR * rVar * spread;
  // uPoolOff is locked on the floor in world-relative offset; no time-varying slide as the pool grows.
  vec2 dVec = vQ - uPoolOff;
  vec2 poolP = vec2(dot(dVec, flow), dot(dVec, side));
  float sR = poolBaseR * 1.13;
  // Smooth 5-15 cm scale domain warp (4.2 and 8.4 cyc/m), gentle on tiny/dry pools so shapes stay connected.
  float wScale = clamp(sR / 0.24, 0.32, 1.0);
  vec2 pW1 = poolP * 4.2 + vec2(uSeed * 19.3, uSeed * 37.7);
  vec2 pW2 = poolP * 8.4 + vec2(uSeed * 27.1 + 9.4, uSeed * 41.3 + 3.1);
  vec2 warp = (vec2(
    0.64 * (sNoise(pW1) - 0.5) + 0.36 * (sNoise(pW2) - 0.5),
    0.64 * (sNoise(pW1 + vec2(5.2, 1.3)) - 0.5) + 0.36 * (sNoise(pW2 + vec2(7.1, 2.9)) - 0.5)
  )) * 0.145 * wScale;
  vec2 q = poolP + warp;
  // Three-lobe irregular flat spill with tighter smooth-union so bays between lobes stay legible.
  float ellY = mix(1.12, 0.96, styleBlast);
  float d0 = length(vec2(q.x * 0.92, q.y * ellY)) - sR * 0.72;
  float a1 = (fract(uSeed * 17.3) - 0.5) * 1.35;
  float dist1 = sR * (0.66 + 0.22 * fract(uSeed * 23.1));
  float l1R = sR * (0.39 + 0.13 * fract(uSeed * 29.3)) * (1.0 + 0.14 * (styleSg + styleBlast * 0.5));
  float d1 = length(q - vec2(cos(a1), sin(a1)) * dist1) - l1R;
  float sideSgn = fract(uSeed * 7.1) >= 0.5 ? 1.0 : -1.0;
  float a2 = a1 + sideSgn * (1.65 + 0.72 * fract(uSeed * 11.7));
  float dist2 = sR * (0.56 + 0.20 * fract(uSeed * 13.9));
  float l2R = sR * (0.31 + 0.13 * fract(uSeed * 31.7));
  float d2 = length(q - vec2(cos(a2), sin(a2)) * dist2) - l2R;
  float kLobe = max(0.032, sR * 0.28);
  float d = sminPool(sminPool(d0, d1, kLobe), d2, kLobe);
  // 1 or 2 short liquid fingers with softly necked bases and surface-tension rounded tips.
  float fShow = smoothstep(0.06, 0.14, poolBaseR);
  if (fShow > 0.001) {
    float kFin = max(0.030, sR * 0.22);
    float fa1 = a1 - sideSgn * (0.55 + 0.65 * fract(uSeed * 37.3));
    vec2 fd1 = vec2(cos(fa1), sin(fa1));
    vec2 f1a = fd1 * sR * 0.28;
    vec2 f1b = fd1 * sR * (0.82 + 0.34 * fract(uSeed * 41.9));
    float fw1 = sR * (0.15 + 0.05 * fract(uSeed * 47.1)) * fShow;
    float df1 = sdTaperCap(q, f1a, f1b, fw1 * 1.22, fw1 * 0.88);
    float db1 = length(q - f1b) - fw1 * 1.04;
    d = sminPool(d, sminPool(df1, db1, max(0.015, fw1 * 0.65)), kFin);
    if (fract(uSeed * 59.3) >= 0.32) {
      float fa2 = fa1 + sideSgn * (1.20 + 0.85 * fract(uSeed * 61.7));
      vec2 fd2 = vec2(cos(fa2), sin(fa2));
      vec2 f2a = fd2 * sR * 0.26;
      vec2 f2b = fd2 * sR * (0.68 + 0.32 * fract(uSeed * 67.3));
      float fw2 = sR * (0.13 + 0.045 * fract(uSeed * 71.9)) * fShow;
      float df2 = sdTaperCap(q, f2a, f2b, fw2 * 1.22, fw2 * 0.85);
      float db2 = length(q - f2b) - fw2 * 1.00;
      d = sminPool(d, sminPool(df2, db2, max(0.015, fw2 * 0.65)), kFin);
    }
  }
  // 4 separate drops (2.4-4.0 px at 59 px/m) in separated angular slots outside dMain > 0.045.
  float dMain = d;
  float isDrop = 0.0;
  float dropShow = smoothstep(0.09, 0.18, poolBaseR);
  if (dropShow > 0.001) {
    for (int i = 0; i < 4; i++) {
      float fi = float(i);
      float ang = (fi - 1.5) * 0.62 + (fract(uSeed * (31.3 + fi * 17.7)) - 0.5) * 0.38;
      float dist = sR * (1.10 + 0.42 * fract(uSeed * (43.1 + fi * 11.9))) + 0.055;
      vec2 dc = vec2(cos(ang), sin(ang)) * dist + vec2(sR * 0.18, 0.0);
      float dr = mix(0.021, 0.034, fract(uSeed * (53.7 + fi * 7.3))) * mix(0.70, 1.0, spread) * dropShow;
      float dd = length(poolP - dc) - dr;
      if (dMain > 0.045 && dd < d) {
        d = dd;
        isDrop = 1.0;
      }
    }
  }
  nXZ = flow;
  return vec4(d, poolBaseR, isLow, isDrop);
}
// Clip against exact 4x4 solid-tile SDF boxes (covering >= 1.5 m around the pool in every cardinal
// direction) and fall back to pool-centred cardinal rays only for non-tile or distant solids.
float evalWallClip(vec2 vQ, vec2 uPoolOff, vec2 vWorldXZ, vec4 uWallClip, vec2 uTileBase, vec4 uSolidR0, vec4 uSolidR1, vec4 uSolidR2, vec4 uSolidR3) {
  vec2 pq = vQ - uPoolOff;
  float dWall = min(min(uWallClip.x - pq.x, uWallClip.y + pq.x), min(uWallClip.z - pq.y, uWallClip.w + pq.y));
  vec2 b;
  if (uSolidR0.x > 0.5) { b = abs(vWorldXZ - (uTileBase + vec2(0.5, 0.5))) - 0.5; dWall = min(dWall, length(max(b, 0.0)) + min(max(b.x, b.y), 0.0)); }
  if (uSolidR0.y > 0.5) { b = abs(vWorldXZ - (uTileBase + vec2(1.5, 0.5))) - 0.5; dWall = min(dWall, length(max(b, 0.0)) + min(max(b.x, b.y), 0.0)); }
  if (uSolidR0.z > 0.5) { b = abs(vWorldXZ - (uTileBase + vec2(2.5, 0.5))) - 0.5; dWall = min(dWall, length(max(b, 0.0)) + min(max(b.x, b.y), 0.0)); }
  if (uSolidR0.w > 0.5) { b = abs(vWorldXZ - (uTileBase + vec2(3.5, 0.5))) - 0.5; dWall = min(dWall, length(max(b, 0.0)) + min(max(b.x, b.y), 0.0)); }
  if (uSolidR1.x > 0.5) { b = abs(vWorldXZ - (uTileBase + vec2(0.5, 1.5))) - 0.5; dWall = min(dWall, length(max(b, 0.0)) + min(max(b.x, b.y), 0.0)); }
  if (uSolidR1.y > 0.5) { b = abs(vWorldXZ - (uTileBase + vec2(1.5, 1.5))) - 0.5; dWall = min(dWall, length(max(b, 0.0)) + min(max(b.x, b.y), 0.0)); }
  if (uSolidR1.z > 0.5) { b = abs(vWorldXZ - (uTileBase + vec2(2.5, 1.5))) - 0.5; dWall = min(dWall, length(max(b, 0.0)) + min(max(b.x, b.y), 0.0)); }
  if (uSolidR1.w > 0.5) { b = abs(vWorldXZ - (uTileBase + vec2(3.5, 1.5))) - 0.5; dWall = min(dWall, length(max(b, 0.0)) + min(max(b.x, b.y), 0.0)); }
  if (uSolidR2.x > 0.5) { b = abs(vWorldXZ - (uTileBase + vec2(0.5, 2.5))) - 0.5; dWall = min(dWall, length(max(b, 0.0)) + min(max(b.x, b.y), 0.0)); }
  if (uSolidR2.y > 0.5) { b = abs(vWorldXZ - (uTileBase + vec2(1.5, 2.5))) - 0.5; dWall = min(dWall, length(max(b, 0.0)) + min(max(b.x, b.y), 0.0)); }
  if (uSolidR2.z > 0.5) { b = abs(vWorldXZ - (uTileBase + vec2(2.5, 2.5))) - 0.5; dWall = min(dWall, length(max(b, 0.0)) + min(max(b.x, b.y), 0.0)); }
  if (uSolidR2.w > 0.5) { b = abs(vWorldXZ - (uTileBase + vec2(3.5, 2.5))) - 0.5; dWall = min(dWall, length(max(b, 0.0)) + min(max(b.x, b.y), 0.0)); }
  if (uSolidR3.x > 0.5) { b = abs(vWorldXZ - (uTileBase + vec2(0.5, 3.5))) - 0.5; dWall = min(dWall, length(max(b, 0.0)) + min(max(b.x, b.y), 0.0)); }
  if (uSolidR3.y > 0.5) { b = abs(vWorldXZ - (uTileBase + vec2(1.5, 3.5))) - 0.5; dWall = min(dWall, length(max(b, 0.0)) + min(max(b.x, b.y), 0.0)); }
  if (uSolidR3.z > 0.5) { b = abs(vWorldXZ - (uTileBase + vec2(2.5, 3.5))) - 0.5; dWall = min(dWall, length(max(b, 0.0)) + min(max(b.x, b.y), 0.0)); }
  if (uSolidR3.w > 0.5) { b = abs(vWorldXZ - (uTileBase + vec2(3.5, 3.5))) - 0.5; dWall = min(dWall, length(max(b, 0.0)) + min(max(b.x, b.y), 0.0)); }
  float wallAw = max(fwidth(dWall), 0.008);
  return smoothstep(-wallAw, wallAw, dWall);
}
`;

// Pass 1: Beer-Lambert transmittance multiply over the already-lit sRGB-encoded framebuffer.
// No tonemapping or colorspace includes: bloodEnc(T) matches the framebuffer encoding directly.
export const STAIN_MUL_FS = `
uniform float uA;
uniform float uDry;
uniform vec2 uDir;
uniform vec2 uPoolOff;
uniform vec2 uFlowDir;
uniform float uSunLit;
uniform float uSeed;
uniform float uStyle;
uniform float uTrail;
uniform vec2 uArena;
uniform vec4 uWallClip;
uniform vec2 uTileBase;
uniform vec4 uSolidR0;
uniform vec4 uSolidR1;
uniform vec4 uSolidR2;
uniform vec4 uSolidR3;
varying vec2 vQ;
varying vec2 vWorldXZ;
${BLOOD_GLSL}
${POOL_SHAPE_GLSL}
void main() {
  if (vWorldXZ.x < 0.0 || vWorldXZ.y < 0.0 || vWorldXZ.x > uArena.x || vWorldXZ.y > uArena.y) discard;
  float wallClip = evalWallClip(vQ, uPoolOff, vWorldXZ, uWallClip, uTileBase, uSolidR0, uSolidR1, uSolidR2, uSolidR3);
  vec2 nXZ;
  vec4 pInfo = evalBloodPool(vQ, uPoolOff, uFlowDir, uSeed, uStyle, uA, uTrail, nXZ);
  float aw = max(fwidth(pInfo.x) * 1.15, 0.010);
  float poolShow = smoothstep(0.002, 0.015, pInfo.y);
  float cov = smoothstep(aw, -aw, pInfo.x) * wallClip * poolShow;
  if (cov < 0.002) discard;
  // Flat 1.8 mm sheet with a narrow 2.8-5.8 cm translucent seepage rim (no radial dome profile).
  float hMax = mix(0.65, 1.80, pow(max(clamp(uA, 0.0, 1.0), 1e-4), 0.45)) * mix(1.0, 0.55, pInfo.z);
  float rimW = mix(0.032, 0.068, sNoise(vQ * 6.0 + vec2(uSeed * 13.1, uSeed * 27.7)));
  float edgeT = clamp(-pInfo.x / rimW, 0.0, 1.0);
  float hVarM = 0.78 + 0.34 * sNoise(vQ * 5.8 + vec2(uSeed * 19.3, uSeed * 37.7));
  float hPool = hMax * hVarM * (0.16 + 0.84 * pow(max(edgeT, 1e-4), 0.60));
  float hDrop = hMax * 0.72 * smoothstep(0.0, 0.016, -pInfo.x);
  float hMm = mix(hPool, hDrop, pInfo.w) * cov;
  float dryEdge = smoothstep(0.06, 0.006, -pInfo.x) * uDry;
  float dryAmt = clamp(dryEdge + uDry * 0.45, 0.0, 1.0);
  vec3 T = bloodT(hMm, dryAmt);
  gl_FragColor = vec4(mix(vec3(1.0), bloodEnc(T), cov), 1.0);
}`;

// Pass 2: grounding shadow, faint oxblood backscatter, thin broken wet streak, and team ring.
// Premultiplied after colorspace_fragment so dark values match decal lighting without lifting.
export const STAIN_FS = `
uniform float uA;
uniform float uDry;
uniform vec3 uTeam;
uniform float uDashed;
uniform vec2 uDir;
uniform vec2 uPoolOff;
uniform vec2 uFlowDir;
uniform float uSunLit;
uniform vec4 uSunGrid;
uniform float uSeed;
uniform float uStyle;
uniform float uTrail;
uniform vec2 uArena;
uniform vec4 uWallClip;
uniform vec2 uTileBase;
uniform vec4 uSolidR0;
uniform vec4 uSolidR1;
uniform vec4 uSolidR2;
uniform vec4 uSolidR3;
varying vec2 vQ;
varying vec2 vWorldXZ;
${BLOOD_GLSL}
${POOL_SHAPE_GLSL}
float sunBit(float mask, float col) {
  float p2 = col < 0.5 ? 1.0 : (col < 1.5 ? 2.0 : (col < 2.5 ? 4.0 : 8.0));
  return mod(floor(mask / p2 + 0.001), 2.0);
}
float sunRow(float rMask, float fx, float x0, float x1) {
  return mix(sunBit(rMask, x0), sunBit(rMask, x1), fx);
}
float evalSunLit(vec2 p, vec4 g) {
  vec2 u = clamp((p + 0.6) / 0.4, 0.0, 3.0);
  float x0 = floor(u.x);
  float z0 = floor(u.y);
  float x1 = min(x0 + 1.0, 3.0);
  float z1 = min(z0 + 1.0, 3.0);
  float fx = u.x - x0;
  float fz = u.y - z0;
  float rA = z0 < 0.5 ? g.x : (z0 < 1.5 ? g.y : (z0 < 2.5 ? g.z : g.w));
  float rB = z1 < 0.5 ? g.x : (z1 < 1.5 ? g.y : (z1 < 2.5 ? g.z : g.w));
  return mix(sunRow(rA, fx, x0, x1), sunRow(rB, fx, x0, x1), fz);
}
void main() {
  if (vWorldXZ.x < 0.0 || vWorldXZ.y < 0.0 || vWorldXZ.x > uArena.x || vWorldXZ.y > uArena.y) discard;
  float r = length(vQ);
  float awR = max(fwidth(r), 1e-4);
  float wallClip = evalWallClip(vQ, uPoolOff, vWorldXZ, uWallClip, uTileBase, uSolidR0, uSolidR1, uSolidR2, uSolidR3);

  // 1. Subtle grounding shadow under the resting body (masked off the pool so it never crushes blood black)
  float shadowA = clamp(uA * 2.2, 0.0, 1.0) * (1.0 - smoothstep(0.18, 0.88, r)) * 0.30 * wallClip;

  // 2. Pool transmittance matching Pass 1 (flat sheet + narrow translucent rim)
  vec2 nXZ;
  vec4 pInfo = evalBloodPool(vQ, uPoolOff, uFlowDir, uSeed, uStyle, uA, uTrail, nXZ);
  float aw = max(fwidth(pInfo.x) * 1.15, 0.010);
  float poolShow = smoothstep(0.002, 0.015, pInfo.y);
  float cov = smoothstep(aw, -aw, pInfo.x) * wallClip * poolShow;
  shadowA *= (1.0 - cov);
  float hMax = mix(0.65, 1.80, pow(max(clamp(uA, 0.0, 1.0), 1e-4), 0.45)) * mix(1.0, 0.55, pInfo.z);
  float rimW = mix(0.032, 0.068, sNoise(vQ * 6.0 + vec2(uSeed * 13.1, uSeed * 27.7)));
  float edgeT = clamp(-pInfo.x / rimW, 0.0, 1.0);
  float hVarM = 0.78 + 0.34 * sNoise(vQ * 5.8 + vec2(uSeed * 19.3, uSeed * 37.7));
  float hPool = hMax * hVarM * (0.16 + 0.84 * pow(max(edgeT, 1e-4), 0.60));
  float hDrop = hMax * 0.72 * smoothstep(0.0, 0.016, -pInfo.x);
  float hMm = mix(hPool, hDrop, pInfo.w) * cov;
  float dryEdge = smoothstep(0.06, 0.006, -pInfo.x) * uDry;
  float dryAmt = clamp(dryEdge + uDry * 0.45, 0.0, 1.0);
  vec3 T = bloodT(hMm, dryAmt);

  // Dark oxblood backscatter ramps up through the interior so thin rims stay translucent while
  // deep shadow pools (where Pass 1 ground light approaches zero) still read clearly dark red
  // under AgX (power 1.35) without brightening sunlit tile pools or creating a cherry glow.
  float bodyWeight = smoothstep(0.20, 0.56, 1.0 - T.r);
  float backA = cov * bodyWeight * (1.0 - 0.30 * uDry) * 0.35;
  float litF = clamp(evalSunLit(vQ - uPoolOff, uSunGrid), 0.0, 1.0);
  // AgX needs non-zero G/B so dark red does not crush to black/laser-red; shade compensates for zero ground light.
  vec3 colBack = mix(vec3(0.35, 0.092, 0.104), vec3(0.16, 0.074, 0.088), litF) * mix(1.0, 0.55, dryAmt);
  #if defined( TONE_MAPPING )
  // Low-tier ACES does not crush dark red G/B like AgX; keep both tiers matched.
  colBack = mix(vec3(0.115, 0.025, 0.029), vec3(0.048, 0.015, 0.018), litF) * mix(1.0, 0.55, dryAmt);
  #endif

  // Thin broken low-contrast cool sky reflection streak across the flat interior (no dome crescent).
  float flLen = length(uFlowDir);
  vec2 flowN = flLen > 1e-4 ? uFlowDir / flLen : vec2(1.0, 0.0);
  float sAng = 0.42 + (fract(uSeed * 19.7) - 0.5) * 0.55;
  vec2 sDir = vec2(cos(sAng), sin(sAng));
  vec2 sNrm = vec2(-sDir.y, sDir.x);
  vec2 sP = vQ - uPoolOff - flowN * 0.05;
  float sAlong = dot(sP, sDir);
  float sOff = (fract(uSeed * 31.1) - 0.5) * 0.08;
  float sBend = (sNoise(sP * 4.5 + vec2(uSeed * 7.3, uSeed * 23.9)) - 0.5) * 0.05;
  float sDist = abs(dot(sP, sNrm) - sOff - sBend);
  float sBand = 1.0 - smoothstep(0.008, 0.022, sDist);
  float sSpan = 1.0 - smoothstep(0.18, 0.34, abs(sAlong));
  float sBreak = smoothstep(0.36, 0.62, sNoise(sP * 8.5 + vec2(uSeed * 11.7, uSeed * 29.3)));
  float sInside = smoothstep(0.015, 0.050, -pInfo.x) * cov * (1.0 - pInfo.w);
  float skyA = sInside * sBand * sSpan * sBreak * (1.0 - 0.85 * uDry) * (1.0 - pInfo.z * 0.45) * 0.18;
  vec3 colSky = vec3(0.24, 0.36, 0.52) * mix(0.76, 1.0, litF);

  // 3. Muted tactical team perimeter ring for downed-IFF read (matches pre-refactor sRGB lift)
  float ring = smoothstep(0.92 - awR, 0.92 + awR, r) * (1.0 - smoothstep(0.99 - awR, 0.99 + awR, r));
  float ang = r > 1e-4 ? atan(vQ.y, vQ.x) : 0.0;
  float dashF = fract(ang / 6.2831853 * 16.0);
  ring *= mix(1.0, step(dashF, 0.5), uDashed);
  vec3 ringC = mix(uTeam, vec3(dot(uTeam, vec3(0.299, 0.587, 0.114))), 0.35) * 0.92;
  float ra = ring * 0.20 * clamp(uA * 2.0, 0.0, 1.0);

  // Composite: shadow -> red backscatter -> wet sky streak -> team ring
  vec4 acc = vec4(0.0, 0.0, 0.0, shadowA);
  acc = vec4(colBack * backA + acc.rgb * (1.0 - backA), backA + acc.a * (1.0 - backA));
  acc = vec4(colSky * skyA + acc.rgb * (1.0 - skyA), skyA + acc.a * (1.0 - skyA));
  acc = vec4(ringC * ra + acc.rgb * (1.0 - ra), ra + acc.a * (1.0 - ra));
  if (acc.a < 0.004) discard;
  gl_FragColor = vec4(acc.rgb / acc.a, acc.a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.rgb *= gl_FragColor.a;
}`;

/**
 * @param {object} o
 * @param {THREE.Scene} o.scene
 * @param {THREE.WebGLRenderer} o.renderer
 * @param {Function} o.trackGeom
 * @param {Function} o.trackMat
 * @param {number} o.maxOperators
 * @param {number} o.maxDowned
 * @param {number} o.maxCones
 * @param {number} o.maxRays
 */
