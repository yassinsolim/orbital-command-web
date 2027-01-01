import { type Rect } from './projection';

/** `jump` sends the selection through hyperspace; `route` does so with the capital ships in the build queue. */
export type Armed = 'attackMove' | 'guard' | 'jump' | 'route' | null;

export interface InputHandlers {
  click(x: number, y: number, add: boolean): void;
  doubleClick(x: number, y: number): void;
  box(r: Rect, add: boolean): void;
  context(x: number, y: number, lift: number): void;
  /** A Shift + right-drag in progress: pixels of lift, or null when it ends. */
  lifting(x: number, y: number, lift: number | null): void;
  orbit(dx: number, dy: number): void;
  zoom(steps: number): void;
  key(action: KeyAction): void;
  group(n: number, assign: boolean): void;
}

export type KeyAction =
  | 'attackMove' | 'stop' | 'guard' | 'jump' | 'focus' | 'sensor' | 'pause' | 'cinema' | 'mute' | 'help' | 'escape' | 'formation' | 'stance' | 'army';

const KEYS: Record<string, KeyAction> = {
  KeyG: 'guard', KeyH: 'jump', KeyF: 'focus', Tab: 'sensor', Space: 'pause', KeyC: 'cinema', KeyM: 'mute', F1: 'help', Slash: 'help', Escape: 'escape',
  KeyZ: 'formation', KeyX: 'stance', KeyQ: 'army',
};
/** Keys that pan while held and give an order when released without having panned. */
const TAPS: Record<string, KeyAction> = { KeyA: 'attackMove', KeyS: 'stop' };
/** A hold lasts longer than this and spans this many frames: on slow frames the release of a tap arrives late. */
const TAP_MS = 190;
const TAP_FRAMES = 4;
const DRAG_PX = 5;
const EDGE_PX = 6;

/** Turns mouse and keyboard events into game actions. Knows nothing about the battle. */
export class Input {
  private readonly held = new Map<string, { since: number; frames: number; panned: boolean }>();
  private left: { x: number; y: number; add: boolean } | null = null;
  private right: { x: number; y: number; moved: boolean; lift: boolean } | null = null;
  private lastClick = { t: -999, x: 0, y: 0 };
  private overView = false;
  mouse = { x: -1, y: -1 };
  /** The drag box while it is being drawn. */
  dragBox: Rect | null = null;
  enabled = false;

  constructor(private readonly view: HTMLElement, private readonly on: InputHandlers) {
    view.addEventListener('contextmenu', (e) => e.preventDefault());
    view.addEventListener('pointerdown', (e) => this.down(e));
    window.addEventListener('pointermove', (e) => this.move(e));
    window.addEventListener('pointerup', (e) => this.up(e));
    window.addEventListener('pointercancel', () => this.reset());
    document.addEventListener('pointerleave', () => {
      this.overView = false;
    });
    view.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (this.enabled) this.on.zoom(Math.max(-3, Math.min(3, e.deltaY / 100)));
    }, { passive: false });
    window.addEventListener('keydown', (e) => this.keyDown(e));
    window.addEventListener('keyup', (e) => this.keyUp(e));
    window.addEventListener('blur', () => this.reset());
  }

  reset(): void {
    this.held.clear();
    this.left = this.right = this.dragBox = null;
  }

  /** Pan direction from held keys and the screen edge, each -1..1. */
  pan(now: number): { x: number; y: number } {
    if (!this.enabled) return { x: 0, y: 0 };
    for (const [code, h] of this.held) {
      h.frames++;
      if (!(code in TAPS) || (h.frames >= TAP_FRAMES && now - h.since > TAP_MS)) h.panned = true;
    }
    const on = (...codes: string[]): number => (codes.some((c) => this.held.get(c)?.panned) ? 1 : 0);
    let x = on('KeyD', 'ArrowRight') - on('KeyA', 'ArrowLeft');
    let y = on('KeyW', 'ArrowUp') - on('KeyS', 'ArrowDown');
    if (this.overView && !this.left && !this.right) {
      const { x: mx, y: my } = this.mouse;
      if (mx < EDGE_PX) x = -1;
      else if (mx >= window.innerWidth - EDGE_PX) x = 1;
      if (my < EDGE_PX) y = 1;
      else if (my >= window.innerHeight - EDGE_PX) y = -1;
    }
    return { x, y };
  }

  private down(e: PointerEvent): void {
    if (!this.enabled) return;
    (document.activeElement as HTMLElement | null)?.blur();
    this.view.setPointerCapture(e.pointerId);
    if (e.button === 0) this.left = { x: e.clientX, y: e.clientY, add: e.shiftKey };
    else if (e.button === 2) this.right = { x: e.clientX, y: e.clientY, moved: false, lift: e.shiftKey };
  }

  private move(e: PointerEvent): void {
    this.mouse = { x: e.clientX, y: e.clientY };
    this.overView = e.target === this.view;
    if (this.left && Math.hypot(e.clientX - this.left.x, e.clientY - this.left.y) > DRAG_PX) {
      this.dragBox = { x0: this.left.x, y0: this.left.y, x1: e.clientX, y1: e.clientY };
    } else if (this.dragBox && this.left) this.dragBox = { ...this.dragBox, x1: e.clientX, y1: e.clientY };
    const r = this.right;
    if (!r) return;
    if (Math.hypot(e.clientX - r.x, e.clientY - r.y) > DRAG_PX) r.moved = true;
    if (!r.moved) return;
    if (r.lift) this.on.lifting(r.x, r.y, r.y - e.clientY);
    else this.on.orbit(e.movementX, e.movementY);
  }

  private up(e: PointerEvent): void {
    if (e.button === 0 && this.left) {
      const { add } = this.left;
      const box = this.dragBox;
      this.left = this.dragBox = null;
      if (box) {
        this.on.box(box, add);
        return;
      }
      const double = e.timeStamp - this.lastClick.t < 320 && Math.hypot(e.clientX - this.lastClick.x, e.clientY - this.lastClick.y) < 8;
      this.lastClick = { t: e.timeStamp, x: e.clientX, y: e.clientY };
      if (double) this.on.doubleClick(e.clientX, e.clientY);
      else this.on.click(e.clientX, e.clientY, add);
    } else if (e.button === 2 && this.right) {
      const r = this.right;
      this.right = null;
      if (r.lift) {
        this.on.lifting(r.x, r.y, null);
        this.on.context(r.x, r.y, r.moved ? r.y - e.clientY : 0);
      } else if (!r.moved) this.on.context(e.clientX, e.clientY, 0);
    }
  }

  private keyDown(e: KeyboardEvent): void {
    if (!this.enabled || e.altKey || e.metaKey) return;
    const digit = /^Digit([1-4])$/.exec(e.code);
    if (digit) {
      e.preventDefault();
      if (!e.repeat) this.on.group(Number(digit[1]), e.ctrlKey || e.shiftKey);
      return;
    }
    if (e.ctrlKey) return;
    if (e.code === 'Tab' || e.code === 'Space' || e.code === 'F1' || e.code.startsWith('Arrow')) e.preventDefault();
    if (e.repeat) return;
    this.held.set(e.code, { since: e.timeStamp, frames: 0, panned: false });
    const action = KEYS[e.code];
    if (action) this.on.key(action);
  }

  private keyUp(e: KeyboardEvent): void {
    const h = this.held.get(e.code);
    this.held.delete(e.code);
    const tap = TAPS[e.code];
    if (this.enabled && tap && h && !h.panned) this.on.key(tap);
  }
}
