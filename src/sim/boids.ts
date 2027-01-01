import { type V3 } from './vec';

export interface Boid {
  pos: V3;
  vel: V3;
}

export interface BoidWeights {
  separation: number;
  alignment: number;
  cohesion: number;
  /** Distance below which neighbours push each other apart. */
  personal: number;
  /** Distance above which craft ignore each other. */
  view: number;
}

export const FIGHTER_BOIDS: BoidWeights = { separation: 1.5, alignment: 0.5, cohesion: 0.45, personal: 17, view: 130 };

/**
 * Reynolds steering. Writes a dimensionless steering vector to `out`: add it to the unit vector toward the goal.
 * `self` may be in `flock`; it is skipped.
 */
export function boidSteer(out: V3, self: Boid, flock: readonly Boid[], w: BoidWeights = FIGHTER_BOIDS): V3 {
  let sx = 0, sy = 0, sz = 0;
  let ax = 0, ay = 0, az = 0;
  let cx = 0, cy = 0, cz = 0;
  let n = 0;
  for (const o of flock) {
    if (o === self) continue;
    const dx = self.pos.x - o.pos.x;
    const dy = self.pos.y - o.pos.y;
    const dz = self.pos.z - o.pos.z;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (d > w.view) continue;
    n++;
    ax += o.vel.x;
    ay += o.vel.y;
    az += o.vel.z;
    cx -= dx;
    cy -= dy;
    cz -= dz;
    if (d < w.personal) {
      const k = (1 - d / w.personal) / Math.max(d, 0.01);
      sx += dx * k;
      sy += dy * k;
      sz += dz * k;
    }
  }
  if (n === 0) {
    out.x = out.y = out.z = 0;
    return out;
  }
  const al = w.alignment / (Math.hypot(ax, ay, az) || 1);
  const co = w.cohesion / (n * w.view);
  out.x = sx * w.separation + ax * al + cx * co;
  out.y = sy * w.separation + ay * al + cy * co;
  out.z = sz * w.separation + az * al + cz * co;
  return out;
}
