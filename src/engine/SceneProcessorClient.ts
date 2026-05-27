/**
 * Response shape returned by POST /api/process-ply.
 *
 * `slug` is the new public-facing scene identifier; `url` is the cinematic
 * production-style URL ("/scenes/<slug>.ksplat"). `metadata` mirrors the
 * sidecar JSON the server writes — kept on the client so future scene-
 * library features can render it without a second request.
 */
export interface ProcessedSceneResult {
  slug: string;
  originalName: string;
  inputBytes: number;
  outputBytes: number;
  splatCount: number | null;
  url: string;
  metadata: ProcessedSceneMetadata;
}

export interface ProcessedSceneMetadata {
  slug: string;
  originalName: string;
  format: 'ksplat';
  status: 'ready';
  uploadedAt: string;
  inputBytes: number;
  outputBytes: number;
  splatCount: number | null;
  conversion: {
    compressionLevel: number | null;
    alphaThreshold: number | null;
    shDegree: number | null;
    durationMs: number;
  } | null;
  paths: {
    upload: string;
    processed: string;
    thumbnail: string | null;
    metadata: string;
  };
}

interface ProcessErrorResult {
  error?: string;
}

export class SceneProcessorClient {
  processPly(file: File, onProgress: (percent: number, label: string) => void): Promise<ProcessedSceneResult> {
    return new Promise((resolve, reject) => {
      const request = new XMLHttpRequest();
      const endpoint = `/api/process-ply?filename=${encodeURIComponent(file.name)}`;
      const sizeMb = (file.size / (1024 * 1024)).toFixed(1);
      const uploadLabel = `Step 1/3 — Uploading PLY (${sizeMb} MB)`;

      request.open('POST', endpoint);
      request.responseType = 'json';
      request.setRequestHeader('Content-Type', 'application/octet-stream');

      let conversionTimer: number | null = null;
      let conversionStart = 0;

      const startConversionPulse = (): void => {
        if (conversionTimer !== null) return;
        conversionStart = performance.now();
        const tick = (): void => {
          const seconds = (performance.now() - conversionStart) / 1000;
          const asymptotic = 100 * (1 - Math.exp(-seconds / 30));
          onProgress(Math.min(95, asymptotic), `Step 2/3 — Converting to KSPLAT (${Math.floor(seconds)}s)`);
        };
        tick();
        conversionTimer = window.setInterval(tick, 500);
      };

      const stopConversionPulse = (): void => {
        if (conversionTimer !== null) {
          window.clearInterval(conversionTimer);
          conversionTimer = null;
        }
      };

      request.upload.onprogress = (event) => {
        if (!event.lengthComputable) {
          onProgress(10, uploadLabel);
          return;
        }
        onProgress((event.loaded / event.total) * 100, uploadLabel);
      };

      request.upload.onloadend = () => {
        onProgress(100, uploadLabel);
        startConversionPulse();
      };

      request.onload = () => {
        stopConversionPulse();
        const response = request.response as ProcessedSceneResult | ProcessErrorResult | null;

        if (request.status >= 200 && request.status < 300 && response && 'url' in response) {
          onProgress(100, 'Step 2/3 — Conversion complete');
          resolve(response);
          return;
        }

        const errorResponse = response as ProcessErrorResult | null;
        reject(new Error(errorResponse?.error ?? `Processing failed with HTTP ${request.status}.`));
      };

      request.onerror = () => {
        stopConversionPulse();
        reject(new Error('Could not reach the local processing server.'));
      };
      request.onabort = () => {
        stopConversionPulse();
        reject(new Error('PLY processing was cancelled.'));
      };

      onProgress(0, uploadLabel);
      request.send(file);
    });
  }
}
