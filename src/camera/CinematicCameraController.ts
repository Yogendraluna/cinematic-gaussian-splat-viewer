import {
  Box3,
  Euler,
  MathUtils,
  PerspectiveCamera,
  Quaternion,
  Spherical,
  Vector2,
  Vector3
} from 'three';

/**
 * Tunable feel parameters. All time-constants are in 1/seconds, so the
 * controller is framerate-independent via `1 - exp(-k * dt)` smoothing.
 */
export interface CinematicCameraConfig {
  // Translation feel
  acceleration: number;       // catch-up to target velocity when input is held
  deceleration: number;       // catch-up to zero when input is released
  drag: number;               // continuous velocity decay (gives that "weight")
  inputDeadzone: number;      // velocity magnitude below this snaps to zero

  // Sprint
  sprintMultiplier: number;   // peak multiplier when fully sprinting
  sprintBlendSpeed: number;   // how fast sprintFactor ramps 0↔1

  // Look
  mouseSensitivity: number;
  lookSmoothness: number;     // input filter — higher = snappier
  rotationDamping: number;    // rotational inertia — lower = more weight

  // FOV breathing
  baseFov: number;
  sprintFovBoost: number;     // extra degrees at peak sprint
  fovBlendSpeed: number;

  // Subtle handheld drift (sub-perceptible)
  driftEnabled: boolean;
  driftPositionAmp: number;   // world units
  driftRotationAmp: number;   // radians
  driftFrequency: number;     // base cycles/sec

  // Wheel-driven speed change
  wheelStepUp: number;
  wheelStepDown: number;
  speedMin: number;
  speedMax: number;

  // Orbit
  orbitAutoSpeed: number;     // rad/s turntable rotation when idle
  orbitDamping: number;       // position + rotation catch-up in orbit
}

export const DEFAULT_CINEMATIC_CONFIG: CinematicCameraConfig = {
  acceleration: 11,
  deceleration: 5,
  drag: 0.20,
  inputDeadzone: 0.015,

  sprintMultiplier: 3.5,
  sprintBlendSpeed: 6,

  mouseSensitivity: 0.0021,
  lookSmoothness: 28,
  rotationDamping: 18,

  baseFov: 65,
  sprintFovBoost: 5,
  fovBlendSpeed: 4,

  driftEnabled: true,
  driftPositionAmp: 0.006,
  driftRotationAmp: 0.0007,
  driftFrequency: 0.22,

  wheelStepUp: 1.08,
  wheelStepDown: 0.92,
  speedMin: 0.25,
  speedMax: 120,

  orbitAutoSpeed: 0.18,
  orbitDamping: 8
};

export interface CinematicCameraOptions {
  domElement: HTMLElement;
  camera: PerspectiveCamera;
  speed: number;
  config?: Partial<CinematicCameraConfig>;
  /**
   * Fires on a clean LMB-click (negligible drag). Receives normalized device
   * coords [-1..1, -1..1]. The host uses these to raycast against the scene
   * and (optionally) call `setOrbitPivot()` with the world-space hit.
   */
  onSceneClick?: (ndcX: number, ndcY: number) => void;
  /**
   * Fires whenever orbit mode flips — by UI button OR by the `O` keybind.
   * Lets the host keep the UI button + body cursor state in sync.
   */
  onOrbitChanged?: (enabled: boolean) => void;
}

const CLICK_DRAG_TOLERANCE_PX = 5;
const PIVOT_TRANSITION_MS = 800;

type KeyState = Record<string, boolean>;

export class CinematicCameraController {
  readonly camera: PerspectiveCamera;
  readonly config: CinematicCameraConfig;

  private readonly domElement: HTMLElement;
  private readonly keys: KeyState = {};

  // --- Pre-allocated buffers (no per-frame heap allocations) ---

  // Translation
  private readonly velocity = new Vector3();
  private readonly targetVelocity = new Vector3();
  private readonly logicalPosition = new Vector3();
  private readonly forward = new Vector3();
  private readonly right = new Vector3();
  private readonly up = new Vector3();
  private readonly worldUp = new Vector3(0, 1, 0);
  private readonly scratchVec = new Vector3();

  // Look input
  private readonly lookDelta = new Vector2();
  private readonly smoothLook = new Vector2();

  // Orientation pipeline:
  //   raw input → smoothLook → yaw/pitch → logicalQuaternion
  //                                      ↓ slerp (rotation inertia)
  //                                 dampedQuaternion
  //                                      ↓ multiply by driftQuaternion
  //                                 composedQuaternion → camera.quaternion
  private readonly logicalEuler = new Euler(0, 0, 0, 'YXZ');
  private readonly driftEuler = new Euler(0, 0, 0, 'YXZ');
  private readonly logicalQuaternion = new Quaternion();
  private readonly dampedQuaternion = new Quaternion();
  private readonly driftQuaternion = new Quaternion();
  private readonly composedQuaternion = new Quaternion();

  // Drift
  private readonly driftPosition = new Vector3();
  private noiseTime = 0;

  // Orbit
  private readonly orbitTarget = new Vector3(0, 0, 0);
  private readonly orbitSpherical = new Spherical(8, Math.PI * 0.58, Math.PI * 0.25);
  private readonly pivotFrom = new Vector3();
  private readonly pivotTo = new Vector3();
  private pivotTransitionStart = 0;
  private pivotTransitionDuration = 0;
  private pivotTransitioning = false;

  // LMB click tracking (separate channel from RMB look)
  private readonly clickDownPoint = new Vector2();
  private clickDownPressed = false;
  private readonly onSceneClick?: (ndcX: number, ndcY: number) => void;
  private readonly onOrbitChanged?: (enabled: boolean) => void;

  // --- Scalar state ---

  private pointerLocked = false;
  private rightMouseDown = false;
  private enabled = true;
  private orbitMode = false;
  private baseSpeed: number;
  private sprintFactor = 0;
  private currentFov: number;
  private yaw = 0;
  private pitch = 0;
  private focusDistance = 8;

  constructor(options: CinematicCameraOptions) {
    this.camera = options.camera;
    this.domElement = options.domElement;
    this.baseSpeed = options.speed;
    this.config = { ...DEFAULT_CINEMATIC_CONFIG, ...(options.config ?? {}) };
    this.onSceneClick = options.onSceneClick;
    this.onOrbitChanged = options.onOrbitChanged;

    this.currentFov = this.config.baseFov;
    this.camera.fov = this.currentFov;
    this.camera.updateProjectionMatrix();

    this.logicalPosition.copy(this.camera.position);
    this.deriveAnglesFromQuaternion(this.camera.quaternion);
    this.rebuildLogicalQuaternion();
    this.dampedQuaternion.copy(this.logicalQuaternion);

    this.bind();
  }

  dispose(): void {
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onBlur);
    window.removeEventListener('pointerup', this.onPointerUp);
    document.removeEventListener('pointerlockchange', this.onPointerLockChange);
    this.domElement.removeEventListener('pointerdown', this.onPointerDown);
    this.domElement.removeEventListener('pointermove', this.onPointerMove);
    this.domElement.removeEventListener('wheel', this.onWheel);
    this.domElement.removeEventListener('contextmenu', this.onContextMenu);
  }

  setSpeed(speed: number): void {
    this.baseSpeed = MathUtils.clamp(speed, this.config.speedMin, this.config.speedMax);
  }

  getSpeed(): number {
    return this.baseSpeed;
  }

  setOrbitMode(enabled: boolean): void {
    this.orbitMode = enabled;
    this.velocity.set(0, 0, 0);
    this.pivotTransitioning = false;
    if (enabled) {
      // anchor orbit target at "what the camera is looking at"
      this.scratchVec.set(0, 0, -1).applyQuaternion(this.dampedQuaternion).normalize();
      this.orbitTarget
        .copy(this.logicalPosition)
        .addScaledVector(this.scratchVec, this.focusDistance);
      this.syncOrbitSpherical();
    }
  }

  /**
   * Smoothly slide the orbit pivot to a new world-space point. Camera position
   * is held fixed during the transition (we re-derive spherical each frame
   * from `cameraPos - target`), so the visual effect is the camera staying
   * put while the world re-anchors around the picked location. Once the
   * transition completes, normal orbit (incl. auto-rotation) resumes around
   * the new pivot.
   */
  setOrbitPivot(worldPoint: Vector3, durationMs: number = PIVOT_TRANSITION_MS): void {
    this.pivotFrom.copy(this.orbitTarget);
    this.pivotTo.copy(worldPoint);
    this.pivotTransitionStart = performance.now();
    this.pivotTransitionDuration = Math.max(60, durationMs);
    this.pivotTransitioning = true;
    // The radius/angles will be re-derived each frame inside updateOrbit.
  }

  toggleOrbitMode(): boolean {
    this.setOrbitMode(!this.orbitMode);
    this.onOrbitChanged?.(this.orbitMode);
    return this.orbitMode;
  }

  isOrbitMode(): boolean {
    return this.orbitMode;
  }

  focus(target = new Vector3(0, 0, 0), distance = this.focusDistance): void {
    this.focusDistance = Math.max(0.5, distance);
    this.orbitTarget.copy(target);
    // place behind current forward, then snap orientation to look at target
    this.scratchVec.set(0, 0, -1).applyQuaternion(this.dampedQuaternion).normalize();
    this.logicalPosition.copy(this.orbitTarget).addScaledVector(this.scratchVec, -this.focusDistance);
    this.aimAt(this.orbitTarget, true);
    this.syncOrbitSpherical();
    this.velocity.set(0, 0, 0);
  }

  frameBounds(bounds: Box3): void {
    if (bounds.isEmpty()) return;

    const center = new Vector3();
    const size = new Vector3();
    bounds.getCenter(center);
    bounds.getSize(size);

    const radius = Math.max(size.length() * 0.5, 0.5);
    const fov = MathUtils.degToRad(this.camera.fov);
    const distance = MathUtils.clamp(radius / Math.sin(fov * 0.5), 1, 2000);

    this.focusDistance = distance;
    this.orbitTarget.copy(center);

    const direction = size.set(0.45, 0.22, 1).normalize();
    this.logicalPosition.copy(center).addScaledVector(direction, distance);
    this.aimAt(this.orbitTarget, true);
    this.syncOrbitSpherical();
    this.velocity.set(0, 0, 0);
  }

  update(deltaSeconds: number): void {
    if (!this.enabled) return;

    // Clamp the timestep so a tab-switch hitch doesn't catapult the camera.
    const dt = Math.min(deltaSeconds, 0.05);
    this.noiseTime += dt;

    this.updateSprint(dt);

    if (this.orbitMode) {
      this.updateOrbit(dt);
    } else {
      this.updateLook(dt);
      this.updateMovement(dt);
    }

    this.updateFov(dt);
    this.applyDriftAndCompose();
  }

  // -----------------------------------------------------------------------
  // Update sub-steps
  // -----------------------------------------------------------------------

  private updateSprint(dt: number): void {
    const wantSprint =
      !this.orbitMode && (this.keys.ShiftLeft || this.keys.ShiftRight) ? 1 : 0;
    const blend = 1 - Math.exp(-this.config.sprintBlendSpeed * dt);
    this.sprintFactor += (wantSprint - this.sprintFactor) * blend;
  }

  private updateLook(dt: number): void {
    // Stage 1 — input low-pass. Filters out frame-to-frame mouse jitter while
    // staying responsive. lookSmoothness high → near pass-through.
    const inputBlend = 1 - Math.exp(-this.config.lookSmoothness * dt);
    this.smoothLook.x += (this.lookDelta.x - this.smoothLook.x) * inputBlend;
    this.smoothLook.y += (this.lookDelta.y - this.smoothLook.y) * inputBlend;
    this.lookDelta.set(0, 0);

    // Apply smoothed delta to logical yaw/pitch.
    this.yaw -= this.smoothLook.x * this.config.mouseSensitivity;
    this.pitch -= this.smoothLook.y * this.config.mouseSensitivity;
    this.pitch = MathUtils.clamp(this.pitch, -Math.PI / 2 + 0.01, Math.PI / 2 - 0.01);

    this.rebuildLogicalQuaternion();

    // Stage 2 — rotational inertia. The actual camera orientation lazily slerps
    // toward the logical orientation, giving flicks weight and stops a hint of
    // follow-through.
    const rotBlend = 1 - Math.exp(-this.config.rotationDamping * dt);
    this.dampedQuaternion.slerp(this.logicalQuaternion, rotBlend);
  }

  private updateMovement(dt: number): void {
    // Movement axes from the DAMPED orientation so motion aligns with what the
    // user actually sees, not the un-damped intent.
    this.forward.set(0, 0, -1).applyQuaternion(this.dampedQuaternion).normalize();
    this.right.set(1, 0, 0).applyQuaternion(this.dampedQuaternion).normalize();
    this.up.copy(this.worldUp);

    this.targetVelocity.set(0, 0, 0);
    if (this.keys.KeyW) this.targetVelocity.add(this.forward);
    if (this.keys.KeyS) this.targetVelocity.sub(this.forward);
    if (this.keys.KeyD) this.targetVelocity.add(this.right);
    if (this.keys.KeyA) this.targetVelocity.sub(this.right);
    if (this.keys.KeyE || this.keys.Space) this.targetVelocity.add(this.up);
    if (this.keys.KeyQ || this.keys.ControlLeft) this.targetVelocity.sub(this.up);

    const hasInput = this.targetVelocity.lengthSq() > 0;
    const sprintMul = 1 + (this.config.sprintMultiplier - 1) * this.sprintFactor;
    const targetSpeed = this.baseSpeed * sprintMul;

    if (hasInput) {
      this.targetVelocity.normalize().multiplyScalar(targetSpeed);
      const accelBlend = 1 - Math.exp(-this.config.acceleration * dt);
      this.velocity.lerp(this.targetVelocity, accelBlend);
    } else {
      // separate, gentler deceleration constant — releases coast longer than
      // they accelerate, which is the cinematic ratio
      const decelBlend = 1 - Math.exp(-this.config.deceleration * dt);
      this.velocity.lerp(this.targetVelocity, decelBlend);
    }

    // Continuous drag — the "air resistance" that keeps motion from feeling
    // floaty AND prevents tiny residual velocity from creeping forever.
    this.velocity.multiplyScalar(Math.exp(-this.config.drag * dt));

    // Snap microscopic velocities to zero — clean stops, no subpixel jitter.
    if (this.velocity.lengthSq() < this.config.inputDeadzone * this.config.inputDeadzone) {
      this.velocity.set(0, 0, 0);
    }

    this.logicalPosition.addScaledVector(this.velocity, dt);
  }

  private updateOrbit(dt: number): void {
    if (this.pivotTransitioning) {
      // Slide pivot from old to new while holding camera position constant.
      const elapsed = performance.now() - this.pivotTransitionStart;
      const raw = Math.min(1, elapsed / this.pivotTransitionDuration);
      // easeInOutCubic
      const eased = raw < 0.5 ? 4 * raw * raw * raw : 1 - Math.pow(-2 * raw + 2, 3) / 2;
      this.orbitTarget.lerpVectors(this.pivotFrom, this.pivotTo, eased);
      // Re-derive spherical from the camera's actual position so the camera
      // visually parks while the pivot translates underneath it.
      this.scratchVec.copy(this.logicalPosition).sub(this.orbitTarget);
      this.orbitSpherical.setFromVector3(this.scratchVec);
      this.focusDistance = this.orbitSpherical.radius;
      if (raw >= 1) this.pivotTransitioning = false;
    } else if (this.rightMouseDown || this.pointerLocked) {
      this.orbitSpherical.theta -= this.lookDelta.x * this.config.mouseSensitivity;
      this.orbitSpherical.phi -= this.lookDelta.y * this.config.mouseSensitivity;
      this.orbitSpherical.phi = MathUtils.clamp(this.orbitSpherical.phi, 0.04, Math.PI - 0.04);
      this.lookDelta.set(0, 0);
    } else {
      // slow turntable when idle
      this.orbitSpherical.theta += dt * this.config.orbitAutoSpeed;
    }

    const blend = 1 - Math.exp(-this.config.orbitDamping * dt);
    this.scratchVec.setFromSpherical(this.orbitSpherical).add(this.orbitTarget);
    this.logicalPosition.lerp(this.scratchVec, blend);

    this.aimAt(this.orbitTarget, false);
    this.dampedQuaternion.slerp(this.logicalQuaternion, blend);
  }

  private updateFov(dt: number): void {
    const targetFov = this.config.baseFov + this.config.sprintFovBoost * this.sprintFactor;
    const blend = 1 - Math.exp(-this.config.fovBlendSpeed * dt);
    const next = this.currentFov + (targetFov - this.currentFov) * blend;
    if (Math.abs(next - this.currentFov) > 0.001) {
      this.currentFov = next;
      this.camera.fov = this.currentFov;
      this.camera.updateProjectionMatrix();
    }
  }

  private applyDriftAndCompose(): void {
    if (this.config.driftEnabled) {
      const t = this.noiseTime;
      const f = this.config.driftFrequency;
      const a = this.config.driftPositionAmp;

      // Three independent low-frequency sine offsets per axis — incommensurate
      // frequencies prevent any visible loop. Scale per axis: Y is the most
      // visible (vertical bob), so it's softened.
      this.driftPosition.set(
        Math.sin(t * f * 2.13) * a,
        Math.sin(t * f * 1.71 + 1.4) * a * 0.55,
        Math.sin(t * f * 1.29 + 2.7) * a * 0.8
      );

      const ra = this.config.driftRotationAmp;
      this.driftEuler.set(
        Math.sin(t * f * 1.51 + 0.5) * ra,
        Math.sin(t * f * 1.93 + 1.9) * ra,
        Math.sin(t * f * 1.07 + 3.1) * ra * 0.4,
        'YXZ'
      );
      this.driftQuaternion.setFromEuler(this.driftEuler);
      this.composedQuaternion.multiplyQuaternions(this.dampedQuaternion, this.driftQuaternion);
    } else {
      this.driftPosition.set(0, 0, 0);
      this.composedQuaternion.copy(this.dampedQuaternion);
    }

    // Drift is composed fresh every frame so it never leaks back into state.
    this.camera.position.copy(this.logicalPosition).add(this.driftPosition);
    this.camera.quaternion.copy(this.composedQuaternion);
  }

  // -----------------------------------------------------------------------
  // Helpers
  // -----------------------------------------------------------------------

  private rebuildLogicalQuaternion(): void {
    this.logicalEuler.set(this.pitch, this.yaw, 0, 'YXZ');
    this.logicalQuaternion.setFromEuler(this.logicalEuler);
  }

  private aimAt(target: Vector3, snapDamped: boolean): void {
    this.scratchVec.copy(target).sub(this.logicalPosition).normalize();
    if (this.scratchVec.lengthSq() < 1e-6) return;
    this.yaw = Math.atan2(-this.scratchVec.x, -this.scratchVec.z);
    this.pitch = Math.asin(MathUtils.clamp(this.scratchVec.y, -1, 1));
    this.rebuildLogicalQuaternion();
    if (snapDamped) this.dampedQuaternion.copy(this.logicalQuaternion);
  }

  private deriveAnglesFromQuaternion(q: Quaternion): void {
    this.scratchVec.set(0, 0, -1).applyQuaternion(q).normalize();
    this.yaw = Math.atan2(-this.scratchVec.x, -this.scratchVec.z);
    this.pitch = Math.asin(MathUtils.clamp(this.scratchVec.y, -1, 1));
  }

  private syncOrbitSpherical(): void {
    this.scratchVec.copy(this.logicalPosition).sub(this.orbitTarget);
    this.orbitSpherical.setFromVector3(this.scratchVec);
  }

  // -----------------------------------------------------------------------
  // Input wiring
  // -----------------------------------------------------------------------

  private bind(): void {
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onBlur);
    window.addEventListener('pointerup', this.onPointerUp);
    document.addEventListener('pointerlockchange', this.onPointerLockChange);
    this.domElement.addEventListener('pointerdown', this.onPointerDown);
    this.domElement.addEventListener('pointermove', this.onPointerMove);
    this.domElement.addEventListener('wheel', this.onWheel, { passive: false });
    this.domElement.addEventListener('contextmenu', this.onContextMenu);
  }

  private onKeyDown = (event: KeyboardEvent): void => {
    this.keys[event.code] = true;
    if (event.code === 'KeyO') this.toggleOrbitMode();
  };

  private onKeyUp = (event: KeyboardEvent): void => {
    this.keys[event.code] = false;
  };

  private onBlur = (): void => {
    for (const key of Object.keys(this.keys)) {
      this.keys[key] = false;
    }
    // Don't hard-zero velocity — drag will coast it down smoothly.
  };

  private onPointerDown = (event: PointerEvent): void => {
    if (event.button === 2) {
      this.rightMouseDown = true;
      this.domElement.requestPointerLock?.();
      return;
    }
    if (event.button === 0) {
      this.clickDownPressed = true;
      this.clickDownPoint.set(event.clientX, event.clientY);
    }
  };

  private onPointerUp = (event: PointerEvent): void => {
    if (event.button === 2) {
      this.rightMouseDown = false;
      if (document.pointerLockElement === this.domElement) {
        document.exitPointerLock();
      }
      return;
    }
    if (event.button === 0 && this.clickDownPressed) {
      this.clickDownPressed = false;
      const dx = event.clientX - this.clickDownPoint.x;
      const dy = event.clientY - this.clickDownPoint.y;
      if (dx * dx + dy * dy <= CLICK_DRAG_TOLERANCE_PX * CLICK_DRAG_TOLERANCE_PX) {
        this.fireSceneClick(event.clientX, event.clientY);
      }
    }
  };

  private fireSceneClick(clientX: number, clientY: number): void {
    if (!this.onSceneClick) return;
    const rect = this.domElement.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    const ndcX = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ndcY = -(((clientY - rect.top) / rect.height) * 2 - 1);
    this.onSceneClick(ndcX, ndcY);
  }

  private onPointerMove = (event: PointerEvent): void => {
    if (!this.pointerLocked && !this.rightMouseDown) return;
    this.lookDelta.x += event.movementX;
    this.lookDelta.y += event.movementY;
  };

  private onWheel = (event: WheelEvent): void => {
    event.preventDefault();
    if (this.orbitMode) {
      this.orbitSpherical.radius = MathUtils.clamp(
        this.orbitSpherical.radius + event.deltaY * 0.01,
        0.25,
        500
      );
      return;
    }
    const step = event.deltaY < 0 ? this.config.wheelStepUp : this.config.wheelStepDown;
    this.baseSpeed = MathUtils.clamp(
      this.baseSpeed * step,
      this.config.speedMin,
      this.config.speedMax
    );
  };

  private onPointerLockChange = (): void => {
    this.pointerLocked = document.pointerLockElement === this.domElement;
  };

  private onContextMenu = (event: Event): void => {
    event.preventDefault();
  };
}
