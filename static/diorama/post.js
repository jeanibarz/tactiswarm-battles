/**
 * Hand-rolled HDR post-processing and procedural studio IBL for the 2.5D diorama.
 *
 * Only the vendored three.js core is used (no addons). Frame layout on the
 * 'high' and 'medium' tiers:
 *
 *   world pass   layer 0 -> rtWorld (RGBA16F holding sRGB-encoded HDR, so blending
 *                matches the canvas; MSAA 4 on 'high', none on 'medium')
 *   blur chain   rtWorld -> 1/2 -> 1/4 -> 1/8   13-tap downsample, no threshold.
 *                A plain blurred copy of the scene: the tilt-shift lens samples it.
 *   bloom chain  rtWorld -> 1/2 (13-tap, per-tap soft-knee threshold + Karis average)
 *                -> 1/4 ... 1/64 (13-tap), then a 3x3 tent upsample back up to 1/2,
 *                each level adding its own downsample. Only linear values above
 *                ~BLOOM_THRESHOLD bloom, so lit architecture (< 0.8) never glows.
 *   composite    canvas (null target), one fullscreen triangle: FXAA-lite on
 *                'medium', tilt-shift by screen-Y band, + bloom, exposure, tone map,
 *                split-tone grade, vignette, sRGB encode by hand, dither.
 *
 * The world pass is not tone-mapped (renderer.toneMapping is off on these tiers);
 * the composite decodes it to linear, tone-maps and re-encodes by hand. The caller
 * then draws OVERLAY_LAYER straight to the canvas, untouched by post.
 *
 * 'low' bypasses all of this: the renderer's ACES tone mapping goes straight to
 * the canvas as before.
 */
import * as THREE from '../vendor/three.module.min.js';
import { OVERLAY_LAYER, PALETTE, SUN_DIR } from './common.js?v=25';

// ---- Tuning (linear scene units). Lit architecture sits below ~0.8.
const BLOOM_THRESHOLD = 1.0; // linear value where bloom starts
const BLOOM_KNEE = 0.5; // soft knee half-width around the threshold
const BLOOM_STRENGTH = 0.55; // multiplier on the summed bloom levels
const EXPOSURE = 1.22;
// Tilt-shift: the central band (|y - 0.5| < TILT_BAND, i.e. the middle 66% of the
// screen) is never blurred; blur ramps in over TILT_RAMP to reach TILT_MAX_COC at
// the screen edge. At the whole-map zoom only the far/near outer walls and the void
// around the table fall in the ramp, and operators on the map edge stay readable.
const TILT_BAND = 0.33;
const TILT_RAMP = 0.17;
const TILT_MAX_COC = 2.2; // 0 = sharp, 1 = 1/2-res blur, 2 = 1/4, 3 = 1/8
const TILT_FADE_ZOOM = [1.12, 1.6]; // lens fades out as the camera zooms in
const ENV_INTENSITY = 0.3;

const AGX_LOOK = { power: 1.35, sat: 1.0 };
const TONEMAPS = { aces: 0, agx: 1, neutral: 2 };

/**
 * The GPU renderer string, from viewer/index.html's worker or (on other pages) a throwaway
 * WebGL2 context, so the real one can be created with the right `antialias` flag for the tier.
 * Returns '' when it cannot tell.
 */
export function probeRendererString() {
  // viewer/index.html asks a worker. If that has not answered yet the machine is slow, and a second context here would
  // hold the page up for as long as the real one (#974): the caller reads the name from the real context.
  if (globalThis.TACTISWARM_GPU_START) return globalThis.TACTISWARM_GPU || '';
  let str = '';
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2') || c.getContext('webgl');
    if (!gl) return '';
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    str = String((dbg && gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) || gl.getParameter(gl.RENDERER) || '');
    const lose = gl.getExtension('WEBGL_lose_context');
    if (lose) lose.loseContext();
  } catch (_) {}
  return str;
}

/** Max device pixel ratio for a tier. */
export function maxPixelRatio(quality, isSwiftShader) {
  if (isSwiftShader) return 1;
  return quality === 'high' ? 2 : 1.5;
}

/**
 * three.js looks up a material's shader program again whenever its inputs seem to have changed.
 * Three patterns made it do so for 50-90 draws in every frame, several milliseconds of JavaScript:
 *  - lights are layer-tested like meshes, so the overlay pass saw none and the light setup changed
 *    twice per frame (overlay materials are unlit, so showing them the lights changes no pixel);
 *  - a transparent double-sided material is drawn twice, back then front, and marked dirty each time
 *    (built-in materials only: a ShaderMaterial is always drawn once);
 *  - posed bodies, instanced debris and rigid weapons took turns on the one built-in shadow material.
 * Call after every pooled object exists; to call it again, pass the shadow materials it returned (they need disposal).
 */
export function keepProgramsSettled(scene, depthMats = null) {
  const depthMat = () => new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  const [skinnedDepthMat, instancedDepthMat] = depthMats || [depthMat(), depthMat()];
  scene.traverse((o) => {
    if (o.isLight) o.layers.enable(OVERLAY_LAYER);
    if (o.castShadow && o.isSkinnedMesh && !o.customDepthMaterial) o.customDepthMaterial = skinnedDepthMat;
    if (o.castShadow && o.isInstancedMesh) o.customDepthMaterial = instancedDepthMat;
    if (o.material && o.material.transparent && o.material.side === THREE.DoubleSide) o.material.forceSinglePass = true;
  });
  return [skinnedDepthMat, instancedDepthMat];
}

// ---------------------------------------------------------------- shaders
const VERT = /* glsl */ `
precision highp float;
in vec3 position;
out vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

// 13-tap downsample (Jimenez, "Next Generation Post Processing in Call of Duty:
// Advanced Warfare", SIGGRAPH 2014). PREFILTER adds a per-tap soft-knee threshold
// and the Karis luminance-weighted average of the five 2x2 boxes, which kills
// single-pixel fireflies (0.065 s muzzle flashes) before they become blobs.
const DOWN_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tSrc;
uniform vec2 uTexel;      // source texel size
uniform vec3 uThreshold;  // threshold, knee, 1/(4*knee)
in vec2 vUv;
layout(location = 0) out vec4 outColor;

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

// sRGB transfer -> linear; valid above 1.0 (HDR values were encoded by the same curve).
vec3 srgbDecode(vec3 c) {
  return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(vec3(0.04045), c));
}

vec3 tap(vec2 o) {
  vec3 c = texture(tSrc, vUv + o * uTexel).rgb;
#ifdef PREFILTER
  c = srgbDecode(max(c, vec3(0.0)));
  c = min(c, vec3(64.0)); // half-float safety
  float br = max(c.r, max(c.g, c.b));
  float rq = clamp(br - uThreshold.x + uThreshold.y, 0.0, 2.0 * uThreshold.y);
  rq = rq * rq * uThreshold.z;
  c *= max(rq, br - uThreshold.x) / max(br, 1e-4);
#endif
  return c;
}

void main() {
  vec3 a = tap(vec2(-2.0, 2.0)), b = tap(vec2(0.0, 2.0)), c = tap(vec2(2.0, 2.0));
  vec3 d = tap(vec2(-2.0, 0.0)), e = tap(vec2(0.0, 0.0)), f = tap(vec2(2.0, 0.0));
  vec3 g = tap(vec2(-2.0, -2.0)), h = tap(vec2(0.0, -2.0)), i = tap(vec2(2.0, -2.0));
  vec3 j = tap(vec2(-1.0, 1.0)), k = tap(vec2(1.0, 1.0));
  vec3 l = tap(vec2(-1.0, -1.0)), m = tap(vec2(1.0, -1.0));
#ifdef PREFILTER
  vec3 b0 = (j + k + l + m) * 0.25;
  vec3 b1 = (a + b + d + e) * 0.25;
  vec3 b2 = (b + c + e + f) * 0.25;
  vec3 b3 = (d + e + g + h) * 0.25;
  vec3 b4 = (e + f + h + i) * 0.25;
  float w0 = 0.5 / (1.0 + luma(b0));
  float w1 = 0.125 / (1.0 + luma(b1));
  float w2 = 0.125 / (1.0 + luma(b2));
  float w3 = 0.125 / (1.0 + luma(b3));
  float w4 = 0.125 / (1.0 + luma(b4));
  vec3 o = (b0 * w0 + b1 * w1 + b2 * w2 + b3 * w3 + b4 * w4) / (w0 + w1 + w2 + w3 + w4);
#else
  vec3 o = e * 0.125 + (a + c + g + i) * 0.03125 + (b + d + f + h) * 0.0625 + (j + k + l + m) * 0.125;
#endif
  outColor = vec4(o, 1.0);
}`;

// 3x3 tent upsample of the coarser bloom level, added to this level's downsample.
const UP_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tSrc;   // coarser level (already accumulated)
uniform sampler2D tBase;  // this level's downsample
uniform vec2 uTexel;      // coarser texel size
uniform float uRadius;
in vec2 vUv;
layout(location = 0) out vec4 outColor;
void main() {
  vec2 t = uTexel * uRadius;
  vec3 s = texture(tSrc, vUv).rgb * 4.0;
  s += (texture(tSrc, vUv + vec2(-t.x, 0.0)).rgb + texture(tSrc, vUv + vec2(t.x, 0.0)).rgb
      + texture(tSrc, vUv + vec2(0.0, -t.y)).rgb + texture(tSrc, vUv + vec2(0.0, t.y)).rgb) * 2.0;
  s += texture(tSrc, vUv + vec2(-t.x, -t.y)).rgb + texture(tSrc, vUv + vec2(t.x, -t.y)).rgb
     + texture(tSrc, vUv + vec2(-t.x, t.y)).rgb + texture(tSrc, vUv + vec2(t.x, t.y)).rgb;
  outColor = vec4(texture(tBase, vUv).rgb + s * (1.0 / 16.0), 1.0);
}`;

const COMPOSITE_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tScene;
uniform sampler2D tBloom;
uniform sampler2D tBlur0;
uniform sampler2D tBlur1;
uniform sampler2D tBlur2;
uniform vec2 uTexel;        // scene texel size
uniform vec2 uBlurTexel2;   // 1/8-res blur texel size
uniform float uExposure;
uniform float uBloom;
uniform vec4 uTilt;         // focusY, band, ramp, maxCoC
uniform float uAspect;
in vec2 vUv;
layout(location = 0) out vec4 outColor;

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
vec3 srgbDecode(vec3 c) {
  c = max(c, vec3(0.0));
  return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(vec3(0.04045), c));
}

#ifdef FXAA
// FXAA-lite (Lottes' FXAA 3.11 console-style, 9 fetches), run on the sRGB-encoded
// world image (perceptual, like FXAA expects). Short search span (3 texels) so
// 15 px operators and small text are not smeared.
float cl(vec3 c) { return min(luma(c), 1.0); }
vec3 fxaa(vec2 uv) {
  vec3 rgbM = texture(tScene, uv).rgb;
  float lM = cl(rgbM);
  float lNW = cl(texture(tScene, uv + vec2(-1.0, 1.0) * uTexel).rgb);
  float lNE = cl(texture(tScene, uv + vec2(1.0, 1.0) * uTexel).rgb);
  float lSW = cl(texture(tScene, uv + vec2(-1.0, -1.0) * uTexel).rgb);
  float lSE = cl(texture(tScene, uv + vec2(1.0, -1.0) * uTexel).rgb);
  float lMin = min(lM, min(min(lNW, lNE), min(lSW, lSE)));
  float lMax = max(lM, max(max(lNW, lNE), max(lSW, lSE)));
  if (lMax - lMin < max(0.03, lMax * 0.125)) return rgbM;
  vec2 dir = vec2(-((lNW + lNE) - (lSW + lSE)), (lNW + lSW) - (lNE + lSE));
  float reduce = max((lNW + lNE + lSW + lSE) * 0.03125, 1.0 / 128.0);
  float rcp = 1.0 / (min(abs(dir.x), abs(dir.y)) + reduce);
  dir = clamp(dir * rcp, vec2(-3.0), vec2(3.0)) * uTexel;
  vec3 a = 0.5 * (texture(tScene, uv + dir * (1.0 / 3.0 - 0.5)).rgb + texture(tScene, uv + dir * (2.0 / 3.0 - 0.5)).rgb);
  vec3 b = a * 0.5 + 0.25 * (texture(tScene, uv - dir * 0.5).rgb + texture(tScene, uv + dir * 0.5).rgb);
  float lB = cl(b);
  return (lB < lMin || lB > lMax) ? a : b;
}
#endif

// Stephen Hill's ACES fit (same as three's ACESFilmicToneMapping).
vec3 rrtOdt(vec3 v) {
  vec3 a = v * (v + 0.0245786) - 0.000090537;
  vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
  return a / b;
}
vec3 tonemapAces(vec3 c) {
  const mat3 inM = mat3(vec3(0.59719, 0.07600, 0.02840), vec3(0.35458, 0.90834, 0.13383), vec3(0.04823, 0.01566, 0.83777));
  const mat3 outM = mat3(vec3(1.60475, -0.10208, -0.00327), vec3(-0.53108, 1.10813, -0.07276), vec3(-0.07367, -0.00605, 1.07602));
  c /= 0.6;
  return clamp(outM * rrtOdt(inM * c), 0.0, 1.0);
}
// AgX (Troy Sobotka), matrices as shipped in three r170.
vec3 agxContrast(vec3 x) {
  vec3 x2 = x * x; vec3 x4 = x2 * x2;
  return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}
vec3 tonemapAgx(vec3 c) {
  const mat3 toRec2020 = mat3(vec3(0.6274, 0.0691, 0.0164), vec3(0.3293, 0.9195, 0.0880), vec3(0.0433, 0.0113, 0.8956));
  const mat3 fromRec2020 = mat3(vec3(1.6605, -0.1246, -0.0182), vec3(-0.5876, 1.1329, -0.1006), vec3(-0.0728, -0.0083, 1.1187));
  const mat3 inset = mat3(vec3(0.856627153315983, 0.137318972929847, 0.11189821299995), vec3(0.0951212405381588, 0.761241990602591, 0.0767994186031903), vec3(0.0482516061458583, 0.101439036467562, 0.811302368396859));
  const mat3 outset = mat3(vec3(1.1271005818144368, -0.1413297634984383, -0.14132976349843826), vec3(-0.11060664309660323, 1.157823702216272, -0.11060664309660294), vec3(-0.016493938717834573, -0.016493938717834257, 1.2519364065950405));
  const float minEv = -12.47393; const float maxEv = 4.026069;
  c = inset * (toRec2020 * c);
  c = clamp((log2(max(c, 1e-10)) - minEv) / (maxEv - minEv), 0.0, 1.0);
  c = agxContrast(c);
  // "Punchy"-style look (Blender): restores the contrast and saturation that base
  // AgX gives up, while keeping its hue-stable path to white for hot highlights.
  float lk = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = pow(max(c, vec3(0.0)), vec3(AGX_POWER));
  c = max(lk + AGX_SAT * (c - lk), vec3(0.0));
  c = outset * c;
  c = pow(max(c, vec3(0.0)), vec3(2.2));
  return clamp(fromRec2020 * c, 0.0, 1.0);
}
// Khronos PBR Neutral: hue-preserving, linear below 0.76.
vec3 tonemapNeutral(vec3 c) {
  const float start = 0.8 - 0.04; const float desat = 0.15;
  float x = min(c.r, min(c.g, c.b));
  float off = x < 0.08 ? x - 6.25 * x * x : 0.04;
  c -= off;
  float peak = max(c.r, max(c.g, c.b));
  if (peak < start) return c;
  float d = 1.0 - start;
  float np = 1.0 - d * d / (peak + d - start);
  c *= np / peak;
  float g = 1.0 - 1.0 / (desat * (peak - np) + 1.0);
  return mix(c, vec3(np), g);
}

vec3 srgbEncode(vec3 c) {
  c = clamp(c, 0.0, 1.0);
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), c));
}

void main() {
  vec2 uv = vUv;
#ifdef FXAA
  vec3 sharp = fxaa(uv);
#else
  vec3 sharp = texture(tScene, uv).rgb;
#endif

  // Tilt-shift miniature lens: blur grows with distance from the focus band.
  vec3 col = sharp;
  float coc = smoothstep(uTilt.y, uTilt.y + uTilt.z, abs(uv.y - uTilt.x)) * uTilt.w;
  if (coc > 0.001) {
    // 4-tap rotated grid on the coarsest level hides bilinear blockiness.
    vec2 o = uBlurTexel2 * 0.5;
    vec3 b2 = 0.25 * (texture(tBlur2, uv + vec2(o.x, o.y * 0.35)).rgb + texture(tBlur2, uv + vec2(-o.x * 0.35, o.y)).rgb
                    + texture(tBlur2, uv - vec2(o.x, o.y * 0.35)).rgb + texture(tBlur2, uv - vec2(-o.x * 0.35, o.y)).rgb);
    vec3 b0 = texture(tBlur0, uv).rgb;
    vec3 b1 = texture(tBlur1, uv).rgb;
    col = coc < 1.0 ? mix(sharp, b0, coc) : (coc < 2.0 ? mix(b0, b1, coc - 1.0) : mix(b1, b2, min(coc - 2.0, 1.0)));
  }
  col = srgbDecode(col); // world image and blur chain are sRGB-encoded HDR

#ifdef BLOOM
  col += texture(tBloom, uv).rgb * uBloom;
#endif

  col *= uExposure;

  // Gentle oval vignette (lamp pool over the war table), before tone mapping.
  float vd = length((uv - 0.5) * vec2(uAspect, 1.0) * 1.2);
  col *= mix(1.0, 0.7, smoothstep(0.5, 1.15, vd));

#if TONEMAP == 1
  col = tonemapAgx(col);
#elif TONEMAP == 2
  col = tonemapNeutral(col);
#else
  col = tonemapAces(col);
#endif

  // Split-tone grade in display-linear: cool teal into the shadows, a little warmth
  // into the highlights, tiny saturation lift. Small on purpose so team hues stay true.
  // Multiplicative (not an additive lift) so black stays black and the void around
  // the table does not turn navy.
  float l = luma(col);
  col *= mix(vec3(1.0), vec3(0.96, 1.0, 1.05), 1.0 - smoothstep(0.0, 0.2, l));
  col *= mix(vec3(1.0), vec3(1.035, 1.0, 0.965), smoothstep(0.35, 1.0, l));
  col = max(mix(vec3(l), col, 1.06), 0.0);

  col = srgbEncode(col);
  // Interleaved-gradient-noise dither (+-0.5 LSB) against banding in dark glows.
  float n = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  col += (n - 0.5) / 255.0;
  outColor = vec4(col, 1.0);
}`;

// ---------------------------------------------------------------- post pipeline

/**
 * @param {THREE.WebGLRenderer} renderer
 * @param {{quality: 'low'|'medium'|'high', testMode?: boolean, tonemap?: string}} cfg
 */
export function createPost(renderer, cfg) {
  const quality = cfg.quality;
  const hasFloatRT = renderer.capabilities.isWebGL2 !== false
    && (renderer.extensions.has('EXT_color_buffer_float') || renderer.extensions.has('EXT_color_buffer_half_float'));
  const enabled = quality !== 'low' && hasFloatRT;
  const disabledReason = quality === 'low' ? 'tier' : (hasFloatRT ? '' : 'no-float-rt');

  const info = {
    enabled,
    disabledReason,
    tier: quality,
    msaa: 0,
    bloomLevels: 0,
    width: 0,
    height: 0,
    tonemap: 'renderer-aces',
    tiltCoC: 0,
    exposure: enabled ? EXPOSURE : renderer.toneMappingExposure,
  };
  if (!enabled) {
    return {
      enabled: false,
      info,
      setSize() {},
      render() {},
      compileSteps: () => [],
      dispose() {},
    };
  }

  const msaa = quality === 'high' ? Math.min(4, renderer.capabilities.maxSamples || 4) : 0;
  const bloomLevels = quality === 'high' ? 6 : 5;
  // ACES (Hill fit, the same curve the 'low' tier gets from three) is the default so
  // every tier shares one look and team hues read the same; ?tonemap=agx|neutral
  // switch for comparison.
  const tonemapName = Object.prototype.hasOwnProperty.call(TONEMAPS, cfg.tonemap) ? cfg.tonemap : 'agx';
  info.msaa = msaa;
  info.bloomLevels = bloomLevels;
  info.tonemap = tonemapName;

  const rtOpts = {
    type: THREE.HalfFloatType,
    format: THREE.RGBAFormat,
    colorSpace: THREE.NoColorSpace,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    wrapS: THREE.ClampToEdgeWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
    generateMipmaps: false,
    depthBuffer: false,
    stencilBuffer: false,
  };
  const rtWorld = new THREE.WebGLRenderTarget(1, 1, { ...rtOpts, depthBuffer: true, samples: msaa });
  // Make three's world shaders write sRGB-encoded HDR (the same transfer they use on
  // the canvas) instead of linear: r170 picks a render target's output transfer from
  // texture.colorSpace only for XR targets. Transparent surfaces (vision cones, site
  // discs, smoke, grids) then blend in sRGB space exactly as on the 'low' tier and
  // before post existed, so alphas tuned on one tier read the same on all of them.
  // Values above 1.0 survive the curve in half-float; the composite and the bloom
  // prefilter decode back to linear. The renderer's tone mapping is off on post
  // tiers, so the XR flag's other effect (tone mapping into the target) is a no-op.
  rtWorld.isXRRenderTarget = true;
  rtWorld.texture.colorSpace = THREE.SRGBColorSpace;
  const blurRTs = [0, 1, 2].map(() => new THREE.WebGLRenderTarget(1, 1, rtOpts));
  const bloomDown = [];
  for (let i = 0; i < bloomLevels; i++) bloomDown.push(new THREE.WebGLRenderTarget(1, 1, rtOpts));
  const bloomUp = [];
  for (let i = 0; i < bloomLevels - 1; i++) bloomUp.push(new THREE.WebGLRenderTarget(1, 1, rtOpts));
  const allRTs = [rtWorld, ...blurRTs, ...bloomDown, ...bloomUp];

  const tri = new THREE.BufferGeometry();
  tri.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
  const quad = new THREE.Mesh(tri);
  quad.frustumCulled = false;
  const postScene = new THREE.Scene();
  postScene.add(quad);
  const postCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  const knee = BLOOM_KNEE;
  const raw = (frag, uniforms, defines) => new THREE.RawShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: VERT,
    fragmentShader: frag,
    uniforms,
    defines: defines || {},
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending,
  });
  const downPrefilter = raw(DOWN_FRAG, {
    tSrc: { value: null },
    uTexel: { value: new THREE.Vector2() },
    uThreshold: { value: new THREE.Vector3(BLOOM_THRESHOLD, knee, 0.25 / knee) },
  }, { PREFILTER: '' });
  const down = raw(DOWN_FRAG, {
    tSrc: { value: null },
    uTexel: { value: new THREE.Vector2() },
    uThreshold: { value: new THREE.Vector3() },
  });
  const up = raw(UP_FRAG, {
    tSrc: { value: null },
    tBase: { value: null },
    uTexel: { value: new THREE.Vector2() },
    uRadius: { value: 1.0 },
  });
  const compositeDefines = {
    TONEMAP: TONEMAPS[tonemapName],
    BLOOM: '',
    AGX_POWER: AGX_LOOK.power.toFixed(3),
    AGX_SAT: AGX_LOOK.sat.toFixed(3),
  };
  if (quality === 'medium') compositeDefines.FXAA = '';
  const composite = raw(COMPOSITE_FRAG, {
    tScene: { value: rtWorld.texture },
    tBloom: { value: bloomUp.length ? bloomUp[0].texture : bloomDown[0].texture },
    tBlur0: { value: blurRTs[0].texture },
    tBlur1: { value: blurRTs[1].texture },
    tBlur2: { value: blurRTs[2].texture },
    uTexel: { value: new THREE.Vector2() },
    uBlurTexel2: { value: new THREE.Vector2() },
    uExposure: { value: EXPOSURE },
    uBloom: { value: BLOOM_STRENGTH / bloomLevels },
    uTilt: { value: new THREE.Vector4(0.5, TILT_BAND, TILT_RAMP, TILT_MAX_COC) },
    uAspect: { value: 1 },
  }, compositeDefines);
  const materials = [downPrefilter, down, up, composite];

  let width = 0;
  let height = 0;

  function setSize(w, h) {
    w = Math.max(1, Math.floor(w));
    h = Math.max(1, Math.floor(h));
    if (w === width && h === height) return;
    width = w;
    height = h;
    rtWorld.setSize(w, h);
    let mw = w;
    let mh = h;
    for (let i = 0; i < bloomLevels; i++) {
      mw = Math.max(1, mw >> 1);
      mh = Math.max(1, mh >> 1);
      bloomDown[i].setSize(mw, mh);
      if (i < bloomUp.length) bloomUp[i].setSize(mw, mh);
      if (i < blurRTs.length) blurRTs[i].setSize(mw, mh);
    }
    composite.uniforms.uTexel.value.set(1 / w, 1 / h);
    composite.uniforms.uBlurTexel2.value.set(1 / blurRTs[2].width, 1 / blurRTs[2].height);
    composite.uniforms.uAspect.value = w / h;
    info.width = w;
    info.height = h;
  }

  function pass(material, target) {
    quad.material = material;
    renderer.setRenderTarget(target);
    renderer.render(postScene, postCam);
  }

  function downsample(material, src, dst) {
    material.uniforms.tSrc.value = src.texture;
    material.uniforms.uTexel.value.set(1 / src.width, 1 / src.height);
    pass(material, dst);
  }

  /**
   * Render `scene` (camera layers as set by the caller) through the HDR chain
   * onto the canvas. `zoom` is the diorama camera zoom (1 = whole map).
   */
  function render(scene, camera, zoom) {
    const prevTarget = renderer.getRenderTarget();
    renderer.setRenderTarget(rtWorld);
    renderer.render(scene, camera);

    // Blur chain for the tilt-shift lens (no threshold).
    downsample(down, rtWorld, blurRTs[0]);
    downsample(down, blurRTs[0], blurRTs[1]);
    downsample(down, blurRTs[1], blurRTs[2]);

    // Bloom chain.
    downsample(downPrefilter, rtWorld, bloomDown[0]);
    for (let i = 1; i < bloomLevels; i++) downsample(down, bloomDown[i - 1], bloomDown[i]);
    for (let i = bloomLevels - 2; i >= 0; i--) {
      const src = i === bloomLevels - 2 ? bloomDown[i + 1] : bloomUp[i + 1];
      up.uniforms.tSrc.value = src.texture;
      up.uniforms.tBase.value = bloomDown[i].texture;
      up.uniforms.uTexel.value.set(1 / src.width, 1 / src.height);
      pass(up, bloomUp[i]);
    }

    // Tilt-shift strength: full at the whole-map zoom, fading out as you zoom in.
    const z = Number.isFinite(zoom) ? zoom : 1;
    const f = 1 - THREE.MathUtils.smoothstep(z, TILT_FADE_ZOOM[0], TILT_FADE_ZOOM[1]);
    const coc = cfg.testMode ? 0 : TILT_MAX_COC * f;
    composite.uniforms.uTilt.value.w = coc;
    info.tiltCoC = coc;

    pass(composite, prevTarget);
  }

  /** One function per effect that builds its program ahead of the first frame, for the caller's compile queue. */
  function compileSteps() {
    // The output encoding is part of a program's identity, so each effect is built for the kind of target it draws to.
    return [[downPrefilter, bloomDown[0]], [down, blurRTs[0]], [up, bloomUp[0]], [composite, null]].map(([material, target]) => () => {
      const prevTarget = renderer.getRenderTarget();
      quad.material = material;
      renderer.setRenderTarget(target);
      try {
        renderer.compile(postScene, postCam);
      } finally {
        renderer.setRenderTarget(prevTarget);
      }
    });
  }

  function dispose() {
    for (let i = 0; i < allRTs.length; i++) allRTs[i].dispose();
    for (let i = 0; i < materials.length; i++) materials[i].dispose();
    tri.dispose();
  }

  return { enabled: true, info, setSize, render, compileSteps, worldTarget: rtWorld, dispose };
}

// ---------------------------------------------------------------- studio IBL

/**
 * Procedural studio light-box prefiltered with PMREM, for scene.environment:
 * a warm softbox along SUN_DIR, a cool overhead sky panel, a dim cool rim strip
 * opposite the sun and a dark floor, inside a near-black room. Gives metals,
 * helmets and weapons something to reflect. Rebuilt after a context restore.
 */
export function createStudioEnvironment(renderer) {
  let rt = null;

  function build() {
    const env = new THREE.Scene();
    const geoms = [];
    const mats = [];
    const add = (geom, color, gain, side) => {
      const mat = new THREE.MeshBasicMaterial({ color, side: side || THREE.FrontSide, toneMapped: false });
      mat.color.multiplyScalar(gain);
      geoms.push(geom);
      mats.push(mat);
      const mesh = new THREE.Mesh(geom, mat);
      env.add(mesh);
      return mesh;
    };
    // Dark room and a dim sky keep the diffuse (irradiance) lift small; the small,
    // bright softbox is what metals and helmets pick up as a specular glint.
    add(new THREE.SphereGeometry(20, 24, 12), 0x14171d, 0.25, THREE.BackSide); // room
    const floor = add(new THREE.CircleGeometry(19, 24), PALETTE.groundBounce, 0.45);
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = -6;

    const softbox = add(new THREE.PlaneGeometry(6, 4), PALETTE.keyLight, 8.0, THREE.DoubleSide);
    softbox.position.copy(SUN_DIR).multiplyScalar(14);
    softbox.lookAt(0, 0, 0);

    const sky = add(new THREE.PlaneGeometry(22, 22), PALETTE.skyFill, 0.3, THREE.DoubleSide);
    sky.position.set(0, 15, 0);
    sky.rotation.x = Math.PI / 2;

    const rim = add(new THREE.PlaneGeometry(14, 1.6), PALETTE.skyFill, 2.2, THREE.DoubleSide);
    rim.position.set(-SUN_DIR.x * 15, 3, -SUN_DIR.z * 15);
    rim.lookAt(0, 0, 0);

    const pmrem = new THREE.PMREMGenerator(renderer);
    const next = pmrem.fromScene(env, 0.04, 0.1, 60);
    pmrem.dispose();
    for (let i = 0; i < geoms.length; i++) geoms[i].dispose();
    for (let i = 0; i < mats.length; i++) mats[i].dispose();
    if (rt) rt.dispose();
    rt = next;
    return rt.texture;
  }

  return {
    intensity: ENV_INTENSITY,
    build,
    get texture() { return rt ? rt.texture : null; },
    dispose() {
      if (rt) rt.dispose();
      rt = null;
    },
  };
}
