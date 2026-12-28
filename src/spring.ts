// A damped spring stepped on a fixed clock, so a render gives the same motion every time.
// Each step integrates in 1 ms substeps (semi-implicit Euler), which stays stable for stiff springs.

export type SpringConfig = { stiffness: number; damping: number; mass: number };

// Cursor: quick, lands just before the click. CAMERA_SPRING is the old single-stage camera, kept for
// reference and tests; the camera now uses CAMERA_STYLES below.
export const CAMERA_SPRING: SpringConfig = { stiffness: 200, damping: 40, mass: 2.25 };
export const CURSOR_SPRING: SpringConfig = { stiffness: 470, damping: 70, mass: 3 };
// A click: the pointer squeezes down quickly but visibly (critically damped, ~90% in 70 ms, no bounce) and
// comes back up with a quick springy release that pops just past full size before settling.
export const PRESS_DOWN_SPRING: SpringConfig = { stiffness: 3025, damping: 110, mass: 1 };
export const PRESS_UP_SPRING: SpringConfig = { stiffness: 1225, damping: 35, mass: 1 };

export class Spring {
  velocity = 0;

  /** `restEpsilon` is in the value's own units: below it the spring snaps to rest. */
  constructor(public value: number, public config: SpringConfig, private restEpsilon: number) {}

  snap(target: number) {
    if (!Number.isFinite(target)) return;
    this.value = target;
    this.velocity = 0;
  }

  step(target: number, ms: number): number {
    if (!Number.isFinite(target)) return this.value; // never let a bad target poison the spring
    const { stiffness, damping, mass } = this.config;
    if (mass <= 0) {
      this.snap(target);
      return target;
    }
    for (let left = ms; left > 0; left -= 1) {
      const dt = Math.min(1, left) / 1000;
      const accel = (-(this.value - target) * stiffness - this.velocity * damping) / mass;
      this.velocity += accel * dt;
      this.value += this.velocity * dt;
      // Velocity is per second, so it gets a looser bound than the value itself.
      if (Math.abs(this.velocity) < this.restEpsilon * 20 && Math.abs(this.value - target) < this.restEpsilon) {
        this.snap(target);
        break;
      }
    }
    return this.value;
  }
}

// Camera styles, named after Screen Studio's zoom animation styles. Like Screen Studio, the camera is
// spring physics (stiffness/tension, damping/friction, mass). A lone spring that is given a new target
// accelerates at full force on the very first frame, which reads as a jolt. So each style feeds the
// camera spring through a faster "lead" spring: the target change is softened first, the camera starts
// from rest with no kick, picks up speed, then lands softly. Both stages are critically damped, so a
// zoom never overshoots. Settle times (to 99%): slow 1.5 s, mellow 1.1 s, quick 0.8 s, rapid 0.55 s.
// studio is fitted to a Screen Studio export (within about 1% of its zooms): 90% there in about 0.4 s.
export type CameraStyle = "studio" | "slow" | "mellow" | "quick" | "rapid";
export type EasedSpringConfig = { lead: SpringConfig; main: SpringConfig };
export const CAMERA_STYLE_NAMES: readonly CameraStyle[] = ["studio", "slow", "mellow", "quick", "rapid"];
export const DEFAULT_CAMERA_STYLE: CameraStyle = "mellow";
const LEAD_RATIO = 2.5; // how much faster the lead stage is than the camera stage
const critical = (omega: number): SpringConfig => ({ stiffness: omega * omega, damping: 2 * omega, mass: 1 });
const eased = (omega: number): EasedSpringConfig => ({ lead: critical(omega * LEAD_RATIO), main: critical(omega) });
export const CAMERA_STYLES: Record<CameraStyle, EasedSpringConfig> = {
  studio: eased(12),
  slow: eased(5.08),
  mellow: eased(6.93),
  quick: eased(9.54),
  rapid: eased(13.89),
};

const settleCache = new Map<EasedSpringConfig, number>();
/** How long a camera move takes, from rest, to be 98% of the way there: from then on it has visibly arrived. */
export function settleMs(config: EasedSpringConfig, share = 0.98): number {
  const key = share === 0.98 ? settleCache.get(config) : undefined;
  if (key !== undefined) return key;
  const s = new EasedSpring(0, config, 1e-6);
  let t = 0;
  while (s.value < share && t < 5000) { s.step(1, 1); t++; }
  if (share === 0.98) settleCache.set(config, t);
  return t;
}

/** Two springs in a row: the lead chases the target and the main value chases the lead. Starts with no
 *  jolt, keeps both velocities when the target changes mid-move, and snaps to rest like Spring. */
export class EasedSpring {
  velocity = 0;
  private lead: number;
  private leadVelocity = 0;

  constructor(public value: number, public config: EasedSpringConfig, private restEpsilon: number) {
    this.lead = value;
  }

  snap(target: number) {
    if (!Number.isFinite(target)) return;
    this.value = this.lead = target;
    this.velocity = this.leadVelocity = 0;
  }

  step(target: number, ms: number): number {
    if (!Number.isFinite(target)) return this.value;
    const { lead: L, main: M } = this.config;
    if (L.mass <= 0 || M.mass <= 0) {
      this.snap(target);
      return target;
    }
    const eps = this.restEpsilon;
    for (let left = ms; left > 0; left -= 1) {
      const dt = Math.min(1, left) / 1000;
      const la = (-(this.lead - target) * L.stiffness - this.leadVelocity * L.damping) / L.mass;
      this.leadVelocity += la * dt;
      this.lead += this.leadVelocity * dt;
      const ma = (-(this.value - this.lead) * M.stiffness - this.velocity * M.damping) / M.mass;
      this.velocity += ma * dt;
      this.value += this.velocity * dt;
      if (Math.abs(this.value - target) < eps && Math.abs(this.lead - target) < eps &&
          Math.abs(this.velocity) < eps * 20 && Math.abs(this.leadVelocity) < eps * 20) {
        this.snap(target);
        break;
      }
    }
    return this.value;
  }
}
