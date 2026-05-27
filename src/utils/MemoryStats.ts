export interface MemoryStatsSnapshot {
  usedMB?: number;
  totalMB?: number;
  heapLimitMB?: number;
  label: string;
}

type PerformanceWithMemory = Performance & {
  memory?: {
    usedJSHeapSize: number;
    totalJSHeapSize: number;
    jsHeapSizeLimit: number;
  };
};

export function getMemoryStats(): MemoryStatsSnapshot {
  const memory = (performance as PerformanceWithMemory).memory;

  if (!memory) {
    return { label: 'MEM —' };
  }

  const usedMB = Math.round(memory.usedJSHeapSize / 1048576);
  const totalMB = Math.round(memory.totalJSHeapSize / 1048576);
  const heapLimitMB = Math.round(memory.jsHeapSizeLimit / 1048576);

  return {
    usedMB,
    totalMB,
    heapLimitMB,
    label: `MEM ${usedMB}M`
  };
}
