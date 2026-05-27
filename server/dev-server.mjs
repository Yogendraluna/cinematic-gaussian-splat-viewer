import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import { createLogger, attachFile } from './logger.mjs';
import { SceneCache, formatBytes } from './scene-cache.mjs';
import { handlePlyUpload, PipelineError } from './scene-pipeline.mjs';

/**
 * dev-server — thin HTTP entry over Vite's middleware mode.
 *
 * The interesting work lives in scene-cache + scene-pipeline. This file is
 * routing + lifecycle: bring up the cache, dispatch a handful of API
 * routes, and hand everything else to Vite.
 *
 *   POST  /api/process-ply?filename=...   → upload + convert PLY
 *   GET   /api/scenes                     → list cached scenes (metadata)
 *   GET   /api/scenes/:slug               → single scene metadata
 *   GET   /scenes/:slug.ksplat            → serve processed scene
 *   GET   /processed/:legacy/scene.ksplat → legacy URL (pre-refactor cache)
 *   *                                     → Vite middleware
 */

const projectRoot = process.cwd();
const host = '127.0.0.1';
const port = Number(process.env.PORT ?? 5173);

const cache = new SceneCache(projectRoot);
await cache.ensureLayout();
attachFile(path.join(cache.paths.logs, 'server.log'));

const log = createLogger('server');

// Startup hygiene — clean up temp leftovers from crashed/aborted uploads.
{
  const swept = await cache.cleanOrphanTemp();
  if (swept.removed > 0) {
    log.info(`Swept ${swept.removed} orphan temp file(s) (${formatBytes(swept.bytesFreed)} freed)`);
  }
  const legacy = await cache.detectLegacyEntries();
  if (legacy.length > 0) {
    log.warn(
      `Detected ${legacy.length} legacy cache entr${legacy.length === 1 ? 'y' : 'ies'} ` +
      `from pre-refactor layout. They remain accessible via /processed/<id>/scene.ksplat. ` +
      `Run \`npm run cache:clean -- --legacy\` to retire them.`
    );
  }
}

const vite = await createViteServer({
  root: projectRoot,
  server: { middlewareMode: true, hmr: { server: null } },
  appType: 'spa'
});

const server = http.createServer(async (req, res) => {
  try {
    if (!req.url) {
      sendJson(res, 400, { error: 'Missing request URL.' });
      return;
    }

    const url = new URL(req.url, `http://${host}:${port}`);
    const route = await dispatch(req, res, url);
    if (route === 'unhandled') vite.middlewares(req, res);
  } catch (error) {
    handleError(res, error);
  }
});

server.listen(port, host, () => {
  log.info(`Local:   http://${host}:${port}/`);
  log.info(`Cache:   ${cache.root}`);
  log.info('PLY uploads convert through POST /api/process-ply');
});

// -----------------------------------------------------------------------------
// Route dispatch
// -----------------------------------------------------------------------------

async function dispatch(req, res, url) {
  // POST /api/process-ply
  if (req.method === 'POST' && url.pathname === '/api/process-ply') {
    await routeProcessPly(req, res, url);
    return 'handled';
  }

  // GET /api/scenes — list
  if (req.method === 'GET' && url.pathname === '/api/scenes') {
    await routeListScenes(res);
    return 'handled';
  }

  // GET /api/scenes/:slug — one
  if (req.method === 'GET' && url.pathname.startsWith('/api/scenes/')) {
    await routeGetScene(res, url.pathname.slice('/api/scenes/'.length));
    return 'handled';
  }

  // GET /scenes/:slug.ksplat — production-style scene URL
  if (req.method === 'GET' && url.pathname.startsWith('/scenes/') && url.pathname.endsWith('.ksplat')) {
    const handled = await routeServeProcessed(res, url.pathname);
    if (handled) return 'handled';
  }

  // GET /processed/<legacy-id>/scene.ksplat — backward compatibility
  if (req.method === 'GET' && url.pathname.startsWith('/processed/')) {
    const handled = await routeServeLegacy(res, url.pathname);
    if (handled) return 'handled';
  }

  return 'unhandled';
}

// -----------------------------------------------------------------------------
// Route handlers
// -----------------------------------------------------------------------------

async function routeProcessPly(req, res, url) {
  try {
    const result = await handlePlyUpload(req, cache, {
      projectRoot,
      originalName: url.searchParams.get('filename') ?? 'scene.ply'
    });
    sendJson(res, 200, result);
  } catch (error) {
    if (error instanceof PipelineError) {
      sendJson(res, error.statusCode, { error: error.message });
      return;
    }
    throw error;
  }
}

async function routeListScenes(res) {
  const scenes = await cache.listMetadata();
  sendJson(res, 200, {
    count: scenes.length,
    totalBytes: await cache.totalSize(),
    scenes
  });
}

async function routeGetScene(res, slug) {
  if (!slug) {
    sendJson(res, 400, { error: 'Missing slug.' });
    return;
  }
  const metadata = await cache.readMetadata(slug);
  if (!metadata) {
    sendJson(res, 404, { error: 'Scene not found.' });
    return;
  }
  sendJson(res, 200, metadata);
}

async function routeServeProcessed(res, pathname) {
  // /scenes/<slug>.ksplat
  const slug = pathname.slice('/scenes/'.length).replace(/\.ksplat$/, '');
  const resolved = cache.resolvePublicSlug(slug);
  if (!resolved) return false;
  return streamFile(res, resolved);
}

async function routeServeLegacy(res, pathname) {
  // /processed/<legacy-id>/scene.ksplat — pre-refactor layout, served as-is.
  const relative = decodeURIComponent(pathname.replace('/processed/', ''));
  const processedRoot = cache.paths.processed;
  const resolved = path.resolve(processedRoot, relative);
  if (!resolved.startsWith(path.resolve(processedRoot))) {
    sendJson(res, 403, { error: 'Forbidden path.' });
    return true;
  }
  return streamFile(res, resolved);
}

// -----------------------------------------------------------------------------
// Response helpers
// -----------------------------------------------------------------------------

async function streamFile(res, filePath) {
  let stat;
  try {
    stat = await fs.promises.stat(filePath);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;

  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(stat.size),
    'Cache-Control': 'public, max-age=31536000, immutable',
    'Cross-Origin-Resource-Policy': 'same-origin'
  });
  fs.createReadStream(filePath).pipe(res);
  return true;
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(payload));
}

function handleError(res, error) {
  log.error(error instanceof Error ? error.message : String(error));
  if (res.headersSent) return;
  if (error instanceof PipelineError) {
    sendJson(res, error.statusCode, { error: error.message });
    return;
  }
  sendJson(res, 500, { error: error instanceof Error ? error.message : 'Internal server error.' });
}
