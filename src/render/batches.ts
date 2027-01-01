import * as THREE from 'three';
import { NOISE_GLSL } from './noise';

/** A growing list of instances that is rewritten every frame and drawn in one call. */
abstract class Batch {
  readonly mesh: THREE.Mesh;
  protected n = 0;
  protected readonly data: Float32Array;
  private readonly buffer: THREE.InstancedInterleavedBuffer;
  private readonly geometry: THREE.InstancedBufferGeometry;

  constructor(
    protected readonly capacity: number,
    protected readonly stride: number,
    attributes: readonly (readonly [name: string, size: number])[],
    base: THREE.BufferGeometry,
    readonly material: THREE.ShaderMaterial,
  ) {
    this.data = new Float32Array(capacity * stride);
    this.buffer = new THREE.InstancedInterleavedBuffer(this.data, stride);
    this.buffer.setUsage(THREE.DynamicDrawUsage);
    const g = new THREE.InstancedBufferGeometry();
    g.index = base.index;
    for (const name of Object.keys(base.attributes)) g.setAttribute(name, base.attributes[name]);
    let offset = 0;
    for (const [name, size] of attributes) {
      g.setAttribute(name, new THREE.InterleavedBufferAttribute(this.buffer, size, offset));
      offset += size;
    }
    g.instanceCount = 0;
    this.geometry = g;
    this.mesh = new THREE.Mesh(g, material);
    this.mesh.frustumCulled = false;
  }

  get count(): number {
    return this.n;
  }

  begin(): void {
    this.n = 0;
  }

  end(): void {
    this.geometry.instanceCount = this.n;
    this.mesh.visible = this.n > 0;
    if (this.n === 0) return;
    this.buffer.clearUpdateRanges();
    this.buffer.addUpdateRange(0, this.n * this.stride);
    this.buffer.needsUpdate = true;
  }
}

const additive = {
  transparent: true,
  depthWrite: false,
  blending: THREE.AdditiveBlending,
} as const;

export const SPRITE = { glow: 0, fire: 1, flare: 2, smoke: 3 } as const;

/** Camera-facing billboards: engine glow, flashes, fireballs, lens flares. */
export class SpriteBatch extends Batch {
  constructor(capacity: number) {
    super(capacity, 12, [['iPos', 4], ['iColor', 4], ['iMisc', 4]], new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
      ...additive,
      defines: { OCTAVES: 4 },
      vertexShader: /* glsl */ `
        attribute vec4 iPos; attribute vec4 iColor; attribute vec4 iMisc;
        varying vec2 vUv; varying vec4 vColor; varying vec4 vMisc;
        void main() {
          vUv = position.xy; vColor = iColor; vMisc = iMisc;
          vec4 mv = viewMatrix * vec4(iPos.xyz, 1.0);
          vec2 p = position.xy * iPos.w;
          if (iMisc.x == 2.0) p.x *= 4.5;
          mv.xy += p;
          // Pull toward the camera so a glow is not cut by the hull it sits on.
          mv.z += iPos.w * 0.35;
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: /* glsl */ `
        varying vec2 vUv; varying vec4 vColor; varying vec4 vMisc;
        ${NOISE_GLSL}
        void main() {
          float r = length(vUv);
          float a;
          vec3 c = vColor.rgb;
          if (vMisc.x == 2.0) {
            a = exp(-abs(vUv.y) * 22.0) * pow(max(0.0, 1.0 - abs(vUv.x)), 3.0) + exp(-dot(vUv * vec2(4.5, 1.0), vUv * vec2(4.5, 1.0)) * 9.0);
          } else if (r >= 1.0) discard;
          else if (vMisc.x == 0.0) {
            float f = 1.0 - r;
            a = f * f * 0.45 + pow(f, 7.0) * 1.9;
            c = mix(c, vec3(dot(c, vec3(0.4)) + 0.5), pow(f, 5.0) * 0.75);
          } else {
            // Boiling fire: noise eats the disc from the edge inward as it ages.
            float age = vMisc.y;
            float n = fbm(vec3(vUv * 2.1, vMisc.z + age * 1.6));
            float edge = smoothstep(1.0, 0.15, r + (0.5 - n) * 1.5 + age * 0.45);
            if (vMisc.x == 1.0) {
              float heat = clamp(edge * 1.6 - age * 1.1 + (n - 0.5), 0.0, 1.5);
              c = mix(vec3(0.5, 0.05, 0.015), mix(vec3(1.0, 0.36, 0.06), vec3(1.0, 0.86, 0.6), clamp(heat - 0.5, 0.0, 1.0)), clamp(heat * 1.4, 0.0, 1.0)) * mix(vec3(1.0), c, 0.35);
              a = edge * (1.0 - age) * (0.5 + heat * 1.7);
            } else a = edge * (1.0 - age) * 0.5;
          }
          gl_FragColor = vec4(c * vColor.a * a, 1.0);
        }`,
    }));
  }

  add(x: number, y: number, z: number, size: number, r: number, g: number, b: number, alpha: number, kind: number = SPRITE.glow, age = 0, seed = 0): void {
    if (this.n >= this.capacity) return;
    const d = this.data;
    const o = this.n++ * 12;
    d[o] = x; d[o + 1] = y; d[o + 2] = z; d[o + 3] = size;
    d[o + 4] = r; d[o + 5] = g; d[o + 6] = b; d[o + 7] = alpha;
    d[o + 8] = kind; d[o + 9] = age; d[o + 10] = seed;
  }
}

/** Glowing line segments with real width: beams, bolts, contrails, ribbons and holographic lines. */
export class StreakBatch extends Batch {
  constructor(capacity: number) {
    super(capacity, 14, [['iA', 4], ['iB', 4], ['iColor', 4], ['iMisc', 2]], new THREE.PlaneGeometry(1, 2), new THREE.ShaderMaterial({
      ...additive,
      side: THREE.DoubleSide,
      uniforms: { uTime: { value: 0 }, uPixel: { value: 0.001 } },
      vertexShader: /* glsl */ `
        attribute vec4 iA; attribute vec4 iB; attribute vec4 iColor; attribute vec2 iMisc;
        uniform float uPixel;
        varying vec2 vUv; varying vec4 vColor; varying float vFlow; varying float vLen;
        void main() {
          float t = position.x + 0.5;
          vec3 a = (viewMatrix * vec4(iA.xyz, 1.0)).xyz;
          vec3 b = (viewMatrix * vec4(iB.xyz, 1.0)).xyz;
          vec3 p = mix(a, b, t);
          vec3 side = cross(b - a, p);
          float l = length(side);
          side = l > 1e-5 ? side / l : vec3(1.0, 0.0, 0.0);
          float w = mix(iA.w, iB.w, t);
          // Never thinner than a pixel; fade instead, so that far lines do not shimmer.
          float px = max(1e-4, -p.z * uPixel * 1.3);
          float k = clamp(w / px, 0.0, 1.0);
          p += side * max(w, px) * position.y;
          vUv = vec2(t, position.y);
          vColor = vec4(iColor.rgb, mix(iColor.a, iMisc.x, t) * k);
          vFlow = iMisc.y;
          vLen = length(b - a);
          gl_Position = projectionMatrix * vec4(p, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        varying vec2 vUv; varying vec4 vColor; varying float vFlow; varying float vLen;
        void main() {
          float e = 1.0 - abs(vUv.y);
          float a = e * e * 0.6 + pow(e, 6.0) * 1.3;
          if (vFlow > 0.0) {
            float s = vUv.x * vLen * 0.055 - uTime * 26.0;
            a *= 0.82 + 0.3 * sin(s) * sin(s * 0.37 + 2.0);
          }
          gl_FragColor = vec4(vColor.rgb * vColor.a * a, 1.0);
        }`,
    }));
  }

  add(
    ax: number, ay: number, az: number, bx: number, by: number, bz: number, wa: number, wb: number,
    r: number, g: number, b: number, alphaA: number, alphaB: number, flow = 0,
  ): void {
    if (this.n >= this.capacity) return;
    const d = this.data;
    const o = this.n++ * 14;
    d[o] = ax; d[o + 1] = ay; d[o + 2] = az; d[o + 3] = wa;
    d[o + 4] = bx; d[o + 5] = by; d[o + 6] = bz; d[o + 7] = wb;
    d[o + 8] = r; d[o + 9] = g; d[o + 10] = b; d[o + 11] = alphaA;
    d[o + 12] = alphaB; d[o + 13] = flow;
  }

  /** A horizontal ring, in world space. */
  ring(x: number, y: number, z: number, radius: number, w: number, r: number, g: number, b: number, alpha: number, segments = 48, dash = false, spin = 0): void {
    for (let i = 0; i < segments; i++) {
      if (dash && i % 2) continue;
      const a0 = (i / segments) * Math.PI * 2 + spin;
      const a1 = ((i + 1) / segments) * Math.PI * 2 + spin;
      this.add(x + Math.cos(a0) * radius, y, z + Math.sin(a0) * radius, x + Math.cos(a1) * radius, y, z + Math.sin(a1) * radius, w, w, r, g, b, alpha, alpha);
    }
  }
}

/** Shield shells: an ellipsoid around the hull that ripples outward from the point of impact. */
export class ShieldBatch extends Batch {
  constructor(capacity: number) {
    super(
      capacity, 24, [['m0', 4], ['m1', 4], ['m2', 4], ['m3', 4], ['iHit', 4], ['iColor', 4]],
      new THREE.IcosahedronGeometry(1, 5),
      new THREE.ShaderMaterial({
        ...additive,
        vertexShader: /* glsl */ `
          attribute vec4 m0; attribute vec4 m1; attribute vec4 m2; attribute vec4 m3; attribute vec4 iHit; attribute vec4 iColor;
          varying vec3 vP; varying vec4 vHit; varying vec4 vColor; varying float vRim;
          void main() {
            vP = position; vHit = iHit; vColor = iColor;
            mat4 m = mat4(m0, m1, m2, m3);
            vec4 mv = viewMatrix * m * vec4(position, 1.0);
            vec3 s = vec3(dot(m0.xyz, m0.xyz), dot(m1.xyz, m1.xyz), dot(m2.xyz, m2.xyz));
            vec3 n = normalize(mat3(viewMatrix) * mat3(m) * (position / s));
            vRim = 1.0 - abs(dot(n, normalize(mv.xyz)));
            gl_Position = projectionMatrix * mv;
          }`,
        fragmentShader: /* glsl */ `
          varying vec3 vP; varying vec4 vHit; varying vec4 vColor; varying float vRim;
          float hex(vec2 p) {
            p.x *= 1.1547; p.y += mod(floor(p.x), 2.0) * 0.5;
            p = abs(fract(p) - 0.5);
            return abs(max(p.x * 1.5 + p.y, p.y * 2.0) - 1.0);
          }
          void main() {
            float age = vHit.w;
            float ang = acos(clamp(dot(normalize(vP), vHit.xyz), -1.0, 1.0));
            float front = age * 2.1;
            float ring = exp(-pow((ang - front) * 6.0, 2.0)) + 0.5 * exp(-pow((ang - front * 0.55) * 8.0, 2.0));
            float core = exp(-ang * ang * 14.0) * (1.0 - age) * 1.6;
            vec2 uv = vec2(atan(vP.z, vP.x) * 5.0, vP.y * 8.0);
            float cell = smoothstep(0.16, 0.0, hex(uv));
            float near = exp(-ang * 1.4);
            float a = (ring * (0.35 + cell * 0.8) + core + cell * near * 0.35 + pow(vRim, 3.0) * 0.28) * pow(1.0 - age, 1.4);
            gl_FragColor = vec4(vColor.rgb * a * vColor.a, 1.0);
          }`,
      }),
    );
  }

  add(m: THREE.Matrix4, hx: number, hy: number, hz: number, age: number, r: number, g: number, b: number, alpha: number): void {
    if (this.n >= this.capacity) return;
    const o = this.n++ * 24;
    m.toArray(this.data, o);
    this.data.set([hx, hy, hz, age, r, g, b, alpha], o + 16);
  }
}

/** Flat expanding shockwaves from capital-ship deaths. */
export class ShockBatch extends Batch {
  constructor(capacity: number) {
    super(capacity, 12, [['iPos', 4], ['iNormal', 4], ['iColor', 4]], new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
      ...additive,
      side: THREE.DoubleSide,
      vertexShader: /* glsl */ `
        attribute vec4 iPos; attribute vec4 iNormal; attribute vec4 iColor;
        varying vec2 vUv; varying vec4 vColor; varying float vAge;
        void main() {
          vUv = position.xy; vColor = iColor; vAge = iNormal.w;
          vec3 n = normalize(iNormal.xyz);
          vec3 t = normalize(cross(n, abs(n.y) < 0.9 ? vec3(0, 1, 0) : vec3(1, 0, 0)));
          vec3 b = cross(n, t);
          gl_Position = projectionMatrix * viewMatrix * vec4(iPos.xyz + (t * position.x + b * position.y) * iPos.w, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        varying vec2 vUv; varying vec4 vColor; varying float vAge;
        void main() {
          float r = length(vUv);
          if (r > 1.0) discard;
          float edge = exp(-pow((r - 0.9) * 22.0, 2.0)) * 1.6;
          float wash = pow(r, 5.0) * smoothstep(1.0, 0.9, r) * 0.45;
          gl_FragColor = vec4(vColor.rgb * (edge + wash) * pow(1.0 - vAge, 1.6) * vColor.a, 1.0);
        }`,
    }));
  }

  add(x: number, y: number, z: number, radius: number, nx: number, ny: number, nz: number, age: number, r: number, g: number, b: number, alpha: number): void {
    if (this.n >= this.capacity) return;
    this.data.set([x, y, z, radius, nx, ny, nz, age, r, g, b, alpha], this.n++ * 12);
  }
}

/** Hyperspace windows: vertical tears in space that widen from a slit, with streaming light inside. */
export class PortalBatch extends Batch {
  constructor(capacity: number) {
    super(capacity, 12, [['iPos', 4], ['iShape', 4], ['iColor', 4]], new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
      ...additive,
      side: THREE.DoubleSide,
      defines: { OCTAVES: 3 },
      uniforms: { uTime: { value: 0 } },
      vertexShader: /* glsl */ `
        attribute vec4 iPos; attribute vec4 iShape; attribute vec4 iColor;
        varying vec2 vP; varying vec4 vColor; varying float vOpen;
        void main() {
          // The quad is larger than the window, for the glow around it.
          vP = position.xy * 1.7; vColor = iColor; vOpen = iShape.w;
          vec3 right = vec3(iShape.y, 0.0, -iShape.x);
          gl_Position = projectionMatrix * viewMatrix * vec4(iPos.xyz + right * vP.x * iPos.w + vec3(0.0, vP.y * iShape.z, 0.0), 1.0);
        }`,
      fragmentShader: /* glsl */ `
        varying vec2 vP; varying vec4 vColor; varying float vOpen;
        uniform float uTime;
        ${NOISE_GLSL}
        void main() {
          // First a tall slit, then a full window.
          vec2 size = vec2(max(0.03, vOpen * vOpen), max(0.05, min(1.0, vOpen * 2.2)));
          vec2 q = vP / size + 1e-4;
          vec2 dir = normalize(q);
          float ragged = (fbm(vec3(dir * 2.2, uTime * 1.6 + vColor.a)) - 0.45) * 0.22;
          float r = pow(pow(abs(q.x), 2.6) + pow(abs(q.y), 2.6), 1.0 / 2.6) + ragged;
          // Distance from the rim in window units, so that the rim keeps its width while the window is narrow.
          float d = (r - 1.0) * min(size.x, size.y);
          float rim = exp(-abs(d) * 26.0) * 2.6 + exp(-abs(d) * 7.0) * 0.55;
          float inside = step(d, 0.0);
          float halo = (1.0 - inside) * exp(-max(d, 0.0) * 5.0) * 0.35;
          // Light rushing toward the centre.
          float depth = log(max(r, 0.02));
          float flow = fbm(vec3(dir * 3.0, depth * 2.6 + uTime * 2.8));
          float rays = pow(vnoise(vec3(dir * 9.0, depth * 0.9 + uTime * 3.6)), 4.0);
          // The interior stays darker than the rim: a hull sliding through has to stand out against it.
          float core = exp(-max(r, 0.0) * 4.5) * 0.3;
          vec3 light = vColor.rgb * (rim * 0.8 + halo + inside * (0.06 + flow * flow * 0.5 + rays * 0.6)) + (vColor.rgb * 0.5 + 0.5) * inside * core;
          light += vec3(0.72) * exp(-abs(d) * 60.0);
          float fade = 1.0 - smoothstep(1.25, 1.7, max(abs(vP.x), abs(vP.y)));
          gl_FragColor = vec4(light * fade * smoothstep(0.0, 0.12, vOpen), 1.0);
        }`,
    }));
  }

  add(x: number, y: number, z: number, halfWidth: number, halfHeight: number, nx: number, nz: number, open: number, r: number, g: number, b: number, seed: number): void {
    if (this.n >= this.capacity) return;
    this.data.set([x, y, z, halfWidth, nx, nz, halfHeight, open, r, g, b, seed], this.n++ * 12);
  }
}
