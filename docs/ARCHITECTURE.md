# Architecture

A module-by-module reference. Pair this with `README.md` (which covers the user-facing surface) and the code itself (which is the source of truth).

The viewer is structured around four collaborating layers:

```
┌─────────────────────────────────────────────────────────────────┐
│  index.html  ↔  UIController  ↔  EventBus  ↔  ViewerApp         │
│                                                ↓                │
│                                       RendererSystem            │
│                                       SplatRenderer             │
│                                       AtmosphereSystem          │
│                                       CinematicCameraController │
└─────────────────────────────────────────────────────────────────┘
                                                ↓
                          (HTTP)
                                                ↓
┌─────────────────────────────────────────────────────────────────┐
│  dev-server.mjs  →  scene-pipeline.mjs  →  scene-cache.mjs      │
│                  ↘  logger.mjs                                  │
│                                                                 │
│  scripts/convert-to-ksplat.mjs   ←─ spawn ─                     │
└─────────────────────────────────────────────────────────────────┘
```

The browser side is event-driven and selector-based. The server side is pure HTTP + filesystem; no database, no shared state, no caching beyond the on-disk `.scene-cache/`.

---

## Browser

### `src/engine/ViewerApp.ts`

Top-level orchestrator. Owns the EventBus, constructs every other engine module, drives the animation loop, and handles user actions:

- Auto-boots `/scenes/scene.ksplat` 220 ms after start.
- Drives cinematic transitions (`is-fading` / `is-revealed` body classes) around scene loads and quality switches.
- Pauses `AtmosphereSystem` exposure adaptation during transitions so reveals stay clean.
- Translates UI actions (`setSpeed`, `setQuality`, `toggleOrbit`, `setVignette`, ...) into engine calls.

### `src/engine/RendererSystem.ts`

Owns the WebGL renderer, scene, camera, and the post-process composer chain:

```
RenderPass → ColorGradePass → VignettePass → AtmosphereCapturePass → OutputPass
```

Constructs `AtmosphereSystem` and wires its uniform refs onto `ColorGradePass`. `applyQuality()` reapplies pixel ratio + exposure on preset change.

### `src/engine/SplatRenderer.ts`

Wraps `@mkkellogg/gaussian-splats-3d`'s `DropInViewer`. Reuses the viewer across loads where possible — only rebuilds when antialiasing or focal-adjustment settings change. Calls `removeSplatScenes([...])` + `addSplatScene(...)` for clean replacement otherwise.

Exposes `pickWorldPoint(camera, ndcX, ndcY)` — picks the world-space position of the splat closest to a screen-space click via splat-center projection (no depth buffer needed, browser-uniform behavior).

Fires `onSceneLoaded` after every successful load so `AtmosphereSystem` can patch the splat material with fog uniforms.

### `src/engine/AtmosphereSystem.ts`

Three coordinated threads:

1. **Splat material patcher.** String-replaces the splat `ShaderMaterial`'s vertex/fragment to add a `vSplatViewZ` view-space depth varying and apply exp² fog + distance contrast falloff. Idempotent via `WeakSet`. Uniforms shared by reference across all patched materials.
2. **Color-grade extensions.** Drives `uSunWarm`, `uSunCool`, `uSunCenter`, `uSunStrength`, `uShadowLift`, and `uToeShoulder` onto `ColorGradePass` so atmosphere mood folds into the existing pass (no new fullscreen pass added).
3. **Exposure adaptation.** `AtmosphereCapturePass` (`needsSwap=false`) samples the post output into a 1×1 RT every 12 frames via a 16-tap stratified luminance shader. `readRenderTargetPixels` reads back a single pixel. Exposure target is bounded to ±6% around the preset base. Smoothing is framerate-independent.

### `src/engine/ColorGradeShader.ts`

Single grading pass. Per fragment, in order:

1. Soft highlight shoulder above 0.84 (paired with Tone Mapping toggle).
2. Linear-space contrast + lift (gated by `uGradeEnabled` from the Contrast toggle).
3. Adaptive shadow lift — only `luma < 0.10`, capped 1.5%.
4. Directional sun mood — soft radial warm/cool 2D gradient.
5. Saturation around perceptual luma.

### `src/engine/VignetteShader.ts`

Soft cinematic framing. Tighter smoothstep `(0.22, 0.92)` with `pow(.., 1.35)` shoulder. Corners drift 12% toward a warm-shadow tint instead of pure black.

### `src/engine/CinematicPostProcess.ts`

Facade over the renderer + post chain. Three setters surfaced to UI:

- `setVignetteEnabled(b)` — toggles the `VignettePass.enabled` flag.
- `setToneMappingEnabled(b)` — toggles ACES and paired soft-shoulder uniform.
- `setContrastEnabled(b)` — toggles the `uGradeEnabled` uniform (keeps atmosphere parts live).

### `src/engine/Quality.ts`

Single source of truth for quality presets (Ultra / High / Balanced / Performance). All bloom, AO, DoF, post-FX values live here or in the post-process chain. No scattered magic numbers.

### `src/engine/SceneProcessorClient.ts`

XHR uploader for PLY → server conversion. Emits three-stage progress: Uploading → Converting (asymptotic pulse) → Loading. Returns a `ProcessedSceneResult` with slug, metadata, and the curated public URL.

### `src/engine/PlyInspectorClient.ts` + `src/workers/ply-inspector.worker.ts`

PLY header sniffer. Validates structure and warns on very large files before the upload begins.

### `src/engine/PointCloudPreview.ts` + `src/workers/point-preview.worker.ts`

`THREE.Points` preview during PLY upload — parses splat positions directly from the PLY so the user sees structure immediately while conversion runs.

### `src/camera/CinematicCameraController.ts`

FPS + orbit camera with 22 tunable knobs:

- Asymmetric accel/decel + drag, deadzone snap.
- Sprint factor `0↔1`, FOV breathes `65° → 70°`.
- Two-stage rotation: input low-pass + rotational inertia (slerp on `dampedQ`).
- Sub-perceptible handheld drift.
- Orbit mode with auto-turntable rotation; LMB picks pivot via splat-center projection.
- `setOnOrbitChanged(callback)` so both `O` key and button click flow through one path.

All hot paths are allocation-free.

### `src/ui/UIController.ts`

Selector-based DOM controller. Subscribes to `EventBus<AppEvents>`, writes the DOM. No direct cross-module DOM writes from engine code.

Owns the staged loading log engine:

- Six monotonic stages (`INITIALIZING RENDER PIPELINE → ... → FINALIZING SCENE`).
- 110 ms walker ticks even on fast loads.
- `hideLoading` lets the walker finish remaining stages before fade-out.
- Minimum loading panel visible 1200 ms.

### `src/utils/`

- `EventBus.ts` — minimal typed pub/sub.
- `FrameStats.ts` — FPS smoothing.
- `MemoryStats.ts` — JS heap reporting where available.
- `BrowserSupport.ts` — WebGL2 + worker capability detection.

---

## Server

### `server/dev-server.mjs`

Thin HTTP entry. Wraps Vite middleware, dispatches routes, starts the cache:

- `POST /api/process-ply?filename=...` — upload + convert
- `GET /api/scenes` — list cached scene metadata
- `GET /api/scenes/:slug` — one scene's metadata
- `GET /scenes/:slug.ksplat` — serve processed scene
- `GET /processed/<legacy>/scene.ksplat` — backward-compat for pre-refactor cache
- everything else → Vite middleware

Runs `cache.cleanOrphanTemp()` and `cache.detectLegacyEntries()` on startup.

### `server/scene-cache.mjs`

`SceneCache` class. Sole source of truth for the cache:

- Layout: `uploads/ processed/ metadata/ thumbnails/ temp/ logs/`
- Slug generation (NFKD normalize, strip diacritics, collapse non-alphanumerics).
- Collision-safe revisioning (`foo`, `foo-2`, `foo-3`).
- Path helpers + traversal protection.
- Metadata I/O (`buildMetadata`, `writeMetadata`, `readMetadata`, `listMetadata`).
- Lifecycle (`cleanOrphanTemp`, `removeScene`, `wipeAll`, `detectLegacyEntries`).

Pure I/O — no HTTP, no spawning, no rendering.

### `server/scene-pipeline.mjs`

`handlePlyUpload(req, cache, options)` — the full flow:

1. Reserve a slug.
2. Stream upload to `temp/{stamp}-{slug}.ply`.
3. Spawn `convert-to-ksplat.mjs` with `--sidecar` → temp KSPLAT + sidecar JSON.
4. Atomic publish: `rename` temps to final locations (cross-volume `EXDEV` fallback to copy+unlink).
5. Write `metadata/{slug}.json` from the sidecar.
6. Return structured response.

Any failure triggers `cleanupTemp` so partials never accumulate. `PipelineError(statusCode, message)` lets routes pick HTTP codes without string sniffing.

### `server/logger.mjs`

Named-scope timestamped logger. `[14:30:29] [scope ] message`. Mirrors lines to `.scene-cache/logs/server.log` via `attachFile(path)`.

---

## Scripts

### `scripts/convert-to-ksplat.mjs`

PLY / SPLAT → KSPLAT optimizer. Reads env knobs (`KSPLAT_COMPRESSION_LEVEL`, `KSPLAT_ALPHA_THRESHOLD`, `KSPLAT_SH_DEGREE`, ...) for tuning. With `--sidecar <path>` writes a small JSON `{splatCount, sourceFormat, compressionLevel, durationMs, ...}` next to the run so the pipeline can fold the result into metadata.

### `scripts/clean-cache.mjs`

Cache hygiene CLI:

```
npm run cache:clean                 # default — sweep temp orphans, list scenes
npm run cache:clean -- --legacy     # remove pre-refactor nested entries
npm run cache:clean -- --slug NAME  # remove one scene's files
npm run cache:clean -- --all        # wipe everything except logs
```

---

## Cache layout (generated at runtime)

```
.scene-cache/
├── uploads/                       — original PLYs (one per slug)
├── processed/                     — optimized KSPLATs
├── metadata/                      — per-scene JSON sidecars
├── thumbnails/                    — reserved for future
├── temp/                          — in-flight uploads
└── logs/
    └── server.log
```

Per-scene metadata schema:

```json
{
  "slug": "venetian-cathedral",
  "originalName": "Venetian Cathedral.PLY",
  "format": "ksplat",
  "status": "ready",
  "uploadedAt": "2026-05-27T14:23:14.123Z",
  "inputBytes": 124857600,
  "outputBytes": 14336000,
  "splatCount": 1247389,
  "conversion": {
    "compressionLevel": 1,
    "alphaThreshold": 5,
    "shDegree": 0,
    "durationMs": 18540
  },
  "paths": {
    "upload": "uploads/venetian-cathedral.ply",
    "processed": "processed/venetian-cathedral.ksplat",
    "thumbnail": null,
    "metadata": "metadata/venetian-cathedral.json"
  }
}
```

---

## Event contract

```typescript
interface AppEvents {
  progress: { percent: number; label: string };
  error:    { message: string };
  fps:      { fps: number };
  memory:   { label: string };
  splats:   { label: string };
  quality:  { quality: QualityPresetName };
  speed:    { speed: number };
  orbit:    { enabled: boolean };
  timer:    { elapsed: string };
  status:   { scene: string; quality: string; speed: string };
}
```

`ViewerApp` is the only emitter. `UIController` is the only subscriber. New cross-module UI updates extend this map.

---

## DOM selector contract

Stable IDs that bind `index.html` ↔ `UIController`:

```
#viewport       #scene-veil        #hud-menu
#fps-stat       #memory-stat       #splat-stat
#progress-bar   #load-log
#speed-slider   #speed-label
#quality-select #scene-path        #scene-filename
#file-input     #file-picker       #load-path
#orbit-toggle   #frame-button      #fullscreen-button
#toggle-vignette #toggle-tonemap   #toggle-contrast
#status-scene   #status-quality    #status-speed   #status-timer
#error-panel    #error-message
```

Renaming any of these requires updating both files in the same commit.
