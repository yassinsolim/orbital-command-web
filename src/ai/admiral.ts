import { SPECS, isStrike, type ShipClass } from '../ships/specs';
import { type Formation } from '../sim/formations';
import { Rng } from '../sim/rng';
import { clone, copy, dist, distSq, normalize, v3, type V3 } from '../sim/vec';
import { type Ship, type Team, type World } from '../sim/world';

export type AdmiralId = 'vane' | 'kestrel' | 'solis';
export type Composition = Partial<Record<ShipClass, number>>;

export interface Personality {
  id: AdmiralId;
  name: string;
  title: string;
  blurb: string;
  /** Median seconds between decisions. */
  cadence: number;
  /** Median seconds from a contact appearing on sensors to the admiral acting on it. */
  reaction: number;
  collectors: number;
  /** Share of fleet supply the admiral wants in each class, before any adaptation. */
  doctrine: Composition;
  /** Own strength over known enemy strength needed before the main fleet attacks. */
  nerve: number;
  /** Seconds after which the admiral attacks whatever the odds. */
  patience: number;
  /** How far the shipyard follows what the scouts report, 0..1. */
  adapt: number;
  formation: Formation;
}

export const ADMIRALS: Record<AdmiralId, Personality> = {
  vane: {
    id: 'vane', name: 'Admiral Vane', title: 'Wolfpack Blitz',
    blurb: 'Fast strike wings that flank wide, burn your harvesters and vanish.',
    cadence: 1.9, reaction: 0.8, collectors: 3,
    doctrine: { interceptor: 5, bomber: 4, destroyer: 1.2, flak: 0.5, dreadnought: 0.3 },
    nerve: 0.7, patience: 200, adapt: 0.25, formation: 'claw',
  },
  kestrel: {
    id: 'kestrel', name: 'Admiral Kestrel', title: 'Iron Fortress',
    blurb: 'A wall of flak and dreadnoughts that gives up nothing and never hurries.',
    cadence: 3.1, reaction: 1.6, collectors: 4,
    doctrine: { dreadnought: 5, flak: 4, destroyer: 2, titan: 2, interceptor: 0.6, bomber: 0.2 },
    nerve: 1.7, patience: 480, adapt: 0.3, formation: 'wall',
  },
  solis: {
    id: 'solis', name: 'Admiral Solis', title: 'Adaptive Strategist',
    blurb: 'Scouts first, then builds the exact answer to the fleet you chose.',
    cadence: 2.5, reaction: 1.1, collectors: 4,
    doctrine: { interceptor: 2, bomber: 2, flak: 2, destroyer: 2.4, dreadnought: 2, titan: 0.8 },
    nerve: 1.15, patience: 330, adapt: 1, formation: 'delta',
  },
};

/** One contact as the admiral remembers it. Positions are where it was last seen, not where it is. */
export interface Sighting {
  cls: ShipClass;
  pos: V3;
  seenAt: number;
  /** The admiral cannot use the contact before this time. */
  knownAt: number;
  /** Someone looked where it was last seen and it was gone. It still counts as part of the enemy fleet. */
  lost: boolean;
}

const MEMORY = 80;
/** Seconds after the last sensor return in which a contact can still be tracked and attacked. */
const TRACK = 1.5;
/** Seconds without a warship on sensors after which an admiral who holds the line sends someone to look. */
const BLIND = 45;
/** Shortest and longest pause between decisions, apart from lapses. */
const CADENCE = [1.5, 3.5] as const;
const COMBAT: readonly ShipClass[] = ['interceptor', 'bomber', 'flak', 'destroyer', 'dreadnought', 'titan'];
const CAPITALS: readonly ShipClass[] = ['titan', 'dreadnought', 'mothership', 'destroyer'];
/** Fleet supply below which nobody saves up for a Titan. */
const TITAN_FLEET = 30;
/** Supply to expect of an enemy that has not been scouted: a starting fleet. */
const UNSEEN_STRENGTH = 20;

/** Supply per class, from unit counts given in craft. */
function supplyOf(c: Composition): { total: number; strike: number; heavy: number; medium: number } {
  const of = (cls: ShipClass): number => ((c[cls] ?? 0) * SPECS[cls].supply) / SPECS[cls].wing;
  const strike = of('interceptor') + of('bomber');
  const heavy = of('dreadnought') + of('titan');
  const medium = of('flak') + of('destroyer');
  return { total: strike + heavy + medium, strike, heavy, medium };
}

/** What the admiral wants the fleet to look like, given only the enemy ships it has scouted. */
export function desiredFleet(p: Personality, seen: Composition): Composition {
  const want: Composition = { ...p.doctrine };
  const s = supplyOf(seen);
  // One or two contacts are not a pattern.
  if (s.total < 5) return want;
  const strike = (p.adapt * s.strike) / s.total;
  const heavy = (p.adapt * s.heavy) / s.total;
  const medium = (p.adapt * s.medium) / s.total;
  want.flak! += 11 * strike;
  want.interceptor! += 2.5 * strike;
  want.bomber! = want.bomber! * (1 - strike) + 11 * heavy + 2 * medium;
  want.dreadnought! += 4 * medium;
  want.destroyer! += 3 * medium;
  return want;
}

/**
 * The next unit to order, or null when the admiral prefers to save. Picks the class that is furthest below its wanted
 * share; `rng` adds the small inconsistency of a person who eyeballs the fleet instead of computing it.
 */
export function chooseBuild(p: Personality, own: Composition, seen: Composition, credits: number, rng: Rng): ShipClass | null {
  const miners = own.collector ?? 0;
  const army = supplyOf(own).total;
  if (miners < 2 || (miners < p.collectors && army >= miners * 3)) {
    return credits >= SPECS.collector.cost ? 'collector' : null;
  }
  const want = desiredFleet(p, seen);
  let best: ShipClass = 'interceptor';
  let bestNeed = -1;
  for (const c of COMBAT) {
    if (c === 'titan' && army < TITAN_FLEET) continue;
    const have = ((own[c] ?? 0) * SPECS[c].supply) / SPECS[c].wing;
    // Weight by how far one more unit still leaves this class under its share.
    const need = ((want[c] ?? 0) / (have + SPECS[c].supply * 0.5)) * rng.range(0.88, 1.12) * Math.sqrt(SPECS[c].supply);
    if (need > bestNeed) {
      bestNeed = need;
      best = c;
    }
  }
  return credits >= SPECS[best].cost ? best : null;
}

type RaidPhase = 'muster' | 'flank' | 'strike';

export class Admiral {
  readonly intel = new Map<number, Sighting>();
  private readonly rng: Rng;
  private nextLook = 0;
  private nextThink: number;
  private raid: RaidPhase = 'muster';
  private raidAt = 0;
  private raidSize = 0;
  private flank = v3();
  private attacking = false;
  private scoutWing = 0;
  private scoutLeg = 0;
  private lastLine = -99;

  constructor(
    readonly p: Personality,
    readonly team: Team,
    /** Where the briefing says the enemy started. Everything after that must be scouted. */
    private readonly briefed: V3,
    seed: number,
    /** Scenario flag: both fleets start in contact, so nobody waits. */
    private readonly allOut = false,
  ) {
    this.rng = new Rng(seed);
    this.nextThink = this.rng.range(1, 2.5);
  }

  update(world: World): void {
    if (world.winner !== null) return;
    if (world.time >= this.nextLook) {
      this.nextLook = world.time + 0.5;
      this.observe(world);
    }
    if (world.time >= this.nextThink) {
      // People pause, get distracted and come back: an irregular rhythm instead of a fixed clock.
      const lapse = this.rng.next() < 0.07 ? this.rng.range(2, 4) : 0;
      const beat = this.rng.logNormal(this.p.cadence, 0.35);
      this.nextThink = world.time + Math.min(CADENCE[1], Math.max(CADENCE[0], beat)) + lapse;
      this.think(world);
    }
  }

  /** Updates memory from what the fleet's sensors reach now. Never reads a ship that is out of sensor range. */
  observe(world: World): void {
    const own = world.ships.filter((s) => s.team === this.team && !s.phased);
    const covered = (p: V3, share = 1): boolean => own.some((s) => distSq(s.pos, p) < (s.spec.sensor * share) ** 2);
    for (const e of world.ships) {
      if (e.team === this.team || e.phased || !covered(e.pos)) continue;
      const known = this.intel.get(e.id);
      if (known) {
        copy(known.pos, e.pos);
        known.seenAt = world.time;
        known.lost = false;
      } else {
        this.intel.set(e.id, {
          cls: e.cls, pos: clone(e.pos), seenAt: world.time, lost: false,
          knownAt: world.time + Math.max(0.25, this.rng.logNormal(this.p.reaction, 0.4)),
        });
      }
    }
    for (const [id, s] of this.intel) {
      const age = world.time - s.seenAt;
      // A contact that dropped off a moment ago and no longer exists was seen to die.
      const died = age < 2 && !world.byId.has(id);
      if (died || (age > MEMORY && s.cls !== 'mothership')) this.intel.delete(id);
      else if (age > TRACK && covered(s.pos, 0.7)) s.lost = true;
    }
  }

  /** Contacts the admiral has had time to take in. */
  known(world: World): [number, Sighting][] {
    return [...this.intel].filter(([, s]) => world.time >= s.knownAt);
  }

  seenComposition(world: World): Composition {
    const c: Composition = {};
    for (const [, s] of this.known(world)) c[s.cls] = (c[s.cls] ?? 0) + 1;
    return c;
  }

  private think(world: World): void {
    const mine = world.ships.filter((s) => s.team === this.team);
    const home = mine.find((s) => s.cls === 'mothership');
    this.dropTracks(world, mine);
    if (home) this.build(world, mine);
    const strike = mine.filter((s) => isStrike(s.cls) && s.launchT <= 0);
    const line = mine.filter((s) => !isStrike(s.cls) && s.spec.weapons.length > 0 && s !== home && s.launchT <= 0);
    if (home && this.defend(world, home, strike, line)) return;
    switch (this.p.id) {
      case 'vane':
        this.raidWith(world, home, strike);
        this.mainFleet(world, home, line);
        break;
      case 'kestrel':
        if (home) {
          if (this.blind(world)) this.scout(world, strike);
          else this.scoutWing = 0;
          this.escort(world, home, strike.filter((s) => s.wing !== this.scoutWing));
        }
        this.mainFleet(world, home, home ? line : [...line, ...strike]);
        break;
      case 'solis':
        this.scout(world, strike);
        this.mainFleet(world, home, [...line, ...strike.filter((s) => s.wing !== this.scoutWing)]);
        break;
    }
  }

  private build(world: World, mine: Ship[]): void {
    const t = world.teams[this.team];
    if (t.queue.length >= 2) return;
    const own: Composition = {};
    for (const s of mine) own[s.cls] = (own[s.cls] ?? 0) + 1;
    for (const q of t.queue) own[q.cls] = (own[q.cls] ?? 0) + SPECS[q.cls].wing;
    const pick = chooseBuild(this.p, own, this.seenComposition(world), t.credits, this.rng);
    if (!pick || world.enqueue(this.team, pick)) return;
    if (this.p.id === 'solis' && pick === 'flak' && supplyOf(this.seenComposition(world)).strike > 8) {
      this.say(world, 'So many fighters. Flak screens, forward.');
    } else if (this.p.id === 'solis' && pick === 'bomber' && supplyOf(this.seenComposition(world)).heavy > 9) {
      this.say(world, 'Big ships turn slowly. Load the torpedoes.');
    } else if (pick === 'titan') {
      this.say(world, 'Two hulls, one keel. Start the Titan.');
    } else if (pick === 'dreadnought') {
      this.say(world, this.p.id === 'kestrel' ? 'Lay down another keel. The wall grows.' : 'Dreadnought on the slip. Cover it.');
    }
  }

  /** Answers a real threat near home. True when this took the admiral's attention. */
  private defend(world: World, home: Ship, strike: Ship[], line: Ship[]): boolean {
    let threat: [number, Sighting] | undefined;
    let weight = 0;
    let near = 850;
    for (const c of this.known(world)) {
      if (world.time - c[1].seenAt > 4 || c[1].cls === 'collector') continue;
      const d = dist(c[1].pos, home.pos);
      if (d > 850) continue;
      weight += SPECS[c[1].cls].supply / SPECS[c[1].cls].wing;
      if (d < near) {
        near = d;
        threat = c;
      }
    }
    // A lone scout is not worth recalling a fleet for.
    if (!threat || weight < 2.5 || (this.attacking && weight < 12)) return false;
    const guards = [...strike, ...line].filter((s) => dist(s.pos, home.pos) < 1500 && s.target === 0);
    if (guards.length === 0) return false;
    world.orderMove(ids(guards), threat[1].pos, this.p.formation, true);
    this.say(world, this.p.id === 'kestrel' ? 'They came to us. Hold the wall.' : 'Contacts at the Mothership. All guns, here.');
    return true;
  }

  /** Vane: muster, swing wide of the front line, hit the softest known target, pull out when it goes badly. */
  private raidWith(world: World, home: Ship | undefined, strike: Ship[]): void {
    if (strike.length === 0) {
      this.raid = 'muster';
      return;
    }
    const centre = mean(strike);
    if (this.raid === 'muster') {
      if (strike.length < 13 && !this.allOut && home) return;
      const prey = this.softTarget(world)?.[1].pos ?? this.briefed;
      const ax = prey.x - centre.x;
      const az = prey.z - centre.z;
      const side = this.rng.next() < 0.5 ? 1 : -1;
      const swing = this.allOut ? 0.35 : 0.6;
      this.flank = v3(centre.x + ax * 0.6 - az * swing * side, this.rng.spread(220), centre.z + az * 0.6 + ax * swing * side);
      world.orderMove(ids(strike), this.flank, 'claw');
      this.raid = 'flank';
      this.raidAt = world.time;
      this.raidSize = strike.length;
      this.say(world, 'Wolves, swing wide. Stay off their sensors.');
      return;
    }
    if (this.raid === 'flank') {
      if (dist(centre, this.flank) > 260 && world.time - this.raidAt < 28) return;
      this.raid = 'strike';
      this.say(world, 'Now. Burn their harvesters.');
    }
    if (home && strike.length < this.raidSize * 0.4) {
      world.orderMove(ids(strike), home.pos, 'claw');
      this.raid = 'muster';
      this.say(world, 'Break off. We come back hungrier.');
      return;
    }
    this.raidSize = Math.max(this.raidSize, strike.length);
    const prey = this.softTarget(world);
    const idle = strike.filter((s) => s.order.type !== 'attack' && s.target === 0);
    if (prey) {
      const bombers = idle.filter((s) => s.cls === 'bomber');
      const late = world.time > this.p.patience;
      const big = this.pickKnown(world, late ? ['mothership'] : CAPITALS, centre);
      this.engage(world, idle.filter((s) => s.cls !== 'bomber'), prey);
      this.engage(world, bombers, big ?? prey);
    } else if (idle.length > 0) world.orderMove(ids(idle), this.search(), 'claw', true);
  }

  /** Harvesters first, then lone escorts, then the command ship. */
  private softTarget(world: World): [number, Sighting] | undefined {
    const at = this.briefed;
    return this.pickKnown(world, ['collector'], at) ?? this.pickKnown(world, ['destroyer', 'bomber', 'flak'], at) ?? this.pickKnown(world, ['mothership'], at);
  }

  /** Kestrel: strike craft never leave the wall. */
  private escort(world: World, home: Ship, strike: Ship[]): void {
    const free = strike.filter((s) => s.order.type === 'idle' && s.target === 0);
    if (free.length > 0) world.orderGuard(ids(free), home.id, 'sphere');
  }

  /** True when no enemy warship has been on sensors for a while. */
  private blind(world: World): boolean {
    for (const s of this.intel.values()) if (s.cls !== 'collector' && s.cls !== 'mothership' && world.time - s.seenAt < BLIND) return false;
    return true;
  }

  private tracked(world: World, id: number): boolean {
    const s = this.intel.get(id);
    return s !== undefined && world.time - s.seenAt <= TRACK && world.byId.has(id);
  }

  /** Attacks a contact the sensors hold now; any other contact is looked for where it was last seen. */
  private engage(world: World, ships: readonly Ship[], [id, s]: [number, Sighting]): void {
    if (ships.length === 0) return;
    if (this.tracked(world, id)) world.orderAttack(ids(ships), id);
    else world.orderMove(ids(ships), s.pos, this.p.formation, true);
  }

  /** An attack order follows its target anywhere, so ships whose target left the sensors go to its last known place. */
  private dropTracks(world: World, mine: readonly Ship[]): void {
    const cold = new Map<number, Ship[]>();
    for (const s of mine) {
      if (s.order.type !== 'attack' || this.tracked(world, s.order.target)) continue;
      const group = cold.get(s.order.target);
      if (group) group.push(s);
      else cold.set(s.order.target, [s]);
    }
    for (const [id, ships] of cold) world.orderMove(ids(ships), this.intel.get(id)?.pos ?? mean(ships), this.p.formation, true);
  }

  /** One interceptor wing walks the map and reports back. Solis always has one out; Kestrel sends one when blind. */
  private scout(world: World, strike: Ship[]): void {
    let wing = strike.filter((s) => s.wing === this.scoutWing && s.cls === 'interceptor');
    if (wing.length === 0) {
      const next = strike.find((s) => s.cls === 'interceptor');
      if (!next || (this.allOut && this.intel.size > 0)) {
        this.scoutWing = 0;
        return;
      }
      this.scoutWing = next.wing;
      wing = strike.filter((s) => s.wing === this.scoutWing);
      this.say(world, 'Scouts out. I want to know what they are building.');
    }
    if (wing[0].order.type !== 'idle') return;
    world.setStance(ids(wing), 'hold');
    world.orderMove(ids(wing), this.search(), 'delta');
  }

  /** Next place to look: around the briefed enemy start, a little further out each time. */
  private search(): V3 {
    const a = this.scoutLeg * 2.4 + this.rng.spread(0.4);
    const r = 250 + (this.scoutLeg % 5) * 230;
    this.scoutLeg++;
    return v3(this.briefed.x + Math.cos(a) * r, this.rng.spread(160), this.briefed.z + Math.sin(a) * r);
  }

  private mainFleet(world: World, home: Ship | undefined, fleet: Ship[]): void {
    if (fleet.length === 0) {
      this.attacking = false;
      return;
    }
    const own: Composition = {};
    for (const s of fleet) own[s.cls] = (own[s.cls] ?? 0) + 1;
    const mine = supplyOf(own).total;
    const theirs = supplyOf(this.seenComposition(world)).total;
    const ready = mine >= Math.max(theirs, UNSEEN_STRENGTH) * this.p.nerve;
    const go = this.allOut || !home || (world.time > this.p.patience && mine >= 10) || (ready && (this.p.id !== 'solis' || this.intel.size > 0));
    if (go && !this.attacking) {
      this.attacking = true;
      this.say(world, {
        vane: 'All ships, straight for the throat.',
        kestrel: 'The wall advances. Dreadnoughts, charge your spines.',
        solis: 'I have seen enough. Execute the counter-plan.',
      }[this.p.id]);
    } else if (this.attacking && !this.allOut && home && world.time < this.p.patience && mine < theirs * this.p.nerve * 0.45) {
      this.attacking = false;
      world.orderMove(ids(fleet), this.wallPoint(home), this.p.formation);
      this.say(world, 'Fall back and regroup.');
      return;
    }
    const free = fleet.filter((s) => s.target === 0 && (s.order.type === 'idle' || s.order.type === 'guard'));
    if (!this.attacking) {
      if (!home) return;
      const at = this.wallPoint(home);
      const stray = free.filter((s) => dist(s.pos, at) > 420);
      if (stray.length > 0) world.orderMove(ids(stray), at, this.p.formation, true);
      return;
    }
    const centre = mean(fleet);
    // Bombers hunt capitals; everyone else presses toward the best known contact.
    const big = this.pickKnown(world, CAPITALS, centre);
    const bombers = fleet.filter((s) => s.cls === 'bomber' && s.order.type !== 'attack' && s.target === 0);
    if (big) this.engage(world, bombers, big);
    const rest = free.filter((s) => s.cls !== 'bomber');
    if (rest.length === 0) return;
    const goal = this.pickKnown(world, ['mothership'], centre) ?? big;
    world.orderMove(ids(rest), goal?.[1].pos ?? (world.time < 90 ? this.briefed : this.search()), this.p.formation, true);
  }

  /** In front of the Mothership, on the side the enemy is expected from. */
  private wallPoint(home: Ship): V3 {
    const d = v3(this.briefed.x - home.pos.x, 0, this.briefed.z - home.pos.z);
    normalize(d);
    return v3(home.pos.x + d.x * 380, home.pos.y, home.pos.z + d.z * 380);
  }

  private pickKnown(world: World, classes: readonly ShipClass[], near: V3): [number, Sighting] | undefined {
    let best: [number, Sighting] | undefined;
    let d = Infinity;
    for (const c of this.known(world)) {
      if (c[1].lost || !classes.includes(c[1].cls)) continue;
      const q = distSq(c[1].pos, near);
      if (q < d) {
        d = q;
        best = c;
      }
    }
    return best;
  }

  private say(world: World, text: string): void {
    if (world.time - this.lastLine < 9) return;
    this.lastLine = world.time;
    world.events.push({ type: 'comms', from: this.p.name, text, team: this.team });
  }
}

const ids = (ships: readonly Ship[]): number[] => ships.map((s) => s.id);

function mean(ships: readonly Ship[]): V3 {
  const c = v3();
  for (const s of ships) {
    c.x += s.pos.x / ships.length;
    c.y += s.pos.y / ships.length;
    c.z += s.pos.z / ships.length;
  }
  return c;
}
