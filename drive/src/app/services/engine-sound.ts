import { ENGINE } from './drive.util';
import type { EngineTone } from './drive.util';

/**
 * The siren a pursuit brings with it.
 *
 * Synthesized for the same reason the engine is — the page ships no audio file
 * — and a wail is one square wave whose pitch a slow oscillator sways. It fades
 * IN over the first moments of a pursuit rather than arriving at full volume
 * behind somebody who has just been overtaken, which is what a cruiser closing
 * from behind actually sounds like.
 */
export const SIREN = {
  /** The wail's own pitch, and how far one cycle swings it. */
  wailHz: 720,
  swingHz: 240,
  /** One sway every two seconds: the rise and fall of a car coming up behind. */
  lfoHz: 0.5,
  /** An amplitude beside the engine's ceiling of 0.35, so it is heard over the road. */
  gain: 0.18,
  /** How long the wail takes to become audible… */
  fadeSec: 0.6,
  /** …and how quickly it goes, because a stop is over the moment it happens. */
  offSec: 0.3,
} as const;

/**
 * The drive's engine and brake, synthesized with WebAudio.
 *
 * There is no audio file anywhere in this app, and a street should not download
 * one to make a noise: two oscillators through a lowpass are an engine and a
 * looped noise burst through a bandpass is a brake. The class owns the whole
 * graph, so a page that never drives creates nothing and a page that leaves
 * closes the context.
 *
 * Two rules it exists to keep:
 * - **A context is created inside a user gesture.** A drive starts from a
 *   press, so `enable()` is called from there; browsers refuse to start audio
 *   otherwise, and a suspended context is silent with no error.
 * - **The graph outlives a frame.** Building nodes per frame would crackle and
 *   leak, so `update()` only moves gains and frequencies with
 *   `setTargetAtTime`, which is also what stops a sudden pitch jump reading as
 *   a click.
 */
export class EngineSound {
  private ctx: AudioContext | null = null;
  private engineGain: GainNode | null = null;
  private brakeGain: GainNode | null = null;
  private osc: OscillatorNode | null = null;
  private sub: OscillatorNode | null = null;
  private brakeSource: AudioBufferSourceNode | null = null;
  private sirenGain: GainNode | null = null;
  private sirenOsc: OscillatorNode | null = null;
  private sirenLfo: OscillatorNode | null = null;
  /** Whether the wail is wanted NOW, so a frame cannot re-schedule a fade. */
  private sirenWanted = false;
  /** A browser with no WebAudio, or a refused context: never try again. */
  private unavailable = false;
  private disposed = false;

  /**
   * Build the graph and un-suspend it, or resume one that a tab hid.
   *
   * Safe to call on every press and every frame: the first call builds, later
   * ones resume, and a browser that cannot do this is remembered rather than
   * retried.
   */
  enable(): void {
    if (this.disposed) {
      return;
    }
    if (this.ctx) {
      if (this.ctx.state === 'suspended') {
        void this.ctx.resume();
      }
      return;
    }
    if (this.unavailable) {
      return;
    }
    const Ctor =
      typeof window === 'undefined'
        ? undefined
        : (window.AudioContext ??
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext);
    if (!Ctor) {
      this.unavailable = true;
      return;
    }
    try {
      const ctx = new Ctor();
      const engine = ctx.createGain();
      engine.gain.value = 0;
      engine.connect(ctx.destination);
      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = 760;
      filter.Q.value = 2.5;
      filter.connect(engine);
      const osc = ctx.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.value = ENGINE.idleHz;
      osc.connect(filter);
      osc.start();
      // A square an octave down is the body under the sawtooth; one oscillator
      // alone reads as a motor whine rather than an engine.
      const sub = ctx.createOscillator();
      sub.type = 'square';
      sub.frequency.value = ENGINE.idleHz / 2;
      sub.connect(filter);
      sub.start();

      const brake = ctx.createGain();
      brake.gain.value = 0;
      brake.connect(ctx.destination);
      const band = ctx.createBiquadFilter();
      band.type = 'bandpass';
      band.frequency.value = 2200;
      band.Q.value = 1.1;
      band.connect(brake);
      const source = ctx.createBufferSource();
      source.buffer = noiseBuffer(ctx);
      source.loop = true;
      source.connect(band);
      source.start();

      // The siren: a square wail through a lowpass, its pitch swayed by one
      // slow sine oscillator. Silent until `siren(true)`, and it stays in the
      // graph for the life of the context — building it per pursuit would
      // crackle on the first press and leak one node per chase.
      const siren = ctx.createGain();
      siren.gain.value = 0;
      siren.connect(ctx.destination);
      const sirenFilter = ctx.createBiquadFilter();
      sirenFilter.type = 'lowpass';
      sirenFilter.frequency.value = 2400;
      sirenFilter.Q.value = 0.8;
      sirenFilter.connect(siren);
      const wail = ctx.createOscillator();
      wail.type = 'square';
      wail.frequency.value = SIREN.wailHz;
      wail.connect(sirenFilter);
      const lfo = ctx.createOscillator();
      lfo.type = 'sine';
      lfo.frequency.value = SIREN.lfoHz;
      const swing = ctx.createGain();
      swing.gain.value = SIREN.swingHz;
      lfo.connect(swing);
      swing.connect(wail.frequency);
      wail.start();
      lfo.start();

      this.ctx = ctx;
      this.engineGain = engine;
      this.brakeGain = brake;
      this.osc = osc;
      this.sub = sub;
      this.brakeSource = source;
      this.sirenGain = siren;
      this.sirenOsc = wail;
      this.sirenLfo = lfo;
      this.sirenWanted = false;
      void ctx.resume();
    } catch {
      this.unavailable = true;
    }
  }

  /** Move the pitch and the two gains toward what the car is doing now. */
  update(tone: EngineTone): void {
    const ctx = this.ctx;
    if (!ctx) {
      return;
    }
    const at = ctx.currentTime;
    const freq = Number.isFinite(tone.freqHz) ? tone.freqHz : ENGINE.idleHz;
    this.osc?.frequency.setTargetAtTime(freq, at, 0.05);
    this.sub?.frequency.setTargetAtTime(freq / 2, at, 0.05);
    this.engineGain?.gain.setTargetAtTime(clampGain(tone.gain), at, 0.08);
    this.brakeGain?.gain.setTargetAtTime(clampGain(tone.brakeGain), at, 0.05);
  }

  /**
   * Bring the wail up, or take it away.
   *
   * Called every frame from the drive's own sound tick, so the wanted state is
   * remembered: scheduling the same ramp sixty times a second is a graph doing
   * nothing for a car that has not moved.
   */
  siren(on: boolean): void {
    const ctx = this.ctx;
    if (!ctx) {
      return;
    }
    const want = !!on;
    if (want === this.sirenWanted) {
      return;
    }
    this.sirenWanted = want;
    this.sirenGain?.gain.setTargetAtTime(
      want ? SIREN.gain : 0,
      ctx.currentTime,
      want ? SIREN.fadeSec : SIREN.offSec,
    );
  }

  /**
   * A paintball bursting, or one bursting on THIS car.
   *
   * Synthesized for the same reason the engine is: the page ships no audio file.
   * A splat is a short band of noise whose centre falls fast — paint hitting a
   * panel, not a tone — and being tagged drops it lower and holds it longer,
   * because that is the one a driver has to hear over their own engine.
   */
  splat(kind: 'hit' | 'tagged' = 'hit'): void {
    if (kind === 'tagged') {
      this.burst(920, 260, 0.26, 0.3);
      return;
    }
    this.burst(2100, 620, 0.16, 0.24);
  }

  /**
   * A paintball leaving the barrel: a short, bright pop.
   *
   * Nothing else on this page fires, so the trigger had no sound of its own and
   * a press was silent until something was hit — the one moment a driver needs
   * to know the shot went out. A bright pop over a low thump, both short enough
   * that a held trigger's cooldown reads as a rhythm rather than a drone.
   */
  shot(): void {
    this.burst(2400, 900, 0.07, 0.16);
    this.burst(520, 190, 0.09, 0.12);
  }

  /** A car wrecked: the thud first, then the glass over it. */
  wreck(): void {
    this.burst(180, 52, 0.55, 0.34);
    this.burst(2600, 900, 0.3, 0.16);
  }

  /**
   * One noise burst with a falling centre frequency.
   *
   * A fresh buffer source per call, stopped when it is done: a splat happens a
   * few times a second at most, and a permanent node per possible sound would
   * be a graph doing nothing for the rest of the drive.
   */
  private burst(startHz: number, endHz: number, seconds: number, peak: number): void {
    const ctx = this.ctx;
    if (!ctx || this.disposed) {
      return;
    }
    try {
      const at = ctx.currentTime;
      const source = ctx.createBufferSource();
      source.buffer = noiseBuffer(ctx);
      const band = ctx.createBiquadFilter();
      band.type = 'bandpass';
      band.Q.value = 1.3;
      band.frequency.setValueAtTime(Math.max(40, startHz), at);
      band.frequency.exponentialRampToValueAtTime(Math.max(40, endHz), at + seconds);
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.linearRampToValueAtTime(clampGain(peak), at + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + seconds);
      source.connect(band);
      band.connect(gain);
      gain.connect(ctx.destination);
      source.start(at);
      source.stop(at + seconds + 0.02);
    } catch {
      // A closed context: the drive is over, and this sound is not worth a throw.
    }
  }

  /** Stop without tearing the graph down: a stopped drive can start again. */
  silence(): void {
    const ctx = this.ctx;
    if (!ctx) {
      return;
    }
    const at = ctx.currentTime;
    this.engineGain?.gain.setTargetAtTime(0, at, 0.04);
    this.brakeGain?.gain.setTargetAtTime(0, at, 0.04);
    this.sirenGain?.gain.setTargetAtTime(0, at, 0.04);
    // Forgetting the wanted state matters: a siren asked for again while the
    // graph is at zero must ramp UP, not be told it is already where it is.
    this.sirenWanted = false;
  }

  /** Leave the page: close the context, which is what releases the device. */
  dispose(): void {
    this.disposed = true;
    try {
      this.osc?.stop();
      this.sub?.stop();
      this.brakeSource?.stop();
      this.sirenOsc?.stop();
      this.sirenLfo?.stop();
    } catch {
      // Already stopped by the context closing.
    }
    const ctx = this.ctx;
    this.ctx = null;
    this.engineGain = null;
    this.brakeGain = null;
    this.osc = null;
    this.sub = null;
    this.brakeSource = null;
    this.sirenGain = null;
    this.sirenOsc = null;
    this.sirenLfo = null;
    this.sirenWanted = false;
    try {
      void ctx?.close();
    } catch {
      // Nothing to release.
    }
  }
}

/** A gain is an amplitude: anything outside 0–1 is a bug, not a louder car. */
function clampGain(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

/** Half a second of white noise is enough for a loop a listener cannot hear. */
function noiseBuffer(ctx: AudioContext): AudioBuffer {
  const length = Math.max(1, Math.floor(ctx.sampleRate * 0.5));
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let index = 0; index < length; index += 1) {
    data[index] = Math.random() * 2 - 1;
  }
  return buffer;
}
