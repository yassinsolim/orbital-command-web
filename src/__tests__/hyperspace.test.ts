import { describe, expect, it } from 'vitest';
import { SPECS } from '../ships/specs';
import { JUMP_COOLDOWN, JUMP_TIME, clipPlane, jumpCost, jumpWindows, type JumpPhase } from '../sim/hyperspace';
import { dist, v3, type V3 } from '../sim/vec';
import { TICK, World, type GameEvent, type Ship } from '../sim/world';

const DEST = v3(1500, 0, 400);

function setup(credits = 1000): { w: World; s: Ship } {
  const w = new World(1);
  w.teams[0].credits = credits;
  return { w, s: w.spawn('dreadnought', 0, v3()) };
}

const until = (w: World, done: () => boolean, limit = 30): void => {
  const end = w.time + limit;
  while (!done()) {
    if (w.time > end) throw new Error('Timed out');
    w.step();
  }
};

describe('hyperspace jump', () => {
  it('takes its phases in order, each for its own time', () => {
    const { w, s } = setup();
    expect(w.orderJump([s.id], DEST)).toBeNull();
    const spent = new Map<JumpPhase, number>();
    until(w, () => {
      const j = w.jumps[0];
      if (j) spent.set(j.phase, (spent.get(j.phase) ?? 0) + TICK);
      return !j;
    });
    expect([...spent.keys()]).toEqual(['open', 'depart', 'transit', 'arrive', 'close']);
    for (const [phase, t] of spent) expect(Math.abs(t - JUMP_TIME[phase])).toBeLessThan(TICK * 2);
  });

  it('puts the ship at the destination, at rest', () => {
    const { w, s } = setup();
    w.orderJump([s.id], DEST);
    until(w, () => s.jump === null);
    expect(dist(s.pos, DEST)).toBeLessThan(1);
    expect(s.phased).toBe(false);
    for (let i = 0; i < 60; i++) w.step();
    expect(dist(s.pos, DEST)).toBeLessThan(20);
  });

  it('takes ore once, more for a heavier ship and a longer way', () => {
    const { w, s } = setup();
    w.orderJump([s.id], DEST);
    expect(w.teams[0].credits).toBe(1000 - jumpCost(SPECS.dreadnought.supply, Math.hypot(1500, 400)));
    expect(jumpCost(SPECS.titan.supply, 1000)).toBeGreaterThan(jumpCost(SPECS.dreadnought.supply, 1000));
    expect(jumpCost(10, 3000)).toBeGreaterThan(jumpCost(10, 1000));
  });

  it('refuses without ore, without a drive and over a short way, and takes nothing', () => {
    const poor = setup(5);
    expect(poor.w.orderJump([poor.s.id], DEST)).toBe('Not enough ore to jump');
    expect(poor.w.teams[0].credits).toBe(5);
    expect(poor.s.jump).toBeNull();
    const { w, s } = setup();
    expect(w.orderJump([w.spawn('flak', 0, v3()).id], DEST)).toBe('No ship with a jump drive');
    expect(w.orderJump([s.id], v3(100, 0, 0))).toBe('Too close to jump');
    expect(w.teams[0].credits).toBe(1000);
  });

  it('needs to cool down before the next jump', () => {
    const { w, s } = setup();
    w.orderJump([s.id], DEST);
    until(w, () => s.jump === null);
    const landed = w.time;
    expect(w.orderJump([s.id], v3())).toMatch(/^Jump drive ready in \d+ s$/);
    until(w, () => w.orderJump([s.id], v3()) === null, JUMP_COOLDOWN + 5);
    expect(w.time - landed).toBeCloseTo(JUMP_COOLDOWN, 0);
  });

  it('cannot be hit while it is in hyperspace, but can be at the window', () => {
    const { w, s } = setup();
    w.orderJump([s.id], DEST);
    w.damage(s, 50, 'battery', 1, s.pos);
    expect(s.shield).toBeLessThan(s.spec.shield);
    until(w, () => s.phased);
    const before = s.shield + s.hull;
    w.damage(s, 500, 'battery', 1, s.pos);
    expect(s.shield + s.hull).toBe(before);
  });

  it('opens a window on each side and cuts the hull off at the window', () => {
    const { w, s } = setup();
    w.orderJump([s.id], v3(1500, 0, 0));
    until(w, () => s.jump!.phase === 'depart');
    const [entrance, exit] = jumpWindows(s.jump!);
    expect(entrance.exit).toBe(false);
    expect(exit.exit).toBe(true);
    const visible = (p: V3): boolean => {
      const [a, b, c, d] = clipPlane(s.jump!);
      return a * p.x + b * p.y + c * p.z + d >= 0;
    };
    const { pos, nx, nz } = entrance;
    expect(visible(v3(pos.x - nx * 5, 0, pos.z - nz * 5))).toBe(true);
    expect(visible(v3(pos.x + nx * 5, 0, pos.z + nz * 5))).toBe(false);
    until(w, () => s.jump!.phase === 'arrive');
    const out = jumpWindows(s.jump!)[0];
    expect(visible(v3(out.pos.x + out.nx * 5, 0, out.pos.z + out.nz * 5))).toBe(true);
    expect(visible(v3(out.pos.x - out.nx * 5, 0, out.pos.z - out.nz * 5))).toBe(false);
  });

  it('brings a group out apart from each other', () => {
    const { w, s } = setup(5000);
    const all = [s, w.spawn('titan', 0, v3(0, 0, 300)), w.spawn('destroyer', 0, v3(0, 0, -200))];
    expect(w.orderJump(all.map((x) => x.id), v3(2000, 0, 0))).toBeNull();
    until(w, () => all.every((x) => !x.jump));
    for (const a of all) for (const b of all) if (a !== b) expect(dist(a.pos, b.pos)).toBeGreaterThan(a.spec.radius + b.spec.radius);
  });
});

describe('jumping in from the build queue', () => {
  const yard = (): World => {
    const w = new World(1);
    w.spawn('mothership', 0, v3());
    w.teams[0].credits = 10000;
    return w;
  };

  it('launches the finished ship through a window at the chosen point', () => {
    const w = yard();
    w.enqueue(0, 'destroyer');
    const before = w.teams[0].credits;
    expect(w.routeQueue(0, DEST)).toBeNull();
    expect(w.teams[0].credits).toBeLessThan(before);
    const events: GameEvent[] = [];
    until(w, () => {
      events.push(...w.events.splice(0));
      return w.ships.some((s) => s.cls === 'destroyer' && !s.jump);
    }, 40);
    expect(dist(w.ships.find((s) => s.cls === 'destroyer')!.pos, DEST)).toBeLessThan(5);
    expect(events.filter((e) => e.type === 'hyperspace').map((e) => e.stage)).toEqual(['open', 'arrive']);
  });

  it('refunds the jump with the ship and refuses a queue without capital ships', () => {
    const w = yard();
    w.enqueue(0, 'flak');
    expect(w.routeQueue(0, DEST)).toBe('No capital ship in the queue');
    w.cancel(0, 0);
    w.enqueue(0, 'dreadnought');
    w.routeQueue(0, DEST);
    w.routeQueue(0, v3(-900, 0, 0));
    w.cancel(0, 0);
    expect(w.teams[0].credits).toBe(10000);
  });
});
