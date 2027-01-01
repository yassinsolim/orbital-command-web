import { describe, expect, it } from 'vitest';
import { SPECS } from '../ships/specs';
import { counterAdvice, fleetMix } from '../sim/telemetry';
import { dist, v3 } from '../sim/vec';
import { World } from '../sim/world';

const run = (w: World, seconds: number): void => {
  const end = w.time + seconds;
  while (w.time < end) w.step();
};

describe('Aegis Titan repair aura', () => {
  it('mends friendly hulls in range and nothing else', () => {
    const w = new World(1);
    const titan = w.spawn('titan', 0, v3());
    const near = w.spawn('destroyer', 0, v3(0, 0, 200));
    const far = w.spawn('destroyer', 0, v3(0, 0, 900));
    for (const s of [titan, near, far]) s.hull *= 0.5;
    const before = [titan, near, far].map((s) => s.hull);
    run(w, 4);
    const { rate, share } = SPECS.titan.aura!;
    expect(near.hull - before[1]).toBeCloseTo(Math.min(rate, near.spec.hull * share) * 4, -1);
    expect(near.hull).toBeGreaterThan(before[1]);
    expect(titan.hull).toBe(before[0]);
    expect(far.hull).toBe(before[2]);
  });

  it('does not stack and stops at a full hull', () => {
    const gain = (titans: number): number => {
      const w = new World(1);
      for (let i = 0; i < titans; i++) w.spawn('titan', 0, v3(i * 200 - 100, 0, 0));
      const s = w.spawn('destroyer', 0, v3(0, 0, 180));
      s.hull = s.spec.hull / 2;
      run(w, 2);
      return s.hull - s.spec.hull / 2;
    };
    expect(gain(2)).toBeCloseTo(gain(1), 5);
    const w = new World(1);
    w.spawn('titan', 0, v3());
    const s = w.spawn('destroyer', 0, v3(0, 0, 180));
    s.hull -= 1;
    run(w, 3);
    expect(s.hull).toBe(s.spec.hull);
  });
});

describe('Aegis Titan broadside lances', () => {
  const firing = (targets: [number, number][]): Set<number> => {
    const w = new World(2);
    const titan = w.spawn('titan', 0, v3(), v3(0, 0, 1));
    w.setStance([titan.id], 'hold');
    for (const [x, z] of targets) w.spawn('mothership', 1, v3(x, 0, z));
    const lances = new Set<number>();
    while (w.time < 8) {
      w.step();
      for (const b of w.beams.values()) if (b.ship === titan.id && b.firing) lances.add(b.weapon);
    }
    return lances;
  };

  it('fire at the same time at enemies on both flanks', () => {
    expect([...firing([[450, 0], [-450, 0]])].sort()).toEqual([0, 1]);
  });

  it('each cover only their own flank', () => {
    const right = firing([[450, 0]]);
    const left = firing([[-450, 0]]);
    expect(right.size).toBe(1);
    expect(left.size).toBe(1);
    expect([...right][0]).not.toBe([...left][0]);
  });
});

describe('Aegis Titan hangar', () => {
  it('launches its wing when an enemy comes near, not before, at no cost in fleet points', () => {
    const w = new World(3);
    const titan = w.spawn('titan', 0, v3());
    run(w, 5);
    expect(w.count(0, 'interceptor')).toBe(0);
    w.spawn('flak', 1, v3(700, 0, 0));
    run(w, 2);
    expect(w.count(0, 'interceptor')).toBe(SPECS.titan.hangar!.size);
    expect(w.supply(0)).toBe(SPECS.titan.supply);
    expect(w.ships.filter((s) => s.cls === 'interceptor').every((s) => s.carrier === titan.id)).toBe(true);
  });

  it('replaces lost craft and takes the wing along on a jump', () => {
    const w = new World(4);
    w.teams[0].credits = 5000;
    const titan = w.spawn('titan', 0, v3());
    const bait = w.spawn('mothership', 1, v3(800, 0, 0));
    run(w, 2);
    const wing = (): typeof w.ships => w.ships.filter((s) => s.carrier === titan.id);
    wing()[0].hull = 0;
    w.step();
    expect(wing()).toHaveLength(7);
    run(w, SPECS.titan.hangar!.rebuild + 3);
    expect(wing()).toHaveLength(8);
    bait.hull = 0;
    run(w, 6);
    w.orderJump([titan.id], v3(-2000, 0, 0));
    while (titan.jump) w.step();
    for (const c of wing()) {
      expect(c.phased).toBe(false);
      expect(dist(c.pos, titan.pos)).toBeLessThan(300);
    }
  });
});

describe('fleet balance', () => {
  it('weighs roles by fleet points and ignores Motherships and collectors', () => {
    const w = new World(5);
    w.spawn('mothership', 1, v3());
    w.spawn('collector', 1, v3(200, 0, 0));
    expect(fleetMix(w, 1).points).toBe(0);
    expect(counterAdvice(w, fleetMix(w, 1))).toBeNull();
    w.spawnUnit('interceptor', 1, v3(400, 0, 0));
    w.spawn('dreadnought', 1, v3(600, 0, 0));
    const mix = fleetMix(w, 1);
    expect(mix.count).toEqual({ fighter: 8, frigate: 0, destroyer: 0, capital: 1 });
    expect(mix.share.fighter + mix.share.capital).toBeCloseTo(1);
    expect(mix.share.capital).toBeCloseTo(SPECS.dreadnought.supply / (SPECS.dreadnought.supply + SPECS.interceptor.supply));
  });

  it('names the counter to the largest enemy role until the fleet has it', () => {
    const w = new World(6);
    w.spawnUnit('interceptor', 1, v3(400, 0, 0));
    expect(counterAdvice(w, fleetMix(w, 1))).toMatchObject({ threat: 'fighter', cls: 'flak', covered: false });
    for (let i = 0; i < 3; i++) w.spawn('flak', 0, v3(0, 0, i * 90));
    expect(counterAdvice(w, fleetMix(w, 1))!.covered).toBe(true);
  });
});
