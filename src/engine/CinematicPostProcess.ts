import { ACESFilmicToneMapping, NoToneMapping, WebGLRenderer } from 'three';
import type { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import type { AtmosphereSystem } from './AtmosphereSystem';

/**
 * CinematicPostProcess — thin facade over the renderer + post chain.
 *
 * Exposure, sun mood, shadow lift, and the soft toe/shoulder curve live in
 * AtmosphereSystem. This class is the bridge the rest of the app uses to
 * toggle Vignette / Tone Mapping / Contrast and to nudge the base exposure
 * (driven by quality presets).
 */
export class CinematicPostProcess {
  private exposure = 1.15;
  private vignettePass: ShaderPass | null = null;
  private colorGradePass: ShaderPass | null = null;
  private atmosphere: AtmosphereSystem | null = null;

  constructor(private readonly renderer: WebGLRenderer) {}

  attach(passes: {
    vignette: ShaderPass;
    colorGrade: ShaderPass;
    atmosphere: AtmosphereSystem;
  }): void {
    this.vignettePass = passes.vignette;
    this.colorGradePass = passes.colorGrade;
    this.atmosphere = passes.atmosphere;
  }

  setExposure(value: number): void {
    this.exposure = value;
    this.renderer.toneMappingExposure = value;
    this.atmosphere?.setBaseExposure(value);
  }

  setVignetteEnabled(enabled: boolean): void {
    if (this.vignettePass) this.vignettePass.enabled = enabled;
  }

  /**
   * Contrast toggle drives a uniform inside the ColorGradePass rather than
   * disabling the whole pass — atmosphere (sun mood, shadow lift) stays
   * live regardless of this toggle.
   */
  setContrastEnabled(enabled: boolean): void {
    this.atmosphere?.setContrastEnabled(enabled);
    // Keep the legacy enabled flag in sync as a defensive default for any
    // code that inspects it; the uniform is the source of truth.
    if (this.colorGradePass) this.colorGradePass.enabled = true;
  }

  setToneMappingEnabled(enabled: boolean): void {
    this.renderer.toneMapping = enabled ? ACESFilmicToneMapping : NoToneMapping;
    this.renderer.toneMappingExposure = enabled ? this.exposure : 1.0;
    this.atmosphere?.setToneMappingEnabled(enabled);
  }

  applyFramePolish(): void {
    // AtmosphereSystem.update() now owns toneMappingExposure tracking when
    // adaptive exposure is active. If atmosphere is somehow not attached
    // yet, fall back to the static base exposure.
    if (this.atmosphere) return;
    if (this.renderer.toneMapping !== NoToneMapping) {
      this.renderer.toneMappingExposure = this.exposure;
    }
  }
}
