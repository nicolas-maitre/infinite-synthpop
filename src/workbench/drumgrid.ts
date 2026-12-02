/**
 * The drum-grid task: one row per voice, one cell per 16th, up to four bars a line. A click steps
 * a cell through full → accent → ghost → off; dragging paints the first cell's new level along;
 * a right-click clears. Cells, rows and bars the draft is unsure of are marked in amber, with the
 * reason on hover.
 */
import { DRUM_VOICES, type DrumVoice } from "../arranger";
import { nextLevel } from "./grooves";
import type { DraftFlag, GridHit, HitLevel } from "./types";

export const VOICE_LABELS: Record<DrumVoice, string> = {
  kick: "Kick",
  snare: "Snare",
  clap: "Clap",
  hat: "Closed hat",
  openhat: "Open hat",
  crash: "Crash",
  tomh: "Tom high",
  tomm: "Tom mid",
  toml: "Tom low",
  rim: "Rim",
  tamb: "Tambourine",
  cabasa: "Cabasa",
};

/** Rows top to bottom: cymbals and hats, percussion, toms, then the backbeat and the kick. */
const ROW_ORDER: readonly DrumVoice[] = [
  "crash",
  "openhat",
  "hat",
  "tamb",
  "cabasa",
  "rim",
  "tomh",
  "tomm",
  "toml",
  "clap",
  "snare",
  "kick",
];

const STEP_NAMES = "1 e & a 2 e & a 3 e & a 4 e & a".split(" ");
const BARS_PER_LINE = 4;

export interface DrumGridOptions {
  firstBar: number;
  voices: DrumVoice[];
  hits: GridHit[][];
  flags: DraftFlag[];
  onChange(hits: GridHit[][], voices: DrumVoice[]): void;
  onMute(muted: ReadonlySet<DrumVoice>): void;
}

export class DrumGrid {
  private hits: GridHit[][];
  private voices: DrumVoice[];
  private muted = new Set<DrumVoice>();
  /** Cells by "bar:step" for the playhead. */
  private columns = new Map<string, HTMLElement[]>();
  private lit: HTMLElement[] = [];
  private paint: { level: HitLevel | null } | null = null;

  constructor(
    private readonly host: HTMLElement,
    private readonly opts: DrumGridOptions,
  ) {
    this.hits = opts.hits.map((bar) => bar.map((h) => ({ ...h })));
    this.voices = [...opts.voices];
    window.addEventListener("pointerup", () => (this.paint = null));
    this.render();
  }

  private level(bar: number, voice: DrumVoice, step: number): HitLevel | null {
    return this.hits[bar]?.find((h) => h.voice === voice && h.step === step)?.level ?? null;
  }

  private set(bar: number, voice: DrumVoice, step: number, level: HitLevel | null): void {
    const hits = (this.hits[bar] ??= []);
    const i = hits.findIndex((h) => h.voice === voice && h.step === step);
    if (i >= 0) hits.splice(i, 1);
    if (level) hits.push({ voice, step, level });
    hits.sort((a, b) => a.step - b.step || a.voice.localeCompare(b.voice));
  }

  /** The flags on one cell: those naming its 16th, and those naming its voice in its bar. */
  private cellFlags(
    bar: number,
    voice: DrumVoice,
    step: number,
  ): { exact: string[]; row: string[] } {
    const song = this.opts.firstBar + bar;
    const fits = (f: DraftFlag) =>
      (f.bar === undefined || f.bar === song) && (f.voice === undefined || f.voice === voice);
    return {
      exact: this.opts.flags.filter((f) => fits(f) && f.step === step).map((f) => f.why),
      row: this.opts.flags
        .filter(
          (f) => fits(f) && f.step === undefined && f.bar !== undefined && f.voice !== undefined,
        )
        .map((f) => f.why),
    };
  }

  render(): void {
    const { host } = this;
    host.replaceChildren();
    this.columns.clear();
    const bars = this.hits.length;
    for (let line = 0; line < bars; line += BARS_PER_LINE) {
      const span = Math.min(BARS_PER_LINE, bars - line);
      const table = document.createElement("div");
      table.className = "dg-line";
      table.style.gridTemplateColumns = `9.5rem repeat(${span * 16}, minmax(1.1rem, 1fr))`;
      // Header: bar numbers (amber when the bar is flagged), then the 16ths.
      table.append(cell("dg-corner", ""));
      for (let b = line; b < line + span; b++) {
        const flags = this.opts.flags.filter(
          (f) => f.bar === this.opts.firstBar + b && f.voice === undefined && f.step === undefined,
        );
        const head = cell(
          `dg-bar${flags.length ? " flagged" : ""}`,
          `Bar ${this.opts.firstBar + b}`,
        );
        head.style.gridColumn = `span 16`;
        if (flags.length) head.title = flags.map((f) => f.why).join("\n");
        table.append(head);
      }
      table.append(cell("dg-corner", ""));
      for (let b = line; b < line + span; b++) {
        for (let s = 0; s < 16; s++) {
          table.append(cell(`dg-step${s % 4 === 0 ? " beat" : ""}`, STEP_NAMES[s] ?? ""));
        }
      }
      for (const voice of this.voices) {
        const rowFlags = this.opts.flags.filter(
          (f) => f.voice === voice && f.bar === undefined && f.step === undefined,
        );
        const label = cell(`dg-voice${rowFlags.length ? " flagged" : ""}`, "");
        if (rowFlags.length) label.title = rowFlags.map((f) => f.why).join("\n");
        const name = document.createElement("span");
        name.textContent = VOICE_LABELS[voice];
        const mute = document.createElement("button");
        mute.className = `dg-mute${this.muted.has(voice) ? " on" : ""}`;
        mute.textContent = "M";
        mute.title = `Mute the ${VOICE_LABELS[voice].toLowerCase()} in ours`;
        mute.addEventListener("click", () => {
          if (this.muted.has(voice)) this.muted.delete(voice);
          else this.muted.add(voice);
          this.opts.onMute(this.muted);
          this.render();
        });
        label.append(name, mute);
        table.append(label);
        for (let b = line; b < line + span; b++) {
          for (let s = 0; s < 16; s++) table.append(this.cellFor(b, voice, s));
        }
      }
      host.append(table);
    }
    // Add a voice from the kit.
    const missing = DRUM_VOICES.filter((v) => !this.voices.includes(v));
    if (missing.length) {
      const add = document.createElement("select");
      add.className = "dg-add";
      add.append(new Option("+ Add a voice from the kit…", ""));
      for (const v of missing) add.append(new Option(VOICE_LABELS[v], v));
      add.addEventListener("change", () => {
        const v = add.value as DrumVoice;
        if (!v) return;
        this.voices.push(v);
        this.voices.sort((a, b) => ROW_ORDER.indexOf(a) - ROW_ORDER.indexOf(b));
        this.changed();
        this.render();
      });
      host.append(add);
    }
  }

  private cellFor(bar: number, voice: DrumVoice, step: number): HTMLElement {
    const level = this.level(bar, voice, step);
    const flags = this.cellFlags(bar, voice, step);
    const el = cell(
      `dg-cell${step % 4 === 0 ? " beat" : ""}${step === 0 ? " bar" : ""}${level ? ` ${level}` : ""}` +
        `${flags.exact.length ? " flagged" : flags.row.length ? " flagged-row" : ""}` +
        `${this.muted.has(voice) ? " muted" : ""}`,
      "",
    );
    const why = [...flags.exact, ...flags.row];
    el.title =
      `Bar ${this.opts.firstBar + bar}, ${STEP_NAMES[step]} (${voice}): ${level ?? "off"}` +
      (why.length ? `\n⚑ ${why.join("\n⚑ ")}` : "");
    el.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      if (e.button === 2) return;
      const next = nextLevel(this.level(bar, voice, step));
      this.paint = { level: next };
      this.apply(el, bar, voice, step, next);
    });
    el.addEventListener("pointerenter", () => {
      if (this.paint) this.apply(el, bar, voice, step, this.paint.level);
    });
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      this.apply(el, bar, voice, step, null);
    });
    const key = `${bar}:${step}`;
    const column = this.columns.get(key) ?? [];
    column.push(el);
    this.columns.set(key, column);
    return el;
  }

  private apply(
    el: HTMLElement,
    bar: number,
    voice: DrumVoice,
    step: number,
    level: HitLevel | null,
  ) {
    if (this.level(bar, voice, step) === level) return;
    this.set(bar, voice, step, level);
    el.classList.remove("full", "accent", "ghost");
    if (level) el.classList.add(level);
    el.title = el.title.replace(/: (full|accent|ghost|off)/, `: ${level ?? "off"}`);
    this.changed();
  }

  private changed(): void {
    this.opts.onChange(
      this.hits.map((bar) => bar.map((h) => ({ ...h }))),
      [...this.voices],
    );
  }

  /** Lights the playhead's column (null: none). */
  setPlayhead(at: { bar: number; step: number } | null): void {
    const cells = at ? (this.columns.get(`${at.bar}:${Math.floor(at.step)}`) ?? []) : [];
    if (cells === this.lit) return;
    for (const c of this.lit) c.classList.remove("now");
    for (const c of cells) c.classList.add("now");
    this.lit = cells;
  }
}

function cell(className: string, text: string): HTMLElement {
  const el = document.createElement("div");
  el.className = className;
  el.textContent = text;
  return el;
}
