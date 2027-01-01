import { localToWorld, normalize, v3, type V3 } from './vec';

export type Formation = 'delta' | 'wall' | 'sphere' | 'claw';
export const FORMATIONS: readonly Formation[] = ['delta', 'wall', 'sphere', 'claw'];

/** Slot offsets in formation space (x to port, y up, z forward). Slot 0 is the leader. */
export function formationSlots(f: Formation, count: number, spacing: number): V3[] {
  const slots: V3[] = [];
  for (let i = 0; i < count; i++) {
    switch (f) {
      case 'delta': {
        // A wedge: leader at the tip, pairs stepping back and out.
        const rank = Math.ceil(i / 2);
        const side = i === 0 ? 0 : i % 2 === 1 ? 1 : -1;
        slots.push(v3(side * rank * spacing, 0, -rank * spacing * 0.8));
        break;
      }
      case 'wall': {
        // A flat grid that faces the enemy, wider than tall, every row centred.
        const cols = Math.ceil(Math.sqrt(count * 2));
        const rows = Math.ceil(count / cols);
        const row = Math.floor(i / cols);
        const inRow = row === rows - 1 ? count - row * cols : cols;
        slots.push(v3(((i % cols) - (inRow - 1) / 2) * spacing, (row - (rows - 1) / 2) * spacing * 0.8, 0));
        break;
      }
      case 'sphere': {
        // Leader in the centre, everyone else evenly on a Fibonacci shell.
        if (i === 0) {
          slots.push(v3());
          break;
        }
        const n = count - 1;
        const r = spacing * Math.max(1, Math.sqrt(n) * 0.55);
        const y = 1 - (2 * (i - 0.5)) / n;
        const ring = Math.sqrt(Math.max(0, 1 - y * y));
        const a = i * Math.PI * (3 - Math.sqrt(5));
        slots.push(v3(Math.cos(a) * ring * r, y * r, Math.sin(a) * ring * r));
        break;
      }
      case 'claw': {
        // Four talons that start at the palm and curve forward around the target.
        if (i === 0) {
          slots.push(v3());
          break;
        }
        const talon = (i - 1) % 4;
        const reach = Math.floor((i - 1) / 4) + 1;
        const a = Math.PI / 4 + (talon * Math.PI) / 2;
        const out = reach * spacing * 0.9;
        slots.push(v3(Math.cos(a) * out, Math.sin(a) * out * 0.7, reach * reach * spacing * 0.35));
        break;
      }
    }
  }
  return slots;
}

/** World positions of every slot for a formation centred on `dest` that faces `heading`. */
export function placeFormation(f: Formation, count: number, spacing: number, dest: V3, heading: V3): V3[] {
  const fwd = v3(heading.x, 0, heading.z);
  if (normalize(fwd) < 1e-6) fwd.z = 1;
  return formationSlots(f, count, spacing).map((s) => localToWorld(v3(), dest, fwd, s.x, s.y, s.z));
}
