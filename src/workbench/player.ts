/**
 * The workbench's two sides on one audio clock: the reference (the record's bars, cut from the
 * mix or a stem on the task's per-bar grid) and ours (the same bars through the engine's
 * instruments). They loop together; A/B switches on the bar line, "both" plays the reference left
 * and ours right. Slowed down, the reference is time-stretched with its pitch kept and the engine
 * plays the same bars that much slower, so both stay on the grid. Nothing is built or played
 * until play() (the Play button).
 */
import * as Tone from "tone";
import { MELODIC_TRACKS, type BarEvents } from "../arranger";
import type { Song } from "../composer";
import { autoVolumes, Instruments, TRACKS, type Track } from "../instruments";
import { songSound } from "../profile";
import { scheduleBar } from "../schedule";
import { slicePcm, stretch, type Pcm } from "./audio";
import type { WorkbenchTask } from "./types";

export type Side = "ref" | "ours" | "both";

/** How far ahead bars are scheduled (s), and how often the scheduler looks. */
const AHEAD = 0.3;
const TICK_MS = 25;

export interface PlayerHooks {
  /** Task bar `bar` (0-based) of ours, from the edits as they are now. */
  bar(bar: number): BarEvents;
  /** A bar starts being heard (0-based task bar), at `time` on the audio clock. */
  onBar?(bar: number): void;
  onState?(playing: boolean): void;
}

export class BenchPlayer {
  side: Side = "ref";
  /** dB per side. */
  refLevel = 0;
  oursLevel = 0;
  /** Playback speed, 0.5–1. */
  rate = 1;
  /** Task bars looped, inclusive (0-based). */
  loop: [number, number];
  private inst: Instruments | null = null;
  private building: Promise<Instruments> | null = null;
  private ref: {
    gain: GainNode;
    pan: StereoPannerNode;
    input: AudioNode;
    source: AudioBufferSourceNode | null;
  } | null = null;
  private ours: { gain: GainNode; pan: StereoPannerNode } | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** The next bar to schedule and when; the loop's start time and period. */
  private next = { bar: 0, pass: 0, time: 0 };
  private cycle = { start: 0, period: 0 };
  /** Bar lines already scheduled (time → task bar), for the UI and for A/B on the bar line. */
  private lines: { time: number; bar: number }[] = [];
  private uiTimers: ReturnType<typeof setTimeout>[] = [];
  private stretched = new Map<string, AudioBuffer>();
  private meter: AnalyserNode | null = null;
  private sideTaps: { ref: AnalyserNode; ours: AnalyserNode } | null = null;

  constructor(
    private readonly task: WorkbenchTask,
    private readonly hooks: PlayerHooks,
    /** Silent output: everything plays into a zero gain (the meter still reads it). */
    private readonly muted = false,
  ) {
    this.loop = [0, task.bars - 1];
  }

  get playing(): boolean {
    return this.timer !== null;
  }

  get instruments(): Instruments | null {
    return this.inst;
  }

  /** Builds the instruments and loads the kits (once), in Tone's context. */
  private async build(sound: Song): Promise<Instruments> {
    if (this.inst) return this.inst;
    this.building ??= (async () => {
      const inst = Instruments.create();
      await inst.ready;
      await inst.drums.loadAll();
      const ctx = Tone.getContext().rawContext as unknown as AudioContext;
      // Ours: after Tone's whole master chain, a level and a pan of its own.
      const oursPan = ctx.createStereoPanner();
      const oursGain = ctx.createGain();
      // Muted (?mute, for Claude's checks): a zero gain last on both sides, with a meter before it.
      const out = ctx.createGain();
      out.gain.value = this.muted ? 0 : 1;
      out.connect(ctx.destination);
      this.meter = ctx.createAnalyser();
      this.meter.fftSize = 2048;
      // Each side's own tap, to check how they line up (taps()).
      const tap = () => {
        const a = ctx.createAnalyser();
        a.fftSize = 32768;
        return a;
      };
      this.sideTaps = { ref: tap(), ours: tap() };
      oursGain.connect(this.sideTaps.ours);
      Tone.getDestination().chain(oursPan, oursGain, this.meter, out);
      this.ours = { gain: oursGain, pan: oursPan };
      // The reference: through the same lookahead and oversampling delays as ours (two
      // compressors and a 2× oversampled shaper on the master, all set to change nothing), so
      // the two line up to the sample.
      const comp = () => {
        const c = ctx.createDynamicsCompressor();
        c.threshold.value = 0;
        c.ratio.value = 1;
        c.knee.value = 0;
        return c;
      };
      const shaper = ctx.createWaveShaper();
      shaper.curve = new Float32Array([-1, 1]);
      shaper.oversample = "2x";
      const c1 = comp();
      const c2 = comp();
      const gain = ctx.createGain();
      const pan = ctx.createStereoPanner();
      gain.connect(this.sideTaps.ref);
      c1.connect(c2).connect(shaper).connect(gain).connect(pan).connect(this.meter).connect(out);
      this.ref = { gain, pan, input: c1, source: null };
      this.inst = inst;
      return inst;
    })();
    const inst = await this.building;
    this.applySound(inst, sound);
    return inst;
  }

  /** The sound of `song` onto the instruments, as the engine's applySong does. */
  applySound(inst: Instruments, song: Song): void {
    const sound = songSound(song);
    inst.drums.use(song.kit);
    inst.setBassTone(sound.bassTone);
    inst.setLeadTone(sound.leadTone);
    inst.setSnareGate(sound.drums.gatedSnare);
    inst.drums.setKickWeight(sound.drums.kickWeight ?? 0);
    inst.setVoices(sound.voices);
    inst.setActiveTracks(new Set(TRACKS));
    const volumes = autoVolumes(sound.mix);
    for (const t of TRACKS) inst.channels[t].volume.value = volumes[t];
  }

  setMuted(track: Track, muted: boolean): void {
    if (this.inst) this.inst.channels[track].mute = muted;
  }

  setSoloed(track: Track, soloed: boolean): void {
    if (this.inst) this.inst.channels[track].solo = soloed;
  }

  /**
   * Starts looping: `pcm` is the reference source's audio from the task's first bar line to its
   * last (frame 0 = bar 0), `sound` the song whose sound ours plays with.
   */
  async play(pcm: Pcm, sound: Song, sourceId: string): Promise<void> {
    await Tone.start();
    const inst = await this.build(sound);
    this.stop();
    const ctx = Tone.getContext().rawContext as unknown as AudioContext;
    const ref = this.ref;
    if (!ref) return;
    const [from, to] = this.loop;
    const t0 = this.task.barStarts[0] ?? 0;
    const at = (bar: number) =>
      Math.round(((this.task.barStarts[bar] ?? t0) - t0) * pcm.sampleRate);
    const key = `${sourceId}|${from}|${to}|${this.rate}`;
    let buffer = this.stretched.get(key);
    if (!buffer) {
      const cut = stretch(slicePcm(pcm, at(from), at(to + 1)), this.rate);
      buffer = ctx.createBuffer(cut.channels.length, cut.channels[0]?.length ?? 1, cut.sampleRate);
      cut.channels.forEach((c, i) => buffer!.copyToChannel(c, i));
      this.stretched.set(key, buffer);
    }
    inst.setTempo(this.bpm());
    const start = ctx.currentTime + 0.15;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    source.connect(ref.input);
    source.start(start);
    ref.source = source;
    this.cycle = { start, period: buffer.length / buffer.sampleRate };
    this.next = { bar: from, pass: 0, time: start };
    this.lines = [];
    this.applySide(start);
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.tick();
    this.hooks.onState?.(true);
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    for (const t of this.uiTimers) clearTimeout(t);
    this.uiTimers = [];
    const ctx = Tone.getContext().rawContext as unknown as AudioContext;
    const now = ctx.currentTime;
    if (this.ref?.source) {
      this.ref.source.stop(now + 0.02);
      this.ref.source = null;
    }
    if (this.ours) {
      // Notes already scheduled into the look-ahead would still sound: silence ours instead.
      this.ours.gain.gain.cancelScheduledValues(now);
      this.ours.gain.gain.setTargetAtTime(0, now, 0.01);
    }
    this.inst?.releaseAll(now);
    this.lines = [];
    this.hooks.onState?.(false);
  }

  /** Switches the side heard: on the next bar line while playing. */
  setSide(side: Side): void {
    this.side = side;
    if (this.playing) this.applySide(this.nextLine());
    else this.applySide(0);
  }

  /** The levels and pans now (a level change doesn't wait for the bar line). */
  setLevels(ref: number, ours: number): void {
    this.refLevel = ref;
    this.oursLevel = ours;
    const ctx = Tone.getContext().rawContext as unknown as AudioContext;
    this.applySide(this.playing ? ctx.currentTime : 0);
  }

  /** The tempo ours plays at: the task's mean bar, slowed down. */
  bpm(): number {
    const first = this.task.barStarts[0] ?? 0;
    const last = this.task.barStarts[this.task.bars] ?? first + 2;
    return (240 / ((last - first) / this.task.bars)) * this.rate;
  }

  private nextLine(): number {
    const ctx = Tone.getContext().rawContext as unknown as AudioContext;
    const now = ctx.currentTime;
    return this.lines.find((l) => l.time > now + 0.01)?.time ?? this.next.time;
  }

  private applySide(time: number): void {
    if (!this.ref || !this.ours) return;
    const ctx = Tone.getContext().rawContext as unknown as AudioContext;
    const t = Math.max(time, ctx.currentTime);
    const db = (v: number) => Math.pow(10, v / 20);
    const refOn = this.side !== "ours";
    const oursOn = this.side !== "ref";
    const both = this.side === "both";
    for (const [param, value] of [
      [this.ref.gain.gain, refOn ? db(this.refLevel) : 0],
      [this.ours.gain.gain, oursOn ? db(this.oursLevel) : 0],
      [this.ref.pan.pan, both ? -1 : 0],
      [this.ours.pan.pan, both ? 1 : 0],
    ] as const) {
      param.cancelScheduledValues(t);
      param.setValueAtTime(value, t);
    }
  }

  /** Schedules ours bar by bar into the look-ahead, on the task's own (stretched) bar lines. */
  private tick(): void {
    const inst = this.inst;
    if (!inst) return;
    const ctx = Tone.getContext().rawContext as unknown as AudioContext;
    const [from, to] = this.loop;
    const starts = this.task.barStarts;
    while (this.next.time < ctx.currentTime + AHEAD) {
      const { bar, pass, time } = this.next;
      const length = ((starts[bar + 1] ?? 0) - (starts[bar] ?? 0)) / this.rate;
      const ev = this.hooks.bar(bar);
      scheduleBar(inst, ev, time, 240 / length);
      this.lines.push({ time, bar });
      this.lines = this.lines.filter((l) => l.time > ctx.currentTime - 1);
      const delay = Math.max(0, (time - ctx.currentTime) * 1000);
      this.uiTimers.push(setTimeout(() => this.hooks.onBar?.(bar), delay));
      if (this.uiTimers.length > 64) this.uiTimers.splice(0, 32);
      const next = bar < to ? { bar: bar + 1, pass } : { bar: from, pass: pass + 1 };
      this.next = { ...next, time: this.barTime(next.bar, next.pass) };
    }
  }

  /** When task bar `bar` starts in pass `pass` of the loop. */
  private barTime(bar: number, pass: number): number {
    const starts = this.task.barStarts;
    const s0 = starts[this.loop[0]] ?? 0;
    return this.cycle.start + pass * this.cycle.period + ((starts[bar] ?? s0) - s0) / this.rate;
  }

  /** The output's level before the mute (dBFS peak over the last 2048 samples). */
  level(): number {
    if (!this.meter) return -Infinity;
    const data = new Float32Array(this.meter.fftSize);
    this.meter.getFloatTimeDomainData(data);
    let peak = 0;
    for (const v of data) peak = Math.max(peak, Math.abs(v));
    return 20 * Math.log10(peak);
  }

  /** The last 32768 samples of each side at the same moment (mono, before the pan), and the
   * sample rate: for checking that ours sits on the record's grid. */
  taps(): { ref: Float32Array; ours: Float32Array; sampleRate: number } | null {
    if (!this.sideTaps) return null;
    const ref = new Float32Array(this.sideTaps.ref.fftSize);
    const ours = new Float32Array(this.sideTaps.ours.fftSize);
    this.sideTaps.ref.getFloatTimeDomainData(ref);
    this.sideTaps.ours.getFloatTimeDomainData(ours);
    return { ref, ours, sampleRate: this.sideTaps.ref.context.sampleRate };
  }

  /** Where the playhead is: task bar and 16th (fractional), or null when stopped. */
  position(): { bar: number; step: number } | null {
    if (!this.playing) return null;
    const ctx = Tone.getContext().rawContext as unknown as AudioContext;
    const now = ctx.currentTime;
    const line = [...this.lines].reverse().find((l) => l.time <= now);
    if (!line) return null;
    const starts = this.task.barStarts;
    const length = ((starts[line.bar + 1] ?? 0) - (starts[line.bar] ?? 0)) / this.rate;
    return { bar: line.bar, step: Math.min(15.99, ((now - line.time) / length) * 16) };
  }
}

/** Every melodic track a task's parts use, and drums when they have hits. */
export function tracksOf(events: readonly BarEvents[]): Track[] {
  const used = new Set<Track>();
  for (const ev of events) {
    if (ev.drums.length) used.add("drums");
    for (const t of MELODIC_TRACKS) {
      if (ev.notes[t].length) used.add(t === "leadOct" ? "lead" : (t as Track));
    }
  }
  return TRACKS.filter((t) => used.has(t));
}
