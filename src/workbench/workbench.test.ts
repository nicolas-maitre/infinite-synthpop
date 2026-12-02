import { describe, expect, it } from "vitest";
import { arrangeBar } from "../arranger";
import { parseWav, stretch } from "./audio";
import { fromGrooveBars, grooveBars, LEVEL_VEL, nextLevel, toDrumHits } from "./grooves";
import { benchSong, soundSong, taskBpm } from "./song";
import { mergeAnswer } from "./transcription";
import type { DrumAnswer, DrumTask, GridHit, NoteAnswer, NoteTask } from "./types";

const GRID = [10, 12, 14, 16, 18];

function drumTask(hits: GridHit[][]): DrumTask {
  return {
    version: 1,
    id: "t-drums",
    song: "song",
    title: "Drums",
    note: "",
    firstBar: 8,
    bars: 4,
    barStarts: GRID,
    reference: { sources: [], default: "mix" },
    harmony: { key: { tonic: 10, mode: "minor" }, bars: [["i"], ["VII"], ["i"], ["VII"]] },
    flags: [],
    kind: "drums",
    voices: ["kick", "snare", "hat"],
    hits,
  };
}

const GROOVE = {
  kick: ["X...X...X...X...", "X...X...X...X..x", "X...X...X...X...", "X...X...X...X..."],
  snare: ["....X.......X...", "....X.......Xg..", "....X.......X...", "....X...X.X.X.XX"],
  hats: ["oxxxx.xxxxxxx.xx", "xxxxx.xxxxxxx.xx", "xxxxx.xxxxxxx.xx", "xxxxx.xxxxxxx.xo"],
};

describe("workbench grooves", () => {
  it("round-trips Groove strings through grid hits", () => {
    expect(grooveBars(fromGrooveBars(GROOVE))).toEqual(GROOVE);
  });

  it("plays each level at the velocity the groove tables play it", () => {
    const hits = toDrumHits([
      { voice: "snare", step: 4, level: "full" },
      { voice: "kick", step: 0, level: "accent" },
      { voice: "hat", step: 2, level: "ghost" },
    ]);
    expect(hits.map((h) => [h.voice, h.step, h.vel])).toEqual([
      ["kick", 0, 0.75],
      ["hat", 2, 0.5],
      ["snare", 4, 1],
    ]);
    expect(LEVEL_VEL.full).toBe(1);
    expect(toDrumHits([{ voice: "kick", step: 0, level: "full" }], new Set(["kick"]))).toEqual([]);
  });

  it("cycles a cell full, accent, ghost, off", () => {
    expect([nextLevel(null), nextLevel("full"), nextLevel("accent"), nextLevel("ghost")]).toEqual([
      "full",
      "accent",
      "ghost",
      null,
    ]);
  });
});

describe("workbench song", () => {
  it("arranges exactly the task's parts, with the record's chords", () => {
    const hits = fromGrooveBars(GROOVE);
    const task = drumTask(hits);
    const bass = [[{ step: 0, dur: 2, midi: 34, vel: 0.85 }], [], [], []];
    const song = benchSong(task, soundSong(task), {
      drums: hits.map((bar) => toDrumHits(bar)),
      notes: { bass },
    });
    expect(taskBpm(task)).toBe(120);
    const bar0 = arrangeBar(song, 0);
    expect(bar0.drums).toEqual(toDrumHits(hits[0] ?? []));
    expect(bar0.notes.bass).toEqual(bass[0]);
    expect(bar0.notes.pad).toEqual([]);
    expect(bar0.notes.lead).toEqual([]);
    expect(bar0.chords.map((c) => c.name)).toEqual(["B♭m"]);
    expect(arrangeBar(song, 1).chords.map((c) => c.name)).toEqual(["A♭"]);
  });
});

describe("workbench transcription", () => {
  it("merges answers by bar, the later one winning", () => {
    const task = drumTask([]);
    const base = { version: 1 as const, song: "song", savedAt: "t1", comment: "" };
    const drums: DrumAnswer = {
      ...base,
      kind: "drums",
      task: "t-drums",
      firstBar: 8,
      bars: 2,
      voices: ["kick"],
      hits: [
        [{ voice: "kick", step: 0, level: "full" }],
        [{ voice: "kick", step: 4, level: "full" }],
      ],
      grooves: {},
      kit: "linndrum",
    };
    const first = mergeAnswer(null, task, drums);
    const again = mergeAnswer(first, task, {
      ...drums,
      firstBar: 9,
      bars: 1,
      hits: [[{ voice: "snare", step: 4, level: "accent" }]],
    });
    expect(again.drums).toEqual([
      { bar: 8, step: 0, voice: "kick", level: "full" },
      { bar: 9, step: 4, voice: "snare", level: "accent" },
    ]);
    expect(again.grid).toEqual({ "8": 10, "9": 12, "10": 14, "11": 16 });
    const noteTask: NoteTask = {
      ...task,
      kind: "notes",
      track: "bass",
      range: [28, 52],
      notes: [],
    };
    const notes: NoteAnswer = {
      ...base,
      kind: "notes",
      task: "t-bass",
      firstBar: 8,
      bars: 1,
      track: "bass",
      notes: [[{ step: 0, dur: 2, midi: 34, vel: 0.85 }]],
      octaveShift: 0,
    };
    const both = mergeAnswer(again, noteTask, notes);
    expect(both.parts.bass).toEqual([{ bar: 8, step: 0, dur: 2, midi: 34, vel: 0.85 }]);
    expect(both.drums).toEqual(again.drums);
    expect(both.from.map((f) => f.part)).toEqual(["drums", "drums", "bass"]);
  });
});

describe("workbench audio", () => {
  it("parses a 16-bit stereo WAV", () => {
    const frames = [0, 16384, -32768, 32767];
    const buf = new ArrayBuffer(44 + frames.length * 4);
    const v = new DataView(buf);
    const text = (at: number, s: string) =>
      [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
    text(0, "RIFF");
    v.setUint32(4, buf.byteLength - 8, true);
    text(8, "WAVE");
    text(12, "fmt ");
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 2, true);
    v.setUint32(24, 44100, true);
    v.setUint32(28, 44100 * 4, true);
    v.setUint16(32, 4, true);
    v.setUint16(34, 16, true);
    text(36, "data");
    v.setUint32(40, frames.length * 4, true);
    frames.forEach((f, i) => {
      v.setInt16(44 + i * 4, f, true);
      v.setInt16(46 + i * 4, -f === 32768 ? 32767 : -f, true);
    });
    const pcm = parseWav(buf);
    expect(pcm.sampleRate).toBe(44100);
    expect([...(pcm.channels[0] ?? [])]).toEqual([0, 0.5, -1, 32767 / 32768]);
    expect(pcm.channels[1]?.[1]).toBe(-0.5);
  });

  it("stretches to the slowed length and keeps clicks on the stretched grid", () => {
    const sr = 44100;
    const beat = 0.5;
    const x = new Float32Array(sr * 4);
    for (let b = 0; b < 8; b++) {
      const at = Math.round(b * beat * sr);
      for (let i = 0; i < 400; i++) x[at + i] = Math.exp(-i / 60) * Math.sin(i * 0.9);
    }
    for (const rate of [0.5, 0.75]) {
      const out = stretch({ sampleRate: sr, channels: [x] }, rate).channels[0]!;
      expect(out.length).toBe(Math.round(x.length / rate));
      for (let b = 1; b < 7; b++) {
        // The loudest sample within a quarter beat of where the click should be.
        const ideal = Math.round((b * beat * sr) / rate);
        const span = Math.round(beat * sr * 0.25);
        let best = ideal;
        for (let i = ideal - span; i < ideal + span; i++) {
          if (Math.abs(out[i]!) > Math.abs(out[best]!)) best = i;
        }
        expect(Math.abs(best - ideal) / sr).toBeLessThan(0.012);
      }
    }
  });
});
