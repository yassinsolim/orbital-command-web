import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { Rng } from '../sim/rng';
import { type Mount, type ShipClass } from './specs';

/** Engine nozzles: position in ship space plus glow size. Glows are drawn as additive sprites. */
export const ENGINES: Record<ShipClass, readonly (readonly [number, number, number, number])[]> = {
  mothership: [[0, 6, -154, 40], [30, 8, -146, 27], [-30, 8, -146, 27], [17, -18, -146, 22], [-17, -18, -146, 22]],
  titan: [[32, 2, -118, 27], [-32, 2, -118, 27], [44, -4, -112, 15], [-44, -4, -112, 15], [0, 0, -84, 17]],
  dreadnought: [[0, 2, -87, 21], [13, -2, -84, 15], [-13, -2, -84, 15]],
  destroyer: [[7.5, 0, -45, 11], [-7.5, 0, -45, 11]],
  flak: [[0, 0, -33, 10], [6, 0, -31, 7], [-6, 0, -31, 7]],
  interceptor: [[1.3, 0, -6.6, 2.8], [-1.3, 0, -6.6, 2.8]],
  bomber: [[3, 0.4, -8.6, 3.6], [-3, 0.4, -8.6, 3.6]],
  collector: [[3.6, 1, -14.5, 4.2], [-3.6, 1, -14.5, 4.2]],
};

interface Paint {
  color: number;
  /** Emission in the team colour. */
  team?: number;
  /** Emission in warm white. */
  warm?: number;
  /** How much the surface is painted in the team colour. */
  tint?: number;
}

const HULL: Paint = { color: 0x8d97a6 };
const DARK: Paint = { color: 0x39414d };
const PLATE: Paint = { color: 0xb9c0c9 };
const STRIPE: Paint = { color: 0xa9b4c2, tint: 0.85 };
const GOLD: Paint = { color: 0xc98a2b };
const TEAM_LIGHT: Paint = { color: 0x101010, team: 3.2 };
const WARM_LIGHT: Paint = { color: 0x101010, warm: 2.6 };

/** Collects simple solids into one vertex-painted mesh, so that each ship class is a single instanced draw call. */
class HullBuilder {
  private readonly parts: THREE.BufferGeometry[] = [];

  add(geometry: THREE.BufferGeometry, paint: Paint, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0): this {
    const g = geometry.index ? geometry.toNonIndexed() : geometry;
    g.deleteAttribute('uv');
    g.computeVertexNormals();
    g.applyMatrix4(new THREE.Matrix4().compose(
      new THREE.Vector3(x, y, z), new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz)), new THREE.Vector3(1, 1, 1),
    ));
    const n = g.getAttribute('position').count;
    const c = new THREE.Color(paint.color);
    const color = new Float32Array(n * 3);
    const glow = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      c.toArray(color, i * 3);
      glow[i * 3] = paint.team ?? 0;
      glow[i * 3 + 1] = paint.warm ?? 0;
      glow[i * 3 + 2] = paint.tint ?? 0;
    }
    g.setAttribute('color', new THREE.BufferAttribute(color, 3));
    g.setAttribute('glow', new THREE.BufferAttribute(glow, 3));
    this.parts.push(g);
    return this;
  }

  /** The same part on both sides of the keel. */
  pair(make: () => THREE.BufferGeometry, paint: Paint, x: number, y: number, z: number, rx = 0, ry = 0, rz = 0): this {
    return this.add(make(), paint, x, y, z, rx, ry, rz).add(make(), paint, -x, y, z, rx, -ry, -rz);
  }

  /** Small surface machinery on the top and bottom of a slab; this is what sells the scale of a capital ship. */
  greeble(rng: Rng, count: number, w: number, top: number, bottom: number, z0: number, z1: number, size: number): this {
    for (let i = 0; i < count; i++) {
      const sx = size * rng.range(0.5, 2);
      const sy = size * rng.range(0.3, 1.3);
      const sz = size * rng.range(0.6, 3.4);
      const up = rng.next() < 0.7;
      const x = rng.spread(w / 2);
      this.add(slab(sx, sy, sz, 0.85, 0.85), rng.next() < 0.3 ? DARK : rng.next() < 0.5 ? HULL : PLATE, x, up ? top + sy * 0.3 : bottom - sy * 0.3, rng.range(z0, z1));
    }
    return this;
  }

  turret(m: Mount, size: number): this {
    this.add(new THREE.CylinderGeometry(size, size * 1.25, size * 0.9, 8), DARK, m[0], m[1], m[2]);
    this.add(slab(size * 1.5, size * 0.8, size * 1.7, 0.7, 0.8), PLATE, m[0], m[1] + size * 0.7, m[2]);
    for (const s of [-0.35, 0.35]) {
      this.add(new THREE.CylinderGeometry(size * 0.13, size * 0.16, size * 2.6, 5), DARK, m[0] + s * size, m[1] + size * 0.75, m[2] + size * 1.7, Math.PI / 2);
    }
    return this;
  }

  nozzles(cls: ShipClass): this {
    for (const [x, y, z, s] of ENGINES[cls]) {
      const r = s * 0.34;
      this.add(new THREE.CylinderGeometry(r * 0.85, r * 1.15, r * 1.9, 14, 1, true), DARK, x, y, z + r * 0.7, Math.PI / 2);
      this.add(new THREE.CylinderGeometry(r * 0.8, r * 0.8, 0.4, 14), TEAM_LIGHT, x, y, z + r * 0.9, Math.PI / 2);
    }
    return this;
  }

  build(): THREE.BufferGeometry {
    const g = mergeGeometries(this.parts);
    if (!g) throw new Error('Hull parts have different attributes');
    g.computeBoundingSphere();
    return g;
  }
}

/** A box whose nose (+z) is scaled by `nose` and whose top is scaled by `crown`. */
function slab(w: number, h: number, l: number, nose = 1, crown = 1, noseH = nose): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(w, h, l);
  const p = g.getAttribute('position');
  for (let i = 0; i < p.count; i++) {
    const front = p.getZ(i) > 0;
    const top = p.getY(i) > 0;
    p.setX(i, p.getX(i) * (front ? nose : 1) * (top ? crown : 1));
    if (front) p.setY(i, p.getY(i) * noseH);
  }
  return g;
}

const tube = (r: number, l: number, n = 10, r2 = r) => (): THREE.BufferGeometry => new THREE.CylinderGeometry(r2, r, l, n);

function mothership(): THREE.BufferGeometry {
  const b = new HullBuilder();
  const rng = new Rng(71);
  b.add(slab(62, 34, 200, 0.9, 0.78), HULL, 0, 4, -48);
  b.add(slab(44, 16, 170, 0.7, 0.7), PLATE, 0, 26, -52);
  b.add(slab(52, 14, 150, 0.8, 1.2), DARK, 0, -18, -50);
  // Twin prows with the hangar between them.
  b.pair(() => slab(25, 30, 158, 0.34, 0.8, 0.45), HULL, 38, 0, 76);
  b.pair(() => slab(12, 9, 128, 0.4, 0.7), STRIPE, 40, 17, 62);
  b.pair(() => slab(2, 3.2, 118, 1, 1), TEAM_LIGHT, 24.6, -2, 62);
  b.pair(() => slab(1.6, 1.6, 104, 1, 1), WARM_LIGHT, 25, 8, 56);
  b.add(slab(50, 24, 3, 1, 1), TEAM_LIGHT, 0, 0, 51);
  for (let i = 0; i < 6; i++) b.add(slab(50, 2.4, 2.6), DARK, 0, -13, 58 + i * 14);
  for (let i = 0; i < 5; i++) b.add(slab(22 - i * 2, 0.8, 2.2), WARM_LIGHT, 0, -11.4, 60 + i * 14);
  for (let i = 0; i < 3; i++) b.add(slab(50, 2, 4), HULL, 0, 15, 62 + i * 24);
  // Drive ring and its struts.
  b.add(new THREE.TorusGeometry(76, 5.5, 8, 56), HULL, 0, 4, -62);
  b.add(new THREE.TorusGeometry(76, 1.5, 6, 56), TEAM_LIGHT, 0, 4, -56);
  b.add(new THREE.TorusGeometry(70, 2.6, 6, 56), DARK, 0, 4, -66);
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2 + Math.PI / 6;
    b.add(slab(5, 50, 13, 0.6), PLATE, Math.cos(a) * 52, 4 + Math.sin(a) * 52, -62, 0, 0, a - Math.PI / 2);
    b.add(slab(13, 9, 24, 0.6, 0.7), STRIPE, Math.cos(a) * 80, 4 + Math.sin(a) * 80, -62, 0, 0, a - Math.PI / 2);
  }
  // Command tower.
  b.add(slab(22, 26, 40, 0.6, 0.6), HULL, 0, 44, -78);
  b.add(slab(30, 7, 22, 0.7, 0.8), PLATE, 0, 60, -74);
  b.add(slab(26, 1.8, 1.4), WARM_LIGHT, 0, 60, -62.6);
  b.add(tube(0.6, 34, 5)(), DARK, 6, 78, -82);
  b.add(tube(0.5, 24, 5)(), DARK, -5, 74, -80);
  b.add(slab(66, 40, 34, 1, 0.9), DARK, 0, 2, -138);
  b.greeble(rng, 110, 46, 21, -25, -140, 20, 3.4);
  for (const side of [-1, 1]) b.greeble(rng, 24, 1, 15, -15, 20, 110, 2.6).add(slab(3, 12, 100, 0.8), DARK, side * 32.5, 2, -50);
  for (const m of [[46, 16, 60], [-46, 16, 60], [50, 14, -40], [-50, 14, -40]] as Mount[]) {
    b.add(slab(24, 6, 20, 0.8), DARK, m[0] * 0.9, m[1] - 6, m[2]);
    b.turret(m, 5);
  }
  b.turret([30, 30, 20], 3.4).turret([-30, 30, 20], 3.4);
  return b.nozzles('mothership').build();
}

function dreadnought(): THREE.BufferGeometry {
  const b = new HullBuilder();
  const rng = new Rng(13);
  b.add(slab(30, 19, 104, 0.72, 0.72), HULL, 0, 0, -30);
  b.add(slab(20, 9, 84, 0.6, 0.7), PLATE, 0, 12, -36);
  // The spine: two rails around the ion bore.
  b.pair(() => slab(7, 12, 92, 0.5, 0.8), HULL, 7.5, 0, 42);
  b.pair(() => slab(3, 3.5, 74, 0.5), STRIPE, 9, 6.6, 36);
  b.add(tube(2.1, 88, 10)(), TEAM_LIGHT, 0, 0, 40, Math.PI / 2);
  for (let i = 0; i < 6; i++) b.add(new THREE.TorusGeometry(5.6 - i * 0.35, 0.9, 6, 14), DARK, 0, 0, 24 + i * 11);
  b.add(new THREE.TorusGeometry(4.2, 1.1, 6, 16), PLATE, 0, 0, 86);
  // Broadside sponsons.
  b.pair(() => slab(13, 9, 92, 0.45, 0.85), DARK, 19, 1, -10);
  b.pair(() => slab(7, 2.2, 70, 0.5), STRIPE, 21, 6, -14);
  b.pair(() => slab(1, 1.4, 66), WARM_LIGHT, 25.7, 1, -20);
  b.pair(() => slab(3, 26, 34, 0.5, 0.5), HULL, 15, -10, -56, 0, 0, 0.55);
  b.add(slab(12, 14, 22, 0.55, 0.65), HULL, 0, 22, -52);
  b.add(slab(15, 3.4, 11, 0.7), PLATE, 0, 29, -50);
  b.add(slab(11, 0.9, 0.8), WARM_LIGHT, 0, 29, -44.4);
  b.add(tube(0.35, 17, 5)(), DARK, 3, 37, -54);
  b.add(slab(36, 22, 18, 1, 0.9), DARK, 0, 0, -76);
  b.greeble(rng, 64, 22, 10, -10, -72, 14, 1.8);
  for (const m of [[19, 9, 30], [-19, 9, 30], [21, 9, -8], [-21, 9, -8], [20, 9, -42], [-20, 9, -42]] as Mount[]) b.turret(m, 2.9);
  return b.nozzles('dreadnought').build();
}

function destroyer(): THREE.BufferGeometry {
  const b = new HullBuilder();
  const rng = new Rng(29);
  b.add(slab(15, 11, 82, 0.3, 0.72, 0.5), HULL, 0, 0, 0);
  b.add(slab(8, 4, 50, 0.4, 0.7), STRIPE, 0, 6.6, -2);
  // Launch cells with lit mouths, canted outward.
  for (const z of [-10, 8]) {
    b.pair(() => slab(8, 8, 15, 0.95, 0.95), DARK, 11, 5, z, -0.25, 0, -0.22);
    b.pair(() => slab(6, 6, 0.5), WARM_LIGHT, 11, 7.2, z + 7.4, -0.25, 0, -0.22);
  }
  b.pair(() => slab(16, 1.8, 22, 0.35), PLATE, 15, -2, -24, 0, 0, -0.18);
  b.pair(() => slab(1, 1.6, 20, 0.6), TEAM_LIGHT, 23, -3.4, -25);
  b.add(slab(7, 6, 12, 0.6, 0.7), HULL, 0, 10, -24);
  b.add(slab(6, 0.8, 0.5), WARM_LIGHT, 0, 11, -17.8);
  b.add(slab(21, 10, 13, 1, 0.9), DARK, 0, 0, -36);
  b.greeble(rng, 30, 10, 5.4, -5.4, -32, 18, 1.1);
  return b.nozzles('destroyer').build();
}

function flakFrigate(): THREE.BufferGeometry {
  const b = new HullBuilder();
  const rng = new Rng(37);
  b.add(new THREE.CylinderGeometry(6.5, 9, 46, 6), HULL, 0, 0, 0, Math.PI / 2);
  b.add(new THREE.CylinderGeometry(3, 6.5, 12, 6), PLATE, 0, 0, 28.5, Math.PI / 2);
  b.add(new THREE.TorusGeometry(10.5, 1.3, 6, 6), STRIPE, 0, 0, 4);
  b.add(new THREE.TorusGeometry(10.5, 1.3, 6, 6), STRIPE, 0, 0, -14);
  b.pair(() => slab(1, 1, 30), TEAM_LIGHT, 8.2, 0, -4);
  for (const m of [[7, 8, 14], [-7, 8, 14], [7, 8, -10], [-7, 8, -10]] as Mount[]) {
    b.add(new THREE.SphereGeometry(3, 10, 6), DARK, m[0], m[1] - 1.4, m[2]).turret(m, 1.9);
  }
  // Fire-control dish.
  b.add(new THREE.SphereGeometry(5, 14, 6, 0, Math.PI * 2, 0, 1), PLATE, 0, 15, -3, -2.3);
  b.add(tube(0.5, 8, 5)(), DARK, 0, 10, -2);
  b.add(slab(19, 11, 11, 1, 0.8), DARK, 0, 0, -25);
  b.greeble(rng, 18, 7, 7, -7, -18, 20, 0.9);
  return b.nozzles('flak').build();
}

function interceptor(): THREE.BufferGeometry {
  const b = new HullBuilder();
  b.add(slab(2.6, 1.7, 13, 0.15, 0.6, 0.3), HULL, 0, 0, 0.5);
  b.add(slab(1.2, 0.8, 3.4, 0.4, 0.5), { color: 0x0b1420, team: 0.5 }, 0, 1, 1.4);
  // Forward-swept wings.
  b.pair(() => slab(6.4, 0.35, 3, 0.7), STRIPE, 3.6, 0, -2.2, 0, -0.5, -0.12);
  b.pair(() => slab(0.5, 0.5, 5.4, 0.3), DARK, 6.3, -0.4, 0.6);
  b.pair(() => slab(0.3, 2, 2.4, 0.4, 1), PLATE, 1.6, 1, -4.8, 0, 0, -0.5);
  return b.nozzles('interceptor').build();
}

function bomber(): THREE.BufferGeometry {
  const b = new HullBuilder();
  b.add(slab(7, 2.8, 13, 0.45, 0.65), HULL, 0, 0, 0);
  b.add(slab(2, 1.1, 4, 0.5, 0.5), { color: 0x0b1420, team: 0.5 }, 0, 1.7, 2.6);
  b.pair(() => slab(8, 0.7, 7, 0.4), STRIPE, 6.5, -0.2, -2.4, 0, 0.2, 0.1);
  b.pair(tube(1.25, 7, 8, 0.9), DARK, 4, -2, 1.4, Math.PI / 2);
  b.pair(() => new THREE.SphereGeometry(0.95, 8, 6), { color: 0x101010, team: 2.4 }, 4, -2, 5);
  b.add(slab(8.4, 2.6, 3), DARK, 0, 0.2, -6.4);
  return b.nozzles('bomber').build();
}

function collector(): THREE.BufferGeometry {
  const b = new HullBuilder();
  b.add(slab(11, 8, 18, 0.85, 0.75), HULL, 0, 0, -3);
  b.add(slab(7, 3, 6, 0.7, 0.7), PLATE, 0, 5, 1);
  b.add(slab(5, 0.9, 0.4), WARM_LIGHT, 0, 5.2, 4.1);
  b.pair(tube(3.3, 14, 10), GOLD, 7.6, -0.6, -3, Math.PI / 2);
  b.pair(() => new THREE.TorusGeometry(3.4, 0.5, 5, 10), DARK, 7.6, -0.6, 1);
  // Mining arms that reach around the ore.
  b.pair(() => slab(1.7, 2, 12, 0.6), DARK, 5.4, -1, 10, 0, 0.25);
  b.pair(() => slab(1, 1.2, 6, 0.4), STRIPE, 5.6, -1, 17, 0, -0.5);
  b.add(new THREE.SphereGeometry(1.8, 10, 8), { color: 0x201000, warm: 3 }, 0, -1, 7);
  b.add(slab(12, 7, 4), DARK, 0, 0, -12);
  return b.nozzles('collector').build();
}

/** Two hulls joined by a flight deck, with an aura ring over the deck and a lance sponson on each flank. */
function titan(): THREE.BufferGeometry {
  const b = new HullBuilder();
  const rng = new Rng(97);
  b.pair(() => slab(32, 25, 214, 0.5, 0.76, 0.6), HULL, 32, 0, 8);
  b.pair(() => slab(21, 9, 164, 0.5, 0.7), PLATE, 32, 15, -12);
  b.pair(() => slab(23, 9, 176, 0.6, 1.1), DARK, 32, -15, -8);
  b.pair(() => slab(9, 3, 118, 0.5, 0.7), STRIPE, 32, 20.5, -6);
  b.pair(() => slab(1.4, 1.8, 150), WARM_LIGHT, 47.2, 1, -18);
  b.pair(() => slab(1.2, 2.6, 128), TEAM_LIGHT, 16.6, -3, -2);
  // The flight deck between the hulls.
  b.add(slab(36, 5, 156), DARK, 0, -5, -14);
  for (const z of [-78, -30, 22]) b.add(slab(40, 15, 15, 0.9, 0.8), HULL, 0, 3, z);
  for (let i = 0; i < 9; i++) b.pair(() => slab(1.2, 0.7, 5), WARM_LIGHT, 9, -2.2, -66 + i * 14);
  b.add(slab(24, 0.8, 2), TEAM_LIGHT, 0, -2.2, 62);
  // Aura emitter.
  b.add(new THREE.TorusGeometry(19, 2.6, 8, 32), PLATE, 0, 21, -4, Math.PI / 2);
  b.add(new THREE.TorusGeometry(19, 1.1, 6, 32), TEAM_LIGHT, 0, 24, -4, Math.PI / 2);
  b.add(new THREE.SphereGeometry(6, 14, 10), TEAM_LIGHT, 0, 21, -4);
  for (let i = 0; i < 4; i++) {
    const a = (i + 0.5) * (Math.PI / 2);
    b.add(slab(2.2, 2.2, 16), DARK, Math.sin(a) * 12, 20, -4 + Math.cos(a) * 12, 0, a);
  }
  // Command tower.
  b.add(slab(22, 24, 26, 0.6, 0.6), HULL, 0, 20, -62);
  b.add(slab(26, 4, 13, 0.7), PLATE, 0, 33, -58);
  b.add(slab(18, 1, 0.9), WARM_LIGHT, 0, 33, -51.2);
  b.add(new THREE.CylinderGeometry(0.45, 0.45, 22, 5), DARK, 5, 44, -66);
  // Broadside lances.
  for (const side of [1, -1]) {
    b.add(slab(13, 13, 104, 0.6, 0.75), DARK, side * 47, 3, 22);
    b.add(new THREE.CylinderGeometry(4.6, 4.6, 16, 14), PLATE, side * 48, 4, 30, 0, 0, Math.PI / 2);
    b.add(new THREE.TorusGeometry(4.6, 1.3, 6, 18), HULL, side * 56, 4, 30, 0, Math.PI / 2);
    b.add(new THREE.CylinderGeometry(3.2, 3.2, 1, 14), TEAM_LIGHT, side * 56, 4, 30, 0, 0, Math.PI / 2);
    for (let i = 0; i < 5; i++) b.add(slab(1, 2.4, 9), TEAM_LIGHT, side * 53.4, 4, -20 + i * 11);
    b.add(slab(34, 20, 16, 1, 0.9), DARK, side * 32, 0, -104);
    for (const z of [50, -50]) b.turret([side * 34, 16, z], 3.1);
  }
  b.greeble(rng, 90, 92, 12, -14, -96, 60, 2);
  return b.nozzles('titan').build();
}

export const buildHull: Record<ShipClass, () => THREE.BufferGeometry> = {
  mothership, titan, dreadnought, destroyer, flak: flakFrigate, interceptor, bomber, collector,
};
