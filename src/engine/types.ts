import type { QualityPresetName } from './Quality';

export interface AppEvents {
  progress: { percent: number; label: string };
  error: { message: string };
  fps: { fps: number };
  memory: { label: string };
  splats: { label: string };
  quality: { quality: QualityPresetName };
  speed: { speed: number };
  orbit: { enabled: boolean };
  timer: { elapsed: string };
  status: { scene: string; quality: string; speed: string };
}
