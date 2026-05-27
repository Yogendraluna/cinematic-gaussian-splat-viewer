import {
  ACESFilmicToneMapping,
  Color,
  FogExp2,
  HemisphereLight,
  NoToneMapping,
  PCFSoftShadowMap,
  PerspectiveCamera,
  Scene,
  SRGBColorSpace,
  Vector2,
  WebGLRenderer
} from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { QualityPreset } from './Quality';
import { CinematicPostProcess } from './CinematicPostProcess';
import { VignetteShader } from './VignetteShader';
import { ColorGradeShader } from './ColorGradeShader';
import { AtmosphereSystem } from './AtmosphereSystem';

export class RendererSystem {
  readonly renderer: WebGLRenderer;
  readonly scene: Scene;
  readonly camera: PerspectiveCamera;
  readonly postProcess: CinematicPostProcess;
  readonly composer: EffectComposer;
  readonly vignettePass: ShaderPass;
  readonly colorGradePass: ShaderPass;
  readonly atmosphere: AtmosphereSystem;

  private readonly size = new Vector2();
  private readonly canvas: HTMLCanvasElement;
  private quality: QualityPreset;

  constructor(canvas: HTMLCanvasElement, quality: QualityPreset) {
    this.canvas = canvas;
    this.quality = quality;

    this.renderer = new WebGLRenderer({
      canvas,
      antialias: false,
      alpha: false,
      powerPreference: 'high-performance',
      stencil: false,
      depth: true,
      preserveDrawingBuffer: false
    });

    this.renderer.outputColorSpace = SRGBColorSpace;
    this.renderer.toneMapping = ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.15;
    this.renderer.shadowMap.enabled = false;
    this.renderer.shadowMap.type = PCFSoftShadowMap;
    this.renderer.setClearColor(new Color('#050505'), 1);
    this.postProcess = new CinematicPostProcess(this.renderer);

    this.scene = new Scene();
    this.scene.background = new Color('#050505');
    this.scene.fog = new FogExp2('#05070a', 0.012);

    const hemi = new HemisphereLight('#dce8ff', '#111318', 0.75);
    this.scene.add(hemi);

    this.camera = new PerspectiveCamera(65, 1, 0.02, 2000);
    this.camera.position.set(0, 1.6, 7);
    this.camera.up.set(0, 1, 0);
    this.camera.lookAt(0, 1.2, 0);

    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));

    this.colorGradePass = new ShaderPass(ColorGradeShader);
    this.colorGradePass.enabled = true;
    this.composer.addPass(this.colorGradePass);

    this.vignettePass = new ShaderPass(VignetteShader);
    this.vignettePass.enabled = true;
    this.composer.addPass(this.vignettePass);

    // Atmosphere — owns adaptive exposure, splat-material fog patcher, and
    // the sun-mood / shadow-lift uniforms driven onto the ColorGradePass.
    // The capture pass sits right before OutputPass; needsSwap=false so the
    // chain output isn't disturbed.
    this.atmosphere = new AtmosphereSystem(this.renderer, quality.toneMappingExposure);
    this.atmosphere.attachColorGradePass(this.colorGradePass);
    this.composer.addPass(this.atmosphere.getCapturePass());

    this.composer.addPass(new OutputPass());

    this.postProcess.attach({
      vignette: this.vignettePass,
      colorGrade: this.colorGradePass,
      atmosphere: this.atmosphere
    });

    this.applyQuality(quality);
    this.resize();
  }

  resize(): void {
    const parent = this.canvas.parentElement ?? document.body;
    const width = Math.max(1, parent.clientWidth || window.innerWidth);
    const height = Math.max(1, parent.clientHeight || window.innerHeight);

    this.size.set(width, height);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
    this.composer.setSize(width, height);
  }

  applyQuality(quality: QualityPreset): void {
    this.quality = quality;
    this.renderer.setPixelRatio(quality.pixelRatio);
    this.composer.setPixelRatio(quality.pixelRatio);
    this.postProcess.setExposure(quality.toneMappingExposure);
    this.resize();
  }

  setToneMappingEnabled(enabled: boolean): void {
    this.renderer.toneMapping = enabled ? ACESFilmicToneMapping : NoToneMapping;
    this.postProcess.setToneMappingEnabled(enabled);
  }

  getQuality(): QualityPreset {
    return this.quality;
  }

  dispose(): void {
    this.atmosphere.dispose();
    this.composer.dispose();
    this.renderer.dispose();
  }
}
