import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createLogger } from './logger.mjs';
import { formatBytes } from './scene-cache.mjs';

const log = createLogger('scene');

/**
 * scene-pipeline — the upload → convert → publish flow.
 *
 * Responsibility split:
 *   - SceneCache owns paths, slugs, metadata, and lifecycle.
 *   - This module owns the orchestration: stream upload to temp, spawn the
 *     conversion script, persist metadata, atomically publish to public
 *     locations. Robust under failure — any aborted step cleans its temp
 *     artifacts so the cache never accumulates partials.
 *
 * Public entry: handlePlyUpload(req, cache, options) → response object.
 */

const CONVERTER_SCRIPT = 'scripts/convert-to-ksplat.mjs';
const CONVERTER_NODE_FLAGS = ['--max-old-space-size=8192'];

/**
 * Read and consume a PLY upload, convert to KSPLAT, write metadata, and
 * return a structured response. Cleans up temp artifacts on any failure
 * path so the cache stays tidy.
 */
export async function handlePlyUpload(req, cache, { projectRoot, originalName }) {
  const sanitizedName = sanitizeOriginalName(originalName);
  if (!sanitizedName.toLowerCase().endsWith('.ply')) {
    throw new PipelineError(400, 'Only .ply uploads are accepted for automatic processing.');
  }

  const startedAt = performance.now();
  const slug = await cache.reserveSlug(sanitizedName);
  const tempInputPath = cache.tempPath(`${slug}.ply`);
  const tempOutputPath = cache.tempPath(`${slug}.ksplat`);
  const tempSidecarPath = `${tempOutputPath}.json`;

  const sizeHint = req.headers['content-length']
    ? formatBytes(Number(req.headers['content-length']))
    : 'unknown size';
  log.info(`Upload received: ${sanitizedName} (${sizeHint})`);
  log.detail(`Slug assigned: ${slug}`);

  try {
    // 1. Stream upload to temp. Aborted uploads clean themselves up below.
    await streamToFile(req, tempInputPath);
    const inputBytes = (await fsp.stat(tempInputPath)).size;
    log.detail(`Upload committed to temp (${formatBytes(inputBytes)})`);

    // 2. Run conversion. Temp output + sidecar JSON appear on success.
    await runConversion({
      projectRoot,
      input: tempInputPath,
      output: tempOutputPath,
      sidecar: tempSidecarPath
    });
    const outputBytes = (await fsp.stat(tempOutputPath)).size;
    const sidecar = await readSidecar(tempSidecarPath);
    const durationMs = Math.round(performance.now() - startedAt);
    log.detail(`Conversion complete (${formatBytes(outputBytes)}, ${(durationMs / 1000).toFixed(1)}s)`);

    // 3. Atomically publish to final locations.
    await atomicPublish(tempInputPath, cache.uploadPath(slug));
    await atomicPublish(tempOutputPath, cache.processedPath(slug));
    await fsp.rm(tempSidecarPath, { force: true });

    // 4. Persist metadata.
    const metadata = cache.buildMetadata({
      slug,
      originalName: sanitizedName,
      inputBytes,
      outputBytes,
      splatCount: sidecar?.splatCount ?? null,
      conversion: {
        compressionLevel: sidecar?.compressionLevel ?? null,
        alphaThreshold: sidecar?.alphaThreshold ?? null,
        shDegree: sidecar?.shDegree ?? null,
        durationMs
      }
    });
    await cache.writeMetadata(metadata);

    log.info(`Ready: ${slug} (${formatBytes(outputBytes)})`);

    return {
      slug,
      originalName: sanitizedName,
      inputBytes,
      outputBytes,
      splatCount: metadata.splatCount,
      url: cache.publicUrl(slug),
      metadata
    };
  } catch (error) {
    await cleanupTemp([tempInputPath, tempOutputPath, tempSidecarPath]);
    if (error instanceof PipelineError) throw error;
    log.error(`Pipeline failed for ${slug}: ${error.message}`);
    throw new PipelineError(500, error.message || 'Scene processing failed.');
  }
}

// -----------------------------------------------------------------------------
// Conversion process
// -----------------------------------------------------------------------------

function runConversion({ projectRoot, input, output, sidecar }) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        ...CONVERTER_NODE_FLAGS,
        path.join(projectRoot, CONVERTER_SCRIPT),
        input,
        output,
        '--sidecar',
        sidecar
      ],
      {
        cwd: projectRoot,
        stdio: ['ignore', 'inherit', 'inherit'],
        env: {
          ...process.env,
          KSPLAT_COMPRESSION_LEVEL: process.env.KSPLAT_COMPRESSION_LEVEL ?? '1',
          KSPLAT_ALPHA_THRESHOLD: process.env.KSPLAT_ALPHA_THRESHOLD ?? '5',
          KSPLAT_SH_DEGREE: process.env.KSPLAT_SH_DEGREE ?? '0'
        }
      }
    );

    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`KSPLAT conversion failed (exit code ${code}).`));
    });
  });
}

async function readSidecar(sidecarPath) {
  try {
    const raw = await fsp.readFile(sidecarPath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// -----------------------------------------------------------------------------
// Filesystem primitives
// -----------------------------------------------------------------------------

function streamToFile(req, filePath) {
  return new Promise((resolve, reject) => {
    const writeStream = fs.createWriteStream(filePath);
    req.pipe(writeStream);
    req.on('error', (error) => {
      writeStream.destroy();
      reject(error);
    });
    writeStream.on('error', reject);
    writeStream.on('finish', resolve);
  });
}

/**
 * Move a temp file to its final location. Uses rename when possible
 * (atomic on same volume); falls back to copy+unlink across volumes.
 */
async function atomicPublish(tempPath, finalPath) {
  await fsp.mkdir(path.dirname(finalPath), { recursive: true });
  try {
    await fsp.rename(tempPath, finalPath);
  } catch (error) {
    if (error.code === 'EXDEV') {
      await fsp.copyFile(tempPath, finalPath);
      await fsp.rm(tempPath, { force: true });
    } else {
      throw error;
    }
  }
}

async function cleanupTemp(paths) {
  for (const target of paths) {
    try {
      await fsp.rm(target, { force: true });
    } catch {
      /* best-effort */
    }
  }
}

function sanitizeOriginalName(name) {
  const fallback = 'scene.ply';
  if (!name) return fallback;
  // Preserve readable casing for display, but strip path components and
  // unsafe characters before the slugifier sees it.
  const base = path.basename(name);
  return base.replace(/[^A-Za-z0-9._\- ]/g, '_') || fallback;
}

// -----------------------------------------------------------------------------
// Error class — lets routes pick a status code without sniffing strings.
// -----------------------------------------------------------------------------

export class PipelineError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.name = 'PipelineError';
    this.statusCode = statusCode;
  }
}
