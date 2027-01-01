import { describe, expect, it } from 'vitest';
import { DAMAGE_TABLE, SPECS, type ShipClass } from '../ships/specs';
import { applyHit } from '../sim/combat';
import { v3 } from '../sim/vec';
import { World, type Team } from '../sim/world';

type Force = [ShipClass, number];

/** Two forces meet head on, with no Motherships. Returns the share of each side's ships that is left. */
function duel(a: Force, b: Force, seed: number, seconds = 240): [number, number] {
  const w = new World(seed);
  for (const [team, [cls, units]] of [[0, a], [1, b]] as [Team, Force][]) {
    const x = team === 0 ? -450 : 450;
    const ids = Array.from({ length: units }, (_, i) => w.spawnUnit(cls, team, v3(x, 0, (i - (units - 1) / 2) * 110))).flat().map((s) => s.id);
    w.orderMove(ids, v3(-x, 0, 0), 'wall', true);
  }
  const start = [w.count(0), w.count(1)];
  while (w.time < seconds && w.count(0) > 0 && w.count(1) > 0) w.step();
  return [w.count(0) / start[0], w.count(1) / start[1]];
}

const cost = ([cls, n]: Force): number => SPECS[cls].cost * n;
const SEEDS = [1, 2, 3, 4, 5];

describe('damage', () => {
  it('takes shields first and spills the rest into the hull', () => {
    const s = { shield: 30, hull: 100 };
    expect(applyHit(s, 50, 'laser', 'strike')).toBe(30);
    expect(s).toEqual({ shield: 0, hull: 80 });
  });

  it('scales by weapon and armour and never leaves a negative hull', () => {
    const s = { shield: 0, hull: 100 };
    applyHit(s, 10, 'torpedo', 'heavy');
    expect(s.hull).toBe(80);
    applyHit(s, 9999, 'torpedo', 'heavy');
    expect(s.hull).toBe(0);
  });

  it('destroys a ship once, counts it and reports it', () => {
    const w = new World();
    const s = w.spawn('flak', 1, v3());
    w.damage(s, 1e6, 'ion', 0, s.pos);
    w.damage(s, 1e6, 'ion', 0, s.pos);
    w.step();
    expect(w.count(1)).toBe(0);
    expect(w.byId.has(s.id)).toBe(false);
    expect([w.teams[0].killed, w.teams[1].lost]).toEqual([1, 1]);
    expect(w.events.filter((e) => e.type === 'death')).toHaveLength(1);
  });

  it('recharges shields only after a quiet spell, and never the hull', () => {
    const w = new World();
    const s = w.spawn('flak', 0, v3());
    w.damage(s, 2000, 'ion', 1, s.pos);
    s.hull = 500;
    for (let i = 0; i < 30 * 5; i++) w.step();
    expect(s.shield).toBe(0);
    for (let i = 0; i < 30 * 5; i++) w.step();
    expect(s.shield).toBeGreaterThan(20);
    expect(s.hull).toBe(500);
  });

  it('ends the battle when a Mothership falls', () => {
    const w = new World();
    w.spawn('mothership', 0, v3(-2000, 0, 0));
    const m = w.spawn('mothership', 1, v3(2000, 0, 0));
    w.damage(m, 1e6, 'ion', 0, m.pos);
    w.step();
    expect(w.winner).toBe(0);
  });
});

describe('counters', () => {
  it.each<[string, Force, Force]>([
    ['flak beats interceptors', ['flak', 3], ['interceptor', 5]],
    ['flak beats bombers', ['flak', 3], ['bomber', 3]],
    ['bombers beat dreadnoughts', ['bomber', 9], ['dreadnought', 2]],
    ['interceptors beat bombers', ['interceptor', 5], ['bomber', 3]],
  ])('%s for about the same ore', (_, winner, loser) => {
    expect(cost(winner) / cost(loser)).toBeLessThan(1.2);
    const won = SEEDS.filter((seed) => {
      const [a, b] = duel(winner, loser, seed);
      return a > b;
    });
    expect(won.length).toBeGreaterThanOrEqual(4);
  }, 30000);

  it('interceptors cannot take a dreadnought that the same ore in bombers kills', () => {
    const [, afterFighters] = duel(['interceptor', 7], ['dreadnought', 1], 1, 60);
    expect(afterFighters).toBe(1);
  });
});

describe('ion beam', () => {
  const setup = (): { w: World; dread: number; near: number; behind: number } => {
    const w = new World(3);
    const d = w.spawn('dreadnought', 0, v3());
    const near = w.spawn('mothership', 1, v3(330, 0, 0));
    const behind = w.spawn('dreadnought', 1, v3(480, 0, 0));
    for (const s of [near, behind]) {
      // Targets that do not move, shoot or recharge.
      s.spec = { ...s.spec, weapons: s.spec.weapons.map((x) => ({ ...x, range: 1 })), speed: 0, regen: 0, shield: 0 };
      s.shield = 0;
      s.stance = 'hold';
    }
    // Spine only: the broadside would blur the measurement.
    d.spec = { ...d.spec, weapons: d.spec.weapons.filter((x) => x.kind === 'ion') };
    d.weapons = d.weapons.filter((_, i) => SPECS.dreadnought.weapons[i].kind === 'ion');
    d.weapons[0].t = 0;
    w.orderAttack([d.id], near.id);
    return { w, dread: d.id, near: near.id, behind: behind.id };
  };

  it('charges without damage, then deals its rated damage for its rated time', () => {
    const { w, dread, near } = setup();
    const ion = SPECS.dreadnought.weapons.find((x) => x.kind === 'ion')!;
    const m = w.byId.get(near)!;
    while (!w.beams.get(dread)?.firing) {
      w.step();
      expect(w.time).toBeLessThan(20);
      if (!w.beams.get(dread)?.firing) expect(m.hull).toBe(SPECS.mothership.hull);
    }
    const before = m.hull;
    while (w.beams.has(dread)) w.step();
    const expected = ion.damage * DAMAGE_TABLE.ion.heavy * ion.duration!;
    expect((before - m.hull) / expected).toBeGreaterThan(0.95);
    expect((before - m.hull) / expected).toBeLessThan(1.05);
  });

  it('pierces: a ship behind the target takes half', () => {
    const { w, dread, near, behind } = setup();
    while (!w.beams.get(dread)?.firing && w.time < 20) w.step();
    while (w.beams.has(dread)) w.step();
    const a = SPECS.mothership.hull - w.byId.get(near)!.hull;
    const b = SPECS.dreadnought.hull - w.byId.get(behind)!.hull;
    expect(a).toBeGreaterThan(0);
    expect(b / a).toBeCloseTo(0.5, 1);
  });
});
