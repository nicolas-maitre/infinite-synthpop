/**
 * The workbench's files (docs/plans/workbench.md, docs/workbench.md). All of them live in the
 * gitignored `inspiration/workbench/<song>/`, because they hold a record's transcription:
 *
 * - `tasks/<task>.json`: a `WorkbenchTask`, drafted by scripts/workbench_draft.py (Claude's draft
 *   of one part over a few bars, with what to check).
 * - `answers/<task>.json`: a `WorkbenchAnswer`, saved by the page (the user's corrected part).
 * - `transcription.json`: a `Transcription`, the song so far, every answer merged in by bar.
 *
 * Times are in **mix time**: seconds into the record as ffmpeg decodes it (the MP3's encoder delay
 * trimmed). Demucs stems run 25 ms late against it; a reference source says so in its `offset`.
 * Bars are the analysis's bar numbers (bar 0 where the drums come in; the intro is negative).
 */
import type { DrumVoice, MelodicTrack } from "../arranger";
import type { KitName, Note } from "../composer";
import type { GenreId } from "../genres";
import type { ReferenceId } from "../references";
import type { Key } from "../theory";

export const WORKBENCH_VERSION = 1 as const;

/** A hit's level, as the `Groove` strings write it (genres.ts): "X", "x", "g". */
export type HitLevel = "full" | "accent" | "ghost";

/** One drum hit on the grid: a 16th of its bar. */
export interface GridHit {
  voice: DrumVoice;
  /** 0–15. */
  step: number;
  level: HitLevel;
}

/** One audio file the page can loop as the reference: the mix or a stem. */
export interface ReferenceSource {
  id: string;
  label: string;
  /** Relative to `inspiration/`. PCM or float WAV (the dev server slices it to the task's bars). */
  path: string;
  /** Where mix time t sits in this file: at t + offset (Demucs stems: +0.025). */
  offset: number;
}

/**
 * "Check this": what the draft is unsure of, on a cell, a row, a bar or a note. A field left out
 * covers every value of it (no `step`: the whole bar; no `bar`: every bar).
 */
export interface DraftFlag {
  /** Song bar. */
  bar?: number;
  step?: number;
  voice?: DrumVoice;
  midi?: number;
  why: string;
}

interface TaskBase {
  version: typeof WORKBENCH_VERSION;
  /** The file's name without `.json`; unique across songs (the dev server finds the song by it). */
  id: string;
  /** The folder under `inspiration/workbench/`. */
  song: string;
  title: string;
  /** Claude's note: what the draft is and what to check first. */
  note: string;
  /** The task's first song bar and its number of bars. */
  firstBar: number;
  bars: number;
  /** Per-bar grid in mix time: the start of each of the task's bars, then the end of the last
   * (`bars + 1` times). Records are edited together, so bars aren't on one tempo line. */
  barStarts: number[];
  reference: { sources: ReferenceSource[]; default: string };
  /** The chords shown over the bars: the task's key and its numerals per task bar (theory.ts),
   * each bar split evenly between them. A task stays in one key (one block of the form). */
  harmony?: { key: Key; bars: string[][] };
  /** How ours sounds: a genre's profile, or an original's (references.ts), and a drum kit. */
  sound?: { genre?: GenreId; reference?: ReferenceId; kit?: KitName };
  /** Other parts that play along (each track its own fader, solo and mute), per task bar. */
  context?: { drums?: GridHit[][]; notes?: Partial<Record<MelodicTrack, Note[][]>> };
  flags: DraftFlag[];
}

/** Kind 1: a drum grid, one row per voice, one cell per 16th. */
export interface DrumTask extends TaskBase {
  kind: "drums";
  /** The rows shown, in order (more can be added from the kit). */
  voices: DrumVoice[];
  /** Per task bar. */
  hits: GridHit[][];
}

/** Kind 2: one part on the piano roll, snapped to 16ths. */
export interface NoteTask extends TaskBase {
  kind: "notes";
  track: MelodicTrack;
  /** Lowest and highest rows (MIDI). */
  range: [number, number];
  /** Pitch classes new notes snap to (Shift: any); unset: all twelve. */
  scale?: number[];
  /** Per task bar; `step` and `dur` in 16ths. */
  notes: Note[][];
}

export type WorkbenchTask = DrumTask | NoteTask;

interface AnswerBase {
  version: typeof WORKBENCH_VERSION;
  task: string;
  song: string;
  firstBar: number;
  bars: number;
  savedAt: string;
  /** Anything the user wrote for Claude. */
  comment: string;
}

export interface DrumAnswer extends AnswerBase {
  kind: "drums";
  voices: DrumVoice[];
  hits: GridHit[][];
  /** The same hits as `Groove` strings (genres.ts), a string per voice per bar: "X" full, "x"
   * accent, "g" ghost, "." none; the hats as one row, "x" closed and "o" open. */
  grooves: GrooveBars;
  /** The kit it was heard on. */
  kit: KitName;
}

export interface NoteAnswer extends AnswerBase {
  kind: "notes";
  track: MelodicTrack;
  /** Per task bar, with the octave shift already applied. */
  notes: Note[][];
  /** Semitones the whole part was moved by (a multiple of 12). */
  octaveShift: number;
}

export type WorkbenchAnswer = DrumAnswer | NoteAnswer;

/** Per voice (or "hats": hat and open hat), one 16-character string per bar. */
export type GrooveBars = Partial<Record<DrumVoice | "hats", string[]>>;

/** A song's transcription so far, every saved answer merged in (later answers win, by bar). */
export interface Transcription {
  version: typeof WORKBENCH_VERSION;
  song: string;
  /** Song bar → its start in mix time (the bars any task has covered). */
  grid: Record<string, number>;
  drums: { bar: number; step: number; voice: DrumVoice; level: HitLevel }[];
  parts: Partial<
    Record<MelodicTrack, { bar: number; step: number; dur: number; midi: number; vel: number }[]>
  >;
  /** Which task wrote which bars of which part, latest last. */
  from: {
    task: string;
    part: "drums" | MelodicTrack;
    firstBar: number;
    bars: number;
    savedAt: string;
  }[];
}

/** The dev server's task list. */
export interface TaskSummary {
  song: string;
  id: string;
  title: string;
  kind: WorkbenchTask["kind"];
  firstBar: number;
  bars: number;
  savedAt: string | null;
}
