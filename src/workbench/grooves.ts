/**
 * Drum-grid hits ↔ the engine's DrumHit and the `Groove` strings of genres.ts, so an answer reads
 * straight into a groove table: "X" full, "x" accent (about 3 dB under), "g" ghost (about 6 dB
 * under), "." none; the hats share one row, "x" closed and "o" open.
 */
import type { DrumHit, DrumVoice } from "../arranger";
import type { GridHit, GrooveBars, HitLevel } from "./types";

/** The engine velocity of each level: what arranger.ts `patternLevel` plays for X, x and g. */
export const LEVEL_VEL: Record<HitLevel, number> = { full: 1, accent: 0.75, ghost: 0.5 };
export const LEVEL_CHAR: Record<HitLevel, string> = { full: "X", accent: "x", ghost: "g" };
/** A click on a cell steps through these. */
export const LEVEL_CYCLE: readonly (HitLevel | null)[] = [null, "full", "accent", "ghost"];

export function nextLevel(level: HitLevel | null): HitLevel | null {
  const i = LEVEL_CYCLE.indexOf(level);
  return LEVEL_CYCLE[(i + 1) % LEVEL_CYCLE.length] ?? null;
}

/** A bar of grid hits as the engine plays them (muted voices left out). */
export function toDrumHits(hits: readonly GridHit[], muted: ReadonlySet<DrumVoice> = new Set()) {
  return hits
    .filter((h) => !muted.has(h.voice))
    .map((h): DrumHit => ({ voice: h.voice, step: h.step, vel: LEVEL_VEL[h.level] }))
    .sort((a, b) => a.step - b.step);
}

/** Every voice's row as one 16-character string per bar; the hats as one "hats" row. */
export function grooveBars(bars: readonly (readonly GridHit[])[]): GrooveBars {
  const out: GrooveBars = {};
  const voices = new Set(bars.flat().map((h) => h.voice));
  const row = (key: keyof GrooveBars, pick: (h: GridHit) => string | null) => {
    out[key] = bars.map((hits) => {
      const cells = Array.from({ length: 16 }, () => ".");
      for (const h of hits) {
        const c = pick(h);
        // An open hat wins a cell it shares with a closed one.
        if (c && h.step >= 0 && h.step < 16 && cells[h.step] !== "o") cells[h.step] = c;
      }
      return cells.join("");
    });
  };
  if (voices.has("hat") || voices.has("openhat")) {
    row("hats", (h) => (h.voice === "openhat" ? "o" : h.voice === "hat" ? "x" : null));
  }
  for (const voice of voices) {
    if (voice === "hat" || voice === "openhat") continue;
    row(voice, (h) => (h.voice === voice ? LEVEL_CHAR[h.level] : null));
  }
  return out;
}

/** Grid hits from `Groove`-style rows (the inverse of grooveBars, for tests and pasting). */
export function fromGrooveBars(rows: GrooveBars): GridHit[][] {
  const count = Math.max(0, ...Object.values(rows).map((r) => r?.length ?? 0));
  const bars: GridHit[][] = Array.from({ length: count }, () => []);
  for (const [key, strings] of Object.entries(rows) as [keyof GrooveBars, string[]][]) {
    strings.forEach((s, bar) => {
      [...s].forEach((c, step) => {
        if (key === "hats") {
          if (c === "x") bars[bar]?.push({ voice: "hat", step, level: "full" });
          if (c === "o") bars[bar]?.push({ voice: "openhat", step, level: "full" });
          return;
        }
        const level = (Object.keys(LEVEL_CHAR) as HitLevel[]).find((l) => LEVEL_CHAR[l] === c);
        if (level) bars[bar]?.push({ voice: key, step, level });
      });
    });
  }
  return bars;
}
