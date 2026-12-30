"""Section-aware downbeat-phase correction using the snare backbeat.

Beat This! places beats and downbeats; its downbeat phase is usually right,
including across the odd-length bars it detects at section boundaries (a
dropped beat, a 2/4 bar before a chorus). Its known failure is a section whose
downbeats sit one beat off — the symptom is a backbeat snare on "beat 1".

How this module decides, per section:

- **Sections come from Beat This! itself.** A section is a maximal run of
  bars that are exactly `numerator` beats long; any irregular bar is a
  boundary. Each section is judged on its own, so a song whose phase moves at
  an odd bar keeps both halves right. (The previous implementation took one
  song-wide kick vote and relabelled every downbeat as `i % n`, which flattened
  real irregular bars and shifted whole sections by a beat — observed on
  Joywave "It's A Trip!" and "144".)
- **The snare is the evidence, not the kick.** Across every cached song the
  snare backbeat agreed with Beat This!'s phase, while kick counts often peak
  on beat 3 rather than beat 1 — so a kick vote picks the wrong half of the
  bar. A section is rotated only when its "downbeat" carries a real share of
  the snares *and* another rotation puts clearly more snares on backbeats.
- **Half-bar ambiguity (beat 1 vs beat 3 in 4/4) is left to Beat This!.**
  The backbeat pattern is identical under a half-bar shift, and kicks are not
  reliable enough to break that tie, so rotations of n/2 are never chosen.
- **Half-time feels are safe.** A half-time groove puts its snare on beat 3,
  not on the downbeat, so the "snare on the downbeat" gate does not fire.

Section boundaries Beat This! found are always kept: a rotated section starts
with a short bar of the leftover beats rather than merging them into the
previous section. Beats keep their times; only `is_downbeat` changes.
"""
from __future__ import annotations

import bisect
from dataclasses import dataclass

from sheetydrums.interfaces import Beat, BeatGrid, DrumHit

# A section needs at least this many on-beat snares to be judged at all;
# below it the evidence is too thin and Beat This!'s phase stands.
_MIN_SNARES: int = 8
# Gate 1: the share of the section's on-beat snares sitting on its downbeat
# before we suspect the phase. A correct 4/4 backbeat puts ~0% there; an
# off-by-one section puts ~50% there.
_MIN_DOWNBEAT_SNARE_SHARE: float = 0.25
# Gate 2: the winning rotation's backbeat snare count must beat the current
# phase's by this factor.
_MIN_BACKBEAT_GAIN: float = 2.0
# A hit counts toward a beat only if it lands within this fraction of the local
# inter-beat interval — off-beat 16ths and 8ths are not evidence for either side.
_ON_BEAT_TOLERANCE: float = 0.2


@dataclass(frozen=True)
class _Section:
    """A run of regular bars: beat indices [start, end), downbeat at `start`."""
    start: int
    end: int


def correct_downbeat_phase(
    hits: tuple[DrumHit, ...],
    grid: BeatGrid,
) -> BeatGrid:
    """Return `grid` with each section's downbeats rotated onto the snare
    backbeat where Beat This!'s phase is clearly off by an odd number of beats.
    Returns `grid` unchanged when no section qualifies."""
    n: int = grid.time_signature.numerator
    beats: tuple[Beat, ...] = grid.beats
    downbeats: list[int] = [i for i, b in enumerate(beats) if b.is_downbeat]
    if n < 2 or len(downbeats) < 2:
        return grid

    snares_per_beat: list[int] = _on_beat_counts(hits, beats, "snare")
    kicks_per_beat: list[int] = _on_beat_counts(hits, beats, "kick")
    crashes_per_beat: list[int] = _crash_counts(hits, beats)

    new_downbeats: set[int] = set(downbeats)
    for section in _sections(downbeats, len(beats), n):
        rotation: int = _choose_rotation(section, n, snares_per_beat, crashes_per_beat, kicks_per_beat)
        if rotation == 0:
            continue
        # Keep the section's starting bar line (a boundary Beat This! found);
        # move every bar line inside the section by `rotation` beats.
        for i in range(section.start + 1, section.end):
            new_downbeats.discard(i)
        new_downbeats.update(range(section.start + rotation, section.end, n))

    if new_downbeats == set(downbeats):
        return grid
    return BeatGrid(
        beats=tuple(Beat(time=b.time, is_downbeat=(i in new_downbeats)) for i, b in enumerate(beats)),
        tempo_bpm=grid.tempo_bpm,
        time_signature=grid.time_signature,
    )


def _sections(downbeats: list[int], n_beats: int, n: int) -> list[_Section]:
    """Maximal runs of consecutive `n`-beat bars. Irregular bars belong to no
    section, so they are never moved. The final bar (no following downbeat)
    joins the run before it, capped at the end of the beat list."""
    bounds: list[int] = downbeats + [min(n_beats, downbeats[-1] + n)]
    sections: list[_Section] = []
    run_start: int | None = None
    for a, b in zip(bounds, bounds[1:]):
        if b - a == n:
            if run_start is None:
                run_start = a
        else:
            if run_start is not None:
                sections.append(_Section(run_start, a))
                run_start = None
    if run_start is not None:
        sections.append(_Section(run_start, bounds[-1]))
    return sections


def _choose_rotation(
    section: _Section,
    n: int,
    snares_per_beat: list[int],
    crashes_per_beat: list[int],
    kicks_per_beat: list[int],
) -> int:
    """The rotation (beats to move the downbeat later, 0..n-1) for one section,
    or 0 to keep Beat This!'s phase."""
    snare: list[int] = [0] * n
    crash: list[int] = [0] * n
    kick: list[int] = [0] * n
    for i in range(section.start, section.end):
        snare[(i - section.start) % n] += snares_per_beat[i]
        crash[(i - section.start) % n] += crashes_per_beat[i]
        kick[(i - section.start) % n] += kicks_per_beat[i]
    total: int = sum(snare)
    if total < _MIN_SNARES or snare[0] < _MIN_DOWNBEAT_SNARE_SHARE * total:
        return 0

    backbeats: tuple[int, ...] = _backbeat_offsets(n)

    def backbeat_score(r: int) -> int:
        return sum(snare[(r + b) % n] for b in backbeats)

    current: int = backbeat_score(0)
    # Half-bar rotations share rotation 0's backbeat pattern and can't be told
    # apart from it by the snare: leave that call to Beat This!.
    candidates: list[int] = [r for r in range(1, n) if not (n % 2 == 0 and r == n // 2)]
    # Best backbeat score. Ties (+1 vs +3 in 4/4 are the same backbeat
    # pattern) go to crashes on the new downbeat — a crash marks beat 1 — then
    # to kicks, a weaker signal (many grooves kick harder on 3).
    best: int = max(candidates, key=lambda r: (backbeat_score(r), crash[r], kick[r]))
    if backbeat_score(best) < _MIN_BACKBEAT_GAIN * max(current, 1):
        return 0
    return best


def _backbeat_offsets(n: int) -> tuple[int, ...]:
    """Beats within an n-beat bar where the snare normally lands: the even
    beats (2 and 4 in 4/4, 2 in 2/4), or every non-downbeat beat in odd meters
    (2 and 3 in 3/4)."""
    if n % 2 == 0:
        return tuple(range(1, n, 2))
    return tuple(range(1, n))


def _crash_counts(hits: tuple[DrumHit, ...], beats: tuple[Beat, ...]) -> list[int]:
    """On-beat crash counts. The pipeline runs this step on expanded hits
    (`crash`); the coarse transcriber label (`cymbal`, which also covers ride)
    is accepted too so `--no-drumsep` still gets a tie-break signal."""
    counts: list[int] = [0] * len(beats)
    for name in ("crash", "cymbal"):
        for i, c in enumerate(_on_beat_counts(hits, beats, name)):
            counts[i] += c
    return counts


def _on_beat_counts(hits: tuple[DrumHit, ...], beats: tuple[Beat, ...], drum_class: str) -> list[int]:
    """Per-beat count of `drum_class` hits landing on that beat (within
    `_ON_BEAT_TOLERANCE` of the local inter-beat interval)."""
    times: list[float] = [b.time for b in beats]
    counts: list[int] = [0] * len(times)
    if len(times) < 2:
        return counts
    for hit in hits:
        if hit.drum_class != drum_class:
            continue
        j: int = bisect.bisect_left(times, hit.time)
        nearest: int = min((k for k in (j - 1, j) if 0 <= k < len(times)), key=lambda k: abs(times[k] - hit.time))
        lo: int = max(0, min(nearest, len(times) - 2))
        ibi: float = times[lo + 1] - times[lo]
        if abs(times[nearest] - hit.time) <= _ON_BEAT_TOLERANCE * ibi:
            counts[nearest] += 1
    return counts
