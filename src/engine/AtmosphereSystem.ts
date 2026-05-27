import {
  Color,
  Mesh,
  NearestFilter,
  NoToneMapping,
  OrthographicCamera,
  PlaneGeometry,
  Scene,
  ShaderMaterial,
  Vector2,
  WebGLRenderTarget,
  WebGLRenderer
} from 'three';
import { Pass } from 'three/examples/jsm/postprocessing/Pass.js';
import type { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';

/**
 * AtmosphereSystem — restrained cinematic mood for the splat viewer.
 *
 * Three coordinated threads:
 *
 *  1. Splat material patch (view-space exponential fog + distance contrast
 *     falloff). Applied once per material via string-replace + uniform refs;
 *     no per-frame allocation, no recompile after the first load.
 *
 *  2. Color-grade extensions (soft toe/shoulder curve, directional sun
 *     warm/cool gradient, adaptive shadow lift). Folded into the existing
 *     ColorGradePass uniforms — no new fullscreen passes.
 *
 *  3. Luminance-driven exposure adaptation. A capture pass sits right
 *     before OutputPass, samples the post output into a 1x1 RT every N
 *     frames via a stratified 16-tap luminance shader, reads back a single
 *     pixel, and lerps `renderer.toneMappingExposure` toward a target
 *     bounded to +/-EXPOSURE_RANGE around the preset base. Smoothing is
 *     framerate-independent (1 - exp(-k * dt)).
 *
 * Atmosphere is baseline — there's no user toggle. The existing RENDER
 * toggles still control contrast (uniform) and tone-mapping (renderer +
 * the soft curve, paired so they read consistently).
 */

// -----------------------------------------------------------------------------
// Tuning constants — conservative defaults; the whole atmosphere should feel
// rather than read.
// -----------------------------------------------------------------------------

const READBACK_INTERVAL_FRAMES = 12;
const EXPOSURE_SMOOTH_K = 1.3;
// Microadjust band only — ±6% reads as "the iris responded" without ever
// pumping the global frame brightness. Anything bigger conflicts with the
// linear-space contrast pre-stretch feeding ACES.
const EXPOSURE_RANGE = 0.06;
// Linear-space target sits well under mid so the iris never tries to
// lift a genuinely dark scene up to "average". Preserves cinematic blacks.
const EXPOSURE_TARGET_MID = 0.24;
const EXPOSURE_ERROR_GAIN = 0.30;

// Fog defaults — atmosphere is now a pure-horizon phenomenon. With
// start=22m + density=0.003, near and mid geometry (anything < ~35m)
// receives effectively zero fog. Build-up is exp²:
//   50m  →  0.8%   (sub-threshold)
//   100m →  6%     (cinematic depth)
//   200m →  33%    (horizon recedes)
//   400m →  85%    (vanishing point)
// Color is a touch cooler than warm-black so the distance reads against
// the upper-right warm sun mood — layered "warm subject, cool horizon"
// instead of a single warm haze.
const FOG_DEFAULTS = {
  enabled: 1.0,
  density: 0.003,
  start: 22.0,
  color: '#06070a',
  distContrast: 0.03
} as const;

const SUN_DEFAULTS = {
  warm: '#f0d8b0',
  cool: '#0e1620',
  center: new Vector2(0.62, 0.18),
  // Sub-threshold — sun mood now reads as ambient tonal bias only, never
  // as a colored tint across the frame.
  strength: 0.014
};

// -----------------------------------------------------------------------------
// Capture pass — pass-through, with periodic 1x1 luminance downsample side
// effect. needsSwap=false so it doesn't perturb the EffectComposer chain.
// -----------------------------------------------------------------------------

class AtmosphereCapturePass extends Pass {
  override needsSwap = false;

  private framesSinceCapture = 0;
  private readonly fsScene = new Scene();
  private readonly fsCamera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly fsMesh: Mesh;
  private readonly downsampleMaterial: ShaderMaterial;

  constructor(
    readonly targetRT: WebGLRenderTarget,
    private readonly onCaptureReady: (rt: WebGLRenderTarget) => void
  ) {
    super();

    this.downsampleMaterial = new ShaderMaterial({
      uniforms: { tDiffuse: { value: null } },
      vertexShader: /* glsl */ `
        void main() {
          gl_Position = vec4(position.xy, 0.0, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D tDiffuse;
        void main() {
          // 4x4 stratified luminance average across [0,1] uv space. The
          // pass runs once into a 1x1 RT, so this fragment fires exactly
          // once per readback cycle — cheap.
          float lum = 0.0;
          for (int y = 0; y < 4; y++) {
            for (int x = 0; x < 4; x++) {
              vec2 uv = (vec2(float(x), float(y)) + 0.5) / 4.0;
              vec3 c = texture2D(tDiffuse, uv).rgb;
              lum += dot(c, vec3(0.2126, 0.7152, 0.0722));
            }
          }
          lum /= 16.0;
          gl_FragColor = vec4(lum, lum, lum, 1.0);
        }
      `
    });

    this.fsMesh = new Mesh(new PlaneGeometry(2, 2), this.downsampleMaterial);
    this.fsScene.add(this.fsMesh);
  }

  override render(
    renderer: WebGLRenderer,
    _writeBuffer: WebGLRenderTarget,
    readBuffer: WebGLRenderTarget
  ): void {
    this.framesSinceCapture++;
    if (this.framesSinceCapture < READBACK_INTERVAL_FRAMES) return;
    this.framesSinceCapture = 0;

    this.downsampleMaterial.uniforms.tDiffuse.value = readBuffer.texture;

    const prevTarget = renderer.getRenderTarget();
    const prevTone = renderer.toneMapping;
    // Sample the post-color-grade output as-is, no tonemap on the readback.
    renderer.toneMapping = NoToneMapping;
    renderer.setRenderTarget(this.targetRT);
    renderer.render(this.fsScene, this.fsCamera);
    renderer.setRenderTarget(prevTarget);
    renderer.toneMapping = prevTone;

    this.onCaptureReady(this.targetRT);
  }

  override dispose(): void {
    this.downsampleMaterial.dispose();
    (this.fsMesh.geometry as PlaneGeometry).dispose();
  }
}

// -----------------------------------------------------------------------------
// AtmosphereSystem
// -----------------------------------------------------------------------------

export class AtmosphereSystem {
  // Splat material uniforms — shared by reference so a single mutation here
  // propagates to every patched material.
  readonly splatUniforms = {
    uAtmoEnable: { value: FOG_DEFAULTS.enabled },
    uFogDensity: { value: FOG_DEFAULTS.density },
    uFogColor: { value: new Color(FOG_DEFAULTS.color) },
    uFogStart: { value: FOG_DEFAULTS.start },
    uDistContrast: { value: FOG_DEFAULTS.distContrast }
  };

  // Exposure adaptation state.
  private baseExposure: number;
  private currentExposure: number;
  private targetMultiplier = 1.0;
  private frozen = false;

  private readonly readbackRT: WebGLRenderTarget;
  private readonly readbackBuffer = new Uint8Array(4);
  private readonly capturePass: AtmosphereCapturePass;

  private colorGradePass: ShaderPass | null = null;
  private toneMappingEnabled = true;

  private readonly patchedMaterials = new WeakSet<object>();

  constructor(private readonly renderer: WebGLRenderer, baseExposure: number) {
    this.baseExposure = baseExposure;
    this.currentExposure = baseExposure;

    this.readbackRT = new WebGLRenderTarget(1, 1, {
      depthBuffer: false,
      stencilBuffer: false,
      magFilter: NearestFilter,
      minFilter: NearestFilter
    });

    this.capturePass = new AtmosphereCapturePass(this.readbackRT, (rt) =>
      this.consumeReadback(rt)
    );
  }

  // ---------------------------------------------------------------------------
  // Composer wiring
  // ---------------------------------------------------------------------------

  /** Capture pass — insert into EffectComposer right before OutputPass. */
  getCapturePass(): Pass {
    return this.capturePass;
  }

  /**
   * Bind the existing ColorGradePass so atmosphere can drive its sun-mood,
   * shadow-lift, and toe/shoulder uniforms. Atmosphere does not own the pass.
   */
  attachColorGradePass(pass: ShaderPass): void {
    this.colorGradePass = pass;
    const u = pass.uniforms;
    // Initial values — atmosphere baseline is always on.
    if (u.uSunWarm) u.uSunWarm.value = new Color(SUN_DEFAULTS.warm);
    if (u.uSunCool) u.uSunCool.value = new Color(SUN_DEFAULTS.cool);
    if (u.uSunCenter) u.uSunCenter.value = SUN_DEFAULTS.center.clone();
    if (u.uSunStrength) u.uSunStrength.value = SUN_DEFAULTS.strength;
    if (u.uShadowLift) u.uShadowLift.value = 0.0;
    if (u.uToeShoulder) u.uToeShoulder.value = 1.0;
    if (u.uGradeEnabled) u.uGradeEnabled.value = 1.0;
  }

  // ---------------------------------------------------------------------------
  // Splat material patch
  // ---------------------------------------------------------------------------

  /**
   * Mutate a splat ShaderMaterial in place to inject view-space fog and
   * distance contrast falloff. Idempotent; safe to call repeatedly.
   */
  patchSplatMaterial(material: unknown): void {
    const mat = material as {
      vertexShader?: string;
      fragmentShader?: string;
      uniforms?: Record<string, { value: unknown }>;
      needsUpdate?: boolean;
    } | null;

    if (!mat || this.patchedMaterials.has(mat)) return;
    if (!mat.fragmentShader || !mat.vertexShader || !mat.uniforms) return;

    // Vertex shader — varying declaration + write near gl_Position assignment.
    if (!mat.vertexShader.includes('vSplatViewZ')) {
      let vert = mat.vertexShader;
      vert = vert.replace(
        /varying\s+vec2\s+vPosition;/,
        'varying vec2 vPosition;\nvarying float vSplatViewZ;'
      );
      vert = vert.replace(
        /gl_Position\s*=\s*quadPos;/,
        'vSplatViewZ = -viewCenter.z;\ngl_Position = quadPos;'
      );
      mat.vertexShader = vert;
    }

    // Fragment shader — varying + uniforms + atmospheric blend at output.
    if (!mat.fragmentShader.includes('vSplatViewZ')) {
      let frag = mat.fragmentShader;
      frag = frag.replace(
        /varying\s+vec2\s+vPosition;/,
        `varying vec2 vPosition;
varying float vSplatViewZ;
uniform float uAtmoEnable;
uniform float uFogDensity;
uniform vec3 uFogColor;
uniform float uFogStart;
uniform float uDistContrast;`
      );

      frag = frag.replace(
        /gl_FragColor\s*=\s*vec4\s*\(\s*color\.rgb\s*,\s*opacity\s*\)\s*;/,
        `
        // --- Atmosphere ---------------------------------------------------
        float depth = max(vSplatViewZ, 0.0);
        float fogT = max(depth - uFogStart, 0.0) * uFogDensity;
        float fog = 1.0 - exp(-fogT * fogT);
        fog = clamp(fog * uAtmoEnable, 0.0, 1.0);

        // Distance-contrast falloff — far splats lose some mid-contrast,
        // pulling them toward neutral grey. Cinematic atmospheric haze.
        float falloff = clamp((depth - uFogStart) * uFogDensity * 0.55, 0.0, 1.0);
        falloff *= uDistContrast * uAtmoEnable;
        vec3 graded = mix(color.rgb, vec3(0.5), falloff);

        vec3 atm = mix(graded, uFogColor, fog);
        gl_FragColor = vec4(atm, opacity);
        // ------------------------------------------------------------------
        `
      );
      mat.fragmentShader = frag;
    }

    // Share uniform refs so live updates propagate.
    mat.uniforms.uAtmoEnable = this.splatUniforms.uAtmoEnable;
    mat.uniforms.uFogDensity = this.splatUniforms.uFogDensity;
    mat.uniforms.uFogColor = this.splatUniforms.uFogColor;
    mat.uniforms.uFogStart = this.splatUniforms.uFogStart;
    mat.uniforms.uDistContrast = this.splatUniforms.uDistContrast;

    mat.needsUpdate = true;
    this.patchedMaterials.add(mat);
  }

  /**
   * Walk an object graph (splat viewer or mesh) and patch every encountered
   * ShaderMaterial. Safe to call after every successful scene load.
   */
  patchSplatTree(root: unknown): void {
    if (!root || typeof root !== 'object') return;
    const visited = new WeakSet<object>();
    const stack: unknown[] = [root];
    while (stack.length) {
      const node = stack.pop() as Record<string, unknown> | null;
      if (!node || typeof node !== 'object' || visited.has(node)) continue;
      visited.add(node);

      const material = (node as { material?: unknown }).material;
      if (Array.isArray(material)) {
        material.forEach((m) => this.patchSplatMaterial(m));
      } else if (material) {
        this.patchSplatMaterial(material);
      }

      const children = (node as { children?: unknown[] }).children;
      if (Array.isArray(children)) {
        for (const child of children) stack.push(child);
      }

      // Surface common nested holders used by the splat library.
      const splatMesh = (node as { splatMesh?: unknown }).splatMesh;
      if (splatMesh && !visited.has(splatMesh as object)) stack.push(splatMesh);

      const inner = (node as { viewer?: unknown }).viewer;
      if (inner && !visited.has(inner as object)) stack.push(inner);
    }
  }

  // ---------------------------------------------------------------------------
  // Exposure adaptation
  // ---------------------------------------------------------------------------

  setBaseExposure(value: number): void {
    if (this.baseExposure === value) return;
    this.baseExposure = value;
    // Don't snap — let the smoothing carry us to the new base.
    this.applyExposure();
  }

  /** Pause adaptation during cinematic transitions so the reveal stays clean. */
  setAdaptationFrozen(frozen: boolean): void {
    if (this.frozen === frozen) return;
    this.frozen = frozen;
    if (frozen) {
      // Re-anchor the target so resume doesn't whiplash.
      this.targetMultiplier = 1.0;
    }
  }

  setToneMappingEnabled(enabled: boolean): void {
    this.toneMappingEnabled = enabled;
    if (this.colorGradePass?.uniforms.uToeShoulder) {
      // Pair the soft cinematic curve with the tone-mapping toggle so both
      // read as "ON/OFF cinematic look" together.
      this.colorGradePass.uniforms.uToeShoulder.value = enabled ? 1.0 : 0.0;
    }
    this.applyExposure();
  }

  /** Drive the contrast/sat/lift block on/off via uniform — keeps pass on. */
  setContrastEnabled(enabled: boolean): void {
    if (this.colorGradePass?.uniforms.uGradeEnabled) {
      this.colorGradePass.uniforms.uGradeEnabled.value = enabled ? 1.0 : 0.0;
    }
  }

  /** Called from the animate loop after composer.render. */
  update(dt: number): void {
    const targetMul = this.frozen ? 1.0 : this.targetMultiplier;
    const target = this.baseExposure * targetMul;
    const lerpT = 1 - Math.exp(-EXPOSURE_SMOOTH_K * dt);
    this.currentExposure += (target - this.currentExposure) * lerpT;

    // Pair shadow lift with exposure dip — coupling now 0.10 with a 1.5%
    // hard cap so it is genuinely sub-perceptible. At ±6% iris swing the
    // worst-case shadow lift is 0.006 (0.6%), and the cap protects against
    // any future range expansion. The shader-side mask still constrains
    // this to luma < 0.10, so midtones are never touched.
    if (this.colorGradePass?.uniforms.uShadowLift) {
      const dip = (this.currentExposure - this.baseExposure) / this.baseExposure;
      const lift = Math.max(0, dip * 0.10);
      this.colorGradePass.uniforms.uShadowLift.value = Math.min(lift, 0.015);
    }

    this.applyExposure();
  }

  private applyExposure(): void {
    if (!this.toneMappingEnabled) {
      this.renderer.toneMappingExposure = 1.0;
      return;
    }
    this.renderer.toneMappingExposure = this.currentExposure;
  }

  private consumeReadback(rt: WebGLRenderTarget): void {
    if (this.frozen) return;
    try {
      this.renderer.readRenderTargetPixels(rt, 0, 0, 1, 1, this.readbackBuffer);
      const lum = this.readbackBuffer[0] / 255.0;
      const error = EXPOSURE_TARGET_MID - lum;
      const driver = Math.max(
        -EXPOSURE_RANGE,
        Math.min(EXPOSURE_RANGE, error * EXPOSURE_ERROR_GAIN)
      );
      this.targetMultiplier = 1.0 + driver;
    } catch {
      // readback can fail during context loss — ignore.
    }
  }

  dispose(): void {
    this.readbackRT.dispose();
    this.capturePass.dispose();
  }
}
