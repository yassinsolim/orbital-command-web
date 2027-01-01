import { Matrix4, PerspectiveCamera } from 'three';
import { describe, expect, it } from 'vitest';
import { inBox, pick, project, rayToPlane } from '../controls/projection';
import { v3 } from '../sim/vec';

const W = 1600;
const H = 900;
/** A camera at z = 500 that looks at the origin. */
const cam = new PerspectiveCamera(50, W / H, 1, 10000);
cam.position.set(0, 0, 500);
cam.lookAt(0, 0, 0);
cam.updateMatrixWorld();
const m = new Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse).elements;
const at = (x: number, y = 0, z = 0) => ({ pos: v3(x, y, z) });
const full = { x0: 0, y0: 0, x1: W, y1: H };

describe('projection', () => {
  it('puts the look-at point in the middle and y upward', () => {
    const c = project(m, v3(), W, H);
    expect(c.x).toBeCloseTo(W / 2);
    expect(c.y).toBeCloseTo(H / 2);
    expect(c.depth).toBeCloseTo(500);
    expect(project(m, v3(50, 50, 0), W, H).y).toBeLessThan(H / 2);
  });
});

describe('drag box', () => {
  const left = at(-150);
  const mid = at(0);
  const right = at(150);

  it('takes only what is inside, whichever way it is drawn', () => {
    const all = [left, mid, right];
    expect(inBox(all, { x0: 0, y0: 0, x1: W / 2 + 20, y1: H }, m, W, H)).toEqual([left, mid]);
    expect(inBox(all, { x0: W / 2 + 20, y0: H, x1: 0, y1: 0 }, m, W, H)).toEqual([left, mid]);
  });

  it('widens with distance like a frustum', () => {
    const box = { x0: W / 2 - 100, y0: 0, x1: W / 2 + 100, y1: H };
    expect(inBox([at(90)], box, m, W, H)).toHaveLength(0);
    expect(inBox([at(90, 0, -1500)], box, m, W, H)).toHaveLength(1);
  });

  it('never takes a ship behind the camera', () => {
    expect(inBox([at(0, 0, 900)], full, m, W, H)).toHaveLength(0);
  });
});

describe('picking', () => {
  const focal = H / 2 / Math.tan((50 * Math.PI) / 360);

  it('finds the ship under the cursor and nothing in open space', () => {
    const s = at(0);
    expect(pick([s], () => 5, W / 2 + 6, H / 2, m, W, H, focal)).toBe(s);
    expect(pick([s], () => 5, W / 2 + 200, H / 2, m, W, H, focal)).toBeUndefined();
  });

  it('prefers a fighter over the large hull behind it', () => {
    const fighter = { ...at(20, 0, 60), r: 5 };
    const hull = { ...at(0, 0, -60), r: 100 };
    const p = project(m, fighter.pos, W, H);
    expect(pick([hull, fighter], (t) => t.r, p.x, p.y, m, W, H, focal)).toBe(fighter);
  });

  it('meets the tactical plane, or nothing when it looks away', () => {
    expect(rayToPlane(v3(0, 100, 0), v3(0.6, -0.8, 0), 0)).toEqual({ x: expect.closeTo(75), y: 0, z: 0 });
    expect(rayToPlane(v3(0, 100, 0), v3(0, 1, 0), 0)).toBeNull();
    expect(rayToPlane(v3(0, 100, 0), v3(1, 0, 0), 0)).toBeNull();
  });
});
