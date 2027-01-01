import { SPECS, type ShipClass } from '../ships/specs';
import { type Team, type World } from './world';

export type Role = 'fighter' | 'frigate' | 'destroyer' | 'capital';
export const ROLES: readonly Role[] = ['fighter', 'frigate', 'destroyer', 'capital'];

const ROLE_OF: Partial<Record<ShipClass, Role>> = {
  interceptor: 'fighter', bomber: 'fighter', flak: 'frigate', destroyer: 'destroyer', dreadnought: 'capital', titan: 'capital',
};

/** What to build against a fleet that leans on one role. Follows the damage table. */
const COUNTER: Record<Role, { cls: ShipClass; why: string }> = {
  fighter: { cls: 'flak', why: 'flak shreds fighters' },
  frigate: { cls: 'destroyer', why: 'missiles break frigates' },
  destroyer: { cls: 'dreadnought', why: 'ion beams break destroyers' },
  capital: { cls: 'bomber', why: 'torpedoes break capitals' },
};

export interface FleetMix {
  /** Ships per role. */
  count: Record<Role, number>;
  /** Share of the fleet's combat points per role, 0..1. All zero for an empty fleet. */
  share: Record<Role, number>;
  points: number;
}

/** Combat ships of one team by role. Motherships and collectors do not fight for the line, so they are left out. */
export function fleetMix(world: World, team: Team): FleetMix {
  const count: Record<Role, number> = { fighter: 0, frigate: 0, destroyer: 0, capital: 0 };
  const share: Record<Role, number> = { fighter: 0, frigate: 0, destroyer: 0, capital: 0 };
  let points = 0;
  for (const s of world.ships) {
    const role = ROLE_OF[s.cls];
    if (s.team !== team || s.phased || !role) continue;
    const p = SPECS[s.cls].supply / SPECS[s.cls].wing;
    count[role]++;
    share[role] += p;
    points += p;
  }
  if (points > 0) for (const r of ROLES) share[r] /= points;
  return { count, share, points };
}

export interface Advice {
  threat: Role;
  cls: ShipClass;
  why: string;
  /** The fleet already has enough of the answer. */
  covered: boolean;
}

/** The enemy's leading role and its counter, or null when there is no enemy fleet. */
export function counterAdvice(world: World, foe: FleetMix): Advice | null {
  if (foe.points === 0) return null;
  const threat = ROLES.reduce((a, b) => (foe.share[b] > foe.share[a] ? b : a));
  const { cls, why } = COUNTER[threat];
  const have = (world.count(0, cls) * SPECS[cls].supply) / SPECS[cls].wing;
  return { threat, cls, why, covered: have >= foe.share[threat] * foe.points * 0.6 };
}
