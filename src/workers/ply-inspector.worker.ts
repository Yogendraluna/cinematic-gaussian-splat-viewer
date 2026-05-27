export interface PlyInspectorRequest {
  file: File;
}

export interface PlyInspectorResponse {
  ok: boolean;
  fileName: string;
  fileSizeMB: number;
  format?: string;
  vertexCount?: number;
  propertyCount?: number;
  headerBytes?: number;
  warning?: string;
  error?: string;
}

const HEADER_SCAN_LIMIT = 1024 * 1024 * 4;

self.onmessage = async (event: MessageEvent<PlyInspectorRequest>) => {
  const file = event.data.file;

  try {
    const head = await file.slice(0, Math.min(file.size, HEADER_SCAN_LIMIT)).arrayBuffer();
    const text = new TextDecoder('utf-8').decode(head);
    const endIndex = text.indexOf('end_header');

    if (!text.startsWith('ply') || endIndex === -1) {
      post({ ok: false, fileName: file.name, fileSizeMB: toMB(file.size), error: 'File does not look like a valid Gaussian Splat PLY.' });
      return;
    }

    const header = text.slice(0, endIndex);
    const lines = header.split(/\r?\n/);
    const format = lines.find((line) => line.startsWith('format '))?.replace('format ', '').trim();
    const vertexLine = lines.find((line) => line.startsWith('element vertex '));
    const vertexCount = vertexLine ? Number(vertexLine.split(/\s+/)[2]) : undefined;
    const propertyCount = lines.filter((line) => line.startsWith('property ')).length;

    let warning: string | undefined;
    if (file.size > 350 * 1024 * 1024) {
      warning = 'Large PLY detected. Convert to KSPLAT for faster startup and steadier memory use.';
    }

    post({
      ok: true,
      fileName: file.name,
      fileSizeMB: toMB(file.size),
      format,
      vertexCount,
      propertyCount,
      headerBytes: endIndex + 'end_header'.length,
      warning
    });
  } catch (error) {
    post({
      ok: false,
      fileName: file.name,
      fileSizeMB: toMB(file.size),
      error: error instanceof Error ? error.message : String(error)
    });
  }
};

function post(response: PlyInspectorResponse): void {
  self.postMessage(response);
}

function toMB(bytes: number): number {
  return Math.round((bytes / 1048576) * 10) / 10;
}
