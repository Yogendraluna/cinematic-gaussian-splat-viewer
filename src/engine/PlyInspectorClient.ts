import type { PlyInspectorResponse } from '../workers/ply-inspector.worker';

export class PlyInspectorClient {
  inspect(file: File): Promise<PlyInspectorResponse> {
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL('../workers/ply-inspector.worker.ts', import.meta.url), { type: 'module' });

      worker.onmessage = (event: MessageEvent<PlyInspectorResponse>) => {
        worker.terminate();
        resolve(event.data);
      };

      worker.onerror = (event) => {
        worker.terminate();
        reject(new Error(event.message));
      };

      worker.postMessage({ file });
    });
  }
}
