import * as THREE from 'three';
import { isStrike } from '../ships/specs';
import { clamp, copy, lerp, set, v3, type V3 } from '../sim/vec';
import { type Ship, type World } from '../sim/world';

const DIST_MIN = 45;
const DIST_MAX = 7500;
const SENSOR_DIST = 5600;

interface View {
  target: V3;
  yaw: number;
  pitch: number;
  dist: number;
}

/** Orbit camera with smoothing, follow, a sensor overview and an automatic cinematic director. */
export class CameraRig {
  private readonly goal: View = { target: v3(), yaw: 0, pitch: 0.5, dist: 900 };
  private readonly now: View = { target: v3(), yaw: 0, pitch: 0.5, dist: 900 };
  private saved: View | null = null;
  private follow: number[] = [];
  private shotT = 0;
  private subject = 0;
  private drift = 0.05;
  private chase = false;
  sensor = false;
  /** 0..1, smoothed. */
  sensorBlend = 0;
  cinematic = false;
  private readonly offset = new THREE.Vector3();

  constructor(private readonly camera: THREE.PerspectiveCamera) {}

  get following(): boolean {
    return this.follow.length > 0;
  }

  get distance(): number {
    return this.now.dist;
  }

  jump(target: V3, yaw: number, pitch: number, dist: number): void {
    for (const v of [this.goal, this.now]) {
      copy(v.target, target);
      v.yaw = yaw;
      v.pitch = pitch;
      v.dist = dist;
    }
    this.follow = [];
    this.saved = null;
    this.sensor = false;
    this.sensorBlend = 0;
  }

  orbit(dx: number, dy: number): void {
    this.goal.yaw -= dx * 0.005;
    this.goal.pitch = clamp(this.goal.pitch + dy * 0.004, -1.35, 1.5);
  }

  zoom(steps: number): void {
    this.goal.dist = clamp(this.goal.dist * 1.15 ** steps, DIST_MIN, DIST_MAX);
  }

  /** Pans in the screen plane projected onto the battlefield; speed grows with zoom distance. */
  pan(right: number, forward: number, dt: number): void {
    if (right === 0 && forward === 0) return;
    this.follow = [];
    const k = (this.goal.dist * 0.85 + 60) * dt;
    const s = Math.sin(this.goal.yaw);
    const c = Math.cos(this.goal.yaw);
    const t = this.goal.target;
    t.x = clamp(t.x + (right * c - forward * s) * k, -5000, 5000);
    t.z = clamp(t.z + (-right * s - forward * c) * k, -5000, 5000);
  }

  focus(ids: readonly number[], world: World): void {
    const ships = ids.map((id) => world.byId.get(id)).filter((s) => s !== undefined);
    if (ships.length === 0) return;
    this.follow = [...ids];
    let r = 0;
    for (const s of ships) r = Math.max(r, s.spec.length);
    if (this.sensor) this.toggleSensor();
    this.goal.dist = clamp(r * 2.4 + Math.sqrt(ships.length) * 25, 90, 900);
    this.goal.pitch = clamp(this.goal.pitch, 0.15, 0.7);
  }

  toggleSensor(): void {
    this.sensor = !this.sensor;
    if (this.sensor) {
      this.cinematic = false;
      this.saved = { ...this.goal, target: { ...this.goal.target } };
      this.goal.dist = SENSOR_DIST;
      this.goal.pitch = 0.86;
      set(this.goal.target, this.goal.target.x * 0.15, 0, this.goal.target.z * 0.15);
      this.follow = [];
    } else if (this.saved) {
      this.goal.dist = this.saved.dist;
      this.goal.pitch = this.saved.pitch;
      copy(this.goal.target, this.saved.target);
      this.saved = null;
    }
  }

  setCinematic(on: boolean): void {
    if (on && this.sensor) this.toggleSensor();
    this.cinematic = on;
    this.shotT = 0;
    if (!on) {
      this.goal.pitch = clamp(this.goal.pitch, 0.25, 1);
      this.goal.dist = Math.max(this.goal.dist, 420);
    }
  }

  update(dt: number, world: World, preferred: readonly number[], shake: number, time: number): void {
    if (this.cinematic) this.direct(dt, world, preferred);
    else if (this.follow.length > 0) this.track(world);
    const snap = 1 - Math.exp(-dt * (this.sensor || this.saved ? 4 : 8));
    const g = this.goal;
    const n = this.now;
    n.target.x = lerp(n.target.x, g.target.x, snap);
    n.target.y = lerp(n.target.y, g.target.y, snap);
    n.target.z = lerp(n.target.z, g.target.z, snap);
    n.yaw = lerp(n.yaw, g.yaw, snap);
    n.pitch = lerp(n.pitch, g.pitch, snap);
    // Zoom in log space: an even feel from a fighter to the whole map.
    n.dist = Math.exp(lerp(Math.log(n.dist), Math.log(g.dist), 1 - Math.exp(-dt * 5)));
    this.sensorBlend = clamp(this.sensorBlend + (this.sensor ? dt : -dt) * 1.7, 0, 1);

    const c = Math.cos(n.pitch);
    this.offset.set(Math.sin(n.yaw) * c, Math.sin(n.pitch), Math.cos(n.yaw) * c).multiplyScalar(n.dist);
    const k = shake * shake * Math.min(16, n.dist * 0.02);
    this.camera.position.set(
      n.target.x + this.offset.x + Math.sin(time * 61) * k,
      n.target.y + this.offset.y + Math.sin(time * 53 + 1) * k,
      n.target.z + this.offset.z + Math.sin(time * 47 + 2) * k,
    );
    this.camera.lookAt(n.target.x, n.target.y, n.target.z);
    this.camera.updateMatrixWorld();
  }

  private track(world: World): void {
    let n = 0;
    const c = v3();
    for (const id of this.follow) {
      const s = world.byId.get(id);
      if (!s) continue;
      c.x += s.pos.x;
      c.y += s.pos.y;
      c.z += s.pos.z;
      n++;
    }
    if (n === 0) {
      this.follow = [];
      return;
    }
    set(this.goal.target, c.x / n, c.y / n, c.z / n);
  }

  /** Cuts between ships that are fighting, holding each shot for several seconds. */
  private direct(dt: number, world: World, preferred: readonly number[]): void {
    this.shotT -= dt;
    let s = world.byId.get(this.subject);
    if (this.shotT <= 0 || !s) {
      s = this.cast(world, preferred);
      if (!s) return;
      this.subject = s.id;
      this.shotT = 7 + Math.random() * 4;
      this.chase = isStrike(s.cls) || Math.random() < 0.45;
      this.drift = (Math.random() < 0.5 ? -1 : 1) * (0.05 + Math.random() * 0.07);
      const foe = world.byId.get(s.target);
      // Open from behind the subject's shoulder, so its target is in the frame.
      const face = foe ? Math.atan2(foe.pos.x - s.pos.x, foe.pos.z - s.pos.z) : Math.atan2(s.fwd.x, s.fwd.z);
      const g = this.goal;
      g.yaw = face + Math.PI + (Math.random() < 0.5 ? -1 : 1) * (0.35 + Math.random() * 0.5);
      g.pitch = 0.08 + Math.random() * 0.32;
      g.dist = s.spec.length * (isStrike(s.cls) ? 8 : 1.5 + Math.random() * 0.9) + 30;
      copy(g.target, s.pos);
      this.now.yaw = g.yaw - this.drift * 2;
      this.now.pitch = g.pitch + 0.05;
      this.now.dist = g.dist * 1.12;
      copy(this.now.target, s.pos);
    }
    const g = this.goal;
    copy(g.target, s.pos);
    if (this.chase && !isStrike(s.cls)) g.target.y += s.spec.radius * 0.3;
    g.yaw += this.drift * dt;
    g.dist *= 1 - dt * 0.012;
  }

  private cast(world: World, preferred: readonly number[]): Ship | undefined {
    const own = preferred.map((id) => world.byId.get(id)).filter((s) => s !== undefined);
    if (own.length > 0) return own[Math.floor(Math.random() * own.length)];
    let best: Ship | undefined;
    let score = -1;
    for (const s of world.ships) {
      if (s.cls === 'collector' || s.phased || s.id === this.subject) continue;
      const beam = world.beams.get(s.id);
      const k = Math.random() * 2 + (s.target ? 1.5 : 0) + (beam ? 2.5 : 0) + (s.jump ? 3 : 0) + (s.cls === 'dreadnought' || s.cls === 'titan' ? 0.8 : s.cls === 'mothership' ? 0.3 : isStrike(s.cls) ? -0.6 : 0.5);
      if (k > score) {
        score = k;
        best = s;
      }
    }
    return best;
  }
}
