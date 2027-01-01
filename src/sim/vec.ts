export interface V3 {
  x: number;
  y: number;
  z: number;
}

export const v3 = (x = 0, y = 0, z = 0): V3 => ({ x, y, z });
export const copy = (out: V3, a: V3): V3 => set(out, a.x, a.y, a.z);
export const clone = (a: V3): V3 => ({ x: a.x, y: a.y, z: a.z });
export const dot = (a: V3, b: V3): number => a.x * b.x + a.y * b.y + a.z * b.z;
export const len = (a: V3): number => Math.hypot(a.x, a.y, a.z);
export const dist = (a: V3, b: V3): number => Math.sqrt(distSq(a, b));
export const clamp = (n: number, lo: number, hi: number): number => (n < lo ? lo : n > hi ? hi : n);
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

export function set(out: V3, x: number, y: number, z: number): V3 {
  out.x = x;
  out.y = y;
  out.z = z;
  return out;
}

export function distSq(a: V3, b: V3): number {
  const x = a.x - b.x;
  const y = a.y - b.y;
  const z = a.z - b.z;
  return x * x + y * y + z * z;
}

/** Normalises in place and returns the previous length. A zero vector stays zero. */
export function normalize(a: V3): number {
  const l = len(a);
  if (l > 1e-9) {
    a.x /= l;
    a.y /= l;
    a.z /= l;
  }
  return l;
}

/** Turns the unit vector `f` toward the unit vector `d` by at most `maxAngle` radians. */
export function turnToward(f: V3, d: V3, maxAngle: number): void {
  const c = clamp(dot(f, d), -1, 1);
  const angle = Math.acos(c);
  if (angle <= maxAngle) {
    copy(f, d);
    return;
  }
  // Direction of rotation: the part of d at right angles to f.
  let px = d.x - f.x * c;
  let py = d.y - f.y * c;
  let pz = d.z - f.z * c;
  let l = Math.hypot(px, py, pz);
  if (l < 1e-5) {
    // Exactly opposite: turn in the horizontal plane.
    px = -f.z;
    py = 0;
    pz = f.x;
    l = Math.hypot(px, pz) || 1;
  }
  const s = Math.sin(maxAngle) / l;
  const k = Math.cos(maxAngle);
  set(f, f.x * k + px * s, f.y * k + py * s, f.z * k + pz * s);
  normalize(f);
}

/** Local offset (x to port, y up, z forward) to world space for a ship that faces `fwd` with no roll. */
export function localToWorld(out: V3, origin: V3, fwd: V3, lx: number, ly: number, lz: number): V3 {
  const h = Math.hypot(fwd.x, fwd.z) || 1e-6;
  // port = normalize(up x fwd)
  const rx = fwd.z / h;
  const rz = -fwd.x / h;
  // up = fwd x port
  const ux = fwd.y * rz;
  const uy = fwd.z * rx - fwd.x * rz;
  const uz = -fwd.y * rx;
  return set(
    out,
    origin.x + rx * lx + ux * ly + fwd.x * lz,
    origin.y + uy * ly + fwd.y * lz,
    origin.z + rz * lx + uz * ly + fwd.z * lz,
  );
}
