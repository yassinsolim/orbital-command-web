import { DAMAGE_TABLE, type Armour, type DamageKind } from '../ships/specs';

export interface Durability {
  shield: number;
  hull: number;
}

/** Applies one hit: shields soak damage first and the rest reaches the hull. Returns what the shield took. */
export function applyHit(s: Durability, raw: number, kind: DamageKind, armour: Armour): number {
  const dmg = raw * DAMAGE_TABLE[kind][armour];
  const soaked = Math.min(s.shield, dmg);
  s.shield -= soaked;
  s.hull = Math.max(0, s.hull - (dmg - soaked));
  return soaked;
}
