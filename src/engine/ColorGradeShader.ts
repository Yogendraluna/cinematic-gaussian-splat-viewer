import { Color, Uniform, Vector2 } from 'three';

/**
 * ColorGradeShader — single grading pass for the cinematic viewer.
 *
 * Responsibilities (run in order, per fragment):
 *   1. Soft cinematic toe/shoulder curve (paired with the Tone Mapping
 *      toggle). Lifts shadow midtones a touch and gently compresses
 *      highlights so the frame doesn't look digital. Hable-style rational.
 *   2. Contrast + lift around 0.5 grey (driven by the Contrast toggle via
 *      `uGradeEnabled` — kept on as a uniform rather than disabling the
 *      whole pass so atmosphere parts (sun mood, shadow lift) stay live).
 *   3. Adaptive shadow lift — atmosphere drives `uShadowLift` in lockstep
 *      with exposure adaptation. Lifts shadows when the scene is darkening.
 *   4. Directional sun mood — a soft radial warm/cool 2D gradient anchored
 *      at `uSunCenter`. Felt, not noticed.
 *   5. Saturation around perceptual luma (existing).
 *
 * No flag is exposed for atmosphere parts — they are baseline cinematic
 * mood and live at the same strength regardless of Contrast toggle state.
 */
export const ColorGradeShader = {
  uniforms: {
    tDiffuse: new Uniform(null as unknown as null),
    // Existing grading controls — defaults pre-stretched in linear space so
    // ACES tone mapping (which compresses [0..1] → [0..0.78]) has cinematic
    // headroom to work with instead of crushing a neutral 1.0/0.0 signal
    // into flatness. 1.08 contrast + -0.035 lift is the smallest pair that
    // restores dimensionality and rich blacks without reading as graded.
    contrast: new Uniform(1.08),
    saturation: new Uniform(1),
    lift: new Uniform(-0.035),
    // Atmosphere extensions — driven by AtmosphereSystem
    uGradeEnabled: new Uniform(1.0),
    uToeShoulder: new Uniform(1.0),
    uShadowLift: new Uniform(0.0),
    uSunWarm: new Uniform(new Color('#f0d8b0')),
    uSunCool: new Uniform(new Color('#0e1620')),
    uSunCenter: new Uniform(new Vector2(0.62, 0.18)),
    uSunStrength: new Uniform(0.014)
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float contrast;
    uniform float saturation;
    uniform float lift;
    uniform float uGradeEnabled;
    uniform float uToeShoulder;
    uniform float uShadowLift;
    uniform vec3 uSunWarm;
    uniform vec3 uSunCool;
    uniform vec2 uSunCenter;
    uniform float uSunStrength;
    varying vec2 vUv;

    void main() {
      vec4 texel = texture2D(tDiffuse, vUv);
      vec3 color = texel.rgb;

      // 1) Cinematic highlight shoulder — preserves shadow + mid contrast.
      //    Below the 0.84 knee the signal passes through unchanged (no toe
      //    lift → splat detail and edge readability stay crisp). Above the
      //    knee the over-shoot is divided by (1 + over * 1.6), giving a
      //    smooth rational roll-off toward an asymptote near 1.46 so HDR
      //    highlights never blow out into smear. Paired with Tone Mapping
      //    via uToeShoulder.
      if (uToeShoulder > 0.001) {
        vec3 x = max(color, vec3(0.0));
        vec3 over = max(x - vec3(0.84), vec3(0.0));
        vec3 rolled = over / (1.0 + over * 1.6);
        vec3 toned = (x - over) + rolled;
        color = mix(color, toned, uToeShoulder);
      }

      // 2) Contrast around 0.5 grey + lift — gated by uGradeEnabled so the
      //    Contrast toggle disables only this block, not atmosphere.
      if (uGradeEnabled > 0.5) {
        color = (color - 0.5) * contrast + 0.5 + lift;
      }

      // 3) Adaptive shadow lift — scope tightened so only the deepest
      //    blacks (< 0.10 luma) ever receive any lift. Midtones are NEVER
      //    touched by adaptation — that's what was washing the image out
      //    in the prior tuning. Magnitude is also clamped upstream in
      //    AtmosphereSystem to ≤ 0.030.
      if (uShadowLift > 0.0001) {
        float luma = dot(color, vec3(0.2126, 0.7152, 0.0722));
        float shadowMask = smoothstep(0.10, 0.0, luma);
        color += vec3(uShadowLift) * shadowMask;
      }

      // 4) Directional sun mood — tighter, more local radial. Falls off
      //    fast (exp factor 2.6) so the warm tint stays near uSunCenter
      //    rather than bleeding across the frame; cool tint is the inverse
      //    on the opposite half. Strength is sub-threshold (default 0.022)
      //    so this reads as ambient warmth, not as a colored gel.
      vec2 toSun = (vUv - uSunCenter);
      toSun.x *= 1.78; // approximate 16:9 aspect correction
      float radial = exp(-dot(toSun, toSun) * 2.6);
      vec3 warmTint = uSunWarm * radial;
      vec3 coolTint = uSunCool * (1.0 - radial);
      color += (warmTint - coolTint) * uSunStrength;

      // 5) Saturation around perceptual luma.
      if (uGradeEnabled > 0.5) {
        float luma2 = dot(color, vec3(0.2126, 0.7152, 0.0722));
        color = mix(vec3(luma2), color, saturation);
      }

      gl_FragColor = vec4(color, texel.a);
    }
  `
};
