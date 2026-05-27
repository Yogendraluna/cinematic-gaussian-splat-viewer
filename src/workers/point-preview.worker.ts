import * as GaussianSplats3D from '@mkkellogg/gaussian-splats-3d';

export type PointPreviewFormat = 'ply' | 'splat' | 'ksplat' | 'spz';

export interface PointPreviewRequest {
  source: { kind: 'url'; url: string } | { kind: 'buffer'; buffer: ArrayBuffer };
  format: PointPreviewFormat;
  maxPoints: number;
}

export interface PointPreviewResponse {
  ok: boolean;
  positions?: Float32Array;
  total?: number;
  sampled?: number;
  error?: string;
}

self.onmessage = async (event: MessageEvent<PointPreviewRequest>) => {
  const { source, format, maxPoints } = event.data;
  try {
    const buffer = source.kind === 'url' ? await fetchBuffer(source.url) : source.buffer;
    const positions = await extractPositions(buffer, format, maxPoints);
    post({ ok: true, positions: positions.array, total: positions.total, sampled: positions.sampled }, [positions.array.buffer]);
  } catch (error) {
    post({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
};

async function fetchBuffer(url: string): Promise<ArrayBuffer> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Failed to fetch ${url}: ${response.status}`);
  return response.arrayBuffer();
}

async function extractPositions(
  buffer: ArrayBuffer,
  format: PointPreviewFormat,
  maxPoints: number
): Promise<{ array: Float32Array; total: number; sampled: number }> {
  if (format === 'ply') return extractFromPly(buffer, maxPoints);
  if (format === 'splat') return extractFromSplat(buffer, maxPoints);
  if (format === 'ksplat') return await extractFromKsplat(buffer, maxPoints);
  if (format === 'spz') return await extractFromKsplat(buffer, maxPoints);
  throw new Error(`Unsupported preview format: ${format}`);
}

function extractFromPly(buffer: ArrayBuffer, maxPoints: number) {
  const splatArray: any = (GaussianSplats3D as any).PlyParser.parseToUncompressedSplatArray(buffer, 0);
  const total: number = splatArray.splatCount ?? splatArray.splats?.length ?? 0;
  const stride = Math.max(1, Math.floor(total / maxPoints));
  const sampled = Math.ceil(total / stride);
  const array = new Float32Array(sampled * 3);
  let outIdx = 0;
  for (let i = 0; i < total; i += stride) {
    const splat = splatArray.splats[i];
    if (!splat) continue;
    array[outIdx * 3] = splat[0];
    array[outIdx * 3 + 1] = splat[1];
    array[outIdx * 3 + 2] = splat[2];
    outIdx += 1;
    if (outIdx >= sampled) break;
  }
  return { array: array.subarray(0, outIdx * 3) as Float32Array, total, sampled: outIdx };
}

function extractFromSplat(buffer: ArrayBuffer, maxPoints: number) {
  const splatArray: any = (GaussianSplats3D as any).SplatParser.parseStandardSplatToUncompressedSplatArray(buffer);
  const total: number = splatArray.splatCount ?? splatArray.splats?.length ?? 0;
  const stride = Math.max(1, Math.floor(total / maxPoints));
  const sampled = Math.ceil(total / stride);
  const array = new Float32Array(sampled * 3);
  let outIdx = 0;
  for (let i = 0; i < total; i += stride) {
    const splat = splatArray.splats[i];
    if (!splat) continue;
    array[outIdx * 3] = splat[0];
    array[outIdx * 3 + 1] = splat[1];
    array[outIdx * 3 + 2] = splat[2];
    outIdx += 1;
    if (outIdx >= sampled) break;
  }
  return { array: array.subarray(0, outIdx * 3) as Float32Array, total, sampled: outIdx };
}

async function extractFromKsplat(buffer: ArrayBuffer, maxPoints: number) {
  const splatBuffer: any = await (GaussianSplats3D as any).KSplatLoader.loadFromFileData(buffer);
  const total: number = splatBuffer.getSplatCount?.() ?? 0;
  const stride = Math.max(1, Math.floor(total / maxPoints));
  const sampled = Math.ceil(total / stride);
  const array = new Float32Array(sampled * 3);
  const out: { x?: number; y?: number; z?: number } = {};
  let outIdx = 0;
  for (let i = 0; i < total; i += stride) {
    splatBuffer.getSplatCenter(i, out, false);
    array[outIdx * 3] = out.x ?? 0;
    array[outIdx * 3 + 1] = out.y ?? 0;
    array[outIdx * 3 + 2] = out.z ?? 0;
    outIdx += 1;
    if (outIdx >= sampled) break;
  }
  return { array: array.subarray(0, outIdx * 3) as Float32Array, total, sampled: outIdx };
}

function post(response: PointPreviewResponse, transfer: Transferable[] = []): void {
  (self as unknown as Worker).postMessage(response, transfer);
}
