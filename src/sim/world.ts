import {
  BUILDABLE, DAMAGE_TABLE, FLAK_BURST_RADIUS, SPECS, isStrike, mainRange,
  type DamageKind, type ShipClass, type ShipSpec, type WeaponSpec,
} from '../ships/specs';
import { boidSteer } from './boids';
import { applyHit } from './combat';
import { placeFormation, type Formation } from './formations';
import {
  JUMP_COOLDOWN, JUMP_TIME, MIN_JUMP, arriveTravel, departTravel, jumpCost, jumpGap, jumpWindows,
  type Jump, type JumpPhase,
} from './hyperspace';
import { Rng } from './rng';
import { clamp, clone, copy, dist, distSq, dot, localToWorld, normalize, set, turnToward, v3, type V3 } from './vec';

export type Team = 0 | 1;
export type Stance = 'aggressive' | 'defensive' | 'hold';
export const STANCES: readonly Stance[] = ['aggressive', 'defensive', 'hold'];

export type Order =
  | { type: 'idle' }
  | { type: 'move'; point: V3 }
  | { type: 'attackMove'; point: V3 }
  | { type: 'attack'; target: number }
  | { type: 'guard'; ward: number; offset: V3 }
  | { type: 'harvest'; asteroid: number }
  | { type: 'jump'; point: V3 };

export type OrderType = Order['type'];

interface WeaponState {
  t: number;
  phase: 'ready' | 'charge' | 'fire';
  target: number;
  scan: number;
  mount: number;
}

export interface Ship {
  id: number;
  cls: ShipClass;
  spec: ShipSpec;
  team: Team;
  /** Craft launched together share a wing and are selected and ordered together. 0 = no wing. */
  wing: number;
  pos: V3;
  prev: V3;
  vel: V3;
  fwd: V3;
  prevFwd: V3;
  roll: number;
  prevRoll: number;
  hull: number;
  shield: number;
  order: Order;
  stance: Stance;
  /** Where an idle ship holds station. */
  anchor: V3;
  target: number;
  scan: number;
  weapons: WeaponState[];
  speedCap: number;
  breakT: number;
  breakDir: V3;
  launchT: number;
  lastHit: number;
  cargo: number;
  mining: boolean;
  phase: number;
  jump: Jump | null;
  /** In hyperspace or docked with a jumping carrier: nothing can see, hit or collide with it. */
  phased: boolean;
  /** World time at which the jump drive is ready again. */
  jumpAt: number;
  /** The Titan whose hangar this craft belongs to, or 0. */
  carrier: number;
  hangar: { wing: number; stock: number; build: number; scan: number } | null;
  /** World time of the last repair by an aura. */
  repairedAt: number;
}

export interface Projectile {
  kind: Exclude<DamageKind, 'ion'>;
  team: Team;
  owner: number;
  target: number;
  pos: V3;
  prev: V3;
  vel: V3;
  damage: number;
  speed: number;
  life: number;
  age: number;
  hit: boolean;
  id: number;
}

export interface Beam {
  ship: number;
  /** Index of the lance in the ship's weapons. */
  weapon: number;
  team: Team;
  from: V3;
  to: V3;
  /** 0..1 while charging; 1 while firing. */
  charge: number;
  firing: boolean;
  age: number;
}

export interface Asteroid {
  id: number;
  pos: V3;
  radius: number;
  ore: number;
  maxOre: number;
}

export interface BuildItem {
  cls: ShipClass;
  progress: number;
  /** Set when the finished ship arrives through hyperspace instead of from the hangar bay. */
  jump?: { point: V3; cost: number };
}

export type GameEvent =
  | { type: 'shieldHit'; ship: number; pos: V3; power: number }
  | { type: 'hullHit'; pos: V3; power: number; kind: DamageKind }
  | { type: 'fire'; kind: DamageKind; pos: V3; team: Team }
  | { type: 'charge'; pos: V3; team: Team }
  | { type: 'flakBurst'; pos: V3; team: Team }
  | { type: 'death'; cls: ShipClass; team: Team; pos: V3; vel: V3; fwd: V3; id: number }
  | { type: 'built'; cls: ShipClass; team: Team; pos: V3 }
  | { type: 'deposit'; team: Team; amount: number; pos: V3 }
  | { type: 'underAttack'; team: Team; pos: V3; cls: ShipClass }
  | { type: 'comms'; from: string; text: string; team: Team }
  | { type: 'wave'; n: number; of: number; boss: boolean; raid: boolean }
  | { type: 'bounty'; n: number; amount: number }
  | { type: 'hyperspace'; stage: 'open' | 'arrive'; pos: V3; team: Team; radius: number }
  | { type: 'end'; winner: Team };

export interface TeamState {
  credits: number;
  queue: BuildItem[];
  rally: V3;
  built: number;
  killed: number;
  lost: number;
  harvested: number;
}

export const TICK = 1 / 30;
export const WORLD_RADIUS = 4300;
export const SUPPLY_CAP = 130;
export const QUEUE_CAP = 8;
export const CARGO_CAP = 130;
const MINE_RATE = 24;
const TRICKLE = 6;
const MAX_PROJECTILES = 3000;
const MIN_PITCH = 0.85;

const A = v3();
const B = v3();
const C = v3();
const D = v3();

const newTeam = (): TeamState => ({
  credits: 0, queue: [], rally: v3(), built: 0, killed: 0, lost: 0, harvested: 0,
});

/** Key of a beam in `World.beams`. A ship's first lance uses the ship's own id. */
const beamKey = (ship: number, weapon: number): number => ship + weapon * 1e7;

export interface JumpQuote {
  /** Ships that can jump now. */
  ships: Ship[];
  slots: V3[];
  cost: number;
  /** Why the jump is not possible, or null. */
  refusal: string | null;
}

/**
 * The whole battle, with no rendering or browser dependency. The player and the admirals drive it through the same
 * commands (`order`, `enqueue`, `setStance`), so the AI cannot do anything a person could not.
 */
export class World {
  time = 0;
  readonly ships: Ship[] = [];
  readonly byId = new Map<number, Ship>();
  readonly projectiles: Projectile[] = [];
  readonly beams = new Map<number, Beam>();
  readonly jumps: Jump[] = [];
  readonly asteroids: Asteroid[] = [];
  readonly teams: [TeamState, TeamState] = [newTeam(), newTeam()];
  /** Filled by `step`, emptied by whoever renders the battle. */
  events: GameEvent[] = [];
  winner: Team | null = null;
  readonly rng: Rng;
  private nextId = 1;
  private alertAt: [number, number] = [-99, -99];
  private strike: [Ship[], Ship[]] = [[], []];

  constructor(seed = 1) {
    this.rng = new Rng(seed);
  }

  // ---- Set-up and queries -------------------------------------------------------------------------------------------

  spawn(cls: ShipClass, team: Team, pos: V3, fwd: V3 = v3(team === 0 ? 1 : -1, 0, 0), wing = 0): Ship {
    const spec = SPECS[cls];
    const f = clone(fwd);
    normalize(f);
    const ship: Ship = {
      id: this.nextId++, cls, spec, team, wing,
      pos: clone(pos), prev: clone(pos), vel: v3(), fwd: f, prevFwd: clone(f), roll: 0, prevRoll: 0,
      hull: spec.hull, shield: spec.shield,
      order: cls === 'collector' ? { type: 'harvest', asteroid: 0 } : { type: 'idle' },
      stance: cls === 'mothership' ? 'hold' : 'aggressive',
      anchor: clone(pos), target: 0, scan: this.rng.next() * 0.5,
      weapons: spec.weapons.map((w) => ({
        t: this.rng.next() * Math.min(2.5, w.cooldown), phase: 'ready', target: 0, scan: this.rng.next() * 0.4, mount: 0,
      })),
      speedCap: Infinity, breakT: 0, breakDir: v3(), launchT: 0, lastHit: -99, cargo: 0, mining: false,
      phase: this.rng.next() * Math.PI * 2,
      jump: null, phased: false, jumpAt: 0, carrier: 0, repairedAt: -1,
      hangar: spec.hangar ? { wing: this.nextId++, stock: spec.hangar.size, build: 0, scan: 0 } : null,
    };
    this.ships.push(ship);
    this.byId.set(ship.id, ship);
    return ship;
  }

  /** Spawns everything one build order gives: a single ship, or a full wing of strike craft. */
  spawnUnit(cls: ShipClass, team: Team, pos: V3, fwd?: V3): Ship[] {
    const n = SPECS[cls].wing;
    if (n === 1) return [this.spawn(cls, team, pos, fwd)];
    const wing = this.nextId++;
    return placeFormation('delta', n, 16, pos, fwd ?? v3(team === 0 ? 1 : -1, 0, 0)).map((p) => {
      const s = this.spawn(cls, team, p, fwd, wing);
      copy(s.anchor, pos);
      return s;
    });
  }

  addAsteroid(pos: V3, radius: number, ore: number): Asteroid {
    const a = { id: this.nextId++, pos: clone(pos), radius, ore, maxOre: ore };
    this.asteroids.push(a);
    return a;
  }

  mothership(team: Team): Ship | undefined {
    return this.ships.find((s) => s.team === team && s.cls === 'mothership');
  }

  supply(team: Team): number {
    let n = 0;
    // A carrier's own craft are part of its price and its fleet points.
    for (const s of this.ships) if (s.team === team && !s.carrier) n += s.spec.supply / s.spec.wing;
    return Math.round(n * 10) / 10;
  }

  count(team: Team, cls?: ShipClass): number {
    let n = 0;
    for (const s of this.ships) if (s.team === team && (!cls || s.cls === cls)) n++;
    return n;
  }

  // ---- Commands -----------------------------------------------------------------------------------------------------

  /** Queues a unit and takes its price now. Returns why it was refused, or null. */
  enqueue(team: Team, cls: ShipClass): string | null {
    const t = this.teams[team];
    const spec = SPECS[cls];
    if (!BUILDABLE.includes(cls)) return 'Cannot be built';
    if (!this.mothership(team)) return 'No Mothership';
    if (t.queue.length >= QUEUE_CAP) return 'Queue is full';
    const queued = t.queue.reduce((n, q) => n + SPECS[q.cls].supply, 0);
    if (this.supply(team) + queued + spec.supply > SUPPLY_CAP) return 'Fleet limit reached';
    if (t.credits < spec.cost) return 'Not enough ore';
    t.credits -= spec.cost;
    t.queue.push({ cls, progress: 0 });
    return null;
  }

  /** Removes a queued unit and refunds its full price. */
  cancel(team: Team, index: number): void {
    const [item] = this.teams[team].queue.splice(index, 1);
    if (item) this.teams[team].credits += SPECS[item.cls].cost + (item.jump?.cost ?? 0);
  }

  /** What a jump of these ships would cost, and where each would come out. */
  quoteJump(ids: readonly number[], dest: V3, formation: Formation = 'delta'): JumpQuote {
    const capable = [...this.pick(ids)].filter((s) => s.spec.jump && !s.jump);
    const none = { ships: [], slots: [], cost: 0 };
    if (capable.length === 0) return { ...none, refusal: 'No ship with a jump drive' };
    const ships = capable.filter((s) => this.time >= s.jumpAt && s.launchT <= 0).sort((a, b) => b.spec.radius - a.spec.radius);
    if (ships.length === 0) {
      const wait = Math.min(...capable.map((s) => Math.max(s.jumpAt - this.time, s.launchT)));
      return { ...none, refusal: `Jump drive ready in ${Math.ceil(wait)} s` };
    }
    const point = this.inBounds(dest);
    const centre = v3();
    for (const s of ships) {
      centre.x += s.pos.x / ships.length;
      centre.y += s.pos.y / ships.length;
      centre.z += s.pos.z / ships.length;
    }
    const slots = placeFormation(formation, ships.length, this.spacing(ships.map((s) => [s])), point, v3(point.x - centre.x, 0, point.z - centre.z));
    const cost = ships.reduce((n, s, i) => n + jumpCost(s.spec.supply, dist(s.pos, slots[i])), 0);
    const refusal = dist(centre, point) < MIN_JUMP ? 'Too close to jump' : this.teams[ships[0].team].credits < cost ? 'Not enough ore to jump' : null;
    return { ships, slots, cost, refusal };
  }

  /** Sends every ready ship with a jump drive through hyperspace. Returns why it was refused, or null. */
  orderJump(ids: readonly number[], dest: V3, formation: Formation = 'delta'): string | null {
    const q = this.quoteJump(ids, dest, formation);
    if (q.refusal) return q.refusal;
    this.teams[q.ships[0].team].credits -= q.cost;
    q.ships.forEach((s, i) => {
      const to = q.slots[i];
      const fwd = v3(to.x - s.pos.x, 0, to.z - s.pos.z);
      if (normalize(fwd) < 1) copy(fwd, s.fwd);
      s.order = { type: 'jump', point: clone(to) };
      s.target = 0;
      s.jump = {
        ship: s.id, team: s.team, from: { at: clone(s.pos), fwd: clone(s.fwd) }, to: { at: to, fwd },
        phase: 'open', t: 0, gap: jumpGap(s.spec.length, s.spec.radius), radius: s.spec.radius,
      };
      this.jumps.push(s.jump);
    });
    return null;
  }

  /** Brings a new ship in from outside the battlefield through a window of its own. `delay` holds the window back. */
  arrive(cls: ShipClass, team: Team, at: V3, fwd: V3, delay = 0): Ship {
    const s = this.spawn(cls, team, at, fwd);
    s.phased = true;
    s.order = { type: 'jump', point: clone(at) };
    s.jump = {
      ship: s.id, team, from: null, to: { at: clone(at), fwd: clone(s.fwd) },
      phase: 'open', t: -delay, gap: jumpGap(s.spec.length, s.spec.radius), radius: s.spec.radius,
    };
    this.jumps.push(s.jump);
    return s;
  }

  /** What it would cost to have every queued capital ship arrive at `dest`, after refunds of earlier routes. */
  quoteQueue(team: Team, dest: V3): { cost: number; refusal: string | null } {
    const t = this.teams[team];
    const home = this.mothership(team);
    const items = t.queue.filter((q) => SPECS[q.cls].jump);
    if (!home || items.length === 0) return { cost: 0, refusal: 'No capital ship in the queue' };
    const d = dist(home.pos, this.inBounds(dest));
    const cost = items.reduce((n, q) => n + jumpCost(SPECS[q.cls].supply, d) - (q.jump?.cost ?? 0), 0);
    return { cost, refusal: d < MIN_JUMP ? 'Too close to jump' : t.credits < cost ? 'Not enough ore to jump' : null };
  }

  /** Routes the capital ships in the build queue through hyperspace: each comes out at `dest` when it is finished. */
  routeQueue(team: Team, dest: V3): string | null {
    const { cost, refusal } = this.quoteQueue(team, dest);
    if (refusal) return refusal;
    const t = this.teams[team];
    const home = this.mothership(team)!;
    const point = this.inBounds(dest);
    const items = t.queue.filter((q) => SPECS[q.cls].jump);
    const spacing = Math.max(...items.map((q) => SPECS[q.cls].radius)) * 2.5;
    const slots = placeFormation('delta', items.length, spacing, point, v3(point.x - home.pos.x, 0, point.z - home.pos.z));
    t.credits -= cost;
    items.forEach((q, i) => {
      q.jump = { point: slots[i], cost: jumpCost(SPECS[q.cls].supply, dist(home.pos, point)) };
    });
    return null;
  }

  private inBounds(dest: V3): V3 {
    const r = Math.hypot(dest.x, dest.z);
    const k = r > WORLD_RADIUS ? WORLD_RADIUS / r : 1;
    return v3(dest.x * k, clamp(dest.y, -900, 900), dest.z * k);
  }

  setStance(ids: readonly number[], stance: Stance): void {
    for (const id of ids) {
      const s = this.byId.get(id);
      if (s) s.stance = stance;
    }
  }

  orderAttack(ids: readonly number[], target: number): void {
    for (const s of this.pick(ids)) {
      if (s.spec.weapons.length === 0) continue;
      s.order = { type: 'attack', target };
      s.target = target;
      s.speedCap = Infinity;
      s.breakT = 0;
    }
  }

  orderHarvest(ids: readonly number[], asteroid: number): void {
    for (const s of this.pick(ids)) if (s.cls === 'collector') s.order = { type: 'harvest', asteroid };
  }

  orderStop(ids: readonly number[]): void {
    for (const s of this.pick(ids)) this.idle(s, s.pos);
  }

  orderGuard(ids: readonly number[], ward: number, formation: Formation = 'sphere'): void {
    const w = this.byId.get(ward);
    if (!w) return;
    const units = this.units(ids.filter((id) => id !== ward));
    const slots = placeFormation(formation, units.length, this.spacing(units), v3(), w.fwd);
    units.forEach((unit, i) => {
      const offset = slots[i];
      // Slots near the centre would sit inside the ship they protect.
      const min = w.spec.radius + unit[0].spec.radius + 30;
      const l = normalize(offset);
      const a = (i / units.length) * Math.PI * 2;
      if (l < 1e-6) set(offset, Math.cos(a), 0.2, Math.sin(a));
      const r = Math.max(l, min);
      set(offset, offset.x * r, offset.y * r, offset.z * r);
      for (const s of unit) {
        s.order = { type: 'guard', ward, offset };
        s.speedCap = Infinity;
        s.target = 0;
      }
    });
  }

  /** Moves a group in formation. Large ships take the leading slots and the group keeps the pace of its slowest one. */
  orderMove(ids: readonly number[], dest: V3, formation: Formation = 'delta', attack = false): void {
    const units = this.units(ids);
    if (units.length === 0) return;
    const centre = v3();
    for (const u of units) {
      centre.x += u[0].pos.x / units.length;
      centre.z += u[0].pos.z / units.length;
    }
    const heading = v3(dest.x - centre.x, 0, dest.z - centre.z);
    if (Math.hypot(heading.x, heading.z) < 1) copy(heading, units[0][0].fwd);
    const point = this.inBounds(dest);
    const slots = placeFormation(formation, units.length, this.spacing(units), point, heading);
    let cap = Infinity;
    for (const u of units) if (!isStrike(u[0].cls)) cap = Math.min(cap, u[0].spec.speed * 1.05);
    units.forEach((unit, i) => {
      for (const s of unit) {
        s.order = { type: attack && s.spec.weapons.length > 0 ? 'attackMove' : 'move', point: slots[i] };
        s.speedCap = isStrike(s.cls) ? Infinity : cap;
        s.target = 0;
        s.breakT = 0;
      }
    });
  }

  /** Groups ids into orderable units (a wing counts once), largest first. */
  private units(ids: readonly number[]): Ship[][] {
    const wings = new Map<number, Ship[]>();
    const out: Ship[][] = [];
    for (const s of this.pick(ids)) {
      const w = s.wing ? wings.get(s.wing) : undefined;
      if (w) {
        w.push(s);
        continue;
      }
      const unit = [s];
      if (s.wing) wings.set(s.wing, unit);
      out.push(unit);
    }
    return out.sort((a, b) => b[0].spec.radius - a[0].spec.radius);
  }

  private spacing(units: Ship[][]): number {
    let r = 0;
    for (const u of units) r = Math.max(r, u.length > 1 ? 30 : u[0].spec.radius);
    return Math.max(56, r * 2.5);
  }

  private *pick(ids: readonly number[]): Generator<Ship> {
    for (const id of ids) {
      const s = this.byId.get(id);
      if (s) yield s;
    }
  }

  private idle(s: Ship, at: V3): void {
    s.order = { type: 'idle' };
    copy(s.anchor, at);
    s.speedCap = Infinity;
    s.target = 0;
  }

  // ---- Simulation ---------------------------------------------------------------------------------------------------

  step(dt = TICK): void {
    this.time += dt;
    this.strike[0].length = this.strike[1].length = 0;
    for (const s of this.ships) {
      copy(s.prev, s.pos);
      copy(s.prevFwd, s.fwd);
      s.prevRoll = s.roll;
      if (isStrike(s.cls)) this.strike[s.team].push(s);
    }
    for (const s of this.ships) {
      if (s.hull <= 0 || (s.phased && !s.jump)) continue;
      if (s.shield < s.spec.shield && this.time - s.lastHit > 6) {
        s.shield = Math.min(s.spec.shield, s.shield + s.spec.regen * dt);
      }
      if (s.jump) this.warp(s, s.jump, dt);
      else if (s.launchT > 0) this.launch(s, dt);
      else if (s.cls === 'collector') this.collect(s, dt);
      else {
        this.acquire(s, dt);
        if (isStrike(s.cls)) this.flyStrike(s, dt);
        else this.flyCapital(s, dt);
      }
      if (!s.jump || s.jump.phase === 'open') {
        if (!s.phased) this.fireWeapons(s, dt);
        if (s.hangar && !s.jump) this.runHangar(s, s.hangar, dt);
      }
      s.pos.x += s.vel.x * dt;
      s.pos.y += s.vel.y * dt;
      s.pos.z += s.vel.z * dt;
    }
    this.repair(dt);
    this.closeWindows(dt);
    this.separate(dt);
    this.moveProjectiles(dt);
    this.produce(0, dt);
    this.produce(1, dt);
    this.bury();
  }

  // ---- Hyperspace and carriers --------------------------------------------------------------------------------------

  /** Flies one ship through its jump. The ship sets its own velocity, so the picture stays smooth between ticks. */
  private warp(s: Ship, j: Jump, dt: number): void {
    const next = (phase: JumpPhase): void => {
      j.phase = phase;
      j.t = 0;
    };
    const fly = (g: { at: V3; fwd: V3 }, d: number): void => {
      set(s.vel, (g.at.x + g.fwd.x * d - s.pos.x) / dt, (g.at.y + g.fwd.y * d - s.pos.y) / dt, (g.at.z + g.fwd.z * d - s.pos.z) / dt);
    };
    const waiting = j.t <= 0;
    j.t += dt;
    switch (j.phase) {
      case 'open':
        if (waiting && j.t > 0) for (const w of jumpWindows(j)) this.events.push({ type: 'hyperspace', stage: 'open', pos: w.pos, team: s.team, radius: s.spec.radius });
        if (j.from) {
          this.accelerate(s, 0, 0, 0, s.spec.accel * 2 * dt);
          copy(j.from.at, s.pos);
          copy(j.from.fwd, s.fwd);
        } else set(s.vel, 0, 0, 0);
        if (j.t < JUMP_TIME.open) return;
        if (!j.from) {
          this.emerge(s, j);
          next('arrive');
          return;
        }
        for (let i = 0; i < s.weapons.length; i++) {
          this.beams.delete(beamKey(s.id, i));
          s.weapons[i].phase = 'ready';
        }
        next('depart');
        return;
      case 'depart':
        fly(j.from!, departTravel(j));
        if (j.t < JUMP_TIME.depart) return;
        s.phased = true;
        // Hangar craft dock for the jump.
        for (const c of this.craft(s)) if (dist(c.pos, s.pos) < 700) c.phased = true;
        next('transit');
        return;
      case 'transit':
        set(s.vel, 0, 0, 0);
        if (j.t < JUMP_TIME.transit) return;
        this.emerge(s, j);
        next('arrive');
        return;
      case 'arrive':
        fly(j.to, -arriveTravel(j));
        if (j.t < JUMP_TIME.arrive) return;
        copy(s.pos, j.to.at);
        set(s.vel, 0, 0, 0);
        s.jump = null;
        s.jumpAt = this.time + JUMP_COOLDOWN;
        // An order given during the jump stands. A stop means "here".
        if (s.order.type === 'jump' || s.order.type === 'idle') this.idle(s, s.pos);
        this.undock(s);
        next('close');
    }
  }

  private emerge(s: Ship, j: Jump): void {
    const d = -2 * j.gap;
    const { at, fwd } = j.to;
    set(s.pos, at.x + fwd.x * d, at.y + fwd.y * d, at.z + fwd.z * d);
    copy(s.prev, s.pos);
    copy(s.fwd, fwd);
    copy(s.prevFwd, fwd);
    s.roll = s.prevRoll = 0;
    s.phased = false;
    this.events.push({ type: 'hyperspace', stage: 'arrive', pos: clone(at), team: s.team, radius: s.spec.radius });
  }

  private closeWindows(dt: number): void {
    for (let i = this.jumps.length - 1; i >= 0; i--) {
      const j = this.jumps[i];
      if (j.phase === 'close' && (j.t += dt) >= JUMP_TIME.close) this.jumps.splice(i, 1);
    }
  }

  private craft(s: Ship): Ship[] {
    return s.hangar ? this.ships.filter((c) => c.carrier === s.id) : [];
  }

  /** Puts docked craft back into space around their carrier. */
  private undock(s: Ship): void {
    const docked = this.craft(s).filter((c) => c.phased);
    docked.forEach((c, i) => {
      const a = (i / docked.length) * Math.PI * 2;
      const r = s.spec.radius + 35;
      set(c.pos, s.pos.x + Math.cos(a) * r, s.pos.y + 25, s.pos.z + Math.sin(a) * r);
      copy(c.prev, c.pos);
      copy(c.fwd, s.fwd);
      copy(c.prevFwd, s.fwd);
      c.phased = false;
    });
    this.orderGuard(docked.map((c) => c.id), s.id);
  }

  /** Launches the carrier's wing when an enemy comes near, replaces lost craft, and calls idle craft back. */
  private runHangar(s: Ship, h: NonNullable<Ship['hangar']>, dt: number): void {
    const bay = s.spec.hangar!;
    h.scan -= dt;
    if (s.launchT > 0 || h.scan > 0) return;
    h.scan += 1;
    const out = this.craft(s);
    if (h.stock + out.length < bay.size && ++h.build >= bay.rebuild) {
      h.build = 0;
      h.stock++;
    }
    const stray = out.filter((c) => c.order.type === 'idle' && c.target === 0 && c.launchT <= 0);
    if (stray.length > 0) this.orderGuard(stray.map((c) => c.id), s.id);
    if (h.stock === 0 || !this.bestTarget(s, s.spec.weapons[0], s.pos, s.spec.sensor)) return;
    const made: number[] = [];
    for (; h.stock > 0; h.stock--) {
      const side = h.stock % 2 ? 1 : -1;
      const at = localToWorld(v3(), s.pos, s.fwd, side * 9, -6, s.spec.length * 0.3 + h.stock * 9);
      const c = this.spawn(bay.cls, s.team, at, s.fwd, h.wing);
      c.carrier = s.id;
      c.launchT = 0.9;
      made.push(c.id);
    }
    this.orderGuard(made, s.id);
  }

  /** Repair auras mend hulls, not shields. A ship inside two auras gains nothing from the second. */
  private repair(dt: number): void {
    for (const t of this.ships) {
      const aura = t.spec.aura;
      if (!aura || t.hull <= 0 || t.phased) continue;
      for (const s of this.ships) {
        if (s === t || s.team !== t.team || s.phased || s.hull <= 0 || s.hull >= s.spec.hull || s.repairedAt === this.time) continue;
        const r = aura.radius + s.spec.radius;
        if (distSq(s.pos, t.pos) > r * r) continue;
        s.hull = Math.min(s.spec.hull, s.hull + Math.min(aura.rate, s.spec.hull * aura.share) * dt);
        s.repairedAt = this.time;
      }
    }
  }

  private launch(s: Ship, dt: number): void {
    s.launchT -= dt;
    const v = s.spec.speed * 0.8;
    set(s.vel, s.fwd.x * v, s.fwd.y * v, s.fwd.z * v);
  }

  /** Chooses the ship-level target. Explicit attack orders always win. */
  private acquire(s: Ship, dt: number): void {
    const o = s.order;
    if (o.type === 'attack') {
      if (this.byId.has(o.target)) {
        s.target = o.target;
        return;
      }
      this.idle(s, s.pos);
      s.scan = 0;
    }
    if (o.type === 'guard' && !this.byId.has(o.ward)) this.idle(s, s.pos);
    if (o.type === 'move') {
      s.target = 0;
      return;
    }
    s.scan -= dt;
    if (s.scan > 0 && (s.target === 0 || this.byId.has(s.target))) return;
    s.scan = this.rng.range(0.4, 0.9);
    const range = mainRange(s.cls);
    let centre = s.pos;
    let radius = Math.max(s.spec.sensor * 0.85, range * 1.1);
    if (s.order.type === 'guard') {
      centre = this.byId.get(s.order.ward)!.pos;
      radius = 520;
    } else if (s.order.type === 'idle') {
      if (s.stance === 'defensive') {
        centre = s.anchor;
        radius = range * 1.2 + 60;
      } else if (s.stance === 'hold') radius = range + 40;
    }
    s.target = this.bestTarget(s, s.spec.weapons[0], centre, radius)?.id ?? 0;
  }

  private bestTarget(s: Ship, w: WeaponSpec, centre: V3, radius: number, inArc = false): Ship | undefined {
    let best: Ship | undefined;
    let bestScore = 0;
    for (const e of this.ships) {
      if (e.team === s.team || e.hull <= 0 || e.phased || (inArc && !this.bears(s, w, e, 0))) continue;
      const reach = radius + e.spec.radius;
      if (distSq(centre, e.pos) > reach * reach) continue;
      const score = DAMAGE_TABLE[w.kind][e.spec.armour] / (dist(s.pos, e.pos) + 120);
      if (score > bestScore) {
        bestScore = score;
        best = e;
      }
    }
    return best;
  }

  private chaseTarget(s: Ship): Ship | undefined {
    if (!s.target || (s.order.type === 'idle' && s.stance === 'hold')) return undefined;
    return this.byId.get(s.target);
  }

  /** Where the current order wants the ship when it is not fighting. */
  private station(out: V3, s: Ship): V3 {
    const o = s.order;
    if (o.type === 'move' || o.type === 'attackMove') return copy(out, o.point);
    if (o.type === 'guard') {
      const w = this.byId.get(o.ward);
      if (w) return set(out, w.pos.x + o.offset.x, w.pos.y + o.offset.y, w.pos.z + o.offset.z);
    }
    return copy(out, s.anchor);
  }

  private flyCapital(s: Ship, dt: number): void {
    const foe = this.chaseTarget(s);
    const max = Math.min(s.spec.speed, s.speedCap);
    let speed = 0;
    if (foe) {
      const d = dist(s.pos, foe.pos) - foe.spec.radius;
      const stand = mainRange(s.cls) * 0.78;
      set(A, foe.pos.x - s.pos.x, foe.pos.y - s.pos.y, foe.pos.z - s.pos.z);
      normalize(A);
      speed = d > stand ? s.spec.speed * clamp((d - stand) / 60, 0.25, 1) : 0;
    } else {
      this.station(A, s);
      set(A, A.x - s.pos.x, A.y - s.pos.y, A.z - s.pos.z);
      const d = normalize(A);
      const arrived = d < 10 + s.spec.radius * 0.25;
      if (arrived) {
        if (s.order.type === 'move' || s.order.type === 'attackMove') this.idle(s, s.order.point);
        const t = s.order.type === 'idle' ? this.byId.get(s.target) : undefined;
        if (t) {
          set(A, t.pos.x - s.pos.x, t.pos.y - s.pos.y, t.pos.z - s.pos.z);
          normalize(A);
        } else set(A, s.fwd.x, 0, s.fwd.z);
        normalize(A);
      } else speed = max * clamp(d / (s.spec.speed * 2), 0.15, 1);
    }
    A.y = clamp(A.y, -MIN_PITCH, MIN_PITCH);
    normalize(A);
    const side = s.fwd.z * A.x - s.fwd.x * A.z;
    turnToward(s.fwd, A, s.spec.turn * dt);
    s.roll += (clamp(-side * 0.35, -0.22, 0.22) - s.roll) * Math.min(1, dt * 0.8);
    const thrust = speed * Math.max(0, dot(s.fwd, A)) ** 2;
    this.accelerate(s, s.fwd.x * thrust, s.fwd.y * thrust, s.fwd.z * thrust, s.spec.accel * dt);
  }

  private flyStrike(s: Ship, dt: number): void {
    const foe = this.chaseTarget(s);
    let speed = Math.min(s.spec.speed, s.speedCap);
    if (foe) {
      const d = dist(s.pos, foe.pos);
      s.breakT -= dt;
      if (s.breakT > 0) copy(A, s.breakDir);
      else {
        // Lead the target by the time it takes to close.
        const t = Math.min(1.2, d / (s.spec.speed * 2.4));
        set(A, foe.pos.x + foe.vel.x * t - s.pos.x, foe.pos.y + foe.vel.y * t - s.pos.y, foe.pos.z + foe.vel.z * t - s.pos.z);
        normalize(A);
        const spent = s.cls === 'bomber' && s.weapons[0].t > 1 && d < foe.spec.radius + 200;
        if (d < foe.spec.radius + (isStrike(foe.cls) ? 9 : 48) || spent) {
          // Break away past the target in a random direction, then come round for another run.
          const k = 1.1;
          set(s.breakDir, s.fwd.x + this.rng.spread(k), s.fwd.y * 0.3 + this.rng.spread(0.7), s.fwd.z + this.rng.spread(k));
          normalize(s.breakDir);
          s.breakT = s.cls === 'bomber' ? this.rng.range(2.2, 3.6) : this.rng.range(0.9, 2);
        }
      }
    } else {
      s.breakT = 0;
      this.station(B, s);
      const d = dist(s.pos, B);
      if (d < 130) {
        if (s.order.type === 'move' || s.order.type === 'attackMove') this.idle(s, s.order.point);
        // Strike craft cannot stop: circle the station as a wing.
        const a = this.time * 0.75 + s.wing + s.phase * 0.12;
        set(B, B.x + Math.cos(a) * 75, B.y + Math.sin(a * 0.7) * 14, B.z + Math.sin(a) * 75);
        speed *= 0.5;
      }
      set(A, B.x - s.pos.x, B.y - s.pos.y, B.z - s.pos.z);
      normalize(A);
    }
    boidSteer(C, s, this.strike[s.team]);
    const flock = foe ? 0.55 : 0.8;
    set(A, A.x + C.x * flock, A.y + C.y * flock, A.z + C.z * flock);
    this.avoidCapitals(s, foe);
    A.y = clamp(A.y, -MIN_PITCH, MIN_PITCH);
    if (normalize(A) < 1e-6) copy(A, s.fwd);
    const side = s.fwd.z * A.x - s.fwd.x * A.z;
    turnToward(s.fwd, A, s.spec.turn * dt);
    s.roll += (clamp(-side * 2.2, -1.3, 1.3) - s.roll) * Math.min(1, dt * 4.5);
    this.accelerate(s, s.fwd.x * speed, s.fwd.y * speed, s.fwd.z * speed, s.spec.accel * dt);
  }

  /** Bends the steering vector in `A` around large hulls ahead. */
  private avoidCapitals(s: Ship, foe: Ship | undefined): void {
    for (const o of this.ships) {
      if (o.spec.radius < 18 || o.phased) continue;
      const r = o.spec.radius * (o === foe ? 0.7 : 0.95) + 22;
      const d2 = distSq(s.pos, o.pos);
      if (d2 > r * r) continue;
      const d = Math.sqrt(d2) || 1;
      const k = (2.2 * (1 - d / r)) / d;
      A.x += (s.pos.x - o.pos.x) * k;
      A.y += (s.pos.y - o.pos.y) * k;
      A.z += (s.pos.z - o.pos.z) * k;
    }
  }

  private accelerate(s: Ship, vx: number, vy: number, vz: number, max: number): void {
    const dx = vx - s.vel.x;
    const dy = vy - s.vel.y;
    const dz = vz - s.vel.z;
    const l = Math.hypot(dx, dy, dz);
    const k = l > max ? max / l : 1;
    s.vel.x += dx * k;
    s.vel.y += dy * k;
    s.vel.z += dz * k;
  }

  /** Pushes overlapping hulls apart; the lighter ship gives way. Strike craft avoid hulls by steering instead. */
  private separate(dt: number): void {
    const n = this.ships.length;
    for (let i = 0; i < n; i++) {
      const a = this.ships[i];
      if (isStrike(a.cls) || a.launchT > 0 || a.jump) continue;
      for (let j = i + 1; j < n; j++) {
        const b = this.ships[j];
        if (isStrike(b.cls) || b.launchT > 0 || b.jump) continue;
        const min = (a.spec.radius + b.spec.radius) * 1.05;
        const d2 = distSq(a.pos, b.pos);
        if (d2 >= min * min) continue;
        // A collector may touch its own Mothership to unload.
        if (a.team === b.team && (a.cls === 'mothership' || b.cls === 'mothership') && (a.cls === 'collector' || b.cls === 'collector')) continue;
        const d = Math.sqrt(d2);
        const push = Math.min(min - d, 40 * dt);
        const share = b.spec.radius ** 3 / (a.spec.radius ** 3 + b.spec.radius ** 3);
        if (d < 0.01) set(A, 1, 0, 0);
        else set(A, (a.pos.x - b.pos.x) / d, (a.pos.y - b.pos.y) / d, (a.pos.z - b.pos.z) / d);
        a.pos.x += A.x * push * share;
        a.pos.y += A.y * push * share;
        a.pos.z += A.z * push * share;
        b.pos.x -= A.x * push * (1 - share);
        b.pos.y -= A.y * push * (1 - share);
        b.pos.z -= A.z * push * (1 - share);
      }
    }
  }

  // ---- Economy ------------------------------------------------------------------------------------------------------

  private collect(s: Ship, dt: number): void {
    s.mining = false;
    const o = s.order;
    if (o.type !== 'harvest') {
      this.flyCapital(s, dt);
      return;
    }
    const home = this.mothership(s.team);
    let rock = this.asteroids.find((a) => a.id === o.asteroid && a.ore > 0);
    if (!rock && s.cargo < CARGO_CAP) {
      let best = Infinity;
      for (const a of this.asteroids) {
        if (a.ore <= 0) continue;
        // Short trips first, measured from home so the whole round trip counts.
        const d = dist(a.pos, s.pos) + (home ? dist(a.pos, home.pos) : 0);
        if (d < best) {
          best = d;
          rock = a;
        }
      }
      if (rock) o.asteroid = rock.id;
    }
    if (home && (s.cargo >= CARGO_CAP || (!rock && s.cargo > 0))) {
      if (this.approach(s, home.pos, home.spec.radius * 0.75, dt)) {
        const t = this.teams[s.team];
        t.credits += s.cargo;
        t.harvested += s.cargo;
        this.events.push({ type: 'deposit', team: s.team, amount: s.cargo, pos: clone(s.pos) });
        s.cargo = 0;
      }
    } else if (rock) {
      if (this.approach(s, rock.pos, rock.radius + s.spec.radius + 6, dt)) {
        const mined = Math.min(MINE_RATE * dt, rock.ore, CARGO_CAP - s.cargo);
        rock.ore -= mined;
        s.cargo += mined;
        s.mining = true;
      }
    } else this.approach(s, home?.pos ?? s.anchor, 160, dt);
  }

  /** Flies to within `reach` of a point and stops there. True once it has arrived. */
  private approach(s: Ship, p: V3, reach: number, dt: number): boolean {
    set(A, p.x - s.pos.x, p.y - s.pos.y, p.z - s.pos.z);
    const d = normalize(A);
    A.y = clamp(A.y, -MIN_PITCH, MIN_PITCH);
    normalize(A);
    turnToward(s.fwd, A, s.spec.turn * dt);
    const inside = d <= reach;
    const v = inside ? 0 : s.spec.speed * clamp((d - reach) / 50, 0.2, 1) * Math.max(0.1, dot(s.fwd, A));
    this.accelerate(s, A.x * v, A.y * v, A.z * v, s.spec.accel * dt);
    return inside;
  }

  private produce(team: Team, dt: number): void {
    const t = this.teams[team];
    const m = this.mothership(team);
    if (!m) return;
    t.credits += TRICKLE * dt;
    const item = t.queue[0];
    if (!item) return;
    item.progress += dt / SPECS[item.cls].buildTime;
    if (item.progress < 1) return;
    t.queue.shift();
    t.built++;
    if (item.jump) {
      const { point } = item.jump;
      this.arrive(item.cls, team, point, v3(point.x - m.pos.x, 0, point.z - m.pos.z));
      this.events.push({ type: 'built', cls: item.cls, team, pos: clone(m.pos) });
      return;
    }
    // Out of the forward hangar bay, then to the rally point.
    const bay = localToWorld(v3(), m.pos, m.fwd, 0, -14, 90);
    const made = this.spawnUnit(item.cls, team, bay, m.fwd);
    for (const s of made) s.launchT = 1.6 + s.spec.radius / 30;
    if (item.cls !== 'collector') this.orderMove(made.map((s) => s.id), t.rally, 'delta', true);
    this.events.push({ type: 'built', cls: item.cls, team, pos: bay });
  }

  // ---- Weapons ------------------------------------------------------------------------------------------------------

  private fireWeapons(s: Ship, dt: number): void {
    for (let i = 0; i < s.spec.weapons.length; i++) {
      const w = s.spec.weapons[i];
      const st = s.weapons[i];
      st.t -= dt;
      st.scan -= dt;
      if (w.kind === 'ion') {
        this.fireIon(s, w, i, dt);
        continue;
      }
      if (st.t > 0) continue;
      const foe = this.weaponTarget(s, w, st);
      if (!foe) {
        st.t = 0;
        continue;
      }
      if (isStrike(s.cls)) {
        set(A, foe.pos.x - s.pos.x, foe.pos.y - s.pos.y, foe.pos.z - s.pos.z);
        normalize(A);
        if (dot(A, s.fwd) < (s.cls === 'bomber' ? 0.9 : 0.95)) continue;
      }
      st.t = w.cooldown * this.rng.range(0.9, 1.1);
      if (w.kind === 'missile') {
        for (let k = 0; k < (w.salvo ?? 1); k++) this.shoot(s, w, st, foe, k);
      } else this.shoot(s, w, st, foe, 0);
    }
  }

  private inReach(s: Ship, w: WeaponSpec, e: Ship): boolean {
    const r = w.range + e.spec.radius;
    return e.hull > 0 && !e.phased && distSq(s.pos, e.pos) <= r * r;
  }

  /** The ship target when this weapon can hurt it, otherwise the best thing in range. */
  private weaponTarget(s: Ship, w: WeaponSpec, st: WeaponState): Ship | undefined {
    const main = this.byId.get(s.target);
    if (main && this.inReach(s, w, main) && (!w.broadside || this.bears(s, w, main, 0)) && (s.order.type === 'attack' || DAMAGE_TABLE[w.kind][main.spec.armour] >= 0.3)) return main;
    const held = this.byId.get(st.target);
    if (st.scan > 0) return held && this.inReach(s, w, held) ? held : undefined;
    st.scan = this.rng.range(0.25, 0.5);
    const best = this.bestTarget(s, w, s.pos, w.range, w.broadside);
    st.target = best?.id ?? 0;
    return best;
  }

  private shoot(s: Ship, w: WeaponSpec, st: WeaponState, foe: Ship, salvoIndex: number): void {
    if (this.projectiles.length >= MAX_PROJECTILES) return;
    // Batteries fire from the side that faces the target.
    let m = w.mounts[st.mount++ % w.mounts.length];
    if (w.kind === 'battery') {
      const side = (foe.pos.x - s.pos.x) * s.fwd.z - (foe.pos.z - s.pos.z) * s.fwd.x;
      if (side * m[0] < 0) m = w.mounts[st.mount++ % w.mounts.length];
    }
    const from = localToWorld(v3(), s.pos, s.fwd, m[0], m[1], m[2]);
    const d = dist(from, foe.pos);
    const t = d / w.speed;
    set(B, foe.pos.x + foe.vel.x * t, foe.pos.y + foe.vel.y * t, foe.pos.z + foe.vel.z * t);
    let hit = true;
    let life = (d / w.speed) * 1.6 + 0.4;
    if (w.kind === 'laser' || w.kind === 'battery') {
      // Small fast targets are hard to hit; a miss flies past instead of vanishing.
      const evade = isStrike(foe.cls) ? (w.kind === 'laser' ? 0.5 : 0.75) : 0.08;
      hit = this.rng.next() > evade;
      if (!hit) {
        const k = foe.spec.radius + 12;
        set(B, B.x + this.rng.spread(k), B.y + this.rng.spread(k), B.z + this.rng.spread(k));
      }
    } else if (w.kind === 'flak') {
      const k = 10 + d * 0.05;
      set(B, B.x + this.rng.spread(k), B.y + this.rng.spread(k), B.z + this.rng.spread(k));
      life = dist(from, B) / w.speed;
    } else life = w.kind === 'missile' ? 7 : 5;
    set(A, B.x - from.x, B.y - from.y, B.z - from.z);
    normalize(A);
    const vel = v3(A.x * w.speed, A.y * w.speed, A.z * w.speed);
    if (w.kind === 'missile') {
      // Fan out of the launch cells first, so the salvo arcs back in on the target.
      const a = (salvoIndex / (w.salvo ?? 1)) * Math.PI * 2 + st.mount;
      localToWorld(vel, v3(), s.fwd, Math.cos(a) * 95 + Math.sign(m[0]) * 50, 75 + Math.sin(a) * 70, 60 + this.rng.spread(25));
    } else if (w.kind === 'torpedo') set(vel, s.fwd.x * w.speed * 0.7, s.fwd.y * w.speed * 0.7, s.fwd.z * w.speed * 0.7);
    this.projectiles.push({
      kind: w.kind as Projectile['kind'], team: s.team, owner: s.id, target: foe.id,
      pos: from, prev: clone(from), vel, damage: w.damage, speed: w.speed, life, age: 0, hit, id: this.nextId++,
    });
    if (salvoIndex === 0) this.events.push({ type: 'fire', kind: w.kind, pos: clone(from), team: s.team });
  }

  private moveProjectiles(dt: number): void {
    const list = this.projectiles;
    let keep = 0;
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      if (this.moveProjectile(p, dt)) list[keep++] = p;
    }
    list.length = keep;
  }

  /** False once the projectile is spent. */
  private moveProjectile(p: Projectile, dt: number): boolean {
    copy(p.prev, p.pos);
    p.age += dt;
    let foe = this.byId.get(p.target);
    if (foe && (foe.hull <= 0 || foe.phased)) foe = undefined;
    const guided = p.kind === 'missile' || p.kind === 'torpedo';
    if (guided) {
      if (!foe && (foe = this.nearestEnemy(p))) p.target = foe.id;
      if (foe) {
        set(A, foe.pos.x - p.pos.x, foe.pos.y - p.pos.y, foe.pos.z - p.pos.z);
        normalize(A);
        // Guidance tightens with age: a wide arc at first, a certain hit at the end.
        const grip = p.kind === 'missile' ? clamp((p.age - 0.35) * 2.2, 0, 7) : 2.5 + p.age;
        const k = Math.min(1, grip * dt);
        set(p.vel, p.vel.x + (A.x * p.speed - p.vel.x) * k, p.vel.y + (A.y * p.speed - p.vel.y) * k, p.vel.z + (A.z * p.speed - p.vel.z) * k);
      }
    } else if (foe && p.hit && p.kind !== 'flak') {
      set(A, foe.pos.x - p.pos.x, foe.pos.y - p.pos.y, foe.pos.z - p.pos.z);
      normalize(A);
      set(p.vel, A.x * p.speed, A.y * p.speed, A.z * p.speed);
    }
    p.pos.x += p.vel.x * dt;
    p.pos.y += p.vel.y * dt;
    p.pos.z += p.vel.z * dt;
    if (p.kind === 'flak') {
      if (p.age < p.life) return true;
      this.burst(p);
      return false;
    }
    if (foe && p.hit) {
      const r = foe.spec.radius * 0.6 + p.speed * dt;
      if (distSq(p.pos, foe.pos) <= r * r) {
        this.damage(foe, p.damage, p.kind, p.team, p.prev);
        return false;
      }
    }
    return p.age < p.life;
  }

  private burst(p: Projectile): void {
    this.events.push({ type: 'flakBurst', pos: clone(p.pos), team: p.team });
    for (const e of this.ships) {
      if (e.team === p.team || e.hull <= 0) continue;
      const d = dist(e.pos, p.pos) - e.spec.radius;
      if (d < FLAK_BURST_RADIUS) this.damage(e, p.damage * (1 - 0.5 * Math.max(0, d) / FLAK_BURST_RADIUS), 'flak', p.team, p.pos);
    }
  }

  private nearestEnemy(p: Projectile): Ship | undefined {
    let best: Ship | undefined;
    let d = 260 * 260;
    for (const e of this.ships) {
      if (e.team === p.team || e.hull <= 0 || e.phased) continue;
      const q = distSq(e.pos, p.pos);
      if (q < d) {
        d = q;
        best = e;
      }
    }
    return best;
  }

  private fireIon(s: Ship, w: WeaponSpec, index: number, dt: number): void {
    const st = s.weapons[index];
    const key = beamKey(s.id, index);
    const muzzle = localToWorld(D, s.pos, s.fwd, w.mounts[0][0], w.mounts[0][1], w.mounts[0][2]);
    let foe = this.byId.get(st.target);
    if (foe && (foe.hull <= 0 || foe.phased)) foe = undefined;
    if (st.phase === 'ready') {
      if (st.t > 0) return;
      foe = this.weaponTarget(s, w, st);
      // Not worth a shot at strike craft unless ordered.
      if (!foe || (isStrike(foe.cls) && s.order.type !== 'attack')) return;
      if (!this.bears(s, w, foe, 0)) return;
      st.target = foe.id;
      st.phase = 'charge';
      st.t = w.charge!;
      this.beams.set(key, { ship: s.id, weapon: index, team: s.team, from: clone(muzzle), to: clone(foe.pos), charge: 0, firing: false, age: 0 });
      this.events.push({ type: 'charge', pos: clone(muzzle), team: s.team });
      return;
    }
    const beam = this.beams.get(key)!;
    beam.age += dt;
    copy(beam.from, muzzle);
    if (!foe || !this.bears(s, w, foe, 0.17) || !this.inReach(s, { ...w, range: w.range * 1.15 }, foe)) {
      // Lost the target: a charging cannon keeps most of its charge, a firing one goes cold.
      this.beams.delete(key);
      st.t = st.phase === 'charge' ? 0.6 : w.cooldown;
      st.phase = 'ready';
      st.target = 0;
      return;
    }
    copy(beam.to, foe.pos);
    if (st.phase === 'charge') {
      beam.charge = clamp(1 - st.t / w.charge!, 0, 1);
      if (st.t <= 0) {
        st.phase = 'fire';
        st.t = w.duration!;
        beam.charge = 1;
        beam.firing = true;
        beam.age = 0;
        this.events.push({ type: 'fire', kind: 'ion', pos: clone(muzzle), team: s.team });
      }
      return;
    }
    // Sustained and piercing: full damage to the target, half to any other enemy on the line.
    set(A, foe.pos.x - muzzle.x, foe.pos.y - muzzle.y, foe.pos.z - muzzle.z);
    normalize(A);
    const dir = clone(A);
    const reach = w.range * 1.1;
    set(beam.to, muzzle.x + dir.x * reach, muzzle.y + dir.y * reach, muzzle.z + dir.z * reach);
    const from = beam.from;
    for (const e of this.ships) {
      if (e.team === s.team || e.hull <= 0 || e.phased) continue;
      set(B, e.pos.x - from.x, e.pos.y - from.y, e.pos.z - from.z);
      const along = dot(B, dir);
      if (along < 0 || along > reach + e.spec.radius) continue;
      const off = Math.sqrt(Math.max(0, dot(B, B) - along * along));
      if (e !== foe && off > e.spec.radius * 0.7 + 4) continue;
      const at = v3(from.x + dir.x * (along - e.spec.radius * 0.5), from.y + dir.y * (along - e.spec.radius * 0.5), from.z + dir.z * (along - e.spec.radius * 0.5));
      this.damage(e, w.damage * dt * (e === foe ? 1 : 0.5), 'ion', s.team, at);
    }
    if (st.t <= 0) {
      this.beams.delete(key);
      st.phase = 'ready';
      st.t = w.cooldown * this.rng.range(0.9, 1.15);
      st.target = 0;
    }
  }

  /**
   * Whether an ion lance can point at a target. A spine lance needs the whole ship aimed; a broadside lance covers its
   * own flank and a little past the bow and stern, so both lances of a Titan meet on a target dead ahead.
   */
  private bears(s: Ship, w: WeaponSpec, foe: Ship, slack: number): boolean {
    set(A, foe.pos.x - s.pos.x, foe.pos.y - s.pos.y, foe.pos.z - s.pos.z);
    normalize(A);
    if (!w.broadside) return dot(A, s.fwd) >= 0.97 - slack;
    const port = (A.x * s.fwd.z - A.z * s.fwd.x) / (Math.hypot(s.fwd.x, s.fwd.z) || 1);
    return port * Math.sign(w.mounts[0][0]) >= -0.26 - slack;
  }

  damage(e: Ship, raw: number, kind: DamageKind, by: Team, at: V3): void {
    if (e.hull <= 0 || e.phased) return;
    const soaked = applyHit(e, raw, kind, e.spec.armour);
    e.lastHit = this.time;
    if (soaked > 0) this.events.push({ type: 'shieldHit', ship: e.id, pos: clone(at), power: soaked });
    else this.events.push({ type: 'hullHit', pos: clone(at), power: raw, kind });
    if (this.time - this.alertAt[e.team] > 14 && (e.cls === 'mothership' || e.cls === 'collector')) {
      this.alertAt[e.team] = this.time;
      this.events.push({ type: 'underAttack', team: e.team, pos: clone(e.pos), cls: e.cls });
    }
    if (e.hull <= 0) {
      this.teams[by].killed++;
      this.teams[e.team].lost++;
    }
  }

  /** Removes the dead and settles the battle when a command ship falls. */
  private bury(): void {
    let keep = 0;
    for (let i = 0; i < this.ships.length; i++) {
      const s = this.ships[i];
      if (s.hull > 0) {
        this.ships[keep++] = s;
        continue;
      }
      this.byId.delete(s.id);
      for (let w = 0; w < s.weapons.length; w++) this.beams.delete(beamKey(s.id, w));
      if (s.jump) {
        s.jump.phase = 'close';
        s.jump.t = 0;
      }
      if (s.hangar) {
        // Craft docked in a carrier that dies on arrival get out; the wing then fights on by itself.
        this.undock(s);
        for (const c of this.craft(s)) c.carrier = 0;
      }
      this.events.push({ type: 'death', cls: s.cls, team: s.team, pos: clone(s.pos), vel: clone(s.vel), fwd: clone(s.fwd), id: s.id });
      if (s.cls === 'mothership' && this.winner === null) this.finish(s.team === 0 ? 1 : 0);
    }
    this.ships.length = keep;
  }

  finish(winner: Team): void {
    if (this.winner !== null) return;
    this.winner = winner;
    this.events.push({ type: 'end', winner });
  }
}
