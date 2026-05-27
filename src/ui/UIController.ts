import type { EventBus } from '../utils/EventBus';
import type { AppEvents } from '../engine/types';
import type { QualityPresetName } from '../engine/Quality';

export interface UIActions {
  loadPath: (path: string) => void;
  loadFile: (file: File) => void;
  setSpeed: (speed: number) => void;
  setQuality: (quality: QualityPresetName) => void;
  toggleOrbit: () => boolean;
  focus: () => void;
  fullscreen: () => void;
  setVignette: (enabled: boolean) => void;
  setToneMapping: (enabled: boolean) => void;
  setContrast: (enabled: boolean) => void;
}

const STAGES = [
  'Initializing render pipeline',
  'Reading scene data',
  'Building GPU buffers',
  'Optimizing splats',
  'Uploading to VRAM',
  'Finalizing scene'
] as const;

const STAGE_COUNT = STAGES.length;

// Minimum on-screen time for the loading panel so very fast loads still
// get a perceptible cinematic beat. Real loads stay until they finish.
const MIN_LOAD_VISIBLE_MS = 1200;
const LOAD_FADE_OUT_MS = 360;
const STAGE_WALK_INTERVAL_MS = 110;

export class UIController {
  private readonly loading = this.required<HTMLElement>('#loading');
  private readonly progressBar = this.required<HTMLElement>('#progress-bar');
  private readonly loadLog = this.required<HTMLElement>('#load-log');
  private readonly fpsStat = this.required<HTMLElement>('#fps-stat');
  private readonly memoryStat = this.required<HTMLElement>('#memory-stat');
  private readonly splatStat = this.required<HTMLElement>('#splat-stat');
  private readonly speedSlider = this.required<HTMLInputElement>('#speed-slider');
  private readonly speedLabel = this.required<HTMLElement>('#speed-label');
  private readonly qualitySelect = this.required<HTMLSelectElement>('#quality-select');
  private readonly scenePath = this.required<HTMLInputElement>('#scene-path');
  private readonly fileInput = this.required<HTMLInputElement>('#file-input');
  private readonly filePicker = this.required<HTMLButtonElement>('#file-picker');
  private readonly loadPathButton = this.required<HTMLButtonElement>('#load-path');
  private readonly orbitToggle = this.required<HTMLButtonElement>('#orbit-toggle');
  private readonly frameButton = this.required<HTMLButtonElement>('#frame-button');
  private readonly fullscreenButton = this.required<HTMLButtonElement>('#fullscreen-button');
  private readonly errorPanel = this.required<HTMLElement>('#error-panel');
  private readonly errorMessage = this.required<HTMLElement>('#error-message');
  private readonly sceneFilename = this.required<HTMLElement>('#scene-filename');
  private readonly statusScene = this.required<HTMLElement>('#status-scene');
  private readonly statusQuality = this.required<HTMLElement>('#status-quality');
  private readonly statusSpeed = this.required<HTMLElement>('#status-speed');
  private readonly statusTimer = this.required<HTMLElement>('#status-timer');
  private readonly toggleVignette = this.required<HTMLButtonElement>('#toggle-vignette');
  private readonly toggleTonemap = this.required<HTMLButtonElement>('#toggle-tonemap');
  private readonly toggleContrast = this.required<HTMLButtonElement>('#toggle-contrast');

  private readonly stageElements: HTMLElement[];

  private currentStageIdx = 0;
  private targetStageIdx = 0;
  private currentSubPercent = 0;
  private revealed = false;
  private loadingShownAt = 0;
  private hideTimer: number | null = null;
  private fadeTimer: number | null = null;
  private walkTimer: number | null = null;

  constructor(
    private readonly bus: EventBus<AppEvents>,
    private readonly actions: UIActions
  ) {
    this.stageElements = Array.from(
      this.loadLog.querySelectorAll<HTMLElement>('.log-line')
    );
    if (this.stageElements.length !== STAGE_COUNT) {
      throw new Error(
        `Loading log expects ${STAGE_COUNT} stage rows; found ${this.stageElements.length}.`
      );
    }

    this.bindDom();
    this.bindEvents();
    this.renderStages();
  }

  // -------------------------------------------------------------------------
  // Public surface
  // -------------------------------------------------------------------------

  showLoading(_label = 'Loading scene'): void {
    this.cancelTimers();
    this.loading.classList.remove('is-hidden');
    this.loadingShownAt = performance.now();
    this.currentStageIdx = 0;
    this.targetStageIdx = 0;
    this.currentSubPercent = 0;
    this.progressBar.style.width = '0%';
    this.renderStages();
  }

  hideLoading(): void {
    // Cancel any pending fade-out scheduled by a prior hideLoading call, but
    // KEEP the walkTimer running so the staged log can tick through any
    // stages we haven't reached yet — no abrupt all-done snap.
    if (this.hideTimer !== null) {
      window.clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
    if (this.fadeTimer !== null) {
      window.clearTimeout(this.fadeTimer);
      this.fadeTimer = null;
    }

    // Push the walker through the rest of the pipeline so all six stages
    // visibly complete before the panel fades.
    this.targetStageIdx = STAGE_COUNT;
    this.scheduleStageWalk();

    const elapsed = performance.now() - this.loadingShownAt;
    const stagesRemaining = Math.max(0, STAGE_COUNT - this.currentStageIdx);
    // 220 ms breathing time at the end so the final "FINALIZING SCENE → done"
    // beat is actually visible before we start fading out.
    const walkTime = stagesRemaining * STAGE_WALK_INTERVAL_MS + 220;
    const minDisplayWait = Math.max(0, MIN_LOAD_VISIBLE_MS - elapsed);
    const wait = Math.max(walkTime, minDisplayWait);

    this.hideTimer = window.setTimeout(() => {
      this.hideTimer = null;
      // Safety snap in case anything was still in-flight.
      this.currentStageIdx = STAGE_COUNT;
      this.targetStageIdx = STAGE_COUNT;
      this.currentSubPercent = 0;
      this.renderStages();
      this.progressBar.style.width = '100%';
      this.fadeTimer = window.setTimeout(() => {
        this.loading.classList.add('is-hidden');
        this.fadeTimer = null;
      }, LOAD_FADE_OUT_MS);
    }, wait);
  }

  showError(message: string): void {
    this.errorPanel.hidden = false;
    this.errorMessage.textContent = message;
  }

  clearError(): void {
    this.errorPanel.hidden = true;
    this.errorMessage.textContent = '';
  }

  /** Reveal the rest of the UI exactly once — first successful scene load. */
  markRevealed(): void {
    if (this.revealed) return;
    this.revealed = true;
    document.body.classList.add('is-revealed');
  }

  /** Drop the scene veil back to opaque before a quality switch or reload.
   *  Safe to call repeatedly; idempotent. */
  beginCinematicTransition(): void {
    document.body.classList.add('is-fading');
  }

  /** Release the veil so it fades back to transparent. */
  endCinematicTransition(): void {
    document.body.classList.remove('is-fading');
  }

  // -------------------------------------------------------------------------
  // DOM wiring
  // -------------------------------------------------------------------------

  private bindDom(): void {
    this.loadPathButton.addEventListener('click', () =>
      this.actions.loadPath(this.scenePath.value.trim())
    );

    this.filePicker.addEventListener('click', () => this.fileInput.click());

    this.fileInput.addEventListener('change', () => {
      const file = this.fileInput.files?.[0];
      if (file) this.actions.loadFile(file);
    });

    this.speedSlider.addEventListener('input', () => {
      const speed = Number(this.speedSlider.value);
      this.actions.setSpeed(speed);
      this.speedLabel.textContent = speed.toFixed(1);
    });

    this.qualitySelect.addEventListener('change', () => {
      this.actions.setQuality(this.qualitySelect.value as QualityPresetName);
    });

    this.orbitToggle.addEventListener('click', () => {
      // setOrbitState fires via the 'orbit' bus listener so the button click
      // and the `O` keybind both flow through the same callback.
      this.actions.toggleOrbit();
    });

    this.frameButton.addEventListener('click', () => this.actions.focus());
    this.fullscreenButton.addEventListener('click', () => this.actions.fullscreen());

    this.bindToggle(this.toggleVignette, this.actions.setVignette);
    this.bindToggle(this.toggleTonemap, this.actions.setToneMapping);
    this.bindToggle(this.toggleContrast, this.actions.setContrast);
  }

  private bindToggle(button: HTMLButtonElement, onChange?: (enabled: boolean) => void): void {
    button.addEventListener('click', () => {
      const isOn = button.classList.toggle('is-active');
      button.dataset.state = isOn ? 'on' : 'off';
      button.textContent = isOn ? 'ON' : 'OFF';
      if (onChange) onChange(isOn);
    });
  }

  private bindEvents(): void {
    this.bus.on('progress', ({ percent, label }) => {
      this.advanceProgress(label, Math.max(0, Math.min(100, percent)));
    });

    this.bus.on('fps', ({ fps }) => {
      this.fpsStat.textContent = `FPS ${fps}`;
    });

    this.bus.on('memory', ({ label }) => {
      this.memoryStat.textContent = label;
    });

    this.bus.on('splats', ({ label }) => {
      this.splatStat.textContent = label.toUpperCase();
    });

    this.bus.on('speed', ({ speed }) => {
      this.speedSlider.value = String(speed);
      this.speedLabel.textContent = speed.toFixed(1);
    });

    this.bus.on('quality', ({ quality }) => {
      this.qualitySelect.value = quality;
    });

    this.bus.on('orbit', ({ enabled }) => this.setOrbitState(enabled));
    this.bus.on('error', ({ message }) => this.showError(message));

    this.bus.on('timer', ({ elapsed }) => {
      this.statusTimer.textContent = elapsed;
    });

    this.bus.on('status', ({ scene, quality, speed }) => {
      this.statusScene.textContent = scene;
      this.statusQuality.textContent = quality;
      this.statusSpeed.textContent = speed;
      this.sceneFilename.textContent = this.deriveSceneFilename(scene);
    });
  }

  /** Strips path/query/hash off a scene URL so the right panel shows the
   *  curated scene name. `.ksplat` (the production output format) is also
   *  stripped so a URL like `/scenes/venetian-cathedral.ksplat` reads as
   *  `venetian-cathedral`. Other formats keep their extension since they
   *  indicate something meaningful about the source. */
  private deriveSceneFilename(scene: string): string {
    if (!scene || scene === '--') return '—';
    const noQuery = scene.split(/[?#]/)[0];
    const lastSlash = Math.max(noQuery.lastIndexOf('/'), noQuery.lastIndexOf('\\'));
    const base = lastSlash >= 0 ? noQuery.slice(lastSlash + 1) : noQuery;
    if (!base) return '—';
    return base.replace(/\.ksplat$/i, '') || base;
  }

  private setOrbitState(enabled: boolean): void {
    this.orbitToggle.classList.toggle('is-active', enabled);
    // Body flag lets CSS swap the canvas cursor to a crosshair so the LMB
    // pivot affordance is discoverable.
    document.body.classList.toggle('is-orbiting', enabled);
  }

  // -------------------------------------------------------------------------
  // Staged progress engine
  // -------------------------------------------------------------------------

  /**
   * Translates the raw (label, percent) progress signal into a cinematic
   * stage index + sub-percent. Stage advancement is monotonic — once a stage
   * has been entered, lower-stage events are ignored.
   */
  private advanceProgress(label: string, percent: number): void {
    const derived = this.deriveStage(label, percent);
    if (derived.stage > this.targetStageIdx) {
      this.targetStageIdx = derived.stage;
      this.scheduleStageWalk();
    }
    this.currentSubPercent =
      this.currentStageIdx === this.targetStageIdx ? derived.subPercent : 100;
    this.renderStages();
  }

  /**
   * Walk one stage at a time toward `targetStageIdx`, holding each stage
   * briefly so cascading skips still read as discrete steps.
   */
  private scheduleStageWalk(): void {
    if (this.walkTimer !== null) return;
    this.walkTimer = window.setInterval(() => {
      if (this.currentStageIdx >= this.targetStageIdx) {
        if (this.walkTimer !== null) {
          window.clearInterval(this.walkTimer);
          this.walkTimer = null;
        }
        return;
      }
      this.currentStageIdx += 1;
      this.currentSubPercent =
        this.currentStageIdx === this.targetStageIdx ? this.currentSubPercent : 100;
      this.renderStages();
    }, STAGE_WALK_INTERVAL_MS);
  }

  private deriveStage(label: string, percent: number): { stage: number; subPercent: number } {
    const lower = label.toLowerCase();

    if (lower.includes('inspecting') || lower.includes('preparing')) {
      return { stage: 0, subPercent: percent };
    }
    if (lower.includes('large ply')) {
      return { stage: 1, subPercent: 0 };
    }
    if (lower.includes('uploading ply')) {
      return { stage: 1, subPercent: percent };
    }
    if (lower.includes('converting to ksplat')) {
      return { stage: 2, subPercent: percent };
    }
    if (lower.includes('conversion complete')) {
      return { stage: 3, subPercent: 0 };
    }
    if (lower.includes('loading')) {
      // Split a 0–100% "load splats" stream across the back-half cinematic stages.
      if (percent < 40) return { stage: 3, subPercent: (percent / 40) * 100 };
      if (percent < 85) return { stage: 4, subPercent: ((percent - 40) / 45) * 100 };
      return { stage: 5, subPercent: ((percent - 85) / 15) * 100 };
    }
    return { stage: 0, subPercent: percent };
  }

  private renderStages(): void {
    for (let i = 0; i < this.stageElements.length; i++) {
      const el = this.stageElements[i];
      const valueEl = el.querySelector<HTMLElement>('.value');
      const markerEl = el.querySelector<HTMLElement>('.marker');
      if (!valueEl || !markerEl) continue;

      el.classList.remove('is-pending', 'is-active', 'is-done');

      if (i < this.currentStageIdx) {
        el.classList.add('is-done');
        valueEl.textContent = 'done';
        markerEl.textContent = '·';
      } else if (i === this.currentStageIdx) {
        el.classList.add('is-active');
        valueEl.textContent = `${Math.round(this.currentSubPercent)}%`;
        markerEl.textContent = '›';
      } else {
        el.classList.add('is-pending');
        valueEl.textContent = '—';
        markerEl.textContent = '·';
      }
    }

    const overallPercent =
      this.currentStageIdx >= STAGE_COUNT
        ? 100
        : ((this.currentStageIdx + this.currentSubPercent / 100) / STAGE_COUNT) * 100;
    this.progressBar.style.width = `${overallPercent}%`;
  }

  private cancelTimers(): void {
    if (this.hideTimer !== null) {
      window.clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
    if (this.fadeTimer !== null) {
      window.clearTimeout(this.fadeTimer);
      this.fadeTimer = null;
    }
    if (this.walkTimer !== null) {
      window.clearInterval(this.walkTimer);
      this.walkTimer = null;
    }
  }

  private required<T extends Element>(selector: string): T {
    const element = document.querySelector<T>(selector);
    if (!element) throw new Error(`Missing required UI element: ${selector}`);
    return element;
  }
}
