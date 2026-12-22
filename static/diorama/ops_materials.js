/**
 * Procedural GLSL shaders, micro-detail PBR material builders and shared fallback
 * texture for operator rigs, visors, dropped props, silhouettes, HUD bars, vision
 * cones and ground blood stains (DOM-free).
 */
import * as THREE from '../vendor/three.module.min.js';
import {
  RIM_GAIN, CONE_Y, HDR,
} from './ops_constants.js?v=1';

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
  '  dSmp = sHard; nAmp = 0.24; albAmp = 0.14; rBias = (sHard.a - 0.5) * 0.26; opsMod = 1.0 + (sHard.a - 0.5) * albAmp;',
  '} else if (opsMid < 10.5) {',
  '  dSmp = sHard; nAmp = 0.22; albAmp = 0.12; rBias = (sHard.a - 0.5) * 0.24; opsMod = 1.0 + (sHard.a - 0.5) * albAmp;',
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

export function makeRigMaterial(rimHex, rimGain, dead, pbrTextures, sharedDetail) {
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
    uDetail: sharedDetail || { value: 1.0 },
    tRipstop: { value: tex.tRipstop },
    tGear: { value: tex.tGear },
    tHard: { value: tex.tHard },
    tCloth: { value: tex.tCloth },
  };
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1.0, metalness: 1.0 });
  m.userData.u = u;
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uRim = u.uRim;
    sh.uniforms.uFlash = u.uFlash;
    sh.uniforms.uFlashCol = u.uFlashCol;
    sh.uniforms.uWound = u.uWound;
    sh.uniforms.uBlind = u.uBlind;
    sh.uniforms.uTime = u.uTime;
    sh.uniforms.uDead = u.uDead;
    sh.uniforms.uGlow = u.uGlow;
    sh.uniforms.uDetail = u.uDetail;
    sh.uniforms.tRipstop = u.tRipstop;
    sh.uniforms.tGear = u.tGear;
    sh.uniforms.tHard = u.tHard;
    sh.uniforms.tCloth = u.tCloth;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec3 pbr;\nattribute vec2 aTexUv;\nattribute vec3 aTan;\nattribute float aMatId;\nvarying vec3 vPbr;\nvarying vec3 vBodyPos;\nvarying float vIsHead;\nvarying vec2 vTexUv;\nvarying vec3 vViewTan;\nvarying float vMatId;')
      .replace('#include <begin_vertex>', [
        '#include <begin_vertex>',
        'vPbr = pbr;',
        'vBodyPos = position;',
        'vTexUv = aTexUv;',
        'vMatId = aMatId;',
        '#ifdef USE_SKINNING',
        'vIsHead = step(1.5, skinIndex.x) * step(skinIndex.x, 2.5);',
        '#else',
        'vIsHead = 0.0;',
        '#endif',
      ].join('\n'))
      // Every vertex follows exactly one bone (see bake): one bone-matrix fetch instead of
      // the stock four-influence blend. Transform normal AND tangent by opsBone -> normalMatrix!
      .replace('#include <skinbase_vertex>', '#ifdef USE_SKINNING\nmat4 opsBone = bindMatrixInverse * getBoneMatrix(skinIndex.x) * bindMatrix;\n#endif')
      .replace('#include <skinnormal_vertex>', [
        '#ifdef USE_SKINNING',
        'objectNormal = (opsBone * vec4(objectNormal, 0.0)).xyz;',
        'vec3 opsObjTan = (opsBone * vec4(aTan, 0.0)).xyz;',
        '#else',
        'vec3 opsObjTan = aTan;',
        '#endif',
        'vViewTan = normalMatrix * opsObjTan;',
      ].join('\n'))
      .replace('#include <skinning_vertex>', '#ifdef USE_SKINNING\ntransformed = (opsBone * vec4(transformed, 1.0)).xyz;\n#endif');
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
        'varying vec3 vPbr;',
        'varying vec3 vBodyPos;',
        'varying float vIsHead;',
        OPS_DETAIL_DECL_GLSL,
      ].join('\n'))
      .replace('#include <color_fragment>', [
        '#include <color_fragment>',
        OPS_DETAIL_SAMPLE_GLSL,
        // Stain only porous fabric/gear/leather/skin (excludes helmets 2/3, rubber 8, metal 9/10, wood 11, polymer 12, optic 13).
        'float opsStainable = clamp(step(opsMid, 1.5) + step(3.5, opsMid) * step(opsMid, 7.5) + step(13.5, opsMid), 0.0, 1.0);',
        'float opsWoundWeight = opsStainable * mix(1.0, 0.35, vIsHead * step(3.5, opsMid) * step(opsMid, 4.5));',
        'float opsLum = dot(diffuseColor.rgb, vec3(0.2126, 0.7152, 0.0722));',
        'float deadGrime = 0.0;',
        'if (uDead > 0.01) {',
        '  vec3 deadBase = mix(diffuseColor.rgb, vec3(opsLum), 0.58);',
        '  deadBase *= mix(0.56, 0.42, smoothstep(0.06, 0.35, opsLum)) * vec3(1.04, 0.94, 0.86);',
        '  vec3 dgP = vBodyPos + 0.045 * sin(vBodyPos.yzx * 13.7 + vec3(1.7, 2.9, 0.6));',
        '  float dgA = 0.5 + 0.5 * sin(dgP.x * 10.3 + dgP.y * 7.9 + 1.1) * cos(dgP.z * 11.4 - dgP.y * 8.6);',
        '  float dgB = 0.5 + 0.5 * sin(dgP.x * 21.7 - dgP.z * 17.3 + 2.3) * cos(dgP.y * 19.1 + dgP.x * 12.9);',
        '  float dgNoise = dgA * 0.60 + dgB * 0.40;',
        '  deadGrime = smoothstep(0.56, 0.84, dgNoise) * opsWoundWeight * (1.0 - step(0.5, vPbr.x));',
        '  deadBase = mix(deadBase, vec3(0.042, 0.004, 0.004), deadGrime * 0.78);',
        '  diffuseColor.rgb = mix(diffuseColor.rgb, deadBase, uDead);',
        '}',
        'float woundMask = 0.0;',
        'if (uWound > 0.001 && uDead < 0.5 && opsWoundWeight > 0.01 && vPbr.x < 0.5) {',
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
        'float flCoreAmt = uFlash * mix(0.12, 0.20, clamp(flIsFlesh + flIsDink * 0.5, 0.0, 1.0)) * mix(1.0, 0.40 + 0.60 * vIsHead, flIsDink);',
        'diffuseColor.rgb = mix(diffuseColor.rgb, flCoreTint, clamp(flCoreAmt, 0.0, 0.20));',
      ].join('\n'))
      .replace('#include <normal_fragment_maps>', OPS_NORM_PERTURB_GLSL)
      .replace('#include <roughnessmap_fragment>', [
        '#include <roughnessmap_fragment>',
        'float toksvigLift = (1.0 - uDetail) * nAmp * 0.12;',
        'roughnessFactor = clamp(mix(vPbr.y + rBias + toksvigLift, 0.88, uDead * 0.75), 0.08, 1.0);',
        'roughnessFactor = mix(roughnessFactor, 0.38, deadGrime * uDead * 0.82);',
        'roughnessFactor = mix(roughnessFactor, 0.26, woundMask * 0.68);',
      ].join('\n'))
      .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nmetalnessFactor = clamp(vPbr.z, 0.0, 1.0);')
      .replace('#include <emissivemap_fragment>', [
        '#include <emissivemap_fragment>',
        'totalEmissiveRadiance += opsBase * vPbr.x * uGlow * (1.0 - uDead * 0.9);',
        'float bStrobe = 0.68 + 0.32 * sin(uTime * 14.0);',
        'float bHead = uBlind * (1.0 - uDead) * vIsHead;',
        'float bGlow = bHead * bStrobe;',
        'if (bHead > 0.01) {',
        '  float frontGoggles = smoothstep(0.05, 0.16, vBodyPos.x);',
        '  float upperHelmet = smoothstep(0.10, 0.26, vBodyPos.y);',
        '  totalEmissiveRadiance += vec3(2.8, 2.7, 2.4) * (vPbr.x * 1.9 * bGlow);',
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
        '  float flHeadMask = mix(1.0, 0.18 + 0.82 * vIsHead, flIsDink);',
        '  totalEmissiveRadiance += flRimTint * (uFlash * flHeadMask * (flFres * 0.58 + flFresSharp * 0.95 + flKeyAlign * 0.24));',
        '}',
        // Warm subtle subsurface wrap on human skin + wool/shemagh grazing fuzz + Kevlar dome rim
        'totalEmissiveRadiance += diffuseColor.rgb * vec3(0.32, 0.085, 0.045) * opsIsSkin * (1.0 - uDead) * (0.28 + 0.42 * smoothstep(-0.2, 0.6, -normal.y));',
        'totalEmissiveRadiance += diffuseColor.rgb * (0.22 * opsIsKnit * (1.0 - uDead) * pow(max(1.0 - opsNdv, 1e-4), 3.0));',
        'totalEmissiveRadiance += vec3(0.05, 0.06, 0.075) * opsIsHelmet * (1.0 - uDead) * pow(max(1.0 - opsNdv, 1e-4), 3.2);',
        'if (bHead > 0.01) {',
        '  float topRim = smoothstep(0.14, 0.28, vBodyPos.y);',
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
void main() {
  vQ = vec2(position.x, -position.y); // world (dx, dz) offsets
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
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
varying vec3 vN;
void main() {
  // one bone per vertex (see bake)
  mat4 opsBone = bindMatrixInverse * getBoneMatrix(skinIndex.x) * bindMatrix;
  vec3 objectNormal = (opsBone * vec4(normal, 0.0)).xyz;
  vec3 transformed = (opsBone * vec4(position, 1.0)).xyz;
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

export const STAIN_FS = `
uniform float uA;
uniform vec3 uTeam;
uniform float uDashed;
uniform vec2 uDir;
uniform float uSeed;
uniform float uStyle;
uniform float uTrail;
varying vec2 vQ;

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
float sFbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 3; i++) {
    v += a * sNoise(p);
    p = p * 2.07 + vec2(13.7, 7.9);
    a *= 0.5;
  }
  return v;
}

void main() {
  // Corpse-local coordinates (world metres): +fx = fall/exit/blast dir, -fx = trailing behind corpse, fz = lateral
  vec2 perp = vec2(-uDir.y, uDir.x);
  float fx = dot(vQ, uDir);
  float fz = dot(vQ, perp);
  float r = length(vQ);
  float aw = max(fwidth(r), 1e-4);
  float styleBlast = step(2.5, uStyle);
  float styleHead = step(0.5, uStyle) * (1.0 - step(1.5, uStyle));
  float styleFlank = step(1.5, uStyle) * (1.0 - step(2.5, uStyle));
  vec2 sd = vec2(uSeed * 19.3, uSeed * 37.7);

  // 1. Subtle grounding shadow under the body
  float shadowA = clamp(uA * 2.2, 0.0, 1.0) * (1.0 - smoothstep(0.18, 1.05, r)) * 0.34;

  // 2. Organic expanding arterial blood pool centered around the torso/shoulders
  float spread = mix(0.26, 1.0, pow(max(clamp(uA, 0.0, 1.0), 1e-4), 0.72));
  vec2 poolP = vec2(fx - 0.08, fz * mix(1.06, 0.92, styleBlast));
  vec2 warp = vec2(sFbm(poolP * 1.95 + sd), sFbm(poolP * 1.95 + sd + vec2(5.2, 1.3))) - 0.5;
  vec2 wp = poolP + warp * mix(0.38, 0.56, styleBlast);
  float poolBaseR = mix(0.74, 1.18, styleBlast) * spread;
  float nLobe = sFbm(wp * 2.3 + sd * 0.7);
  float nFine = sNoise(wp * 6.5 + sd * 1.9);
  float dPool = length(wp) - (poolBaseR + (nLobe - 0.48) * mix(0.46, 0.64, styleBlast) + (nFine - 0.5) * 0.18);
  float poolMask = 1.0 - smoothstep(-0.045, 0.045, dPool);

  // Secondary shoulder/head bleed lobe slightly forward along the body
  vec2 lobe2P = vec2(fx - 0.48, fz + (fract(uSeed * 7.1) - 0.5) * 0.30);
  float dLobe2 = length(lobe2P + warp * 0.28) - (mix(0.40, 0.72, styleHead + styleBlast * 0.8) * spread + (nFine - 0.5) * 0.16);
  float lobe2Mask = 1.0 - smoothstep(-0.04, 0.04, dLobe2);

  // 3. Trailing blood smear & drag streak behind the corpse (from impact point to resting torso)
  float trailLen = max(0.55, uTrail);
  float tAlong = clamp(-fx / trailLen, 0.0, 1.0);
  float trailReveal = smoothstep(0.0, 0.45, uA);
  float dragWidth = mix(0.30, 0.08, tAlong) * mix(1.0, 1.45, styleBlast);
  float streakN = sNoise(vec2(fx * 1.9 + uSeed * 11.0, fz * 11.0 + uSeed * 29.0));
  float streakN2 = sNoise(vec2(fx * 4.5 + uSeed * 5.0, fz * 18.0 + uSeed * 17.0));
  float inTrailX = smoothstep(0.18, -0.05, fx) * smoothstep(-trailLen - 0.18, -trailLen + 0.12, fx);
  float dragBody = smoothstep(dragWidth + 0.06, dragWidth * 0.25, abs(fz + (warp.y * 0.18)));
  float trailMask = inTrailX * dragBody * smoothstep(0.24, 0.72, streakN * 0.72 + streakN2 * 0.28) * trailReveal * 0.86;
  // Initial hit-point small puddle at the back of the trail
  vec2 origP = vec2(fx + trailLen * 0.82, fz * 1.15);
  float origD = length(origP + warp * 0.15) - (mix(0.22, 0.46, styleBlast) * trailReveal + (nFine - 0.5) * 0.08);
  float origMask = (1.0 - smoothstep(-0.035, 0.035, origD)) * 0.82;

  // 4. Directional arterial exit back-spatter fan (+fx side, beyond the fallen body / blast direction)
  float fanReveal = smoothstep(0.0, 0.32, uA);
  vec2 fanP = vec2(fx - 0.22, fz);
  float fanR = length(fanP);
  float fanAng = fanR > 1e-4 ? atan(fanP.y, fanP.x) : 0.0;
  float fanCone = mix(0.68, 1.35, styleFlank * 0.6 + styleBlast);
  float inFan = smoothstep(fanCone + 0.22, fanCone * 0.35, abs(fanAng)) * smoothstep(0.15, 0.36, fanR) * smoothstep(mix(1.45, 2.05, styleHead * 0.5 + styleBlast), 0.42, fanR);
  float rayN = sNoise(vec2(fanAng * 7.5 + uSeed * 41.0, fanR * 2.2 + uSeed * 13.0));
  float dropCell = sHash(floor(vec2(fanAng * 12.0 + uSeed * 19.0, fanR * 7.5 + uSeed * 23.0)));
  float dropLocal = length(fract(vec2(fanAng * 12.0 + uSeed * 19.0, fanR * 7.5 + uSeed * 23.0)) - 0.5);
  float fanDrops = smoothstep(0.32, 0.08, dropLocal) * step(mix(0.66, 0.46, styleHead * 0.4 + styleBlast * 0.6), dropCell);
  float fanStreaks = smoothstep(0.56, 0.78, rayN) * smoothstep(1.35, 0.35, fanR) * (0.65 + 0.35 * styleHead + 0.5 * styleBlast);
  float spatterMask = inFan * clamp(fanStreaks + fanDrops, 0.0, 1.0) * fanReveal;

  // Satellite micro-droplets scattered around the pool perimeter
  vec2 satGrid = vQ * 4.8 + sd * 0.5;
  float satH = sHash(floor(satGrid));
  float satD = length(fract(satGrid) - 0.5);
  float satMask = smoothstep(0.24, 0.06, satD) * step(mix(0.84, 0.70, styleBlast), satH) * smoothstep(1.85, 0.45, r) * fanReveal * 0.85;

  float blood = clamp(max(max(poolMask, lobe2Mask), max(max(trailMask, origMask), max(spatterMask, satMask))), 0.0, 1.0);
  // Meniscus thickening & depth shading: dark venous core, rich wet crimson body, glossy highlight toward NW sun
  float coreDepth = clamp(smoothstep(0.05, -0.35, min(dPool, dLobe2)), 0.0, 1.0);
  float meniscus = smoothstep(0.04, -0.02, min(dPool, dLobe2)) * smoothstep(-0.14, -0.02, min(dPool, dLobe2));
  vec2 sun2 = normalize(vec2(-0.6, -0.45));
  float wetSpec = pow(max(clamp(dot(normalize(poolP + warp * 0.3 + vec2(1e-4)), sun2), 0.0, 1.0), 1e-4), 5.0) * meniscus * (0.45 + 0.55 * (1.0 - clamp(uA * 0.35, 0.0, 0.35)));
  vec3 colVenous = vec3(0.020, 0.0012, 0.0018);
  vec3 colArterial = vec3(0.072, 0.0036, 0.0048);
  vec3 colSpec = vec3(0.18, 0.028, 0.032);
  vec3 bloodCol = mix(colArterial, colVenous, coreDepth * 0.72 + meniscus * 0.25);
  bloodCol = mix(bloodCol, colVenous * 0.85, clamp(trailMask * 0.45, 0.0, 0.45));
  bloodCol += colSpec * wetSpec * 0.42;
  float bloodA = blood * mix(0.86, 0.94, coreDepth);

  // 5. Muted tactical team perimeter ring for downed-IFF read (compensates sRGB lift under premultipliedAlpha)
  float ring = smoothstep(0.92 - aw, 0.92 + aw, r) * (1.0 - smoothstep(0.99 - aw, 0.99 + aw, r));
  float ang = r > 1e-4 ? atan(vQ.y, vQ.x) : 0.0;
  float dashF = fract(ang / 6.2831853 * 16.0);
  ring *= mix(1.0, step(dashF, 0.5), uDashed);
  vec3 ringC = mix(uTeam, vec3(dot(uTeam, vec3(0.299, 0.587, 0.114))), 0.35) * 0.22;
  float ra = ring * 0.20 * clamp(uA * 2.0, 0.0, 1.0);

  // Composite (premultiplied): shadow -> blood -> tactical ring
  vec4 acc = vec4(0.0, 0.0, 0.0, shadowA);
  acc = vec4(bloodCol * bloodA + acc.rgb * (1.0 - bloodA), bloodA + acc.a * (1.0 - bloodA));
  acc = vec4(ringC * ra + acc.rgb * (1.0 - ra), ra + acc.a * (1.0 - ra));
  if (acc.a < 0.004) discard;
  gl_FragColor = acc;
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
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
