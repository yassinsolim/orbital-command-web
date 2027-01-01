import * as THREE from 'three';
import { ENGINES } from '../ships/geometry';
import { SPECS, isStrike, type ShipClass } from '../ships/specs';
import { clipPlane, jumpWindows } from '../sim/hyperspace';
import { type GameEvent, type Ship, type Team, type World } from '../sim/world';
import { PortalBatch, SPRITE, ShieldBatch, ShockBatch, SpriteBatch, StreakBatch } from './batches';
import { rockGeometry } from './environment';

export const TEAM_RGB: readonly [readonly [number, number, number], readonly [number, number, number]] = [
  [0.16, 0.72, 1],
  [1, 0.2, 0.14],
];

/** Hyperspace windows: cyan for the player's side, crimson for the enemy. */
const PORTAL_RGB: readonly [readonly [number, number, number], readonly [number, number, number]] = [
  [0.08, 0.86, 1],
  [1, 0.05, 0.13],
];

interface Particle {
  kind: number;
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  /** Negative while the particle waits for its turn. */
  age: number;
  life: number;
  size: number;
  grow: number;
  r: number; g: number; b: number;
  alpha: number;
  seed: number;
}

interface Chunk {
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  axis: THREE.Vector3;
  size: number;
  age: number;
  life: number;
}

/** A ring buffer of past positions: fighter ribbons and missile contrails. */
interface Trail {
  p: Float32Array;
  head: number;
  n: number;
  fade: number;
  seen: number;
  team: Team;
  kind: 'fighter' | 'missile' | 'torpedo';
}

interface ShieldHit {
  ship: number;
  x: number; y: number; z: number;
  age: number;
  alpha: number;
}

interface Delayed {
  t: number;
  run: () => void;
}

const SPARK = 9;
const TRAIL_STEP = 1 / 26;
const MAX_PARTICLES = 5200;
const MAX_CHUNKS = 420;
const TRAIL_LEN = { fighter: 15, missile: 20, torpedo: 10 } as const;

const rnd = (n: number): number => (Math.random() * 2 - 1) * n;

/** Turns simulation events and projectiles into light. Holds no game state: a dropped effect never changes a battle. */
export class Fx {
  readonly group = new THREE.Group();
  readonly sprites = new SpriteBatch(9000);
  readonly streaks = new StreakBatch(16000);
  private readonly shields = new ShieldBatch(90);
  private readonly shocks = new ShockBatch(40);
  private readonly portals = new PortalBatch(64);
  private readonly particles: Particle[] = [];
  private readonly chunks: Chunk[] = [];
  private readonly trails = new Map<number, Trail>();
  private readonly hits: ShieldHit[] = [];
  private readonly rings: { x: number; y: number; z: number; r: number; n: THREE.Vector3; age: number; life: number; team: Team }[] = [];
  private delayed: Delayed[] = [];
  private readonly lights: THREE.PointLight[] = [];
  private readonly debris: THREE.InstancedMesh;
  private trailClock = 0;
  private frame = 0;
  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly v = new THREE.Vector3();
  private readonly w = new THREE.Vector3();
  /** Screen flash and shake, 0..1, set by nearby capital deaths. */
  flash = 0;
  shake = 0;

  constructor(private readonly camera: THREE.Camera) {
    this.debris = new THREE.InstancedMesh(
      rockGeometry(3, 0), new THREE.MeshStandardMaterial({ color: 0x454b55, metalness: 0.7, roughness: 0.5, emissive: 0xff5a18, emissiveIntensity: 0.25, flatShading: true }), MAX_CHUNKS,
    );
    this.debris.frustumCulled = false;
    this.group.add(this.debris, this.portals.mesh, this.streaks.mesh, this.shields.mesh, this.sprites.mesh, this.shocks.mesh);
    // A fixed number of lights, because changing the count recompiles every lit material.
    for (let i = 0; i < 4; i++) {
      const l = new THREE.PointLight(0xffffff, 0, 900, 1.3);
      this.lights.push(l);
      this.group.add(l);
    }
  }

  clear(): void {
    this.particles.length = this.chunks.length = this.hits.length = this.rings.length = 0;
    this.delayed = [];
    this.trails.clear();
    for (const l of this.lights) l.intensity = 0;
    this.flash = this.shake = 0;
  }

  handle(e: GameEvent): void {
    switch (e.type) {
      case 'shieldHit': {
        const last = this.hits.length > 0 ? this.hits[this.hits.length - 1] : undefined;
        // A sustained beam reports every tick; one ripple per moment is enough.
        if (last && last.ship === e.ship && last.age < 0.12) break;
        if (this.hits.length < 90) this.hits.push({ ship: e.ship, x: e.pos.x, y: e.pos.y, z: e.pos.z, age: 0, alpha: Math.min(1.3, 0.45 + e.power / 70) });
        break;
      }
      case 'hullHit': {
        const big = e.kind === 'torpedo' || e.kind === 'missile';
        const s = e.kind === 'flak' ? 3 : big ? 15 : e.kind === 'battery' ? 8 : 4;
        this.glow(e.pos.x, e.pos.y, e.pos.z, s * 1.6, 1, 0.7, 0.35, 1.6, 0.22);
        if (big) this.fire(e.pos.x, e.pos.y, e.pos.z, 13, 0.75, 7);
        this.sparks(e.pos.x, e.pos.y, e.pos.z, big ? 7 : 2, big ? 95 : 60, 0.5, 1, 0.62, 0.25);
        break;
      }
      case 'fire': {
        const [r, g, b] = TEAM_RGB[e.team];
        if (e.kind === 'ion') {
          this.glow(e.pos.x, e.pos.y, e.pos.z, 70, r, g, b, 3, 0.5);
          this.light(e.pos.x, e.pos.y, e.pos.z, r, g, b, 9000);
        } else if (e.kind !== 'laser') this.glow(e.pos.x, e.pos.y, e.pos.z, e.kind === 'flak' ? 5 : 9, 1, 0.8, 0.5, 1.3, 0.1);
        break;
      }
      case 'flakBurst': {
        this.glow(e.pos.x, e.pos.y, e.pos.z, 20, 1, 0.66, 0.3, 1.5, 0.16);
        this.push(SPRITE.fire, e.pos.x, e.pos.y, e.pos.z, 0, 0, 0, 0.6, 9, 15, 1, 0.8, 0.6, 0.85);
        this.sparks(e.pos.x, e.pos.y, e.pos.z, 4, 105, 0.3, 1, 0.75, 0.4);
        break;
      }
      case 'death':
        this.explode(e.cls, e.team, e.pos, e.vel, e.fwd);
        break;
      case 'built': {
        const [r, g, b] = TEAM_RGB[e.team];
        this.glow(e.pos.x, e.pos.y, e.pos.z, 90, r, g, b, 1.2, 1.3);
        break;
      }
      case 'deposit':
        this.glow(e.pos.x, e.pos.y, e.pos.z, 30, 1, 0.7, 0.2, 1, 0.8);
        break;
      case 'hyperspace': {
        const [r, g, b] = PORTAL_RGB[e.team];
        const arrival = e.stage === 'arrive';
        // Short and small enough on arrival that the hull sliding out stays visible.
        this.glow(e.pos.x, e.pos.y, e.pos.z, e.radius * (arrival ? 3 : 3.5), r, g, b, arrival ? 1.2 : 1.6, arrival ? 0.4 : 0.9);
        this.light(e.pos.x, e.pos.y + e.radius, e.pos.z, r, g, b, e.radius * 240);
        this.sparks(e.pos.x, e.pos.y, e.pos.z, arrival ? 34 : 14, e.radius * 5, 0.9, 0.4 + r * 0.6, 0.4 + g * 0.6, 0.4 + b * 0.6);
        if (arrival) this.rings.push({ x: e.pos.x, y: e.pos.y, z: e.pos.z, r: e.radius * 4.5, n: new THREE.Vector3(0, 1, 0), age: 0, life: 1.1, team: e.team });
        break;
      }
    }
  }

  /** `dt` is battle time: 0 while paused, which freezes every effect in place. */
  update(dt: number, alpha: number, world: World, time: number): void {
    this.frame++;
    this.streaks.material.uniforms.uTime.value = time;
    this.portals.material.uniforms.uTime.value = time;
    this.portals.begin();
    this.sprites.begin();
    this.streaks.begin();
    this.shields.begin();
    this.shocks.begin();
    if (this.delayed.length > 0) {
      const due = this.delayed.filter((d) => (d.t -= dt) <= 0);
      this.delayed = this.delayed.filter((d) => d.t > 0);
      for (const d of due) d.run();
    }
    this.trailClock += dt;
    const sample = this.trailClock >= TRAIL_STEP;
    if (sample) this.trailClock %= TRAIL_STEP;
    this.drawShips(world, alpha, sample, time);
    this.drawProjectiles(world, alpha, sample);
    this.drawBeams(world, dt, time);
    this.drawWindows(world, time);
    this.drawTrails(dt);
    this.drawHits(world, dt, alpha);
    this.drawParticles(dt);
    this.drawRings(dt);
    this.drawDebris(dt);
    for (const l of this.lights) l.intensity *= Math.exp(-dt * 3.2);
    this.flash *= Math.exp(-dt * 4.5);
    this.shake *= Math.exp(-dt * 2.2);
  }

  /** Call after every caller has added its own lines and sprites. */
  flush(): void {
    this.portals.end();
    this.sprites.end();
    this.streaks.end();
    this.shields.end();
    this.shocks.end();
  }

  // ---- Continuous effects -------------------------------------------------------------------------------------------

  private drawShips(world: World, alpha: number, sample: boolean, time: number): void {
    for (const s of world.ships) {
      if (s.phased) continue;
      const clip = s.jump ? clipPlane(s.jump) : null;
      const [r, g, b] = TEAM_RGB[s.team];
      const x = s.prev.x + (s.pos.x - s.prev.x) * alpha;
      const y = s.prev.y + (s.pos.y - s.prev.y) * alpha;
      const z = s.prev.z + (s.pos.z - s.prev.z) * alpha;
      const throttle = Math.min(1, Math.hypot(s.vel.x, s.vel.y, s.vel.z) / s.spec.speed);
      const power = 0.35 + throttle * 0.85;
      shipRotation(this.m, s, alpha);
      const e = this.m.elements;
      for (const [ex, ey, ez, size] of ENGINES[s.cls]) {
        const px = x + e[0] * ex + e[4] * ey + e[8] * ez;
        const py = y + e[1] * ex + e[5] * ey + e[9] * ez;
        const pz = z + e[2] * ex + e[6] * ey + e[10] * ez;
        if (clip && clip[0] * px + clip[2] * pz + clip[3] < 0) continue;
        const k = size * (0.92 + 0.08 * Math.sin(time * 31 + s.id + ex));
        this.sprites.add(px, py, pz, k, r, g, b, power * 0.8);
        // Exhaust plume.
        const l = size * (0.6 + throttle * 2.1);
        this.streaks.add(px, py, pz, px - e[8] * l, py - e[9] * l, pz - e[10] * l, size * 0.3, size * 0.05, r, g, b, power * 1.1, 0);
      }
      if (isStrike(s.cls)) this.track(s.id, 'fighter', s.team, x, y, z, sample);
      if (s.spec.aura) this.streaks.ring(x, y, z, s.spec.aura.radius, 1.2, 0.25, 1, 0.6, 0.2 + 0.08 * Math.sin(time * 2.4), 72, true, time * 0.12);
      if (sample && world.time - s.repairedAt < 0.1 && Math.random() < 0.3) {
        const a = rnd(s.spec.length * 0.45);
        this.push(SPRITE.glow, x + e[8] * a + rnd(s.spec.radius * 0.5), y + s.spec.radius * 0.3, z + e[10] * a + rnd(s.spec.radius * 0.5), 0, 14, 0, 0.9, 7, 1, 0.25, 1, 0.55, 1.5);
      }
      if (s.mining) {
        const o = s.order.type === 'harvest' ? s.order.asteroid : 0;
        const rock = world.asteroids.find((a) => a.id === o);
        if (rock) {
          const nx = x + e[8] * 8;
          const ny = y + e[9] * 8;
          const nz = z + e[10] * 8;
          const wob = Math.sin(time * 9 + s.id) * rock.radius * 0.3;
          this.streaks.add(nx, ny, nz, rock.pos.x + wob, rock.pos.y - wob * 0.5, rock.pos.z, 1.6, 3.4, 1, 0.66, 0.18, 1.1, 0.9, 1);
          this.sprites.add(rock.pos.x + (nx - rock.pos.x) * 0.45, rock.pos.y + (ny - rock.pos.y) * 0.45, rock.pos.z + (nz - rock.pos.z) * 0.45, 13, 1, 0.6, 0.15, 0.9);
        }
      }
      // Badly damaged capitals burn.
      const hurt = s.hull / s.spec.hull;
      if (hurt < 0.45 && s.spec.radius > 15 && Math.random() < (0.5 - hurt) * 0.5 && sample) {
        const a = rnd(s.spec.length * 0.4);
        this.push(SPRITE.fire, x + e[8] * a + rnd(s.spec.radius * 0.2), y + e[9] * a + rnd(4), z + e[10] * a + rnd(s.spec.radius * 0.2), rnd(5), rnd(5) + 3, rnd(5), 1.2, s.spec.radius * 0.13, s.spec.radius * 0.22, 1, 0.7, 0.4, 0.8);
      }
    }
  }

  private drawProjectiles(world: World, alpha: number, sample: boolean): void {
    for (const p of world.projectiles) {
      const [r, g, b] = TEAM_RGB[p.team];
      const x = p.prev.x + (p.pos.x - p.prev.x) * alpha;
      const y = p.prev.y + (p.pos.y - p.prev.y) * alpha;
      const z = p.prev.z + (p.pos.z - p.prev.z) * alpha;
      const k = 1 / (Math.hypot(p.vel.x, p.vel.y, p.vel.z) || 1);
      const dx = p.vel.x * k;
      const dy = p.vel.y * k;
      const dz = p.vel.z * k;
      switch (p.kind) {
        case 'laser':
          this.streaks.add(x, y, z, x - dx * 15, y - dy * 15, z - dz * 15, 0.85, 0.3, r, g, b, 2.6, 0.5);
          break;
        case 'battery':
          this.streaks.add(x, y, z, x - dx * 25, y - dy * 25, z - dz * 25, 2.3, 0.7, 0.4 + r * 0.8, 0.35 + g * 0.6, 0.15 + b * 0.8, 2.4, 0.2);
          this.sprites.add(x, y, z, 6, 0.5 + r, 0.4 + g * 0.6, 0.2 + b, 0.8);
          break;
        case 'flak':
          this.streaks.add(x, y, z, x - dx * 20, y - dy * 20, z - dz * 20, 1.1, 0.25, 1, 0.66, 0.26, 2, 0);
          break;
        case 'missile':
          this.sprites.add(x, y, z, 7.5, 1, 0.8, 0.55, 1.5);
          this.track(p.id, 'missile', p.team, x, y, z, sample);
          break;
        case 'torpedo':
          this.sprites.add(x, y, z, 15, 0.45 + r * 0.5, 0.3 + g * 0.35, 1, 1.3);
          this.track(p.id, 'torpedo', p.team, x, y, z, sample);
          break;
      }
    }
  }

  private drawBeams(world: World, dt: number, time: number): void {
    for (const b of world.beams.values()) {
      const [r, g, bl] = TEAM_RGB[b.team];
      const { from: f, to: t } = b;
      if (!b.firing) {
        const c = b.charge;
        const s = 10 + c * c * 52 + Math.sin(time * 50) * 3 * c;
        this.sprites.add(f.x, f.y, f.z, s, r, g, bl, 0.5 + c * 1.9);
        this.sprites.add(f.x, f.y, f.z, s * 1.5, r, g, bl, c * 0.5, SPRITE.flare);
        // Motes drawn into the muzzle.
        for (let i = 0; i < 9; i++) {
          const a = i * 2.4 + b.ship;
          const q = 1 - ((time * 1.9 + i / 9) % 1);
          const rad = q * 46;
          const x = Math.cos(a) * rad;
          const y = Math.sin(a * 1.7) * rad;
          const z = Math.sin(a) * rad;
          this.streaks.add(f.x + x, f.y + y, f.z + z, f.x + x * 0.72, f.y + y * 0.72, f.z + z * 0.72, 0.5, 1.1, r, g, bl, 0, c * 2);
        }
        continue;
      }
      const ramp = Math.min(1, b.age * 7);
      const pulse = ramp * (0.94 + 0.06 * Math.sin(time * 70));
      this.streaks.add(f.x, f.y, f.z, t.x, t.y, t.z, 30 * pulse, 22 * pulse, r, g, bl, 0.3, 0.04, 1);
      this.streaks.add(f.x, f.y, f.z, t.x, t.y, t.z, 10.5 * pulse, 8 * pulse, r, g, bl, 1.9, 0.3, 1);
      this.streaks.add(f.x, f.y, f.z, t.x, t.y, t.z, 3.6 * pulse, 2.6 * pulse, 0.55 + r * 0.45, 0.55 + g * 0.45, 0.55 + bl * 0.45, 2.6, 0.5);
      this.sprites.add(f.x, f.y, f.z, 40 * pulse, r, g, bl, 1.3);
      this.sprites.add(f.x, f.y, f.z, 46, r, g, bl, 0.9, SPRITE.flare);
      const foe = world.byId.get(world.byId.get(b.ship)?.weapons[b.weapon].target ?? 0);
      if (foe) {
        const dx = f.x - foe.pos.x;
        const dy = f.y - foe.pos.y;
        const dz = f.z - foe.pos.z;
        const k = (foe.spec.radius * 0.45) / (Math.hypot(dx, dy, dz) || 1);
        const x = foe.pos.x + dx * k;
        const y = foe.pos.y + dy * k;
        const z = foe.pos.z + dz * k;
        this.sprites.add(x, y, z, 32 * pulse, 1, 0.75, 0.5, 1.5);
        this.sprites.add(x, y, z, 62 * pulse, r, g, bl, 0.6);
        if (dt > 0 && this.frame % 2 === 0) this.sparks(x, y, z, 2, 130, 0.7, 1, 0.7, 0.35);
        const l = this.lights[b.ship % 2];
        l.position.set(x + dx * 0.05, y + 25, z + dz * 0.05);
        l.color.setRGB(r + 0.3, g + 0.3, bl + 0.3);
        l.intensity = 2600;
      }
    }
  }

  /** The windows of every jump, and the streaks of light that fall into an entrance or spray out of an exit. */
  private drawWindows(world: World, time: number): void {
    for (const j of world.jumps) {
      const [r, g, b] = PORTAL_RGB[j.team];
      for (const { pos, nx, nz, w, h, open, exit } of jumpWindows(j)) {
        this.portals.add(pos.x, pos.y, pos.z, w, h, nx, nz, open, r, g, b, j.ship % 97);
        this.sprites.add(pos.x, pos.y, pos.z, w * 3.2 * open, r, g, b, 0.1 * open);
        const reach = j.gap * 3;
        for (let i = 0; i < 30; i++) {
          const a = i * 2.399 + j.ship;
          const rad = 0.35 + ((i * 0.618) % 1) * 0.75;
          const run = (time * (1 + (i % 5) * 0.22) + i * 0.37) % 1;
          // Distance along the flight path from the window: negative before an entrance, positive after an exit.
          const head = exit ? run ** 1.6 * reach : -((1 - run) ** 1.6) * reach;
          const back = head - reach * (0.1 + 0.2 * (1 - run));
          const tail = exit ? Math.max(0, back) : back;
          const spread = 1 + Math.abs(head / reach) * 0.5;
          const side = Math.cos(a) * rad * w * open * open * spread;
          const x = pos.x + nz * side;
          const y = pos.y + Math.sin(a) * rad * h * Math.min(1, open * 2) * spread;
          const z = pos.z - nx * side;
          const k = open * Math.sin(run * Math.PI) * 1.5;
          this.streaks.add(x + nx * head, y, z + nz * head, x + nx * tail, y, z + nz * tail, 1.5, 0.4, 0.3 + r * 0.7, 0.3 + g * 0.7, 0.3 + b * 0.7, k, 0);
        }
      }
    }
  }

  private track(id: number, kind: Trail['kind'], team: Team, x: number, y: number, z: number, sample: boolean): void {
    const len = TRAIL_LEN[kind];
    let t = this.trails.get(id);
    if (!t) {
      t = { p: new Float32Array(len * 3), head: 0, n: 0, fade: 1, seen: 0, team, kind };
      this.trails.set(id, t);
    }
    t.seen = this.frame;
    if (sample || t.n === 0) {
      t.head = (t.head + 1) % len;
      if (t.n < len) t.n++;
    }
    // The newest point always follows the craft, so a ribbon never lags behind its engine.
    t.p[t.head * 3] = x;
    t.p[t.head * 3 + 1] = y;
    t.p[t.head * 3 + 2] = z;
  }

  private drawTrails(dt: number): void {
    for (const [id, t] of this.trails) {
      if (t.seen !== this.frame) {
        t.fade -= dt * 2.2;
        if (t.fade <= 0) {
          this.trails.delete(id);
          continue;
        }
      }
      const len = TRAIL_LEN[t.kind];
      let [r, g, b] = TEAM_RGB[t.team];
      let w = 1.15;
      let strength = 0.75;
      if (t.kind === 'missile') {
        r = 0.55 + r * 0.45;
        g = 0.38 + g * 0.3;
        b = 0.22 + b * 0.5;
        w = 1.7;
        strength = 0.85;
      } else if (t.kind === 'torpedo') {
        r = 0.4 + r * 0.4;
        g = 0.2 + g * 0.25;
        b = 1;
        w = 3.4;
        strength = 0.9;
      }
      const p = t.p;
      for (let i = 0; i < t.n - 1; i++) {
        const a = ((t.head - i + len) % len) * 3;
        const c = ((t.head - i - 1 + len) % len) * 3;
        const k0 = 1 - i / (len - 1);
        const k1 = 1 - (i + 1) / (len - 1);
        this.streaks.add(p[a], p[a + 1], p[a + 2], p[c], p[c + 1], p[c + 2], w * (0.4 + k0 * 0.6), w * (0.4 + k1 * 0.6), r, g, b, k0 * k0 * strength * t.fade, k1 * k1 * strength * t.fade);
      }
    }
  }

  private drawHits(world: World, dt: number, alpha: number): void {
    for (let i = this.hits.length - 1; i >= 0; i--) {
      const h = this.hits[i];
      h.age += dt / 0.75;
      const s = world.byId.get(h.ship);
      if (h.age >= 1 || !s || s.phased) {
        this.hits.splice(i, 1);
        continue;
      }
      if (isStrike(s.cls)) {
        const c = TEAM_RGB[s.team];
        this.sprites.add(s.pos.x, s.pos.y, s.pos.z, 11, c[0], c[1], c[2], (1 - h.age) * 0.5);
        continue;
      }
      shipRotation(this.m, s, alpha);
      const px = s.prev.x + (s.pos.x - s.prev.x) * alpha;
      const py = s.prev.y + (s.pos.y - s.prev.y) * alpha;
      const pz = s.prev.z + (s.pos.z - s.prev.z) * alpha;
      const e = this.m.elements;
      const rx = s.spec.radius * (s.cls === 'mothership' ? 1.0 : 0.95);
      const rz = s.spec.length * 0.6;
      const dx = h.x - px;
      const dy = h.y - py;
      const dz = h.z - pz;
      this.v.set((dx * e[0] + dy * e[1] + dz * e[2]) / rx, (dx * e[4] + dy * e[5] + dz * e[6]) / rx, (dx * e[8] + dy * e[9] + dz * e[10]) / rz).normalize();
      this.m.scale(this.w.set(rx, rx * 0.85, rz)).setPosition(px, py, pz);
      const [r, g, b] = TEAM_RGB[s.team];
      this.shields.add(this.m, this.v.x, this.v.y, this.v.z, h.age, 0.15 + r * 0.8, 0.15 + g * 0.8, 0.25 + b * 0.8, h.alpha);
    }
  }

  // ---- Particles ----------------------------------------------------------------------------------------------------

  private push(
    kind: number, x: number, y: number, z: number, vx: number, vy: number, vz: number, life: number, size: number, grow: number,
    r: number, g: number, b: number, alpha: number, delay = 0,
  ): void {
    if (this.particles.length >= MAX_PARTICLES) return;
    this.particles.push({ kind, x, y, z, vx, vy, vz, age: -delay, life, size, grow, r, g, b, alpha, seed: Math.random() * 90 });
  }

  private glow(x: number, y: number, z: number, size: number, r: number, g: number, b: number, alpha: number, life: number): void {
    this.push(SPRITE.glow, x, y, z, 0, 0, 0, life, size, size * 0.3, r, g, b, alpha);
  }

  private fire(x: number, y: number, z: number, size: number, life: number, spread: number, delay = 0): void {
    this.push(SPRITE.fire, x, y, z, rnd(spread), rnd(spread), rnd(spread), life, size * 0.55, size, 1, 0.8, 0.55, 1.5, delay);
  }

  private sparks(x: number, y: number, z: number, n: number, speed: number, life: number, r: number, g: number, b: number): void {
    for (let i = 0; i < n; i++) {
      const u = rnd(1);
      const a = Math.random() * Math.PI * 2;
      const h = Math.sqrt(1 - u * u);
      const v = speed * (0.3 + Math.random() * 0.9);
      this.push(SPARK, x, y, z, Math.cos(a) * h * v, u * v, Math.sin(a) * h * v, life * (0.5 + Math.random()), 0.8, 0, r, g, b, 2.2);
    }
  }

  private light(x: number, y: number, z: number, r: number, g: number, b: number, power: number): void {
    const l = this.lights[2].intensity < this.lights[3].intensity ? this.lights[2] : this.lights[3];
    l.position.set(x, y, z);
    l.color.setRGB(r, g, b);
    l.intensity = power;
  }

  private explode(cls: ShipClass, team: Team, pos: GameEventPos, vel: GameEventPos, fwd: GameEventPos): void {
    const spec = SPECS[cls];
    const { x, y, z } = pos;
    if (isStrike(cls) || cls === 'collector') {
      const s = spec.radius;
      this.glow(x, y, z, s * 6, 1, 0.75, 0.45, 2.4, 0.2);
      for (let i = 0; i < 3; i++) this.push(SPRITE.fire, x + rnd(s * 0.6), y + rnd(s * 0.6), z + rnd(s * 0.6), vel.x * 0.25 + rnd(9), vel.y * 0.25 + rnd(9), vel.z * 0.25 + rnd(9), 0.9, s * 1.3, s * 2, 1, 0.75, 0.45, 1.4, i * 0.05);
      this.sparks(x, y, z, 9, 90, 0.8, 1, 0.65, 0.3);
      this.chunksAt(pos, vel, 3, s * 0.3, 45);
      return;
    }
    // Chain reaction: small blasts run along the hull, then the reactor goes.
    const r = spec.radius;
    const big = cls === 'mothership';
    const capital = cls === 'dreadnought' || cls === 'titan';
    const steps = big ? 16 : capital ? 10 : 5;
    const fuse = big ? 2.6 : capital ? 1.3 : 0.55;
    for (let i = 0; i < steps; i++) {
      const t = (i / steps) * fuse;
      const along = (((i * 0.618) % 1) - 0.5) * spec.length * 0.9;
      const bx = x + fwd.x * along + rnd(r * 0.25);
      const by = y + fwd.y * along + rnd(r * 0.2);
      const bz = z + fwd.z * along + rnd(r * 0.25);
      this.delayed.push({
        t,
        run: () => {
          this.glow(bx, by, bz, r * 1.1, 1, 0.7, 0.4, 2.2, 0.25);
          for (let k = 0; k < 3; k++) this.fire(bx + rnd(r * 0.2), by + rnd(r * 0.2), bz + rnd(r * 0.2), r * 0.5, 1.5, 8, k * 0.07);
          this.sparks(bx, by, bz, 10, 120, 1, 1, 0.65, 0.3);
          this.chunksAt({ x: bx, y: by, z: bz }, vel, 3, r * 0.08, 45);
        },
      });
    }
    this.delayed.push({
      t: fuse,
      run: () => {
        const c = TEAM_RGB[team];
        this.glow(x, y, z, r * 7, 1, 0.9, 0.75, 4.2, 0.55);
        this.push(SPRITE.flare, x, y, z, 0, 0, 0, 0.9, r * 4.4, r, 1, 0.8, 0.6, 2.4);
        for (let i = 0; i < (big ? 46 : 20); i++) {
          const a = rnd(spec.length * 0.42);
          this.push(SPRITE.fire, x + fwd.x * a + rnd(r * 0.4), y + fwd.y * a + rnd(r * 0.4), z + fwd.z * a + rnd(r * 0.4), rnd(r * 0.45), rnd(r * 0.45), rnd(r * 0.45), 1.6 + Math.random() * 1.8, r * (0.35 + Math.random() * 0.4), r * 0.9, 1, 0.75, 0.5, 1.6, Math.random() * 0.25);
        }
        // Embers that hang in the wreck in the colour of its drive.
        for (let i = 0; i < 14; i++) this.push(SPRITE.glow, x + rnd(r), y + rnd(r * 0.6), z + rnd(r), rnd(16), rnd(16), rnd(16), 2 + Math.random() * 3, r * 0.1, 0, c[0], c[1], c[2], 1);
        this.sparks(x, y, z, big ? 120 : 52, big ? 330 : 230, 1.7, 1, 0.68, 0.32);
        this.chunksAt(pos, vel, big ? 70 : 24, r * 0.13, big ? 130 : 85);
        const n = new THREE.Vector3(rnd(0.5), 1, rnd(0.5)).normalize();
        this.rings.push({ x, y, z, r: r * (big ? 11 : 7), n, age: 0, life: big ? 2.6 : 1.7, team });
        if (big || capital) this.rings.push({ x, y, z, r: r * (big ? 7 : 4.5), n: new THREE.Vector3(fwd.x, fwd.y, fwd.z), age: 0, life: 1.5, team });
        this.light(x, y + r, z, 1, 0.7, 0.42, r * (big ? 900 : 520));
        const d = this.v.set(x, y, z).distanceTo(this.camera.position);
        const near = Math.max(0, 1 - d / (big ? 4500 : 1100)) * (big ? 1 : 0.45);
        this.flash = Math.min(0.9, this.flash + near * 0.6);
        this.shake = Math.min(1, this.shake + near);
      },
    });
  }

  private chunksAt(pos: GameEventPos, vel: GameEventPos, n: number, size: number, speed: number): void {
    for (let i = 0; i < n && this.chunks.length < MAX_CHUNKS; i++) {
      this.chunks.push({
        pos: new THREE.Vector3(pos.x + rnd(size * 3), pos.y + rnd(size * 3), pos.z + rnd(size * 3)),
        vel: new THREE.Vector3(vel.x * 0.4 + rnd(speed), vel.y * 0.4 + rnd(speed * 0.7), vel.z * 0.4 + rnd(speed)),
        axis: new THREE.Vector3(rnd(1), rnd(1), rnd(1)).normalize(),
        size: size * (0.4 + Math.random() * 1.3), age: 0, life: 3 + Math.random() * 5,
      });
    }
  }

  private drawParticles(dt: number): void {
    const list = this.particles;
    const drag = Math.exp(-dt * 0.9);
    let keep = 0;
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      p.age += dt;
      if (p.age >= p.life) continue;
      list[keep++] = p;
      if (p.age < 0) continue;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.z += p.vz * dt;
      p.vx *= drag;
      p.vy *= drag;
      p.vz *= drag;
      const k = p.age / p.life;
      if (p.kind === SPARK) {
        const l = 0.085;
        this.streaks.add(p.x, p.y, p.z, p.x - p.vx * l, p.y - p.vy * l, p.z - p.vz * l, p.size, p.size * 0.2, p.r, p.g, p.b, p.alpha * (1 - k), 0);
      } else if (p.kind === SPRITE.fire) {
        this.sprites.add(p.x, p.y, p.z, p.size + p.grow * Math.sqrt(k), p.r, p.g, p.b, p.alpha, SPRITE.fire, k, p.seed);
      } else {
        const f = 1 - k;
        this.sprites.add(p.x, p.y, p.z, p.size + p.grow * k, p.r, p.g, p.b, p.alpha * f * f, p.kind);
      }
    }
    list.length = keep;
  }

  private drawRings(dt: number): void {
    for (let i = this.rings.length - 1; i >= 0; i--) {
      const s = this.rings[i];
      s.age += dt / s.life;
      if (s.age >= 1) {
        this.rings.splice(i, 1);
        continue;
      }
      const c = TEAM_RGB[s.team];
      const grow = 1 - (1 - s.age) ** 2.4;
      this.shocks.add(s.x, s.y, s.z, s.r * grow, s.n.x, s.n.y, s.n.z, s.age, 0.7 + c[0] * 0.3, 0.55 + c[1] * 0.35, 0.45 + c[2] * 0.45, 1);
    }
  }

  private drawDebris(dt: number): void {
    let n = 0;
    for (let i = this.chunks.length - 1; i >= 0; i--) {
      const c = this.chunks[i];
      c.age += dt;
      if (c.age >= c.life) {
        this.chunks.splice(i, 1);
        continue;
      }
      c.pos.addScaledVector(c.vel, dt);
      const s = c.size * Math.min(1, (c.life - c.age) * 1.2);
      this.q.setFromAxisAngle(c.axis, c.age * 2.4);
      this.debris.setMatrixAt(n++, this.m.compose(c.pos, this.q, this.v.set(s, s * 0.45, s * 1.5)));
      if (c.age < 1.6 && c.size > 1) this.sprites.add(c.pos.x, c.pos.y, c.pos.z, s * 2.3, 1, 0.45, 0.15, (1 - c.age / 1.6) * 0.5);
    }
    this.debris.count = n;
    this.debris.instanceMatrix.needsUpdate = true;
  }
}

type GameEventPos = { x: number; y: number; z: number };

/** Rotation of a ship at interpolation factor `t`: nose along +z, banked by its roll. Translation is zeroed. */
export function shipRotation(m: THREE.Matrix4, s: Ship, t: number): THREE.Matrix4 {
  let fx = s.prevFwd.x + (s.fwd.x - s.prevFwd.x) * t;
  let fy = s.prevFwd.y + (s.fwd.y - s.prevFwd.y) * t;
  let fz = s.prevFwd.z + (s.fwd.z - s.prevFwd.z) * t;
  const l = Math.hypot(fx, fy, fz) || 1;
  fx /= l;
  fy /= l;
  fz /= l;
  const h = Math.hypot(fx, fz) || 1e-6;
  const px = fz / h;
  const pz = -fx / h;
  const ux = fy * pz;
  const uy = fz * px - fx * pz;
  const uz = -fy * px;
  const roll = s.prevRoll + (s.roll - s.prevRoll) * t;
  const c = Math.cos(roll);
  const n = Math.sin(roll);
  // Bank: tip the deck toward the inside of the turn.
  const vx = ux * c - px * n;
  const vy = uy * c;
  const vz = uz * c - pz * n;
  return m.set(
    vy * fz - vz * fy, vx, fx, 0,
    vz * fx - vx * fz, vy, fy, 0,
    vx * fy - vy * fx, vz, fz, 0,
    0, 0, 0, 1,
  );
}
