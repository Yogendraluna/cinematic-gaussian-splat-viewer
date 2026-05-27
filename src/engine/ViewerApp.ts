import { Box3, Clock, Vector3 } from 'three';
import { CinematicCameraController } from '../camera/CinematicCameraController';
import { UIController } from '../ui/UIController';
import { EventBus } from '../utils/EventBus';
import { FrameStats } from '../utils/FrameStats';
import { getMemoryStats } from '../utils/MemoryStats';
import { getBrowserSupportReport } from '../utils/BrowserSupport';
import { QUALITY_PRESETS, type QualityPresetName } from './Quality';
import { RendererSystem } from './RendererSystem';
import { SplatRenderer } from './SplatRenderer';
import { PlyInspectorClient } from './PlyInspectorClient';
import { SceneProcessorClient } from './SceneProcessorClient';
import { PointCloudPreview } from './PointCloudPreview';
import type { AppEvents } from './types';

export class ViewerApp {
  private readonly bus = new EventBus<AppEvents>();
  private readonly rendererSystem: RendererSystem;
  private readonly cameraController: CinematicCameraController;
  private readonly splats: SplatRenderer;
  private readonly ui: UIController;
  private readonly clock = new Clock();
  private readonly frameStats = new FrameStats();
  private readonly inspector = new PlyInspectorClient();
  private readonly processor = new SceneProcessorClient();
  private readonly preview: PointCloudPreview;
  private readonly startedAt = Date.now();

  private quality = QUALITY_PRESETS.high;
  private running = false;
  private activeObjectUrl: string | null = null;
  private lastSceneBounds: Box3 | null = null;
  private currentScenePath = '--';
  private lastTimerSecond = -1;
  private lastEmittedSpeed = 8;
  private firstLoadDone = false;

  constructor(private readonly canvas: HTMLCanvasElement) {
    const support = getBrowserSupportReport();
    if (!support.webgl2) {
      throw new Error(support.problems.join(' '));
    }

    this.rendererSystem = new RendererSystem(canvas, this.quality);
    this.cameraController = new CinematicCameraController({
      domElement: canvas,
      camera: this.rendererSystem.camera,
      speed: 8,
      onSceneClick: (ndcX, ndcY) => this.handleSceneClick(ndcX, ndcY),
      onOrbitChanged: (enabled) => this.bus.emit('orbit', { enabled })
    });

    this.splats = new SplatRenderer(
      this.rendererSystem.renderer,
      this.rendererSystem.camera,
      this.rendererSystem.scene,
      this.quality,
      this.rendererSystem.composer
    );
    // Atmosphere patches splat materials with fog + distance contrast after
    // every successful load. patchSplatTree is idempotent so reloads/quality
    // switches don't re-compile the shader.
    this.splats.setOnSceneLoaded((viewer) =>
      this.rendererSystem.atmosphere.patchSplatTree(viewer)
    );

    this.preview = new PointCloudPreview(this.rendererSystem.scene);

    this.ui = new UIController(this.bus, {
      loadPath: (path) => void this.loadPath(path),
      loadFile: (file) => void this.loadFile(file),
      setSpeed: (speed) => this.setSpeed(speed),
      setQuality: (quality) => void this.setQuality(quality),
      toggleOrbit: () => this.toggleOrbit(),
      focus: () => this.focus(),
      fullscreen: () => void this.toggleFullscreen(),
      setVignette: (enabled) => this.rendererSystem.postProcess.setVignetteEnabled(enabled),
      setToneMapping: (enabled) => this.rendererSystem.setToneMappingEnabled(enabled),
      setContrast: (enabled) => this.rendererSystem.postProcess.setContrastEnabled(enabled)
    });

    if (support.problems.length > 0) {
      this.bus.emit('error', { message: support.problems.join(' ') });
    }

    window.addEventListener('resize', () => this.rendererSystem.resize());
  }

  async start(): Promise<void> {
    this.running = true;
    this.animate();
    this.bus.emit('quality', { quality: this.quality.name });
    this.bus.emit('speed', { speed: this.cameraController.getSpeed() });
    this.emitStatus();
    // Cinematic auto-boot — engage the default scene so the staged engine
    // boot has something to load against and the reveal choreography fires.
    // A small beat first so the loading panel can fade in instead of popping.
    window.setTimeout(() => void this.loadPath('/scenes/scene.ksplat'), 220);
  }

  showFatalError(message: string): void {
    this.bus.emit('error', { message });
  }

  private async loadPath(path: string): Promise<void> {
    if (!path) {
      this.bus.emit('error', { message: 'Enter a scene path such as /scenes/scene.ksplat.' });
      return;
    }

    this.ui.clearError();
    this.currentScenePath = path;
    this.emitStatus();

    await this.beginCinematicTransition();
    this.ui.showLoading('Loading static scene');

    await this.loadSceneUrl(path, /\.(ply|splat)$/i.test(path));
  }

  private async loadFile(file: File): Promise<void> {
    this.ui.clearError();
    this.currentScenePath = file.name;
    this.emitStatus();
    await this.beginCinematicTransition();
    this.ui.showLoading(`Inspecting ${file.name}`);

    if (/\.ply$/i.test(file.name)) {
      const report = await this.inspector.inspect(file);
      if (!report.ok) {
        this.bus.emit('error', { message: report.error ?? 'PLY inspection failed.' });
        this.ui.hideLoading();
        return;
      }

      if (report.warning) {
        this.bus.emit('progress', { percent: 5, label: 'Large PLY detected' });
      }

      void this.preview.start({ file }, 'ply');

      try {
        const processed = await this.processor.processPly(file, (percent, label) => {
          this.bus.emit('progress', { percent, label });
        });
        // Switch the displayed scene name from the original upload filename
        // ("Venetian Cathedral.PLY") to the curated slug-style path
        // ("/scenes/venetian-cathedral.ksplat"). Public-facing names stay
        // clean; the autogenerated cache ID is internal-only.
        this.currentScenePath = processed.url;
        this.emitStatus();
        this.bus.emit('progress', { percent: 0, label: 'Step 3/3 — Loading optimized scene' });
        await this.loadSceneUrl(processed.url, false, 'Step 3/3 — Loading optimized scene');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.bus.emit('error', { message: `Automatic PLY processing failed: ${message}` });
        this.ui.hideLoading();
        this.preview.stop();
      }
      return;
    }

    if (this.activeObjectUrl) URL.revokeObjectURL(this.activeObjectUrl);
    this.activeObjectUrl = URL.createObjectURL(file);
    const sceneUrl = `${this.activeObjectUrl}#${encodeURIComponent(file.name)}`;
    await this.loadSceneUrl(sceneUrl, /\.ply$/i.test(file.name));
  }

  private async loadSceneUrl(url: string, progressiveLoad: boolean, loadingLabel?: string): Promise<void> {
    try {
      await this.splats.load({
        url,
        quality: this.quality,
        progressiveLoad,
        onProgress: (percent, label) =>
          this.bus.emit('progress', { percent, label: loadingLabel ?? label })
      });

      this.lastSceneBounds = this.splats.getSceneBounds();
      if (this.lastSceneBounds) {
        this.cameraController.frameBounds(this.lastSceneBounds);
      } else {
        this.focus();
      }
      this.bus.emit('splats', { label: this.splats.getSplatCountLabel() });
      this.preview.stop();
      this.firstLoadDone = true;
      this.ui.hideLoading();
      this.ui.markRevealed();
      this.ui.endCinematicTransition();
      // Resume exposure adaptation once the veil is well into its 1600ms
      // fade-out — gives the iris a clean baseline on the revealed scene.
      window.setTimeout(
        () => this.rendererSystem.atmosphere.setAdaptationFrozen(false),
        1000
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.bus.emit('error', { message: `Failed to load scene: ${message}` });
      this.preview.stop();
      this.firstLoadDone = true;
      this.ui.hideLoading();
      // Reveal anyway so the user can recover (change scene path, retry).
      this.ui.markRevealed();
      this.ui.endCinematicTransition();
      // Resume exposure adaptation once the veil is well into its 1600ms
      // fade-out — gives the iris a clean baseline on the revealed scene.
      window.setTimeout(
        () => this.rendererSystem.atmosphere.setAdaptationFrozen(false),
        1000
      );
    }
  }

  /**
   * Drops a black veil over the scene before a reload or quality switch.
   * No-op for the very first load (the veil is already opaque from boot).
   * Waits ~480ms so the loading panel that appears next isn't sitting on a
   * still-transparent canvas.
   */
  private async beginCinematicTransition(): Promise<void> {
    if (!this.firstLoadDone) return;
    this.ui.beginCinematicTransition();
    // Freeze atmosphere exposure adaptation during the veil so a dark frame
    // doesn't briefly lift the iris before the reveal.
    this.rendererSystem.atmosphere.setAdaptationFrozen(true);
    await new Promise<void>((resolve) => window.setTimeout(resolve, 480));
  }

  private setSpeed(speed: number): void {
    this.cameraController.setSpeed(speed);
    this.bus.emit('speed', { speed });
    this.emitStatus();
  }

  private async setQuality(qualityName: QualityPresetName): Promise<void> {
    const url = this.splats.getCurrentUrl();

    // No scene loaded → just store the preset without theatrics.
    if (!url) {
      this.quality = QUALITY_PRESETS[qualityName];
      this.rendererSystem.applyQuality(this.quality);
      this.bus.emit('quality', { quality: this.quality.name });
      this.emitStatus();
      return;
    }

    // Cinematic sequence: fade to black, raise the staged loader, THEN
    // commit the quality change and reload, then let the veil fade back.
    await this.beginCinematicTransition();
    this.ui.showLoading('Reloading at new quality');

    this.quality = QUALITY_PRESETS[qualityName];
    this.rendererSystem.applyQuality(this.quality);
    this.bus.emit('quality', { quality: this.quality.name });
    this.emitStatus();

    await this.loadSceneUrl(url, /\.(ply|splat)$/i.test(url));
  }

  private handleSceneClick(ndcX: number, ndcY: number): void {
    if (!this.cameraController.isOrbitMode()) return;
    const camera = this.rendererSystem.camera;
    const point = this.splats.pickWorldPoint(camera, ndcX, ndcY);
    if (!point) return;
    this.cameraController.setOrbitPivot(point);
  }

  private toggleOrbit(): boolean {
    // `orbit` bus event fires via the controller's onOrbitChanged callback,
    // so both button-clicks and the `O` keybind take the same path.
    return this.cameraController.toggleOrbitMode();
  }

  private focus(): void {
    if (this.lastSceneBounds) {
      this.cameraController.frameBounds(this.lastSceneBounds);
    } else {
      this.cameraController.focus(new Vector3(0, 0, 0), 7);
    }
  }

  private async toggleFullscreen(): Promise<void> {
    if (!document.fullscreenElement) {
      await document.documentElement.requestFullscreen();
    } else {
      await document.exitFullscreen();
    }
    this.rendererSystem.resize();
  }

  private emitStatus(): void {
    this.bus.emit('status', {
      scene: this.currentScenePath,
      quality: this.quality.name.toUpperCase(),
      speed: this.cameraController.getSpeed().toFixed(1)
    });
  }

  private animate = (): void => {
    if (!this.running) return;

    requestAnimationFrame(this.animate);
    const delta = this.clock.getDelta();
    this.cameraController.update(delta);
    this.rendererSystem.atmosphere.update(delta);
    this.rendererSystem.postProcess.applyFramePolish();
    this.preview.update(delta);
    this.splats.update();
    this.splats.render();

    const stats = this.frameStats.tick();
    if (stats) {
      this.bus.emit('fps', { fps: stats.fps });
      this.bus.emit('memory', { label: getMemoryStats().label });
    }

    const liveSpeed = this.cameraController.getSpeed();
    if (liveSpeed !== this.lastEmittedSpeed) {
      this.lastEmittedSpeed = liveSpeed;
      this.bus.emit('speed', { speed: liveSpeed });
      this.emitStatus();
    }

    const elapsedMs = Date.now() - this.startedAt;
    const sec = Math.floor(elapsedMs / 1000);
    if (sec !== this.lastTimerSecond) {
      this.lastTimerSecond = sec;
      this.bus.emit('timer', { elapsed: formatElapsed(sec) });
    }
  };

}

function formatElapsed(totalSeconds: number): string {
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  return `${pad(h)}:${pad(m)}:${pad(s)}`;
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}
