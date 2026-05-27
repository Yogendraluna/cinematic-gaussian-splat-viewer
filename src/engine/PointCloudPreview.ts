import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  Points,
  PointsMaterial,
  Scene
} from 'three';
import type {
  PointPreviewFormat,
  PointPreviewRequest,
  PointPreviewResponse
} from '../workers/point-preview.worker';

const MAX_PREVIEW_POINTS = 200_000;
const FADE_DURATION = 0.4;

type PreviewSource = { url: string } | { file: File };

export class PointCloudPreview {
  private points: Points | null = null;
  private worker: Worker | null = null;
  private generation = 0;
  private fadeFrom = 1;
  private fadeTo = 1;
  private fadeElapsed = 0;
  private fadeDuration = 0;
  private pendingRemoval = false;

  constructor(private readonly scene: Scene) {}

  async start(source: PreviewSource, format: PointPreviewFormat): Promise<void> {
    this.cancelCurrent();
    this.generation += 1;
    const generation = this.generation;

    try {
      const buffer = 'file' in source ? await source.file.arrayBuffer() : null;
      const request: PointPreviewRequest = {
        source:
          buffer !== null
            ? { kind: 'buffer', buffer }
            : { kind: 'url', url: (source as { url: string }).url },
        format,
        maxPoints: MAX_PREVIEW_POINTS
      };

      const worker = new Worker(
        new URL('../workers/point-preview.worker.ts', import.meta.url),
        { type: 'module' }
      );
      this.worker = worker;

      worker.onmessage = (event: MessageEvent<PointPreviewResponse>) => {
        if (generation !== this.generation) return;
        const response = event.data;
        worker.terminate();
        if (this.worker === worker) this.worker = null;
        if (!response.ok || !response.positions || response.positions.length === 0) {
          if (response.error) console.warn('Point preview failed:', response.error);
          return;
        }
        this.buildPoints(response.positions, generation);
      };

      worker.onerror = (event) => {
        console.warn('Point preview worker error:', event.message);
        worker.terminate();
        if (this.worker === worker) this.worker = null;
      };

      const transfers = buffer ? [buffer] : [];
      worker.postMessage(request, transfers);
    } catch (error) {
      console.warn('Could not start point preview:', error);
    }
  }

  stop(): void {
    if (!this.points) {
      this.cancelCurrent();
      return;
    }
    this.fadeFrom = (this.points.material as PointsMaterial).opacity;
    this.fadeTo = 0;
    this.fadeElapsed = 0;
    this.fadeDuration = FADE_DURATION;
    this.pendingRemoval = true;
  }

  update(delta: number): void {
    if (!this.points || this.fadeDuration <= 0) return;
    this.fadeElapsed += delta;
    const t = Math.min(1, this.fadeElapsed / this.fadeDuration);
    const material = this.points.material as PointsMaterial;
    material.opacity = this.fadeFrom + (this.fadeTo - this.fadeFrom) * t;
    if (t >= 1) {
      this.fadeDuration = 0;
      if (this.pendingRemoval) {
        this.disposePoints();
      }
    }
  }

  private buildPoints(positions: Float32Array, generation: number): void {
    if (generation !== this.generation) return;
    this.disposePoints();
    const geom = new BufferGeometry();
    geom.setAttribute('position', new BufferAttribute(positions, 3));
    const material = new PointsMaterial({
      size: 0.015,
      sizeAttenuation: true,
      color: 0xd4c5a0,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      blending: AdditiveBlending
    });
    const points = new Points(geom, material);
    points.frustumCulled = false;
    this.scene.add(points);
    this.points = points;

    // fade-in
    this.fadeFrom = 0;
    this.fadeTo = 0.9;
    this.fadeElapsed = 0;
    this.fadeDuration = 0.25;
    this.pendingRemoval = false;
  }

  private cancelCurrent(): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.disposePoints();
  }

  private disposePoints(): void {
    if (!this.points) return;
    this.scene.remove(this.points);
    this.points.geometry.dispose();
    (this.points.material as PointsMaterial).dispose();
    this.points = null;
    this.fadeDuration = 0;
    this.pendingRemoval = false;
  }
}
