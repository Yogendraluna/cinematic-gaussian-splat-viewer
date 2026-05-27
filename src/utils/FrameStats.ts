export interface FrameStatsSnapshot {
  fps: number;
  frameMs: number;
}

export class FrameStats {
  private frameCount = 0;
  private lastSample = performance.now();
  private lastFrame = performance.now();
  private fps = 0;
  private frameMs = 0;

  tick(now = performance.now()): FrameStatsSnapshot | null {
    this.frameMs = now - this.lastFrame;
    this.lastFrame = now;
    this.frameCount += 1;

    const elapsed = now - this.lastSample;
    if (elapsed < 500) return null;

    this.fps = Math.round((this.frameCount * 1000) / elapsed);
    this.frameCount = 0;
    this.lastSample = now;

    return {
      fps: this.fps,
      frameMs: this.frameMs
    };
  }
}
