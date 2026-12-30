"""Phase 3b — heuristic proposer + capped edit-scored search (search/propose.py,
search/loop.py, search/knobs.py). The pipeline is a fake `run(params)->notation`
so the loop/scoring are exercised with zero model installs (DI, like
test_pipeline.py)."""
from __future__ import annotations

import json
from typing import Any

import pytest

from sheetydrums.params import PipelineParams
from sheetydrums.search.knobs import KNOB_SPECS, param_distance, targeted_lanes
from sheetydrums.search.loop import fix_the_rest, search
from sheetydrums.search.propose import Proposal, propose
from sheetydrums.search.score import Mismatch

HAT = "expander.hihat_unimodal_open_threshold"
SNARE_THR = "transcription.thresholds[snare]"


def _notation(bars: dict[int, list[tuple[str, str]]]) -> dict[str, Any]:
    return {
        "version": "1", "tempo_bpm": 120.0,
        "time_signature": {"numerator": 4, "denominator": 4},
        "bars": [
            {"index": i, "start_seconds": float(i),
             "notes": [{"instrument": inst, "position": pos, "duration": "1/8"} for inst, pos in hits]}
            for i, hits in sorted(bars.items())
        ],
    }


def _selection(lane: str, bar: int, hits: list[tuple[str, str]],
               ops: list[dict[str, Any]] | None = None, sid: str = "s") -> dict[str, Any]:
    return {
        "selection_id": sid, "origin": "user", "lane": lane,
        "bar_start": bar, "bar_end": bar,
        "notes": [{"bar": bar, "note": {"instrument": inst, "position": pos, "duration": "1/8"}}
                  for inst, pos in hits],
        "ops": ops or [], "verified": True,
    }


def _reclassify(bar: int, position: str, frm: str, to: str) -> dict[str, Any]:
    return {"kind": "reclassify", "bar": bar, "position": position, "from": frm, "to": to}


def _add(bar: int, position: str, instrument: str) -> dict[str, Any]:
    return {"kind": "add", "bar": bar, "position": position, "instrument": instrument, "duration": "1/8"}


def _base() -> dict[str, Any]:
    return PipelineParams().to_dict()


# === knobs ===============================================================

def test_scalar_knob_get_set() -> None:
    spec = KNOB_SPECS[HAT]
    assert spec.get(_base()) == 0.40  # default when unset
    p = spec.set(_base(), 0.55)
    assert spec.get(p) == 0.55
    assert _base()["expander"]["hihat_unimodal_open_threshold"] is None  # original untouched


def test_threshold_knob_writes_full_tuple() -> None:
    spec = KNOB_SPECS[SNARE_THR]
    assert spec.get(_base()) == 0.24
    p = spec.set(_base(), 0.16)
    t = p["transcription"]["thresholds"]
    assert t[1] == 0.16 and t[0] == 0.22 and t[3] == 0.16  # snare changed, others default


def test_param_distance_and_targeted_lanes() -> None:
    spec = KNOB_SPECS[HAT]
    p = spec.set(_base(), 0.50)
    assert param_distance(p, {HAT}) > 0
    assert param_distance(_base(), {HAT}) == 0  # at default → zero movement
    assert targeted_lanes({SNARE_THR}) == {"snare"}
    assert targeted_lanes({"transcription.thresholds[tom]"}) == {"tom_high", "tom_mid", "tom_low"}


# === proposer (ops-driven) ===============================================

def _resid(*entries: tuple[int, str, str, str]) -> list[Mismatch]:
    # (bar, instrument, position, kind)
    return [Mismatch("s", b, inst, pos, kind) for b, inst, pos, kind in entries]


def test_propose_reclassify_within_family_picks_split_knob() -> None:
    # The user reclassified a closed hat to open; the candidate still shows
    # closed → propose the hi-hat split knobs (a same-family reclassify).
    ops = [_reclassify(1, "0", "hihat_closed", "hihat_open")]
    resid = _resid((1, "hihat_open", "0", "missing"), (1, "hihat_closed", "0", "extra"))
    p = propose(ops, resid, set())
    assert p is not None and p.knobs[0] == HAT


def test_propose_tom_pitch_reclassify_across_lanes() -> None:
    # tom_mid→tom_high is separate LANES but one ADTOF family: the single
    # reclassify op carries both, so the tom clustering knobs are proposed — the
    # cross-lane case residual-pairing missed.
    ops = [_reclassify(1, "1/4", "tom_mid", "tom_high")]
    resid = _resid((1, "tom_high", "1/4", "missing"), (1, "tom_mid", "1/4", "extra"))
    p = propose(ops, resid, set())
    assert p is not None
    assert p.knobs == ("expander.tom_uniform_spread_hz", "expander.tom_min_cluster_gap_hz")


def test_propose_cross_family_reclassify_nudges_both_thresholds() -> None:
    # crash→hihat_closed crosses ADTOF families (cymbal↔hihat): no split knob, so
    # nudge both classes' detection thresholds (the honest best-available).
    ops = [_reclassify(1, "0", "crash", "hihat_closed")]
    resid = _resid((1, "hihat_closed", "0", "missing"), (1, "crash", "0", "extra"))
    p = propose(ops, resid, set())
    assert p is not None
    assert set(p.knobs) == {"transcription.thresholds[hihat]", "transcription.thresholds[cymbal]"}


def test_propose_add_picks_detection_threshold() -> None:
    ops = [_add(1, "1/2", "snare")]
    p = propose(ops, _resid((1, "snare", "1/2", "missing")), set())
    assert p is not None and p.knobs == (SNARE_THR,)


def test_propose_skips_satisfied_ops() -> None:
    # The op is already reproduced by the candidate (empty residual) → nothing to
    # propose, even though an op exists.
    ops = [_add(1, "1/2", "snare")]
    assert propose(ops, [], set()) is None


def test_propose_none_when_reclassify_group_exhausted() -> None:
    # A same-family reclassify's only group is the split knobs; once tried there's
    # no threshold fallback (a threshold can't fix an open/closed label). Honest.
    ops = [_reclassify(1, "0", "hihat_closed", "hihat_open")]
    resid = _resid((1, "hihat_open", "0", "missing"), (1, "hihat_closed", "0", "extra"))
    first = propose(ops, resid, set())
    assert first is not None
    assert propose(ops, resid, set(first.knobs)) is None


def test_propose_none_when_exhausted() -> None:
    ops = [_add(1, "1/2", "snare")]
    assert propose(ops, _resid((1, "snare", "1/2", "missing")), {SNARE_THR}) is None


# === search + capped loop (fake pipeline) ================================

def _fake_hats(open_above: float = 0.45):
    """Hats read OPEN iff the open-threshold knob exceeds `open_above`."""
    def run(params: dict[str, Any]) -> dict[str, Any]:
        thr = KNOB_SPECS[HAT].get(params)
        inst = "hihat_open" if thr > open_above else "hihat_closed"
        return _notation({1: [(inst, "0"), (inst, "1/2")]})
    return run


def test_search_finds_the_open_threshold() -> None:
    sel = _selection("hihat", 1, [("hihat_open", "0"), ("hihat_open", "1/2")])
    best = search(Proposal((HAT,), "hats"), _base(), _fake_hats(), [sel])
    assert best.score.f1 == 1.0
    assert KNOB_SPECS[HAT].get(best.params) > 0.45


def test_tie_break_prefers_smallest_movement() -> None:
    # Every threshold > 0.45 yields F1=1.0 (grid: 0.50, 0.60, 0.70). The gentlest
    # move from the 0.40 default — 0.50 — must win (D3), not a larger one.
    sel = _selection("hihat", 1, [("hihat_open", "0"), ("hihat_open", "1/2")])
    best = search(Proposal((HAT,), "hats"), _base(), _fake_hats(), [sel])
    assert KNOB_SPECS[HAT].get(best.params) == 0.50


def test_fix_the_rest_converges_and_targets_lane() -> None:
    ops = [_reclassify(1, "0", "hihat_closed", "hihat_open"),
           _reclassify(1, "1/2", "hihat_closed", "hihat_open")]
    sel = _selection("hihat", 1, [("hihat_open", "0"), ("hihat_open", "1/2")], ops=ops)
    out = fix_the_rest(_base(), _fake_hats(), [sel])
    assert out.converged and out.score.f1 == 1.0 and out.rounds >= 1
    assert targeted_lanes(set(out.tried_knobs)) == {"hihat"}


def test_fix_the_rest_detection_threshold() -> None:
    # A second snare only appears once the snare threshold drops to <= 0.20.
    def run(params: dict[str, Any]) -> dict[str, Any]:
        thr = KNOB_SPECS[SNARE_THR].get(params)
        hits = [("snare", "0")] + ([("snare", "1/2")] if thr <= 0.20 else [])
        return _notation({1: hits})
    sel = _selection("snare", 1, [("snare", "0"), ("snare", "1/2")], ops=[_add(1, "1/2", "snare")])
    out = fix_the_rest(_base(), run, [sel])
    assert out.converged and out.score.f1 == 1.0
    assert KNOB_SPECS[SNARE_THR].get(out.params) <= 0.20


def test_fix_the_rest_returns_partial_when_unreachable() -> None:
    # No parameter opens the hats → the loop returns its best partial, not an error.
    sel = _selection("hihat", 1, [("hihat_open", "0")],
                     ops=[_reclassify(1, "0", "hihat_closed", "hihat_open")])

    def stuck(params: dict[str, Any]) -> dict[str, Any]:
        return _notation({1: [("hihat_closed", "0")]})

    out = fix_the_rest(_base(), stuck, [sel])
    assert not out.converged and out.score.f1 < 0.90
    assert out.rounds >= 1  # it tried before giving up


def test_no_gain_high_priority_round_does_not_strand_fixable_low_priority() -> None:
    # Residual has BOTH an unfixable hi-hat misclassification (higher priority)
    # and a fixable missing snare. The hi-hat round makes no gain; the loop must
    # still reach the snare-threshold round and converge (review finding #1).
    def run(params: dict[str, Any]) -> dict[str, Any]:
        # hats are always closed (no knob opens them) → hihat miss is unfixable.
        snare_thr = KNOB_SPECS[SNARE_THR].get(params)
        bar1 = [("hihat_closed", "0")]
        bar2 = [("snare", "0")] + ([("snare", "1/2")] if snare_thr <= 0.20 else [])
        return _notation({1: bar1, 2: bar2})

    hats = _selection("hihat", 1, [("hihat_open", "0")],
                      ops=[_reclassify(1, "0", "hihat_closed", "hihat_open")], sid="a")
    snare = _selection("snare", 2, [("snare", "0"), ("snare", "1/2")],
                       ops=[_add(2, "1/2", "snare")], sid="b")
    out = fix_the_rest(_base(), run, [hats, snare])
    # snare fully reproduced even though the hi-hat group came first and failed.
    assert out.score.per_selection["b"] == 1.0
    assert KNOB_SPECS[SNARE_THR].get(out.params) <= 0.20
    assert out.rounds >= 2  # tried the hi-hat group, then the snare group


def test_run_is_memoised_within_a_call() -> None:
    calls: list[str] = []

    def run(params: dict[str, Any]) -> dict[str, Any]:
        calls.append(json.dumps(params, sort_keys=True))
        thr = KNOB_SPECS[HAT].get(params)
        inst = "hihat_open" if thr > 0.45 else "hihat_closed"
        return _notation({1: [(inst, "0"), (inst, "1/2")]})

    sel = _selection("hihat", 1, [("hihat_open", "0"), ("hihat_open", "1/2")],
                     ops=[_reclassify(1, "0", "hihat_closed", "hihat_open")])
    fix_the_rest(_base(), run, [sel])
    # Every distinct params dict is run at most once (the repeated default seed +
    # default grid point collapse to one call).
    assert len(calls) == len(set(calls))


def test_empty_lane_raises() -> None:
    sel = _selection("bogus_lane", 1, [], sid="x")

    def run(params: dict[str, Any]) -> dict[str, Any]:
        return _notation({1: []})

    with pytest.raises(ValueError, match="no schema instrument"):
        fix_the_rest(_base(), run, [sel])


def test_base_already_correct_needs_no_rounds() -> None:
    sel = _selection("snare", 1, [("snare", "0")])

    def already(params: dict[str, Any]) -> dict[str, Any]:
        return _notation({1: [("snare", "0")]})

    out = fix_the_rest(_base(), already, [sel])
    assert out.converged and out.rounds == 0 and out.tried_knobs == ()


# === re-centred sweeps (a re-run continues past the default grid's edge) ===

TOM_THR = "transcription.thresholds[tom]"


def test_values_around_default_is_the_grid() -> None:
    spec = KNOB_SPECS[TOM_THR]
    assert spec.values_around(spec.default) == spec.grid


def test_values_around_extends_past_the_edge_within_bounds() -> None:
    spec = KNOB_SPECS[TOM_THR]
    vals = spec.values_around(max(spec.grid))  # a pass already pushed it to 0.28
    assert max(vals) > max(spec.grid)  # can keep going up…
    assert set(spec.grid) <= set(vals)  # …and still return toward the default
    assert spec.values_around(0.40)[-1] == spec.hi  # clamped to the hard bound


def test_fix_the_rest_continues_from_an_applied_pass_at_the_grid_edge() -> None:
    # Joywave, Dec 2026: a pass set the tom threshold to 0.28 (the default grid's
    # top); the remaining false toms only go once it reaches >= 0.32. Seeded from
    # that pass, the re-run must get there instead of re-finding 0.28.
    def run(params: dict[str, Any]) -> dict[str, Any]:
        thr = KNOB_SPECS[TOM_THR].get(params)
        return _notation({1: [("tom_mid", "0")] + ([("tom_mid", "1/2")] if thr < 0.32 else [])})

    sel = _selection("tom_mid", 1, [("tom_mid", "0")],
                     ops=[{"kind": "delete", "bar": 1, "position": "1/2", "instrument": "tom_mid"}])
    seed = KNOB_SPECS[TOM_THR].set(_base(), 0.28)
    out = fix_the_rest(seed, run, [sel])
    assert out.converged and out.score.f1 == 1.0
    assert KNOB_SPECS[TOM_THR].get(out.params) >= 0.32
