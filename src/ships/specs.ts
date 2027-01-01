export type ShipClass = 'mothership' | 'titan' | 'dreadnought' | 'destroyer' | 'flak' | 'interceptor' | 'bomber' | 'collector';
export type Armour = 'strike' | 'light' | 'medium' | 'heavy';
export type DamageKind = 'laser' | 'flak' | 'missile' | 'battery' | 'ion' | 'torpedo';
export type Mount = readonly [side: number, up: number, forward: number];

export interface WeaponSpec {
  kind: DamageKind;
  /** Per hit; for the ion beam, per second while it fires. */
  damage: number;
  range: number;
  cooldown: number;
  speed: number;
  mounts: readonly Mount[];
  salvo?: number;
  /** Ion only: seconds of charging and of sustained fire. */
  charge?: number;
  duration?: number;
  /** Ion only: covers its own flank instead of the bow. */
  broadside?: boolean;
}

export interface ShipSpec {
  name: string;
  role: string;
  armour: Armour;
  hull: number;
  shield: number;
  regen: number;
  speed: number;
  accel: number;
  turn: number;
  radius: number;
  length: number;
  cost: number;
  buildTime: number;
  supply: number;
  /** Craft per order: strike craft launch as a wing. */
  wing: number;
  sensor: number;
  weapons: readonly WeaponSpec[];
  /** Has a hyperspace drive. */
  jump?: boolean;
  /** Repairs the hulls of friendly ships nearby: hull per second, at most `share` of a ship's full hull per second. */
  aura?: { radius: number; rate: number; share: number };
  /** Craft carried inside, launched when an enemy comes near. `rebuild` is seconds per lost craft. */
  hangar?: { cls: ShipClass; size: number; rebuild: number };
}

export const FLAK_BURST_RADIUS = 34;

/** Damage multiplier by weapon and armour. This table is the whole rock-paper-scissors of the game. */
export const DAMAGE_TABLE: Record<DamageKind, Record<Armour, number>> = {
  laser: { strike: 1, light: 0.9, medium: 0.35, heavy: 0.12 },
  flak: { strike: 1, light: 0.5, medium: 0.16, heavy: 0.06 },
  missile: { strike: 0.35, light: 1, medium: 1.25, heavy: 0.8 },
  battery: { strike: 0.22, light: 1, medium: 1, heavy: 0.8 },
  ion: { strike: 0.15, light: 1, medium: 1.3, heavy: 1.5 },
  torpedo: { strike: 0.05, light: 0.8, medium: 1.2, heavy: 2 },
};

export const SPECS: Record<ShipClass, ShipSpec> = {
  mothership: {
    name: 'Mothership', role: 'Command core', armour: 'heavy',
    hull: 15000, shield: 6000, regen: 40, speed: 9, accel: 3, turn: 0.05, radius: 105, length: 300,
    cost: 0, buildTime: 0, supply: 0, wing: 1, sensor: 950,
    weapons: [
      { kind: 'battery', damage: 42, range: 430, cooldown: 0.5, speed: 420, mounts: [[46, 16, 60], [-46, 16, 60], [50, 14, -40], [-50, 14, -40]] },
      { kind: 'flak', damage: 10, range: 250, cooldown: 0.4, speed: 560, mounts: [[30, 30, 20], [-30, 30, 20]] },
    ],
  },
  titan: {
    name: 'Aegis Titan Carrier', role: 'Twin-hull super-carrier', armour: 'heavy',
    hull: 7200, shield: 3200, regen: 30, speed: 24, accel: 6, turn: 0.15, radius: 66, length: 236,
    cost: 4200, buildTime: 60, supply: 18, wing: 1, sensor: 860, jump: true,
    aura: { radius: 320, rate: 30, share: 0.025 },
    hangar: { cls: 'interceptor', size: 8, rebuild: 7 },
    weapons: [
      { kind: 'ion', broadside: true, damage: 310, range: 560, cooldown: 7.5, charge: 1.7, duration: 2.4, speed: 0, mounts: [[52, 4, 30]] },
      { kind: 'ion', broadside: true, damage: 310, range: 560, cooldown: 7.5, charge: 1.7, duration: 2.4, speed: 0, mounts: [[-52, 4, 30]] },
      { kind: 'flak', damage: 11, range: 280, cooldown: 0.3, speed: 600, mounts: [[34, 16, 50], [-34, 16, 50], [34, 16, -50], [-34, 16, -50]] },
    ],
  },
  dreadnought: {
    name: 'Dreadnought', role: 'Ion beam super-capital', armour: 'heavy',
    hull: 4200, shield: 1800, regen: 22, speed: 32, accel: 9, turn: 0.22, radius: 46, length: 170,
    cost: 2400, buildTime: 42, supply: 10, wing: 1, sensor: 720, jump: true,
    weapons: [
      { kind: 'ion', damage: 430, range: 600, cooldown: 8, charge: 1.9, duration: 2.6, speed: 0, mounts: [[0, 0, 88]] },
      { kind: 'battery', damage: 38, range: 390, cooldown: 0.55, speed: 440, mounts: [[19, 9, 30], [-19, 9, 30], [21, 9, -8], [-21, 9, -8], [20, 9, -42], [-20, 9, -42]] },
    ],
  },
  destroyer: {
    name: 'Missile Destroyer', role: 'Long-range striker', armour: 'medium',
    hull: 1500, shield: 650, regen: 14, speed: 46, accel: 15, turn: 0.4, radius: 26, length: 86,
    cost: 950, buildTime: 20, supply: 5, wing: 1, sensor: 760, jump: true,
    weapons: [
      { kind: 'missile', damage: 48, range: 640, cooldown: 6.4, salvo: 8, speed: 210, mounts: [[11, 9, 6], [-11, 9, 6], [11, 9, -8], [-11, 9, -8]] },
    ],
  },
  flak: {
    name: 'Flak Frigate', role: 'Anti-fighter escort', armour: 'medium',
    hull: 1000, shield: 420, regen: 12, speed: 58, accel: 20, turn: 0.55, radius: 20, length: 62,
    cost: 600, buildTime: 14, supply: 4, wing: 1, sensor: 640,
    weapons: [
      { kind: 'flak', damage: 13, range: 300, cooldown: 0.2, speed: 620, mounts: [[7, 8, 14], [-7, 8, 14], [7, 8, -10], [-7, 8, -10]] },
    ],
  },
  interceptor: {
    name: 'Interceptor Wing', role: 'Fast strike swarm', armour: 'strike',
    hull: 62, shield: 0, regen: 0, speed: 150, accel: 150, turn: 2.5, radius: 5, length: 13,
    cost: 360, buildTime: 9, supply: 3, wing: 8, sensor: 700,
    weapons: [{ kind: 'laser', damage: 5, range: 150, cooldown: 0.2, speed: 620, mounts: [[3, 0, 5], [-3, 0, 5]] }],
  },
  bomber: {
    name: 'Plasma Bomber Wing', role: 'Capital killer', armour: 'strike',
    hull: 115, shield: 30, regen: 3, speed: 100, accel: 85, turn: 1.6, radius: 7, length: 17,
    cost: 520, buildTime: 13, supply: 4, wing: 5, sensor: 560,
    weapons: [{ kind: 'torpedo', damage: 125, range: 240, cooldown: 7, speed: 175, mounts: [[4, -2, 4], [-4, -2, 4]] }],
  },
  collector: {
    name: 'Resource Collector', role: 'Autonomous ore harvester', armour: 'light',
    hull: 340, shield: 90, regen: 6, speed: 78, accel: 42, turn: 1.1, radius: 11, length: 27,
    cost: 260, buildTime: 7, supply: 1, wing: 1, sensor: 480,
    weapons: [],
  },
};

export const SHIP_CLASSES = Object.keys(SPECS) as ShipClass[];
export const BUILDABLE: readonly ShipClass[] = ['collector', 'interceptor', 'bomber', 'flak', 'destroyer', 'dreadnought', 'titan'];
export const isStrike = (c: ShipClass): boolean => SPECS[c].armour === 'strike';

export const mainRange = (c: ShipClass): number => SPECS[c].weapons[0]?.range ?? 0;
