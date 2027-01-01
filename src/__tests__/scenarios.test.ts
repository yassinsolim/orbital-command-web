import { describe, expect, it } from 'vitest';
import { Battle, WAVES, type BattleOptions } from '../sim/scenarios';

const run = (b: Battle, seconds: number): void => {
  while (b.world.time < seconds && b.world.winner === null) b.step();
};

describe('scenarios', () => {
  it('Dreadnought Clash opens with over 100 ships and equal fleets', () => {
    const w = new Battle({ scenario: 'clash', admiral: 'vane', ally: null, seed: 1 }).world;
    expect(w.ships.length).toBeGreaterThan(100);
    expect(w.count(0)).toBe(w.count(1));
    expect(w.supply(0)).toBe(w.supply(1));
  });

  it('replays exactly from a seed', () => {
    const opts: BattleOptions = { scenario: 'clash', admiral: 'solis', ally: 'vane', seed: 77 };
    const [a, b] = [new Battle(opts), new Battle(opts)];
    run(a, 25);
    run(b, 25);
    const state = (x: Battle) => x.world.ships.map((s) => [s.id, s.pos.x, s.hull, s.shield]);
    expect(state(a)).toEqual(state(b));
  }, 20000);

  it('a spectator clash between two admirals reaches a winner', () => {
    const b = new Battle({ scenario: 'clash', admiral: 'solis', ally: 'vane', seed: 5 });
    run(b, 900);
    expect(b.world.winner).not.toBeNull();
  }, 60000);

  it('an idle player loses a skirmish', () => {
    const b = new Battle({ scenario: 'skirmish', admiral: 'kestrel', ally: null, seed: 3 });
    run(b, 1500);
    expect(b.world.winner).toBe(1);
  }, 60000);

  it('Last Stand sends growing waves and is won when the last one is cleared', () => {
    const b = new Battle({ scenario: 'laststand', admiral: 'vane', ally: null, seed: 3 });
    const sizes: number[] = [];
    while (b.world.winner === null && b.world.time < 1000) {
      const before = b.wave;
      b.step();
      if (b.wave === before) continue;
      const enemies = b.world.ships.filter((s) => s.team === 1);
      sizes.push(enemies.reduce((n, s) => n + s.spec.cost / s.spec.wing, 0));
      for (const s of enemies) s.hull = 0;
    }
    expect(sizes).toHaveLength(WAVES);
    expect(sizes[WAVES - 1]).toBeGreaterThan(sizes[0] * 2);
    expect(b.world.winner).toBe(0);
  });

  it('Last Stand brings capital ships through hyperspace every third wave and raiders in the late ones', () => {
    const b = new Battle({ scenario: 'laststand', admiral: 'solis', ally: null, seed: 8 });
    const jumped: string[][] = [];
    while (b.world.winner === null && b.world.time < 1000) {
      const before = b.wave;
      b.step();
      if (b.wave === before) continue;
      const arriving = b.world.ships.filter((s) => s.team === 1 && s.jump);
      for (const s of arriving) {
        expect(s.phased).toBe(true);
        expect(Math.hypot(s.pos.x, s.pos.z)).toBeLessThan(1000);
      }
      jumped.push(arriving.map((s) => s.cls));
      for (const s of b.world.ships) if (s.team === 1) s.hull = 0;
    }
    const raid = ['destroyer', 'destroyer'];
    expect(jumped).toEqual([
      [], [], ['dreadnought'], [], raid, ['dreadnought', 'dreadnought'], raid, raid, ['titan', 'dreadnought'],
    ]);
  });

  it('Last Stand pays a growing bounty once per broken wave', () => {
    const b = new Battle({ scenario: 'laststand', admiral: 'vane', ally: null, seed: 3 });
    const paid: [number, number][] = [];
    while (b.world.winner === null && b.world.time < 1000) {
      const credits = b.world.teams[0].credits;
      b.step();
      for (const e of b.world.events.splice(0)) {
        if (e.type !== 'bounty') continue;
        paid.push([e.n, e.amount]);
        expect(b.world.teams[0].credits - credits).toBeGreaterThanOrEqual(e.amount);
      }
      for (const s of b.world.ships) if (s.team === 1) s.hull = 0;
    }
    expect(paid.map((p) => p[0])).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    for (let i = 1; i < paid.length; i++) expect(paid[i][1]).toBeGreaterThan(paid[i - 1][1]);
  });
});
