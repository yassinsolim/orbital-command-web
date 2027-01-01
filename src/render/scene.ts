import * as THREE from 'three';
import { buildHull } from '../ships/geometry';
import { SHIP_CLASSES, SPECS, type ShipClass } from '../ships/specs';
import { clipPlane } from '../sim/hyperspace';
import { SUPPLY_CAP, type GameEvent, type World } from '../sim/world';
import { Environment } from './environment';
import { Fx, TEAM_RGB, shipRotation } from './fx';
import { Post } from './post';

/** Size of hull plates and window rows per class; capital ships get finer detail relative to their size. */
const DETAIL: Record<ShipClass, readonly [plate: number, windows: number]> = {
  mothership: [6.5, 1], titan: [4.8, 1], dreadnought: [4.2, 1], destroyer: [3, 0.7], flak: [2.6, 0.5], collector: [2, 0.25], interceptor: [1.3, 0], bomber: [1.5, 0],
};

interface Fleet {
  mesh: THREE.InstancedMesh;
  team: THREE.InstancedBufferAttribute;
  /** World-space half-space in which each hull is drawn; cuts a ship off at its jump window. */
  clip: THREE.InstancedBufferAttribute;
  capacity: number;
}

/** Owns the WebGL side: one instanced mesh per ship class, effects, environment and post-processing. */
export class SceneRenderer {
  readonly renderer: THREE.WebGLRenderer;
  readonly camera = new THREE.PerspectiveCamera(48, 1, 2, 60000);
  readonly fx: Fx;
  private readonly scene = new THREE.Scene();
  private readonly env: Environment;
  private readonly post: Post;
  private readonly fleets = new Map<ShipClass, Fleet>();
  private readonly grid: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  private readonly dome: THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial>;
  private readonly m = new THREE.Matrix4();
  private ratio = 1;
  private slow = 0;
  private quick = 0;

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance', stencil: false });
    this.env = new Environment(this.renderer, this.scene);
    this.fx = new Fx(this.camera);
    this.scene.add(this.fx.group);
    for (const cls of SHIP_CLASSES) this.fleets.set(cls, this.fleet(cls));
    this.grid = this.holoGrid();
    this.dome = this.holoDome();
    this.scene.add(this.grid, this.dome);
    this.post = new Post(this.renderer, this.scene, this.camera);
    this.ratio = Math.min(window.devicePixelRatio, 1.5);
    this.resize();
  }

  get pixelRatio(): number {
    return this.ratio;
  }

  resize(): void {
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setPixelRatio(this.ratio);
    this.renderer.setSize(w, h, false);
    this.post.resize(w, h, this.ratio);
    this.fx.streaks.material.uniforms.uPixel.value = (2 * Math.tan((this.camera.fov * Math.PI) / 360)) / (h * this.ratio) / 2;
  }

  /** Trades resolution for frame rate on slow GPUs, and gives it back when there is room. */
  adapt(frame: number): void {
    if (frame > 0.25) return;
    if (frame > 1 / 50) {
      this.slow += frame;
      this.quick = 0;
    } else {
      this.quick += frame;
      this.slow = Math.max(0, this.slow - frame * 0.5);
    }
    const max = Math.min(window.devicePixelRatio, 1.5);
    if (this.slow > 1.2 && this.ratio > 0.55) {
      this.ratio = Math.max(0.55, this.ratio * 0.85);
      this.slow = 0;
      this.resize();
    } else if (this.quick > 25 && this.ratio < max) {
      this.ratio = Math.min(max, this.ratio * 1.08);
      this.quick = 0;
      this.resize();
    }
  }

  handle(events: readonly GameEvent[]): void {
    for (const e of events) this.fx.handle(e);
  }

  /** Fills ship instances and effects. The caller may add overlay lines before `present`. */
  prepare(world: World, alpha: number, battleDt: number, time: number, sensor: number): void {
    const counts = new Map<ShipClass, number>();
    for (const s of world.ships) {
      if (s.phased) continue;
      const f = this.fleets.get(s.cls)!;
      const i = counts.get(s.cls) ?? 0;
      if (i >= f.capacity) continue;
      counts.set(s.cls, i + 1);
      shipRotation(this.m, s, alpha);
      const e = this.m.elements;
      e[12] = s.prev.x + (s.pos.x - s.prev.x) * alpha;
      e[13] = s.prev.y + (s.pos.y - s.prev.y) * alpha;
      e[14] = s.prev.z + (s.pos.z - s.prev.z) * alpha;
      f.mesh.setMatrixAt(i, this.m);
      const [r, g, b] = TEAM_RGB[s.team];
      f.team.setXYZW(i, r, g, b, s.hull / s.spec.hull);
      if (s.jump) f.clip.setXYZW(i, ...clipPlane(s.jump));
      else f.clip.setXYZW(i, 0, 0, 0, 1e6);
    }
    for (const [cls, f] of this.fleets) {
      const n = counts.get(cls) ?? 0;
      f.mesh.count = n;
      f.mesh.visible = n > 0;
      if (n === 0) continue;
      f.mesh.instanceMatrix.needsUpdate = true;
      f.team.needsUpdate = true;
      f.clip.needsUpdate = true;
    }
    this.env.update(time, world.asteroids, sensor);
    this.fx.update(battleDt, alpha, world, time);
    this.grid.visible = this.dome.visible = sensor > 0.01;
    this.grid.material.uniforms.uFade.value = sensor;
    this.grid.material.uniforms.uTime.value = time;
    this.dome.material.opacity = sensor * 0.16;
    this.dome.rotation.y = time * 0.015;
  }

  present(dt: number, time: number, sensor: number): void {
    this.fx.flush();
    this.post.render(dt, time, sensor, this.fx.flash);
  }

  private fleet(cls: ShipClass): Fleet {
    const spec = SPECS[cls];
    // Both fleets at the supply limit, plus room for Last Stand waves, which have no limit.
    const capacity = cls === 'mothership' ? 2 : Math.ceil(SUPPLY_CAP / spec.supply) * spec.wing * 2 + 16 * spec.wing;
    const geometry = buildHull[cls]();
    const perShip = (name: string): THREE.InstancedBufferAttribute => {
      const a = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
      a.setUsage(THREE.DynamicDrawUsage);
      geometry.setAttribute(name, a);
      return a;
    };
    const team = perShip('team');
    const clip = perShip('clip');
    const mesh = new THREE.InstancedMesh(geometry, hullMaterial(DETAIL[cls][0], DETAIL[cls][1]), capacity);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    this.scene.add(mesh);
    return { mesh, team, clip, capacity };
  }

  private holoGrid(): THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial> {
    const g = new THREE.Mesh(new THREE.PlaneGeometry(9600, 9600), new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending,
      uniforms: { uFade: { value: 0 }, uTime: { value: 0 } },
      vertexShader: 'varying vec2 vP; void main() { vP = position.xy; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: /* glsl */ `
        varying vec2 vP; uniform float uFade; uniform float uTime;
        float line(float v, float w) { float f = fwidth(v) * w; return smoothstep(f, 0.0, abs(fract(v - 0.5) - 0.5)); }
        void main() {
          float r = length(vP);
          if (r > 4700.0) discard;
          float a = atan(vP.y, vP.x) / 6.28318;
          float rings = line(r / 500.0, 1.6) * 0.5;
          float spokes = line(a * 24.0, 1.4) * 0.28 * smoothstep(300.0, 700.0, r);
          float fine = (line(vP.x / 125.0, 1.0) + line(vP.y / 125.0, 1.0)) * 0.06;
          float edge = exp(-pow((r - 4500.0) / 14.0, 2.0)) * 1.2;
          float sweep = pow(fract(a - uTime * 0.045), 16.0) * 0.22;
          float v = (rings + spokes + fine + sweep) * smoothstep(4600.0, 2600.0, r) + edge;
          gl_FragColor = vec4(vec3(0.1, 0.62, 0.85) * v * uFade, 1.0);
        }`,
    }));
    g.rotation.x = -Math.PI / 2;
    return g;
  }

  /** Latitude and longitude lines of the sensor sphere. */
  private holoDome(): THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial> {
    const pts: number[] = [];
    const R = 4500;
    const at = (lat: number, lon: number): void => {
      pts.push(Math.cos(lat) * Math.cos(lon) * R, Math.sin(lat) * R, Math.cos(lat) * Math.sin(lon) * R);
    };
    const N = 96;
    for (let k = -4; k <= 4; k++) {
      for (let i = 0; i < N; i++) {
        at((k * Math.PI) / 10, (i / N) * Math.PI * 2);
        at((k * Math.PI) / 10, ((i + 1) / N) * Math.PI * 2);
      }
    }
    for (let k = 0; k < 16; k++) {
      for (let i = 0; i < 48; i++) {
        at((i / 48 - 0.5) * Math.PI, (k / 16) * Math.PI * 2);
        at(((i + 1) / 48 - 0.5) * Math.PI, (k / 16) * Math.PI * 2);
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    return new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0x2fc4ff, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending }));
  }
}

/** PBR metal with procedural plating, lit windows, team paint and scorch marks that grow as the hull fails. */
function hullMaterial(plate: number, windows: number): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, metalness: 0.62, roughness: 0.46 });
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uPlate = { value: plate };
    sh.uniforms.uWindows = { value: windows };
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec3 glow; attribute vec4 team; attribute vec4 clip; varying vec3 vGlow; varying vec4 vTeam; varying vec3 vLocal; varying vec3 vFace; varying float vClip;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGlow = glow; vTeam = team; vLocal = position; vFace = normal; vClip = dot(clip.xyz, (modelMatrix * instanceMatrix * vec4(position, 1.0)).xyz) + clip.w;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', /* glsl */ `#include <common>
        uniform float uPlate; uniform float uWindows;
        varying vec3 vGlow; varying vec4 vTeam; varying vec3 vLocal; varying vec3 vFace; varying float vClip;
        float h21(vec2 p) { p = fract(p * vec2(0.1031, 0.1137)); p += dot(p, p.yx + 33.33); return fract((p.x + p.y) * p.x); }`)
      .replace('#include <color_fragment>', /* glsl */ `#include <color_fragment>
        vec3 nAbs = abs(vFace);
        vec2 puv = nAbs.y > max(nAbs.x, nAbs.z) ? vLocal.xz : nAbs.x > nAbs.z ? vLocal.zy : vLocal.xy;
        // Rows of plates of uneven length, so that the hull does not read as brickwork.
        vec2 cellUv = puv / uPlate * vec2(1.0, 0.62);
        float row = h21(vec2(floor(cellUv.y), 3.0));
        cellUv.x = cellUv.x * (0.16 + row * row * 0.75) + row * 9.0;
        vec2 cell = floor(cellUv);
        vec2 inCell = fract(cellUv);
        float tone = h21(cell + 11.0);
        vec2 seamW = fwidth(cellUv) + vec2(0.01, 0.02);
        float seam = max(smoothstep(seamW.x, 0.0, min(inCell.x, 1.0 - inCell.x)), smoothstep(seamW.y, 0.0, min(inCell.y, 1.0 - inCell.y)));
        float far = clamp(1.0 - max(fwidth(cellUv.x), fwidth(cellUv.y)) * 1.5, 0.0, 1.0);
        diffuseColor.rgb *= mix(1.0, (0.74 + tone * 0.44) * (1.0 - seam * 0.4), far);
        diffuseColor.rgb = mix(diffuseColor.rgb, vTeam.rgb * 0.55, vGlow.z * 0.8);
        float scorch = smoothstep(vTeam.w, vTeam.w + 0.25, h21(floor(puv / uPlate * 0.7) + 5.0));
        diffuseColor.rgb *= 1.0 - scorch * 0.72;`)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = clamp(roughnessFactor + (tone - 0.5) * 0.3 + scorch * 0.3, 0.15, 1.0);')
      .replace('#include <emissivemap_fragment>', /* glsl */ `#include <emissivemap_fragment>
        totalEmissiveRadiance += vTeam.rgb * vGlow.x + vec3(1.0, 0.72, 0.42) * vGlow.y;
        if (uWindows > 0.0 && nAbs.y < 0.6 && vGlow.x + vGlow.y < 0.01) {
          vec2 w = puv / vec2(1.5, 2.1);
          vec2 wi = floor(w);
          vec2 wf = abs(fract(w) - 0.5);
          float lit = step(0.965 - 0.05 * uWindows, h21(wi * 1.7 + 2.0)) * step(0.35, h21(vec2(wi.y, 8.0)));
          float fade = clamp(1.0 - max(fwidth(w.x), fwidth(w.y)), 0.0, 1.0);
          totalEmissiveRadiance += vec3(1.0, 0.78, 0.5) * lit * smoothstep(0.34, 0.24, max(wf.x, wf.y * 1.5)) * fade * 2.2 * uWindows;
        }
        totalEmissiveRadiance += vec3(1.0, 0.25, 0.05) * scorch * seam * 1.4 * far;
        // The hull burns where the jump window cuts it. Discard last: the plating needs screen-space derivatives.
        totalEmissiveRadiance += (vTeam.rgb + 0.15) * 5.0 * (1.0 - smoothstep(0.0, 7.0, vClip));
        if (vClip < 0.0) discard;`)
      .replace('#include <opaque_fragment>', /* glsl */ `
        // Roll reflected light off below the glow threshold's reach: sun and explosions must not erase the plating.
        vec3 reflected = outgoingLight - totalEmissiveRadiance;
        float peak = max(reflected.r, max(reflected.g, reflected.b));
        if (peak > 0.35) reflected *= (0.35 + 0.6 * (1.0 - exp((0.35 - peak) / 0.6))) / peak;
        outgoingLight = reflected + totalEmissiveRadiance;
        #include <opaque_fragment>`);
  };
  return mat;
}
