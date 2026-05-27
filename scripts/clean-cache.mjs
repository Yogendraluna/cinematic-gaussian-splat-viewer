import fsp from 'node:fs/promises';
import path from 'node:path';
import { SceneCache, formatBytes } from '../server/scene-cache.mjs';
import { createLogger } from '../server/logger.mjs';

/**
 * clean-cache — local cache hygiene utility.
 *
 *   npm run cache:clean                  # sweep temp orphans + report size
 *   npm run cache:clean -- --legacy      # remove pre-refactor nested entries
 *   npm run cache:clean -- --all         # wipe everything except logs/
 *   npm run cache:clean -- --slug <slug> # remove one scene's files
 *
 * Conservative by default — only temp/ is touched unless an explicit flag
 * is passed. Logs/ is never deleted automatically.
 */

const args = process.argv.slice(2);
const flags = parseFlags(args);
const log = createLogger('cache');

const cache = new SceneCache(process.cwd());
await cache.ensureLayout();

const beforeBytes = await cache.totalSize();
log.info(`Cache: ${cache.root}`);
log.info(`Size:  ${formatBytes(beforeBytes)}`);

if (flags.all) {
  await cache.wipeAll();
  log.info('Wiped uploads, processed, metadata, thumbnails, temp.');
} else if (flags.slug) {
  const removed = await cache.removeScene(flags.slug);
  log.info(removed ? `Removed scene: ${flags.slug}` : `No files found for ${flags.slug}`);
} else if (flags.legacy) {
  const removed = await removeLegacyEntries(cache);
  log.info(`Removed ${removed} legacy nested scene folder(s).`);
} else {
  const swept = await cache.cleanOrphanTemp();
  log.info(`Swept ${swept.removed} orphan temp file(s) (${formatBytes(swept.bytesFreed)} freed)`);

  const scenes = await cache.listMetadata();
  log.info(`Cached scenes: ${scenes.length}`);
  for (const scene of scenes) {
    log.detail(`${scene.slug}  ${formatBytes(scene.outputBytes)}  ${scene.uploadedAt}`);
  }
}

const afterBytes = await cache.totalSize();
if (afterBytes !== beforeBytes) {
  log.info(`Reclaimed ${formatBytes(beforeBytes - afterBytes)}`);
}

// -----------------------------------------------------------------------------

async function removeLegacyEntries(cache) {
  const legacy = await cache.detectLegacyEntries();
  for (const folderName of legacy) {
    const dir = path.join(cache.paths.processed, folderName);
    try {
      await fsp.rm(dir, { recursive: true, force: true });
      log.detail(`removed ${folderName}`);
    } catch (error) {
      log.warn(`could not remove ${folderName}: ${error.message}`);
    }
  }
  return legacy.length;
}

function parseFlags(args) {
  const result = { all: false, legacy: false, slug: null };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--all') result.all = true;
    else if (arg === '--legacy') result.legacy = true;
    else if (arg === '--slug') {
      result.slug = args[i + 1] ?? null;
      i += 1;
    }
  }
  return result;
}
