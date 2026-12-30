# v2 backlog — deferred from v1

Items explicitly out of scope for v1 that we want to revisit when the v1 pipeline is working end-to-end. Ordering is rough; revisit when re-scoping.

## Drum vocabulary

- **5 → 7 class expansion (open/closed hi-hat + ride/crash split)** — deferred from v1 (was tasks #8 + #9). v1 collapses to schema-valid defaults at the quantizer (`hihat → hihat_closed`, `cymbal → ride`). The Cheuk et al. 2024 recipe requires a drum sub-stem separator (LarsNet or jarredou's DrumSep MDX23C); neither is a pip-installable library today — both require vendoring code + downloading hundreds of MB of weights + accepting license uncertainty (LarsNet's code has no LICENSE file; weights are CC-BY-NC). Re-evaluate when either (a) one of the existing models gains proper packaging, (b) a permissively-licensed alternative ships (Inverse Drum Machine on full mixes is the project to watch), or (c) we decide the v1 5-class fidelity is genuinely insufficient for users.
- **Open/closed hi-hat: timbral feature or trained classifier** — the shipped CheukExpander splits open/closed by decay-ratio (how long the hat rings). The Aug 2026 eval (Disco Inferno + Boogie Oogie Oogie, see `backend/scripts/eval/`) showed this feature captures a song's *overall* hat character (loose→open, tight→closed) but **cannot separate open from closed within a song**: a hat choked by the next stroke rings the same whether open or closed, so GT-open and GT-closed decay-ratios overlap almost entirely (best single-threshold F1 ~39% on Boogie). The over-firing that made every busy song read as all-open is fixed (adaptive decay window), but positive open detection inside a closed groove is now capped by the feature, not the thresholds. Next step is a **spectral/timbral** feature (open hats have more sustained high-frequency sizzle / broader spectrum even when choked) or a **trained** open/closed classifier (STAR Drums 18-class corpus). Don't spend more effort on decay-window/threshold tuning — the eval shows it's at its ceiling.
- **`hihat_chick` detection** — foot-pedal close with no stick hit. Schema supports it; v1 transcriber doesn't emit it. Approaches: heuristic over a hi-hat sub-stem (low stick-spectrum energy when hat closes after open), or fine-tune a classifier on STAR Drums' 18-class corpus.
- **Tom pitch distinction (`tom_high` / `tom_mid` / `tom_low`)** — v1 emits every tom hit as `tom_mid`. Approaches: spectral-centroid features from a tom sub-stem (cheap, fragile), or fine-tune on STAR Drums' multi-tom labels.

## Notation richness

- **Triplet / tuplet detection** — schema supports tuplet groups with cross-instrument `group` IDs. v1 quantization snaps everything to straight 16ths. Approach: per-bar grid search over {straight, swing, 8th-triplet, 16th-triplet} subdivisions, pick the lowest-residual fit.
- **Ghost notes** — quieter snare hits that carry musical meaning. Detect via per-hit velocity from ADTOF logits and a low-confidence threshold. Notation: parenthesised note heads.
- **Flam / grace-note *detection*** — automatically finding a soft grace stroke ~15–40 ms before a primary hit. Needs sub-16th onset timing + per-hit velocity that the v1 straight-16th quantizer doesn't expose; bundle with ghost notes / dynamics. **Note:** grace-note & flam *notation support* (schema + render + manual editing) is already approved and specced separately in [`design/grace-notes-flams.md`](design/grace-notes-flams.md) — only automatic detection is deferred here.
- **Dynamics** — accents, crescendos, mf/f sections. Mostly an emit-stage concern once we expose per-hit velocity.
- **Swing / shuffle feel** — top-level "feel" annotation on the score. Detect via IOI ratios on consecutive 8ths within a bar.

## Robustness & licensing

- **Replace ADTOF + LarsNet for commercial readiness** — both have CC-BY-NC weights. For commercial use: (a) retrain a CRNN on permissively-licensed data (E-GMD, Slakh, STAR Drums), or (b) switch to Inverse Drum Machine (Apache-2.0) once full-mix benchmarks land. See `docs/research/2026-05-pipeline-survey.md` Risk 1.
- **Genre-specific calibration** — Demucs separation artifacts vary by genre. Cheuk et al. 2024 saw +12 F1 on rock/pop but −2 on electronic kits. Calibrate confidence thresholds per genre or per-song.
- **Tempo changes / rubato** — Beat This! handles steady tempo well; rubato is harder. Defer until we see real failures on real songs.
- **Beat-tracker metrical-level consistency (tempo-octave errors)** — Beat This! can lock onto the wrong metrical level for part of a song, placing downbeats at 2× (or ½×) the true rate — a classic beat-tracking octave error, most common in sparse sections where "the one" is ambiguous. The wrapper derives a single median tempo but does **not** force the downbeat spacing to a consistent level, so an intro tracked in double-time renders as half-length bars: since every bar is drawn as a full 4/4 measure regardless of real duration, those bars read as "half-time at a faster tempo" while the rest reads normal — one continuous groove mis-barred, not a real tempo change. Observed on "Mistakes" (`2btpcri94mo`): bars 1–16 last ~1.84 s (~130 implied BPM) vs bars 17+ at ~3.70 s (~65 BPM = the song's median), an exact 2× split at the 16→17 boundary; note density confirms it's the same groove (~6–7 notes/1.84 s ≈ 13 notes/3.68 s). Approach: a post-process on the downbeat stream that snaps the whole song to one metrical level (e.g. detect per-section bar-duration clusters that differ by ~2× and merge/split to the modal level), or bias Beat This!'s downbeat selection toward the median bar length. Note this is a **beats-stage** fix — the verified-selection editor corrects *notes*, not bar lines, so it can't address this; the tuning loop's beat-tracker params (phase-correct `min_kicks`/`confidence`) are the interactive lever in the meantime.
- **Irregular-length bars (mid-song 2/4, 3/4, 5/4 bars)** (Brad, 2026-12-30) — songs often drop or add a beat at a section boundary (a single 2/4 or 3/4 bar before a chorus, a 5/4 turnaround). Beat This! actually detects these — its downbeat stream shows a short gap there — but the rest of the pipeline assumes one song-wide meter: the schema has a single top-level `time_signature`, the quantizer stretches every bar's real duration onto a full 4/4 grid (so a 2-beat bar renders as a 4/4 bar with its notes spread at double spacing), and the renderer draws every bar as a full measure. Observed on Joywave "It's A Trip!" (`0xfXcZSb8LE`): a 2+2 split bar around 0:25–0:30 and a 1+2 (3-beat) irregularity around 0:59–1:01 where the groove's phase moves by one beat. Approach: (a) a per-bar optional `time_signature` override in `schema/events.schema.json` (absent = song meter), (b) quantizer derives each bar's beat count from the beats between its downbeats and snaps against that bar's own grid, (c) renderer draws a meter change on that bar (and back), and (d) only trust a short bar when the drum evidence agrees — Beat This! also emits spurious 1-beat "bars" in fills, which should be merged into a neighbour rather than notated. Prerequisite for this: the section-aware downbeat phase correction (which already treats Beat This!'s irregular gaps as segment boundaries rather than flattening them).
- **Compound-meter detection (6/8, 12/8)** — v1's beat-tracker wrapper restricts emitted time signatures to {2,3,4} beats-per-bar at denominator=4 (the simple meters where the mapping is unambiguous). Songs that come back as 6, 8, or 12 beats per bar fall back to 4/4 because we can't distinguish 6/4 from 6/8 without a tatum-aware classifier. Approach: detect compound feel by looking at IBI vs. some reference tempo, or run a separate meter-classifier head.

## Cross-bar features

- **Cross-bar `sustain_until`** — schema already allows values past the originating bar (open hat ringing across bar lines). Renderer needs a sustain-tie pass to draw a tie/decoration spanning bars. Not load-bearing for v1 since the implicit "next hat event" rule covers most cases.

## Manual review & editing UI

A transcription is rarely perfect. v1 produces `events.json` and stops; v2 should let the user verify and correct against the drum-only audio.

> **Status (2026-07):** much of this has since shipped in the web app — drum-stem
> persistence + drums-only playback source, synced YouTube playback with a moving
> playhead, click-to-seek, and loop-last-Xs. Manual edit affordances + save are in
> progress ("Phase 2"). Edit history/undo and confidence-driven highlighting are
> still open.

- **Save the drum stem alongside `events.json`** — Demucs is already producing it; today we discard. Write it to `<output>.drums.wav` (or similar) so the frontend has something to play back. Cheap backend change: one file write in the separation stage's wrapper.
- **Synced audio playback in the frontend** — load both `events.json` and `<output>.drums.wav`. Highlight the current bar / note as the audio plays. Smooth-scroll the score so the playhead stays in view.
- **Click-to-seek** — clicking a note (or empty bar position) jumps audio playback to that time. Quick way to verify "does this hit really sound like a snare?"
- **Loop region selector** — drag-select a bar range; audio loops over that region so the user can listen repeatedly while editing. Essential for working out tricky fills.
- **Manual edit affordances on the score** — change a note's instrument (drag to a different staff line, or keyboard shortcut), add/remove notes, change duration. Edits flow back into `events.json` (persisted on save).
- **Edit history / undo** — every edit is a discrete operation that can be undone. Probably an `operations.json` sidecar so we don't have to diff JSONs.
- **Confidence-driven highlighting** — notes with low transcriber confidence rendered in a different color or with a `?` badge, so the user knows where to focus review effort.
- **Preview a re-run that moves the bar lines** (2026-12-30) — the re-tune preview (`edit.ts` `preview`) redraws in place over the existing `RenderModel`, so it can only show a result with the *same* bar indices. A pipeline change that moves bar lines (the downbeat phase-correction rewrite: Joywave 73 → 76 bars) comes back correct from the server but cannot be drawn; the review panel now says "Bar lines changed (N → M bars) — Accept to see the new layout" instead of silently showing the old score. Proper fix: on a layout change, rebuild the score (`renderScore`) + sync/playback geometry + edit layer from the preview notation, and restore the committed model on Discard. Verified selections are anchored by bar index, so they also need re-anchoring by time for the preview (the Accept path already reconciles them server-side).
- **Stacked before/after delta view** (Brad, 2026-09-22) — **built 2026-12-30** (`feature-phase3d-fixrest`): every bar stacked during a preview (committed staff above, proposed below; removed noteheads red, added orange; changed bars keep the dashed highlight; `render.ts` `drawBeforeStaff` + `DeltaMarks`). Still open: a compact changed-bars-only mode, and the bar-layout-change case (see the entry above). Original note: replace/augment the current delta preview (a *single* composed score with added notes recoloured + removed notes ghosted, per `render.ts`'s origin colouring and `ai-tuning-loop.md` → "Seeing the delta") with a **per-bar two-staff layout**: for each changed bar, draw the **original** (pre-change) staff line directly **above** the **new** (post-change) one, so before vs after is read at a glance without mentally diffing overlaid glyphs. Coloured noteheads still highlight what changed (add / remove / reclassify) on each staff. Applies to every preview that produces a delta — the Phase-1 manual re-tune and the Phase-3 "fix the rest" system pass. Open questions: only render the *changed* bars stacked (compact) vs the whole song; how verified-section overlays + drift flags coexist with the split; playback/geometry (`BarView`) currently assumes one staff per bar.

This is mostly a frontend project but implies two backend changes: (a) persist the drum stem from the separation stage, and (b) possibly emit a richer events.json that retains the raw onset times alongside the quantized positions, so edits can re-quantize without re-running the pipeline.

## Adaptive tuning (AI-in-the-loop)  ← IN PROGRESS

> **In build.** Full design (locked decisions, parameter catalog, stage-caching
> DAG, local-LLM choice, edit-scored search, phasing) is in
> [`docs/design/ai-tuning-loop.md`](design/ai-tuning-loop.md). Decisions since this
> sketch: parameterize *all* meaningful knobs; run a **local open-source LLM**
> (free); suggestion = **LLM + automated param search scored against the user's
> edits**; input allows **bar/note selection**.
>
> **Progress:** Phase 0 (params threading + stage cache + re-run DAG) and Phase 1
> (diagnostics summary + manual params panel + before/after diff) have **shipped**.
> **Phase 2** (verified selections + user/system provenance + delta preview) is
> specced and approved in [`docs/design/phase2-plan.md`](design/phase2-plan.md)
> (owner decisions Q1–Q5 locked 2026-09-19) and is **in build**: **2a** (schemas +
> store persistence) and **2b** (layering engine + anchor/replay) have shipped;
> **2c** (selection endpoints + layered read) is next. Phases 3–5 (edit-scored
> search, local LLM, versioning UI) follow.

Idea from Brad (2026-07): make the pipeline self-improving per song rather than relying on one static set of thresholds. Three connected pieces:

- **Fully parameterize every stage** — expose all model/stage knobs behind a single typed `PipelineParams` object with sane defaults: ADTOF per-class peak thresholds (already constructor-configurable as of the detection-tuning work), Demucs model/shifts, DrumSep on/off, CheukExpander decay-ratio + spectral-centroid cut-offs and k-means params, quantizer subdivision, beat-tracker meter constraints. Persist the exact params used per project (in the project record) so every run is reproducible and cheaply re-runnable with tweaks.
- **Post-transcription tuning chat** — after a transcription, let the user open a chat that can read the current params plus a summary of the output (per-class hit counts, confidence distribution, suspicious patterns like "ride dropping off-beats") and propose parameter changes, then re-run only the affected stages. The AI drives the parameter search the way we did by hand for the detection fix (e.g. "lower cymbal threshold 0.30 → 0.18, re-transcribe").
- **Manual edits as ground truth** — treat the user's corrections (add / reclassify / delete / nudge from the editing UI) as labels. Feed them back so the tuner can (a) score candidate param sets by agreement with the corrected notes, and (b) re-attempt the transcription with params that would have reproduced the user's edits, propagating each fix to similar un-edited passages. Closes the loop: correct a few bars → the AI generalizes the fix across the whole song.

Groundwork already in place: ADTOF thresholds are configurable; the project store + manual-edit/save path give a natural home for per-project params and an edit log. Strong precursor: the "richer events.json retaining raw onset times" note in the editing section above — re-quantizing / re-thresholding without re-running Demucs is what makes the tuning loop fast enough to be interactive.

## Notes for future-me

Whenever picking up a v2 item, re-read `docs/research/2026-05-pipeline-survey.md` first — the SOTA picture may have shifted, and what's "best available" in 2026 may not be best in 2027. The Inverse Drum Machine project is the one most worth re-checking; if its full-mix benchmarks become competitive with ADTOF, the licensing problem disappears.
