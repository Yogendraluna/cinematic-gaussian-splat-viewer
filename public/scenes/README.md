# public/scenes/

Runtime scene location. Binary files in this directory are gitignored — only this README is tracked.

## Supported formats

The viewer can load any of these directly:

```
.ksplat   — runtime-optimized binary (preferred)
.spz      — runtime-optimized binary
.splat    — uncompressed splat array
.ply      — point cloud, will be parsed at load time
```

## Auto-boot

On start, the viewer loads `/scenes/scene.ksplat` after a short cinematic beat. To enable this, place a file at:

```
public/scenes/scene.ksplat
```

If the file is missing the loader surfaces a recoverable error and the FILE row in the right panel stays usable for manual scene selection.

## Producing a `scene.ksplat`

### Option 1 — through the running app (recommended)

```bash
npm run dev
```

In the right panel, click `…` next to the file path and pick a `.ply`. The local processing server uploads, converts, and loads it. The processed result lands in `.scene-cache/processed/<slug>.ksplat` and is served at `/scenes/<slug>.ksplat`.

### Option 2 — manual conversion

```bash
npm run convert:ksplat -- "path/to/input.ply" "public/scenes/scene.ksplat"
```

Tuning knobs (environment variables):

```
KSPLAT_COMPRESSION_LEVEL  = 1
KSPLAT_ALPHA_THRESHOLD    = 5
KSPLAT_SH_DEGREE          = 0
KSPLAT_BLOCK_SIZE         = 5.0
KSPLAT_BUCKET_SIZE        = 256
```
