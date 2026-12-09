/**
 * Plays songs forever: once per bar, asks the arranger for that bar's events, and hands them to the
 * synths a 16th at a time on the Tone.js clock (so an instant switch has nothing left to cancel
 * beyond the clock's look-ahead). When a song ends, composes the next one from a seed derived from
 * the last.
 *
 * Or, in render-ahead mode (ahead.ts), renders the music offline ahead of the speaker and plays the
 * rendered audio, pausing to let the render catch up rather than breaking up. The engine plans what
 * plays (`planFrom`): a song's body, then the transition into the next song. Creator mode and
 * section loops play live (recording needs the live synths).
 */
import { AudioContext as StandardAudioContext } from "standardized-audio-context";
import * as Tone from "tone";
import { AHEAD_SUPPORTED, AheadPlayer, type Deck, type Piece, type RenderMix } from "./ahead";
import { arrangeBar, MELODIC_TRACKS, type BarEvents } from "./arranger";
import { loadSampleKits, type SampleReport } from "./drums";
import type { PartBlends, RefWeights } from "./profile";
import type { GenreId } from "./genres";
import { songSound } from "./profile";
import { scheduleStep } from "./schedule";
import { endFadeStart } from "./sleep";
import {
  compose,
  type ChordsMode,
  type ImportedTracks,
  type KitName,
  type LengthRange,
  type Song,
} from "./composer";
import {
  autoTransition,
  compatibleKeys,
  handoff,
  hookBars,
  pickTrick,
  pitchShift,
  shiftedArrange,
  TRANSITION_LABELS,
  type Trick,
  type TrickId,
  glideShape,
  incomingArrange,
  INTRO_BARS,
  MIX_NEXT_INTRO_BARS,
  mixNextSwap,
  keyBefore,
  morphArrange,
  morphSound,
  MORPH_BARS,
  nextKey,
  nextTempo,
  outgoingBars,
  swapBar,
  PAD_FADE_BARS,
  TAIL_BARS,
  type TransitionStyle,
} from "./dj";
import type { ReferenceId } from "./references";
import { newSongId, type Creation, type SongSpec } from "./spec";
import { autoVolumes, Instruments, type LeadPatch, type Track } from "./instruments";
import { LATENCY, LITE, LITE_SAMPLE_RATE } from "./quality";
import { createRng } from "./rng";
import { TempoMap, type TempoShape } from "./tempo";
import type { Key } from "./theory";
import { followingSeed, type NextPick, type UpNextWhen } from "./upnext";

export interface EngineSettings {
  /** The genre generated songs come from (genres.ts), or "auto": one per song. Originals and
   * creations keep their own. */
  genre: GenreId | "auto";
  /** The genre's references' weights (genres.ts); null = a random point of its polygon per song. */
  weights: readonly number[] | null;
  /** A blend across genres (profile.ts), overriding `genre` and `weights`; null: none. */
  blend: RefWeights | null;
  /** With no `blend`: a random point of these references' polygon per song (an open blend on
   * auto); null: none. */
  blendRefs: readonly ReferenceId[] | null;
  /** Per-part blends over the song's (profile.ts); null: every part plays the song's blend. */
  parts: Partial<PartBlends> | null;
  /** null = pick per song. */
  key: Key | null;
  /** null = pick per song. */
  bpm: number | null;
  kit: KitName | "auto";
  /** How generated songs pick their chords, from the next one composed (a change also recomposes
   * the playing generated song, as the other settings do). */
  chords: ChordsMode;
  /** How long generated songs run, and where the DJ mixes out (seconds); null: as they come. */
  length: LengthRange | null;
}

export interface EngineEvents {
  onBar?: (events: BarEvents, song: Song) => void;
  onSong?: (song: Song) => void;
  onStateChange?: (playing: boolean) => void;
  /** A switch is waiting for the next bar line (the bar it will play), or no longer is (null). */
  onCue?: (bar: number | null) => void;
  /** Render-ahead playback paused to let the render catch up, or went on again. */
  onBuffering?: (buffering: boolean) => void;
  /** DJ mode: a transition into `next` is being heard (`label` names it), or is over (null). */
  onMix?: (mix: { label: string; next: Song } | null) => void;
  /** The sleep timer's fade ended in a pause (fadeOut, or the end of a song set to end). */
  onSlept?: () => void;
}

/** The mixer: faders set by hand (the others follow each song's own mix), mutes, solos, master. */
export interface EngineMix {
  manual: Partial<Record<Track, number>>;
  muted: readonly Track[];
  soloed: readonly Track[];
  master: number;
}

/** Where a song in the render-ahead plan came from. `serial` tells one playing of a song from the
 * next; a song recomposed in place (a settings change) keeps it. */
interface SongMeta {
  serial: number;
  reference: ReferenceId | null;
  custom: Creation | null;
  /** A song played again as it was (a song from the history or My songs): played once, then the
   * songs go on from it, unlike a creation, which loops. */
  replay?: SongSpec;
  /** DJ mode: the key and tempo the song was composed at (to suit the song before it), kept when
   * it is recomposed; and how its tempo runs (mixed in at the previous song's, gliding to its own). */
  fixed?: { key: Key; bpm: number };
  tempo?: TempoShape;
  /** DJ mode: how the song came in, so its first bars play as they did in the transition after
   * the transition piece (a groove through a beatless start, pitch to match's shift). */
  entry?: TransitionStyle;
  entryShift?: Trick["shift"];
  /** DJ mode: its first bars the outgoing song still played under (the seek bar's start mix). */
  entryBars?: number;
}

/** DJ mode: where a song hands over (the next song's bar 0 starts at its bar `swap`), and the next
 * song. */
interface DjPlan {
  swap: number;
  style: TransitionStyle;
  /** A crossfade's mix-in intro (bars before the swap); Mix next's is short. */
  intro: number;
  /** A crossfade's trick (a morph has none). */
  trick: Trick;
  next: { song: Song; meta: SongMeta };
}

/** What plays after the playing song when it ends on its own, and how it comes in (upnext.ts). */
export interface UpNext {
  song: Song;
  when: UpNextWhen;
}

/** Up next from a DJ plan: its next song, mixed in from the start of the transition (where the
 * seek bar's Mix mark starts). */
function mixesIn(plan: DjPlan): UpNext {
  const window = plan.style === "morph" ? MORPH_BARS : plan.intro;
  const from = Math.max(0, plan.swap - window);
  return { song: plan.next.song, when: { kind: "mix", from, swap: plan.swap } };
}

/** A song's first bars after a DJ transition brought it in, as the transition played them (dj.ts
 * incomingArrange: a groove through a beatless start; pitch to match's shift); nothing for a song
 * that didn't come in through one. */
function entryArrange(song: Song, meta: SongMeta): Pick<Deck<SongMeta>, "arrange"> {
  if (!meta.entry) return {};
  return { arrange: shiftedArrange(song, incomingArrange(song), meta.entryShift) };
}

/** Pause and resume fade over this long (seconds), so neither clicks. */
const PAUSE_FADE_SECONDS = 0.08;
/** The output's level while faded out (dB): inaudible. */
const SILENT_DB = -90;
/** A sleep fade glides down to this level (dB) evenly, then drops to silence at its end: all the
 * way to SILENT_DB, most of the fade would be too quiet to hear. */
const SLEEP_FLOOR_DB = -48;
/** A sleep fade pauses this long before its end (s), so what follows doesn't start. */
const SLEEP_EARLY = 0.03;
/** Rendering ahead, the end of a song set to end pauses as the next bar is heard; this long after
 * its end (s), a timer pauses instead. */
const SLEEP_LATE = 0.25;

/** Bars of the next song in a transition piece: enough for the outgoing song's tails to ring out. */
const HANDOFF_BARS = 2;
/** A change to the mixer re-renders once the faders have been still this long. */
const REMIX_DELAY_MS = 300;

/** Fixed seeds for the originals' generated parts (lead melodies, riffs), so each plays the same. */
const REFERENCE_SEEDS: Record<ReferenceId, number> = {
  "true-faith": 1987,
  "different-story": 1989,
  "you-came": 1988,
  // The records' years, but Get Closer (1984 too) takes 1986 to differ from The Night, and Self
  // Control (1984 too) 1983.
  "the-night": 1984,
  faces: 1985,
  "get-closer": 1986,
  "self-control": 1983,
  // Sandra's years are taken too: 1986 and 1988, then the order on their albums.
  "innocent-love": 19861,
  "heaven-can-wait": 19881,
  "crazy-juliet": 19882,
};

export function nextSeed(seed: number): number {
  return createRng(seed).fork("next-song").int(0, 999_999);
}

export class Engine {
  song: Song;
  instruments: Instruments | null = null;
  /** Where each kit's drum samples came from (drums.ts), once loaded. */
  samples: Record<string, SampleReport> = {};
  private bar = 0;
  private repeatId: number | null = null;
  /** Set while one of the originals plays; cleared when the next generated song starts. */
  private reference: ReferenceId | null = null;
  private leadPatch: LeadPatch = "voice";
  /** Set while a creation (creator mode) plays; it loops until another song is chosen. */
  private custom: Creation | null = null;
  /** Set while a song plays again as it was (SongMeta.replay). */
  private replay: SongSpec | null = null;
  /** Creator mode: the section being edited plays on repeat. */
  private loop: number | null = null;
  /** The last bars scheduled, with their start on the audio clock (for recording). */
  private scheduled: { bar: number; time: number; seconds: number }[] = [];
  /** The bar playing now, handed to the synths a 16th at a time; and which 16th comes next. */
  private current: { ev: BarEvents; sixteenth: number } | null = null;
  private step = 0;
  /** Switches (songs, jumps, skips) happen at once instead of at the next bar line. */
  private instant = false;
  /** Where playback goes at the next bar line, when that isn't simply the next bar. */
  private cue: number | null = null;
  /** Parts loaded from the user's MIDI files, per original (midi.ts). */
  private readonly imported: Partial<Record<ReferenceId, ImportedTracks>> = {};
  private appliedBpm = 0;
  private contextReady = false;
  /** Render-ahead (ahead.ts): asked for, and held off (creator mode plays live). */
  private renderAhead = false;
  private liveOnly = false;
  private bufferSeconds = 20;
  private player: AheadPlayer<SongMeta> | null = null;
  private mix: EngineMix = { manual: {}, muted: [], soloed: [], master: 0 };
  private remixTimer: ReturnType<typeof setTimeout> | null = null;
  /** The playing song's serial (SongMeta), and the last one handed out. */
  private serial = 0;
  private serials = 0;
  /** In render-ahead mode, the piece a cued switch starts. */
  private cuedPiece: Piece<SongMeta> | null = null;
  /** DJ mode: each song plays a while, then mixes into the next (dj.ts). Plays render ahead. */
  private dj = false;
  /** How DJ mode hands over: one style throughout, or auto's pick per transition. */
  private djStyle: TransitionStyle | "auto" = "auto";
  /** The last crossfade's trick, so the next one plays another. */
  private lastTrick: TrickId | null = null;
  /** Dev only (djPreview): the trick to play where it can. */
  private forceTrick: TrickId | null = null;
  /** The playing song's DJ key and tempo, and its tempo's run (SongMeta). */
  private fixed: SongMeta["fixed"];
  private tempo: TempoShape | undefined;
  /** Each song's DJ plan, made once (a re-plan mid-transition plans the same one). */
  private djPlans = new WeakMap<Song, DjPlan>();
  /** The song a transition being heard mixes into. */
  private mixing: Song | null = null;
  /** The playing song's first bars a DJ transition mixed it in over (its serial's, the meta's
   * entryBars). */
  private entered: { serial: number; bars: number } | null = null;
  /** A song plays again when it ends instead of moving on (the DJ doesn't mix out). */
  private repeat = false;
  /** Paused: the audio context is suspended. */
  private suspended = false;
  /** Tells one pause from the next, so a resume during a pause's fade cancels its suspend. */
  private pausing = 0;
  /** The song Mix next brought the transition forward for. */
  private mixNextFor: Song | null = null;
  /** Pick another: the next song's seed for the playing song's serial (upnext.ts). */
  private nextPick: NextPick | null = null;
  /** Rendering ahead without DJ mode: the song planned after each song (by its serial), as
   * planned; forgotten when the timeline is planned again. */
  private followers = new Map<number, Song>();
  /** Up next worked out without planning it (side-effect free), and what it depended on. */
  private peeked: { deps: unknown[]; value: UpNext } | null = null;
  /** "End of this song" (the sleep timer): the song (its serial) plays to its end and pauses
   * there; to its planned swap instead when that transition was already rendered. */
  private ending: { serial: number; atSwap: boolean } | null = null;
  /** A sleep fade under way: silent by `at` (audio clock), and paused there. */
  private fade: { at: number; song: boolean } | null = null;
  /** Tells one sleep fade from the next. */
  private fades = 0;

  constructor(
    private settings: EngineSettings,
    seed: number,
    private readonly events: EngineEvents = {},
    /** The first song's progressions (a `#seed=` link's); later songs follow the settings. */
    chords: ChordsMode = settings.chords,
  ) {
    this.song = this.compose(seed, undefined, undefined, undefined, chords);
  }

  /** Sound is coming out (not stopped, not paused). */
  get playing(): boolean {
    return this.running && !this.suspended;
  }

  /** Paused: the audio clock stands still where it was, to go on from there. */
  get paused(): boolean {
    return this.running && this.suspended;
  }

  /** Live or rendering ahead, paused or not. */
  private get running(): boolean {
    return this.repeatId !== null || this.player !== null;
  }

  /** The spectrum and waveform of what plays, for the visualizer; null when stopped. */
  get analysers(): { fft: Tone.Analyser; waveform: Tone.Analyser } | null {
    if (this.player) return this.player;
    return this.instruments && this.repeatId !== null ? this.instruments : null;
  }

  /** While rendering ahead: seconds rendered ahead of the speaker, and whether it is paused for
   * the render to catch up. Null when playing live or stopped. */
  get aheadStatus(): { seconds: number; buffering: boolean } | null {
    return this.player
      ? { seconds: this.player.ahead(), buffering: this.player.isBuffering }
      : null;
  }

  /** Render the music ahead of the speaker instead of playing the synths live (when the browser
   * can, and outside creator mode and loops). */
  setRenderAhead(on: boolean): void {
    this.renderAhead = on;
    this.syncMode();
  }

  /** Holds render-ahead off (creator mode: recording needs the live synths). */
  setLiveOnly(on: boolean): void {
    this.liveOnly = on;
    this.syncMode();
  }

  /** How far ahead to render (seconds). */
  setBufferSeconds(seconds: number): void {
    this.bufferSeconds = seconds;
    this.player?.setWindow(seconds);
  }

  /**
   * The mixer. Live, it applies at once; rendering ahead, a change re-renders from a bar line a
   * few seconds on (the master volume still applies at once).
   */
  setMix(mix: EngineMix): void {
    const changed =
      JSON.stringify({ ...mix, master: 0 }) !== JSON.stringify({ ...this.mix, master: 0 });
    this.mix = { ...mix, manual: { ...mix.manual } };
    if (this.instruments && this.repeatId !== null) this.applyMix(this.instruments);
    this.player?.setMaster(mix.master);
    if (changed && this.player) {
      if (this.remixTimer !== null) clearTimeout(this.remixTimer);
      this.remixTimer = setTimeout(() => {
        this.remixTimer = null;
        this.rerender();
      }, REMIX_DELAY_MS);
    }
  }

  /** DJ mode: each song plays long enough to give its gist, then mixes into the next one. It
   * plays render ahead, whatever the Playback setting. */
  setDj(on: boolean): void {
    if (on === this.dj) return;
    this.dj = on;
    if (this.player && this.wantsAhead()) this.rerender();
    else this.syncMode();
  }

  /** The DJ's transition style, from the next transition planned on (one being heard, or
   * planned for the playing song, stays as it is). */
  setDjStyle(style: TransitionStyle | "auto"): void {
    this.djStyle = style;
  }

  private wantsAhead(): boolean {
    return AHEAD_SUPPORTED && (this.renderAhead || this.dj) && !this.liveOnly && this.loop === null;
  }

  /** Moves playback between live and render-ahead when the mode changes while playing, from the
   * next bar. */
  private syncMode(): void {
    if (!this.running || this.wantsAhead() === (this.player !== null)) return;
    this.halt();
    void this.run().catch((error: unknown) => console.error("Couldn't switch playback", error));
  }

  /**
   * Where the song is (bar + fraction) at `audioTime` on the audio clock, from the bars already
   * scheduled; null before any.
   */
  positionAt(audioTime: number): number | null {
    for (let i = this.scheduled.length - 1; i >= 0; i--) {
      const s = this.scheduled[i];
      if (s && s.time <= audioTime)
        return s.bar + Math.min(0.9999, (audioTime - s.time) / s.seconds);
    }
    return null;
  }

  /** The section on repeat, or null. */
  get loopSection(): number | null {
    return this.loop;
  }

  get creation(): Creation | null {
    return this.custom;
  }

  /** Tells one playing of a song from the next (a settings change recomposing it keeps it). */
  get playId(): number {
    return this.serial;
  }

  get currentBar(): number {
    return this.bar;
  }

  /** The bar a switch is waiting to play at the next bar line (null when none is pending). */
  get cuedBar(): number | null {
    return this.cue;
  }

  /** Repeat: the song starts again when it ends, and the DJ doesn't mix out of it. */
  setRepeat(on: boolean): void {
    if (on === this.repeat) return;
    const from = this.endFrom();
    this.repeat = on;
    // A creation loops either way.
    if (!this.custom) this.replanFrom(Math.min(from, this.endFrom()));
  }

  get repeating(): boolean {
    return this.repeat;
  }

  /**
   * The sleep timer's "end of this song": the playing song plays to its end, fading out over its
   * last seconds (END_FADE_SECONDS), and pauses there, on the next song's start: play goes on
   * with it. Like repeat, the DJ doesn't mix out of it: a planned transition the render hasn't
   * reached is dropped. One already rendered plays, and the song ends at its swap instead, where
   * the next song takes over (it is that song's start). Another song by hand cancels it.
   */
  endSong(on: boolean): void {
    if (!on) {
      const ending = this.ending;
      const from = this.endFrom();
      this.ending = null;
      if (this.fade?.song) this.cancelFade();
      // The DJ plans the mix-out again.
      if (ending && ending.serial === this.serial && !ending.atSwap) {
        this.replanFrom(Math.min(from, this.endFrom()));
      }
      return;
    }
    if (this.ending?.serial === this.serial) return;
    const player = this.player;
    const plan = this.livePlan(this.song, this.meta());
    let atSwap = false;
    if (player && plan) {
      const line = player.barLineAfter(player.readyAfter());
      const window = plan.style === "morph" ? MORPH_BARS : plan.intro;
      atSwap = !line || line.deck.meta.serial !== this.serial || line.bar >= plan.swap - window;
    }
    const from = this.endFrom();
    this.ending = { serial: this.serial, atSwap };
    if (!atSwap) {
      this.djPlans.delete(this.song);
      if (this.mixNextFor === this.song) this.mixNextFor = null;
    }
    this.replanFrom(Math.min(from, this.endFrom()));
  }

  /** "End of this song" is set (until it pauses, or another song is picked). */
  get endingSong(): boolean {
    return this.ending !== null;
  }

  /** The sleep timer: fades out over `seconds` from now, then pauses (play goes on from there). */
  fadeOut(seconds: number): void {
    if (!this.playing) return;
    const now = rawContext().currentTime;
    this.fadeTo(now, now + seconds, false);
  }

  /** Stops a sleep fade under way, back to full volume. */
  cancelFade(): void {
    if (!this.fade) return;
    this.endFade();
    if (!this.suspended) {
      Tone.getDestination().volume.rampTo(0, PAUSE_FADE_SECONDS, rawContext().currentTime);
    }
  }

  /** Another song by hand: "end of this song" no longer applies. (Live, the next song takes over
   * the serial a look-ahead before the end, so the serials can't tell that from the song ending.) */
  private dropEnding(): void {
    if (!this.ending) return;
    this.ending = null;
    if (this.fade?.song) this.cancelFade();
  }

  /** The song's DJ plan, when the DJ plays it: one made before DJ mode went off (or repeat on)
   * stays cached, unheard. */
  private livePlan(song: Song, meta: SongMeta): DjPlan | undefined {
    return this.dj && !this.repeat && !meta.custom ? this.djPlans.get(song) : undefined;
  }

  /** The song with this serial plays to its very end (no DJ mix-out) and pauses there. */
  private endsAtEnd(serial: number): boolean {
    return this.ending?.serial === serial && !this.ending.atSwap;
  }

  /** Forgets a sleep fade (its pause won't come), leaving the volume where it is. */
  private endFade(): void {
    this.fade = null;
    this.fades++;
  }

  /**
   * Render ahead stops to let the render catch up (a quarter second on at most): the song stands
   * still, and so does the end of a song's fade, at its level. The first bar heard once it
   * goes on plans the fade again (watchEnd).
   */
  private holdFade(): void {
    Tone.getDestination().volume.cancelAndHoldAtTime(rawContext().currentTime);
    this.endFade();
  }

  /**
   * A sleep fade on the audio clock: from `start` the output glides down, silent by `end`, and
   * playback pauses there. Planned again when the end moves (a seek, buffering).
   */
  private fadeTo(start: number, end: number, song: boolean): void {
    if (this.fade && this.fade.song === song && Math.abs(this.fade.at - end) < 0.05) return;
    const volume = Tone.getDestination().volume;
    // Moved: the fade so far stays, and goes on from where it got to.
    if (this.fade) volume.cancelAndHoldAtTime(rawContext().currentTime);
    this.endFade();
    const fades = this.fades;
    this.fade = { at: end, song };
    // Not before a resume's fade-in is over: from the level it holds before that, it would glide
    // down from silence.
    const now = rawContext().currentTime;
    const from = Math.min(Math.max(start, now + PAUSE_FADE_SECONDS), end - 0.05);
    volume.rampTo(SLEEP_FLOOR_DB, Math.max(0.01, end - from), from);
    volume.setValueAtTime(SILENT_DB, end);
    // A timer can't tell whether the next bar was heard first (Firefox moves the audio clock on in
    // coarse steps): rendering ahead, the end of a song waits for that bar (aheadBar).
    const at = song && this.player ? end + SLEEP_LATE : end - SLEEP_EARLY;
    const wait = () => {
      if (fades !== this.fades) return;
      const left = at - rawContext().currentTime;
      if (left > 0.005) setTimeout(wait, Math.max(10, left * 1000));
      else this.sleepNow();
    };
    wait();
  }

  /** The end of a sleep fade: paused at once (silent already), and the timer told. */
  private sleepNow(): void {
    const song = this.fade?.song;
    this.endFade();
    if (song) this.ending = null;
    if (!this.running || this.suspended) return;
    this.suspended = true;
    this.pausing++;
    this.events.onStateChange?.(false);
    rawContext()
      .suspend()
      .catch((error: unknown) => console.error("Couldn't pause", error));
    this.events.onSlept?.();
  }

  /**
   * "End of this song": as each bar starts (at `time` on the audio clock, `untilEnd` seconds
   * before the song set to end ends), starts its fade once the end is near, follows the end when
   * it moves, and drops the fade when that song no longer plays up to it (a seek back, another
   * song).
   */
  private watchEnd(serial: number, time: number, untilEnd: number, barSeconds: number): void {
    // Held while render ahead waits for the render (holdFade).
    if (this.player?.isBuffering) return;
    const fade = this.fade;
    // What plays from the end on (the next song, the same one again) is what the pause holds.
    if (fade?.song && time >= fade.at - 0.1) return;
    const start =
      this.ending?.serial === serial && untilEnd > 0
        ? endFadeStart(time, untilEnd, barSeconds)
        : null;
    if (start !== null) this.fadeTo(start, time + untilEnd, true);
    else if (fade?.song) this.cancelFade();
  }

  /**
   * DJ mode: where the playing song mixes out, in its bars (`from`, the transition's first bar,
   * to `swap`, where the next song's bar 0 starts); null when it doesn't (not in DJ mode, a
   * creation, repeat on, or not planned yet).
   */
  get mixOut(): { from: number; swap: number } | null {
    if (!this.dj || !this.player || this.custom || this.repeat) return null;
    if (this.endsAtEnd(this.serial)) return null;
    const plan = this.djPlans.get(this.song);
    if (!plan) return null;
    const window = plan.style === "morph" ? MORPH_BARS : plan.intro;
    return { from: Math.max(0, plan.swap - window), swap: plan.swap };
  }

  /**
   * DJ mode: where the playing song was mixed in, in its bars (from its bar 0 to `to`, the end of
   * the outgoing song's part under it); null when it didn't come in through a transition.
   */
  get mixIn(): { to: number } | null {
    const entered = this.entered;
    if (!this.player || this.custom || entered?.serial !== this.serial) return null;
    const to = Math.min(entered.bars, this.song.totalBars);
    return to > 0 ? { to } : null;
  }

  /**
   * Mix next (DJ mode): whether it can start a transition now. Not outside DJ mode, for a
   * creation (it loops) or on repeat; nor once the song's transition is under way or asked for.
   */
  get canMixNext(): boolean {
    return (
      this.dj &&
      this.player !== null &&
      !this.custom &&
      !this.repeat &&
      this.mixing === null &&
      this.mixNextFor !== this.song &&
      this.ending?.serial !== this.serial
    );
  }

  /** Mix next's state: asked for and coming up ("soon"), a transition being heard ("mixing"),
   * or neither. */
  get mixState(): "idle" | "soon" | "mixing" {
    if (this.mixing) return "mixing";
    return this.mixNextFor === this.song && this.player ? "soon" : "idle";
  }

  /**
   * Mix next: brings the playing song's transition forward, so the next song comes in soon. A
   * crossfade with a short mix-in intro (MIX_NEXT_INTRO_BARS), from the first bar line the render
   * can still change, handing over on a line into a section (mixNextSwap). The next song is the
   * planned one, composed for the key at the new swap. False when it can't (canMixNext), or the
   * planned transition starts as soon anyway.
   */
  mixNext(): boolean {
    const player = this.player;
    if (!player || !this.canMixNext) return false;
    const song = this.song;
    const meta = this.meta();
    const plan = this.djPlan(song, meta);
    const line = player.barLineAfter(player.readyAfter());
    if (!plan || !line || line.deck.meta.serial !== this.serial) return false;
    const window = plan.style === "morph" ? MORPH_BARS : plan.intro;
    if (line.bar >= plan.swap - window) return false;
    // Not while the song still glides from the one before: both decks share its tempo.
    const shape = this.shapeFor(song, meta);
    const glideEnd = shape.glide ? shape.glide.start + shape.glide.bars : 0;
    const swap = mixNextSwap(song, Math.max(line.bar, glideEnd) + MIX_NEXT_INTRO_BARS);
    if (swap >= plan.swap) return false;
    // Planned again at the new swap (and kept): the key there, and what that allows.
    if (!this.djPlan(song, meta, swap)) return false;
    this.mixNextFor = song;
    this.replanFrom(this.endFrom());
    return true;
  }

  /**
   * What plays after the playing song when it ends on its own (its DJ transition, or its end),
   * and when. Reads the plans as made; one not made yet is worked out as it will be, without
   * planning it (which would change what plays: tricks, serials).
   */
  get upNext(): UpNext {
    if (this.custom) return { song: this.song, when: { kind: "loop" } };
    if (this.repeat) return { song: this.song, when: { kind: "repeat" } };
    if (this.mixing) return { song: this.mixing, when: { kind: "mixing" } };
    // The sleep timer ends this song: what follows plays once play is pressed again (after the
    // planned transition's song, when that was already rendered and the song pauses at its swap).
    if (this.ending?.serial === this.serial) {
      const plan = this.ending.atSwap ? this.djPlans.get(this.song) : undefined;
      return { song: plan ? plan.next.song : this.peek(false).song, when: { kind: "sleep" } };
    }
    const dj = this.dj && this.wantsAhead();
    const plan = dj ? this.djPlans.get(this.song) : undefined;
    if (plan) return mixesIn(plan);
    const planned = this.player && !dj ? this.followers.get(this.serial) : undefined;
    return planned ? { song: planned, when: { kind: "end" } } : this.peek(dj);
  }

  /** The next song, worked out as it will be planned (a DJ plan made side-effect free), kept
   * while nothing it depends on changes. */
  private peek(dj: boolean): UpNext {
    const deps = [
      dj,
      this.song,
      this.settings,
      this.nextPick,
      this.djStyle,
      this.lastTrick,
      this.forceTrick,
      this.tempo,
      this.fixed,
    ];
    const memo = this.peeked;
    if (memo?.deps.every((d, i) => d === deps[i])) return memo.value;
    const meta = this.meta();
    const plan = dj ? this.djPlan(this.song, meta, undefined, true) : null;
    const value: UpNext = plan
      ? mixesIn(plan)
      : {
          song: this.compose(
            this.followingSeed(this.song, meta),
            null,
            null,
            null,
            this.settings.chords,
          ),
          when: { kind: "end" },
        };
    this.peeked = { deps, value };
    return value;
  }

  /**
   * Pick another: whether the song after this one can still change. Not for a creation or on
   * repeat (the song plays again), nor once its transition (or the playing song's end) is within
   * the render's reach.
   */
  get canPickNext(): boolean {
    if (this.custom || this.repeat || this.mixing) return false;
    const player = this.player;
    // Live (or stopped): the next song is composed when this one ends.
    if (!player) return true;
    const line = player.barLineAfter(player.readyAfter());
    if (!line || line.deck.meta.serial !== this.serial) return false;
    const plan = this.djPlans.get(this.song);
    if (!plan) return true;
    const window = plan.style === "morph" ? MORPH_BARS : plan.intro;
    return line.bar < plan.swap - window;
  }

  /**
   * Pick another: the song after this one comes from `seed` instead, planned again as
   * `updateNext` does (a Mix next keeps its swap). False when it can't change (canPickNext).
   */
  pickNext(seed: number): boolean {
    if (!this.canPickNext) return false;
    this.nextPick = { serial: this.serial, seed };
    const plan = this.djPlans.get(this.song);
    if (plan) {
      if (this.mixNextFor === this.song) this.djPlan(this.song, this.meta(), plan.swap);
      else this.djPlans.delete(this.song);
    }
    this.rerender();
    return true;
  }

  /** The seed of the song after `song`: Pick another's, else the one derived from its seed. */
  private followingSeed(song: Song, meta: SongMeta): number {
    return followingSeed(song.seed, meta.serial, this.nextPick, nextSeed);
  }

  /** true: songs, jumps and skips start at once; false: at the next bar line. */
  setInstant(on: boolean): void {
    this.instant = on;
    if (on && this.cue !== null) this.restart();
  }

  /**
   * Must be called from a user gesture (browsers block audio until then). The first time, it
   * loads the instruments and samples, telling `onProgress` how many samples are settled.
   */
  async start(onProgress?: (done: number, total: number) => void): Promise<void> {
    if (this.suspended) {
      await this.resume();
      return;
    }
    if (this.running) return;
    await this.run(onProgress);
    this.events.onStateChange?.(true);
  }

  /**
   * Pauses: the audio clock stops where it is (what is playing, rendered ahead or scheduled
   * stays), and `start` goes on from exactly there. Switching songs or jumping while paused
   * happens as while playing, heard once it goes on.
   */
  pause(fade = PAUSE_FADE_SECONDS): void {
    if (!this.running || this.suspended) return;
    this.endFade();
    this.suspended = true;
    const pausing = ++this.pausing;
    this.events.onStateChange?.(false);
    // The sound fades out first (a cut mid-waveform clicks), then the clock stops. From the audio
    // clock's now: by default Tone starts a ramp its look-ahead (0.3 s) later, after the suspend.
    Tone.getDestination().volume.rampTo(SILENT_DB, fade, rawContext().currentTime);
    setTimeout(
      () => {
        if (pausing !== this.pausing || !this.suspended) return;
        rawContext()
          .suspend()
          .catch((error: unknown) => console.error("Couldn't pause", error));
      },
      fade * 1000 + 30,
    );
  }

  private async resume(): Promise<void> {
    this.pausing++;
    try {
      await rawContext().resume();
    } catch (error) {
      console.error("Couldn't resume", error);
    }
    this.suspended = false;
    Tone.getDestination().volume.rampTo(0, PAUSE_FADE_SECONDS, rawContext().currentTime);
    this.events.onStateChange?.(true);
  }

  /** Starts playing from `this.bar`, live or rendering ahead. */
  private async run(onProgress?: (done: number, total: number) => void): Promise<void> {
    if (!this.contextReady) {
      useListeningContext();
      this.contextReady = true;
    }
    await Tone.start();
    if (this.wantsAhead()) {
      // The renders load the samples too; loading them here reports them (and their progress).
      if (!Object.keys(this.samples).length) {
        this.samples = (await loadSampleKits(onProgress)).report;
      }
      this.startAhead();
      return;
    }
    if (!this.instruments) {
      const inst = Instruments.create({ lite: LITE });
      await inst.ready;
      this.instruments = inst;
      this.samples = await inst.drums.loadAll(onProgress);
    }
    this.applySong(this.instruments);
    this.applyMix(this.instruments);
    const transport = Tone.getTransport();
    this.appliedBpm = 0;
    this.applyBpm(Tone.now());
    this.step = 0;
    this.repeatId = transport.scheduleRepeat(this.tick, "16n", 0);
    transport.start("+0.1");
  }

  private startAhead(): void {
    const player = new AheadPlayer<SongMeta>({
      lite: LITE,
      window: this.bufferSeconds,
      mix: this.renderMix(),
      master: this.mix.master,
      events: {
        plan: (after) => this.planAfter(after),
        onBar: (piece, deck, bar, time) => this.aheadBar(piece, deck, bar, time),
        onBuffering: (buffering) => {
          if (buffering && this.fade?.song) this.holdFade();
          this.events.onBuffering?.(buffering);
        },
      },
    });
    this.player = player;
    player.start(this.planFrom(this.song, this.bar, this.meta(), 0));
  }

  /**
   * Reopens the sound output after the page was hidden. When the screen locks, Firefox on Android
   * loses the output but keeps the audio clock running, so the song moved on silently and stayed
   * silent after unlocking. Suspending and resuming the context makes Firefox reopen the output
   * (and resumes a context the browser suspended or interrupted itself).
   */
  async wake(): Promise<void> {
    // Paused on purpose: it stays so.
    if (!this.instruments || this.suspended) return;
    const raw = Tone.getContext().rawContext as unknown as AudioContext;
    try {
      if (raw.state === "running") await raw.suspend();
      await raw.resume();
    } catch (error) {
      console.error("Couldn't wake the audio", error);
    }
  }

  stop(): void {
    if (!this.running) return;
    this.cancelFade();
    this.halt();
    if (this.suspended) {
      // Stopped while paused: the clock runs again, with nothing left to play.
      this.suspended = false;
      this.pausing++;
      Tone.getDestination().volume.value = 0;
      void rawContext()
        .resume()
        .catch(() => {});
    }
    if (this.cue !== null) {
      this.cue = null;
      this.events.onCue?.(null);
    }
    // Resume from the top of the section we stopped in.
    this.bar =
      this.song.sections[sectionIndex(this.song, Math.max(0, this.bar - 1))]?.startBar ?? 0;
    this.events.onStateChange?.(false);
  }

  /** Stops the sound, live or rendered, leaving the play position where it is. */
  private halt(): void {
    if (this.repeatId !== null) {
      const transport = Tone.getTransport();
      transport.stop();
      transport.cancel();
      this.repeatId = null;
      this.current = null;
      this.instruments?.releaseAll();
    }
    if (this.player) {
      this.player.stop();
      this.player = null;
      this.cuedPiece = null;
      this.followers.clear();
      if (this.remixTimer !== null) clearTimeout(this.remixTimer);
      this.remixTimer = null;
      this.events.onBuffering?.(false);
    }
    this.setMixing(null);
  }

  /** Jumps to a new song (random or given seed) at the next bar line, or at once with `now` (or
   * in instant mode). */
  newSong(seed: number, now = false): void {
    this.reference = null;
    this.custom = null;
    this.replay = null;
    this.fixed = this.tempo = undefined;
    this.loop = null;
    this.dropEnding();
    this.serial = ++this.serials;
    this.song = this.compose(seed, null, null, null, this.settings.chords);
    this.bar = 0;
    if (this.instruments) this.applySong(this.instruments);
    this.switched(now);
    this.events.onSong?.(this.song);
  }

  /**
   * Plays one of the originals (its measured form, chords, key, tempo and kit) at the next bar
   * line (at once with `now`). Generated songs follow when it ends.
   */
  playReference(id: ReferenceId, now = false): void {
    this.custom = null;
    this.replay = null;
    this.fixed = this.tempo = undefined;
    this.loop = null;
    this.reference = id;
    this.dropEnding();
    this.serial = ++this.serials;
    this.song = this.compose(REFERENCE_SEEDS[id]);
    this.bar = 0;
    if (this.instruments) this.applySong(this.instruments);
    this.switched(now);
    this.events.onSong?.(this.song);
  }

  /**
   * Plays a creation (creator mode) at the next bar line: from its first bar, or from the current
   * bar when it was made from the playing song. At once with `now`.
   */
  playCustom(creation: Creation, keepPosition = false, now = false): void {
    this.reference = null;
    this.replay = null;
    this.fixed = this.tempo = undefined;
    // Each creation gets an id the first time it plays, for its entry in My songs.
    this.custom = creation.id ? creation : { ...creation, id: newSongId() };
    this.song = this.compose(creation.seed);
    if (!keepPosition || this.bar >= this.song.totalBars) this.bar = 0;
    if (this.instruments) this.applySong(this.instruments);
    if (!keepPosition) {
      this.dropEnding();
      this.serial = ++this.serials;
      this.switched(now);
    } else this.rerender();
    this.events.onSong?.(this.song);
  }

  /**
   * Plays a song again as it was (from its spec), from its first bar: at the next bar line, or at
   * once with `now`. Unlike a creation it plays once; the songs then go on from it.
   */
  replaySong(seed: number, spec: SongSpec, now = false): void {
    this.reference = null;
    this.custom = null;
    this.fixed = this.tempo = undefined;
    this.loop = null;
    this.replay = spec;
    this.dropEnding();
    this.serial = ++this.serials;
    this.song = this.compose(seed, null, null, null, this.settings.chords, spec);
    this.bar = 0;
    if (this.instruments) this.applySong(this.instruments);
    this.switched(now);
    this.events.onSong?.(this.song);
  }

  /** Applies an edit to the playing creation from the next bar, keeping the play position. */
  editCustom(spec: SongSpec): void {
    if (!this.custom) return;
    this.custom = { ...this.custom, spec };
    this.song = this.compose(this.custom.seed);
    if (this.bar >= this.song.totalBars) this.bar = 0;
    if (this.instruments) this.applySong(this.instruments);
    this.rerender();
    this.events.onSong?.(this.song);
  }

  /** Repeats one section (creator mode), jumping there; null plays straight through again. */
  setLoop(sectionIndex: number | null): void {
    this.loop = sectionIndex;
    const section = sectionIndex === null ? undefined : this.song.sections[sectionIndex];
    if (section && !(this.bar >= section.startBar && this.bar < section.startBar + section.bars)) {
      this.bar = section.startBar;
      this.switched();
    }
    this.syncMode();
  }

  /** Continues from this bar: at the next bar line, or at once in instant mode or with `now`. */
  jumpTo(bar: number, now = false): void {
    this.bar = Math.max(0, Math.min(this.song.totalBars - 1, bar));
    this.switched(now);
  }

  skipSection(): void {
    const i = sectionIndex(this.song, Math.max(0, this.running ? this.bar - 1 : this.bar));
    const next = this.song.sections[i + 1];
    if (next) {
      this.bar = next.startBar;
      this.switched();
    } else this.newSong(this.followingSeed(this.song, this.meta()));
  }

  /**
   * After a switch (another song, a jump): starts it at once in instant mode, or marks the bar
   * waiting for the next bar line.
   */
  private switched(now = false): void {
    this.cue = this.running ? this.bar : null;
    if (this.cue !== null && (this.instant || now)) this.restart();
    else {
      if (this.cue !== null && this.player) this.cutAhead(false);
      this.events.onCue?.(this.cue);
    }
  }

  /**
   * Instant switch: restarts the clock right away from `this.bar`. What the synths already hold
   * (up to the clock's look-ahead) still plays; then everything is released just before the new
   * bar's first notes. Notes the polyphonic synths were about to start are caught by a second
   * release once they have.
   */
  private restart(): void {
    if (this.player) {
      this.cue = null;
      // Where the bar is rendered already (ahead, or kept behind), playback moves onto it at
      // once; otherwise the timeline is planned and rendered again from it.
      if (this.player.seek(this.song, this.bar)) this.cuedPiece = null;
      else this.cutAhead(true);
      return;
    }
    const inst = this.instruments;
    if (!this.running || !inst) return;
    const transport = Tone.getTransport();
    transport.stop();
    transport.cancel();
    const at = Tone.now() + 0.05;
    const cut = at - 0.01;
    inst.releaseAll(cut);
    setTimeout(() => inst.releaseChords(cut), Math.max(0, (cut - Tone.now()) * 1000 + 5));
    this.current = null;
    this.step = 0;
    this.appliedBpm = 0;
    this.applyBpm(at);
    this.repeatId = transport.scheduleRepeat(this.tick, "16n", 0);
    transport.start(at);
  }

  /**
   * Settings changes recompose the current song in place from the same seed. Key, tempo and kit keep
   * the form; the weights can reshape it, so the play position is clamped into the new song.
   */
  /** The sung lead's sound (the Lead setting). It changes no song, so it applies right away. */
  setLeadPatch(patch: LeadPatch): void {
    this.leadPatch = patch;
    this.instruments?.setLeadPatch(patch);
    this.rerender();
  }

  /**
   * Settings for the songs to come, leaving the playing one as it is (a player's "what plays
   * next"). Rendering ahead, the next song is planned again with them, unless its transition is
   * already under way.
   */
  updateNext(settings: Partial<EngineSettings>): void {
    this.settings = { ...this.settings, ...settings };
    const player = this.player;
    if (!player) return;
    const line = player.barLineAfter(player.readyAfter());
    if (!line || line.deck.meta.serial !== this.serial) return;
    const plan = this.djPlans.get(this.song);
    const from = this.endFrom();
    if (plan) {
      const window = plan.style === "morph" ? MORPH_BARS : plan.intro;
      if (line.bar >= plan.swap - window) return;
      if (this.mixNextFor === this.song) this.djPlan(this.song, this.meta(), plan.swap);
      else this.djPlans.delete(this.song);
    }
    this.replanFrom(Math.min(from, this.endFrom()));
  }

  /** How long songs run (seconds), from the next song composed or planned: the playing one
   * stays as it is. */
  setLength(range: LengthRange | null): void {
    this.settings = { ...this.settings, length: range };
  }

  update(settings: Partial<EngineSettings>): void {
    // The playing song keeps its progressions (a link's) unless they are what changed.
    const chords =
      settings.chords && settings.chords !== this.settings.chords
        ? settings.chords
        : this.song.chords;
    this.settings = { ...this.settings, ...settings };
    this.song = this.compose(this.song.seed, undefined, undefined, undefined, chords, this.replay);
    if (this.bar >= this.song.totalBars) this.bar = this.song.sections.at(-1)?.startBar ?? 0;
    if (this.instruments) this.applySong(this.instruments);
    // A new tempo starts at the next bar line (applyBpm), keeping the bar's 16ths even.
    this.rerender();
    this.events.onSong?.(this.song);
  }

  private compose(
    seed: number,
    reference: ReferenceId | null = this.reference,
    custom: Creation | null = this.custom,
    fixed: SongMeta["fixed"] | null = this.fixed ?? null,
    /** The playing song's own by default (recomposing it); new songs pass the setting. */
    chords: ChordsMode = this.song.chords,
    /** A song played again as it was (SongMeta.replay). */
    replay: SongSpec | null = null,
  ): Song {
    const song = compose({
      seed,
      ...this.settings,
      chords,
      // A DJ's key and tempo, unless the settings fix them.
      key: this.settings.key ?? fixed?.key ?? null,
      bpm: this.settings.bpm ?? fixed?.bpm ?? null,
      weights: this.settings.weights ?? "auto",
      reference,
      custom: custom?.spec ?? replay,
    });
    const imported = reference ? this.imported[reference] : undefined;
    if (imported) song.imported = imported;
    return song;
  }

  /** Plays these parts (from a MIDI file) instead of the generated ones whenever this original
   * plays; null goes back to all generated. */
  setImported(id: ReferenceId, imported: ImportedTracks | null): void {
    if (imported) this.imported[id] = imported;
    else delete this.imported[id];
    if (this.reference === id) {
      this.song = this.compose(this.song.seed);
      if (this.instruments) this.applySong(this.instruments);
      this.rerender();
      this.events.onSong?.(this.song);
    }
  }

  /** Points the instruments at the current song: its drum machine, bass tone, and the tracks it
   * plays (the others are disconnected). */
  private applySong(inst: Instruments): void {
    inst.drums.use(this.effectiveKit());
    inst.setLeadPatch(this.leadPatch);
    const sound = songSound(this.song);
    inst.setBassTone(sound.bassTone);
    inst.setLeadTone(sound.leadTone);
    inst.setSnareGate(sound.drums.gatedSnare);
    inst.drums.setKickWeight(sound.drums.kickWeight ?? 0);
    inst.setVoices(sound.voices);
    inst.setActiveTracks(usedTracks(this.song));
  }

  /** The mixer onto the live instruments: the playing song's own mix for the faders on auto. */
  private applyMix(inst: Instruments): void {
    const volumes = {
      ...autoVolumes(songSound(this.song).mix),
      ...this.mix.manual,
    };
    for (const [track, db] of Object.entries(volumes) as [Track, number][]) {
      const ch = inst.channels[track];
      ch.volume.value = db;
      ch.mute = this.mix.muted.includes(track);
      ch.solo = this.mix.soloed.includes(track);
    }
    inst.master.volume.value = this.mix.master;
  }

  // ── Render-ahead: planning what plays ─────────────────────────────────────────────────────

  private meta(): SongMeta {
    return {
      serial: this.serial,
      reference: this.reference,
      custom: this.custom,
      ...(this.replay && { replay: this.replay }),
      ...(this.fixed && { fixed: this.fixed }),
      ...(this.tempo && { tempo: this.tempo }),
    };
  }

  /** How a song's tempo runs: its DJ glide while that still ends on its tempo (a Tempo setting
   * changed since replaces it), else steady. */
  private shapeFor(song: Song, meta: SongMeta): TempoShape {
    const t = meta.tempo;
    return t && (t.glide?.to ?? t.bpm) === song.bpm ? t : { bpm: song.bpm };
  }

  /**
   * DJ mode: where `song` hands over, and the song after it, composed at a tempo within reach of
   * this one's and a key that mixes from it (dj.ts). Null outside DJ mode and for creations (they
   * loop). With `peek`, the plan it would make, leaving everything as it was (not kept, no trick
   * remembered, no serial used): Up next.
   */
  private djPlan(song: Song, meta: SongMeta, mixNextAt?: number, peek = false): DjPlan | null {
    if (!this.dj || meta.custom || this.repeat || this.endsAtEnd(meta.serial)) return null;
    const cached = this.djPlans.get(song);
    if (cached && mixNextAt === undefined) return cached;
    const rng = createRng(song.seed).fork("dj");
    const shape = this.shapeFor(song, meta);
    const glideEnd = shape.glide ? shape.glide.start + shape.glide.bars : 0;
    // Drawn either way, so the picks after it stay those of the planned transition.
    const planned = swapBar(
      song,
      rng,
      glideEnd + Math.max(INTRO_BARS, MORPH_BARS),
      this.settings.length ?? undefined,
    );
    // Mix next: a crossfade with a short intro, handing over there.
    const swap = mixNextAt ?? planned;
    const seed = this.followingSeed(song, meta);
    const own = this.compose(seed, null, null, null, this.settings.chords);
    const from = new TempoMap(0, shape).bpmAt(swap - 1);
    const keyNow = keyBefore(song, swap);
    const fits = compatibleKeys(keyNow).some(
      (k) => k.tonic === own.key.tonic && k.mode === own.key.mode,
    );
    // Pitch to match keeps the next song's own key (a crossfade only); else harmonic mixing.
    const can = {
      pitch: !fits && this.djStyle !== "morph",
      acapella: hookBars(song, swap).length > 0,
    };
    const forced = this.forceTrick;
    const id =
      forced && (forced === "pitch" ? can.pitch : forced !== "acapella" || can.acapella)
        ? forced
        : pickTrick(rng, can, this.lastTrick);
    const fixed = {
      key: id === "pitch" ? own.key : nextKey(keyNow, own.key, rng),
      bpm: nextTempo(from, own.bpm),
    };
    const next = this.compose(seed, null, null, fixed, this.settings.chords);
    const trick: Trick = id === "pitch" ? { id, shift: pitchShift(keyNow, own.key, next) } : { id };
    const style =
      id === "pitch" || mixNextAt !== undefined
        ? "crossfade"
        : this.djStyle === "auto"
          ? autoTransition(song, next, keyNow, from)
          : this.djStyle;
    if (style === "crossfade" && !peek) this.lastTrick = id;
    const plan: DjPlan = {
      swap,
      style,
      intro: mixNextAt === undefined ? INTRO_BARS : MIX_NEXT_INTRO_BARS,
      trick,
      next: {
        song: next,
        meta: {
          serial: peek ? -1 : ++this.serials,
          reference: null,
          custom: null,
          fixed,
          tempo: glideShape(from, next.bpm, next.totalBars),
          entry: style,
          entryShift: style === "crossfade" ? trick.shift : undefined,
          entryBars:
            style === "morph"
              ? Math.min(swap + PAD_FADE_BARS, song.totalBars) - swap
              : outgoingBars(trick),
        },
      },
    };
    if (!peek) this.djPlans.set(song, plan);
    return plan;
  }

  private renderMix(): RenderMix {
    const { manual, muted, soloed } = this.mix;
    return { manual, muted, soloed, leadPatch: this.leadPatch };
  }

  /**
   * The piece that plays `song` from `bar`, starting at `at` on the timeline: the song's body up
   * to its last bar, or, from there, the transition into the next song. This is where a DJ mode
   * would plan its own transitions (longer overlaps, a mix-out point).
   */
  private planFrom(song: Song, bar: number, meta: SongMeta, at: number): Piece<SongMeta> {
    const plan = this.djPlan(song, meta);
    if (plan) return this.planDj(song, bar, meta, at, plan);
    if (bar >= song.totalBars) {
      const next = this.following(song, meta);
      return this.planFrom(next.song, 0, next.meta, at);
    }
    const clock = TempoMap.anchored(this.shapeFor(song, meta), bar, at);
    // A song set to end plays its last bar alone: nothing of the next one under its tails.
    const last = this.ending?.serial === meta.serial ? song.totalBars : song.totalBars - 1;
    if (bar < last) {
      return {
        decks: [{ song, clock, from: bar, to: last, shown: [bar, last], meta }],
        start: at,
        end: clock.time(last),
      };
    }
    // The last bar, with the next song's first bars under its tails.
    const end = clock.time(song.totalBars);
    const next = this.following(song, meta);
    const bars = Math.min(HANDOFF_BARS, next.song.totalBars - 1);
    const nextClock = TempoMap.anchored(this.shapeFor(next.song, next.meta), 0, end);
    return {
      decks: [
        { song, clock, from: last, to: song.totalBars, shown: [last, song.totalBars], meta },
        { song: next.song, clock: nextClock, from: 0, to: bars, shown: [0, bars], meta: next.meta },
      ],
      start: clock.time(last),
      end: nextClock.time(bars),
    };
  }

  /**
   * DJ mode: the song's body up to the mix-in intro, then the transition: the outgoing song to the
   * swap (its pads fading out past it), the incoming one from its mix-in intro to a few bars past
   * its bar 0, at the
   * outgoing song's tempo (dj.ts).
   */
  private planDj(
    song: Song,
    bar: number,
    meta: SongMeta,
    at: number,
    plan: DjPlan,
  ): Piece<SongMeta> {
    const { next } = plan;
    // Past the planned swap (a jump there): the song plays on and mixes over its end.
    const swap = bar < plan.swap ? plan.swap : song.totalBars;
    if (bar >= swap) return this.planFrom(next.song, 0, next.meta, at);
    const clock = TempoMap.anchored(this.shapeFor(song, meta), bar, at);
    if (plan.style === "morph") return this.planMorph(song, bar, meta, clock, swap, next);
    const entered = entryArrange(song, meta);
    const mixFrom = swap - plan.intro;
    if (bar < mixFrom) {
      return {
        decks: [{ song, clock, from: bar, to: mixFrom, shown: [bar, mixFrom], meta, ...entered }],
        start: at,
        end: clock.time(mixFrom),
      };
    }
    const nextClock = TempoMap.anchored(this.shapeFor(next.song, next.meta), 0, clock.time(swap));
    const h = handoff(song, swap, next.song, plan.trick, plan.intro);
    const tail = Math.min(h.tail, next.song.totalBars - 1);
    return {
      decks: [
        {
          song,
          clock,
          from: bar,
          to: swap + h.outgoingBars,
          shown: [bar, swap],
          meta,
          arrange: h.outgoing,
          effects: h.effects,
        },
        {
          song: next.song,
          clock: nextClock,
          from: bar - swap,
          first: -plan.intro,
          to: tail,
          shown: [0, tail],
          meta: next.meta,
          arrange: h.incoming,
        },
      ],
      start: at,
      end: nextClock.time(tail),
      label: TRANSITION_LABELS[plan.trick.id],
    };
  }

  /**
   * A DJ morph: the song's body up to the morph window, then the window on one deck (its sound
   * gliding to the next song's, its last phrase thinning out), then a handoff into the next
   * song's intro, the outgoing pads fading out over its first bars (dj.ts).
   */
  private planMorph(
    song: Song,
    bar: number,
    meta: SongMeta,
    clock: TempoMap,
    swap: number,
    next: { song: Song; meta: SongMeta },
  ): Piece<SongMeta> {
    const at = clock.time(bar);
    const mixFrom = swap - MORPH_BARS;
    const entered = entryArrange(song, meta);
    if (bar < mixFrom) {
      return {
        decks: [{ song, clock, from: bar, to: mixFrom, shown: [bar, mixFrom], meta, ...entered }],
        start: at,
        end: clock.time(mixFrom),
      };
    }
    const arrange = morphArrange(song, swap, next.song);
    const sound = morphSound(song, next.song, swap);
    const last = swap - 1;
    if (bar < last) {
      return {
        decks: [{ song, clock, from: bar, to: last, shown: [bar, last], meta, arrange, sound }],
        start: at,
        end: clock.time(last),
        label: TRANSITION_LABELS.morph,
        into: next.song,
      };
    }
    const nextClock = TempoMap.anchored(this.shapeFor(next.song, next.meta), 0, clock.time(swap));
    const tail = Math.min(TAIL_BARS, next.song.totalBars - 1);
    const to = Math.min(swap + PAD_FADE_BARS, song.totalBars);
    return {
      decks: [
        { song, clock, from: last, to, shown: [last, swap], meta, arrange, sound },
        {
          song: next.song,
          clock: nextClock,
          from: 0,
          to: tail,
          shown: [0, tail],
          meta: next.meta,
          arrange: incomingArrange(next.song),
        },
      ],
      start: at,
      end: nextClock.time(tail),
      label: TRANSITION_LABELS.morph,
    };
  }

  /**
   * Dev only: the pieces a DJ plays around the transition out of the song with this seed, from
   * `before` bars ahead of its mix-in intro to `after` bars into the next song.
   */
  djPreview(
    seed: number,
    before = 8,
    after = 16,
    style: TransitionStyle | "auto" = this.djStyle,
    trick: TrickId | null = null,
    /** Mix next pressed with the render this bar ahead: its transition instead of the planned one. */
    mixNextFrom?: number,
  ): { pieces: Piece<SongMeta>[]; mix: RenderMix; style: TransitionStyle; trick: TrickId } {
    const was = { dj: this.dj, style: this.djStyle, trick: this.forceTrick };
    this.dj = true;
    this.djStyle = style;
    this.forceTrick = trick;
    try {
      const song = this.compose(seed, null, null, null, this.settings.chords);
      const meta: SongMeta = { serial: -1, reference: null, custom: null };
      const plan = this.djPlan(
        song,
        meta,
        mixNextFrom === undefined
          ? undefined
          : mixNextSwap(song, mixNextFrom + MIX_NEXT_INTRO_BARS),
      )!;
      const window = plan.style === "morph" ? MORPH_BARS : plan.intro;
      const pieces = [this.planFrom(song, Math.max(0, plan.swap - window - before), meta, 0)];
      for (;;) {
        const piece = pieces.at(-1)!;
        const deck = piece.decks.at(-1)!;
        if (deck.song === plan.next.song && deck.clock.barAt(piece.end) >= after - 1e-6) break;
        const next = this.planAfter(piece);
        const d = next.decks.at(-1)!;
        if (d.song === plan.next.song && d.to > after) {
          d.to = after;
          next.end = d.clock.time(after);
        }
        pieces.push(next);
      }
      return { pieces, mix: this.renderMix(), style: plan.style, trick: plan.trick.id };
    } finally {
      this.dj = was.dj;
      this.djStyle = was.style;
      this.forceTrick = was.trick;
    }
  }

  /** What follows a piece: the rest of its last deck's song (or what follows that). */
  private planAfter(piece: Piece<SongMeta>): Piece<SongMeta> {
    const deck = piece.decks.at(-1)!;
    const bar = Math.round(deck.clock.barAt(piece.end));
    return this.planFrom(deck.song, bar, deck.meta, piece.end);
  }

  /** The song after this one: a creation loops, and so does any song on repeat (played again at
   * its own tempo); otherwise a new song from the next seed. */
  private following(song: Song, meta: SongMeta): { song: Song; meta: SongMeta } {
    if (meta.custom) return { song, meta };
    if (this.repeat) {
      const { reference, custom, replay, fixed } = meta;
      const again = { reference, custom, ...(replay && { replay }), ...(fixed && { fixed }) };
      return { song, meta: { serial: ++this.serials, ...again } };
    }
    const serial = ++this.serials;
    const next = this.compose(
      this.followingSeed(song, meta),
      null,
      null,
      null,
      this.settings.chords,
    );
    // Up next reads it as planned (a setting changed since doesn't re-plan it).
    this.followers.set(meta.serial, next);
    return { song: next, meta: { serial, reference: null, custom: null } };
  }

  /**
   * A switch (another song, a jump) while rendering ahead: from the next bar line, or at once,
   * the timeline is planned again from `this.bar` of `this.song`.
   */
  private cutAhead(now: boolean): void {
    const player = this.player;
    if (!player) return;
    const soon = player.playhead() + 0.1;
    const time = now ? soon : (player.barLineAfter(soon)?.time ?? soon);
    this.followers.clear();
    const piece = this.planFrom(this.song, this.bar, this.meta(), time);
    this.cuedPiece = now ? null : piece;
    player.cut(time, piece);
  }

  /**
   * A change to what plays here and now (settings, the mixer, the lead sound) while rendering
   * ahead: everything is rendered again from the first bar line the new render can reach in time,
   * keeping the position.
   */
  private rerender(): void {
    const player = this.player;
    if (!player) return;
    player.setMix(this.renderMix());
    // A pending switch is re-planned with the change.
    if (this.cue !== null) {
      this.cutAhead(false);
      return;
    }
    // Late enough for the new render to be ready by then, so playback doesn't pause for it.
    const line = player.barLineAfter(player.readyAfter()) ?? player.barLineAfter(player.playhead());
    if (!line) return;
    const { deck, bar } = line;
    // The playing song as just recomposed; a later one (already planned) recomposed the same way.
    const song =
      deck.meta.serial === this.serial
        ? this.song
        : this.compose(
            deck.song.seed,
            deck.meta.reference,
            deck.meta.custom,
            deck.meta.fixed ?? null,
            // A later song is a new one: it follows the setting.
            this.settings.chords,
            deck.meta.replay ?? null,
          );
    const meta = deck.meta.serial === this.serial ? this.meta() : deck.meta;
    this.followers.clear();
    player.cut(line.time, this.planFrom(song, bar, meta, line.time));
  }

  /**
   * The playing song's first bar that depends on how it ends and what follows it (repeat, the
   * next song's settings, "end of this song", Mix next): its DJ transition's first bar, else its
   * last bar (heard with the next song's first bars under its tails), or its end when it plays
   * its last bar alone. Plans the DJ transition when it is due and not planned yet, as planning
   * the song's end would.
   */
  private endFrom(): number {
    const song = this.song;
    const plan = this.djPlan(song, this.meta());
    if (plan) return Math.max(0, plan.swap - (plan.style === "morph" ? MORPH_BARS : plan.intro));
    return this.ending?.serial === this.serial ? song.totalBars : song.totalBars - 1;
  }

  /**
   * A change to how the playing song ends and what follows it (rendering ahead): the timeline is
   * planned again from its bar `bar` on, keeping what is rendered before it. When that bar comes
   * too soon for the new render to be ready (or isn't planned), everything is rendered again from
   * the first bar line it can reach, as for any change (rerender).
   */
  private replanFrom(bar: number): void {
    const player = this.player;
    if (!player) return;
    const serial = this.serial;
    const at =
      this.cue === null ? player.barTime((deck) => deck.meta.serial === serial, bar) : null;
    if (at === null || at < player.readyAfter()) {
      this.rerender();
      return;
    }
    this.followers.clear();
    player.cut(at, this.planFrom(this.song, bar, this.meta(), at));
  }

  /** A bar starts being heard (render-ahead): the engine follows it as the live clock does. */
  private aheadBar(piece: Piece<SongMeta>, deck: Deck<SongMeta>, bar: number, time: number): void {
    // The song set to end ends at this bar (its swap, when its transition plays).
    const swap = this.ending?.atSwap ? this.livePlan(deck.song, deck.meta)?.swap : undefined;
    const end = swap !== undefined && bar < swap ? swap : deck.song.totalBars;
    // Its end: paused on what follows, at its first bar.
    const ending = this.ending;
    if (this.fade?.song && ending && (deck.meta.serial !== ending.serial || bar >= end)) {
      this.sleepNow();
    }
    if (this.cue !== null) {
      // Bars of what played before a cued switch are stale once the switch is due.
      if (piece !== this.cuedPiece) return;
      this.cue = null;
      this.cuedPiece = null;
      this.events.onCue?.(null);
    }
    if (deck.meta.serial !== this.serial) {
      // The next song, as the live engine moves on to it.
      this.serial = deck.meta.serial;
      this.song = deck.song;
      this.reference = deck.meta.reference;
      this.custom = deck.meta.custom;
      this.replay = deck.meta.replay ?? null;
      this.fixed = deck.meta.fixed;
      this.tempo = deck.meta.tempo;
      const bars = deck.meta.entryBars;
      this.entered = bars ? { serial: this.serial, bars } : null;
      // Serials only grow: the songs before this one are behind.
      for (const serial of this.followers.keys()) {
        if (serial < this.serial) this.followers.delete(serial);
      }
      this.events.onSong?.(this.song);
    }
    // A DJ transition is heard while its outgoing song's bars are.
    const incoming =
      piece.label && piece.decks[0] === deck ? (piece.decks[1]?.song ?? piece.into) : undefined;
    this.setMixing(incoming ?? null, piece.label);
    // From the playhead, not `time`: bars due before a stall come late, timed as they were then
    // (render ahead goes on later than that).
    if (this.player) {
      this.watchEnd(
        deck.meta.serial,
        rawContext().currentTime,
        deck.clock.time(end) - this.player.playhead(),
        deck.clock.barSeconds(bar),
      );
    }
    const song = this.song;
    const ev = arrangeBar(song, Math.min(bar, song.totalBars - 1));
    this.bar = bar + 1;
    this.scheduled.push({ bar, time, seconds: deck.clock.barSeconds(bar) });
    if (this.scheduled.length > 16) this.scheduled.shift();
    this.events.onBar?.(ev, song);
  }

  private setMixing(next: Song | null, label = "Mixing"): void {
    if (next === this.mixing) return;
    this.mixing = next;
    this.events.onMix?.(next ? { label, next } : null);
  }

  private effectiveKit(): KitName {
    const kit = this.song.kit;
    return kit !== "synth" && !this.instruments?.drums.hasSamples(kit) ? "synth" : kit;
  }

  private applyBpm(time: number): void {
    if (this.appliedBpm === this.song.bpm) return;
    Tone.getTransport().bpm.setValueAtTime(this.song.bpm, time);
    this.instruments?.setTempo(this.song.bpm);
    this.appliedBpm = this.song.bpm;
  }

  /** Once per 16th: starts a bar on the first, then hands the synths that 16th's notes. */
  private readonly tick = (time: number): void => {
    const inst = this.instruments;
    if (!inst) return;
    if (this.step === 0) this.startBar(inst, time);
    const bar = this.current;
    if (bar) scheduleStep(inst, bar.ev, time, bar.sixteenth, this.step);
    this.step = (this.step + 1) % 16;
  };

  private startBar(inst: Instruments, time: number): void {
    if (this.cue !== null) {
      this.cue = null;
      atAudioTime(time, () => this.events.onCue?.(this.cue));
    }
    const looped = this.loop === null ? undefined : this.song.sections[this.loop];
    if (looped && (this.bar < looped.startBar || this.bar >= looped.startBar + looped.bars)) {
      this.bar = looped.startBar;
    }
    if (this.bar >= this.song.totalBars && (this.custom || this.repeat)) {
      this.bar = 0;
    } else if (this.bar >= this.song.totalBars) {
      // Pick another's, which is for the song that just ended (its serial).
      const seed = this.followingSeed(this.song, this.meta());
      this.reference = null;
      this.replay = null;
      this.serial = ++this.serials;
      this.fixed = this.tempo = undefined;
      this.song = this.compose(seed, null, null, null, this.settings.chords);
      this.bar = 0;
      this.applySong(inst);
      const song = this.song;
      atAudioTime(time, () => this.events.onSong?.(song));
    }
    this.applyBpm(time);

    const song = this.song;
    const seconds = (60 / song.bpm) * 4;
    this.watchEnd(this.serial, time, (song.totalBars - this.bar) * seconds, seconds);
    const ev = arrangeBar(song, this.bar);
    this.current = { ev, sixteenth: 60 / song.bpm / 4 };
    this.scheduled.push({ bar: this.bar, time, seconds });
    if (this.scheduled.length > 16) this.scheduled.shift();

    atAudioTime(time, () => this.events.onBar?.(ev, song));
    this.bar++;
  }
}

/**
 * Tone's default context is tuned for live playing: ~6 ms audio buffers and a 100 ms look-ahead.
 * With every instrument running, that left 27–60 ms between scheduling a bar and its first notes,
 * so any main-thread or audio-thread hiccup broke the music up. This is a listening app, and
 * controls act on the next bar anyway: larger buffers and a 300 ms look-ahead cost nothing here.
 * Lite mode (phones) also runs the graph at a lower sample rate (quality.ts). That context comes
 * from standardized-audio-context, as Tone's own does: Tone checks nodes and params against that
 * library's types, which a browser's own AudioContext fails in Firefox ("param must be an
 * AudioParam").
 */
function useListeningContext(): void {
  const latencyHint = LATENCY ?? "playback";
  let context: StandardAudioContext | undefined;
  if (LITE || LATENCY !== undefined) {
    const sampleRate = LITE ? LITE_SAMPLE_RATE : undefined;
    try {
      context = new StandardAudioContext({ latencyHint, ...(sampleRate && { sampleRate }) });
    } catch {
      // A browser that refuses the rate or buffer gets its defaults.
    }
  }
  // Tone types its option as the browser's AudioContext, though it wraps this library's own.
  const raw = context as unknown as AudioContext | undefined;
  Tone.setContext(
    new Tone.Context({ latencyHint: "playback", lookAhead: 0.3, ...(raw && { context: raw }) }),
  );
}

/** The mixer tracks that play anywhere in the song. */
function usedTracks(song: Song): Set<Track> {
  const used = new Set<Track>();
  for (let bar = 0; bar < song.totalBars; bar++) {
    const ev = arrangeBar(song, bar);
    if (ev.drums.length) used.add("drums");
    for (const t of MELODIC_TRACKS) {
      if (ev.notes[t].length) used.add(t === "leadOct" ? "lead" : t);
    }
  }
  return used;
}

/**
 * Runs a UI callback when the audio clock reaches `time`. Not Tone.Draw: it rides
 * requestAnimationFrame and silently drops callbacks more than 0.25 s late, so the display froze
 * whenever the tab was in the background. Timers are throttled there too, but never dropped.
 */
/** The audio context everything plays on (Tone's, wrapping the browser's). */
function rawContext(): AudioContext {
  return Tone.getContext().rawContext as unknown as AudioContext;
}

/** Calls back when the audio clock reaches `time`; while it stands still (paused), it waits. */
function atAudioTime(time: number, callback: () => void): void {
  setTimeout(
    () => {
      if (time - Tone.now() > 0.005) atAudioTime(time, callback);
      else callback();
    },
    Math.max(0, (time - Tone.now()) * 1000),
  );
}

function sectionIndex(song: Song, bar: number): number {
  const i = song.sections.findIndex((s) => bar >= s.startBar && bar < s.startBar + s.bars);
  return i === -1 ? song.sections.length - 1 : i;
}
