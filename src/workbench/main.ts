/**
 * The workbench page (dev only, /workbench.html; docs/workbench.md): lists the tasks under
 * inspiration/workbench/, opens one, loops its bars of the record against ours, and saves the
 * corrected part.
 */
import { arrangeBar, type DrumVoice } from "../arranger";
import type { KitName, Note, Song } from "../composer";
import { KIT_LABELS } from "../drums";
import { TRACK_LABELS, type Track } from "../instruments";
import { PianoRoll } from "../pianoroll";
import { parseWav, type Pcm } from "./audio";
import { DrumGrid } from "./drumgrid";
import { grooveBars, toDrumHits } from "./grooves";
import { BenchPlayer, tracksOf, type Side } from "./player";
import { benchSong, soundSong, type BenchParts } from "./song";
import { mergeAnswer } from "./transcription";
import {
  WORKBENCH_VERSION,
  type DraftFlag,
  type DrumTask,
  type GridHit,
  type NoteTask,
  type TaskSummary,
  type Transcription,
  type WorkbenchAnswer,
  type WorkbenchTask,
} from "./types";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

/** Everything about the open task. */
interface Open {
  task: WorkbenchTask;
  sound: Song;
  player: BenchPlayer;
  /** The part as edited. */
  hits: GridHit[][];
  voices: DrumVoice[];
  mutedVoices: ReadonlySet<DrumVoice>;
  notes: Note[][];
  octaveShift: number;
  kit: KitName;
  muted: Set<Track>;
  soloed: Set<Track>;
  dirty: boolean;
  grid: DrumGrid | null;
  roll: PianoRoll | null;
  song: Song;
  /** Reference audio per source id: frame 0 at the task's first bar line. */
  audio: Map<string, Promise<Pcm>>;
  source: string;
}

let open: Open | null = null;
/** /workbench.html?mute: everything plays silently (Claude checks the page this way). */
const MUTED = new URLSearchParams(location.search).has("mute");

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

async function loadList(): Promise<void> {
  const list = $<HTMLElement>("tasks");
  try {
    const { tasks, inspiration } = await getJson<{ tasks: TaskSummary[]; inspiration: string }>(
      "/__workbench/tasks",
    );
    list.replaceChildren();
    if (!tasks.length) {
      list.textContent = `No tasks under ${inspiration}/workbench/.`;
      return;
    }
    let song = "";
    for (const t of tasks) {
      if (t.song !== song) {
        song = t.song;
        const h = document.createElement("h3");
        h.textContent = song;
        list.append(h);
      }
      const a = document.createElement("a");
      a.href = `#${t.id}`;
      a.className = `task${t.savedAt ? " saved" : ""}${open?.task.id === t.id ? " current" : ""}`;
      a.innerHTML = `<span class="kind">${t.kind === "drums" ? "drums" : "notes"}</span>`;
      a.append(document.createTextNode(t.title));
      const slug = document.createElement("span");
      slug.className = "slug";
      slug.textContent = t.id;
      a.append(slug);
      if (t.savedAt) a.title = `Answer saved ${new Date(t.savedAt).toLocaleString()}`;
      list.append(a);
    }
  } catch (e) {
    list.textContent = `Couldn't list the tasks: ${String(e)}`;
  }
}

/** The task's bars as ours plays them now. */
function parts(o: Pick<Open, "task" | "hits" | "mutedVoices" | "notes">): BenchParts {
  const { task } = o;
  const context = task.context ?? {};
  if (task.kind === "drums") {
    return {
      drums: o.hits.map((bar) => toDrumHits(bar, o.mutedVoices)),
      notes: context.notes ?? {},
    };
  }
  return {
    drums: (context.drums ?? []).map((bar) => toDrumHits(bar)),
    notes: { ...(context.notes ?? {}), [task.track]: o.notes },
  };
}

function rebuild(o: Open): void {
  o.song = benchSong(o.task, { ...o.sound, kit: o.kit }, parts(o), o.player.rate);
}

async function openTask(id: string): Promise<void> {
  open?.player.stop();
  const { task, answer } = await getJson<{ task: WorkbenchTask; answer: WorkbenchAnswer | null }>(
    `/__workbench/task/${encodeURIComponent(id)}`,
  );
  const sound = soundSong(task);
  const fromAnswer = answer && answer.kind === task.kind ? answer : null;
  const o: Open = {
    task,
    sound,
    player: null as unknown as BenchPlayer,
    hits: task.kind === "drums" ? (fromAnswer?.kind === "drums" ? fromAnswer.hits : task.hits) : [],
    voices:
      task.kind === "drums" ? (fromAnswer?.kind === "drums" ? fromAnswer.voices : task.voices) : [],
    mutedVoices: new Set(),
    notes:
      task.kind === "notes" ? (fromAnswer?.kind === "notes" ? fromAnswer.notes : task.notes) : [],
    octaveShift: fromAnswer?.kind === "notes" ? fromAnswer.octaveShift : 0,
    kit: fromAnswer?.kind === "drums" ? fromAnswer.kit : (task.sound?.kit ?? sound.kit),
    muted: new Set(),
    soloed: new Set(),
    dirty: false,
    grid: null,
    roll: null,
    song: sound,
    audio: new Map(),
    source: task.reference.default,
  };
  o.player = new BenchPlayer(
    task,
    {
      bar: (bar) => arrangeBar(o.song, bar),
      onBar: (bar) => o.roll?.show(o.song, bar, true),
      onState: (playing) => {
        $<HTMLButtonElement>("play").textContent = playing ? "■ Stop" : "▶ Play";
        if (!playing) o.roll?.show(o.song, o.player.loop[0], false);
      },
    },
    MUTED,
  );
  // The transport's settings carry over from the last task.
  o.player.side =
    (document.querySelector<HTMLButtonElement>("[data-side].on")?.dataset.side as Side) ?? "ref";
  o.player.rate = Number($<HTMLSelectElement>("speed").value);
  o.player.refLevel = Number($<HTMLInputElement>("ref-level").value);
  o.player.oursLevel = Number($<HTMLInputElement>("ours-level").value);
  rebuild(o);
  // The context parts start muted: the task's own part is what's being checked.
  const own: Track = task.kind === "drums" ? "drums" : (task.track as Track);
  for (const t of tracksOf(Array.from({ length: task.bars }, (_, b) => arrangeBar(o.song, b)))) {
    if (t !== own) o.muted.add(t);
  }
  open = o;
  render(o, fromAnswer);
  void loadAudio(o, o.source);
  void loadList();
}

function loadAudio(o: Open, sourceId: string): Promise<Pcm> {
  let got = o.audio.get(sourceId);
  if (!got) {
    const src = o.task.reference.sources.find((s) => s.id === sourceId);
    if (!src) return Promise.reject(new Error(`no source ${sourceId}`));
    const from = (o.task.barStarts[0] ?? 0) + src.offset;
    const to = (o.task.barStarts[o.task.bars] ?? 0) + src.offset;
    const url =
      `/__workbench/audio?path=${encodeURIComponent(src.path)}` +
      `&from=${from.toFixed(5)}&to=${to.toFixed(5)}`;
    got = fetch(url)
      .then((r) => {
        if (!r.ok) throw new Error(`${src.path}: ${r.status}`);
        return r.arrayBuffer();
      })
      .then(parseWav);
    got.catch((e: unknown) => status(`Couldn't load the reference: ${String(e)}`, true));
    o.audio.set(sourceId, got);
  }
  return got;
}

function status(text: string, error = false): void {
  const el = $<HTMLElement>("status");
  el.textContent = text;
  el.classList.toggle("error", error);
}

function markDirty(o: Open): void {
  o.dirty = true;
  status("Edited, not saved yet.");
}

function render(o: Open, answer: WorkbenchAnswer | null): void {
  const { task } = o;
  $<HTMLElement>("empty").hidden = true;
  $<HTMLElement>("bench").hidden = false;
  $<HTMLElement>("title").textContent = task.title;
  const last = task.firstBar + task.bars - 1;
  $<HTMLElement>("meta").textContent =
    `${task.id} · ${task.song} · bars ${task.firstBar} to ${last} · ${o.player.bpm().toFixed(2)} BPM ` +
    `(per-bar grid in mix time, bar ${task.firstBar} at ${(task.barStarts[0] ?? 0).toFixed(3)} s)`;
  $<HTMLElement>("note").textContent = task.note;
  $<HTMLTextAreaElement>("comment").value = answer?.comment ?? "";
  status(
    answer
      ? `Showing your answer saved ${new Date(answer.savedAt).toLocaleString()}.`
      : "Claude's draft. Nothing saved yet.",
  );

  // Reference source.
  const source = $<HTMLSelectElement>("source");
  source.replaceChildren(
    ...task.reference.sources.map((s) => new Option(s.label, s.id, false, s.id === o.source)),
  );
  source.onchange = () => {
    o.source = source.value;
    void loadAudio(o, o.source);
    if (o.player.playing) void play(o);
  };

  // Loop range.
  const from = $<HTMLSelectElement>("loop-from");
  const to = $<HTMLSelectElement>("loop-to");
  const bars = Array.from({ length: task.bars }, (_, b) => b);
  from.replaceChildren(...bars.map((b) => new Option(String(task.firstBar + b), String(b))));
  to.replaceChildren(...bars.map((b) => new Option(String(task.firstBar + b), String(b))));
  from.value = "0";
  to.value = String(task.bars - 1);
  const loopChanged = () => {
    let a = Number(from.value);
    let b = Number(to.value);
    if (b < a) [a, b] = [b, a];
    o.player.loop = [a, b];
    if (o.player.playing) void play(o);
  };
  from.onchange = loopChanged;
  to.onchange = loopChanged;

  // Kit (drum tasks).
  const kit = $<HTMLSelectElement>("kit");
  kit.replaceChildren(
    ...(Object.keys(KIT_LABELS) as KitName[]).map(
      (k) => new Option(KIT_LABELS[k], k, false, k === o.kit),
    ),
  );
  kit.onchange = () => {
    o.kit = kit.value as KitName;
    rebuild(o);
    if (o.player.instruments) o.player.applySound(o.player.instruments, o.song);
    applyMixer(o);
    markDirty(o);
  };

  renderMixer(o);
  renderFlags(task.flags);

  const editor = $<HTMLElement>("editor");
  editor.replaceChildren();
  o.grid = null;
  o.roll = null;
  $<HTMLElement>("octave").hidden = task.kind !== "notes";
  if (task.kind === "drums") renderDrums(o, task, editor);
  else renderNotes(o, task, editor);
}

function renderDrums(o: Open, task: DrumTask, host: HTMLElement): void {
  o.grid = new DrumGrid(host, {
    firstBar: task.firstBar,
    voices: o.voices,
    hits: o.hits,
    flags: task.flags,
    onChange: (hits, voices) => {
      o.hits = hits;
      o.voices = voices;
      rebuild(o);
      markDirty(o);
    },
    onMute: (muted) => {
      o.mutedVoices = new Set(muted);
      rebuild(o);
    },
  });
}

function renderNotes(o: Open, task: NoteTask, host: HTMLElement): void {
  const canvas = document.createElement("canvas");
  canvas.className = "roll";
  host.append(canvas);
  const roll = new PianoRoll(canvas, () => undefined);
  o.roll = roll;
  const marks = task.flags
    .filter(
      (f): f is DraftFlag & { bar: number; step: number; midi: number } =>
        f.bar !== undefined && f.step !== undefined && f.midi !== undefined,
    )
    .map((f) => ({ bar: f.bar - task.firstBar, step: f.step, midi: f.midi }));
  const setEditor = () => {
    const [lo, hi] = task.range;
    const rows = hi - lo + 1;
    roll.setEditor({
      bars: o.notes,
      range: [lo + o.octaveShift, hi + o.octaveShift],
      scale: task.scale?.map((pc) => ((pc % 12) + 12) % 12) ?? [
        0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
      ],
      track: task.track,
      height: Math.max(170, rows * 12),
      marks: marks.map((m) => ({ ...m, midi: m.midi + o.octaveShift })),
      commit: (bars) => {
        o.notes = bars;
        rebuild(o);
        roll.show(o.song, o.player.loop[0], o.player.playing);
        markDirty(o);
      },
    });
  };
  roll.show(o.song, 0, false);
  setEditor();
  const shift = (by: number) => {
    o.octaveShift += by;
    o.notes = o.notes.map((bar) => bar.map((n) => ({ ...n, midi: n.midi + by })));
    rebuild(o);
    roll.show(o.song, 0, o.player.playing);
    setEditor();
    $<HTMLElement>("octave-shift").textContent =
      o.octaveShift === 0
        ? "as drafted"
        : `${o.octaveShift > 0 ? "+" : ""}${o.octaveShift / 12} oct`;
    markDirty(o);
  };
  $<HTMLButtonElement>("octave-down").onclick = () => shift(-12);
  $<HTMLButtonElement>("octave-up").onclick = () => shift(12);
  $<HTMLElement>("octave-shift").textContent =
    o.octaveShift === 0 ? "as drafted" : `${o.octaveShift > 0 ? "+" : ""}${o.octaveShift / 12} oct`;
}

/** Flags grouped by reason, each with the bars it touches. */
function renderFlags(flags: readonly DraftFlag[]): void {
  const list = $<HTMLElement>("flags");
  list.replaceChildren();
  const groups = new Map<string, DraftFlag[]>();
  for (const f of flags) groups.set(f.why, [...(groups.get(f.why) ?? []), f]);
  for (const [why, fs] of groups) {
    const li = document.createElement("li");
    const bars = [...new Set(fs.map((f) => f.bar).filter((b) => b !== undefined))];
    li.textContent = why;
    if (bars.length) {
      const where = document.createElement("span");
      where.className = "where";
      where.textContent = ` (bar${bars.length > 1 ? "s" : ""} ${bars.join(", ")})`;
      li.append(where);
    }
    list.append(li);
  }
  $<HTMLElement>("flags-box").hidden = groups.size === 0;
}

function renderMixer(o: Open): void {
  const host = $<HTMLElement>("mixer");
  host.replaceChildren();
  const tracks = tracksOf(
    Array.from({ length: o.task.bars }, (_, b) =>
      arrangeBar(benchSong(o.task, o.sound, parts({ ...o, mutedVoices: new Set() })), b),
    ),
  );
  for (const t of tracks) {
    const row = document.createElement("div");
    row.className = "track";
    const own = o.task.kind === "drums" ? t === "drums" : t === o.task.track;
    const name = document.createElement("span");
    name.textContent = `${TRACK_LABELS[t]}${own ? "" : " (draft, context)"}`;
    const toggle = (label: string, set: Set<Track>, title: string) => {
      const b = document.createElement("button");
      b.textContent = label;
      b.title = title;
      b.className = set.has(t) ? "on" : "";
      b.onclick = () => {
        if (set.has(t)) set.delete(t);
        else set.add(t);
        b.className = set.has(t) ? "on" : "";
        applyMixer(o);
      };
      return b;
    };
    row.append(name, toggle("M", o.muted, "Mute"), toggle("S", o.soloed, "Solo"));
    host.append(row);
  }
}

function applyMixer(o: Open): void {
  const inst = o.player.instruments;
  if (!inst) return;
  for (const t of Object.keys(inst.channels) as Track[]) {
    o.player.setMuted(t, o.muted.has(t));
    o.player.setSoloed(t, o.soloed.has(t));
  }
}

async function play(o: Open): Promise<void> {
  status("Loading…");
  try {
    const pcm = await loadAudio(o, o.source);
    rebuild(o);
    await o.player.play(pcm, o.song, o.source);
    applyMixer(o);
    status(o.dirty ? "Edited, not saved yet." : "Playing.");
  } catch (e) {
    status(`Couldn't play: ${String(e)}`, true);
  }
}

function answerOf(o: Open): WorkbenchAnswer {
  const { task } = o;
  const base = {
    version: WORKBENCH_VERSION,
    task: task.id,
    song: task.song,
    firstBar: task.firstBar,
    bars: task.bars,
    savedAt: new Date().toISOString(),
    comment: $<HTMLTextAreaElement>("comment").value,
  };
  if (task.kind === "drums") {
    return {
      ...base,
      kind: "drums",
      voices: o.voices,
      hits: o.hits,
      grooves: grooveBars(o.hits),
      kit: o.kit,
    };
  }
  return { ...base, kind: "notes", track: task.track, notes: o.notes, octaveShift: o.octaveShift };
}

async function save(o: Open): Promise<void> {
  const answer = answerOf(o);
  try {
    const res = await fetch(`/__workbench/${encodeURIComponent(o.task.id)}.json`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(answer, null, 1),
    });
    if (!res.ok) throw new Error(await res.text());
    const where = await res.text();
    const current = await getJson<Transcription | null>(
      `/__workbench/transcription/${encodeURIComponent(o.task.song)}`,
    );
    const merged = mergeAnswer(current, o.task, answer);
    const t = await fetch(`/__workbench/transcription/${encodeURIComponent(o.task.song)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(merged, null, 1),
    });
    if (!t.ok) throw new Error(await t.text());
    o.dirty = false;
    status(`Saved ${new Date(answer.savedAt).toLocaleTimeString()} to ${where}. Tell Claude.`);
    void loadList();
  } catch (e) {
    status(`Couldn't save: ${String(e)}`, true);
  }
}

function setSide(side: Side): void {
  if (!open) return;
  open.player.setSide(side);
  for (const b of document.querySelectorAll<HTMLButtonElement>("[data-side]")) {
    b.classList.toggle("on", b.dataset.side === side);
  }
}

function wire(): void {
  $<HTMLButtonElement>("play").onclick = () => {
    if (!open) return;
    if (open.player.playing) open.player.stop();
    else void play(open);
  };
  for (const b of document.querySelectorAll<HTMLButtonElement>("[data-side]")) {
    b.onclick = () => setSide(b.dataset.side as Side);
  }
  const levels = () => {
    if (!open) return;
    const ref = Number($<HTMLInputElement>("ref-level").value);
    const ours = Number($<HTMLInputElement>("ours-level").value);
    $<HTMLElement>("ref-db").textContent = `${ref > 0 ? "+" : ""}${ref} dB`;
    $<HTMLElement>("ours-db").textContent = `${ours > 0 ? "+" : ""}${ours} dB`;
    open.player.setLevels(ref, ours);
  };
  $<HTMLInputElement>("ref-level").oninput = levels;
  $<HTMLInputElement>("ours-level").oninput = levels;
  $<HTMLSelectElement>("speed").onchange = () => {
    if (!open) return;
    open.player.rate = Number($<HTMLSelectElement>("speed").value);
    rebuild(open);
    if (open.player.playing) void play(open);
  };
  $<HTMLButtonElement>("save").onclick = () => open && void save(open);
  $<HTMLButtonElement>("reset").onclick = () => {
    const o = open;
    if (!o || !confirm("Go back to Claude's draft? A saved answer stays on disk until you save.")) {
      return;
    }
    const { task } = o;
    o.player.stop();
    if (task.kind === "drums") {
      o.hits = task.hits;
      o.voices = task.voices;
      o.mutedVoices = new Set();
    } else {
      o.notes = task.notes;
      o.octaveShift = 0;
    }
    rebuild(o);
    render(o, null);
    markDirty(o);
  };
  document.addEventListener("keydown", (e) => {
    const target = e.target as HTMLElement;
    if (target.closest("textarea, input, select")) return;
    if (e.code === "Space") {
      e.preventDefault();
      $<HTMLButtonElement>("play").click();
    }
    const side = ({ Digit1: "ref", Digit2: "ours", Digit3: "both" } as Record<string, Side>)[
      e.code
    ];
    if (side) setSide(side);
  });
  window.addEventListener("hashchange", () => {
    const id = location.hash.slice(1);
    if (id && id !== open?.task.id) void openTask(id).catch((e) => status(String(e), true));
  });
  window.addEventListener("beforeunload", (e) => {
    if (open?.dirty) e.preventDefault();
  });
  const frame = () => {
    open?.grid?.setPlayhead(open.player.position());
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

wire();
void loadList();
// For checks from the console: the open task and its player.
(window as unknown as { workbench: () => Open | null }).workbench = () => open;
const first = location.hash.slice(1);
if (first) void openTask(first).catch((e) => status(String(e), true));
