/**
 * Shared Beer-Lambert blood absorption transmittance and linear-to-sRGB encoding
 * GLSL helpers (DOM-free). Imported by corpse stain and blood decal shaders so
 * both multiply already-lit ground identically across AgX and ACES tiers.
 */
export const BLOOD_GLSL = `
vec3 bloodT(float hMm, float dry) {
  vec3 sigWet = vec3(0.72, 4.60, 4.20);
  vec3 sigDry = vec3(2.10, 6.00, 6.80);
  return exp(-mix(sigWet, sigDry, clamp(dry, 0.0, 1.0)) * max(hMm, 0.0));
}
vec3 bloodEnc(vec3 c) {
  vec3 x = clamp(c, 0.0, 1.0);
  vec3 lo = x * 12.92;
  vec3 hi = vec3(
    1.055 * pow(max(x.r, 1e-4), 1.0 / 2.4) - 0.055,
    1.055 * pow(max(x.g, 1e-4), 1.0 / 2.4) - 0.055,
    1.055 * pow(max(x.b, 1e-4), 1.0 / 2.4) - 0.055
  );
  return mix(lo, hi, step(vec3(0.0031308), x));
}
`;
