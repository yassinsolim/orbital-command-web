import { beforeEach, describe, expect, it } from 'vitest';
import { SPECS } from '../ships/specs';
import { v3 } from '../sim/vec';
import { CARGO_CAP, QUEUE_CAP, SUPPLY_CAP, World } from '../sim/world';

let w: World;
const run = (seconds: number): void => {
  for (let i = 0; i < seconds * 30; i++) w.step();
};

beforeEach(() => {
  w = new World(9);
  w.spawn('mothership', 0, v3());
});

describe('harvesting', () => {
  it('mines without orders, carries ore home and banks exactly what left the rock', () => {
    const rock = w.addAsteroid(v3(400, 0, 0), 20, 1000);
    const c = w.spawn('collector', 0, v3(150, 0, 0));
    run(90);
    const t = w.teams[0];
    expect(t.harvested).toBeGreaterThanOrEqual(CARGO_CAP);
    expect(t.harvested + c.cargo).toBeCloseTo(1000 - rock.ore, 3);
    expect(t.credits).toBeGreaterThan(t.harvested);
  });

  it('moves to the next rock when one runs out', () => {
    const small = w.addAsteroid(v3(260, 0, 0), 15, 40);
    const big = w.addAsteroid(v3(600, 0, 0), 20, 1000);
    w.spawn('collector', 0, v3(150, 0, 0));
    run(60);
    expect(small.ore).toBe(0);
    expect(big.ore).toBeLessThan(1000);
  });

  it('works the rock the player picked', () => {
    const near = w.addAsteroid(v3(260, 0, 0), 15, 500);
    const far = w.addAsteroid(v3(0, 0, 600), 15, 500);
    const c = w.spawn('collector', 0, v3(150, 0, 0));
    w.orderHarvest([c.id], far.id);
    run(25);
    expect(near.ore).toBe(500);
    expect(far.ore).toBeLessThan(500);
  });
});

describe('production', () => {
  it('takes the price at once and launches a full wing when the time is up', () => {
    w.teams[0].credits = 1000;
    expect(w.enqueue(0, 'interceptor')).toBeNull();
    expect(w.teams[0].credits).toBe(1000 - SPECS.interceptor.cost);
    run(SPECS.interceptor.buildTime - 1);
    expect(w.count(0, 'interceptor')).toBe(0);
    run(2);
    expect(w.count(0, 'interceptor')).toBe(SPECS.interceptor.wing);
    expect(new Set(w.ships.filter((s) => s.cls === 'interceptor').map((s) => s.wing)).size).toBe(1);
    expect(w.teams[0].queue).toHaveLength(0);
  });

  it('builds one unit at a time, in order', () => {
    w.teams[0].credits = 5000;
    w.enqueue(0, 'flak');
    w.enqueue(0, 'collector');
    run(SPECS.flak.buildTime - 1);
    expect(w.teams[0].queue[1].progress).toBe(0);
    run(2);
    expect([w.count(0, 'flak'), w.count(0, 'collector')]).toEqual([1, 0]);
  });

  it('refuses without ore, without room, without a Mothership, and for a Mothership', () => {
    const t = w.teams[0];
    t.credits = SPECS.dreadnought.cost - 1;
    expect(w.enqueue(0, 'dreadnought')).toBe('Not enough ore');
    expect(t.credits).toBe(SPECS.dreadnought.cost - 1);
    t.credits = 1e6;
    expect(w.enqueue(0, 'mothership')).not.toBeNull();
    for (let i = 0; i < QUEUE_CAP; i++) expect(w.enqueue(0, 'collector')).toBeNull();
    expect(w.enqueue(0, 'collector')).toBe('Queue is full');
    w.teams[1].credits = 1e6;
    expect(w.enqueue(1, 'flak')).toBe('No Mothership');
  });

  it('counts ships in the queue toward the fleet limit', () => {
    w.teams[0].credits = 1e6;
    while (w.supply(0) + SPECS.flak.supply <= SUPPLY_CAP) w.spawn('flak', 0, v3(0, 0, 900));
    const room = SUPPLY_CAP - w.supply(0);
    for (let i = 0; i < room; i++) expect(w.enqueue(0, 'collector')).toBeNull();
    expect(w.enqueue(0, 'collector')).toBe('Fleet limit reached');
  });

  it('refunds a cancelled unit in full and ignores a bad index', () => {
    w.teams[0].credits = 1000;
    w.enqueue(0, 'flak');
    w.cancel(0, 5);
    expect(w.teams[0].queue).toHaveLength(1);
    w.cancel(0, 0);
    expect(w.teams[0].credits).toBe(1000);
  });
});
