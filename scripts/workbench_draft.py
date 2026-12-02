"""Drafts workbench tasks for one song (docs/workbench.md, docs/plans/workbench.md).

    inspiration/tools/amt-venv/bin/python -I scripts/workbench_draft.py \
        inspiration/workbench/<song>/song.json [--rerun]

Reads the song's config (the format is in docs/workbench.md) and writes, next to it:
- `grid.json`: every bar's start in mix time, fitted per bar to ADTOF's kicks;
- `tasks/<id>.json`: one task per entry of the config's `tasks` (src/workbench/types.ts).

The pipeline is the transcription trial's (docs/references/transcription-trial.md §6):
- drums: ADTOF on the full mix. A kick under a snare is kept or dropped as the config says, and
  flagged either way. Hats whose high band still rings 90 ms on are drafted open (or flagged as
  maybe open); bars where ADTOF hears next to nothing get their hits from the drum stem's high
  band. Claps, toms, crashes, percussion and fill bars are flagged.
- bass: MuScriptor (large) on the BS-RoFormer bass stem, its bass-labelled notes within 19
  semitones of the bar's lowest (that drops bleed from the parts above). Flagged: odd 16ths that
  recur in the same place in the same chord's bars (a sequencer echo, ghost notes, or an
  artefact), the ones Basic Pitch hears recurring where MuScriptor doesn't, and each bar's lowest
  note, whose octave the tools can get wrong.
  With --fast, or when MuScriptor isn't installed, Basic Pitch drafts instead: one note per onset
  (the longest, then the lowest), under the config's top note.

The tools run only when their output is missing (or with --rerun): ADTOF in seconds, Basic Pitch
in seconds, MuScriptor in about 3 minutes. --only writes just the named tasks. Everything written
stays in the gitignored inspiration/.
"""

import argparse
import json
import subprocess
import sys
from collections import Counter, defaultdict
from pathlib import Path

import numpy as np

sys.dont_write_bytecode = True  # no __pycache__ in scripts/
sys.path.insert(0, str(Path(__file__).resolve().parent))
import score_transcription as st  # noqa: E402

VERSION = 1
ADTOF_VOICE = {35: "kick", 36: "kick", 38: "snare", 40: "snare", 42: "hat", 44: "hat", 46: "openhat",
               47: "tomm", 45: "toml", 48: "tomh", 49: "crash", 51: "crash", 57: "crash"}
NAMES = ["C", "D♭", "D", "E♭", "E", "F", "G♭", "G", "A♭", "A", "B♭", "B"]
STEP_NAMES = ["1", "1e", "1&", "1a", "2", "2e", "2&", "2a", "3", "3e", "3&", "3a", "4", "4e", "4&", "4a"]


def note_name(midi):
    return f"{NAMES[midi % 12]}{midi // 12 - 1}"


# ── Running the tools ───────────────────────────────────────────────────────────────────────────

def run_adtof(audio, out):
    adtof = Path(sys.executable).parent / "adtof"
    print(f"ADTOF on {audio.name} …", flush=True)
    subprocess.run([str(adtof), "--audio", str(audio), "--out", str(out)], check=True,
                   stdout=subprocess.DEVNULL)


def run_basic_pitch(audio, out):
    from basic_pitch import ICASSP_2022_MODEL_PATH
    from basic_pitch.inference import Model, predict
    print(f"Basic Pitch on {audio.name} …", flush=True)
    # The trial's bass settings (inspiration/tools/trial-scripts/run_bp.py, kind "bass").
    _, midi, _ = predict(str(audio), Model(ICASSP_2022_MODEL_PATH), onset_threshold=0.5,
                         frame_threshold=0.3, minimum_note_length=58.0, minimum_frequency=27.0,
                         maximum_frequency=400.0)
    midi.write(str(out))


def run_muscriptor(audio, out):
    """MuScriptor large, CFG 2, raw times (as the trial's inspiration/tools/trial-scripts/run_mus.py).
    About 3 minutes for a stem on the M1 Pro."""
    import torch
    from muscriptor import TranscriptionModel
    print(f"MuScriptor on {audio.name} (about 3 minutes) …", flush=True)
    # Load on the CPU in fp16, then move: loading straight to MPS holds the fp32 weights and the
    # fp32 model on the GPU at once (11 GB for large), which runs out of memory on 16 GB.
    dev = torch.device("mps" if torch.backends.mps.is_available() else "cpu")
    model = TranscriptionModel.load_model(
        "large", device="cpu", dtype=torch.float16 if dev.type == "mps" else torch.float32)
    if dev.type == "mps":
        model._model.to(dev)
        for m in model._model.modules():
            if hasattr(m, "device") and isinstance(getattr(m, "device"), (torch.device, str)):
                m.device = dev
        model._device = dev
    events = model.transcribe(str(audio), cfg_coef=2.0)
    out.write_bytes(model.events_to_midi_bytes(iter(list(events))))


def have_muscriptor():
    try:
        import muscriptor  # noqa: F401
        return True
    except ImportError:
        return False


# ── The grid ────────────────────────────────────────────────────────────────────────────────────

def fit_grid(kicks, first_bar, last_bar, bar0, bar_len):
    """Per-bar starts (first_bar … last_bar + 1) in mix time: the straight line, moved per bar by
    the median offset of the kicks on the beats of that bar and its neighbours."""
    kicks = np.sort(np.asarray(kicks))
    bars = np.arange(first_bar, last_bar + 2)
    xs, ys = [], []
    for b in bars:
        for k in range(4):
            t = bar0 + (b + k / 4) * bar_len
            j = np.searchsorted(kicks, t)
            near = [kicks[i] for i in (j - 1, j) if 0 <= i < len(kicks)]
            if near:
                best = min(near, key=lambda x: abs(x - t))
                if abs(best - t) < 0.06:
                    xs.append(b + k / 4)
                    ys.append(best - t)
    xs, ys = np.array(xs), np.array(ys)
    offs = []
    for b in bars:
        m = (xs >= b - 1) & (xs < b + 2)
        offs.append(np.median(ys[m]) if m.sum() >= 3 else np.nan)
    offs = np.array(offs)
    good = ~np.isnan(offs)
    if good.any():
        offs = np.interp(bars, bars[good], offs[good])
    else:
        offs = np.zeros(len(bars))
    starts = bar0 + bars * bar_len + offs
    resid = ys - np.interp(xs, bars, offs) if len(xs) else np.array([0.0])
    return [round(float(t), 4) for t in starts], float(resid.std()), len(xs)


class Grid:
    def __init__(self, first_bar, starts):
        self.first = first_bar
        self.starts = np.asarray(starts)

    def place(self, t):
        """(bar, step) of the 16th nearest to t, or None outside the grid."""
        i = int(np.searchsorted(self.starts, t, side="right")) - 1
        if i < 0:
            i = 0
        if i >= len(self.starts) - 1:
            i = len(self.starts) - 2
        s0, s1 = self.starts[i], self.starts[i + 1]
        pos = (t - s0) / (s1 - s0)
        steps = int(round(pos * 16))
        bar = self.first + i + steps // 16
        if bar < self.first or bar >= self.first + len(self.starts) - 1:
            return None
        return bar, steps % 16

    def sixteenth(self, bar):
        i = bar - self.first
        return (self.starts[i + 1] - self.starts[i]) / 16

    def start(self, bar):
        return float(self.starts[bar - self.first])


# ── Drums ───────────────────────────────────────────────────────────────────────────────────────

def high_band(path):
    import scipy.signal as sg
    import soundfile as sf
    y, sr = sf.read(str(path), always_2d=True)
    y = y.mean(1)
    b, a = sg.butter(4, 6000 / (sr / 2), "high")
    h = sg.filtfilt(b, a, y)
    env = np.sqrt(np.convolve(h ** 2, np.ones(221) / 221, "same"))
    return env, sr


def db(x):
    return 20 * np.log10(x + 1e-9)


def ring(env, sr, t):
    """dB from a hit's high-band peak to its level 85–110 ms on, and the peak (dBFS)."""
    i = int(t * sr)
    peak = env[max(0, i - int(0.01 * sr)): i + int(0.03 * sr)].max()
    late = env[i + int(0.085 * sr): i + int(0.11 * sr)].mean()
    return db(late) - db(peak), db(peak)


def stem_onsets(env, sr, t0, t1):
    """High-band onsets between t0 and t1: a rise of 15 dB over the last 50 ms, above −60 dBFS."""
    hop = int(0.005 * sr)
    out, last = [], -1.0
    for i in range(int(t0 * sr), int(t1 * sr), hop):
        now = db(env[i])
        before = db(env[max(0, i - int(0.05 * sr)): i].min() if i > 0 else env[i])
        t = i / sr
        if now > -60 and now - before > 15 and t - last > 0.08:
            # The peak within the next 20 ms is the hit.
            j = i + int(np.argmax(env[i: i + int(0.02 * sr)]))
            out.append(j / sr)
            last = t
    return out


def draft_drums(cfg, ins, grid, adtof_notes):
    dcfg = cfg["drums"]
    hits = defaultdict(dict)  # bar → {(voice, step): level}
    flags = []
    raw = defaultdict(list)  # bar → [(voice, step, time)]
    for n in adtof_notes:
        voice = ADTOF_VOICE.get(n["pitch"])
        placed = grid.place(n["start"])
        if voice and placed:
            raw[placed[0]].append((voice, placed[1], n["start"]))
    env, sr = high_band(ins / dcfg["stem"])
    keep_kick = dcfg.get("kickUnderSnare", "drop") == "keep"
    first, last = grid.first, grid.first + len(grid.starts) - 2
    for bar in range(first, last + 1):
        cells = raw.get(bar, [])
        snares = {s for v, s, _ in cells if v == "snare"}
        if len(cells) <= dcfg.get("sparseBelow", 2):
            # ADTOF hears next to nothing (an intro without a kit): read the stem's high band.
            for t in stem_onsets(env, sr, grid.start(bar) - grid.sixteenth(bar) / 2,
                                 grid.start(bar + 1) - grid.sixteenth(bar) / 2):
                placed = grid.place(t)
                if not placed or placed[0] != bar:
                    continue
                r, peak = ring(env, sr, t)
                voice = "openhat" if r > -12 else "hat"
                hits[bar][(voice, placed[1])] = "full"
                flags.append(dict(bar=bar, step=placed[1], voice=voice, why=(
                    f"from the drum stem's high band (ADTOF heard nothing here; {peak:.0f} dBFS, "
                    f"{r:.0f} dB 90 ms on): {'open' if voice == 'openhat' else 'closed'} hat, "
                    "a cymbal, or percussion?")))
            continue
        ringing = []
        for voice, step, t in cells:
            if voice == "kick" and step in snares:
                why = ("kick under the snare: " + ("kept (" + dcfg.get("kickWhy", "") + ")"
                       if keep_kick else "dropped by the trial's rule") +
                       ". A kick, or the snare's own low end?")
                flags.append(dict(bar=bar, step=step, voice="kick", why=why))
                if not keep_kick:
                    continue
            if voice == "hat" and step not in snares and (step - 1) % 16 not in snares:
                r, _ = ring(env, sr, t)
                if r > -20:
                    ringing.append((step, r))
            if voice in ("crash", "tomm", "toml", "tomh"):
                flags.append(dict(bar=bar, step=step, voice=voice, why=(
                    "ADTOF's cymbal class: a crash, a ride, an open hat?" if voice == "crash" else
                    "ADTOF's tom class (one class for all toms): which tom, or a tom at all?")))
            hits[bar][(voice, step)] = "full"
        hats = sum(1 for v, _, _ in cells if v == "hat")
        if hats and len(ringing) > hats / 2:
            flags.append(dict(bar=bar, voice="hat", why=(
                "the high band rings through the bar (most hats still −20 dB or louder 90 ms on): "
                "open hats, or a sustained sound (a shaker, a sequencer) under closed ones?")))
        else:
            for step, r in ringing:
                if r > -12:
                    del hits[bar][("hat", step)]
                    hits[bar][("openhat", step)] = "full"
                    flags.append(dict(bar=bar, step=step, voice="openhat", why=(
                        f"drafted open: its high band is still {r:.0f} dB 90 ms on (ADTOF has one "
                        "hat class)")))
                else:
                    flags.append(dict(bar=bar, step=step, voice="hat", why=(
                        f"maybe open: its high band is {r:.0f} dB 90 ms on")))
        odd_snares = sorted(s for s in snares if s not in (4, 12))
        if odd_snares or (bar - dcfg.get("phraseStart", 0)) % 8 == 7:
            flags.append(dict(bar=bar, why=(
                "fill bar" + (f": snares on {', '.join(STEP_NAMES[s] for s in odd_snares)}"
                              if odd_snares else " (8th bar)") +
                ". Check the snare, toms, crash and open hat; ADTOF is weak on fills.")))
    for f in dcfg.get("flags", []):
        lo, hi = f.get("bars", [first, last])
        for bar in range(lo, hi + 1):
            flags.append({k: v for k, v in dict(bar=bar, step=f.get("step"), voice=f.get("voice"),
                                                 why=f["why"]).items() if v is not None})
    return hits, flags


# ── Bass ────────────────────────────────────────────────────────────────────────────────────────

BASS_PROGRAMS = range(32, 40)  # General MIDI's basses: MuScriptor's "bass" label
CEILING = 19  # semitones over the bar's lowest note (the trial's rule against bleed from above)


def muscriptor_bass(notes, grid):
    """MuScriptor's bass-labelled notes within CEILING semitones of their bar's lowest."""
    notes = [n for n in notes if not n["drum"] and n["program"] in BASS_PROGRAMS]
    bar_of = [(grid.place(n["start"]) or (None,))[0] for n in notes]
    low = {}
    for n, b in zip(notes, bar_of):
        if b is not None:
            low[b] = min(low.get(b, 999), n["pitch"])
    return [n for n, b in zip(notes, bar_of) if b is not None and n["pitch"] - low[b] <= CEILING]


def basic_pitch_bass(notes, top):
    """Basic Pitch's notes under `top`, one per onset: the longest, then the lowest."""
    notes = sorted((n for n in notes if n["pitch"] <= top), key=lambda n: n["start"])
    kept, i = [], 0
    while i < len(notes):
        j = i
        while j + 1 < len(notes) and notes[j + 1]["start"] - notes[i]["start"] < 0.04:
            j += 1
        group = notes[i: j + 1]
        # The longest, then the lowest: an octave pair struck together is usually the long note
        # and a short harmonic blip (the trial kept the lowest).
        kept.append(max(group, key=lambda n: (round((n["end"] - n["start"]) / 0.06), -n["pitch"])))
        i = j + 1
    return kept


def bass_bars(notes, grid):
    """Notes on the grid by bar, a note struck twice on one 16th kept once (the longer)."""
    bars = defaultdict(dict)
    for n in notes:
        placed = grid.place(n["start"])
        if not placed:
            continue
        bar, step = placed
        dur = max(1, int(round((n["end"] - n["start"]) / grid.sixteenth(bar))))
        old = bars[bar].get((step, n["pitch"]))
        if not old or old["dur"] < dur:
            bars[bar][(step, n["pitch"])] = dict(step=step, dur=dur, midi=n["pitch"], vel=0.85)
    return defaultdict(list, {b: sorted(v.values(), key=lambda n: (n["step"], n["midi"]))
                              for b, v in bars.items()})


def recurring(bcfg, bars):
    """Odd 16ths struck short in the same place among the bars of one chord:
    {(step, midi, bars of that chord): how many of them have it}."""
    found = {}
    for block in bcfg.get("recurring", []):
        lo, hi = block["bars"]
        period = block.get("period", 2)
        for phase in range(period):
            group = tuple(b for b in range(lo, hi + 1) if (b - lo) % period == phase)
            count = Counter((n["step"], n["midi"]) for b in group for n in bars[b]
                            if n["step"] % 2 == 1 and n["dur"] <= 1)
            for (step, midi), c in count.items():
                if c >= max(3, block.get("share", 0.25) * len(group)):
                    found[(step, midi, group)] = c
    return found


def draft_bass(cfg, grid, notes, drafter, second=None):
    """The bass by bar and its flags. `drafter` names the tool that heard `notes`; `second` is
    (name, bars) of another tool's draft, whose recurring extra 16ths are flagged where the
    draft hasn't got them."""
    bcfg = cfg["bass"]
    bars = bass_bars(notes, grid)
    flags = []
    mine = recurring(bcfg, bars)
    for (step, midi, group), c in mine.items():
        for b in group:
            flags.append(dict(bar=b, step=step, midi=midi, why=(
                f"{note_name(midi)} on {STEP_NAMES[step]}: a short extra 16th in {c} of these "
                f"{len(group)} bars. Real (a sequencer echo, ghost notes) or an artefact? Listen on "
                "the bass stem.")))
    if second:
        name, other = second
        for (step, midi, group), c in recurring(bcfg, other).items():
            if (step, midi, group) in mine:
                continue
            here = sum(any(n["step"] == step and n["midi"] == midi for n in bars[b]) for b in group)
            for b in group:
                flags.append(dict(bar=b, step=step, midi=midi, why=(
                    f"{note_name(midi)} on {STEP_NAMES[step]}: {name} hears a short extra 16th "
                    f"here in {c} of these {len(group)} bars, {drafter} in {here}. Real or an "
                    "artefact of the stem? Listen on the bass stem.")))
    # The octave of the lowest notes: the tools can hear a low note's 2nd harmonic louder than
    # its fundamental (Self Control's iv chord: every tool heard B1 where the MIDI has B0).
    for b, ns in bars.items():
        if not ns:
            continue
        low = min(n["midi"] for n in ns)
        first = min((n for n in ns if n["midi"] == low), key=lambda n: n["step"])
        flags.append(dict(bar=b, step=first["step"], midi=low, why=(
            f"{note_name(low)}, the bar's lowest note: this octave on the record, or "
            f"{note_name(low - 12)}? Tools can take a low note's 2nd harmonic for the note.")))
    return bars, flags


# ── Tasks ───────────────────────────────────────────────────────────────────────────────────────

def harmony_for(cfg, first, count):
    for block in cfg.get("harmony", []):
        lo, hi = block["bars"]
        if lo <= first and first + count - 1 <= hi:
            cycle = block["cycle"]
            return dict(key=block["key"],
                        bars=[cycle[(b - lo) % len(cycle)] for b in range(first, first + count)])
    return None


def grid_hits(hits, bar):
    return [dict(voice=v, step=s, level=lvl) for (v, s), lvl in sorted(hits.get(bar, {}).items(),
                                                                       key=lambda x: (x[0][1], x[0][0]))]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("config")
    ap.add_argument("--rerun", action="store_true", help="run the transcription tools again")
    ap.add_argument("--fast", action="store_true", help="draft the bass with Basic Pitch, not MuScriptor")
    ap.add_argument("--only", nargs="+", metavar="TASK", help="write only these tasks")
    args = ap.parse_args()
    cfg_path = Path(args.config).resolve()
    cfg = json.loads(cfg_path.read_text())
    here = cfg_path.parent
    ins = here.parent.parent  # inspiration/workbench/<song>/song.json
    song = cfg["song"]

    mix = ins / cfg["mix"]
    adtof_mid = ins / cfg["drums"]["adtof"]
    if args.rerun or not adtof_mid.exists():
        adtof_mid.parent.mkdir(parents=True, exist_ok=True)
        run_adtof(mix, adtof_mid)
    bcfg = cfg["bass"]
    bp_mid = ins / bcfg["basicPitch"]
    if args.rerun or not bp_mid.exists():
        bp_mid.parent.mkdir(parents=True, exist_ok=True)
        run_basic_pitch(ins / bcfg["stem"], bp_mid)
    mus_mid = ins / bcfg["muscriptor"] if bcfg.get("muscriptor") else None
    use_mus = mus_mid is not None and not args.fast
    if use_mus and (args.rerun or not mus_mid.exists()):
        if have_muscriptor():
            mus_mid.parent.mkdir(parents=True, exist_ok=True)
            run_muscriptor(ins / bcfg["stem"], mus_mid)
        elif not mus_mid.exists():
            print("MuScriptor isn't installed: Basic Pitch drafts the bass", flush=True)
            use_mus = False

    adtof_notes = st.read_midi(str(adtof_mid))
    g = cfg["grid"]
    kicks = [n["start"] for n in adtof_notes if n["pitch"] in (35, 36)]
    starts, resid, n_matched = fit_grid(kicks, g["firstBar"], g["lastBar"], g["bar0"], g["barLength"])
    grid = Grid(g["firstBar"], starts)
    print(f"grid: bars {g['firstBar']}–{g['lastBar']}, {n_matched} kicks on the beats, "
          f"residual {resid * 1000:.1f} ms after the per-bar fit")
    (here / "grid.json").write_text(json.dumps(dict(
        version=VERSION, song=song, firstBar=g["firstBar"], barStarts=starts,
        how=f"straight line bar 0 at {g['bar0']} s, {g['barLength']} s a bar, moved per bar to "
            f"ADTOF's kicks on the mix (residual {resid * 1000:.1f} ms)"), indent=1))

    drum_hits, drum_flags = draft_drums(cfg, ins, grid, adtof_notes)
    bp_bass = basic_pitch_bass(st.read_midi(str(bp_mid)), bcfg.get("top", 50))
    if use_mus:
        bass_by_bar, bass_flags = draft_bass(
            cfg, grid, muscriptor_bass(st.read_midi(str(mus_mid)), grid), "MuScriptor",
            second=("Basic Pitch", bass_bars(bp_bass, grid)))
    else:
        bass_by_bar, bass_flags = draft_bass(cfg, grid, bp_bass, "Basic Pitch")

    sources = cfg["sources"]
    for s in sources:
        if not (ins / s["path"]).exists():
            sys.exit(f"missing source {s['path']}")
    (here / "tasks").mkdir(exist_ok=True)
    for t in cfg["tasks"]:
        if args.only and t["id"] not in args.only:
            continue
        first, count = t["firstBar"], t["bars"]
        in_task = lambda f: "bar" not in f or first <= f["bar"] < first + count  # noqa: E731
        base = dict(version=VERSION, id=t["id"], song=song, title=t["title"], note=t["note"],
                    firstBar=first, bars=count,
                    barStarts=starts[first - grid.first: first - grid.first + count + 1],
                    reference=dict(sources=sources, default=t.get("source", cfg.get("defaultSource", sources[0]["id"]))))
        harmony = harmony_for(cfg, first, count)
        if harmony:
            base["harmony"] = harmony
        if cfg.get("sound"):
            base["sound"] = cfg["sound"]
        bars = range(first, first + count)
        if t["kind"] == "drums":
            hits = [grid_hits(drum_hits, b) for b in bars]
            used = {h["voice"] for bar in hits for h in bar}
            order = ["crash", "openhat", "hat", "tamb", "cabasa", "rim", "tomh", "tomm", "toml", "clap", "snare", "kick"]
            voices = [v for v in order if v in used or v in t.get("voices", [])]
            flags = [f for f in drum_flags if in_task(f)] + [dict(why=w) for w in cfg["drums"].get("notes", [])]
            task = dict(base, kind="drums", voices=voices, hits=hits, flags=flags,
                        context=dict(notes=dict(bass=[bass_by_bar[b] for b in bars])))
        else:
            notes = [bass_by_bar[b] for b in bars]
            flags = [f for f in bass_flags if in_task(f)]
            task = dict(base, kind="notes", track=t.get("track", "bass"), range=t["range"],
                        notes=notes, flags=flags, context=dict(drums=[grid_hits(drum_hits, b) for b in bars]))
            if "scale" in t:
                task["scale"] = t["scale"]
        out = here / "tasks" / f"{t['id']}.json"
        out.write_text(json.dumps(task, indent=1, ensure_ascii=False))
        n = sum(len(b) for b in (task.get("hits") or task.get("notes")))
        print(f"{out.relative_to(ins)}: bars {first}–{first + count - 1}, {n} "
              f"{'hits' if t['kind'] == 'drums' else 'notes'}, {len(task['flags'])} flags")


if __name__ == "__main__":
    main()
