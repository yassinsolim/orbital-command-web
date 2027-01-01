import * as THREE from 'three';
import { ADMIRALS, type AdmiralId } from './ai/admiral';
import { AudioEngine } from './audio/audio';
import { CameraRig } from './controls/camera';
import { Input, type Armed, type KeyAction } from './controls/input';
import { inBox, pick, project, rayToPlane, type Rect } from './controls/projection';
import { SceneRenderer } from './render/scene';
import { TEAM_RGB } from './render/fx';
import { SPECS, isStrike, mainRange, type ShipClass } from './ships/specs';
import { FORMATIONS, type Formation } from './sim/formations';
import { Battle, WAVES, type BattleOptions, type ScenarioId } from './sim/scenarios';
import { v3, type V3 } from './sim/vec';
import { STANCES, TICK, type Ship, type Stance, type World } from './sim/world';
import { $, Hud, clock } from './ui/hud';
import { Overlay } from './ui/overlay';

interface Marker {
  pos: V3;
  age: number;
  attack: boolean;
}

type Mode = 'menu' | 'play' | 'watch';

/** What the browser tests read. It can look but not touch. */
export interface Snapshot {
  mode: Mode;
  time: number;
  paused: boolean;
  sensor: number;
  cinematic: boolean;
  credits: number;
  queue: number;
  selected: number[];
  winner: number | null;
  fps: number;
  pixelRatio: number;
  projectiles: number;
  wave: number;
  jumps: { ship: number; team: number; phase: string; to: V3 }[];
  ships: {
    id: number; cls: ShipClass; team: number; hull: number; shield: number; order: string; pos: V3; x: number; y: number; depth: number;
    phased: boolean; jumpReady: boolean; carrier: number;
  }[];
}

export class Game {
  private readonly scene: SceneRenderer;
  private readonly rig: CameraRig;
  private readonly overlay: Overlay;
  private readonly audio = new AudioEngine();
  private readonly hud: Hud;
  private readonly input: Input;
  private battle!: Battle;
  private mode: Mode = 'menu';
  private paused = false;
  private acc = 0;
  private last = 0;
  private time = 0;
  private hudAt = 0;
  private endAt = Infinity;
  private fps = 60;
  private readonly selected = new Set<number>();
  private readonly groups = new Map<number, number[]>();
  private lastGroup = { n: 0, t: 0 };
  private formation: Formation = 'delta';
  private armed: Armed = null;
  private hover = 0;
  private lift: { at: V3; y: number } | null = null;
  /** Where the armed jump would go and what it would cost. */
  private plan: { slots: V3[]; cost: number; refusal: string | null } | null = null;
  private readonly markers: Marker[] = [];
  private readonly vp = new THREE.Matrix4();
  private readonly ray = new THREE.Vector3();
  private readonly right = new THREE.Vector3();

  constructor() {
    const canvas = $<HTMLCanvasElement>('view');
    this.scene = new SceneRenderer(canvas);
    this.rig = new CameraRig(this.scene.camera);
    this.overlay = new Overlay($<HTMLCanvasElement>('overlay'));
    this.hud = new Hud({
      build: (cls) => this.build(cls),
      cancel: (i) => this.battle.world.cancel(0, i),
      formation: (f) => this.setFormation(f),
      stance: (s) => this.setStance(s),
      order: (o) => this.key(o),
      route: () => this.arm(this.armed === 'route' ? null : 'route'),
      select: (cls) => this.select(this.own().filter((s) => s.cls === cls && this.selected.has(s.id))),
    });
    this.input = new Input(canvas, {
      click: (x, y, add) => this.click(x, y, add),
      doubleClick: (x, y) => this.doubleClick(x, y),
      box: (r, add) => this.boxSelect(r, add),
      context: (x, y, lift) => this.context(x, y, lift),
      lifting: (x, y, lift) => this.lifting(x, y, lift),
      orbit: (dx, dy) => this.rig.orbit(dx, dy),
      zoom: (n) => this.rig.zoom(n),
      key: (k) => this.key(k),
      group: (n, assign) => this.group(n, assign),
    });
    const press = (id: string, k: KeyAction): void => {
      $(id).onclick = () => this.key(k);
    };
    press('b-pause', 'pause');
    press('b-sensor', 'sensor');
    press('b-cine', 'cinema');
    press('b-mute', 'mute');
    press('b-help', 'help');
    $('b-exit').onclick = () => this.menu();
    $('to-menu').onclick = () => this.menu();
    $('again').onclick = () => this.start({ ...this.battle.opts, seed: newSeed() });
    // A clicked button must not keep the focus, or Space would press it again instead of pausing.
    $('hud').addEventListener('click', (e) => {
      if (e.detail > 0) (document.activeElement as HTMLElement | null)?.blur();
    });
    window.addEventListener('resize', () => {
      this.scene.resize();
      this.overlay.resize();
    });
    // A hidden tab stops drawing, so the battle waits instead of jumping ahead.
    document.addEventListener('visibilitychange', () => {
      this.last = 0;
      this.input.reset();
    });
    this.menu();
    requestAnimationFrame((t) => this.frame(t));
  }

  // ---- Modes --------------------------------------------------------------------------------------------------------

  menu(): void {
    this.mode = 'menu';
    this.load({ scenario: 'clash', admiral: 'solis', ally: 'vane', seed: 7 });
    $('menu').hidden = false;
    $('hud').hidden = true;
    this.rig.setCinematic(true);
    document.body.classList.remove('cinema');
  }

  play(scenario: ScenarioId, admiral: AdmiralId): void {
    this.start({ scenario, admiral, ally: null, seed: newSeed() });
  }

  watch(scenario: ScenarioId, admiral: AdmiralId): void {
    // The opposing doctrine makes the better fight: the wall against the wolves, the strategist against either.
    const ally: AdmiralId = admiral === 'vane' ? 'kestrel' : admiral === 'kestrel' ? 'solis' : 'vane';
    this.start({ scenario, admiral, ally, seed: newSeed() });
  }

  private start(opts: BattleOptions): void {
    this.audio.start();
    this.mode = opts.ally ? 'watch' : 'play';
    this.load(opts);
    $('menu').hidden = true;
    this.input.enabled = true;
    this.hud.begin(this.battle, ADMIRALS[opts.admiral], opts.ally && ADMIRALS[opts.ally]);
    const home = this.battle.world.mothership(0)!;
    this.rig.jump(v3(home.pos.x + 190, 0, home.pos.z), -Math.PI / 2 - 0.38, 0.42, opts.scenario === 'clash' ? 820 : 720);
    this.setCinema(opts.ally !== null);
    this.hud.banner({ skirmish: 'Nebula Skirmish', clash: 'Dreadnought Clash', laststand: 'Last Stand' }[opts.scenario]);
  }

  private load(opts: BattleOptions): void {
    this.battle = new Battle(opts);
    this.scene.fx.clear();
    this.selected.clear();
    this.groups.clear();
    this.markers.length = 0;
    this.arm(null);
    this.lift = null;
    this.hover = 0;
    this.acc = 0;
    this.endAt = Infinity;
    this.input.enabled = false;
    this.input.reset();
    this.setPaused(false);
    $<HTMLDialogElement>('result').close();
    $<HTMLDialogElement>('help').close();
    this.rig.jump(v3(), 0.6, 0.35, 1400);
  }

  private setPaused(p: boolean): void {
    this.paused = p;
    $('b-pause').setAttribute('aria-pressed', String(p));
  }

  private setCinema(on: boolean): void {
    this.rig.setCinematic(on);
    document.body.classList.toggle('cinema', on);
    $('b-cine').setAttribute('aria-pressed', String(on));
    $('b-sensor').setAttribute('aria-pressed', String(this.rig.sensor));
  }

  private finish(): void {
    this.endAt = Infinity;
    const w = this.battle.world;
    const won = w.winner === 0;
    const { scenario, admiral, ally } = this.battle.opts;
    const names = [ally ? ADMIRALS[ally].name : 'You', ADMIRALS[admiral].name];
    $('result-title').textContent = ally ? `${names[won ? 0 : 1]} wins` : won ? 'Victory' : 'The Mothership is lost';
    $('result-text').textContent = scenario === 'laststand'
      ? (won ? `All ${WAVES} waves broken in ${clock(w.time)}.` : `Held until wave ${this.battle.wave} of ${WAVES}, ${clock(w.time)}.`)
      : `${SPECS.mothership.name} destroyed after ${clock(w.time)}.`;
    $('r-own').textContent = names[0];
    $('r-foe').textContent = names[1];
    const rows: [string, 'killed' | 'lost' | 'built' | 'harvested'][] = [['Ships destroyed', 'killed'], ['Ships lost', 'lost'], ['Units built', 'built'], ['Ore mined', 'harvested']];
    $('result-rows').innerHTML = rows.map(([label, k]) => `<tr><td>${label}</td><td>${Math.round(w.teams[0][k])}</td><td>${Math.round(w.teams[1][k])}</td></tr>`).join('');
    $<HTMLDialogElement>('result').showModal();
  }

  // ---- Frame --------------------------------------------------------------------------------------------------------

  private frame(now: number): void {
    requestAnimationFrame((t) => this.frame(t));
    const raw = this.last ? (now - this.last) / 1000 : 1 / 60;
    this.last = now;
    const dt = Math.min(raw, 0.1);
    this.time += dt;
    if (raw > 0) this.fps += (1 / raw - this.fps) * 0.05;
    this.scene.adapt(raw);
    const w = this.battle.world;
    const halted = this.paused || $<HTMLDialogElement>('help').open;
    if (!halted) {
      this.acc += dt;
      while (this.acc >= TICK) {
        this.acc -= TICK;
        this.battle.step();
      }
      if (w.events.length > 0) {
        const events = w.events;
        w.events = [];
        this.scene.handle(events);
        if (this.mode !== 'menu') {
          for (const e of events) {
            this.audio.handle(e);
            this.hud.handle(e);
            if (e.type === 'end') this.endAt = this.time + 5;
          }
        } else if (w.winner !== null) this.endAt = Math.min(this.endAt, this.time + 8);
      }
    }
    if (this.time >= this.endAt) {
      if (this.mode === 'menu') this.menu();
      else this.finish();
    }
    const alpha = this.acc / TICK;
    const p = this.input.pan(now);
    if ((p.x || p.y) && this.rig.cinematic && this.mode !== 'menu') this.setCinema(false);
    this.rig.pan(p.x, p.y, dt);
    this.rig.update(dt, w, this.mode === 'play' ? [...this.selected] : [], this.scene.fx.shake, this.time);
    const cam = this.scene.camera;
    this.vp.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    this.right.setFromMatrixColumn(cam.matrixWorld, 0);
    this.audio.setListener({ x: cam.position.x, y: cam.position.y, z: cam.position.z, rx: this.right.x, rz: this.right.z });
    for (const id of this.selected) if (!w.byId.has(id)) this.selected.delete(id);

    this.scene.prepare(w, alpha, halted ? 0 : dt, this.time, this.rig.sensorBlend);
    this.planJump(w);
    this.holograms(w, dt);
    this.scene.present(dt, this.time, this.rig.sensorBlend);

    if (this.mode === 'menu') {
      this.overlay.draw(w, this.vp.elements, 1, { ...EMPTY_OVERLAY });
      return;
    }
    this.updateHover(w);
    const targets = new Set<number>();
    for (const id of this.selected) {
      const o = w.byId.get(id)?.order;
      if (o?.type === 'attack') targets.add(o.target);
    }
    this.overlay.draw(w, this.vp.elements, this.focal(), {
      selected: this.selected, hover: this.hover, box: this.input.dragBox, sensor: this.rig.sensorBlend, targets, time: this.time, show: !this.rig.cinematic,
      hint: this.plan && { ...this.input.mouse, text: this.plan.refusal ?? `Jump: ${this.plan.cost} ore`, bad: this.plan.refusal !== null },
    });
    if (this.time >= this.hudAt) {
      this.hudAt = this.time + 0.12;
      this.hud.update(this.battle, this.chosen(), this.formation, this.paused);
    }
  }

  private planJump(w: World): void {
    this.plan = null;
    if ((this.armed !== 'jump' && this.armed !== 'route') || this.rig.cinematic) return;
    const at = this.groundAt(this.input.mouse.x, this.input.mouse.y);
    if (!at) return;
    if (this.armed === 'jump') this.plan = w.quoteJump([...this.selected], at, this.formation);
    else this.plan = { ...w.quoteQueue(0, at), slots: [at] };
  }

  /** Order lines, waypoint rings, altitude stems and weapon ranges. Drawn as light in the 3D scene. */
  private holograms(w: World, dt: number): void {
    const s = this.scene.fx.streaks;
    for (let i = this.markers.length - 1; i >= 0; i--) {
      const m = this.markers[i];
      m.age += dt;
      if (m.age > 1.5) {
        this.markers.splice(i, 1);
        continue;
      }
      const k = m.age / 1.5;
      const [r, g, b] = m.attack ? [1, 0.25, 0.15] : [0.3, 1, 0.65];
      const size = Math.max(16, this.rig.distance * 0.035);
      for (let j = 0; j < 3; j++) {
        const q = (k * 1.6 + j / 3) % 1;
        s.ring(m.pos.x, m.pos.y, m.pos.z, size * (1.9 - q * 1.6), 0.9, r, g, b, (1 - k) * q * 1.5, 36);
      }
      s.add(m.pos.x, m.pos.y, m.pos.z, m.pos.x, m.pos.y + size * 1.5, m.pos.z, 1.1, 0.2, r, g, b, (1 - k) * 1.3, 0);
    }
    if (this.rig.cinematic) return;
    if (this.plan) {
      const [r, g, b] = this.plan.refusal ? [1, 0.3, 0.2] : [0.1, 0.9, 1];
      for (const p of this.plan.slots) {
        s.ring(p.x, p.y, p.z, 46, 1.4, r, g, b, 1.1, 40, true, this.time * 0.5);
        s.add(p.x, p.y, p.z, p.x, p.y + 110, p.z, 1.6, 0.3, r, g, b, 1.1, 0);
      }
    }
    const sensor = this.rig.sensorBlend;
    let ranges = 0;
    const chosenUnits = new Set(this.chosen().map((c) => c.wing || c.id)).size;
    // Many lines at once: keep each one faint.
    const faint = 1 / Math.sqrt(Math.max(1, chosenUnits / 3));
    const wings = new Set<number>();
    for (const ship of w.ships) {
      if (ship.phased) continue;
      const sel = this.selected.has(ship.id);
      if (ship.wing) {
        // One line per wing is enough.
        if (wings.has(ship.wing)) continue;
        wings.add(ship.wing);
      }
      const { x, y, z } = ship.pos;
      if (sensor > 0.05) {
        const [r, g, b] = TEAM_RGB[ship.team];
        if (Math.abs(y) > 6) s.add(x, y, z, x, 0, z, 1, 1, r, g, b, 0.5 * sensor, 0.25 * sensor);
        s.ring(x, 0, z, 26, 1.5, r, g, b, 0.5 * sensor, 14);
        // Fleet vector: where this unit will be in 12 seconds.
        s.add(x, y, z, x + ship.vel.x * 12, y + ship.vel.y * 12, z + ship.vel.z * 12, 2.5, 0.5, r, g, b, 1.2 * sensor, 0.15 * sensor);
        if (ship.cls === 'mothership') s.ring(x, 0, z, ship.spec.sensor, 2.5, r, g, b, 0.4 * sensor, 96, true, this.time * 0.02);
      }
      if (!sel) continue;
      const range = mainRange(ship.cls);
      const ringed = sensor > 0.5 ? 10 : chosenUnits <= 3 ? 3 : 0;
      if (range > 0 && ranges++ < ringed) s.ring(x, y, z, range, 0.9, 0.3, 0.8, 1, 0.16 + sensor * 0.3, 72, true, this.time * 0.05);
      const o = ship.order;
      if (o.type === 'move' || o.type === 'attackMove') {
        const c = o.type === 'move' ? [0.25, 1, 0.62] : [1, 0.62, 0.2];
        s.add(x, y, z, o.point.x, o.point.y, o.point.z, 0.8, 0.8, c[0], c[1], c[2], 0.1 * faint, 0.5 * faint);
        s.ring(o.point.x, o.point.y, o.point.z, Math.max(9, ship.spec.radius * 0.6), 0.8, c[0], c[1], c[2], 0.6, 24);
        if (Math.abs(o.point.y) > 6) s.add(o.point.x, o.point.y, o.point.z, o.point.x, 0, o.point.z, 0.6, 0.6, c[0], c[1], c[2], 0.35, 0.1);
      } else if (o.type === 'attack' || o.type === 'guard') {
        const t = w.byId.get(o.type === 'attack' ? o.target : o.ward);
        if (t) {
          const c = o.type === 'attack' ? [1, 0.25, 0.16] : [0.35, 0.75, 1];
          s.add(x, y, z, t.pos.x, t.pos.y, t.pos.z, 0.8, 0.8, c[0], c[1], c[2], 0.1 * faint, 0.45 * faint);
        }
      }
    }
    if (this.lift) {
      const { at, y } = this.lift;
      s.ring(at.x, 0, at.z, 40, 0.8, 0.3, 1, 0.65, 0.5, 36);
      s.ring(at.x, y, at.z, 40, 1.2, 0.3, 1, 0.65, 1.3, 36);
      s.add(at.x, 0, at.z, at.x, y, at.z, 1, 1, 0.3, 1, 0.65, 0.8, 1.2);
    }
  }

  // ---- Picking ------------------------------------------------------------------------------------------------------

  private focal(): number {
    return window.innerHeight / 2 / Math.tan((this.scene.camera.fov * Math.PI) / 360);
  }

  private own(): Ship[] {
    return this.battle.world.ships.filter((s) => s.team === 0);
  }

  private chosen(): Ship[] {
    return this.own().filter((s) => this.selected.has(s.id));
  }

  private shipAt(x: number, y: number, ships: readonly Ship[]): Ship | undefined {
    return pick(ships.filter((s) => !s.phased), (s) => s.spec.radius, x, y, this.vp.elements, window.innerWidth, window.innerHeight, this.focal());
  }

  private updateHover(w: World): void {
    const { x, y } = this.input.mouse;
    this.hover = this.input.dragBox || document.elementFromPoint(x, y)?.id !== 'view' ? 0 : this.shipAt(x, y, w.ships)?.id ?? 0;
  }

  private groundAt(x: number, y: number): V3 | null {
    const cam = this.scene.camera;
    this.ray.set((x / window.innerWidth) * 2 - 1, 1 - (y / window.innerHeight) * 2, 0.5).unproject(cam).sub(cam.position).normalize();
    const p = rayToPlane(cam.position, this.ray, 0);
    return p && Math.hypot(p.x, p.z) < 12000 ? p : null;
  }

  // ---- Selection and orders -----------------------------------------------------------------------------------------

  /** Selects ships; one craft of a wing always brings the rest. */
  private select(ships: readonly Ship[], add = false): void {
    if (!add) this.selected.clear();
    const wings = new Set(ships.map((s) => s.wing).filter((n) => n > 0));
    for (const s of ships) this.selected.add(s.id);
    if (wings.size > 0) for (const s of this.own()) if (wings.has(s.wing)) this.selected.add(s.id);
    if (ships.length > 0) this.audio.ui('select');
    this.hudAt = 0;
  }

  private click(x: number, y: number, add: boolean): void {
    if (this.mode !== 'play' || this.rig.cinematic) return;
    const w = this.battle.world;
    if (this.armed === 'jump' || this.armed === 'route') {
      this.jump(this.armed, this.groundAt(x, y));
      return;
    }
    if (this.armed === 'attackMove') {
      const foe = this.shipAt(x, y, w.ships.filter((s) => s.team === 1));
      if (foe) this.attack(foe);
      else this.moveTo(this.groundAt(x, y), 0, true);
      this.arm(null);
      return;
    }
    const mine = this.shipAt(x, y, this.own());
    if (this.armed === 'guard') {
      if (mine) this.guard(mine);
      else this.audio.ui('error');
      this.arm(null);
      return;
    }
    if (mine) this.select([mine], add);
    else if (!add) this.select([]);
  }

  private doubleClick(x: number, y: number): void {
    if (this.mode !== 'play') return;
    const s = this.shipAt(x, y, this.own());
    if (!s) return;
    const all = { x0: 0, y0: 0, x1: window.innerWidth, y1: window.innerHeight };
    this.select(inBox(this.own().filter((o) => o.cls === s.cls), all, this.vp.elements, window.innerWidth, window.innerHeight));
  }

  private boxSelect(r: Rect, add: boolean): void {
    if (this.mode !== 'play' || this.rig.cinematic) return;
    let found = inBox(this.own(), r, this.vp.elements, window.innerWidth, window.innerHeight);
    // A box around a fleet means the warships, not the harvesters and the Mothership behind them.
    const army = found.filter(isWarship);
    if (army.length > 0) found = army;
    this.select(found, add);
  }

  private context(x: number, y: number, lift: number): void {
    if (this.mode !== 'play' || this.rig.cinematic) return;
    this.arm(null);
    if (this.selected.size === 0) return;
    const w = this.battle.world;
    const ids = [...this.selected];
    if (lift === 0) {
      const ship = this.shipAt(x, y, w.ships);
      if (ship?.team === 1) {
        this.attack(ship);
        return;
      }
      if (ship && !this.selected.has(ship.id)) {
        this.guard(ship);
        return;
      }
      if (this.chosen().some((s) => s.cls === 'collector')) {
        const rock = pick(w.asteroids.filter((a) => a.ore > 0), (a) => a.radius, x, y, this.vp.elements, window.innerWidth, window.innerHeight, this.focal());
        if (rock) {
          w.orderHarvest(ids, rock.id);
          this.mark(rock.pos, false);
          this.audio.ui('order');
          return;
        }
      }
    }
    this.moveTo(this.groundAt(x, y), lift, false);
  }

  private moveTo(p: V3 | null, lift: number, attack: boolean): void {
    if (!p || this.selected.size === 0) {
      this.audio.ui('error');
      return;
    }
    p.y = this.liftHeight(p, lift);
    this.battle.world.orderMove([...this.selected], p, this.formation, attack);
    this.mark(p, attack);
    this.audio.ui(attack ? 'attack' : 'order');
  }

  private attack(foe: Ship): void {
    this.battle.world.orderAttack([...this.selected], foe.id);
    this.mark(foe.pos, true);
    this.audio.ui('attack');
  }

  private guard(ward: Ship): void {
    this.battle.world.orderGuard([...this.selected], ward.id);
    this.mark(ward.pos, false);
    this.audio.ui('order');
  }

  /** A refused jump stays armed, so that the next click can correct it. */
  private jump(kind: 'jump' | 'route', p: V3 | null): void {
    const w = this.battle.world;
    const refused = !p ? 'No jump point there' : kind === 'jump' ? w.orderJump([...this.selected], p, this.formation) : w.routeQueue(0, p);
    if (refused) {
      this.hud.alert(refused);
      this.audio.ui('error');
      return;
    }
    this.mark(p!, false);
    this.audio.ui('order');
    this.arm(null);
    this.hudAt = 0;
  }

  private liftHeight(at: V3, px: number): number {
    const d = this.scene.camera.position.distanceTo(this.ray.set(at.x, at.y, at.z));
    return Math.max(-900, Math.min(900, (px * d) / this.focal()));
  }

  private lifting(x: number, y: number, lift: number | null): void {
    if (lift === null || this.mode !== 'play' || this.selected.size === 0) {
      this.lift = null;
      return;
    }
    const at = this.groundAt(x, y);
    this.lift = at && { at, y: this.liftHeight(at, lift) };
  }

  private mark(p: V3, attack: boolean): void {
    this.markers.push({ pos: { ...p }, age: 0, attack });
  }

  private arm(a: Armed): void {
    this.armed = a;
    $('view').classList.toggle('armed', a !== null);
    for (const b of document.querySelectorAll<HTMLElement>('[data-order]')) b.setAttribute('aria-pressed', String(a !== null && b.dataset.order === a));
    $('b-route').setAttribute('aria-pressed', String(a === 'route'));
  }

  private group(n: number, assign: boolean): void {
    if (this.mode !== 'play') return;
    if (assign) {
      if (this.selected.size === 0) return;
      this.groups.set(n, [...this.selected]);
      this.hud.alert(`Group ${n} set`);
      this.audio.ui('queue');
      return;
    }
    const ships = (this.groups.get(n) ?? []).map((id) => this.battle.world.byId.get(id)).filter((s) => s !== undefined);
    if (ships.length === 0) return;
    this.select(ships);
    if (this.lastGroup.n === n && this.time - this.lastGroup.t < 0.4) this.rig.focus([...this.selected], this.battle.world);
    this.lastGroup = { n, t: this.time };
  }

  private build(cls: ShipClass): void {
    const refused = this.battle.world.enqueue(0, cls);
    if (refused) this.hud.alert(refused);
    this.audio.ui(refused ? 'error' : 'queue');
    this.hudAt = 0;
  }

  /** A new formation re-forms ships that are already on the move. */
  private setFormation(f: Formation): void {
    this.formation = f;
    this.audio.ui('order');
    this.hudAt = 0;
    const ships = this.chosen();
    if (ships.length < 2) return;
    const dest = v3();
    const moving = ships.filter((s) => s.order.type === 'move' || s.order.type === 'attackMove');
    for (const s of ships) {
      const at = s.order.type === 'move' || s.order.type === 'attackMove' ? s.order.point : s.pos;
      dest.x += at.x / ships.length;
      dest.y += at.y / ships.length;
      dest.z += at.z / ships.length;
    }
    // Ships in a fight keep fighting; the formation applies to their next move.
    if (ships.some((s) => s.order.type === 'attack' || s.target)) return;
    this.battle.world.orderMove(ships.map((s) => s.id), dest, f, moving.some((s) => s.order.type === 'attackMove'));
    this.mark(dest, false);
  }

  private setStance(s: Stance): void {
    this.battle.world.setStance([...this.selected], s);
    this.audio.ui('order');
    this.hudAt = 0;
  }

  private key(k: KeyAction): void {
    const help = $<HTMLDialogElement>('help');
    if (this.mode === 'menu' || $<HTMLDialogElement>('result').open) return;
    if (help.open) {
      if (k === 'help' || k === 'escape') help.close();
      return;
    }
    switch (k) {
      case 'pause':
        this.setPaused(!this.paused);
        this.hudAt = 0;
        this.audio.ui('pause');
        return;
      case 'sensor':
        this.rig.toggleSensor();
        this.setSensorUi();
        this.audio.ui('sensor');
        return;
      case 'cinema':
        this.setCinema(!this.rig.cinematic);
        return;
      case 'mute':
        this.audio.setMuted(!this.audio.muted);
        this.showMute();
        return;
      case 'help':
        help.showModal();
        return;
      case 'focus':
        if (this.rig.cinematic) this.setCinema(false);
        this.rig.focus([...this.selected], this.battle.world);
        this.setSensorUi();
        return;
      case 'escape':
        if (this.armed) this.arm(null);
        else this.select([]);
        return;
    }
    if (this.mode !== 'play') return;
    switch (k) {
      case 'army':
        this.select(this.own().filter(isWarship));
        return;
      case 'formation':
        this.setFormation(FORMATIONS[(FORMATIONS.indexOf(this.formation) + 1) % FORMATIONS.length]);
        return;
      case 'jump': {
        const drive = this.chosen().some((s) => s.spec.jump);
        if (drive) this.arm('jump');
        else if (this.battle.world.teams[0].queue.some((q) => SPECS[q.cls].jump)) this.arm('route');
        else {
          this.hud.alert('Select or queue a capital ship to jump');
          this.audio.ui('error');
        }
        return;
      }
    }
    if (this.selected.size === 0) return;
    switch (k) {
      case 'attackMove':
      case 'guard':
        this.arm(k);
        break;
      case 'stop':
        this.battle.world.orderStop([...this.selected]);
        this.audio.ui('order');
        break;
      case 'stance': {
        const now = this.chosen()[0]?.stance ?? 'aggressive';
        this.setStance(STANCES[(STANCES.indexOf(now) + 1) % STANCES.length]);
        break;
      }
    }
  }

  /** The sensor view and the cinematic camera exclude each other. */
  private setSensorUi(): void {
    document.body.classList.toggle('cinema', this.rig.cinematic);
    $('b-sensor').setAttribute('aria-pressed', String(this.rig.sensor));
    $('b-cine').setAttribute('aria-pressed', String(this.rig.cinematic));
  }

  showMute(): void {
    $('b-mute').setAttribute('aria-pressed', String(!this.audio.muted));
  }

  snapshot(): Snapshot {
    const w = this.battle.world;
    return {
      mode: this.mode, time: w.time, paused: this.paused, sensor: this.rig.sensorBlend, cinematic: this.rig.cinematic,
      credits: w.teams[0].credits, queue: w.teams[0].queue.length, selected: [...this.selected], winner: w.winner, fps: this.fps,
      pixelRatio: this.scene.pixelRatio, projectiles: w.projectiles.length, wave: this.battle.wave,
      jumps: w.jumps.map((j) => ({ ship: j.ship, team: j.team, phase: j.phase, to: { ...j.to.at } })),
      ships: w.ships.map((s) => {
        const p = project(this.vp.elements, s.pos, window.innerWidth, window.innerHeight);
        return {
          id: s.id, cls: s.cls, team: s.team, hull: s.hull, shield: s.shield, order: s.order.type, pos: { ...s.pos }, ...p,
          phased: s.phased, jumpReady: s.spec.jump === true && !s.jump && w.time >= s.jumpAt, carrier: s.carrier,
        };
      }),
    };
  }
}

const EMPTY_OVERLAY = { selected: new Set<number>(), hover: 0, box: null, sensor: 0, targets: new Set<number>(), time: 0, show: false, hint: null };
const isWarship = (s: Ship): boolean => isStrike(s.cls) || (s.spec.weapons.length > 0 && s.cls !== 'mothership');
const newSeed = (): number => Math.floor(Math.random() * 2 ** 31);
