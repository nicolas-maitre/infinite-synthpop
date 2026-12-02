"""Score an automatic transcription (a MIDI file) against a reference transcription of the same song.

    python -I scripts/score_transcription.py TRUTH.mid ESTIMATE.mid --grid 0.095 2.2495 --truth-shift 1 \
        --truth-channels 1,7 [--est-select bass|drums|pitched|all|channels:0,3|programs:32-39] \
        [--grid-file bars.json] [--est-offset -0.025] [--drums] [--tol 0.05] [--bars 4-106] [--json out.json]

TRUTH is placed on the record by bars: its bar n (counted in 4/4 from its first tick) lands at
the record's bar n - truth_shift, on --grid (a straight line: first downbeat, bar length) or
--grid-file (every bar's start time, for records whose sections were edited together), so its own
tempo doesn't matter. --est-offset shifts the estimate, e.g. by -0.025 s for a Demucs stem of an
MP3 that kept the encoder delay. ESTIMATE is in
the record's seconds (what Basic Pitch, ADTOF, YourMT3+ and the hand scripts write).

Pitched parts: a note is found when an estimated note of the same pitch starts within --tol
seconds (closest first, each estimate used once). Notes found only an octave (or two) away are
octave errors; notes found at another pitch class are pitch errors. Drums: the same per voice,
after folding General MIDI notes into kick, snare (with clap and rim), toms, hats (closed, pedal
and open) and cymbals, the five classes ADTOF writes; hits of one class within 20 ms count once.

Patterns: every note is snapped to the 16th grid of its bar; a bar's pattern is the set of
(16th, pitch) — or (16th, voice) for drums. "Identical bars" is the share of bars in --bars where
the truth plays this part and the estimate's pattern equals the truth's; "rhythm" ignores pitch,
"pitch class" ignores the octave.

Needs only mido and numpy (both in .venv and in the transcription venv).
"""

import argparse
import json
from collections import defaultdict

import mido
import numpy as np

DRUM_CLASS = {}
for notes, name in (
    ((35, 36), "kick"),
    ((37, 38, 39, 40), "snare"),
    ((41, 43, 45, 47, 48, 50), "tom"),
    ((42, 44, 46), "hat"),
    ((49, 51, 52, 53, 55, 57, 59), "cymbal"),
):
    for n in notes:
        DRUM_CLASS[n] = name


def read_midi(path):
    """Notes as dicts: start/end in seconds and in bars (4/4 from tick 0), pitch, vel, channel, program."""
    mid = mido.MidiFile(path)
    tpb = mid.ticks_per_beat
    events = []
    for track in mid.tracks:
        t = 0
        for msg in track:
            t += msg.time
            events.append((t, msg))
    events.sort(key=lambda e: e[0])
    tempo, last_tick, last_sec = 500000, 0, 0.0
    program = defaultdict(int)
    open_notes, notes = {}, []
    for tick, msg in events:
        sec = last_sec + mido.tick2second(tick - last_tick, tpb, tempo)
        last_tick, last_sec = tick, sec
        if msg.type == "set_tempo":
            tempo = msg.tempo
        elif msg.type == "program_change":
            program[msg.channel] = msg.program
        elif msg.type == "note_on" and msg.velocity > 0:
            open_notes.setdefault((msg.channel, msg.note), []).append((tick, sec, msg.velocity))
        elif msg.type in ("note_off", "note_on"):
            stack = open_notes.get((msg.channel, msg.note))
            if stack:
                t0, s0, v = stack.pop(0)
                notes.append(dict(start=s0, end=sec, bar=t0 / (4 * tpb), bar_end=tick / (4 * tpb),
                                  pitch=msg.note, vel=v, channel=msg.channel,
                                  program=program[msg.channel], drum=msg.channel == 9))
    return notes


def select(notes, how):
    if how == "all":
        return notes
    if how == "drums":
        return [n for n in notes if n["drum"]]
    if how == "pitched":
        return [n for n in notes if not n["drum"]]
    if how == "bass":
        return [n for n in notes if not n["drum"] and 32 <= n["program"] <= 39]
    kind, _, spec = how.partition(":")
    if kind == "channels":
        chans = {int(c) for c in spec.split(",")}
        return [n for n in notes if n["channel"] in chans]
    if kind == "programs":
        lo, hi = (int(v) for v in spec.split("-"))
        return [n for n in notes if not n["drum"] and lo <= n["program"] <= hi]
    raise SystemExit(f"unknown selection {how}")


def as_events(notes, drums, times):
    """(time, key) pairs: key is the pitch, or the drum class (unknown drum notes are dropped)."""
    out = []
    for n, t in zip(notes, times):
        if drums:
            c = DRUM_CLASS.get(n["pitch"])
            if c:
                out.append((t, c))
        else:
            out.append((t, n["pitch"]))
    out.sort(key=lambda e: e[0])
    if drums:  # a clap layered on a snare is one hit of the snare class
        last = {}
        kept = []
        for t, c in out:
            if c in last and t - last[c] < 0.02:
                continue
            last[c] = t
            kept.append((t, c))
        out = kept
    return out


def match(truth, est, tol, same):
    """Greedy closest-first matching of truth to estimate events; same(a, b) says if keys match."""
    used = np.zeros(len(est), bool)
    et = np.array([e[0] for e in est]) if est else np.zeros(0)
    pairs = []
    cand = []
    for i, (t, k) in enumerate(truth):
        lo, hi = np.searchsorted(et, t - tol), np.searchsorted(et, t + tol, "right")
        for j in range(lo, hi):
            if same(k, est[j][1]):
                cand.append((abs(et[j] - t), i, j))
    cand.sort()
    done = set()
    for _, i, j in cand:
        if i in done or used[j]:
            continue
        done.add(i)
        used[j] = True
        pairs.append((i, j))
    return pairs


class Grid:
    """Record bar <-> seconds: a straight line (start, bar length), or a list of bar start times
    (a JSON file), interpolated within bars and extended by the mean bar length outside them."""

    def __init__(self, start=None, bar_len=None, path=None):
        if path:
            with open(path) as f:
                self.times = np.array(json.load(f)["bar_times"], float)
        else:
            self.times = start + bar_len * np.arange(400)
        self.bar_len = float(np.mean(np.diff(self.times)))

    def time(self, bar):
        b = np.asarray(bar, float)
        n = len(self.times) - 1
        t = np.interp(b, np.arange(n + 1), self.times)
        return np.where(b < 0, self.times[0] + b * self.bar_len,
                        np.where(b > n, self.times[-1] + (b - n) * self.bar_len, t))

    def bar(self, t):
        t = np.asarray(t, float)
        n = len(self.times) - 1
        b = np.interp(t, self.times, np.arange(n + 1))
        return np.where(t < self.times[0], (t - self.times[0]) / self.bar_len,
                        np.where(t > self.times[-1], n + (t - self.times[-1]) / self.bar_len, b))


def pattern(events, grid, drums):
    """bar -> frozenset of (16th, key)."""
    bars = defaultdict(set)
    for t, k in events:
        pos = float(grid.bar(t))
        step = int(round(pos * 16))
        bars[step // 16].add((step % 16, k))
    return bars


def score(truth_notes, est_notes, grid, shift, drums, tol, bar_range, est_offset=0.0):
    t_times = [float(grid.time(n["bar"] - shift)) for n in truth_notes]
    truth = as_events(truth_notes, drums, t_times)
    est = as_events(est_notes, drums, [n["start"] + est_offset for n in est_notes])
    a, z = bar_range
    lo, hi = float(grid.time(a)) - tol, float(grid.time(z)) - tol
    truth = [e for e in truth if lo <= e[0] < hi]
    est = [e for e in est if lo <= e[0] < hi]

    exact = match(truth, est, tol, lambda x, y: x == y)
    res = dict(truth=len(truth), est=len(est), found=len(exact))
    if not drums:
        # Octave and pitch errors: among truth notes not found exactly, those with an unused
        # estimate starting in time at the same pitch class (octave) or at any pitch.
        m_t = {i for i, _ in exact}
        m_e = {j for _, j in exact}
        rest_t = [truth[i] for i in range(len(truth)) if i not in m_t]
        rest_e = [est[j] for j in range(len(est)) if j not in m_e]
        octv = match(rest_t, rest_e, tol, lambda x, y: x % 12 == y % 12)
        o_t = {i for i, _ in octv}
        o_e = {j for _, j in octv}
        rest_t2 = [rest_t[i] for i in range(len(rest_t)) if i not in o_t]
        rest_e2 = [rest_e[j] for j in range(len(rest_e)) if j not in o_e]
        other = match(rest_t2, rest_e2, tol, lambda x, y: True)
        res.update(octave=len(octv), pitch=len(other))
        onset_only = len(exact) + len(octv) + len(other)
    else:
        per = {}
        for c in ("kick", "snare", "tom", "hat", "cymbal"):
            tc = [e for e in truth if e[1] == c]
            ec = [e for e in est if e[1] == c]
            if tc or ec:
                f = len(match(tc, ec, tol, lambda x, y: True))
                per[c] = dict(truth=len(tc), est=len(ec), found=f)
        res["voices"] = per
        onset_only = len(exact)
    res["missed"] = res["truth"] - onset_only
    res["extra"] = res["est"] - onset_only
    p = res["found"] / res["est"] if res["est"] else 0.0
    r = res["found"] / res["truth"] if res["truth"] else 0.0
    res["precision"], res["recall"] = round(p, 3), round(r, 3)
    res["f1"] = round(2 * p * r / (p + r), 3) if p + r else 0.0
    if not drums:
        ro = onset_only / res["truth"] if res["truth"] else 0.0
        po = onset_only / res["est"] if res["est"] else 0.0
        res["onset_f1"] = round(2 * po * ro / (po + ro), 3) if po + ro else 0.0

    pt = pattern(truth, grid, drums)
    pe = pattern(est, grid, drums)
    bars = [b for b in range(a, z) if pt.get(b)]
    same = sum(pt[b] == pe.get(b, set()) for b in bars)
    rhythm = sum({s for s, _ in pt[b]} == {s for s, _ in pe.get(b, set())} for b in bars)
    res["bars"] = len(bars)
    res["bars_identical"] = round(same / len(bars), 3) if bars else None
    res["bars_rhythm"] = round(rhythm / len(bars), 3) if bars else None
    if not drums:
        pc = sum({(s, k % 12) for s, k in pt[b]} == {(s, k % 12) for s, k in pe.get(b, set())} for b in bars)
        res["bars_pitch_class"] = round(pc / len(bars), 3) if bars else None
    else:
        res["bars_identical_by_voice"] = {}
        for c in res["voices"]:
            vb = [b for b in bars if any(k == c for _, k in pt[b])]
            ok = sum({s for s, k in pt[b] if k == c} == {s for s, k in pe.get(b, set()) if k == c} for b in vb)
            res["bars_identical_by_voice"][c] = round(ok / len(vb), 3) if vb else None
    return res


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("truth")
    ap.add_argument("estimate")
    ap.add_argument("--grid", nargs=2, type=float, metavar=("START", "BAR_LEN"))
    ap.add_argument("--grid-file", help='JSON with "bar_times": the start of each record bar, s')
    ap.add_argument("--est-offset", type=float, default=0, help="add to estimate times, s")
    ap.add_argument("--truth-shift", type=float, default=0, help="truth bar that is the record's bar 0")
    ap.add_argument("--truth-channels", required=True, help="comma-separated MIDI channels (0-based)")
    ap.add_argument("--est-select", default="all")
    ap.add_argument("--drums", action="store_true")
    ap.add_argument("--tol", type=float, default=0.05)
    ap.add_argument("--bars", default="0-1000", help="record bars to score, end exclusive")
    ap.add_argument("--json")
    args = ap.parse_args()

    truth = select(read_midi(args.truth), "channels:" + args.truth_channels)
    est = select(read_midi(args.estimate), args.est_select)
    a, z = (int(v) for v in args.bars.split("-"))
    grid = Grid(path=args.grid_file) if args.grid_file else Grid(*args.grid)
    res = score(truth, est, grid, args.truth_shift, args.drums, args.tol, (a, z), args.est_offset)
    print(json.dumps(res, indent=1))
    if args.json:
        with open(args.json, "w") as f:
            json.dump(res, f, indent=1)


if __name__ == "__main__":
    main()
