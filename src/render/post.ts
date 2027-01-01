import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';

/** HDR scene, bloom, then one grading pass: filmic tone curve, lens fringe, vignette, grain and the sensor look. */
export class Post {
  private readonly composer: EffectComposer;
  private readonly bloom: UnrealBloomPass;
  private readonly grade: ShaderPass;

  constructor(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera) {
    const target = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, samples: 4 });
    this.composer = new EffectComposer(renderer, target);
    this.composer.addPass(new RenderPass(scene, camera));
    this.bloom = new UnrealBloomPass(new THREE.Vector2(4, 4), 0.5, 0.6, 0.9);
    this.composer.addPass(this.bloom);
    // Cap what one pixel feeds the glow. Without it an engine or explosion right in front of the lens whites out the frame.
    const high = this.bloom.materialHighPassFilter;
    high.fragmentShader = high.fragmentShader.replace('texel, alpha )', 'min( texel, vec4( 5.0 ) ), alpha )');
    this.grade = new ShaderPass({
      uniforms: { tDiffuse: { value: null }, uTime: { value: 0 }, uSensor: { value: 0 }, uFlash: { value: 0 } },
      vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: /* glsl */ `
        varying vec2 vUv; uniform sampler2D tDiffuse; uniform float uTime; uniform float uSensor; uniform float uFlash;
        vec3 aces(vec3 x) { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }
        void main() {
          vec2 c = vUv - 0.5;
          float r2 = dot(c, c);
          vec2 f = c * r2 * 0.006;
          vec3 col = vec3(texture2D(tDiffuse, vUv + f).r, texture2D(tDiffuse, vUv).g, texture2D(tDiffuse, vUv - f).b);
          float l = dot(col, vec3(0.3, 0.55, 0.15));
          col = mix(col, vec3(0.1, 0.42, 0.6) * l * 0.8 + col * 0.45, uSensor);
          col *= 1.0 + uFlash;
          col = aces(col * 1.05);
          col *= 1.0 - r2 * 0.75;
          col = pow(col, vec3(1.0 / 2.2));
          float g = fract(sin(dot(vUv * 913.0 + fract(uTime) * 7.0, vec2(12.9898, 78.233))) * 43758.5453);
          gl_FragColor = vec4(col + (g - 0.5) * 0.022, 1.0);
        }`,
    });
    this.composer.addPass(this.grade);
  }

  resize(w: number, h: number, ratio: number): void {
    this.composer.setPixelRatio(ratio);
    this.composer.setSize(w, h);
    // Half-size bloom: the same look for a quarter of the fill.
    this.bloom.setSize((w * ratio) / 2, (h * ratio) / 2);
  }

  render(dt: number, time: number, sensor: number, flash: number): void {
    const u = this.grade.uniforms;
    u.uTime.value = time;
    u.uSensor.value = sensor;
    u.uFlash.value = flash;
    this.composer.render(dt);
  }
}
