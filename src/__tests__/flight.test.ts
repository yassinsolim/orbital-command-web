import { describe, expect, it } from 'vitest';
import { FIGHTER_BOIDS, boidSteer } from '../sim/boids';
import { FORMATIONS, formationSlots, placeFormation } from '../sim/formations';
import { dist, v3 } from '../sim/vec';
import { World } from '../sim/world';

const boid = (x: number, y = 0, z = 0, vx = 0, vy = 0, vz = 0) => ({ pos: v3(x, y, z), vel: v3(vx, vy, vz) });

describe('boids', () => {
  it('ignores itself and craft out of view', () => {
    const me = boid(0);
    expect(boidSteer(v3(), me, [me, boid(FIGHTER_BOIDS.view + 1, 0, 0, 50)])).toEqual(v3());
  });

  it('pushes away from a craft that is too close', () => {
    expect(boidSteer(v3(), boid(0), [boid(4)]).x).toBeLessThan(0);
  });

  it('pulls toward a distant wingmate', () => {
    expect(boidSteer(v3(), boid(0), [boid(100)]).x).toBeGreaterThan(0);
  });

  it('turns toward the heading of the flock', () => {
    const out = boidSteer(v3(), boid(0), [boid(40, 0, 0, 0, 0, 80), boid(-40, 0, 0, 0, 0, 80)]);
    expect(out.z).toBeGreaterThan(0.3);
    expect(Math.abs(out.x)).toBeLessThan(1e-9);
  });

  it('stays finite when two craft share one point', () => {
    const out = boidSteer(v3(), boid(0), [boid(0)]);
    expect(Number.isFinite(out.x + out.y + out.z)).toBe(true);
  });

  it('keeps a wing together and apart on a long flight', () => {
    const w = new World(4);
    const wing = w.spawnUnit('interceptor', 0, v3(-1500, 0, 0));
    w.orderMove(wing.map((s) => s.id), v3(1500, 0, 0));
    for (let i = 0; i < 30 * 12; i++) w.step();
    const lead = wing[0];
    expect(lead.pos.x).toBeGreaterThan(0);
    for (const s of wing) expect(dist(s.pos, lead.pos)).toBeLessThan(150);
    for (const a of wing) for (const b of wing) if (a !== b) expect(dist(a.pos, b.pos)).toBeGreaterThan(3);
  });
});

describe('formations', () => {
  it.each(FORMATIONS)('%s gives every ship its own slot', (f) => {
    for (const n of [0, 1, 2, 5, 13, 40]) {
      const slots = formationSlots(f, n, 60);
      expect(slots).toHaveLength(n);
      for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) expect(dist(slots[i], slots[j])).toBeGreaterThan(20);
    }
  });

  it('delta: leader at the tip, symmetric wings behind', () => {
    const s = formationSlots('delta', 5, 50);
    expect(Math.hypot(s[0].x, s[0].y, s[0].z)).toBe(0);
    expect(s.slice(1).every((p) => p.z < 0)).toBe(true);
    expect(s[1].x).toBe(-s[2].x);
    expect(s[3].z).toBeLessThan(s[1].z);
  });

  it('wall: flat, centred, wider than tall', () => {
    const s = formationSlots('wall', 11, 50);
    expect(s.every((p) => p.z === 0)).toBe(true);
    const span = (k: 'x' | 'y') => Math.max(...s.map((p) => p[k])) - Math.min(...s.map((p) => p[k]));
    expect(span('x')).toBeGreaterThan(span('y'));
    expect(s.reduce((n, p) => n + p.x, 0)).toBeCloseTo(0);
  });

  it('sphere: everyone at one distance from the leader, on all sides', () => {
    const s = formationSlots('sphere', 21, 50);
    const r = s.slice(1).map((p) => Math.hypot(p.x, p.y, p.z));
    expect(Math.max(...r) - Math.min(...r)).toBeLessThan(1e-6);
    for (const k of ['x', 'y', 'z'] as const) {
      expect(Math.max(...s.map((p) => p[k]))).toBeGreaterThan(r[0] * 0.7);
      expect(Math.min(...s.map((p) => p[k]))).toBeLessThan(-r[0] * 0.7);
    }
  });

  it('claw: four talons that reach forward and open outward', () => {
    const s = formationSlots('claw', 9, 50);
    expect(new Set(s.slice(1, 5).map((p) => `${Math.sign(p.x)},${Math.sign(p.y)}`)).size).toBe(4);
    for (let i = 1; i <= 4; i++) {
      expect(s[i + 4].z).toBeGreaterThan(s[i].z);
      expect(Math.hypot(s[i + 4].x, s[i + 4].y)).toBeGreaterThan(Math.hypot(s[i].x, s[i].y));
    }
  });

  it('turns to face the heading, and survives a zero heading', () => {
    const [lead, wingman] = placeFormation('delta', 2, 50, v3(100, 20, 0), v3(1, 0, 0));
    expect(lead).toEqual(v3(100, 20, 0));
    expect(wingman.x).toBeLessThan(100);
    for (const p of placeFormation('wall', 4, 50, v3(), v3())) expect(Number.isFinite(p.x + p.y + p.z)).toBe(true);
  });

  it('capital ships arrive on their slots', () => {
    const w = new World(2);
    const ids = [-80, 0, 80].map((z) => w.spawn('flak', 0, v3(0, 0, z)).id);
    w.orderMove(ids, v3(500, 0, 0), 'wall');
    const slots = ids.map((id) => {
      const o = w.byId.get(id)!.order;
      return o.type === 'move' ? { ...o.point } : v3();
    });
    for (let i = 0; i < 30 * 40; i++) w.step();
    ids.forEach((id, i) => expect(dist(w.byId.get(id)!.pos, slots[i])).toBeLessThan(40));
  });
});
