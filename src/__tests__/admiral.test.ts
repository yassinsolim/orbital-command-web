import { describe, expect, it } from 'vitest';
import { ADMIRALS, Admiral, chooseBuild, desiredFleet, type AdmiralId, type Composition } from '../ai/admiral';
import { SPECS, isStrike, type ShipClass } from '../ships/specs';
import { Rng } from '../sim/rng';
import { Battle } from '../sim/scenarios';
import { dist, v3 } from '../sim/vec';
import { World } from '../sim/world';

/** What an admiral with plenty of ore buys, as the share of supply per class. */
function purchases(id: AdmiralId, seen: Composition, units = 24): Record<ShipClass, number> {
  const rng = new Rng(5);
  const own: Composition = { collector: 4 };
  const spent: Record<ShipClass, number> = { mothership: 0, titan: 0, dreadnought: 0, destroyer: 0, flak: 0, interceptor: 0, bomber: 0, collector: 0 };
  let total = 0;
  for (let i = 0; i < units; i++) {
    const c = chooseBuild(ADMIRALS[id], own, seen, 1e6, rng)!;
    own[c] = (own[c] ?? 0) + SPECS[c].wing;
    spent[c] += SPECS[c].supply;
    total += SPECS[c].supply;
  }
  for (const c in spent) spent[c as ShipClass] /= total;
  return spent;
}

describe('doctrine', () => {
  it('Vane buys strike craft, Kestrel buys flak and dreadnoughts', () => {
    const vane = purchases('vane', {});
    const kestrel = purchases('kestrel', {});
    expect(vane.interceptor + vane.bomber).toBeGreaterThan(0.6);
    expect(kestrel.dreadnought + kestrel.flak).toBeGreaterThan(0.6);
  });

  it('Solis answers fighters with flak and dreadnoughts with bombers', () => {
    const base = purchases('solis', {});
    expect(purchases('solis', { interceptor: 40 }).flak).toBeGreaterThan(base.flak * 1.5);
    expect(purchases('solis', { dreadnought: 4 }).bomber).toBeGreaterThan(base.bomber * 1.5);
  });

  it('everyone counters what they scouted, Solis the most, and nobody a single contact', () => {
    const shift = (id: AdmiralId): number => desiredFleet(ADMIRALS[id], { dreadnought: 9 }).bomber! - ADMIRALS[id].doctrine.bomber!;
    expect(shift('vane')).toBeGreaterThan(0);
    expect(shift('kestrel')).toBeGreaterThan(0);
    expect(shift('solis')).toBeGreaterThan(Math.max(shift('vane'), shift('kestrel')) * 2);
    for (const p of Object.values(ADMIRALS)) expect(desiredFleet(p, { interceptor: 2 })).toEqual(p.doctrine);
  });

  it('rebuilds miners first and saves when it cannot pay', () => {
    expect(chooseBuild(ADMIRALS.kestrel, { dreadnought: 3 }, {}, 300, new Rng(1))).toBe('collector');
    expect(chooseBuild(ADMIRALS.kestrel, { collector: 4 }, {}, 100, new Rng(1))).toBeNull();
  });
});

describe('countering only what the sensors saw', () => {
  /** An admiral with a Mothership, and four enemy dreadnoughts `range` away from it. */
  const scouted = (range: number): Composition => {
    const w = new World(1);
    w.spawn('mothership', 1, v3());
    for (let i = 0; i < 4; i++) w.spawn('dreadnought', 0, v3(range, 0, i * 120));
    const a = new Admiral(ADMIRALS.solis, 1, v3(-3000, 0, 0), 3);
    a.observe(w);
    w.time = 6;
    return a.seenComposition(w);
  };

  it('builds bombers against scouted dreadnoughts, and keeps the doctrine when they were never seen', () => {
    expect(desiredFleet(ADMIRALS.solis, scouted(700)).bomber!).toBeGreaterThan(ADMIRALS.solis.doctrine.bomber! + 3);
    expect(desiredFleet(ADMIRALS.solis, scouted(2500))).toEqual(ADMIRALS.solis.doctrine);
  });

  it('cannot see a ship in hyperspace, and learns of it once it is out', () => {
    const w = new World(1);
    w.spawn('mothership', 1, v3());
    const s = w.arrive('dreadnought', 0, v3(600, 0, 0), v3(-1, 0, 0));
    const a = new Admiral(ADMIRALS.solis, 1, v3(-3000, 0, 0), 3);
    a.observe(w);
    expect(a.intel.size).toBe(0);
    while (s.phased) w.step();
    a.observe(w);
    expect(a.intel.has(s.id)).toBe(true);
  });

  it('gives up the chase when the target jumps away, and searches where it was last seen', () => {
    const w = new World(1);
    w.spawn('mothership', 1, v3());
    const hunter = w.spawn('destroyer', 1, v3(300, 0, 0));
    const prey = w.spawn('dreadnought', 0, v3(700, 0, 0));
    const a = new Admiral(ADMIRALS.solis, 1, v3(-3000, 0, 0), 3);
    a.observe(w);
    w.orderAttack([hunter.id], prey.id);
    prey.pos.x = 3900;
    for (let i = 0; i < 300; i++) {
      w.time += 1 / 30;
      a.update(w);
    }
    expect(hunter.order).not.toMatchObject({ type: 'attack', target: prey.id });
    expect(a.intel.get(prey.id)!.pos.x).toBe(700);
  });
});

describe('fair play', () => {
  const scene = (enemyX: number): { w: World; a: Admiral; enemy: number } => {
    const w = new World(1);
    w.spawn('mothership', 1, v3());
    const enemy = w.spawn('dreadnought', 0, v3(enemyX, 0, 0)).id;
    return { w, a: new Admiral(ADMIRALS.solis, 1, v3(-3000, 0, 0), 3), enemy };
  };

  it('knows nothing beyond its sensors', () => {
    const { w, a } = scene(SPECS.mothership.sensor + 50);
    a.observe(w);
    expect(a.intel.size).toBe(0);
  });

  it('needs time to take in a new contact', () => {
    const { w, a } = scene(SPECS.mothership.sensor - 50);
    a.observe(w);
    expect(a.intel.size).toBe(1);
    expect(a.seenComposition(w)).toEqual({});
    w.time = 5;
    expect(a.seenComposition(w)).toEqual({ dreadnought: 1 });
  });

  it('remembers where a contact was, not where it went, and forgets in the end', () => {
    const { w, a, enemy } = scene(SPECS.mothership.sensor - 50);
    a.observe(w);
    w.byId.get(enemy)!.pos.x = 3000;
    w.time = 10;
    a.observe(w);
    expect(a.intel.get(enemy)!.pos.x).toBe(SPECS.mothership.sensor - 50);
    w.time = 200;
    a.observe(w);
    expect(a.intel.size).toBe(0);
  });
});

/** A Nebula Skirmish against a player who does nothing, sampled twice a second. */
function play(admiral: AdmiralId, seconds: number, sample: (w: World) => void): World {
  const b = new Battle({ scenario: 'skirmish', admiral, ally: null, seed: 12 });
  for (let i = 0; i < seconds * 30 && b.world.winner === null; i++) {
    b.step();
    if (i % 15 === 0) sample(b.world);
  }
  return b.world;
}

describe('behaviour in battle', () => {
  it('Vane raids with strike craft, off the centre line, and goes for harvesters', () => {
    let wide = 0;
    let raided = false;
    play('vane', 120, (w) => {
      for (const s of w.ships) {
        if (s.team !== 1 || !isStrike(s.cls)) continue;
        wide = Math.max(wide, Math.abs(s.pos.z));
        raided ||= w.byId.get(s.target)?.cls === 'collector';
      }
    });
    expect(wide).toBeGreaterThan(600);
    expect(raided).toBe(true);
  }, 20000);

  it('Kestrel keeps the line near the Mothership while it builds', () => {
    let worst = 0;
    play('kestrel', 120, (w) => {
      const home = w.mothership(1)!;
      for (const s of w.ships) if (s.team === 1 && ['flak', 'destroyer', 'dreadnought'].includes(s.cls)) worst = Math.max(worst, dist(s.pos, home.pos));
    });
    expect(worst).toBeLessThan(900);
  }, 20000);

  it('Solis sends one wing ahead and keeps the main fleet back', () => {
    let scout = 0;
    let line = 0;
    play('solis', 60, (w) => {
      const home = w.mothership(1)!;
      for (const s of w.ships) {
        if (s.team !== 1) continue;
        const d = dist(s.pos, home.pos);
        if (s.cls === 'interceptor') scout = Math.max(scout, d);
        else if (s.cls === 'flak' || s.cls === 'destroyer') line = Math.max(line, d);
      }
    });
    expect(scout).toBeGreaterThan(1800);
    expect(line).toBeLessThan(900);
  }, 20000);
});
