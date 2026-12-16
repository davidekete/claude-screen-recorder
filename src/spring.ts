// A damped spring stepped on a fixed clock, so a render gives the same motion every time.
// Each step integrates in 1 ms substeps (semi-implicit Euler), which stays stable for stiff springs.

export type SpringConfig = { stiffness: number; damping: number; mass: number };

// Camera: slow and heavy, so zooms feel deliberate. Cursor: quicker, lands just before the click.
export const CAMERA_SPRING: SpringConfig = { stiffness: 200, damping: 40, mass: 2.25 };
export const CURSOR_SPRING: SpringConfig = { stiffness: 470, damping: 70, mass: 3 };
export const PRESS_SPRING: SpringConfig = { stiffness: 700, damping: 30, mass: 1 };

export class Spring {
  velocity = 0;

  /** `restEpsilon` is in the value's own units: below it the spring snaps to rest. */
  constructor(public value: number, public config: SpringConfig, private restEpsilon: number) {}

  snap(target: number) {
    this.value = target;
    this.velocity = 0;
  }

  step(target: number, ms: number): number {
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
