import { v3, type V3 } from './vec';

/** Seconds per phase. Both windows are open long enough to see, and to shoot at what is leaving. */
export const JUMP_TIME = { open: 1.5, depart: 1.6, transit: 0.7, arrive: 1.8, close: 0.9 } as const;
export type JumpPhase = keyof typeof JUMP_TIME;

/** Seconds a drive needs after arrival before it can jump again. */
export const JUMP_COOLDOWN = 45;
export const MIN_JUMP = 300;

export interface Gate {
  at: V3;
  fwd: V3;
}

/** One ship on its way through hyperspace. */
export interface Jump {
  ship: number;
  team: 0 | 1;
  /** Where the ship leaves, or null when it comes from outside the battlefield. */
  from: Gate | null;
  /** Where the ship comes to rest, and the way it faces there. */
  to: Gate;
  phase: JumpPhase;
  /** Seconds in this phase. Negative while an arrival waits for its turn. */
  t: number;
  /** Distance from a resting place to its window. */
  gap: number;
  radius: number;
}

/** Ore for one ship: heavier ships and longer jumps cost more. */
export const jumpCost = (supply: number, distance: number): number => Math.round(supply * (6 + distance * 0.008));

export const jumpGap = (length: number, radius: number): number => length * 0.55 + radius * 0.6;

const progress = (j: Jump): number => Math.max(0, Math.min(1, j.t / JUMP_TIME[j.phase]));

/** Distance flown from the resting place at departure: slow at first, then pulled in. */
export const departTravel = (j: Jump): number => 2 * j.gap * progress(j) ** 2.2;
/** Distance still to fly to the resting place at arrival: fast out of the window, then braking. */
export const arriveTravel = (j: Jump): number => 2 * j.gap * (1 - progress(j)) ** 2.2;

/** A vertical window in space. */
export interface JumpWindow {
  pos: V3;
  /** Horizontal unit normal, along the flight path. */
  nx: number;
  nz: number;
  /** Half width and half height when fully open. */
  w: number;
  h: number;
  /** 0 closed, 1 open. */
  open: number;
  /** True where ships come out. */
  exit: boolean;
}

function gate(j: Jump, g: Gate, side: 1 | -1, open: number): JumpWindow {
  const l = Math.hypot(g.fwd.x, g.fwd.z) || 1;
  const d = j.gap * side;
  return {
    pos: v3(g.at.x + g.fwd.x * d, g.at.y + g.fwd.y * d, g.at.z + g.fwd.z * d),
    nx: g.fwd.x / l, nz: g.fwd.z / l, w: j.radius * 1.15 + 12, h: j.radius * 0.95 + 12, open, exit: side === -1,
  };
}

/** The windows of a jump that are visible now. */
export function jumpWindows(j: Jump): JumpWindow[] {
  const k = progress(j);
  const out: JumpWindow[] = [];
  if (j.from) {
    const open = j.phase === 'open' ? k : j.phase === 'depart' ? 1 : j.phase === 'transit' ? 1 - k : 0;
    if (open > 0) out.push(gate(j, j.from, 1, open));
  }
  const early = j.from ? 0.4 : 1;
  const open = j.phase === 'open' ? k * early : j.phase === 'depart' ? early + (1 - early) * k : j.phase === 'close' ? 1 - k : 1;
  if (open > 0) out.push(gate(j, j.to, -1, open));
  return out;
}

/**
 * The half-space in which the hull is still, or already, in normal space: a point is visible when
 * dot(xyz, point) + w >= 0. This is what makes a ship slide through its window instead of fading.
 */
export function clipPlane(j: Jump): [number, number, number, number] {
  const g = j.phase === 'depart' ? j.from : j.phase === 'arrive' ? j.to : null;
  if (!g) return [0, 0, 0, 1e6];
  const side = j.phase === 'depart' ? 1 : -1;
  const { pos, nx, nz } = gate(j, g, side, 1);
  const x = -nx * side;
  const z = -nz * side;
  return [x, 0, z, -(x * pos.x + z * pos.z)];
}
