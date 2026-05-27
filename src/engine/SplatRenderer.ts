import * as GaussianSplats3D from '@mkkellogg/gaussian-splats-3d';
import { Box3, PerspectiveCamera, Scene, Vector3, WebGLRenderer } from 'three';
import type { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { QualityPreset } from './Quality';

const DEFAULT_SCENE_ROTATION = [1, 0, 0, 0] as const;

export interface SplatLoadOptions {
  url: string;
  quality: QualityPreset;
  progressiveLoad: boolean;
  onProgress: (percent: number, label: string) => void;
}

export class SplatRenderer {
  private viewer: any;
  private currentUrl: string | null = null;
  private splatCountLabel = 'Splats --';
  private appliedAntialias: boolean;
  private appliedFocalAdjustment: number;
  private onSceneLoaded: ((viewer: unknown) => void) | null = null;

  constructor(
    private readonly renderer: WebGLRenderer,
    private readonly camera: PerspectiveCamera,
    private readonly scene: Scene,
    private quality: QualityPreset,
    private readonly composer: EffectComposer
  ) {
    this.viewer = this.createViewer(quality);
    this.scene.add(this.viewer);
    this.appliedAntialias = quality.antialiasSplats;
    this.appliedFocalAdjustment = quality.focalAdjustment;
  }

  /**
   * Register a callback invoked after every successful scene load with the
   * splat viewer/mesh root. Used by AtmosphereSystem to patch the splat
   * ShaderMaterial with fog + distance-contrast falloff.
   */
  setOnSceneLoaded(callback: (viewer: unknown) => void): void {
    this.onSceneLoaded = callback;
  }

  async load(options: SplatLoadOptions): Promise<void> {
    this.currentUrl = options.url;
    this.quality = options.quality;

    const needsRebuild =
      this.appliedAntialias !== options.quality.antialiasSplats ||
      this.appliedFocalAdjustment !== options.quality.focalAdjustment;

    if (needsRebuild) {
      this.disposeViewer();
      this.viewer = this.createViewer(options.quality);
      this.scene.add(this.viewer);
      this.appliedAntialias = options.quality.antialiasSplats;
      this.appliedFocalAdjustment = options.quality.focalAdjustment;
    } else {
      await this.clearScenes();
    }

    const isRuntimeOptimized = /\.(ksplat|spz)$/i.test(options.url);

    await this.viewer.addSplatScene(options.url, {
      progressiveLoad: options.progressiveLoad && !isRuntimeOptimized,
      showLoadingUI: false,
      splatAlphaRemovalThreshold: options.quality.splatAlphaRemovalThreshold,
      position: [0, 0, 0],
      rotation: [...DEFAULT_SCENE_ROTATION],
      scale: [1, 1, 1],
      onProgress: (percent: number, label: string) => {
        options.onProgress(percent, label || 'Loading splats');
      }
    });

    const mesh = this.getMesh();
    mesh?.setSplatScale?.(this.quality.splatScale ?? 1.0);
    mesh?.setPointCloudModeEnabled?.(false);
    this.splatCountLabel = this.readSplatCountLabel();

    // Atmosphere hook — patches splat materials with fog + distance falloff.
    // Idempotent inside the system, so a viewer reuse simply skips re-patching.
    this.onSceneLoaded?.(this.viewer);
  }

  private async clearScenes(): Promise<void> {
    if (!this.viewer) return;
    const count: number =
      this.viewer.getSceneCount?.() ?? this.viewer.viewer?.getSceneCount?.() ?? 0;
    if (count <= 0) return;
    const indices = Array.from({ length: count }, (_, i) => i);
    try {
      await this.viewer.removeSplatScenes(indices, false);
    } catch (error) {
      console.warn('Failed to remove existing splat scenes, falling back to full rebuild.', error);
      this.disposeViewer();
      this.viewer = this.createViewer(this.quality);
      this.scene.add(this.viewer);
      this.appliedAntialias = this.quality.antialiasSplats;
      this.appliedFocalAdjustment = this.quality.focalAdjustment;
    }
  }

  update(): void {
    this.viewer?.viewer?.update?.(this.renderer, this.camera);
  }

  render(): void {
    this.composer.render();
  }

  getSplatCountLabel(): string {
    return this.splatCountLabel;
  }

  /**
   * Picks the world-space position of the splat closest to a screen-space
   * click (in normalized device coords). Returns null if no splat is within
   * `screenThreshold` of the click (NDC units, range 0–2).
   *
   * Uses splat-center projection rather than a depth-buffer read so it works
   * uniformly across browsers and doesn't require a second render target.
   */
  pickWorldPoint(
    camera: PerspectiveCamera,
    ndcX: number,
    ndcY: number,
    screenThreshold = 0.05
  ): Vector3 | null {
    const mesh = this.getMesh();
    const count: number | undefined = mesh?.getSplatCount?.();
    if (!mesh || typeof count !== 'number' || count <= 0) return null;
    if (typeof mesh.getSplatCenter !== 'function') return null;

    // ~60k probes — finer resolution on dense scenes without breaking the
    // click-handler budget. Still O(60k) per click, sub-millisecond.
    const stride = Math.max(1, Math.floor(count / 60_000));
    const center = new Vector3();
    const ndc = new Vector3();

    const thresholdSq = screenThreshold * screenThreshold;
    let bestScore = Infinity;
    let bestPos: Vector3 | null = null;

    for (let i = 0; i < count; i += stride) {
      mesh.getSplatCenter(i, center, true);
      ndc.copy(center).project(camera);
      // skip splats behind or beyond the frustum
      if (ndc.z < -1 || ndc.z > 1) continue;
      const dx = ndc.x - ndcX;
      const dy = ndc.y - ndcY;
      const screenDistSq = dx * dx + dy * dy;
      if (screenDistSq >= thresholdSq) continue;
      // Slight foreground bias — at equal screen distance prefer the closer
      // splat so silhouette clicks don't pick something behind the subject.
      const depthBias = (ndc.z + 1) * 0.5 * thresholdSq * 0.25;
      const score = screenDistSq + depthBias;
      if (score < bestScore) {
        bestScore = score;
        if (!bestPos) bestPos = new Vector3();
        bestPos.copy(center);
      }
    }
    return bestPos;
  }

  getSceneBounds(): Box3 | null {
    const mesh = this.getMesh();
    const count = mesh?.getSplatCount?.();

    if (!mesh || typeof count !== 'number' || count <= 0) {
      return null;
    }

    const robustBounds = this.getRobustSceneBounds(mesh, count);
    if (robustBounds) return robustBounds;

    const bounds = new Box3();

    try {
      if (count <= 2_500_000 && typeof mesh.getFloatCenters === 'function') {
        const centers = mesh.getFloatCenters(0, count - 1, false) as Float32Array;
        const point = new Vector3();
        for (let i = 0; i < centers.length; i += 3) {
          bounds.expandByPoint(point.set(centers[i], centers[i + 1], centers[i + 2]));
        }
        return bounds.isEmpty() ? null : bounds;
      }

      if (typeof mesh.getSplatCenter === 'function') {
        const sampleCount = Math.min(50_000, count);
        const stride = Math.max(1, Math.floor(count / sampleCount));
        const point = new Vector3();

        for (let i = 0; i < count; i += stride) {
          mesh.getSplatCenter(i, point, true);
          bounds.expandByPoint(point);
        }

        return bounds.isEmpty() ? null : bounds;
      }
    } catch (error) {
      console.warn('Unable to compute splat scene bounds.', error);
    }

    return null;
  }

  private getRobustSceneBounds(mesh: any, count: number): Box3 | null {
    try {
      const sampleCount = Math.min(120_000, count);
      const stride = Math.max(1, Math.floor(count / sampleCount));
      const actualSampleCount = Math.ceil(count / stride);
      const xs = new Float32Array(actualSampleCount);
      const ys = new Float32Array(actualSampleCount);
      const zs = new Float32Array(actualSampleCount);
      const point = new Vector3();
      let sampleIndex = 0;

      if (typeof mesh.getSplatCenter !== 'function') return null;

      for (let i = 0; i < count && sampleIndex < actualSampleCount; i += stride) {
        mesh.getSplatCenter(i, point, true);
        xs[sampleIndex] = point.x;
        ys[sampleIndex] = point.y;
        zs[sampleIndex] = point.z;
        sampleIndex += 1;
      }

      const usedXs = xs.subarray(0, sampleIndex).sort();
      const usedYs = ys.subarray(0, sampleIndex).sort();
      const usedZs = zs.subarray(0, sampleIndex).sort();
      const low = Math.floor(sampleIndex * 0.1);
      const high = Math.max(low + 1, Math.floor(sampleIndex * 0.9));

      const bounds = new Box3(
        new Vector3(usedXs[low], usedYs[low], usedZs[low]),
        new Vector3(usedXs[high], usedYs[high], usedZs[high])
      );

      if (bounds.isEmpty()) return null;
      const size = bounds.getSize(new Vector3());
      const padding = Math.max(size.length() * 0.15, 0.25);
      return bounds.expandByScalar(padding);
    } catch (error) {
      console.warn('Unable to compute robust splat scene bounds.', error);
      return null;
    }
  }

  getCurrentUrl(): string | null {
    return this.currentUrl;
  }

  dispose(): void {
    this.disposeViewer();
  }

  private createViewer(quality: QualityPreset): any {
    return new GaussianSplats3D.DropInViewer({
      ignoreDevicePixelRatio: false,
      gpuAcceleratedSort: false,
      enableSIMDInSort: true,
      sharedMemoryForWorkers: typeof SharedArrayBuffer !== 'undefined' && crossOriginIsolated,
      integerBasedSort: false,
      halfPrecisionCovariancesOnGPU: true,
      dynamicScene: false,
      webXRMode: GaussianSplats3D.WebXRMode?.None,
      renderMode: GaussianSplats3D.RenderMode?.Always ?? GaussianSplats3D.RenderMode?.OnChange,
      sceneRevealMode: GaussianSplats3D.SceneRevealMode?.Instant,
      antialiased: quality.antialiasSplats,
      focalAdjustment: quality.focalAdjustment,
      logLevel: GaussianSplats3D.LogLevel?.None,
      sphericalHarmonicsDegree: 0,
      enableOptionalEffects: false,
      inMemoryCompressionLevel: 0,
      plyInMemoryCompressionLevel: 0,
      freeIntermediateSplatData: true
    });
  }

  private disposeViewer(): void {
    if (!this.viewer) return;

    try {
      this.scene.remove(this.viewer);
      this.viewer.viewer?.dispose?.();
      this.viewer.dispose?.();
    } catch (error) {
      console.warn('Failed to fully dispose previous splat viewer.', error);
    }
  }

  private readSplatCountLabel(): string {
    const candidates = [
      this.getMesh(),
      this.viewer?.viewer?.splatMesh,
      this.viewer?.getSplatScene?.(),
      this.viewer?.splatMesh,
      this.viewer?.splatScene,
      this.viewer
    ];

    for (const candidate of candidates) {
      const count =
        candidate?.getSplatCount?.() ??
        candidate?.splatCount ??
        candidate?.getTotalSplatCount?.() ??
        candidate?.totalSplatCount;

      if (typeof count === 'number' && Number.isFinite(count)) {
        return `Splats ${count.toLocaleString()}`;
      }
    }

    return 'Splats loaded';
  }

  private getMesh(): any {
    return this.viewer?.splatMesh ?? this.viewer?.viewer?.splatMesh ?? this.viewer?.getSplatMesh?.();
  }
}
