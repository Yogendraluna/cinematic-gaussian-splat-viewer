# Contributing

This project favors small, intentional changes over feature pushes. The viewer's premium feel is a sum of restraint choices — atmosphere stays at the horizon, motion is exponential, allocations stay out of hot paths, and the UI never adds a knob it doesn't need.

The bar is "would this read as polish or as noise?" If polish, ship it. If noise, refine the existing surface instead.

---

## Commit hygiene

Use [Conventional Commits](https://www.conventionalcommits.org). One concern per commit.

```
<type>: <imperative summary, under 70 chars>

<optional body — explain WHY, not WHAT. Wrap at 72.>
```

### Types

| Type       | Use for                                                       |
|------------|---------------------------------------------------------------|
| `feat:`    | A new user-facing capability                                  |
| `refactor:`| Internal restructure with no behavior change                  |
| `style:`   | Visual/CSS/shader tuning, motion polish                       |
| `perf:`    | Performance work (FPS, allocations, GPU cost)                 |
| `fix:`     | Bug fix — describe the symptom, not just "fix bug"            |
| `docs:`    | README, ARCHITECTURE, code comments                           |
| `chore:`   | Build config, gitignore, dev infrastructure                   |
| `test:`    | Tests (when this project gains them)                          |

### Good examples

```
feat: add cinematic orbit pivot picking via splat-center projection
refactor: split dev-server into cache + pipeline modules
style: tighten vignette stack so combined falloff reads as single layer
perf: gate adaptive exposure readback to every 12 frames
fix: prevent splat material re-patch on viewer reuse
docs: document the slug naming and collision-revisioning policy
chore: expand .gitignore to cover editor and OS junk
```

### Avoid

- Single-word messages (`fix`, `update`, `test`).
- "WIP" or "asd" commits — squash them before pushing.
- Changes that span multiple concerns. Split the commit instead.
- Restating the diff. The reader can read the diff; the message exists to explain intent.

---

## Code style

- Formatting is enforced by [`.editorconfig`](.editorconfig). 2-space indent, LF endings, UTF-8, final newline.
- TypeScript strict mode (`npm run typecheck` must pass).
- No new dependencies without strong justification — the project deliberately depends only on Three.js, the splat library, and Vite/TypeScript build tooling.
- No emojis or icons in source files. Mono glyphs (`›`, `·`, `…`) only when needed in UI strings.

### Hot path rules

- Reuse `Vector2/Vector3/Quaternion/Euler` as class fields. No `new` in per-frame loops.
- All smoothing is framerate-independent: `1 - Math.exp(-k * dt)`. Never raw lerp factors.
- Avoid full WebGL pass insertions for new mood effects — fold uniforms into the existing `ColorGradePass` when possible.

### UI rules

- DOM selectors (`#fps-stat`, `#progress-bar`, `#toggle-*`, etc.) are the contract between `index.html` and `UIController`. Don't rename one without updating both.
- All cross-module UI updates flow through the typed `EventBus<AppEvents>`. No direct DOM writes from engine code.
- Cinematic motion language defaults: `cubic-bezier(0.22, 0.61, 0.36, 1)`. Reach for it before designing a new curve.

### Atmosphere rules

- The atmosphere is baseline mood — no new toggle for it. Sun warmth, fog, and shadow lift stay live regardless of Contrast / Vignette / Tone Mapping toggle state.
- Fog start lives at ≥ 20 m by default so hero geometry stays sharp. Don't reduce that floor without a corresponding density cut.
- ACES tone mapping is the cinematic target. Don't replace it without explicit discussion.

---

## Local checks before pushing

```bash
npm run typecheck
npm run build
```

Both must pass cleanly. The production build is the source of truth for whether the project is shippable.

---

## File layout

For a module-by-module reference see [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

When adding a new module, place it under the most specific existing directory. New top-level directories require a brief discussion (architecture should evolve through refinement, not through proliferation).
