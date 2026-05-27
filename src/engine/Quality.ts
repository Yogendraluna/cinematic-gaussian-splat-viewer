export type QualityPresetName = 'ultra' | 'high' | 'balanced' | 'performance';

export interface QualityPreset {
  name: QualityPresetName;
  pixelRatio: number;
  antialiasSplats: boolean;
  focalAdjustment: number;
  splatAlphaRemovalThreshold: number;
  splatScale: number;
  toneMappingExposure: number;
}

export const QUALITY_PRESETS: Record<QualityPresetName, QualityPreset> = {
  ultra: {
    name: 'ultra',
    pixelRatio: 1.5,
    antialiasSplats: true,
    focalAdjustment: 1.0,
    splatAlphaRemovalThreshold: 1,
    splatScale: 1.0,
    toneMappingExposure: 1.25
  },
  high: {
    name: 'high',
    pixelRatio: 1.0,
    antialiasSplats: true,
    focalAdjustment: 1.0,
    splatAlphaRemovalThreshold: 4,
    splatScale: 1.0,
    toneMappingExposure: 1.15
  },
  balanced: {
    name: 'balanced',
    pixelRatio: 0.75,
    antialiasSplats: false,
    focalAdjustment: 0.90,
    splatAlphaRemovalThreshold: 10,
    splatScale: 0.90,
    toneMappingExposure: 1.05
  },
  performance: {
    name: 'performance',
    pixelRatio: 0.5,
    antialiasSplats: false,
    focalAdjustment: 0.75,
    splatAlphaRemovalThreshold: 20,
    splatScale: 0.75,
    toneMappingExposure: 0.95
  }
};
