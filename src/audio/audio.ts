import { type GameEvent } from '../sim/world';

export type UiSound = 'select' | 'order' | 'attack' | 'error' | 'queue' | 'sensor' | 'pause';

interface Listener {
  x: number;
  y: number;
  z: number;
  /** Unit vector to the right of the camera, for stereo placement. */
  rx: number;
  rz: number;
}

const MAX_VOICES = 44;
/** Shortest gap in seconds between two sounds of one kind, so that a big battle does not become noise. */
const GAP: Record<string, number> = { laser: 0.045, flak: 0.03, battery: 0.06, missile: 0.12, torpedo: 0.1, ion: 0.1, burst: 0.045, boom: 0.07, hit: 0.08, shield: 0.09 };

/** Every sound is synthesised here from oscillators and noise. There are no audio files. */
export class AudioEngine {
  private ctx: AudioContext | null = null;
  private master!: GainNode;
  private sfx!: GainNode;
  private reverb!: ConvolverNode;
  private noise!: AudioBuffer;
  private voices = 0;
  private readonly last: Record<string, number> = {};
  private listener: Listener = { x: 0, y: 0, z: 0, rx: 1, rz: 0 };
  muted = localStorage.getItem('orbital.muted') === '1';

  /** Must run inside a user gesture, because browsers keep audio suspended until then. */
  start(): void {
    if (this.ctx) {
      void this.ctx.resume();
      return;
    }
    const ctx = new AudioContext();
    this.ctx = ctx;
    this.noise = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
    const d = this.noise.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -16;
    limiter.ratio.value = 9;
    limiter.attack.value = 0.004;
    limiter.release.value = 0.22;
    this.master = ctx.createGain();
    this.master.gain.value = this.muted ? 0 : 0.85;
    this.sfx = ctx.createGain();
    this.sfx.gain.value = 0.8;
    this.reverb = ctx.createConvolver();
    this.reverb.buffer = this.impulse(2.8);
    const wet = ctx.createGain();
    wet.gain.value = 0.34;
    this.sfx.connect(limiter);
    this.reverb.connect(wet).connect(limiter);
    limiter.connect(this.master).connect(ctx.destination);
    this.hum();
  }

  setMuted(m: boolean): void {
    this.muted = m;
    localStorage.setItem('orbital.muted', m ? '1' : '0');
    if (this.ctx) this.master.gain.setTargetAtTime(m ? 0 : 0.85, this.ctx.currentTime, 0.05);
  }

  setListener(l: Listener): void {
    this.listener = l;
  }

  handle(e: GameEvent): void {
    if (!this.ctx || this.muted) return;
    switch (e.type) {
      case 'fire':
        if (e.kind === 'laser') this.at('laser', e.pos, 420, (o, g) => this.zap(o, g, 0.09, 1900 + Math.random() * 500, 340, 'sawtooth', 0.1));
        else if (e.kind === 'flak') this.at('flak', e.pos, 520, (o, g) => this.thump(o, g, 0.07, 1500, 'bandpass', 0.3));
        else if (e.kind === 'battery') this.at('battery', e.pos, 700, (o, g) => {
          this.zap(o, g, 0.2, 300, 60, 'square', 0.14);
          this.thump(o, g, 0.14, 900, 'lowpass', 0.3);
        });
        else if (e.kind === 'missile') this.at('missile', e.pos, 800, (o, g) => this.whoosh(o, g, 1.1, 500, 1900, 0.26));
        else if (e.kind === 'torpedo') this.at('torpedo', e.pos, 700, (o, g) => this.zap(o, g, 0.5, 190, 880, 'sine', 0.2));
        else this.at('ion', e.pos, 1700, (o, g) => this.ionRoar(o, g));
        break;
      case 'charge':
        this.at('charge', e.pos, 1500, (o, g) => this.ionCharge(o, g));
        break;
      case 'flakBurst':
        this.at('burst', e.pos, 560, (o, g) => this.thump(o, g, 0.16, 520 + Math.random() * 300, 'bandpass', 0.42));
        break;
      case 'hullHit':
        if (e.kind === 'torpedo' || e.kind === 'missile') this.at('hit', e.pos, 800, (o, g) => this.thump(o, g, 0.45, 300, 'lowpass', 0.6));
        break;
      case 'shieldHit':
        if (e.power > 20) this.at('shield', e.pos, 600, (o, g) => this.zap(o, g, 0.28, 620, 210, 'triangle', 0.09));
        break;
      case 'death':
        if (e.cls === 'interceptor' || e.cls === 'bomber' || e.cls === 'collector') this.at('boom', e.pos, 700, (o, g) => this.thump(o, g, 0.5, 420, 'lowpass', 0.55));
        else this.at('boom', e.pos, 2600, (o, g) => this.boom(o, g, e.cls === 'mothership' ? 2.4 : e.cls === 'dreadnought' || e.cls === 'titan' ? 1.7 : 1));
        break;
      case 'built':
        if (e.team === 0) this.chime([392, 523, 659], 0.09, 0.07);
        break;
      case 'deposit':
        if (e.team === 0) this.chime([880, 1174], 0.06, 0.03);
        break;
      case 'underAttack':
        if (e.team === 0) this.chime([466, 349, 466, 349], 0.13, 0.09, 'square');
        break;
      case 'hyperspace':
        if (e.stage === 'open') this.at('jumpOpen', e.pos, 2400, (o, g) => {
          this.whoosh(o, g, 1.7, 180, 2600, 0.5);
          this.zap(o, g, 1.6, 48, 210, 'sawtooth', 0.16);
        });
        else this.at('jumpExit', e.pos, 2600, (o, g) => {
          this.boom(o, g * 0.7, 0.9);
          this.whoosh(o, g, 1.4, 3200, 220, 0.4);
        });
        break;
      case 'wave':
        if (e.boss || e.raid) this.chime([147, 139, 147, 139, 98], 0.26, 0.15, 'sawtooth');
        else this.chime([196, 196, 262], 0.22, 0.12, 'sawtooth');
        break;
      case 'bounty':
        this.chime([523, 659, 784, 1046], 0.1, 0.08, 'triangle');
        break;
      case 'end':
        this.chime(e.winner === 0 ? [262, 330, 392, 523, 659] : [330, 311, 262, 196], 0.24, 0.13, 'triangle');
        break;
    }
  }

  ui(s: UiSound): void {
    if (!this.ctx || this.muted) return;
    switch (s) {
      case 'select': this.chime([1046, 1568], 0.035, 0.05); break;
      case 'order': this.chime([659, 988], 0.055, 0.06, 'triangle'); break;
      case 'attack': this.chime([587, 440, 587], 0.05, 0.07, 'sawtooth'); break;
      case 'error': this.chime([196, 165], 0.09, 0.08, 'square'); break;
      case 'queue': this.chime([523, 784], 0.05, 0.06); break;
      case 'sensor': this.chime([1318, 988, 1318, 1760], 0.07, 0.045); break;
      case 'pause': this.chime([440, 330], 0.08, 0.07, 'triangle'); break;
    }
  }

  // ---- Voices -------------------------------------------------------------------------------------------------------

  /** Places a voice in space: quieter and duller with distance, panned to its side of the screen. */
  private at(kind: string, p: { x: number; y: number; z: number }, reach: number, play: (out: AudioNode, gain: number) => void): void {
    const ctx = this.ctx!;
    const now = ctx.currentTime;
    if (this.voices >= MAX_VOICES || now - (this.last[kind] ?? -9) < (GAP[kind] ?? 0.05)) return;
    const dx = p.x - this.listener.x;
    const dy = p.y - this.listener.y;
    const dz = p.z - this.listener.z;
    const d = Math.hypot(dx, dy, dz);
    const gain = 1 / (1 + (d / reach) ** 2);
    if (gain < 0.035) return;
    this.last[kind] = now;
    const pan = ctx.createStereoPanner();
    pan.pan.value = Math.max(-0.85, Math.min(0.85, (dx * this.listener.rx + dz * this.listener.rz) / (d + 120)));
    const muffle = ctx.createBiquadFilter();
    muffle.type = 'lowpass';
    muffle.frequency.value = 300 + 13000 * gain * gain;
    pan.connect(muffle);
    muffle.connect(this.sfx);
    muffle.connect(this.reverb);
    play(pan, gain);
  }

  private env(out: AudioNode, peak: number, attack: number, length: number): GainNode {
    const g = this.ctx!.createGain();
    const t = this.ctx!.currentTime;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(Math.max(0.0002, peak), t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + length);
    g.connect(out);
    return g;
  }

  private run(src: AudioScheduledSourceNode, length: number, delay = 0): void {
    const t = this.ctx!.currentTime + delay;
    this.voices++;
    src.onended = () => {
      this.voices--;
      src.disconnect();
    };
    src.start(t);
    src.stop(t + length);
  }

  private tone(out: AudioNode, type: OscillatorType, from: number, to: number, length: number): void {
    const o = this.ctx!.createOscillator();
    const t = this.ctx!.currentTime;
    o.type = type;
    o.frequency.setValueAtTime(from, t);
    o.frequency.exponentialRampToValueAtTime(to, t + length);
    o.connect(out);
    this.run(o, length);
  }

  private hiss(out: AudioNode, type: BiquadFilterType, from: number, to: number, length: number, q = 0.9): void {
    const ctx = this.ctx!;
    const s = ctx.createBufferSource();
    s.buffer = this.noise;
    s.loop = true;
    s.loopStart = Math.random();
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.Q.value = q;
    f.frequency.setValueAtTime(from, ctx.currentTime);
    f.frequency.exponentialRampToValueAtTime(to, ctx.currentTime + length);
    s.connect(f).connect(out);
    this.run(s, length);
  }

  private zap(out: AudioNode, g: number, length: number, from: number, to: number, type: OscillatorType, level: number): void {
    this.tone(this.env(out, level * g, 0.004, length), type, from, to, length);
  }

  private thump(out: AudioNode, g: number, length: number, freq: number, type: BiquadFilterType, level: number): void {
    this.hiss(this.env(out, level * g, 0.003, length), type, freq, freq * 0.45, length);
  }

  private whoosh(out: AudioNode, g: number, length: number, from: number, to: number, level: number): void {
    this.hiss(this.env(out, level * g, 0.12, length), 'bandpass', from, to, length, 1.6);
  }

  private ionCharge(out: AudioNode, g: number): void {
    const a = this.env(out, 0.2 * g, 1.75, 1.95);
    this.tone(a, 'sawtooth', 48, 220, 1.9);
    this.tone(this.env(out, 0.07 * g, 1.7, 1.9), 'sine', 320, 2400, 1.9);
    this.hiss(this.env(out, 0.1 * g, 1.7, 1.9), 'bandpass', 200, 2600, 1.9, 3);
  }

  private ionRoar(out: AudioNode, g: number): void {
    const a = this.env(out, 0.42 * g, 0.03, 2.9);
    this.tone(a, 'sawtooth', 92, 52, 2.8);
    this.tone(a, 'sawtooth', 93.6, 50, 2.8);
    this.tone(this.env(out, 0.5 * g, 0.02, 2.6), 'sine', 58, 34, 2.6);
    this.hiss(this.env(out, 0.34 * g, 0.03, 2.8), 'bandpass', 1500, 380, 2.8, 0.7);
  }

  private boom(out: AudioNode, g: number, size: number): void {
    const l = 1.6 * size;
    this.tone(this.env(out, 0.85 * g, 0.012, l), 'sine', 88, 24, l);
    this.hiss(this.env(out, 0.75 * g, 0.008, l), 'lowpass', 900, 55, l);
    this.hiss(this.env(out, 0.3 * g, 0.3, l * 1.3), 'lowpass', 220, 40, l * 1.3);
  }

  private chime(notes: readonly number[], step: number, level: number, type: OscillatorType = 'sine'): void {
    const ctx = this.ctx!;
    notes.forEach((f, i) => {
      const t = ctx.currentTime + i * step;
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = type;
      o.frequency.value = f;
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(level, t + 0.006);
      g.gain.exponentialRampToValueAtTime(0.0001, t + step * 2.6);
      o.connect(g);
      g.connect(this.sfx);
      g.connect(this.reverb);
      this.run(o, step * 2.7, i * step);
    });
  }

  /** The command deck: detuned drones, slow air, and a pad that drifts through four chords. */
  private hum(): void {
    const ctx = this.ctx!;
    const bus = ctx.createGain();
    bus.gain.value = 0;
    bus.gain.linearRampToValueAtTime(0.16, ctx.currentTime + 5);
    bus.connect(this.master);
    for (const [f, g] of [[41.2, 0.5], [41.5, 0.5], [61.9, 0.22], [82.6, 0.12]]) {
      const o = ctx.createOscillator();
      const a = ctx.createGain();
      o.frequency.value = f;
      a.gain.value = g;
      o.connect(a).connect(bus);
      o.start();
    }
    const air = ctx.createBufferSource();
    air.buffer = this.noise;
    air.loop = true;
    const f = ctx.createBiquadFilter();
    f.type = 'bandpass';
    f.frequency.value = 240;
    f.Q.value = 0.8;
    const lfo = ctx.createOscillator();
    const depth = ctx.createGain();
    lfo.frequency.value = 0.07;
    depth.gain.value = 130;
    lfo.connect(depth).connect(f.frequency);
    const ag = ctx.createGain();
    ag.gain.value = 0.16;
    air.connect(f).connect(ag).connect(bus);
    air.start();
    lfo.start();

    const pad = ctx.createGain();
    pad.gain.value = 0.13;
    const warm = ctx.createBiquadFilter();
    warm.type = 'lowpass';
    warm.frequency.value = 760;
    pad.connect(warm);
    warm.connect(bus);
    warm.connect(this.reverb);
    const chords = [[82.4, 123.5, 196, 246.9], [65.4, 130.8, 196, 293.7], [73.4, 110, 174.6, 261.6], [61.7, 123.5, 185, 293.7]];
    const oscs = chords[0].map((n, i) => {
      const o = ctx.createOscillator();
      o.type = 'triangle';
      o.frequency.value = n;
      o.detune.value = (i - 1.5) * 4;
      o.connect(pad);
      o.start();
      return o;
    });
    let k = 0;
    window.setInterval(() => {
      k = (k + 1) % chords.length;
      oscs.forEach((o, i) => o.frequency.setTargetAtTime(chords[k][i], ctx.currentTime, 1.6));
    }, 14000);
  }

  private impulse(seconds: number): AudioBuffer {
    const ctx = this.ctx!;
    const n = Math.floor(ctx.sampleRate * seconds);
    const b = ctx.createBuffer(2, n, ctx.sampleRate);
    for (let c = 0; c < 2; c++) {
      const d = b.getChannelData(c);
      let low = 0;
      for (let i = 0; i < n; i++) {
        // One-pole low-pass: a dark tail, as if heard through a hull.
        low += ((Math.random() * 2 - 1) - low) * 0.22;
        d[i] = low * (1 - i / n) ** 3.2;
      }
    }
    return b;
  }
}
