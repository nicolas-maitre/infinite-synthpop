/**
 * The song's transcription file (types.ts `Transcription`): every saved answer merged in by bar,
 * a later answer replacing the bars it covers of its part.
 */
import {
  WORKBENCH_VERSION,
  type Transcription,
  type WorkbenchAnswer,
  type WorkbenchTask,
} from "./types";

export function emptyTranscription(song: string): Transcription {
  return { version: WORKBENCH_VERSION, song, grid: {}, drums: [], parts: {}, from: [] };
}

/** `current` with `answer` merged in: its part's bars replaced, the task's grid recorded. */
export function mergeAnswer(
  current: Transcription | null,
  task: WorkbenchTask,
  answer: WorkbenchAnswer,
): Transcription {
  const t = current ?? emptyTranscription(answer.song);
  const lo = answer.firstBar;
  const hi = answer.firstBar + answer.bars;
  const inside = (bar: number) => bar >= lo && bar < hi;
  const grid = { ...t.grid };
  task.barStarts.forEach((time, i) => {
    if (i < task.bars) grid[String(task.firstBar + i)] = time;
  });
  const part: Transcription["from"][number]["part"] =
    answer.kind === "drums" ? "drums" : answer.track;
  const from = [
    ...t.from,
    { task: answer.task, part, firstBar: lo, bars: answer.bars, savedAt: answer.savedAt },
  ];
  if (answer.kind === "drums") {
    const drums = [
      ...t.drums.filter((h) => !inside(h.bar)),
      ...answer.hits.flatMap((hits, i) =>
        hits.map((h) => ({ bar: lo + i, step: h.step, voice: h.voice, level: h.level })),
      ),
    ].sort((a, b) => a.bar - b.bar || a.step - b.step || a.voice.localeCompare(b.voice));
    return { ...t, grid, drums, from };
  }
  const notes = [
    ...(t.parts[answer.track] ?? []).filter((n) => !inside(n.bar)),
    ...answer.notes.flatMap((bar, i) =>
      bar.map((n) => ({ bar: lo + i, step: n.step, dur: n.dur, midi: n.midi, vel: n.vel })),
    ),
  ].sort((a, b) => a.bar - b.bar || a.step - b.step || a.midi - b.midi);
  return { ...t, grid, parts: { ...t.parts, [answer.track]: notes }, from };
}
