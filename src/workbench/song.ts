/**
 * A task as a Song the engine's own code reads: one section over the task's bars with the record's
 * chords, every part imported (composer.ts `ImportedTracks`, as Follow MIDI does), so arrangeBar
 * returns exactly the task's draft and the piano roll shows it. The sound (voices, bass tone,
 * mix) comes from a song composed in the task's genre, or the original it names.
 */
import { MELODIC_TRACKS, type DrumHit, type MelodicTrack } from "../arranger";
import { compose, type Layers, type Note, type Song } from "../composer";
import type { WorkbenchTask } from "./types";

const SILENT: Layers = {
  drums: "off",
  bass: false,
  hook: false,
  pad: false,
  riff: false,
  arp: false,
  stabs: false,
  seq: false,
  bassShort: false,
  guitar: false,
  lead: null,
  leadDouble: false,
  leadStack: false,
  counter: false,
};

/** The task's tempo from its grid (BPM, the mean bar). */
export function taskBpm(task: WorkbenchTask): number {
  const first = task.barStarts[0] ?? 0;
  const last = task.barStarts[task.bars] ?? first + 2;
  return 240 / ((last - first) / task.bars);
}

/** The song whose sound the task plays with (composed once per task). */
export function soundSong(task: WorkbenchTask): Song {
  const key = task.harmony?.key ?? null;
  const bpm = Math.round(taskBpm(task));
  const s = task.sound ?? {};
  return s.reference
    ? compose({ seed: 1, reference: s.reference })
    : compose({ seed: 1, genre: s.genre ?? "italo", key, bpm, kit: s.kit ?? "auto" });
}

export interface BenchParts {
  drums: DrumHit[][];
  notes: Partial<Record<MelodicTrack, Note[][]>>;
}

/** `base` laid out over the task's bars (bar 0 = the task's first bar) playing only `parts`. At
 * `rate` below 1 its tempo is slowed to match (the piano roll's playhead reads it). */
export function benchSong(task: WorkbenchTask, base: Song, parts: BenchParts, rate = 1): Song {
  const key = task.harmony?.key ?? base.key;
  const progression = task.harmony?.bars ?? [["i"]];
  const notes: Partial<Record<MelodicTrack, Note[][]>> = {};
  for (const t of MELODIC_TRACKS) notes[t] = parts.notes[t] ?? [];
  return {
    ...base,
    bpm: taskBpm(task) * rate,
    key,
    sections: [
      {
        kind: "verse",
        label: task.title,
        startBar: 0,
        bars: task.bars,
        progression,
        key,
        layers: SILENT,
        fill: false,
        fade: false,
      },
    ],
    totalBars: task.bars,
    sectionMelodies: [null],
    sectionCounters: [null],
    imported: { notes, drums: parts.drums },
  };
}
