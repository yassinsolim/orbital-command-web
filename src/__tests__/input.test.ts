import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Input, type InputHandlers } from '../controls/input';

let now = 0;
let orders: string[] = [];
let input: Input;

beforeEach(() => {
  now = 1000;
  orders = [];
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', new EventTarget());
  input = new Input(new EventTarget() as HTMLElement, { key: (k: string) => orders.push(k) } as unknown as InputHandlers);
  input.enabled = true;
});
afterEach(() => vi.unstubAllGlobals());

const key = (type: 'keydown' | 'keyup', code: string): void => {
  const e = Object.assign(new Event(type), { code });
  Object.defineProperty(e, 'timeStamp', { value: now });
  window.dispatchEvent(e);
};
/** Runs frames and returns the horizontal pan of the last one. */
const frames = (count: number, ms: number): number => {
  let x = 0;
  for (let i = 0; i < count; i++) x = input.pan((now += ms)).x;
  return x;
};

describe('A and S: tap to order, hold to pan', () => {
  it('a quick tap gives the order and does not pan', () => {
    key('keydown', 'KeyA');
    expect(frames(6, 16)).toBe(0);
    key('keyup', 'KeyA');
    expect(orders).toEqual(['attackMove']);
  });

  it('a tap still gives the order when slow frames delay the release', () => {
    key('keydown', 'KeyA');
    expect(frames(1, 700)).toBe(0);
    key('keyup', 'KeyA');
    expect(orders).toEqual(['attackMove']);
  });

  it('holding pans and gives no order on release', () => {
    key('keydown', 'KeyA');
    expect(frames(20, 16)).toBe(-1);
    key('keyup', 'KeyA');
    expect(orders).toEqual([]);
    expect(frames(1, 16)).toBe(0);
  });
});
