export interface BrowserSupportReport {
  webgl2: boolean;
  crossOriginIsolated: boolean;
  sharedArrayBuffer: boolean;
  hardwareConcurrency: number;
  deviceMemory?: number;
  userAgent: string;
  problems: string[];
}

export function getBrowserSupportReport(): BrowserSupportReport {
  const canvas = document.createElement('canvas');
  const webgl2 = Boolean(canvas.getContext('webgl2'));
  const sharedArrayBuffer = typeof SharedArrayBuffer !== 'undefined';
  const deviceMemory = 'deviceMemory' in navigator ? Number((navigator as Navigator & { deviceMemory?: number }).deviceMemory) : undefined;

  const problems: string[] = [];
  if (!webgl2) problems.push('WebGL2 is unavailable. Update GPU drivers or use current Chrome/Edge.');
  if (!crossOriginIsolated) problems.push('SharedArrayBuffer is not enabled. Vite must serve COOP/COEP headers.');
  if (!sharedArrayBuffer) problems.push('SharedArrayBuffer is unavailable. Large-scene sorting will be slower or fail.');

  return {
    webgl2,
    crossOriginIsolated,
    sharedArrayBuffer,
    hardwareConcurrency: navigator.hardwareConcurrency || 1,
    deviceMemory,
    userAgent: navigator.userAgent,
    problems
  };
}
