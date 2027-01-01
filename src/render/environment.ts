import * as THREE from 'three';
import { mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { Rng } from '../sim/rng';
import { type Asteroid } from '../sim/world';
import { NOISE_GLSL } from './noise';

export const SUN_DIR = new THREE.Vector3(-0.62, 0.34, -0.71).normalize();
const SUN_COLOR = new THREE.Color(1, 0.86, 0.68);
const MAX_ROCKS = 64;

/** Everything that is not a ship: nebula, stars, sun, gas giant, asteroid belt and drifting dust. */
export class Environment {
  readonly group = new THREE.Group();
  private readonly belt: THREE.InstancedMesh;
  private readonly ore: THREE.InstancedMesh;
  private readonly oreLeft: THREE.InstancedBufferAttribute;
  private readonly time = { value: 0 };
  private readonly dim = { value: 1 };
  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly axis = new THREE.Vector3();

  constructor(renderer: THREE.WebGLRenderer, scene: THREE.Scene) {
    this.bakeNebula(renderer, scene);
    this.group.add(this.stars(), this.sun(), this.planet(), this.dust(), this.clouds());

    const rock = rockGeometry(5, 2);
    this.belt = new THREE.InstancedMesh(rock, new THREE.MeshStandardMaterial({ color: 0x544c47, roughness: 0.95, metalness: 0.05, flatShading: true }), 1100);
    this.belt.frustumCulled = false;
    const rng = new Rng(404);
    const p = new THREE.Vector3();
    const s = new THREE.Vector3();
    for (let i = 0; i < this.belt.count; i++) {
      // A tilted torus around the battlefield, dense in the middle of the band.
      const a = rng.next() * Math.PI * 2;
      const r = 3300 + (rng.next() + rng.next() - 1) * 1300;
      const size = 7 + 85 * rng.next() ** 7 + 14 * rng.next();
      p.set(Math.cos(a) * r, (rng.next() + rng.next() - 1) * 340 + Math.sin(a) * 420, Math.sin(a) * r);
      this.q.setFromEuler(new THREE.Euler(rng.next() * 6, rng.next() * 6, rng.next() * 6));
      this.belt.setMatrixAt(i, this.m.compose(p, this.q, s.set(size * rng.range(0.7, 1.2), size * rng.range(0.6, 1), size)));
    }
    this.group.add(this.belt);

    const oreMat = new THREE.MeshStandardMaterial({ color: 0x59483a, roughness: 0.8, metalness: 0.3, flatShading: true });
    oreMat.defines = { OCTAVES: 3 };
    oreMat.onBeforeCompile = (sh) => {
      sh.uniforms.uTime = this.time;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float oreLeft; varying float vOre; varying vec3 vRock;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvOre = oreLeft; vRock = position + instanceMatrix[3].xyz * 0.13;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>\nuniform float uTime; varying float vOre; varying vec3 vRock;\n${NOISE_GLSL}`)
        .replace('#include <emissivemap_fragment>', `
          float vein = abs(fbm(vRock * 2.3) - 0.47);
          float lode = smoothstep(0.045, 0.0, vein) * (0.75 + 0.25 * sin(uTime * 1.4 + vRock.x * 3.0));
          totalEmissiveRadiance += vec3(1.0, 0.56, 0.12) * lode * vOre * 3.4;`);
    };
    const oreGeo = rock.clone();
    this.oreLeft = new THREE.InstancedBufferAttribute(new Float32Array(MAX_ROCKS), 1);
    oreGeo.setAttribute('oreLeft', this.oreLeft);
    this.ore = new THREE.InstancedMesh(oreGeo, oreMat, MAX_ROCKS);
    this.ore.frustumCulled = false;
    this.group.add(this.ore);
    scene.add(this.group);
  }

  update(time: number, asteroids: readonly Asteroid[], sensor: number): void {
    this.time.value = time;
    this.dim.value = 1 - sensor * 0.75;
    const n = Math.min(MAX_ROCKS, asteroids.length);
    const p = new THREE.Vector3();
    const s = new THREE.Vector3();
    for (let i = 0; i < n; i++) {
      const a = asteroids[i];
      const left = a.ore / a.maxOre;
      // A mined-out rock shrinks to a dull core.
      const r = a.radius * (0.55 + 0.45 * left);
      this.axis.set(Math.sin(a.id), 1, Math.cos(a.id * 1.7)).normalize();
      this.q.setFromAxisAngle(this.axis, time * 0.05 + a.id);
      this.ore.setMatrixAt(i, this.m.compose(p.set(a.pos.x, a.pos.y, a.pos.z), this.q, s.set(r, r * 0.85, r * 1.1)));
      this.oreLeft.setX(i, left);
    }
    this.ore.count = n;
    this.ore.instanceMatrix.needsUpdate = true;
    this.oreLeft.needsUpdate = true;
  }

  /** The nebula shader is heavy, so it runs once into a cube map that also lights the hulls. */
  private bakeNebula(renderer: THREE.WebGLRenderer, scene: THREE.Scene): void {
    const sky = new THREE.Mesh(new THREE.SphereGeometry(50, 48, 32), new THREE.ShaderMaterial({
      side: THREE.BackSide,
      defines: { OCTAVES: 7 },
      uniforms: { uSun: { value: SUN_DIR } },
      vertexShader: 'varying vec3 vD; void main() { vD = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: /* glsl */ `
        varying vec3 vD; uniform vec3 uSun;
        ${NOISE_GLSL}
        void main() {
          vec3 d = normalize(vD);
          vec3 q = vec3(fbm(d * 2.0 + 3.1), fbm(d * 2.0 + 9.7), fbm(d * 2.0 + 21.3));
          float n = fbm(d * 2.6 + q * 2.4);
          float fine = fbm(d * 7.0 + q * 3.5 + 5.0);
          // A broad galactic band, tilted across the sky.
          float band = exp(-pow(dot(d, normalize(vec3(0.25, 0.86, 0.42))) * 2.1, 2.0));
          float gas = smoothstep(0.38, 0.86, n + band * 0.2) * (0.25 + band);
          float lanes = smoothstep(0.5, 0.68, fbm(d * 4.2 + q * 3.0 + 40.0));
          vec3 teal = vec3(0.02, 0.24, 0.34);
          vec3 violet = vec3(0.24, 0.05, 0.36);
          vec3 ember = vec3(0.62, 0.17, 0.07);
          vec3 c = mix(violet, teal, smoothstep(0.35, 0.65, q.x));
          c = mix(c, ember, smoothstep(0.5, 0.72, q.y) * 0.8);
          vec3 col = vec3(0.0012, 0.0022, 0.005) + c * pow(gas, 1.7) * (0.06 + fine * fine * 1.05) * (1.0 - lanes * 0.88);
          float s = max(0.0, dot(d, uSun));
          col += vec3(1.0, 0.55, 0.25) * (pow(s, 9.0) * 0.11 + pow(s, 60.0) * 0.3) * (0.5 + fine);
          gl_FragColor = vec4(col, 1.0);
        }`,
    }));
    const bake = new THREE.Scene();
    bake.add(sky);
    const target = new THREE.WebGLCubeRenderTarget(1024, { type: THREE.HalfFloatType, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter });
    new THREE.CubeCamera(1, 100, target).update(renderer, bake);
    scene.background = target.texture;
    const pmrem = new THREE.PMREMGenerator(renderer);
    scene.environment = pmrem.fromCubemap(target.texture).texture;
    scene.environmentIntensity = 5;
    pmrem.dispose();
    sky.geometry.dispose();
    sky.material.dispose();
  }

  private stars(): THREE.Points {
    const rng = new Rng(9);
    const n = 9000;
    const pos = new Float32Array(n * 3);
    const col = new Float32Array(n * 4);
    const v = new THREE.Vector3();
    for (let i = 0; i < n; i++) {
      do v.set(rng.spread(1), rng.spread(1), rng.spread(1)); while (v.lengthSq() > 1 || v.lengthSq() < 0.01);
      // Half of the stars gather in the same band as the nebula.
      if (i % 2) v.addScaledVector(new THREE.Vector3(0.25, 0.86, 0.42).normalize(), -0.8 * v.dot(new THREE.Vector3(0.25, 0.86, 0.42).normalize()));
      v.normalize().multiplyScalar(26000).toArray(pos, i * 3);
      const t = rng.next();
      col.set([t < 0.25 ? 1 : 0.75, 0.85, t < 0.25 ? 0.7 : 1, 0.25 + 2.4 * rng.next() ** 9], i * 4);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('star', new THREE.BufferAttribute(col, 4));
    const pts = new THREE.Points(g, new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      uniforms: { uTime: this.time },
      vertexShader: /* glsl */ `
        attribute vec4 star; uniform float uTime; varying vec4 vS;
        void main() {
          vS = star;
          vS.a *= 0.85 + 0.15 * sin(uTime * 2.0 + position.x);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = 1.6 + star.a * 2.4;
        }`,
      fragmentShader: 'varying vec4 vS; void main() { float r = length(gl_PointCoord - 0.5) * 2.0; gl_FragColor = vec4(vS.rgb * vS.a * pow(max(0.0, 1.0 - r), 2.0) * 2.0, 1.0); }',
    }));
    pts.frustumCulled = false;
    return pts;
  }

  private sun(): THREE.Object3D {
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(9000, 9000), new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      uniforms: { uDim: this.dim },
      vertexShader: 'varying vec2 vUv; void main() { vUv = uv * 2.0 - 1.0; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: /* glsl */ `
        varying vec2 vUv; uniform float uDim;
        void main() {
          float r = length(vUv);
          float a = atan(vUv.y, vUv.x);
          float rays = 0.7 + 0.3 * sin(a * 7.0) * sin(a * 13.0 + 1.0);
          float g = exp(-r * 6.5) * 0.8 * rays + smoothstep(0.052, 0.04, r) * 14.0 + exp(-r * 30.0) * 5.0;
          gl_FragColor = vec4(vec3(1.0, 0.83, 0.62) * g * smoothstep(1.0, 0.6, r) * uDim, 1.0);
        }`,
    }));
    mesh.position.copy(SUN_DIR).multiplyScalar(22000);
    mesh.lookAt(0, 0, 0);
    const light = new THREE.DirectionalLight(SUN_COLOR, 3.6);
    light.position.copy(SUN_DIR).multiplyScalar(100);
    const fill = new THREE.DirectionalLight(0x3f74b8, 0.55);
    fill.position.set(0.7, -0.5, 0.6);
    const g = new THREE.Group();
    g.add(mesh, light, fill);
    return g;
  }

  private planet(): THREE.Object3D {
    const g = new THREE.Group();
    const uniforms = { uSun: { value: SUN_DIR }, uDim: this.dim };
    const vertexShader = /* glsl */ `
      varying vec3 vN; varying vec3 vW; varying vec3 vL;
      void main() {
        vL = position; vN = normalize(mat3(modelMatrix) * normal);
        vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz;
        gl_Position = projectionMatrix * viewMatrix * w;
      }`;
    const body = new THREE.Mesh(new THREE.SphereGeometry(3300, 96, 64), new THREE.ShaderMaterial({
      uniforms, vertexShader, defines: { OCTAVES: 5 },
      fragmentShader: /* glsl */ `
        varying vec3 vN; varying vec3 vW; varying vec3 vL; uniform vec3 uSun; uniform float uDim;
        ${NOISE_GLSL}
        void main() {
          vec3 p = normalize(vL);
          float swirl = fbm(vec3(p.x * 3.0, p.y * 9.0, p.z * 3.0));
          float y = p.y * 11.0 + swirl * 2.2;
          float bands = 0.5 + 0.5 * sin(y * 2.1) * sin(y * 0.9 + 1.3);
          float fine = fbm(vec3(p.x * 6.0 + swirl, p.y * 46.0, p.z * 6.0));
          vec3 c = mix(vec3(0.07, 0.17, 0.24), vec3(0.45, 0.4, 0.34), bands);
          c = mix(c, vec3(0.5, 0.24, 0.12), smoothstep(0.55, 0.8, fine) * 0.6) * (0.7 + fine * 0.6);
          float l = dot(vN, uSun);
          float day = smoothstep(-0.08, 0.45, l);
          float rim = pow(1.0 - max(0.0, dot(normalize(cameraPosition - vW), vN)), 3.0);
          vec3 col = c * day * 0.85 + vec3(0.18, 0.5, 0.75) * rim * smoothstep(-0.25, 0.5, l) * 0.9;
          gl_FragColor = vec4(col * uDim, 1.0);
        }`,
    }));
    const air = new THREE.Mesh(new THREE.SphereGeometry(3460, 96, 64), new THREE.ShaderMaterial({
      uniforms, vertexShader, side: THREE.BackSide, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      fragmentShader: /* glsl */ `
        varying vec3 vN; varying vec3 vW; varying vec3 vL; uniform vec3 uSun; uniform float uDim;
        void main() {
          float e = max(0.0, -dot(normalize(cameraPosition - vW), vN));
          float a = pow(smoothstep(0.0, 0.32, e), 2.4) * smoothstep(-0.3, 0.6, dot(vN, uSun));
          gl_FragColor = vec4(vec3(0.16, 0.46, 0.8) * a * 0.8 * uDim, 1.0);
        }`,
    }));
    const rings = new THREE.Mesh(new THREE.RingGeometry(4300, 7600, 160, 1), new THREE.ShaderMaterial({
      uniforms: { ...uniforms, uCentre: { value: new THREE.Vector3() } },
      vertexShader, side: THREE.DoubleSide, transparent: true, depthWrite: false, defines: { OCTAVES: 4 },
      fragmentShader: /* glsl */ `
        varying vec3 vN; varying vec3 vW; varying vec3 vL; uniform vec3 uSun; uniform vec3 uCentre; uniform float uDim;
        ${NOISE_GLSL}
        void main() {
          float r = (length(vL.xy) - 4300.0) / 3300.0;
          float d = fbm(vec3(r * 42.0, 0.0, 1.0)) * fbm(vec3(r * 9.0, 4.0, 1.0)) * 2.6;
          d *= smoothstep(0.0, 0.06, r) * smoothstep(1.0, 0.85, r) * (1.0 - 0.9 * smoothstep(0.03, 0.0, abs(r - 0.56)));
          // The planet's shadow across the rings.
          vec3 o = vW - uCentre;
          float along = dot(o, uSun);
          float off = length(o - uSun * along);
          float lit = along < 0.0 ? smoothstep(3200.0, 3500.0, off) : 1.0;
          gl_FragColor = vec4(vec3(0.62, 0.55, 0.47) * (0.04 + lit * 0.8) * uDim, clamp(d, 0.0, 1.0) * 0.75);
        }`,
    }));
    rings.rotation.x = -Math.PI / 2 + 0.06;
    g.add(body, air, rings);
    g.position.set(8200, -3000, -15500);
    g.rotation.set(0.32, 0, -0.42);
    (rings.material.uniforms.uCentre.value as THREE.Vector3).copy(g.position);
    return g;
  }

  /** Motes that wrap around the camera: they give speed and depth to empty space. */
  private dust(): THREE.Points {
    const rng = new Rng(77);
    const n = 1400;
    const pos = new Float32Array(n * 3);
    for (let i = 0; i < pos.length; i++) pos[i] = rng.next() * 1400;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    const pts = new THREE.Points(g, new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      uniforms: { uDim: this.dim },
      vertexShader: /* glsl */ `
        varying float vA; uniform float uDim;
        void main() {
          vec3 p = mod(position - cameraPosition, 1400.0) - 700.0;
          vA = smoothstep(700.0, 250.0, length(p)) * smoothstep(8.0, 60.0, length(p)) * uDim;
          vec4 mv = viewMatrix * vec4(p + cameraPosition, 1.0);
          gl_Position = projectionMatrix * mv;
          gl_PointSize = clamp(420.0 / -mv.z, 1.0, 4.0);
        }`,
      fragmentShader: 'varying float vA; void main() { float r = length(gl_PointCoord - 0.5) * 2.0; gl_FragColor = vec4(vec3(0.5, 0.62, 0.75) * vA * max(0.0, 1.0 - r) * 0.5, 1.0); }',
    }));
    pts.frustumCulled = false;
    return pts;
  }

  /** Large faint billows inside the battlefield, so that ships pass through the nebula and not in front of it. */
  private clouds(): THREE.Mesh {
    const rng = new Rng(21);
    const n = 24;
    const a = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) {
      const t = rng.next() * Math.PI * 2;
      const r = rng.range(500, 3000);
      a.set([Math.cos(t) * r, rng.range(-420, -60), Math.sin(t) * r, rng.range(500, 1100)], i * 4);
    }
    const quad = new THREE.PlaneGeometry(2, 2);
    const g = new THREE.InstancedBufferGeometry();
    g.index = quad.index;
    g.setAttribute('position', quad.getAttribute('position'));
    g.setAttribute('iPos', new THREE.InstancedBufferAttribute(a, 4));
    g.instanceCount = n;
    const mesh = new THREE.Mesh(g, new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, defines: { OCTAVES: 4 },
      uniforms: { uTime: this.time, uDim: this.dim },
      vertexShader: /* glsl */ `
        attribute vec4 iPos; varying vec2 vUv; varying vec3 vSeed; varying float vA;
        void main() {
          vUv = position.xy; vSeed = iPos.xyz * 0.01;
          vec4 mv = viewMatrix * vec4(iPos.xyz, 1.0);
          // Fade before the camera enters a billow.
          vA = smoothstep(iPos.w * 0.5, iPos.w * 1.7, -mv.z);
          mv.xy += position.xy * iPos.w;
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: /* glsl */ `
        varying vec2 vUv; varying vec3 vSeed; varying float vA; uniform float uTime; uniform float uDim;
        ${NOISE_GLSL}
        void main() {
          float r = length(vUv);
          if (r > 1.0 || vA <= 0.0) discard;
          float d = fbm(vec3(vUv * 2.2 + vSeed.xy, vSeed.z + uTime * 0.012));
          float a = smoothstep(0.34, 0.85, d) * pow(1.0 - r, 1.5);
          vec3 c = mix(vec3(0.05, 0.28, 0.4), vec3(0.36, 0.1, 0.3), fract(vSeed.x * 3.7));
          gl_FragColor = vec4(c * a * vA * 0.16 * uDim, 1.0);
        }`,
    }));
    mesh.frustumCulled = false;
    return mesh;
  }
}

/** A lumpy, cratered stone made by pushing the vertices of an icosphere. */
export function rockGeometry(seed: number, detail: number): THREE.BufferGeometry {
  const g = new THREE.IcosahedronGeometry(1, detail);
  g.deleteAttribute('uv');
  g.deleteAttribute('normal');
  const merged = mergeVertices(g);
  const rng = new Rng(seed);
  const dents = Array.from({ length: 9 }, () => new THREE.Vector4(rng.spread(1), rng.spread(1), rng.spread(1), rng.range(0.1, 0.34)));
  const p = merged.getAttribute('position');
  const v = new THREE.Vector3();
  const c = new THREE.Vector3();
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i);
    let k = 1 + rng.spread(0.06);
    for (const d of dents) {
      c.set(d.x, d.y, d.z).normalize();
      k -= d.w * Math.exp(-c.distanceToSquared(v) * 5);
    }
    p.setXYZ(i, v.x * k, v.y * k, v.z * k);
  }
  merged.computeVertexNormals();
  return merged;
}
