import { project, type Rect, type ScreenPoint } from '../controls/projection';
import { isStrike } from '../ships/specs';
import { type Ship, type Team, type World } from '../sim/world';
import { ICONS } from './icons';

export interface OverlayState {
  selected: ReadonlySet<number>;
  hover: number;
  box: Rect | null;
  sensor: number;
  /** Enemy ships that the player has ordered an attack on. */
  targets: ReadonlySet<number>;
  time: number;
  show: boolean;
  /** Text beside the cursor while an order waits for its click. */
  hint: { x: number; y: number; text: string; bad: boolean } | null;
}

const COLORS: readonly [string, string] = ['#52ccff', '#ff6350'];

/** Crisp 2D marks on top of the 3D view: brackets, health bars, reticles, the drag box and sensor icons. */
export class Overlay {
  private readonly ctx: CanvasRenderingContext2D;
  private ratio = 1;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d')!;
    this.resize();
  }

  resize(): void {
    this.ratio = Math.min(window.devicePixelRatio, 2);
    this.canvas.width = Math.round(window.innerWidth * this.ratio);
    this.canvas.height = Math.round(window.innerHeight * this.ratio);
  }

  draw(world: World, m: ArrayLike<number>, focal: number, st: OverlayState): void {
    const c = this.ctx;
    const w = window.innerWidth;
    const h = window.innerHeight;
    c.setTransform(this.ratio, 0, 0, this.ratio, 0, 0);
    c.clearRect(0, 0, w, h);
    if (!st.show) return;
    const wings = new Map<number, { x: number; y: number; n: number; hull: number; top: number; of: number }>();
    for (const s of world.ships) {
      if (s.phased) continue;
      const sel = st.selected.has(s.id);
      const marked = st.targets.has(s.id);
      const hover = st.hover === s.id || (s.wing > 0 && world.byId.get(st.hover)?.wing === s.wing);
      if (!sel && !marked && !hover && st.sensor < 0.05) continue;
      const p = project(m, s.pos, w, h);
      if (p.depth <= 0 || p.x < -60 || p.y < -60 || p.x > w + 60 || p.y > h + 60) continue;
      const r = Math.max(isStrike(s.cls) ? 6 : 12, (Math.max(s.spec.radius, s.spec.length * 0.42) * focal) / p.depth);
      if (st.sensor > 0.05) this.icon(s, p, m, w, h, st.sensor, sel);
      if (sel) {
        if (st.sensor < 0.5 || !isStrike(s.cls)) this.brackets(p, r, '#7dffc0', isStrike(s.cls) ? 1 : 1.6);
        if (isStrike(s.cls)) {
          const g = wings.get(s.wing) ?? { x: 0, y: 0, n: 0, hull: 0, top: 1e9, of: s.spec.wing };
          g.x += p.x;
          g.y += p.y;
          g.n++;
          g.hull += s.hull / s.spec.hull;
          g.top = Math.min(g.top, p.y - r);
          wings.set(s.wing, g);
        } else this.bars(p.x, p.y - r - 9, Math.max(26, Math.min(130, r * 1.5)), s);
      } else if (hover) {
        this.brackets(p, r, COLORS[s.team], 1);
        if (!isStrike(s.cls)) this.bars(p.x, p.y - r - 9, Math.max(26, Math.min(130, r * 1.5)), s);
      }
      if (marked) this.reticle(p, r, st.time);
    }
    for (const g of wings.values()) {
      this.bar(g.x / g.n, g.top - 8, 34, g.hull / g.of, hullColor(g.hull / g.of), 3);
    }
    if (st.box) {
      const { x0, y0, x1, y1 } = st.box;
      c.fillStyle = 'rgb(70 198 255 / 10%)';
      c.strokeStyle = '#7fd9ff';
      c.lineWidth = 1;
      c.fillRect(x0, y0, x1 - x0, y1 - y0);
      c.strokeRect(x0 + 0.5, y0 + 0.5, x1 - x0, y1 - y0);
    }
    const o = st.hover ? world.byId.get(st.hover) : undefined;
    if (o) this.label(o, project(m, o.pos, w, h), focal);
    if (st.hint) {
      c.font = '600 14px Bahnschrift, "Roboto Condensed", sans-serif';
      c.textAlign = 'left';
      c.fillStyle = st.hint.bad ? '#ff8a72' : '#7df3ff';
      c.shadowColor = '#000';
      c.shadowBlur = 5;
      c.fillText(st.hint.text, st.hint.x + 18, st.hint.y - 10);
      c.shadowBlur = 0;
    }
  }

  private label(s: Ship, p: ScreenPoint, focal: number): void {
    const c = this.ctx;
    const r = Math.max(12, (Math.max(s.spec.radius, s.spec.length * 0.42) * focal) / p.depth);
    c.font = '600 13px Bahnschrift, "Roboto Condensed", sans-serif';
    c.textAlign = 'center';
    c.fillStyle = COLORS[s.team];
    c.shadowColor = '#000';
    c.shadowBlur = 4;
    c.fillText(s.spec.name, p.x, p.y + r + 18);
    c.shadowBlur = 0;
  }

  private brackets(p: ScreenPoint, r: number, color: string, width: number): void {
    const c = this.ctx;
    const k = Math.min(14, r * 0.45);
    c.strokeStyle = color;
    c.lineWidth = width;
    c.shadowColor = color;
    c.shadowBlur = width > 1 ? 7 : 0;
    c.beginPath();
    for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      const x = p.x + sx * r;
      const y = p.y + sy * r;
      c.moveTo(x - sx * k, y);
      c.lineTo(x, y);
      c.lineTo(x, y - sy * k);
    }
    c.stroke();
    c.shadowBlur = 0;
  }

  private bars(x: number, y: number, w: number, s: Ship): void {
    this.bar(x, y, w, s.hull / s.spec.hull, hullColor(s.hull / s.spec.hull), 3.5);
    if (s.spec.shield > 0) this.bar(x, y - 5, w, s.shield / s.spec.shield, '#8fdcff', 2.5);
  }

  private bar(x: number, y: number, w: number, v: number, color: string, h: number): void {
    const c = this.ctx;
    c.fillStyle = 'rgb(0 0 0 / 65%)';
    c.fillRect(x - w / 2 - 1, y - 1, w + 2, h + 2);
    c.fillStyle = color;
    c.fillRect(x - w / 2, y, w * Math.max(0, Math.min(1, v)), h);
  }

  private reticle(p: ScreenPoint, r: number, time: number): void {
    const c = this.ctx;
    const k = r * (1.25 + 0.12 * Math.sin(time * 7)) + 4;
    c.strokeStyle = `rgb(255 70 50 / ${0.65 + 0.35 * Math.sin(time * 7)})`;
    c.lineWidth = 2;
    c.beginPath();
    for (let i = 0; i < 4; i++) {
      const a = time * 0.9 + (i * Math.PI) / 2;
      c.moveTo(p.x + Math.cos(a) * k, p.y + Math.sin(a) * k);
      c.arc(p.x, p.y, k, a, a + 0.95);
      c.moveTo(p.x + Math.cos(a + 0.47) * k, p.y + Math.sin(a + 0.47) * k);
      c.lineTo(p.x + Math.cos(a + 0.47) * (k - 7), p.y + Math.sin(a + 0.47) * (k - 7));
    }
    c.stroke();
  }

  private icon(s: Ship, p: ScreenPoint, m: ArrayLike<number>, w: number, h: number, fade: number, sel: boolean): void {
    const c = this.ctx;
    const size = { mothership: 15, titan: 13, dreadnought: 10, destroyer: 8, flak: 7, collector: 5, bomber: 4, interceptor: 3.4 }[s.cls];
    const q = project(m, { x: s.pos.x + s.fwd.x * 60, y: s.pos.y + s.fwd.y * 60, z: s.pos.z + s.fwd.z * 60 }, w, h);
    const a = Math.atan2(q.y - p.y, q.x - p.x) + Math.PI / 2;
    c.save();
    c.translate(p.x, p.y);
    c.rotate(a);
    c.scale(size, size);
    c.globalAlpha = fade;
    c.beginPath();
    for (const [x, y] of ICONS[s.cls]) c.lineTo(x, y);
    c.closePath();
    c.fillStyle = sel ? '#b9ffe0' : COLORS[s.team as Team];
    c.fill();
    c.lineWidth = 1.2 / size;
    c.strokeStyle = 'rgb(0 10 16 / 80%)';
    c.stroke();
    c.restore();
  }
}

const hullColor = (v: number): string => (v > 0.6 ? '#57e08f' : v > 0.3 ? '#ffbf47' : '#ff5440');
