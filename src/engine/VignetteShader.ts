import { Color, Uniform, Vector2 } from 'three';

/**
 * VignetteShader — barely-noticeable cinematic framing.
 *
 * Polish-pass tuning: the CSS body::after also contributes a soft corner
 * gradient over the canvas, so the WebGL vignette is now intentionally
 * lighter (darkness 0.45 and warm-shadow mix 0.12) to avoid stacking two
 * vignettes. Smoothstep is tighter (0.22, 0.92) so the effect frames the
 * subject without smearing the entire periphery.
 */
export const VignetteShader = {
  uniforms: {
    tDiffuse: new Uniform(null as unknown as null),
    offset: new Uniform(1.05),
    darkness: new Uniform(0.45),
    center: new Uniform(new Vector2(0.5, 0.5)),
    warmShadow: new Uniform(new Color('#1a140d'))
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
    uniform float offset;
    uniform float darkness;
    uniform vec2 center;
    uniform vec3 warmShadow;
    varying vec2 vUv;

    void main() {
      vec4 texel = texture2D(tDiffuse, vUv);
      vec2 uv = (vUv - center) * vec2(offset);
      float dist = dot(uv, uv);

      // Tighter atmospheric falloff — frames the subject without smearing
      // the entire periphery. pow shapes the curve for a cinematic shoulder.
      float vignette = pow(smoothstep(0.22, 0.92, dist), 1.35);

      // Corners drift toward a barely-perceptible warm-shadow tint instead
      // of pure black — the warm bias only contributes 12% of the corner
      // color so the dominant effect is a soft luminance attenuation.
      vec3 darkened = texel.rgb * (1.0 - darkness);
      vec3 corner = mix(darkened, warmShadow, 0.12);
      gl_FragColor = vec4(mix(texel.rgb, corner, vignette), texel.a);
    }
  `
};
