/**
 * (song, bar index) → every event in that bar, for every track. Pure, so the engine stays a thin
 * scheduler and the whole arrangement is testable without audio.
 */
import {
  chordAt,
  type BassStyle,
  type EuroBassStyle,
  type DrumMode,
  type Motif,
  type Note,
  type Section,
  type SectionKind,
  type Song,
} from "./composer";
import { GENRES, type DrumTraits, type Grooves } from "./genres";
import { songSound } from "./profile";
import { createRng, type Rng } from "./rng";
import {
  chord,
  chordName,
  chordPitchClasses,
  mod12,
  nearestWithPc,
  notesInRange,
  scaleForChord,
  voiceChord,
  type Chord,
  type Key,
} from "./theory";

export const DRUM_VOICES = [
  "kick",
  "snare",
  "hat",
  "openhat",
  "clap",
  "crash",
  "tomh",
  "tomm",
  "toml",
  "rim",
  "tamb",
  "cabasa",
] as const;
export type DrumVoice = (typeof DRUM_VOICES)[number];

export interface DrumHit {
  voice: DrumVoice;
  /** 16ths from bar start; may carry a little humanising offset. */
  step: number;
  vel: number;
}

export interface ChordSlot {
  step: number;
  length: number;
  chord: Chord;
  name: string;
}

export const MELODIC_TRACKS = [
  "bass",
  "hook",
  "pad",
  "riff",
  "lead",
  "leadOct",
  "counter",
  "arp",
  "stab",
  "seq",
  "guitar",
  "synth",
] as const;
export type MelodicTrack = (typeof MELODIC_TRACKS)[number];

export interface BarEvents {
  bar: number;
  sectionIndex: number;
  section: Section;
  barInSection: number;
  key: Key;
  chords: ChordSlot[];
  drums: DrumHit[];
  notes: Record<MelodicTrack, Note[]>;
}

export function sectionIndexAt(song: Song, bar: number): number {
  const i = song.sections.findIndex((s) => bar >= s.startBar && bar < s.startBar + s.bars);
  return i === -1 ? song.sections.length - 1 : i;
}

export function chordSlots(section: Section, barInSection: number): ChordSlot[] {
  const numerals = section.progression[barInSection % section.progression.length] ?? ["i"];
  const length = 16 / numerals.length;
  return numerals.map((_, i) => {
    const c = chordAt(section.progression, barInSection, i * length);
    return { step: i * length, length, chord: c, name: chordName(section.key, c) };
  });
}

function arrangeTarget(song: Song, bar: number): { section: Section; slots: ChordSlot[] } {
  const section = song.sections[sectionIndexAt(song, bar)];
  if (!section) throw new Error(`No section for bar ${bar}`);
  return { section, slots: chordSlots(section, bar - section.startBar) };
}

/** Pads on the chords of `song`'s bar `bar` (moved `shift` semitones), at `vel`, each of the
 * `voices` (MIDI notes) moving to the nearest note of each chord (a DJ's outgoing pads following
 * the incoming song's chords in their own voicing). Returns the notes and the voicing they end
 * on. */
export function padsLedTo(
  song: Song,
  bar: number,
  voices: readonly number[],
  vel: number,
  shift = 0,
): { notes: Note[]; voices: number[] } {
  const { section, slots } = arrangeTarget(song, bar);
  const notes: Note[] = [];
  let now = [...voices];
  for (const slot of slots) {
    const pcs = chordPitchClasses(section.key, slot.chord).map((pc) => (pc + shift + 12) % 12);
    now = [
      ...new Set(
        now.map((m) =>
          pcs
            .map((pc) => nearestWithPc(pc, m))
            .reduce((a, b) => (Math.abs(b - m) < Math.abs(a - m) ? b : a)),
        ),
      ),
    ];
    for (const midi of now) notes.push({ step: slot.step, dur: slot.length - 0.1, midi, vel });
  }
  return { notes, voices: now };
}

/** The key and chords of `song`'s bar `bar`. */
export function harmonyAt(song: Song, bar: number): { key: Key; slots: ChordSlot[] } {
  const { section, slots } = arrangeTarget(song, bar);
  return { key: section.key, slots };
}

export function arrangeBar(song: Song, bar: number): BarEvents {
  const sectionIndex = sectionIndexAt(song, bar);
  const section = song.sections[sectionIndex];
  if (!section) throw new Error(`No section for bar ${bar}`);
  const barInSection = bar - section.startBar;
  const key = section.key;
  const slots = chordSlots(section, barInSection);
  const L = section.layers;
  const rng = createRng((song.seed * 7919 + bar * 104729) >>> 0);

  // The figure ties the next chord's root over the bar line, so each bar needs to know whether
  // its neighbours carry the same layer.
  const figureContext = (layer: "bass"): FigureContext => {
    const prev = bar > 0 ? song.sections[sectionIndexAt(song, bar - 1)] : undefined;
    const nextBar = bar + 1 < song.totalBars ? arrangeTarget(song, bar + 1) : undefined;
    return {
      key,
      slots,
      next:
        nextBar?.section.layers[layer] && nextBar.section.key === key
          ? nextBar.slots[0]
          : undefined,
      heldIn: !!prev?.layers[layer] && prev.key === key,
      short: L.bassShort,
      pickup:
        L.bassShort &&
        barInSection === section.bars - 1 &&
        nextBar?.section.kind === "verse" &&
        nextBar.section.startBar === bar + 1,
    };
  };
  const profile = songSound(song);
  const parts = profile.parts;
  const voices = profile.voices;
  // Self Control's riff; in the intro the bass plays it too, in unison, two octaves down.
  const unison = L.riff && voices.riff === "unison";
  const notes: Record<MelodicTrack, Note[]> = {
    bass: !L.bass
      ? []
      : // Self Control's breaks: only its own bass holds a root under the stab.
        L.drums === "stab"
        ? song.bassStyle === "sc"
          ? breakBass(key, slots)
          : []
        : song.bassStyle === "tango"
          ? tangoBassLine(
              figureContext("bass"),
              tangoFigure(section),
              barInSection,
              tangoTied(section, barInSection),
            )
          : song.bassStyle === "sc"
            ? unison && section.kind === "intro"
              ? motifNotes(song.riff, barInSection, key, slots, "scale", 36, 0.95)
              : scBassLine(figureContext("bass"))
            : song.bassStyle === "yc"
              ? ycBassLine(figureContext("bass"), rng.fork("bass"), section.kind !== "prechorus")
              : song.bassStyle === "italo" || song.bassStyle === "night"
                ? italoBassLine(figureContext("bass"), song.bassStyle === "night", barInSection)
                : song.bassStyle === "faces"
                  ? facesBassLine(
                      figureContext("bass"),
                      barInSection,
                      section.kind === "chorus" || !!L.bassHeld,
                    )
                  : isEuroBass(song.bassStyle)
                    ? euroBassLine(song.bassStyle, figureContext("bass"), {
                        figure: euroFigure(section.kind),
                        barInSection,
                        sameChord:
                          barInSection > 0 &&
                          section.progression[(barInSection - 1) % section.progression.length]?.at(
                            -1,
                          ) === section.progression[barInSection % section.progression.length]?.[0],
                      })
                    : bassLine(song.bassStyle, figureContext("bass")),
    hook: L.hook
      ? motifNotes(
          song.hook,
          barInSection,
          key,
          slots,
          "scale",
          50,
          section.kind === "bridge" ? 1 : 0.8,
        )
      : [],
    pad: L.pad
      ? padChords(
          key,
          slots,
          // Faces' chorus brings sustained pads in over the stabs: louder than verse pads.
          section.kind === "break" ||
            (section.kind === "chorus" && L.stabs && parts?.stabs === "gated8")
            ? 0.75
            : // Get Closer's verse pads sit 3–5 dB under its choruses'.
              parts && section.kind === "verse"
              ? 0.4
              : 0.55,
          voices.pad,
        )
      : L.padSwell && barInSection >= section.bars - 2
        ? padSwell(padChords(key, slots, 0.55, voices.pad), barInSection - (section.bars - 2))
        : [],
    riff: !L.riff
      ? []
      : voices.riff === "echo"
        ? motifNotes(song.riff, barInSection, key, slots, "scale", 62, 0.95)
        : voices.riff === "pair"
          ? pairNotes(song.riff, barInSection, key)
          : unison
            ? // Around F♯3, two octaves over the bass (the MIDI transcription's guitar, §12).
              motifNotes(song.riff, barInSection, key, slots, "scale", 60, 0.8)
            : voices.riff === "sync"
              ? syncRiff(
                  song.riff,
                  barInSection,
                  key,
                  slots,
                  section.kind === "chorus" || section.kind === "outro",
                )
              : voices.riff === "run"
                ? runRiff(song.riff, barInSection, key)
                : voices.riff === "octave"
                  ? tangoRiff(
                      tangoBassLine(
                        figureContext("bass"),
                        tangoFigure(section),
                        barInSection,
                        tangoTied(section, barInSection),
                      ),
                    )
                  : motifNotes(
                      song.riff,
                      barInSection,
                      key,
                      slots,
                      "chord",
                      song.riffHigh ? 79 : 67,
                      0.85,
                    ),
    lead: [],
    leadOct: [],
    counter: [],
    arp: !L.arp
      ? []
      : voices.arp === "pulse"
        ? pulseNotes(key, slots)
        : voices.arp === "pairs"
          ? pairedArp(song.arp, barInSection, key, slots)
          : motifNotes(song.arp, barInSection, key, slots, "chord", 72, 0.5),
    stab: L.heldChords
      ? heldChords(key, slots)
      : !L.stabs
        ? []
        : L.drums === "stab"
          ? breakStab(key, slots)
          : voices.stabPatch === "glockenspiel"
            ? // Self Control's verse line, in the verses and with the riff in the outro.
              section.kind === "verse" || (section.kind === "outro" && L.riff)
              ? verseLine(key, slots, barInSection)
              : []
            : parts?.stabs === "gated8"
              ? voices.stabPatch === "pluck"
                ? pluckedStabs(key, slots, section.kind === "chorus" || section.kind === "outro")
                : gatedStabs(key, slots)
              : parts?.stabs === "follow"
                ? followStabs(key, slots)
                : barInSection % 4 === 0
                  ? stabChord(key, slots)
                  : [],
    seq: L.seq ? sequenceLine(song, key) : [],
    guitar: L.guitar ? guitarStrums(key, slots) : [],
    synth: [],
  };
  if (L.leadSynth) {
    const melody = song.sectionMelodies[sectionIndex];
    // Crazy Juliet's instrumental lead sits an octave over The Night's (F♯5–A♯5).
    const up = voices.synthPatch === "saw" ? 12 : 0;
    notes.synth = (melody?.bars[barInSection % melody.bars.length] ?? []).map((n) => ({
      ...n,
      midi: n.midi + up,
    }));
  }

  // Faces' plucked arpeggio joins for the second 8 bars of a loop section (faces.md §10.4).
  if (L.held && voices.arpPatch === "pluck" && (section.bars <= 8 || barInSection >= 8))
    notes.arp = facesArpeggio(key, slots);
  if (L.lead) {
    const melody = song.sectionMelodies[sectionIndex] ?? song.melodies[L.lead];
    const lead = melody.bars[barInSection % melody.bars.length] ?? [];
    notes.lead = lead.map((n) => ({ ...n }));
    if (L.leadStack) {
      // Across genres and in Euro-disco songs, the stacked voice keeps to the chord: a diatonic
      // 3rd can leave it (an A under C over C/E rubbed against the pads' G in an ear check,
      // 2026-11-12; Innocent Love's C♭ under E♭ over E♭m sounded better as B♭, 2026-11-13).
      // You Came's and Self Control's own stacks keep the 3rd: it sounded best there.
      const below =
        profile.crossGenre || GENRES[song.genre].stackOnChord ? chordToneBelow : thirdBelow;
      notes.leadOct = lead.map((n) => ({
        ...n,
        midi: below(key, slots, n),
        vel: n.vel * 0.6,
      }));
    } else if (L.leadDouble)
      notes.leadOct = lead.map((n) => ({ ...n, midi: n.midi + 12, vel: n.vel * 0.55 }));
  }
  // Innocent Love's piano answers the sung verse wherever the voice leaves room
  // (sandra-innocent-love.md §12): the record's verse 1 has 12 notes in 6 fills; ours sings
  // through every other bar, so its fills are fewer and fuller. 1–3 notes every other bar were
  // "not enough notes overall" (clip 10b).
  if (voices.synthPatch === "piano" && L.lead === "verse" && !L.leadSynth) {
    const next = bar + 1 < song.totalBars ? arrangeTarget(song, bar + 1) : undefined;
    const into = next?.section.key === key ? next.slots[0] : undefined;
    const late = barInSection >= section.bars / 2;
    notes.synth = pianoFill(key, slots, notes.lead, into, late, rng.fork("piano"));
  }
  const counter =
    L.counter && voices.countervoice === "none"
      ? (song.sectionCounters[sectionIndex] ?? song.counter)
      : null;
  if (L.counter && voices.countervoice === "pluck8")
    notes.counter = pluckedCountervoice(key, slots, rng.fork("counter"));
  if (L.counter && voices.countervoice === "comp") {
    // The push on bar B's 4a takes the next bar's chord, when the comp plays on there.
    const next = bar + 1 < song.totalBars ? arrangeTarget(song, bar + 1) : undefined;
    const pushed = next?.section.layers.counter ? next.slots[0] : undefined;
    notes.counter = chorusComp(key, slots, barInSection, pushed);
    // By ear the record's stabs "kinda sound like guitar chunking": the same chords strummed short
    // on the guitar track too, under the synth stab.
    notes.guitar = notes.counter.map((n) => ({
      step: n.step,
      dur: Math.min(n.dur, 1),
      midi: n.midi,
      vel: n.vel,
    }));
  }
  if (L.counter && voices.countervoice === "plucks") notes.counter = chorusPlucks(key, slots);
  if (L.counter && voices.countervoice === "arp8") {
    const next = bar + 1 < song.totalBars ? arrangeTarget(song, bar + 1) : undefined;
    notes.counter = arpCountervoice(key, slots, next?.slots[0], rng.fork("counter"));
  }
  if (counter)
    notes.counter = (counter.bars[barInSection % counter.bars.length] ?? []).map((n) => ({ ...n }));
  // Parts from a MIDI file replace the generated ones (midi.ts).
  for (const [track, bars] of Object.entries(song.imported?.notes ?? {})) {
    notes[track as MelodicTrack] = (bars[bar] ?? []).map((n) => ({ ...n }));
    if (track === "lead") notes.leadOct = [];
  }

  const isLastBar = barInSection === section.bars - 1;
  // A stop bar: the bass cuts off where the backbeat kit stops (Innocent Love after its hit on 2,
  // Crazy Juliet from 3&).
  const stop = profile.drums.groove?.stop;
  if (L.stop && isLastBar && stop && !song.imported?.notes?.bass) {
    const cut = stop === "hit2" ? 6 : 10;
    notes.bass = notes.bass
      .filter((n) => n.step < cut)
      .map((n) => ({ ...n, dur: Math.min(n.dur, cut - n.step - 0.05) }));
  }
  const importedDrums = song.imported?.drums;
  const drums = importedDrums
    ? (importedDrums[bar] ?? []).map((h) => ({ ...h }))
    : drumBar(L.drums, rng.fork("drums"), profile.drums, {
        kind: section.kind,
        barInSection,
        sectionStart: barInSection === 0 && sectionIndex > 0,
        lastBar: isLastBar,
        intro: section.kind === "intro",
        fill: section.fill && isLastBar,
        intoChorus: song.sections[sectionIndex + 1]?.kind === "chorus",
        stop: !!L.stop && isLastBar,
        castanets: !!L.castanets,
      });

  // Both songs end on a fade: ramp everything down over the final section's last 8 bars.
  if (section.fade) {
    const fadeBars = Math.min(8, section.bars);
    const into = barInSection - (section.bars - fadeBars);
    if (into >= 0) {
      const gain = (s: number) => Math.max(0.04, 1 - (into + s / 16) / fadeBars);
      for (const track of MELODIC_TRACKS) for (const n of notes[track]) n.vel *= gain(n.step);
      for (const h of drums) h.vel *= gain(h.step);
    }
  }

  return { bar, sectionIndex, section, barInSection, key, chords: slots, drums, notes };
}

// ── Bass and the sequenced figure ─────────────────────────────────────────────────────────────

/** Where each song's bass sits: TF G1–F♯2 (the MIDI transcription's G1 under the chorus IV),
 * DS A1–G♯2 (Demucs stems: B1, E2, A2), You Came F♯1–F2 (stems: A1 and B1 in the loop, F♯1 to E2
 * in the pre-chorus). An inverted chord puts its bass note there instead of its root. */
function bassRoot(style: BassStyle, key: Key, c: Chord): number {
  const [lo, hi] =
    style === "tf"
      ? [31, 42]
      : style === "yc"
        ? [30, 41]
        : style === "ds"
          ? [33, 44]
          : // Self Control's is the lowest of all, C♯1–B1 (branigan-self-control.md §4.2).
            style === "sc"
            ? [25, 36]
            : // Hypnotic Tango's riff, G♭1–F2 (my-mine-hypnotic-tango.md §4.4).
              style === "tango"
              ? [30, 41]
              : // The Italo basses: The Night E♭1–G♭2, Get Closer A1–E2, Faces E1–A1.
                [28, 40];
  let root = nearestWithPc(mod12(key.tonic + (c.bass ?? c.root)), (lo + hi) / 2);
  while (root > hi) root -= 12;
  while (root < lo) root += 12;
  return root;
}

/** Which pitch an onset of the figure takes: the current chord's, the approach note, or the next
 * chord's (anticipated). */
type FigureRole = "root" | "approach" | "next";
interface FigureHit {
  step: number;
  dur: number;
  role: FigureRole;
}

/**
 * The signature figure both songs run on: transcribed from Demucs stems (DS long version
 * 4:10–4:46) and confirmed note for note by a True Faith MIDI transcription ("Sequence Bass").
 * Legato 8ths on the root, a 16th hiccup on beat 4 with an approach note on 4e, and the next
 * chord's root a 16th early on 4a, tied over the bar line and struck again on 1e:
 *
 *    1  e  &  a  2  e  &  a  3  e  &  a  4  e  &  a
 *   (N) R  R  -  R  -  R  -  R  -  R  -  R  A  -  N
 *
 * `heldIn` is false when the previous bar didn't anticipate this one (it then starts on the
 * downbeat, as TF's does where the bass enters); `tieOut` is false when the next bar has no bass.
 */
function figure(heldIn: boolean, tieOut: boolean): FigureHit[] {
  const hits: FigureHit[] = [];
  if (!heldIn) hits.push({ step: 0, dur: 1, role: "root" });
  hits.push({ step: 1, dur: 1, role: "root" }, { step: 2, dur: 2, role: "root" });
  for (const step of [4, 6, 8, 10]) hits.push({ step, dur: 2, role: "root" });
  hits.push({ step: 12, dur: 1, role: "root" }, { step: 13, dur: 2, role: "approach" });
  hits.push(tieOut ? { step: 15, dur: 2, role: "next" } : { step: 15, dur: 1, role: "root" });
  return hits;
}

/**
 * The 4e note, by the move to the next root as the line actually travels (DS: Demucs stems; TF: the
 * MIDI transcription):
 * - a 4th up: the scale step below the target (A→C→D, and A→C♯→D over a major V);
 * - a 5th up or a 4th/5th down: the scale step above the root (G→A→D, F→G→C, A→B→E);
 * - a major 3rd up: the step in between (B♭→C→D); DS also fills a major 3rd down (E→D→C);
 * - anything else (a step, a minor 3rd: D→D→F, E→E→G, C→C→A): the root.
 */
function approachNote(
  style: BassStyle,
  key: Key,
  chord: Chord,
  root: number,
  next: number,
): number {
  const move = next - root;
  const scale = scaleForChord(key, chord);
  const stepFrom = (from: number, dir: 1 | -1) => {
    for (let d = 1; d <= 2; d++) if (scale.includes(mod12(from + dir * d))) return from + dir * d;
    return root;
  };
  if (move === 5) return stepFrom(next, -1);
  if (move === 7 || move === -5 || move === -7) return stepFrom(root, 1);
  if (move === 4) return stepFrom(root, 1);
  if (move === -4 && style === "ds") return stepFrom(root, -1);
  return root;
}

interface FigureContext {
  key: Key;
  slots: readonly ChordSlot[];
  next: ChordSlot | undefined;
  heldIn: boolean;
  /** Staccato 8ths (TF's turnarounds and outro). */
  short: boolean;
  /** The bar before a verse after a staccato turnaround: TF's pickup run (see bassLine). */
  pickup: boolean;
}

function slotAt(slots: readonly ChordSlot[], step: number): ChordSlot | undefined {
  return slots.find((s) => step >= s.step && step < s.step + s.length) ?? slots[0];
}

function bassLine(style: BassStyle, ctx: FigureContext): Note[] {
  const out: Note[] = [];
  const nextRoot = ctx.next ? bassRoot(style, ctx.key, ctx.next.chord) : undefined;
  // TF's pickup into a verse (MIDI bars 46 and 76): three beats' rest, then on beat 4 the root,
  // the next root's 4th and 5th, and the next root on 4a, tied over.
  const last = ctx.slots.at(-1);
  if (ctx.pickup && nextRoot !== undefined && last) {
    const root = bassRoot(style, ctx.key, last.chord);
    return [root, nextRoot + 5, nextRoot + 7, nextRoot].map((midi, i) => ({
      step: 12 + i,
      dur: i === 3 ? 1.95 : 0.9,
      midi,
      vel: i === 0 ? 1 : 0.85,
    }));
  }
  for (const hit of figure(ctx.heldIn, nextRoot !== undefined)) {
    const slot = slotAt(ctx.slots, hit.step);
    if (!slot) continue;
    const root = bassRoot(style, ctx.key, slot.chord);
    const midi =
      hit.role === "next"
        ? (nextRoot ?? root)
        : hit.role === "approach"
          ? approachNote(style, ctx.key, slot.chord, root, nextRoot ?? root)
          : root;
    const onBeat = hit.step % 4 === 0;
    out.push({
      step: hit.step,
      dur: ctx.short ? Math.min(1, hit.dur) - 0.05 : hit.dur - 0.05,
      midi,
      vel: onBeat ? 1 : hit.dur < 2 ? 0.8 : 0.88,
    });
  }
  return out;
}

/**
 * You Came's bass (analysis §6.3): legato 8ths on the root, re-struck every 8th, the "&"s a little
 * stronger than the beats (an off-beat pump). In loop bars it repeats the root as a 16th on 4a in
 * about two thirds of the bars; unlike the TF/DS figure it never anticipates the next chord. A bar
 * with two chords changes on beat 3, except that a root-position tonic is pushed an 8th early and
 * drops an octave on beat 4 (the bar into the pre-chorus: B B B E E E E₁ E₁). A ii bar hops up
 * the octave on beats 2 and 4, and a v bar walks: root, a step up, root, then two steps down.
 *
 *            1  e  &  a  2  e  &  a  3  e  &  a  4  e  &  a
 *   loop     R  -  R  -  R  -  R  -  R  -  R  -  R  -  R  R
 *   ii       R  -  R  -  R8 -  R  -  R  -  R  -  R8 -  R  -
 *   v        R  -  R  -  +1 -  +1 -  R  -  R  -  −1 -  −2 -
 */
function ycBassLine(ctx: FigureContext, rng: Rng, loop: boolean): Note[] {
  const [first, second] = ctx.slots;
  if (!first) return [];
  const pushed = second?.chord.numeral === "I";
  const change = second ? (pushed ? 6 : second.step) : 16;
  const out: Note[] = [];
  for (let step = 0; step < 16; step += 2) {
    const c = (step >= change && second ? second : first).chord;
    let midi = bassRoot("yc", ctx.key, c);
    if (!second && c.numeral === "ii" && (step === 4 || step === 12)) midi += 12;
    if (!second && c.numeral === "v") {
      const scale = notesInRange(scaleForChord(ctx.key, c), midi - 5, midi + 3);
      const at = scale.indexOf(midi);
      const by = step === 4 || step === 6 ? 1 : step === 12 ? -1 : step === 14 ? -2 : 0;
      midi = scale[at + by] ?? midi;
    }
    if (pushed && step >= 12 && midi - 12 >= 28) midi -= 12;
    out.push({ step, dur: 1.9, midi, vel: step % 4 === 0 ? 0.85 : 0.95 });
  }
  const last = out.at(-1);
  if (loop && !second && last && rng.chance(0.67)) {
    // Cut short, so the 4a is struck afresh.
    last.dur = 0.6;
    out.push({ step: 15, dur: 0.95, midi: last.midi, vel: 0.95 });
  }
  if (ctx.short) for (const n of out) n.dur = Math.min(0.95, n.dur);
  return out;
}

/**
 * The Italo root 8ths (Get Closer §5, The Night §5): every 8th re-struck on the chord's bass note
 * (a slash chord's, so Get Closer's pads move over a bass of their own), the off-beats a little
 * stronger, no anticipations and no pickups. The tone (genres.ts `bassTone`) makes Get Closer's a
 * plucked decay and The Night's legato. With `lifts`, The Night's octave lifts: on 2& and 3 of
 * each 4-bar loop's first bar, and on the last 8th before the bass changes note.
 *
 *            1  e  &  a  2  e  &  a  3  e  &  a  4  e  &  a
 *   plain    R  -  R  -  R  -  R  -  R  -  R  -  R  -  R  -
 *   lifts    R  -  R  -  R  -  R8 -  R8 -  R  -  R  -  R8 -   (bar 1 of 4, before a change)
 */
function italoBassLine(ctx: FigureContext, lifts: boolean, barInSection: number): Note[] {
  const out: Note[] = [];
  const nextRoot = ctx.next ? bassRoot("italo", ctx.key, ctx.next.chord) : undefined;
  for (let step = 0; step < 16; step += 2) {
    const slot = slotAt(ctx.slots, step);
    if (!slot) continue;
    let midi = bassRoot("italo", ctx.key, slot.chord);
    if (lifts) {
      const following =
        step === 14
          ? nextRoot
          : bassRoot("italo", ctx.key, slotAt(ctx.slots, step + 2)?.chord ?? slot.chord);
      const loopStart = barInSection % 4 === 0 && (step === 6 || step === 8);
      if (loopStart || (following !== undefined && following !== midi)) midi += 12;
    }
    out.push({ step, dur: ctx.short ? 0.95 : 1.8, midi, vel: step % 4 === 0 ? 0.85 : 1 });
  }
  return out;
}

/**
 * Faces' bass (§5): a two-bar staccato figure on the chord's bass note, short notes on the four
 * beats in one bar and on 1&, 2& and 3& in the next, each bar rolling legato into the next root on
 * 4&, tied over the bar line. Every other pair hops up an octave on the on-beat bar's beat 4 and
 * takes the pickup in that octave. In choruses, the dark sustained bass: the root held for each
 * chord.
 *
 *            1  e  &  a  2  e  &  a  3  e  &  a  4  e  &  a
 *   on       R  -  -  -  R  -  -  -  R  -  -  -  R  -  N  ~
 *   off      ~  -  R  -  -  -  R  -  -  -  R  -  -  -  N  ~
 */
function facesBassLine(ctx: FigureContext, barInSection: number, sustained: boolean): Note[] {
  if (sustained) {
    return ctx.slots.map((s) => ({
      step: s.step,
      dur: s.length - 0.1,
      midi: bassRoot("faces", ctx.key, s.chord),
      vel: 0.9,
    }));
  }
  const offBar = barInSection % 2 === 1;
  const hop = !offBar && barInSection % 4 === 2;
  const out: Note[] = [];
  for (const step of offBar ? [2, 6, 10] : [0, 4, 8, 12]) {
    // The downbeat is the last bar's 4& tied over.
    if (step === 0 && ctx.heldIn) continue;
    const slot = slotAt(ctx.slots, step);
    if (!slot) continue;
    const midi = bassRoot("faces", ctx.key, slot.chord) + (hop && step === 12 ? 12 : 0);
    out.push({ step, dur: 0.9, midi, vel: step % 4 === 0 ? 0.95 : 0.9 });
  }
  const last = slotAt(ctx.slots, 14);
  const next = ctx.next ? bassRoot("faces", ctx.key, ctx.next.chord) : undefined;
  const pickup = next ?? (last ? bassRoot("faces", ctx.key, last.chord) : undefined);
  if (pickup !== undefined) {
    out.push({
      step: 14,
      dur: next !== undefined ? 2.4 : 1.8,
      midi: pickup + (hop ? 12 : 0),
      vel: 0.9,
    });
  }
  if (ctx.short) for (const n of out) n.dur = Math.min(0.95, n.dur);
  return out;
}

/** Self Control's bass in a break: the root from beat 2, held under the stab. */
function breakBass(key: Key, slots: readonly ChordSlot[]): Note[] {
  const slot = slotAt(slots, 4);
  if (!slot) return [];
  return [{ step: 4, dur: 11, midi: bassRoot("sc", key, slot.chord), vel: 0.5 }];
}

/**
 * Self Control's bass (branigan-self-control.md §12, by ear): 8ths on the chord's bass note,
 * bouncing between it and its octave, both as loud, each ringing into the next. Very
 * low (C♯1–B1). Every change lands on beat 1: no anticipations.
 *
 *            1  e  &  a  2  e  &  a  3  e  &  a  4  e  &  a
 *            R  .  R8 .  R  .  R8 .  R  .  R8 .  R  .  R8 .
 */
function scBassLine(ctx: FigureContext): Note[] {
  const out: Note[] = [];
  for (let step = 0; step < 16; step += 2) {
    const slot = slotAt(ctx.slots, step);
    if (!slot) continue;
    const root = bassRoot("sc", ctx.key, slot.chord);
    const up = step % 4 === 2;
    // Each note rings to the next, its filter struck open and darkening (the tone's sweep).
    out.push({ step, dur: 1.8, midi: up ? root + 12 : root, vel: 0.95 });
  }
  if (ctx.short) for (const n of out) n.dur = Math.min(0.9, n.dur);
  return out;
}

/** Hypnotic Tango's riff, part of the bass (by ear, 2026-12-01): its line doubled at B♭3, two
 * octaves up, with the 5th above each note, into the riff patch's echo. */
function tangoRiff(bass: readonly Note[]): Note[] {
  return bass.flatMap((n) => [
    { ...n, midi: n.midi + 24, vel: n.vel * 0.8 },
    { ...n, midi: n.midi + 31, vel: n.vel * 0.55 },
  ]);
}

/** Quiet chords held through each chord of the bar, around C4–C5 (Hypnotic Tango's hooks). */
function heldChords(key: Key, slots: readonly ChordSlot[]): Note[] {
  return slots.flatMap((s) =>
    voiceChord(chordPitchClasses(key, s.chord), 66).map((midi) => ({
      step: s.step,
      dur: s.length - 0.1,
      midi,
      vel: 0.4,
    })),
  );
}

/** Hypnotic Tango's chorus plucks: the chord voiced around C5–C6, short, on 1, 1a, 3, 3a and 4e. */
function chorusPlucks(key: Key, slots: readonly ChordSlot[]): Note[] {
  return [0, 3, 8, 11, 13].flatMap((step) => {
    const slot = slotAt(slots, step);
    if (!slot) return [];
    return voiceChord(chordPitchClasses(key, slot.chord), 79).map((midi) => ({
      step,
      dur: 0.9,
      midi,
      vel: step % 8 === 0 ? 0.6 : 0.5,
    }));
  });
}

/** Which of Hypnotic Tango's bass figures a section plays: the walk in its choruses, the hook's
 * held bars in its instrumental hooks, the riff everywhere else. */
function tangoFigure(section: Section): TangoFigure {
  if (section.kind === "chorus" || section.kind === "outro" || section.kind === "prechorus")
    return "walk";
  return section.layers.drums === "tango" ? "hook" : "riff";
}

type TangoFigure = "riff" | "walk" | "hook";

/** Whether the bar before, in the same section, split into two chords: the walk then held its
 * octave over the bar line. */
function tangoTied(section: Section, barInSection: number): boolean {
  if (barInSection === 0) return false;
  const p = section.progression;
  return (p[(barInSection - 1) % p.length]?.length ?? 0) > 1;
}

/**
 * Hypnotic Tango's bass (my-mine-hypnotic-tango.md §4): the root and its octave in fixed,
 * syncopated figures with rests and held notes, never running 8ths.
 * - The riff, two bars: the root on 1, the octave on 2, the root on 2& held to 3a, the root on 4,
 *   the octave on 4&; then the root held for a quarter, the octave on 2 and on 3, the root on 3&
 *   held, a rest on 4a.
 * - The hook: the riff's first bar, then the root held through the bar.
 * - The chorus's walk: a two-chord bar plays the root on 1 and 1&, its octave on 2&, the second
 *   root on 3 and 4 and its octave on 4&, held over the bar line, so a one-chord bar after it
 *   enters on 1&: the root, again on 2, the octave on 3, the step above the next root on 3&, and
 *   the next root on 4. The walk sits higher, D2–G2.
 * A chord change inside a riff bar cuts the held note and strikes the new root there.
 *
 *            1  e  &  a  2  e  &  a  3  e  &  a  4  e  &  a
 *   riff A   R  -  .  .  R8 -  R  -  -  -  -  -  R  -  R8 -
 *   riff B   R  -  -  -  R8 -  .  .  R8 -  R  -  -  -  -  .
 *   walk 2   R  -  R  -  -  -  R8 -  S  -  -  -  S  -  S8 ~
 *   walk 1   ~  ~  R  -  R  -  -  -  R8 -  A  -  N  -  -  -
 */
function tangoBassLine(
  ctx: FigureContext,
  figure: TangoFigure,
  barInSection: number,
  tied: boolean,
): Note[] {
  const { key, slots } = ctx;
  const [first, second] = slots;
  if (!first) return [];
  const walk = figure === "walk";
  const root = (slot: ChordSlot) => {
    const r = bassRoot("tango", key, slot.chord);
    // The walk's register: E♭2–G2 over the riff's A♭1–B♭1.
    return walk && r < 37 ? r + 12 : r;
  };
  const out: Note[] = [];
  const note = (step: number, dur: number, midi: number, vel = 0.95) =>
    out.push({ step, dur: dur - 0.15, midi, vel });
  if (walk) {
    if (second) {
      const a = root(first);
      const b = root(second);
      const at = second.step;
      note(0, 2, a);
      note(2, Math.min(4, at - 2), a);
      if (at > 6) note(6, at - 6, a + 12, 0.9);
      note(at, Math.min(4, 16 - at), b);
      if (at <= 8) note(12, 2, b);
      note(14, ctx.next ? 4 : 2, b + 12, 0.9);
    } else {
      const r = root(first);
      const nextRoot = ctx.next ? root(ctx.next) : r;
      const scale = notesInRange(scaleForChord(key, first.chord), nextRoot + 1, nextRoot + 3);
      if (!tied) note(0, 2, r);
      note(2, 2, r);
      note(4, 4, r);
      note(8, 2, r + 12, 0.9);
      note(10, 2, scale[0] ?? nextRoot + 2, 0.9);
      note(12, 4, nextRoot);
    }
    if (ctx.short) for (const n of out) n.dur = Math.min(0.9, n.dur);
    return out;
  }
  const odd = barInSection % 2 === 1;
  if (odd && (figure === "hook" || !second)) {
    const r = root(first);
    if (figure === "hook") note(0, 16, r, 0.9);
    else {
      note(0, 4, r);
      note(4, 2, r + 12, 0.9);
      note(8, 2, r + 12, 0.9);
      note(10, 5, r);
    }
  } else {
    // Riff bar A, with a held note cut where a second chord comes in.
    const r = (step: number) => root(slotAt(slots, step) ?? first);
    for (const [step, dur, up] of [
      [0, 2, 0],
      [4, 2, 12],
      [6, 6, 0],
      [12, 2, 0],
      [14, 2, 12],
    ] as const) {
      const change = second && second.step > step && second.step < step + dur ? second.step : 16;
      note(step, Math.min(dur, change - step), r(step) + up, up ? 0.9 : 0.95);
      if (change < 16 && second) note(change, step + dur - change, root(second));
    }
  }
  if (ctx.short) for (const n of out) n.dur = Math.min(0.9, n.dur);
  return out;
}

// ── The Euro-disco riff basses ────────────────────────────────────────────────────────────────

const EURO_BASSES: readonly EuroBassStyle[] = ["innocent", "heaven", "juliet"];

function isEuroBass(style: BassStyle): style is EuroBassStyle {
  return (EURO_BASSES as readonly BassStyle[]).includes(style);
}

/** Which of a Euro-disco bass's figures a section plays: the chorus's in choruses, their tags,
 * breaks, bridges and the outro; the pre-chorus's; the verse's everywhere else. */
type EuroFigure = "verse" | "pre" | "chorus";

function euroFigure(kind: SectionKind): EuroFigure {
  if (kind === "prechorus") return "pre";
  return kind === "chorus" || kind === "outro" || kind === "bridge" || kind === "break"
    ? "chorus"
    : "verse";
}

/** The chord's bass note (a slash chord's own) in [lo, hi]. */
function rootIn(key: Key, c: Chord, lo: number, hi: number): number {
  let root = nearestWithPc(mod12(key.tonic + (c.bass ?? c.root)), (lo + hi) / 2);
  while (root > hi) root -= 12;
  while (root < lo) root += 12;
  return root;
}

/** The scale note next to `from`, below (−1) or above (+1), in the scale over `c`. */
function scaleStep(key: Key, c: Chord, from: number, dir: 1 | -1): number {
  const scale = scaleForChord(key, c);
  for (let d = 1; d <= 3; d++) if (scale.includes(mod12(from + dir * d))) return from + dir * d;
  return from + dir * 2;
}

/** A Euro-disco bass's onset: its 16th, length, pitch and level. */
type EuroHit = readonly [step: number, dur: number, midi: number, vel: number];

interface EuroBassContext {
  figure: EuroFigure;
  barInSection: number;
  /** This bar's first chord is the one the bar before ended on (a chord's second bar). */
  sameChord: boolean;
}

/**
 * The Euro-disco riff basses (docs/references/sandra-*.md §5). They leave rests, usually on 2 and 4
 * where the snare is, and change figure between the verse and the chorus.
 *
 * Crazy Juliet ("juliet", A♯1–A2, the chorus an octave down in D♯1–D2): a held root re-struck on
 * 1, &, 2&, 2a and 3&, a lower neighbour on 3e and the bar's loudest note, a pickup on 4& into the
 * next root (verse); long notes on 1, 2&–2a and 4& (pre-chorus); a legato line, 1 – 2& – 4& with
 * the second chord gliding in on 3, or 1 – 3& – 4& on one chord (chorus).
 *
 *            1  e  &  a  2  e  &  a  3  e  &  a  4  e  &  a
 *   verse    R  -  R  -  -  -  R  R  -  N  R  -  .  .  P  -
 *   chorus   R  -  -  .  .  .  R  -  R2 -  -  .  .  .  P  -   (two chords)
 *            R  -  -  .  .  .  .  .  .  .  R  -  -  -  P  -   (one chord)
 *
 * Heaven Can Wait ("heaven", the verse's root in E1–D♯2 and its riff up an octave and a 7th, the
 * chorus in G♯1–G2): a two-bar verse riff, the root on 1 and 1&, the 5th on 2&,
 * the ♭7 below on 3 and above on 4, the next root a 16th early on 4a and held over; then the 5th,
 * ♭7 and 5th, and a chromatic approach on 4 and 4&. The chorus: the root on 1 and 1&, a lower
 * neighbour on 2&, the root on 3; a chord's first bar rests until a pickup on 4&–4a, its second
 * fills 2e and 3& and climbs the key's 3rd and 4th; into i the bass walks up chromatically. Beat 2
 * is always empty.
 *
 *            1  e  &  a  2  e  &  a  3  e  &  a  4  e  &  a
 *   verse A  R  -  R  -  .  .  5  -  ♭7 -  .  .  ♭7 -  ♭7 N→
 *   verse B  ~  -  R  -  .  .  5  -  ♭7 -  5  -  A  -  A  -
 *   chorus   R  -  R  -  .  .  N  -  R  -  .  .  .  .  P  P   (a chord's first bar)
 *            R  -  R  -  .  R  N  -  R  -  R  -  3  -  4  -   (its second)
 *
 * Innocent Love ("innocent", the verse on a pedal around B♭1, the chorus in D♭1–C2): the pedal on
 * 1, 2a, 3 and 3&, a step down on 4& (a 4th down every 4th bar; verse and pre-chorus). The chorus
 * is struck on 1, 1&, 2e (the loudest) and 3&, slurring down to the pentatonic neighbour on 2& and
 * back on 3, and reaching the next root through two notes on 4 and 4&, the leading tone into i.
 * The slurred notes play softer (the synth can't glide).
 *
 *            1  e  &  a  2  e  &  a  3  e  &  a  4  e  &  a
 *   verse    R  -  .  .  .  .  .  R  R  .  R  -  .  .  S  -
 *   chorus   R  -  R  -  .  R  N~ -  R~ .  R  -  A~ -  A~ -
 */
function euroBassLine(style: EuroBassStyle, ctx: FigureContext, e: EuroBassContext): Note[] {
  const { key, slots } = ctx;
  const chordAtStep = (step: number) => slotAt(slots, step)?.chord;
  const first = slots[0]?.chord;
  if (!first) return [];
  const hits: EuroHit[] = [];
  const [lo, hi] =
    style === "juliet"
      ? e.figure === "chorus"
        ? [27, 38]
        : [34, 45]
      : style === "heaven"
        ? e.figure === "chorus"
          ? [32, 43]
          : [28, 39]
        : e.figure === "chorus"
          ? [25, 36]
          : [30, 41];
  const root = (step: number) => rootIn(key, chordAtStep(step) ?? first, lo, hi);
  const next = ctx.next ? rootIn(key, ctx.next.chord, lo, hi) : undefined;
  const tonicChord = { numeral: "i", root: 0, quality: "min" as const };
  const tonic = rootIn(key, tonicChord, lo, hi);
  const intoTonic = !!ctx.next && ctx.next.chord.root === 0 && ctx.next.chord.bass === undefined;

  if (style === "juliet") {
    // The pickup leans into the next root from the side it comes from.
    const pickup = (from: number): number => {
      const to = next ?? from;
      const c = ctx.next?.chord ?? chordAtStep(14) ?? first;
      if (to > from) return scaleStep(key, c, to, -1);
      if (to < from) return scaleStep(key, c, to, 1);
      // Back to the same root: the whole step under it (the verse's Mixolydian ♭7).
      return from - 2;
    };
    if (e.figure === "verse") {
      const r = root(0);
      hits.push([0, 2, r, 0.95], [2, 4, r, 0.8], [6, 1, root(6), 0.8], [7, 2, root(7), 0.8]);
      hits.push([9, 1, scaleStep(key, chordAtStep(9) ?? first, root(9), -1), 0.6]);
      hits.push([10, 2, root(10), 0.8], [14, 2, pickup(root(14)), 1]);
    } else if (e.figure === "pre") {
      hits.push([0, 3, root(0), 0.95], [6, 1, root(6), 0.8], [7, 3, root(7), 0.8]);
      hits.push([14, 2, pickup(root(14)), 0.9]);
    } else if (slots.length > 1) {
      hits.push([0, 6, root(0), 0.95], [6, 2, root(6), 0.85], [8, 6, root(8), 0.6]);
      hits.push([14, 2, pickup(root(14)), 0.9]);
    } else {
      hits.push([0, 10, root(0), 0.95], [10, 4, root(10), 0.85], [14, 2, pickup(root(14)), 0.9]);
    }
  } else if (style === "heaven") {
    const r = root(0);
    if (e.figure !== "chorus") {
      if (e.barInSection % 2 === 0) {
        // The next root a 16th early on 4a, held over (an octave up while the chord stays).
        const to = next === undefined ? r : mod12(next - r) === 0 ? r + 12 : next;
        hits.push([0, 2, r, 0.95], [2, 2, r, 0.85], [6, 2, r + 7, 0.85], [8, 2, r - 2, 0.9]);
        hits.push([12, 2, r + 10, 0.85], [14, 1, r + 10, 0.8], [15, 2, to, 0.9]);
      } else {
        const to = next ?? r;
        if (!ctx.heldIn) hits.push([0, 2, r, 0.95]);
        hits.push([2, 2, r, 0.85], [6, 2, r + 7, 0.85], [8, 2, r + 10, 0.85], [10, 2, r + 7, 0.8]);
        hits.push([12, 2, to - 2, 0.85], [14, 2, to - 1, 0.9]);
      }
    } else {
      const c = chordAtStep(0) ?? first;
      const n = scaleStep(key, c, r, -1);
      hits.push([0, 2, r, 1], [2, 2, r, 0.85]);
      if (!e.sameChord) {
        hits.push([6, 2, n, 0.85], [8, 2, root(8), 0.95]);
        // The tonic's pickup climbs to its 3rd and 4th; other chords' fall to the neighbour.
        if (!intoTonic || r === tonic) {
          const up = (c.root === 0 ? [3, 5] : [n - r, 0]).map((i) => root(14) + i);
          hits.push([14, 1, up[0] ?? r, 0.8], [15, 2, up[1] ?? r, 0.85]);
        }
      } else {
        const scale = scaleForChord(key, tonicChord);
        const degree = (i: number) => nearestWithPc(scale[i] ?? key.tonic, 31);
        hits.push([5, 1, r, 0.9], [6, 2, n, 0.85], [8, 2, root(8), 0.95], [10, 2, root(10), 0.85]);
        if (!intoTonic || r === tonic) hits.push([12, 2, degree(2), 0.85], [14, 2, degree(3), 0.9]);
      }
      // Into i: a chromatic walk up, B♭–B–C♯–D → E♭ in E♭ minor.
      if (intoTonic && r !== tonic) {
        for (const [step, by] of [
          [12, -5],
          [13, -4],
          [14, -2],
          [15, -1],
        ] as const)
          hits.push([step, 1, tonic + by, 0.85]);
      }
    }
  } else {
    const r = root(0);
    if (e.figure !== "chorus") {
      const s = scaleStep(key, chordAtStep(12) ?? first, root(12), -1);
      hits.push(
        [0, 2, r, 0.95],
        [7, 1, root(7), 0.75],
        [8, 2, root(8), 0.9],
        [10, 2, root(10), 0.85],
      );
      if (e.barInSection % 4 === 3) hits.push([12, 2, s, 0.85], [14, 2, root(14) - 5, 0.9]);
      else hits.push([14, 2, s, 0.9]);
    } else {
      const pent = (key.mode === "minor" ? [0, 3, 5, 7, 10] : [0, 2, 4, 7, 9]).map((i) =>
        mod12(key.tonic + i),
      );
      const pentStep = (from: number, dir: 1 | -1) => {
        for (let d = 1; d <= 4; d++)
          if (pent.includes(mod12(from + dir * d))) return from + dir * d;
        return from + dir * 2;
      };
      const r14 = root(14);
      // Two notes into the next root: the tonic, or the leading tone when the next root is it.
      const a2 = next === undefined ? r14 : intoTonic ? tonic - 1 : tonic;
      const toward = pentStep(r14, a2 < r14 ? -1 : 1);
      const a1 = next === undefined ? pentStep(r14, -1) : toward === a2 ? r14 : toward;
      hits.push([0, 2, r, 0.9], [2, 3, r, 0.8], [5, 1, r, 1], [6, 2, pentStep(r, -1), 0.6]);
      hits.push([8, 2, root(8), 0.6], [10, 2, root(10), 0.85], [12, 2, a1, 0.6], [14, 2, a2, 0.65]);
    }
  }
  return hits.map(([step, dur, midi, vel]) => ({
    step,
    dur: (ctx.short ? Math.min(1, dur) : dur) - 0.05,
    midi,
    vel,
  }));
}

/** The Night's two-note riff (`generatePair`): the tonic around F4 (idx 1) and the 7th below it
 * (idx 0), whatever the chord. */
function pairNotes(motif: Motif, barInSection: number, key: Key): Note[] {
  const offset = (barInSection % motif.bars) * 16;
  const tonic = nearestWithPc(key.tonic, 65);
  return motif.notes
    .filter((n) => n.step >= offset && n.step < offset + 16)
    .map((n) => ({
      step: n.step - offset,
      dur: n.dur,
      midi: n.idx === 1 ? tonic : tonic - 2,
      vel: n.vel * 0.9,
    }));
}

/**
 * The Night's chorus countervoice (the-night.md §10.2): a plucked note on every off-beat 8th and on
 * some beats, in the voice's register (A♭4–E♭5 on the record), stepping down through the chord's
 * tones (its added 9th, 4th or 7th included) over the bar.
 *
 *            1  e  &  a  2  e  &  a  3  e  &  a  4  e  &  a
 *            ?  -  x  -  ?  -  x  -  ?  -  x  -  ?  -  x  -   (x always, ? some bars)
 */
function pluckedCountervoice(key: Key, slots: readonly ChordSlot[], rng: Rng): Note[] {
  const out: Note[] = [];
  const beats = [0, 4, 8, 12].filter((s) => rng.chance(s === 0 || s === 12 ? 0.5 : 0.3));
  const steps = [...beats, 2, 6, 10, 14].sort((a, b) => a - b);
  let i = 0;
  let current: ChordSlot | undefined;
  for (const step of steps) {
    const slot = slotAt(slots, step);
    if (!slot) continue;
    if (slot !== current) {
      current = slot;
      i = 0;
    }
    const tones = notesInRange(chordPitchClasses(key, slot.chord), 67, 76).reverse();
    const midi = tones[Math.min(i, tones.length - 1)] ?? tones[0];
    if (midi === undefined) continue;
    // Each note rings on for most of a bar (the envelope fades it), overlapping the next.
    out.push({ step, dur: 8, midi, vel: step % 4 === 2 ? 0.8 : 0.6 });
    // Down through the tones, once per off-beat; a beat repeats its neighbour.
    if (step % 4 === 2) i = (i + 1) % Math.max(1, tones.length);
  }
  return out;
}

/**
 * Get Closer's chorus countervoice (get-closer.md §10): a rest on beat 1, then 8ths from beat 2, up
 * the chord from its root in C6–B6 (root, 3rd, 5th) and back down, or on up through the 6th and
 * 7th; the last 8th is a tone of the next chord. Each note rings about a quarter, overlapping the
 * next.
 *
 *            1  e  &  a  2  e  &  a  3  e  &  a  4  e  &  a
 *            -  -  -  -  R  -  3  -  5  -  3  -  R  -  N  -   (or R 3 5 6 7 6)
 */
function arpCountervoice(
  key: Key,
  slots: readonly ChordSlot[],
  next: ChordSlot | undefined,
  rng: Rng,
): Note[] {
  const out: Note[] = [];
  const climb = rng.chance(0.3);
  let last: number | undefined;
  [4, 6, 8, 10, 12, 14].forEach((step, i) => {
    const slot = slotAt(slots, step);
    if (!slot) return;
    // The root nearest D6, so the arpeggio stays around C6–B6 (Em, C and D bars: E G B, C E G A B,
    // D F♯ A on the record) in any key.
    const lo = nearestWithPc(mod12(key.tonic + slot.chord.root), 86);
    const up = notesInRange(scaleForChord(key, slot.chord), lo, lo + 12);
    const tones = notesInRange(chordPitchClasses(key, slot.chord), lo, lo + 12);
    let midi: number | undefined;
    if (i === 5 && next) {
      const target = last ?? lo;
      midi = closestTo(notesInRange(chordPitchClasses(key, next.chord), 82, 97), target);
    } else if (climb && i >= 3) {
      // On up through the 6th and the 7th, then back to the 6th.
      const fifth = tones[2] ?? lo;
      const above = up.filter((n) => n > fifth);
      midi = [above[0], above[1], above[0]][i - 3] ?? fifth;
    } else {
      midi = [tones[0], tones[1], tones[2], tones[1], tones[0], tones[1]][i];
    }
    if (midi === undefined) return;
    last = midi;
    out.push({ step, dur: 3.6, midi, vel: i === 0 ? 0.8 : 0.7 });
  });
  return out;
}

/**
 * Self Control's chorus comp (branigan-self-control.md §12, §13): the MIDI transcription's clean
 * guitar and electric piano, in a two-bar rhythm the record accents on the "a" of 4. Bar A holds
 * and syncopates (1a, 2, 2a, 3, 3e, 3a held, then a short hit on 4a); bar B runs straight 8ths with a
 * push on 4e, then pushes the next bar's chord on 4a, tied over the bar line, so bar A doesn't
 * strike its 1 (but the section's first bar does). The piano's upper structure (a minor chord as
 * its 7th without the root, A C♯ E on F♯m; the others as triads) in octave 5, over the guitar's
 * close triad around F♯4, marked `alt`.
 *
 *            1  e  &  a  2  e  &  a  3  e  &  a  4  e  &  a
 *   bar A    (~)      x  X  .  .  x  x  x  .  X  .  .  .  X
 *   bar B    x  .  x  .  x  .  x  .  x  .  x  .  x  X  .  N~
 */
function chorusComp(
  key: Key,
  slots: readonly ChordSlot[],
  barInSection: number,
  next: ChordSlot | undefined,
): Note[] {
  const barA = barInSection % 2 === 0;
  const hits: (readonly [number, number, number])[] = barA
    ? [
        ...(barInSection === 0 ? [[0, 2.9, 0.85] as const] : []),
        [3, 0.6, 0.72],
        [4, 2.4, 0.85],
        [7, 0.4, 0.68],
        [8, 0.7, 0.9],
        [9, 0.6, 0.68],
        [11, 3.6, 0.88],
        [15, 0.8, 1],
      ]
    : [
        [0, 0.8, 0.82],
        [2, 0.8, 0.82],
        [4, 0.8, 0.8],
        [6, 0.8, 0.8],
        [8, 0.8, 0.82],
        [10, 0.8, 0.8],
        [12, 0.8, 0.8],
        [13, 1.8, 0.78],
        [15, 3, 1],
      ];
  const out: Note[] = [];
  for (const [step, dur, vel] of hits) {
    const slot = !barA && step === 15 ? (next ?? slotAt(slots, step)) : slotAt(slots, step);
    if (!slot) continue;
    const pcs = chordPitchClasses(key, slot.chord);
    const iv = intervalsOf(slot.chord);
    const minorTriad = pcs.length === 3 && iv[1] === 3;
    const upper = minorTriad
      ? [pcs[1] ?? 0, pcs[2] ?? 0, mod12((pcs[0] ?? 0) + 10)]
      : pcs.slice(0, 3);
    // The record's spans G♯3 to G♯6 on C♯m, brightest at 1–2 kHz; by ear, octave 6 isn't needed.
    for (const midi of voiceChord(upper, 77)) out.push({ step, dur, midi, vel });
    for (const midi of voiceChord(pcs.slice(0, 3), 65))
      out.push({ step, dur, midi, vel: vel * 0.5, alt: true });
  }
  return out;
}

/**
 * Self Control's pre-chorus sequence (branigan-self-control.md §12): 16ths in pairs, each 8th a
 * scale step from the chord's root struck twice, the second softer, around F♯4 (the song's arp
 * motif picks the steps).
 */
function pairedArp(
  motif: Motif,
  barInSection: number,
  key: Key,
  slots: readonly ChordSlot[],
): Note[] {
  return motifNotes(motif, barInSection, key, slots, "scale", 66, 1)
    .filter((n) => n.step % 2 === 0)
    .flatMap((n) => [
      { step: n.step, dur: 0.5, midi: n.midi, vel: 0.55 },
      { step: n.step + 1, dur: 0.5, midi: n.midi, vel: 0.4 },
    ]);
}

/** The highest chord tone 3–7 semitones under a lead note (a 3rd, a 4th or a 5th): the stacked
 * voice in a song across genres. A triad leaves no gap wider than 5 semitones, so there is always
 * one; the diatonic 3rd is only a fallback. */
function chordToneBelow(key: Key, slots: readonly ChordSlot[], n: Note): number {
  const slot = slotAt(slots, n.step);
  if (!slot) return n.midi - 3;
  return (
    notesInRange(chordPitchClasses(key, slot.chord), n.midi - 7, n.midi - 3).at(-1) ??
    thirdBelow(key, slots, n)
  );
}

/**
 * Innocent Love's piano in the sung verses (by ear, sandra-innocent-love.md §12): a few notes
 * where the voice rests or holds, accenting the chord change. Counted on the record's verses, a
 * fill has 1 to 4 notes, mostly 1 or 2, the busiest late in the verse (here about 3, as ours
 * leaves room only every other bar), and its last note usually
 * lands on the next bar's downbeat. Here, from the 8th a beat after the bar's last sung onset
 * (sooner if it ends sooner): a walk up or down the coming chord's tones in the piano's
 * A♭4–A♭5, turning back at its ends, an 8th, a dotted 8th or a beat apart, drawn per fill (the same pair every
 * time was "too repetitive", clip 8a; then "more variety in the number of notes", clip 9b).
 * None when the voice sings past beat 4.
 */
function pianoFill(
  key: Key,
  slots: readonly ChordSlot[],
  lead: readonly Note[],
  into: ChordSlot | undefined,
  late: boolean,
  rng: Rng,
): Note[] {
  // The voice's last note may be held to the bar line: the piano comes in under its tail.
  const sung = Math.max(0, ...lead.map((n) => n.step + Math.min(n.dur, 4)));
  const from = Math.ceil(sung / 2) * 2;
  const chord = (into ?? slotAt(slots, 15))?.chord;
  if (from > 12 || !chord) return [];
  const tones = notesInRange(chordPitchClasses(key, chord), 68, 80);
  if (!tones.length) return [];
  const gap = rng.pick([2, 2, 2, 3, 4]);
  // On the downbeat (step 16, the next bar's 1) or ringing from the first free 8th.
  const end = rng.chance(0.7) ? 16 : from + rng.int(0, 1) * 2;
  const room = Math.floor((end - from) / gap) + 1;
  const wanted = rng.weighted<number>(
    late
      ? [
          [2, 1],
          [3, 3],
          [4, 5],
        ]
      : [
          [1, 1],
          [2, 2],
          [3, 4],
          [4, 3],
        ],
  );
  const count = Math.max(1, Math.min(wanted, room));
  // A walk over the chord's tones, turning back at the range's ends.
  let at = rng.int(0, tones.length - 1);
  let dir = rng.chance(0.5) ? 1 : -1;
  const picked: number[] = [];
  for (let i = 0; i < count; i++) {
    picked.push(tones[at]!);
    if (tones.length === 1) continue;
    if (at + dir < 0 || at + dir >= tones.length) dir = -dir;
    at += dir;
  }
  return picked.map((midi, i) => {
    const step = end - (count - 1 - i) * gap;
    return { step, dur: i === count - 1 ? 8 : gap, midi, vel: i === count - 1 ? 0.45 : 0.4 };
  });
}

/** A diatonic 3rd under a lead note: the stacked voice of You Came's choruses and Self Control's
 * backing voices. */
function thirdBelow(key: Key, slots: readonly ChordSlot[], n: Note): number {
  const slot = slotAt(slots, n.step);
  if (!slot) return n.midi - 3;
  const below = notesInRange(scaleForChord(key, slot.chord), n.midi - 6, n.midi - 1);
  return below.at(-2) ?? n.midi - 3;
}

/** TF's high sequencer: 16ths on the key's 5th (A4 in D minor), with the tonic a 4th above or the
 * 5th an octave above on the song's generated steps. It ignores the chords, as the recording does. */
function sequenceLine(song: Song, key: Key): Note[] {
  const pedal = nearestWithPc(mod12(key.tonic + 7), 69);
  const out: Note[] = [];
  song.sequence.tops.forEach((top, step) => {
    out.push({ step, dur: 0.6, midi: pedal, vel: step % 4 === 0 ? 0.75 : 0.6 });
    if (top) out.push({ step, dur: 0.6, midi: pedal + top, vel: 0.55 });
  });
  return out;
}

/**
 * TF's rhythm guitar (MIDI "Guitar", 6043 notes): a strum on every 16th, 3–4 strings in G3–G4,
 * changing on the bar line. The major III and IV are voiced as sus chords (F as G–C–F, G as
 * G–C–D). Down-strokes on the 8ths, up-strokes between.
 */
function guitarStrums(key: Key, slots: readonly ChordSlot[]): Note[] {
  const out: Note[] = [];
  for (const slot of slots) {
    const pcs = chordPitchClasses(key, slot.chord);
    const [root = 0, , fifth = 7] = pcs;
    const colour =
      slot.chord.quality === "maj" && slot.chord.numeral === "III"
        ? [root, mod12(root + 2), fifth]
        : slot.chord.quality === "maj" && slot.chord.numeral === "IV"
          ? [root, mod12(root + 5), fifth]
          : pcs;
    const voicing = notesInRange(colour, 55, 67).slice(-4);
    for (let step = slot.step; step < slot.step + slot.length; step++) {
      const down = step % 2 === 0;
      for (const midi of voicing) {
        out.push({ step, dur: 0.9, midi, vel: step % 4 === 0 ? 1 : down ? 0.85 : 0.6 });
      }
    }
  }
  return out;
}

// ── Motifs (riff, melodic bass, arp) ──────────────────────────────────────────────────────────

/**
 * Realises a contour motif over the current chords. "chord" ladders climb the chord tones (riff,
 * arp); "scale" ladders climb the scale from the chord root (melodic bass), so the same motif keeps
 * its shape on every chord.
 */
function motifNotes(
  motif: Motif,
  barInSection: number,
  key: Key,
  slots: readonly ChordSlot[],
  ladderKind: "chord" | "scale",
  base: number,
  level: number,
): Note[] {
  const offset = (barInSection % motif.bars) * 16;
  const out: Note[] = [];
  for (const n of motif.notes) {
    if (n.step < offset || n.step >= offset + 16) continue;
    const step = n.step - offset;
    const slot = slots.find((s) => step >= s.step && step < s.step + s.length) ?? slots[0];
    if (!slot) continue;
    const ladder = buildLadder(key, slot.chord, ladderKind, base);
    const midi = ladder[Math.min(ladder.length - 1, Math.max(0, n.idx))];
    if (midi === undefined) continue;
    out.push({ step, dur: n.dur, midi, vel: n.vel * level });
  }
  return out;
}

function buildLadder(key: Key, c: Chord, kind: "chord" | "scale", base: number): number[] {
  const rootPc = mod12(key.tonic + c.root);
  let root = nearestWithPc(rootPc, base);
  if (root > base) root -= 12;
  const pcs = kind === "chord" ? chordPitchClasses(key, c) : scaleForChord(key, c);
  return notesInRange(pcs, root, root + 30);
}

// ── Pad and stabs ─────────────────────────────────────────────────────────────────────────────

/** "octaves": The Night's pads, the triad stacked an octave up as well (they span C4–A♭6). "open":
 * Faces' chorus pads (faces.md §10.3), see openVoicing. */
function padChords(
  key: Key,
  slots: readonly ChordSlot[],
  vel: number,
  style: "close" | "octaves" | "open" = "close",
): Note[] {
  const octaves = style === "octaves";
  const out: Note[] = [];
  for (const slot of slots) {
    const pcs = chordPitchClasses(key, slot.chord);
    if (style === "open") {
      for (const midi of openVoicing(key, slot.chord)) {
        out.push({ step: slot.step, dur: slot.length - 0.1, midi, vel });
      }
      continue;
    }
    // No low root: the bass has it, and a C3-area pad note masks the bass's harmonics.
    for (const midi of voiceChord(pcs, 62)) {
      out.push({ step: slot.step, dur: slot.length - 0.1, midi, vel });
    }
    if (octaves) {
      for (const midi of voiceChord(pcs.slice(0, 3), 76)) {
        out.push({ step: slot.step, dur: slot.length - 0.1, midi, vel: vel * 0.55 });
      }
    }
  }
  return out;
}

/** Bar `i` (0 or 1) of a two-bar pad swell: each beat strikes the chord sounding then, from an
 * eighth of the pads' level up to all of it. The pads' slow attack and long release run the
 * strikes together. */
function padSwell(chords: readonly Note[], i: number): Note[] {
  return [0, 4, 8, 12].flatMap((step, beat) => {
    const level = (i * 4 + beat + 1) / 8;
    return chords
      .filter((n) => n.step <= step && step < n.step + n.dur + 0.1)
      .map((n) => ({ ...n, step, dur: Math.min(4, 16 - step) - 0.1, vel: n.vel * level }));
  });
}

/**
 * Faces' intro arpeggio (faces.md §10.4): on 8ths, the chord's root in octave 4, its octave and its
 * 5th, cycling and starting over at each chord change; a sus chord comes an 8th late, as the stab
 * does (F4 F5 C5 F4 F5 │ G4 G5 D5 over F–Gsus4).
 */
function facesArpeggio(key: Key, slots: readonly ChordSlot[]): Note[] {
  const out: Note[] = [];
  let i = 0;
  let current: ChordSlot | undefined;
  for (let step = 0; step < 16; step += 2) {
    let slot = slotAt(slots, step);
    if (!slot) continue;
    if (step > 0 && step === slot.step && slot.chord.quality.includes("sus"))
      slot = slotAt(slots, step - 1) ?? slot;
    if (slot !== current) {
      current = slot;
      i = 0;
    }
    const root = nearestWithPc(mod12(key.tonic + slot.chord.root), 65);
    const midi = [root, root + 12, root + 7][i % 3] ?? root;
    out.push({ step, dur: 1.8, midi, vel: step % 4 === 2 ? 0.62 : 0.55 });
    i++;
  }
  return out;
}

function closestTo(notes: readonly number[], target: number): number {
  return notes.reduce((a, b) => (Math.abs(b - target) < Math.abs(a - target) ? b : a), target);
}

/**
 * Faces' open pad voicing (faces.md §10.3): the root in octave 3, then the 7th (or, in a triad, the
 * 5th) in the middle, and on top the 3rd or 5th nearest A4. A triad leaves its 3rd out (the
 * singer has it): A3 E4 A4 on A, E3 D4 G4 on Em7, D3 C♯4 A4 on Dmaj7.
 */
function openVoicing(key: Key, c: Chord): number[] {
  const iv = intervalsOf(c);
  const root = nearestWithPc(mod12(key.tonic + c.root), 53);
  const seventh = iv.find((i) => i === 10 || i === 11);
  if (seventh === undefined) return [root, root + (iv[2] ?? 7), root + 12];
  const top = [iv[1] ?? 4, iv[2] ?? 7]
    .map((i) => root + 12 + i)
    .reduce((a, b) => (Math.abs(b - 68) < Math.abs(a - 68) ? b : a));
  return [root, root + seventh, top];
}

/** A chord's intervals above its root, from its pitch classes. */
function intervalsOf(c: Chord): number[] {
  return chordPitchClasses({ tonic: 0, mode: "major" }, { ...c, root: 0 }).map((pc) => mod12(pc));
}

/**
 * Faces' plucked stab (faces.md §10.1): a close three-note chord on every 8th, around D4–E5, the
 * 7th chords without their root (A C E on Fmaj7, D G B on Em7, E G C on Am7). A sus chord comes in
 * an 8th after the bass (Gsus4 on 3&). In a chorus it plays only the "&"s, lower (A3–A4). The
 * "&"s are a little louder.
 */
function pluckedStabs(key: Key, slots: readonly ChordSlot[], chorus: boolean): Note[] {
  if (chorus) return chorusStabs(key, slots);
  const out: Note[] = [];
  for (let step = chorus ? 2 : 0; step < 16; step += chorus ? 4 : 2) {
    let slot = slotAt(slots, step);
    if (!slot) continue;
    // A sus chord lands an 8th late: the 8th on its boundary still plays the chord before.
    if (step > 0 && step === slot.step && slot.chord.quality.includes("sus"))
      slot = slotAt(slots, step - 1) ?? slot;
    const pcs = chordPitchClasses(key, slot.chord);
    const notes = pcs.length > 3 ? pcs.slice(1) : pcs;
    for (const midi of voiceChord(notes, chorus ? 62 : 68)) {
      out.push({ step, dur: 1.8, midi, vel: step % 4 === 2 ? 0.62 : 0.5 });
    }
  }
  return out;
}

/**
 * Faces' chorus stab (faces.md §10.3): its own sound (held through the 8th, bright), on every 8th,
 * the "&"s louder, in low open voicings from A2: the root, the 5th, then the 7th and the 3rd (or
 * 4th) above, or in a triad the octave and the 5th above it (A2 A3 E4 A4, E3 B3 D4 G4, D3 A3 C♯4
 * F♯4, G3 D4 G4).
 */
function chorusStabs(key: Key, slots: readonly ChordSlot[]): Note[] {
  const out: Note[] = [];
  for (let step = 0; step < 16; step += 2) {
    const slot = slotAt(slots, step);
    if (!slot) continue;
    const iv = intervalsOf(slot.chord);
    const root = nearestWithPc(mod12(key.tonic + slot.chord.root), 50);
    const seventh = iv.find((i) => i === 10 || i === 11);
    const third = iv[1] ?? 4;
    const voicing =
      seventh === undefined
        ? root < 48
          ? [root, root + 12, root + 19, root + 24]
          : [root, root + 7, root + 12]
        : [root, root + 7, root + seventh, root + 12 + third];
    for (const midi of voicing) {
      out.push({ step, dur: 1.7, midi, vel: step % 4 === 2 ? 0.62 : 0.45, alt: true });
    }
  }
  return out;
}

/**
 * Self Control's verse line (branigan-self-control.md §12, by ear): three long notes a bar in
 * C♯5–A5 on a glockenspiel. The highest chord tone up to A5, a scale step under it on the
 * "&" (on the "a" every other bar), then a chord tone a 4th or so lower on 2&, held to the bar's
 * end: A G♯ C♯ on F♯m, G♯ F♯ C♯ on C♯m.
 *
 *            1  e  &  a  2  e  &  a  3  e  &  a  4  e  &  a
 *   bar A    T  -  S  -  -  -  L  -  -  -  -  -  -  -  -  -
 *   bar B    T  -  -  S  -  -  L  -  -  -  -  -  -  -  -  -
 */
function verseLine(key: Key, slots: readonly ChordSlot[], barInSection: number): Note[] {
  const slot = slots[0];
  if (!slot) return [];
  const tones = notesInRange(chordPitchClasses(key, slot.chord), 70, 81);
  const top = tones.at(-1);
  if (top === undefined) return [];
  const scale = notesInRange(scaleForChord(key, slot.chord), top - 3, top - 1);
  const step = scale.at(-1) ?? top - 2;
  const low = tones.filter((t) => step - t >= 4).at(-1) ?? step - 5;
  const second = barInSection % 2 === 0 ? 2 : 3;
  return [
    { step: 0, dur: second - 0.1, midi: top, vel: 0.62 },
    { step: second, dur: 6 - second - 0.1, midi: step, vel: 0.55 },
    { step: 6, dur: 9.8, midi: low, vel: 0.62 },
  ];
}

/** Self Control's break (branigan-self-control.md §5, §6, §12): one low chord on beat 2, most of
 * its energy in C2–C3, left to ring into the reverb: the root, its 5th and its octave from about
 * F♯2. */
function breakStab(key: Key, slots: readonly ChordSlot[]): Note[] {
  const slot = slotAt(slots, 4);
  if (!slot) return [];
  const root = nearestWithPc(mod12(key.tonic + (slot.chord.bass ?? slot.chord.root)), 44);
  return [root, root + 7, root + 12].map((midi) => ({
    step: 4,
    dur: 10,
    midi,
    vel: 0.85,
    alt: true,
  }));
}

/** Faces' gated stabs (§7): the chord on every 8th, cut short, the off-beats a little louder. */
function gatedStabs(key: Key, slots: readonly ChordSlot[]): Note[] {
  const out: Note[] = [];
  for (let step = 0; step < 16; step += 2) {
    const slot = slotAt(slots, step);
    if (!slot) continue;
    for (const midi of voiceChord(chordPitchClasses(key, slot.chord), 67)) {
      out.push({ step, dur: 0.9, midi, vel: step % 4 === 2 ? 0.6 : 0.48 });
    }
  }
  return out;
}

/**
 * Innocent Love's chorus stabs (§7, §12): close chords in C♯4–F♯5 that follow the bass figure's
 * rhythm and stay off the snare's beats, on 1, 1&, 2e, 2&, 3, 3& and 3a, the 2e push a little
 * louder, as the bass's is. Each is re-struck and falls away before the next.
 */
function followStabs(key: Key, slots: readonly ChordSlot[]): Note[] {
  const out: Note[] = [];
  for (const step of [0, 2, 5, 6, 8, 10, 11]) {
    const slot = slotAt(slots, step);
    if (!slot) continue;
    for (const midi of voiceChord(chordPitchClasses(key, slot.chord), 68)) {
      out.push({
        step,
        dur: step === 5 || step === 11 ? 0.9 : 1.6,
        midi,
        vel: step === 5 ? 0.7 : 0.55,
      });
    }
  }
  return out;
}

/**
 * Heaven Can Wait's 16th pulse (§12): every 16th, alternating the chord's root and 5th in
 * B♭3–F5, gated at about 90%, with no accents.
 */
function pulseNotes(key: Key, slots: readonly ChordSlot[]): Note[] {
  const out: Note[] = [];
  for (let step = 0; step < 16; step++) {
    const slot = slotAt(slots, step);
    if (!slot) continue;
    const [root = 0, , fifth = 7] = chordPitchClasses(key, slot.chord);
    const low = nearestWithPc(root, 60);
    const midi = step % 2 === 0 ? low : low + mod12(fifth - root);
    out.push({ step, dur: 0.9, midi, vel: 0.5 });
  }
  return out;
}

/**
 * Crazy Juliet's sequence and chorus riff (§7, §12), on the chord's tones. The intro sequence
 * plays the same bar every time, strong on 1, 1a, 2&, 3&, 4 and 4&, softer on 2 and 2a, in
 * G♯4–C♯6. The chorus riff is a 2-bar figure in D♯5–G♯5, always running 1–1&–1a, accented on 1a
 * and 3&, falling from its top note. The notes come from the song's riff motif, so each song has
 * its own line.
 */
function syncRiff(
  motif: Motif,
  barInSection: number,
  key: Key,
  slots: readonly ChordSlot[],
  chorus: boolean,
): Note[] {
  const rhythm = chorus
    ? barInSection % 2 === 0
      ? [0, 2, 3, 4, 10, 12, 13]
      : [0, 2, 3, 4, 5, 7, 9, 12, 14]
    : [0, 3, 4, 6, 7, 10, 12, 14];
  const soft = chorus ? [] : [4, 7];
  const accents = chorus ? [3, 10] : [];
  const idx = motif.notes.map((n) => n.idx);
  return rhythm.flatMap((step, i) => {
    const slot = slotAt(slots, step);
    if (!slot) return [];
    const [lo, hi] = chorus ? [75, 81] : [68, 85];
    const tones = notesInRange(chordPitchClasses(key, slot.chord), lo, hi).reverse();
    if (!tones.length) return [];
    // Mostly downward through the tones from the top, stepping as the motif's contour does.
    const at =
      Math.abs((idx[(i + barInSection * 3) % Math.max(1, idx.length)] ?? i) + i) % tones.length;
    const midi = tones[chorus ? Math.min(at, i % tones.length) : at] ?? tones[0] ?? lo;
    const next = rhythm[i + 1] ?? 16;
    return [
      {
        step,
        dur: Math.min(2, next - step) - 0.1,
        midi,
        vel: soft.includes(step) ? 0.5 : accents.includes(step) ? 0.95 : 0.75,
      },
    ];
  });
}

/**
 * Heaven Can Wait's intro motif (§4, §12): a straight 16th run up and down the key's 4th to 8th
 * degrees in one bar, legato, then the tonic held through the next. The steps follow the song's
 * riff motif, so each song runs its own way.
 */
function runRiff(motif: Motif, barInSection: number, key: Key): Note[] {
  const ladder = notesInRange(scaleForChord(key, chord(key.mode === "major" ? "I" : "i")), 64, 77);
  const tonic = nearestWithPc(key.tonic, 75);
  if (barInSection % 2 === 1) return [{ step: 0, dur: 15.5, midi: tonic, vel: 0.8 }];
  const start = Math.max(
    0,
    ladder.findIndex((m) => m >= tonic - 7),
  );
  let at = start;
  const idx = motif.notes.map((n) => n.idx);
  return Array.from({ length: 16 }, (_, step) => {
    const move = step < 8 ? 1 : -1;
    const wobble = (idx[step % Math.max(1, idx.length)] ?? 0) % 2 === 0 ? 0 : -move;
    at = Math.min(ladder.length - 1, Math.max(start, at + (step === 0 ? 0 : move + wobble)));
    return { step, dur: 1.05, midi: ladder[at] ?? tonic, vel: step % 4 === 0 ? 0.8 : 0.7 };
  });
}

function stabChord(key: Key, slots: readonly ChordSlot[]): Note[] {
  const slot = slots[0];
  if (!slot) return [];
  const voicing = voiceChord(chordPitchClasses(key, slot.chord), 67);
  return [...voicing, (voicing[0] ?? 60) - 12].map((midi) => ({ step: 0, dur: 2, midi, vel: 0.8 }));
}

// ── Drums ─────────────────────────────────────────────────────────────────────────────────────

interface DrumBarContext {
  kind: SectionKind;
  barInSection: number;
  sectionStart: boolean;
  lastBar: boolean;
  intro: boolean;
  fill: boolean;
  intoChorus: boolean;
  /** The bar stops (a stop bar, `Layers.stop`). */
  stop: boolean;
  /** Hypnotic Tango's castanets (`Layers.castanets`). */
  castanets?: boolean;
}

function drumBar(mode: DrumMode, rng: Rng, traits: DrumTraits, ctx: DrumBarContext): DrumHit[] {
  if (mode === "off") return [];
  if (traits.groove) return grooveBar(mode, rng, traits.groove, ctx);
  const { barInSection, sectionStart, intoChorus } = ctx;
  const hits: DrumHit[] = [];
  const hit = (voice: DrumVoice, step: number, vel: number) => hits.push({ voice, step, vel });
  // You Came's fill closes every 8-bar phrase (and a section that fills), and a crash opens the
  // next phrase. It replaces the random fills.
  const kitMode = mode === "full" || mode === "big" || mode === "hats16";
  const phraseFill = traits.phraseFills && (ctx.fill || (kitMode && barInSection % 8 === 7));
  const phraseStart = traits.phraseFills && kitMode && barInSection > 0 && barInSection % 8 === 0;
  // The groove carries its own fill in its last bar. The Night has none; Faces closes every 8 bars
  // with a snare pickup instead.
  const fills = traits.fills ?? "random";
  const fill =
    ctx.fill && mode !== "groove" && !phraseFill && (fills === "random" || fills === "snare");
  // Hypnotic Tango's section ends roll instead (below).
  const tangoRoll = fills === "pickup8-3" && ctx.fill;
  const pickup8 =
    (fills === "pickup8" || fills === "pickup8-3") &&
    kitMode &&
    !tangoRoll &&
    (ctx.fill || barInSection % 8 === 7);
  const fillFrom = fill ? (intoChorus ? 8 : 12) : 16;
  const evenBar = barInSection % 2 === 0;

  // Self Control: quiet 8th hats in the verses, 16ths from the pre-chorus on (see below).
  const scHats = traits.hats === "quiet-verse";

  // Kick: four on the floor — "the drums do one thing: stomp". You Came's breakdown keeps it to
  // the 1 for three bars. Self Control's breaks hit once, on beat 2, kick and snare together; its
  // groove kicks on 1 and 3, its intro on 1, 3& and 3a (and 4e every other bar).
  if (mode === "stab") {
    hit("kick", 4, 1);
    hit("snare", 4, 1);
    hit("toml", 4, 0.8);
  } else if (traits.kick === "1-and-3" && mode === "half" && ctx.intro) {
    for (const s of evenBar ? [0, 10, 11] : [0, 10, 11, 13]) if (s < fillFrom) hit("kick", s, 0.95);
  } else if (traits.kick === "1-and-3" && mode !== "half" && mode !== "breakdown") {
    for (const s of [0, 8]) if (s < fillFrom) hit("kick", s, 1);
  } else if (mode === "half" || (mode === "breakdown" && barInSection < 3)) hit("kick", 0, 1);
  else for (const s of [0, 4, 8, 12]) if (s < fillFrom || s === 12) hit("kick", s, 1);
  if (mode === "big" && traits.bigKick14 && rng.chance(0.4)) hit("kick", 14, 0.7);

  // TF's drum intro (MIDI bars 0–3): a kick run into every other bar, ghost snares after beat 2,
  // a low tom on 4& in the bars between, and a snare-and-tom fill in the last bar.
  if (mode === "groove") {
    for (const s of [4, 12]) hit("snare", s, 1);
    if (ctx.lastBar) {
      for (const s of [1, 3, 9, 11, 13, 14]) hit("snare", s, 0.5);
      hit("toml", 14, 0.85);
      hit("openhat", 6, 0.55);
    } else {
      hit("snare", 5, 0.45);
      hit("snare", 7, 0.5);
      if (evenBar) for (const s of [13, 14, 15]) hit("kick", s, 0.8);
    }
  }
  // TF's intro keeps a low tom on 4& every other bar (MIDI bars 1–15).
  if (traits.introLowTom && ctx.intro && !evenBar && mode !== "half" && fillFrom === 16)
    hit("toml", 14, 0.8);

  // Snare on 2 and 4 (beat 3 in half time), doubled by a clap in big sections. None in a
  // breakdown, nor in the first half of You Came's break.
  const snare = kitMode && !(mode === "hats16" && ctx.kind === "break" && barInSection < 4);
  if (snare) {
    for (const s of [4, 12]) {
      if (s >= fillFrom) continue;
      hit("snare", s, 1);
      if ((mode === "big" && !traits.bigClaps) || traits.clapAlways) hit("clap", s, 0.75);
    }
  } else if (mode === "half" && scHats && ctx.intro) {
    // Self Control's intro: the snare on 2 and 4 under the pad.
    for (const s of [4, 12]) if (s < fillFrom) hit("snare", s, 0.9);
  } else if (mode === "half") hit("snare", 8, 0.95);
  // Self Control's chorus claps: on 4, and every other bar on 3e; in the outro, on 2 alone.
  if (mode === "big" && traits.bigClaps === "4-and-3e") {
    if (ctx.kind === "outro") hit("clap", 4, 0.8);
    else {
      if (12 < fillFrom) hit("clap", 12, 0.85);
      if (!evenBar && 9 < fillFrom) hit("clap", 9, 0.75);
    }
  }

  // Hats were played live on the record, so humanise velocity and timing.
  const humanise = (s: number) => (s === 0 ? 0 : (rng.next() - 0.5) * 0.12);
  const ycHats =
    phraseFill ||
    (traits.hats === "beat-and-a" && (mode === "full" || mode === "big" || mode === "breakdown"));
  if (ycHats) {
    // You Came: the beat, the "&" and (in most bars) the "a", never the "e"; the "a" rings open
    // in about a third of the bars. A fill bar drops to 8ths; a crash takes the 1's hat.
    const open = rng.chance(1 / 3);
    for (let s = 0; s < 16; s++) {
      const pos = s % 4;
      if (pos === 1 || (s === 0 && (sectionStart || phraseStart))) continue;
      if (pos === 3) {
        if (phraseFill || !rng.chance(0.75)) continue;
        hit(open ? "openhat" : "hat", s + humanise(s), 0.6 + rng.next() * 0.1);
      } else hit("hat", s + humanise(s), (pos === 0 ? 0.55 : 0.7) + rng.next() * 0.12);
    }
  }
  // Faces' chorus hats: x x x . │ x . x x every two beats, and a kick on 3& every 4th bar.
  const gallop = mode === "big" && traits.bigHats === "gallop" && !ycHats;
  if (gallop) {
    for (let s = 0; s < fillFrom; s++) {
      if (s % 8 === 3 || s % 8 === 5) continue;
      hit(
        "hat",
        s + humanise(s),
        (s % 4 === 0 ? 0.5 : s % 2 === 0 ? 0.68 : 0.42) + rng.next() * 0.1,
      );
    }
    if (barInSection % 4 === 3 && fillFrom > 10) hit("kick", 10, 0.85);
  }
  // Self Control's hats (branigan-self-control.md §12): quiet 8ths in the verses, 8ths in the
  // intro, then programmed 16ths at one level from the pre-chorus on. In the chorus and the outro
  // every other bar opens the 4a.
  if (scHats && mode !== "stab") {
    const sixteenths =
      mode === "hats16" ||
      (!ctx.intro && ctx.kind !== "verse" && mode !== "kick" && mode !== "half");
    const quiet = ctx.kind === "verse" && !sixteenths;
    const barB = mode === "big" && !evenBar;
    for (let s = 0; s < fillFrom; s++) {
      if (!sixteenths) {
        if (s % 2 === 0)
          hit(
            "hat",
            s + humanise(s),
            (quiet ? 0.28 : s % 4 === 0 ? 0.45 : 0.65) + rng.next() * (quiet ? 0.04 : 0.1),
          );
        continue;
      }
      if (barB && s === 15) hit("openhat", s, 0.55);
      else hit("hat", s + humanise(s), 0.5 + rng.next() * 0.06);
    }
  }
  // Hypnotic Tango's hooks (drum mode "tango"): no snare, closed hats on beats 2–4, open ones on
  // 1, 3& and 4& (my-mine-hypnotic-tango.md §5).
  const tangoHats = mode === "tango";
  if (tangoHats) {
    for (const s of [4, 8, 12]) hit("hat", s + humanise(s), 0.55 + rng.next() * 0.06);
    for (const s of [0, 10, 14]) if (s < fillFrom) hit("openhat", s, 0.5);
  }
  // Hypnotic Tango's hats: closed on the "&"s (its 16ths are castanets, `ctx.castanets`).
  const gapHats = traits.hats === "offbeat" && !tangoHats && mode !== "stab";
  if (gapHats) for (let s = 2; s < fillFrom; s += 4) hit("hat", s, 0.6 + rng.next() * 0.06);
  // The Italo 8th hats: nothing on the "e" and "a" (Faces' verses open the 3a).
  const hats8 = traits.hats === "8ths" || traits.hats === "8ths-open3a";
  for (let s = 0; s < 16 && !ycHats && !gallop && !scHats && !tangoHats && !gapHats; s++) {
    if (s >= fillFrom) break;
    if (hats8 && s % 2 === 1 && mode !== "hats16") {
      if (traits.hats === "8ths-open3a" && s === 11 && mode === "full") hit("openhat", s, 0.5);
      continue;
    }
    const offbeat8 = s % 4 === 2;
    // TF opens a hat on beat 3 of every other bar (MIDI, intro to outro).
    if (traits.openHatBeat3 && s === 8 && evenBar && mode !== "kick" && mode !== "half") {
      hit("openhat", s, 0.6);
    } else if (mode === "big" && offbeat8) {
      hit("openhat", s + humanise(s), 0.55 + rng.next() * 0.15);
    } else if (mode === "kick" || mode === "half") {
      if (s % 2 === 0) hit("hat", s + humanise(s), (offbeat8 ? 0.6 : 0.35) + rng.next() * 0.1);
    } else {
      const v = s % 4 === 0 ? 0.45 : offbeat8 ? 0.7 : 0.3;
      hit("hat", s + humanise(s), v + rng.next() * 0.12);
    }
  }

  if (mode === "big") {
    if (traits.bigPercussion === "tamb") {
      for (const s of [2, 6, 10, 14]) if (s < fillFrom) hit("tamb", s, 0.45);
    } else if (traits.bigPercussion === "cabasa") {
      for (let s = 1; s < fillFrom; s += 2) hit("cabasa", s, 0.3 + rng.next() * 0.1);
    }
  }

  if ((sectionStart || phraseStart) && mode !== "half" && traits.crashes !== false)
    hit("crash", 0, 0.8);

  // You Came's fill: the snare on 2 and 4 and on every "&", none on 1 and 3.
  if (phraseFill) for (const s of [2, 4, 6, 10, 12, 14]) hit("snare", s, s % 8 === 4 ? 1 : 0.75);
  // …and its pickup snare on 4& in a third of the other bars.
  else if (traits.snarePickup && snare && rng.chance(0.35)) hit("snare", 14, 0.7);

  // Hypnotic Tango's section end: a loud snare and clap on every 16th from 3& (its 7″, bars 7 and
  // 23; by ear, 2026-12-01).
  if (tangoRoll)
    for (let s = 10; s < 16; s++) {
      hit("snare", s, 0.8 + (s - 10) * 0.04);
      hit("clap", s, 0.75 + (s - 10) * 0.04);
    }
  // Hypnotic Tango's castanets: every 16th on the rim click, the "&"s and beats louder.
  if (ctx.castanets)
    for (let s = 0; s < (tangoRoll ? 10 : 16); s++)
      hit(
        "rim",
        s + humanise(s),
        (s % 4 === 2 ? 0.5 : s % 2 === 0 ? 0.42 : 0.32) + rng.next() * 0.06,
      );
  // Faces: snare on 3&, 4 and 4&; Hypnotic Tango's on 3, 4 and 4&.
  if (pickup8)
    for (const [s, v] of [
      [fills === "pickup8-3" ? 8 : 10, 0.6],
      [12, 1],
      [14, 0.8],
    ] as const)
      hit("snare", s, v);

  if (fill) {
    const kind =
      fills === "snare"
        ? "snare16"
        : rng.weighted([
            ["snare16", 3],
            ["toms", 2],
            ["flam", 1],
          ] as const);
    for (let s = fillFrom; s < 16; s++) {
      const ramp = 0.5 + (0.5 * (s - fillFrom + 1)) / (16 - fillFrom);
      if (kind === "snare16") hit("snare", s, ramp);
      else if (kind === "toms") hit(s < 13 ? "tomh" : s < 15 ? "tomm" : "toml", s, ramp);
      else if (s % 2 === 0 || s === 15) hit("snare", s, ramp);
    }
    if (kind === "flam") hit("clap", 15, 0.8);
  }

  // One hit per voice per step, otherwise sample players are asked to start twice at one time.
  const seen = new Set<string>();
  return hits
    .filter((h) => {
      const k = `${h.voice}@${Math.round(h.step * 100)}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => a.step - b.step);
}

/** A pattern character's level: "X" a full hit, "x" a little under, "g" a ghost, "?" a ghost in
 * about half the bars (genres.ts `Groove`). */
function patternLevel(c: string | undefined, rng: Rng): number {
  if (c === "X") return 1;
  if (c === "x") return 0.75;
  if (c === "g") return 0.5;
  if (c === "?") return rng.chance(0.5) ? 0.6 : 0;
  return 0;
}

/**
 * A backbeat kit played from the song's pattern table (genres.ts `Grooves`, the Euro-disco
 * references): the kick's 2- or 4-bar cycle from the section's first bar, the snare on 2 and 4,
 * the hats as written, plus the reference's fills, crashes and stop bars.
 */
function grooveBar(mode: DrumMode, rng: Rng, grooves: Grooves, ctx: DrumBarContext): DrumHit[] {
  const hits: DrumHit[] = [];
  const hit = (voice: DrumVoice, step: number, vel: number) => hits.push({ voice, step, vel });
  const humanise = (s: number) => (s === 0 ? 0 : (rng.next() - 0.5) * 0.08);
  const sorted = () => hits.sort((a, b) => a.step - b.step);
  // Innocent Love's chorus stop: a hat on each beat over the held chord.
  if (mode === "half") {
    for (const s of [0, 4, 8, 12]) hit("hat", s, s === 0 ? 0.6 : 0.45);
    return sorted();
  }
  // Innocent Love's instrumental link: the song's only four-on-the-floor, open hats on the "&"s,
  // the snare on 4 of every other bar.
  if (mode === "groove") {
    for (const s of [0, 4, 8, 12]) hit("kick", s, 1);
    for (const s of [2, 6, 10, 14]) hit("openhat", s + humanise(s), 0.5 + rng.next() * 0.1);
    if (ctx.barInSection % 2 === 1) hit("snare", 12, 1);
    return sorted();
  }
  const stopBar = ctx.stop;
  if (stopBar && grooves.stop === "hit2") {
    hit("kick", 4, 1);
    hit("snare", 4, 1);
    return sorted();
  }
  const intro = mode === "hats16";
  const pattern = intro
    ? (grooves.intro ?? { kick: ["................"], hats: "xxxxxxxxxxxxxxxx", snare: "" })
    : mode === "big"
      ? grooves.chorus
      : ctx.kind === "prechorus"
        ? (grooves.prechorus ?? grooves.verse)
        : grooves.verse;
  const kit = mode === "full" || mode === "big";
  const kick = pattern.kick[ctx.barInSection % pattern.kick.length] ?? "";
  const snare = mode === "breakdown" ? "" : (pattern.snare ?? "....X.......X...");
  const phraseStart = ctx.sectionStart || (ctx.barInSection > 0 && ctx.barInSection % 8 === 0);
  const crash = grooves.phraseCrash && kit && phraseStart && !intro;
  // Crazy Juliet: a snare run through the chorus's last bar, a 4e–4& pickup closing 8 bars.
  const run = grooves.fills === "run" && mode === "big" && ctx.lastBar && ctx.fill;
  const phraseEnd = ctx.barInSection % 8 === 7 || (ctx.fill && ctx.lastBar);
  const runPickup = grooves.fills === "run" && kit && !run && !stopBar && phraseEnd;
  // Heaven Can Wait: 3e and 4e into a chorus; 3e, 4, 4& and 4a into a verse.
  const pickup =
    grooves.fills === "pickup" &&
    kit &&
    (ctx.fill && ctx.lastBar ? true : mode === "big" && phraseEnd);
  const open = rng.chance(1 / 3);
  // Crazy Juliet's stop bar: played to the snare on 4, the kick on 1 and 3 only, an open hat on 3a.
  const last = stopBar ? 12 : 15;
  for (let s = 0; s <= last; s++) {
    const k = stopBar ? (s === 0 || s === 8 ? 1 : 0) : patternLevel(kick[s], rng);
    if (k > 0) hit("kick", s, k);
    const sn = patternLevel(snare[s], rng);
    if (sn > 0 && mode !== "kick") hit("snare", s, sn);
    if (pattern.tom?.[s] === "x") hit("toml", s, 0.85);
    if (mode === "kick" || mode === "breakdown") continue;
    if (crash && s >= 1 && s <= 3) continue;
    if (run && s > 10) continue;
    if (stopBar && s >= 11) {
      if (s === 11) hit("openhat", s, 0.6);
      continue;
    }
    const h = pattern.hats[s];
    const vel = (s % 4 === 0 ? 0.5 : s % 2 === 0 ? 0.65 : 0.4) + rng.next() * 0.1;
    if (h === "x" || (h === "?" && rng.chance(0.5))) hit("hat", s + humanise(s), vel);
    else if (h === "o" || (h === "%" && open)) hit("openhat", s + humanise(s), 0.55);
    else if (h === "%") hit("hat", s + humanise(s), vel);
  }
  if (crash) hit("crash", 0, 0.8);
  if (run) {
    hit("kick", 5, 0.7);
    [4, 5, 8, 9, 12, 14, 15].forEach((s, i) => hit("snare", s, 0.6 + i * 0.06));
  } else if (runPickup) {
    hit("snare", 13, 0.6);
    hit("snare", 14, 0.75);
  } else if (pickup) {
    hit("snare", 9, 0.7);
    if (ctx.intoChorus || !ctx.lastBar) hit("snare", 13, 0.65);
    else for (const s of [14, 15]) hit("snare", s, 0.75);
  }
  // One hit per voice per step.
  const seen = new Set<string>();
  return sorted().filter((h) => {
    const k = `${h.voice}@${Math.round(h.step * 100)}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
