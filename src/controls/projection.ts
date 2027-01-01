import { type V3 } from '../sim/vec';

export interface ScreenPoint {
  x: number;
  y: number;
  /** Clip-space w: the distance in front of the camera. Zero or less means behind it. */
  depth: number;
}

export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Projects a world point to pixels. `m` is projection * view, column-major as in WebGL. */
export function project(m: ArrayLike<number>, p: V3, width: number, height: number): ScreenPoint {
  const w = m[3] * p.x + m[7] * p.y + m[11] * p.z + m[15];
  const k = Math.abs(w) < 1e-9 ? 1e9 : 1 / w;
  const x = (m[0] * p.x + m[4] * p.y + m[8] * p.z + m[12]) * k;
  const y = (m[1] * p.x + m[5] * p.y + m[9] * p.z + m[13]) * k;
  return { x: (x * 0.5 + 0.5) * width, y: (0.5 - y * 0.5) * height, depth: w };
}

/** Everything whose centre falls inside the drag box, i.e. inside the frustum the box cuts out of the view. */
export function inBox<T extends { pos: V3 }>(items: readonly T[], box: Rect, m: ArrayLike<number>, width: number, height: number): T[] {
  const x0 = Math.min(box.x0, box.x1);
  const x1 = Math.max(box.x0, box.x1);
  const y0 = Math.min(box.y0, box.y1);
  const y1 = Math.max(box.y0, box.y1);
  return items.filter((t) => {
    const s = project(m, t.pos, width, height);
    // A point behind the camera projects mirrored and could land in the box.
    return s.depth > 0 && s.x >= x0 && s.x <= x1 && s.y >= y0 && s.y <= y1;
  });
}

/** The item under the cursor. `focal` is pixels per world unit at depth 1. Small ships get a minimum target size. */
export function pick<T extends { pos: V3 }>(
  items: readonly T[], radius: (t: T) => number, x: number, y: number, m: ArrayLike<number>, width: number, height: number, focal: number, minPx = 15,
): T | undefined {
  let best: T | undefined;
  let bestScore = 1;
  for (const t of items) {
    const s = project(m, t.pos, width, height);
    if (s.depth <= 0) continue;
    const r = Math.max(minPx, (radius(t) * focal) / s.depth);
    // Distance relative to size, so a fighter in front of a Mothership can still be picked.
    const score = Math.hypot(s.x - x, s.y - y) / r + Math.min(0.3, r / 2000);
    if (score < bestScore) {
      bestScore = score;
      best = t;
    }
  }
  return best;
}

/** Where a ray meets the horizontal plane at `height`, or null when it points away or runs parallel. */
export function rayToPlane(origin: V3, dir: V3, height: number): V3 | null {
  if (Math.abs(dir.y) < 1e-5) return null;
  const t = (height - origin.y) / dir.y;
  return t > 0 ? { x: origin.x + dir.x * t, y: height, z: origin.z + dir.z * t } : null;
}
