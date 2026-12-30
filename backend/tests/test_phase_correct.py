"""Section-aware downbeat-phase correction (`phase_correct.py`).

Grids are built from a list of bar lengths in beats (at 0.5 s per beat), so an
irregular Beat This! bar is just a non-4 entry. Grooves are generated per bar
from "true" downbeat offsets so each test states the musical ground truth.
"""
from __future__ import annotations

from sheetydrums.interfaces import Beat, BeatGrid, DrumHit, TimeSignature
from sheetydrums.phase_correct import correct_downbeat_phase

_BEAT: float = 0.5


def _grid(bar_lengths: list[int], numerator: int = 4) -> BeatGrid:
    beats: list[Beat] = []
    for length in bar_lengths:
        for k in range(length):
            beats.append(Beat(time=len(beats) * _BEAT, is_downbeat=(k == 0)))
    return BeatGrid(
        beats=tuple(beats),
        tempo_bpm=120.0,
        time_signature=TimeSignature(numerator=numerator, denominator=4),
    )


def _rock(first_beat: int, last_beat: int, true_downbeat: int, kick_on_3_heavier: bool = False) -> list[DrumHit]:
    """A 4/4 rock beat over beat indices [first_beat, last_beat): kick on 1 and
    3, snare on 2 and 4, measured from `true_downbeat`. With
    `kick_on_3_heavier`, beat 3 also gets the "and" kick most grooves add —
    the case where a kick vote lands on the wrong half of the bar."""
    hits: list[DrumHit] = []
    for i in range(first_beat, last_beat):
        pos: int = (i - true_downbeat) % 4
        t: float = i * _BEAT
        if pos in (0, 2):
            hits.append(DrumHit(t, "kick", 0.9))
            if pos == 2 and kick_on_3_heavier:
                hits.append(DrumHit(t + 0.02, "kick", 0.9))  # doubled on-beat kick
        else:
            hits.append(DrumHit(t, "snare", 0.9))
    return hits


def _downbeat_indices(grid: BeatGrid) -> list[int]:
    return [i for i, b in enumerate(grid.beats) if b.is_downbeat]


def test_correct_phase_is_left_alone() -> None:
    grid = _grid([4] * 8)
    out = correct_downbeat_phase(tuple(_rock(0, 32, true_downbeat=0)), grid)
    assert out is grid


def test_kick_heavier_on_beat_3_does_not_shift_by_half_a_bar() -> None:
    # The old song-wide kick vote moved this to beat 3.
    grid = _grid([4] * 8)
    out = correct_downbeat_phase(tuple(_rock(0, 32, true_downbeat=0, kick_on_3_heavier=True)), grid)
    assert out is grid


def test_off_by_one_section_is_rotated_onto_the_backbeat() -> None:
    # Beat This! puts bar lines on beat 2 of the real groove: snare on its "1".
    # Crashes on the real 1s break the +1 / +3 tie (same backbeat pattern).
    grid = _grid([4] * 8)
    crashes = [DrumHit(i * _BEAT, "crash", 0.9) for i in range(3, 32, 8)]
    out = correct_downbeat_phase(tuple(_rock(0, 32, true_downbeat=3) + crashes), grid)
    # Section boundary at 0 is kept; inside, bar lines move to the real 1s.
    assert _downbeat_indices(out) == [0, 3, 7, 11, 15, 19, 23, 27, 31]


def test_phase_change_at_an_irregular_bar_keeps_both_sections() -> None:
    # Joywave "It's A Trip!" shape: 6 bars, a 3-beat bar, then 6 more bars.
    # Beat This! is right on both sides; the old corrector forced one i % 4
    # phase across the whole song and shifted the first half by a beat.
    grid = _grid([4] * 6 + [3] + [4] * 6)
    hits = _rock(0, 24, true_downbeat=0) + _rock(24, 27, true_downbeat=24) + _rock(27, 51, true_downbeat=27)
    out = correct_downbeat_phase(tuple(hits), grid)
    assert out is grid


def test_only_the_off_section_is_rotated() -> None:
    grid = _grid([4] * 6 + [2] + [4] * 6)
    hits = _rock(0, 24, true_downbeat=0) + _rock(26, 50, true_downbeat=27)
    hits += [DrumHit(i * _BEAT, "crash", 0.9) for i in (27, 35, 43)]
    out = correct_downbeat_phase(tuple(hits), grid)
    downbeats = _downbeat_indices(out)
    assert downbeats[:7] == [0, 4, 8, 12, 16, 20, 24]  # first section + the 2-beat bar untouched
    assert downbeats[7:] == [26, 27, 31, 35, 39, 43, 47]  # boundary kept, then the real 1s


def test_half_time_snare_on_3_is_not_mistaken_for_an_offset() -> None:
    grid = _grid([4] * 8)
    hits = [DrumHit(i * _BEAT, "kick", 0.9) for i in range(0, 32, 4)]
    hits += [DrumHit(i * _BEAT, "snare", 0.9) for i in range(2, 32, 4)]
    out = correct_downbeat_phase(tuple(hits), grid)
    assert out is grid


def test_thin_snare_evidence_keeps_beat_this_phase() -> None:
    grid = _grid([4] * 8)
    hits = [DrumHit(i * _BEAT, "snare", 0.9) for i in (0, 4, 8)]  # 3 snares on "1"
    out = correct_downbeat_phase(tuple(hits), grid)
    assert out is grid


def test_off_beat_snares_are_not_evidence() -> None:
    # Snares on the "and" of every beat sit halfway between beats.
    grid = _grid([4] * 8)
    hits = [DrumHit(i * _BEAT + _BEAT / 2, "snare", 0.9) for i in range(32)]
    out = correct_downbeat_phase(tuple(hits), grid)
    assert out is grid


def test_waltz_off_by_one_is_rotated() -> None:
    # 3/4: kick on 1, snare on 2 and 3. Beat This! has bar lines on beat 3.
    grid = _grid([3] * 8, numerator=3)
    hits: list[DrumHit] = []
    for i in range(24):
        pos = (i - 1) % 3  # real downbeat at index 1
        hits.append(DrumHit(i * _BEAT, "kick" if pos == 0 else "snare", 0.9))
    out = correct_downbeat_phase(tuple(hits), grid)
    assert _downbeat_indices(out) == [0, 1, 4, 7, 10, 13, 16, 19, 22]
