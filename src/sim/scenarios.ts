import { ADMIRALS, Admiral, chooseBuild, type AdmiralId } from '../ai/admiral';
import { SPECS, type ShipClass } from '../ships/specs';
import { Rng } from './rng';
import { v3, type V3 } from './vec';
import { TICK, World, type Team } from './world';

export type ScenarioId = 'skirmish' | 'clash' | 'laststand';

export interface ScenarioInfo {
  id: ScenarioId;
  name: string;
  tag: string;
  blurb: string;
}

export const SCENARIOS: readonly ScenarioInfo[] = [
  { id: 'skirmish', name: 'Nebula Skirmish', tag: 'Balanced', blurb: 'Equal fleets and an asteroid economy. Mine, build, scout, and break the enemy Mothership.' },
  { id: 'clash', name: 'Dreadnought Clash', tag: '100+ ships', blurb: 'Two full capital fleets already in range. No build-up, no mercy.' },
  { id: 'laststand', name: 'Last Stand', tag: 'Wave defence', blurb: 'Nine escalating waves against one Mothership. Every third one tears straight out of hyperspace.' },
];

export const WAVES = 9;
/** Every third wave is led by capital ships that come out of hyperspace close to the Mothership. */
export const BOSS_EVERY = 3;
/** From this wave on, the other waves also send a hyperspace raid against the flank. */
export const RAID_FROM = 5;
const WAVE_GAP = 32;
const PORTAL_RANGE = 950;
const BOSSES: readonly (readonly ShipClass[])[] = [['dreadnought'], ['dreadnought', 'dreadnought'], ['titan', 'dreadnought']];

/** Ore for breaking wave `n`. */
export const bounty = (n: number): number => 300 + n * 100;

export interface BattleOptions {
  scenario: ScenarioId;
  /** Commands the enemy fleet (team 1). */
  admiral: AdmiralId;
  /** Commands team 0 in spectator battles; null for a human player. */
  ally: AdmiralId | null;
  seed: number;
}

/** A running scenario: the world, its admirals and, in Last Stand, the wave director. */
export class Battle {
  readonly world: World;
  readonly admirals: Admiral[] = [];
  wave = 0;
  /** Waves whose bounty has been paid. */
  private paid = 0;
  private nextWave = 14;
  private readonly rng: Rng;

  constructor(readonly opts: BattleOptions) {
    this.world = new World(opts.seed);
    this.rng = new Rng(opts.seed ^ 0x5eed);
    const gap = { skirmish: 1750, clash: 1050, laststand: 0 }[opts.scenario];
    const home: [V3, V3] = [v3(-gap, 0, 0), v3(gap, 0, 0)];
    if (opts.scenario === 'skirmish') this.skirmish(home);
    else if (opts.scenario === 'clash') this.clash(home);
    else this.lastStand();
    const allOut = opts.scenario !== 'skirmish';
    this.admirals.push(new Admiral(ADMIRALS[opts.admiral], 1, home[0], opts.seed + 11, allOut));
    if (opts.ally) this.admirals.push(new Admiral(ADMIRALS[opts.ally], 0, home[1], opts.seed + 23, opts.scenario === 'clash'));
  }

  step(): void {
    for (const a of this.admirals) a.update(this.world);
    this.world.step(TICK);
    if (this.opts.scenario === 'laststand') this.direct();
  }

  /** Seconds until the next wave, or null when none is coming. */
  get nextWaveIn(): number | null {
    return this.opts.scenario === 'laststand' && this.wave < WAVES ? Math.max(0, this.nextWave - this.world.time) : null;
  }

  private base(team: Team, at: V3, credits: number): void {
    const dir = team === 0 ? 1 : -1;
    this.world.spawn('mothership', team, at);
    this.world.teams[team].credits = credits;
    this.world.teams[team].rally = v3(at.x + dir * 330, 0, at.z);
  }

  private place(cls: ShipClass, team: Team, x: number, y: number, z: number): void {
    this.world.spawnUnit(cls, team, v3(x, y, z));
  }

  private skirmish(home: [V3, V3]): void {
    for (const team of [0, 1] as const) {
      const d = team === 0 ? 1 : -1;
      const x = home[team].x;
      this.base(team, home[team], 1600);
      for (const z of [-170, 0, 170]) this.place('collector', team, x + d * 60, 20, z + (z === 0 ? 140 : 0));
      this.place('interceptor', team, x + d * 300, 40, -140);
      this.place('interceptor', team, x + d * 300, 40, 140);
      this.place('bomber', team, x + d * 250, 60, 0);
      this.place('flak', team, x + d * 260, -20, -90);
      this.place('destroyer', team, x + d * 240, -20, 110);
      this.field(v3(x + d * 260, -60, 620), 7, 900);
      this.field(v3(x + d * 420, 50, -760), 6, 900);
    }
    this.field(v3(0, 0, 0), 9, 1600);
  }

  private clash(home: [V3, V3]): void {
    for (const team of [0, 1] as const) {
      const d = team === 0 ? 1 : -1;
      const x = home[team].x;
      this.base(team, home[team], 2500);
      for (let i = 0; i < 5; i++) this.place('dreadnought', team, x + d * 430, (i % 2) * 90 - 45, (i - 2) * 190);
      for (let i = 0; i < 6; i++) this.place('destroyer', team, x + d * 290, 60 - (i % 2) * 120, (i - 2.5) * 160);
      for (let i = 0; i < 6; i++) this.place('flak', team, x + d * 530, (i % 3) * 60 - 60, (i - 2.5) * 170);
      for (let i = 0; i < 4; i++) this.place('interceptor', team, x + d * 600, 130, (i - 1.5) * 240);
      for (let i = 0; i < 3; i++) this.place('bomber', team, x + d * 400, 170, (i - 1) * 260);
      for (const z of [-200, 200]) this.place('collector', team, x - d * 60, 30, z);
      this.field(v3(x - d * 160, -60, 560), 6, 900);
    }
  }

  private lastStand(): void {
    this.base(0, v3(), 2600);
    for (const z of [-150, 0, 150]) this.place('collector', 0, 90, 20, z + (z === 0 ? 220 : 0));
    this.place('flak', 0, 220, 10, -130);
    this.place('flak', 0, 220, 10, 130);
    this.place('destroyer', 0, 190, 40, 0);
    this.place('interceptor', 0, 300, 60, -60);
    this.place('interceptor', 0, 300, 60, 60);
    this.place('bomber', 0, 250, 90, 0);
    this.field(v3(-260, -40, 480), 8, 1200);
    this.field(v3(180, 40, -560), 8, 1200);
  }

  private field(at: V3, rocks: number, ore: number): void {
    for (let i = 0; i < rocks; i++) {
      const a = (i / rocks) * Math.PI * 2 + this.rng.spread(0.4);
      const r = i === 0 ? 0 : this.rng.range(70, 170);
      this.world.addAsteroid(
        v3(at.x + Math.cos(a) * r, at.y + this.rng.spread(45), at.z + Math.sin(a) * r),
        this.rng.range(15, 30), ore * this.rng.range(0.7, 1.3),
      );
    }
  }

  private direct(): void {
    const w = this.world;
    if (w.winner !== null) return;
    const alive = w.count(1);
    if (alive === 0 && this.wave >= WAVES) {
      w.finish(0);
      return;
    }
    if (alive === 0 && this.paid < this.wave) {
      // Waves that overlapped are paid for together.
      let amount = 0;
      while (this.paid < this.wave) amount += bounty(++this.paid);
      w.teams[0].credits += amount;
      w.events.push({ type: 'bounty', n: this.wave, amount });
    }
    if (this.wave >= WAVES) return;
    // A cleared board brings the next wave early, after a short breath.
    if (alive === 0 && this.wave > 0) this.nextWave = Math.min(this.nextWave, w.time + 9);
    if (w.time >= this.nextWave) this.launchWave();
  }

  private launchWave(): void {
    this.wave++;
    this.nextWave = this.world.time + WAVE_GAP + this.wave * 5;
    const boss = this.wave % BOSS_EVERY === 0;
    const raid = !boss && this.wave >= RAID_FROM;
    const a = this.rng.next() * Math.PI * 2;
    const point = (angle: number, r: number): V3 => v3(Math.cos(angle) * r, this.rng.spread(boss ? 60 : 160), Math.sin(angle) * r);
    const inward = (at: V3): V3 => v3(-at.x, 0, -at.z);
    let budget = 800 + this.wave * 620;
    if (boss) {
      // The bosses come on top of a smaller escort.
      budget *= 0.45;
      const bosses = BOSSES[this.wave / BOSS_EVERY - 1];
      bosses.forEach((cls, i) => {
        const at = point(a + (i - (bosses.length - 1) / 2) * 0.24, PORTAL_RANGE);
        this.world.arrive(cls, 1, at, inward(at), i * 0.8);
      });
    }
    if (raid) {
      // Lands well off the axis of the main wave, once that has drawn the defenders out.
      const side = a + (this.rng.next() < 0.5 ? 1 : -1) * this.rng.range(1.7, 2.5);
      for (let i = 0; i < 2; i++) {
        budget -= SPECS.destroyer.cost;
        const at = point(side + (i - 0.5) * 0.14, PORTAL_RANGE);
        this.world.arrive('destroyer', 1, at, inward(at), 9 + i * 0.7);
      }
    }
    const admiral = this.admirals[0];
    const seen = admiral.seenComposition(this.world);
    const own: Partial<Record<ShipClass, number>> = { collector: 99 };
    for (let i = 0; i < 24 && budget > SPECS.interceptor.cost; i++) {
      // The admiral may want something the rest of the budget cannot pay for: spend it on the best escort instead.
      const cls = chooseBuild(admiral.p, own, seen, budget, this.rng) ?? (budget >= SPECS.flak.cost ? 'flak' : 'interceptor');
      budget -= SPECS[cls].cost;
      own[cls] = (own[cls] ?? 0) + SPECS[cls].wing;
      const at = point(a + this.rng.spread(0.35), this.rng.range(1500, 1750));
      this.world.spawnUnit(cls, 1, at, inward(at));
    }
    this.world.events.push({ type: 'wave', n: this.wave, of: WAVES, boss, raid });
  }
}
