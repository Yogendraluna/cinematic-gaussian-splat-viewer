import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as THREE from 'three';

/**
 * convert-to-ksplat — PLY/SPLAT → KSPLAT optimizer.
 *
 * Invocation:
 *   node scripts/convert-to-ksplat.mjs <input> <output> [--sidecar <path>]
 *
 * If --sidecar is provided, writes a small JSON next to the run with
 * { splatCount, format, compressionLevel, alphaThreshold, shDegree } so
 * the pipeline can fold them into the scene's metadata record.
 *
 * Environment knobs (with defaults):
 *   KSPLAT_COMPRESSION_LEVEL  = 1
 *   KSPLAT_ALPHA_THRESHOLD    = 5
 *   KSPLAT_BLOCK_SIZE         = 5.0
 *   KSPLAT_BUCKET_SIZE        = 256
 *   KSPLAT_SH_DEGREE          = 0
 */

const args = process.argv.slice(2);
const positional = args.filter((a) => !a.startsWith('--'));
const flags = parseFlags(args);

const [inputArg, outputArg = 'public/scenes/scene.ksplat'] = positional;

if (!inputArg) {
  console.error('Usage: npm run convert:ksplat -- <input.ply> <output.ksplat>');
  process.exit(1);
}

const input = path.resolve(inputArg);
const output = path.resolve(outputArg);

if (!fs.existsSync(input)) {
  console.error(`[convert] input not found: ${input}`);
  process.exit(1);
}

fs.mkdirSync(path.dirname(output), { recursive: true });

const moduleBuild = path.resolve('node_modules/@mkkellogg/gaussian-splats-3d/build/gaussian-splats-3d.module.js');
if (!fs.existsSync(moduleBuild)) {
  console.error('[convert] missing GaussianSplats3D build. Run npm install first.');
  process.exit(1);
}

const compressionLevel = Number(process.env.KSPLAT_COMPRESSION_LEVEL ?? 1);
const alphaRemovalThreshold = Number(process.env.KSPLAT_ALPHA_THRESHOLD ?? 5);
const blockSize = Number(process.env.KSPLAT_BLOCK_SIZE ?? 5.0);
const bucketSize = Number(process.env.KSPLAT_BUCKET_SIZE ?? 256);
const shDegree = Number(process.env.KSPLAT_SH_DEGREE ?? 0);
const sectionSize = 0;
const sceneCenter = new THREE.Vector3(0, 0, 0);

log(`input  ${input}`);
log(`output ${output}`);
log(`config compression=${compressionLevel} alphaThreshold=${alphaRemovalThreshold} sh=${shDegree}`);

const startedAt = performance.now();
const GaussianSplats3D = await import(pathToFileURL(moduleBuild).href);
const fileData = fs.readFileSync(input);
const inputPath = input.toLowerCase().trim();
const format = GaussianSplats3D.LoaderUtils.sceneFormatFromPath(inputPath);

let splatBuffer;
let formatLabel;

if (format === GaussianSplats3D.SceneFormat.Ply) {
  formatLabel = 'ply';
  log('parsing PLY...');
  const splatArray = GaussianSplats3D.PlyParser.parseToUncompressedSplatArray(
    fileData.buffer.slice(fileData.byteOffset, fileData.byteOffset + fileData.byteLength),
    shDegree
  );
  const generator = GaussianSplats3D.SplatBufferGenerator.getStandardGenerator(
    alphaRemovalThreshold,
    compressionLevel,
    sectionSize,
    sceneCenter,
    blockSize,
    bucketSize
  );
  splatBuffer = generator.generateFromUncompressedSplatArray(splatArray);
} else if (format === GaussianSplats3D.SceneFormat.Splat) {
  formatLabel = 'splat';
  log('parsing SPLAT...');
  const splatArray = GaussianSplats3D.SplatParser.parseStandardSplatToUncompressedSplatArray(
    fileData.buffer.slice(fileData.byteOffset, fileData.byteOffset + fileData.byteLength)
  );
  const generator = GaussianSplats3D.SplatBufferGenerator.getStandardGenerator(
    alphaRemovalThreshold,
    compressionLevel,
    sectionSize,
    sceneCenter,
    blockSize,
    bucketSize
  );
  splatBuffer = generator.generateFromUncompressedSplatArray(splatArray);
} else {
  console.error('[convert] input must be .ply or .splat for conversion to .ksplat.');
  process.exit(1);
}

const splatCount = readSplatCount(splatBuffer);
log(`splat count ${splatCount?.toLocaleString() ?? 'unknown'}`);

fs.writeFileSync(output, Buffer.from(splatBuffer.bufferData));

if (flags.sidecar) {
  const sidecar = {
    sourceFormat: formatLabel,
    splatCount,
    compressionLevel,
    alphaThreshold: alphaRemovalThreshold,
    blockSize,
    bucketSize,
    shDegree,
    durationMs: Math.round(performance.now() - startedAt)
  };
  fs.writeFileSync(flags.sidecar, `${JSON.stringify(sidecar, null, 2)}\n`, 'utf8');
}

log(`complete (${((performance.now() - startedAt) / 1000).toFixed(1)}s)`);

// -----------------------------------------------------------------------------

function readSplatCount(splatBuffer) {
  if (!splatBuffer) return null;
  // The library exposes splat count via a handful of equivalent accessors
  // depending on version. Try them all; null is acceptable.
  const candidates = [
    splatBuffer.getSplatCount?.(),
    splatBuffer.splatCount,
    splatBuffer.getTotalSplatCount?.(),
    splatBuffer.totalSplatCount
  ];
  for (const value of candidates) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return null;
}

function parseFlags(args) {
  const result = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = args[i + 1];
    if (next && !next.startsWith('--')) {
      result[key] = next;
      i += 1;
    } else {
      result[key] = true;
    }
  }
  return result;
}

function log(message) {
  process.stdout.write(`[convert] ${message}\n`);
}
